/**
 * Polite, AO3-aware request scheduler.
 *
 * AO3 rate-limits per IP address over a one-minute window and doesn't publish
 * the numbers. When you trip it you get HTTP 429 with a "Retry later" page,
 * and *every* request from your IP (including normal browsing) is blocked
 * until it clears. So this scheduler:
 *
 *   - runs requests one at a time (no parallel bursts),
 *   - uses a token bucket (default: burst of 2, then one request per 18s = 3.3/min),
 *   - enforces a minimum gap between request starts,
 *   - on 429 / "Retry later" pauses the whole queue for at least 5 minutes
 *     (longer if AO3's Retry-After says so), doubling on repeats up to 1 hour,
 *   - lets user-initiated work jump ahead of background refreshes, and background
 *     refreshes ahead of "idle" work (bulk downloads),
 *   - adds a little random jitter to the spacing so requests don't look metronomic,
 *   - AIMD: every 429 halves the sustained rate (x0.5, never below 1/8); after each clean
 *     10 minutes (counted from the end of the pause) the rate recovers by 10%, never above
 *     the configured rate. So a limit we trip once is approached more gently afterwards.
 */

export type Priority = 'high' | 'low' | 'idle';

export interface RateLimiterOptions {
  /** Maximum tokens held (requests allowed back-to-back after idling). */
  burst: number;
  /** One token is regained every refillMs. */
  refillMs: number;
  /** Minimum time between request starts, regardless of tokens. */
  minIntervalMs: number;
  /** Shortest pause after a 429, even if AO3's Retry-After is shorter. Doubles on repeats. */
  defaultPauseMs: number;
  maxPauseMs: number;
  /** Max queued low-priority jobs; older ones beyond this are rejected. */
  maxQueue: number;
  /** Random extra spacing, as a fraction of the interval (0.25 = up to +25%). */
  jitter: number;
  /** Kept for compatibility; the AIMD factor replaces the old fixed "half speed" window. */
  slowStartMs: number;
  /** AIMD: the sustained rate is multiplied by this after every 429 (0.5 = halve). */
  decreaseFactor: number;
  /** AIMD: the rate never drops below this fraction of the configured rate. */
  minRateFactor: number;
  /** AIMD: after each clean window the rate grows by this fraction (0.1 = +10%). */
  recoveryStep: number;
  /** AIMD: length of one clean window. */
  recoveryWindowMs: number;
  /** A Retry-After longer than maxPauseMs is still honoured, up to this. */
  maxRetryAfterMs: number;
  /** Random source (testing). */
  random: () => number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

export const defaultLimiterOptions = (): RateLimiterOptions => ({
  burst: 2,
  refillMs: 18_000,
  minIntervalMs: 4_000,
  defaultPauseMs: 5 * 60_000,
  maxPauseMs: 60 * 60_000,
  maxQueue: 5_000,
  jitter: 0.25,
  slowStartMs: 0,
  decreaseFactor: 0.5,
  minRateFactor: 0.125,
  recoveryStep: 0.1,
  recoveryWindowMs: 10 * 60_000,
  maxRetryAfterMs: 6 * 3600_000,
  random: () => Math.random(),
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
});

export class RateLimitedError extends Error {
  constructor(public readonly retryAt: number) {
    super(`AO3 rate limit hit; paused until ${new Date(retryAt).toISOString()}`);
    this.name = 'RateLimitedError';
  }
}

export class QueueFullError extends Error {
  constructor() {
    super('AO3 request queue is full');
    this.name = 'QueueFullError';
  }
}

interface Job {
  run: () => Promise<unknown>;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
  priority: Priority;
}

export interface LimiterStatus {
  pausedUntil: number | null;
  queuedHigh: number;
  queuedLow: number;
  queuedIdle: number;
  /** Set while the AIMD factor is below 1 (the earliest time the next recovery step can happen). */
  slowUntil: number | null;
  /** Current share of the configured rate (1 = full speed, 0.5 after one 429). */
  rateFactor: number;
  /** Current effective sustained spacing between requests, in ms (refillMs / rateFactor). */
  effectiveRefillMs: number;
  lastRateLimitedAt: number | null;
  requestsLastMinute: number;
  requestsLast10Minutes: number;
  tokens: number;
  consecutiveRateLimits: number;
  totalRequests: number;
  totalRateLimited: number;
}

export class Ao3RateLimiter {
  readonly opts: RateLimiterOptions;
  private tokens: number;
  private lastRefill: number;
  private lastStart = 0;
  private pausedUntil = 0;
  private consecutive429 = 0;
  private consecutiveTrouble = 0;
  private high: Job[] = [];
  private low: Job[] = [];
  private idle: Job[] = [];
  private factor = 1;
  private factorSince = 0;
  private lastRateLimitedAt = 0;
  private starts: number[] = [];
  private nextGap: number | null = null;
  private running = false;
  private totalRequests = 0;
  private totalRateLimited = 0;
  private listeners = new Set<(s: LimiterStatus) => void>();

  constructor(opts: Partial<RateLimiterOptions> = {}) {
    this.opts = { ...defaultLimiterOptions(), ...opts };
    this.tokens = this.opts.burst;
    this.lastRefill = this.opts.now();
  }

  onStatus(fn: (s: LimiterStatus) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** AIMD recovery: +recoveryStep per clean window, counted from the end of the last pause. */
  private adapt() {
    if (this.factor >= 1) return;
    const now = this.opts.now();
    const from = Math.max(this.factorSince, this.pausedUntil);
    const steps = Math.floor((now - from) / this.opts.recoveryWindowMs);
    if (steps <= 0) return;
    this.factor = Math.min(1, this.factor * (1 + this.opts.recoveryStep) ** steps);
    this.factorSince = from + steps * this.opts.recoveryWindowMs;
    if (this.factor > 0.999) { this.factor = 1; this.factorSince = 0; }
  }

  private recent(windowMs: number) {
    const now = this.opts.now();
    while (this.starts.length && this.starts[0]! < now - 10 * 60_000) this.starts.shift();
    return this.starts.filter((t) => t >= now - windowMs).length;
  }

  status(): LimiterStatus {
    this.adapt();
    this.refill();
    const now = this.opts.now();
    const slowUntil = this.factor < 1 ? Math.max(this.factorSince, this.pausedUntil) + this.opts.recoveryWindowMs : 0;
    return {
      pausedUntil: this.pausedUntil > now ? this.pausedUntil : null,
      queuedHigh: this.high.length,
      queuedLow: this.low.length,
      queuedIdle: this.idle.length,
      slowUntil: slowUntil > now ? slowUntil : null,
      rateFactor: Math.round(this.factor * 1000) / 1000,
      effectiveRefillMs: Math.round(this.opts.refillMs / this.factor),
      lastRateLimitedAt: this.lastRateLimitedAt || null,
      requestsLastMinute: this.recent(60_000),
      requestsLast10Minutes: this.recent(10 * 60_000),
      tokens: Math.floor(this.tokens),
      consecutiveRateLimits: this.consecutive429,
      totalRequests: this.totalRequests,
      totalRateLimited: this.totalRateLimited,
    };
  }

  private emit() {
    const s = this.status();
    for (const l of this.listeners) {
      try { l(s); } catch { /* listener errors are not our problem */ }
    }
  }

  /** Queue a request. It runs when the limiter allows. */
  schedule<T>(run: () => Promise<T>, priority: Priority = 'low'): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const job: Job = { run, resolve: resolve as (v: unknown) => void, reject, priority };
      if (priority === 'high') this.high.push(job);
      else if (priority === 'idle') this.idle.push(job);
      else {
        if (this.low.length >= this.opts.maxQueue) return reject(new QueueFullError());
        this.low.push(job);
      }
      this.emit();
      void this.pump();
    });
  }

  /** Called by the fetch layer when AO3 says "Retry later". */
  reportRateLimited(retryAfterMs?: number | null): number {
    this.totalRateLimited++;
    this.consecutive429++;
    const backoff = Math.min(this.opts.defaultPauseMs * 2 ** (this.consecutive429 - 1), this.opts.maxPauseMs);
    // AO3 often says "retry in 60s", but going back that soon tends to trip the limit again:
    // wait at least the backoff (5 min, doubling), or longer if Retry-After asks for more.
    const honoured = retryAfterMs != null && retryAfterMs > 0;
    const wait = honoured ? Math.max(retryAfterMs + 5_000, backoff) : backoff;
    // A Retry-After beyond our own cap is still obeyed (within reason); our own backoff never exceeds the cap.
    const cap = honoured && retryAfterMs + 5_000 > this.opts.maxPauseMs ? this.opts.maxRetryAfterMs : this.opts.maxPauseMs;
    const now = this.opts.now();
    this.adapt();
    this.pausedUntil = Math.max(this.pausedUntil, now + Math.min(wait, cap));
    this.lastRateLimitedAt = now;
    this.factor = Math.max(this.opts.minRateFactor, this.factor * this.opts.decreaseFactor);
    this.factorSince = this.pausedUntil;
    this.tokens = 0;
    this.emit();
    return this.pausedUntil;
  }

  /** Re-apply a pause remembered from before a restart, so a restart can't skip the penalty box. */
  restore(state: { pausedUntil?: number | null; consecutiveRateLimits?: number | null; rateFactor?: number | null; lastRateLimitedAt?: number | null }) {
    const now = this.opts.now();
    if (state.pausedUntil && state.pausedUntil > now) {
      this.pausedUntil = Math.min(state.pausedUntil, now + Math.max(this.opts.maxPauseMs, this.opts.maxRetryAfterMs));
      this.tokens = 0;
    }
    if (state.rateFactor && state.rateFactor > 0 && state.rateFactor < 1) {
      this.factor = Math.max(this.opts.minRateFactor, state.rateFactor);
      this.factorSince = Math.max(state.lastRateLimitedAt ?? now, this.pausedUntil);
    }
    if (state.lastRateLimitedAt) this.lastRateLimitedAt = state.lastRateLimitedAt;
    if (state.consecutiveRateLimits) this.consecutive429 = state.consecutiveRateLimits;
    this.emit();
  }

  /** Pause for transient server trouble (5xx) without counting it as a rate limit. */
  reportServerTrouble(ms: number) {
    // Repeated 5xx usually means AO3 is shedding load (or blocking us): back off 1×, 2×, 4× … up to 20 minutes
    // instead of probing once a minute, which only prolongs it.
    this.consecutiveTrouble++;
    const wait = Math.min(ms * 2 ** (this.consecutiveTrouble - 1), 20 * 60_000);
    this.pausedUntil = Math.max(this.pausedUntil, this.opts.now() + wait);
    this.emit();
  }

  reportSuccess() {
    this.consecutiveTrouble = 0;
    if (this.consecutive429) {
      this.consecutive429 = 0;
      this.emit();
    }
  }

  /** Drop all queued background work (e.g. user cancelled a refresh). */
  clearLow(reason = 'cancelled') {
    const jobs = [...this.low, ...this.idle];
    this.low = [];
    this.idle = [];
    for (const j of jobs) j.reject(new Error(reason));
    this.emit();
  }

  private refill() {
    const now = this.opts.now();
    const gained = (now - this.lastRefill) / (this.opts.refillMs / this.factor);
    if (gained > 0) {
      this.tokens = Math.min(this.opts.burst, this.tokens + gained);
      this.lastRefill = now;
    }
  }

  private async pump() {
    if (this.running) return;
    this.running = true;
    try {
      for (;;) {
        const job = this.high.shift() ?? this.low.shift() ?? this.idle.shift();
        if (!job) break;
        await this.waitForSlot();
        this.tokens -= 1;
        this.lastStart = this.opts.now();
        this.starts.push(this.lastStart);
        this.totalRequests++;
        this.emit();
        try {
          job.resolve(await job.run());
        } catch (e) {
          job.reject(e);
        }
      }
    } finally {
      this.running = false;
      this.emit();
    }
  }

  private async waitForSlot() {
    for (;;) {
      const now = this.opts.now();
      if (this.pausedUntil > now) {
        await this.opts.sleep(Math.min(this.pausedUntil - now, 60_000));
        continue;
      }
      // Slower while the AIMD factor is below 1; a little jitter always.
      this.adapt();
      const slow = 1 / this.factor;
      if (this.nextGap === null) this.nextGap = this.opts.minIntervalMs * slow * (1 + this.opts.random() * this.opts.jitter);
      const gap = this.lastStart + this.nextGap - now;
      if (gap > 0) {
        await this.opts.sleep(gap);
        continue;
      }
      this.refill();
      if (this.tokens >= 1) { this.nextGap = null; return; }
      await this.opts.sleep(Math.ceil((1 - this.tokens) * this.opts.refillMs * slow));
    }
  }
}

/** Parse a Retry-After header (seconds or HTTP-date) into milliseconds. */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | null {
  if (!value) return null;
  const v = value.trim();
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : Math.max(0, t - now);
}
