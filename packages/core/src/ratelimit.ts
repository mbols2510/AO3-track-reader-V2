/**
 * Polite, AO3-aware request scheduler.
 *
 * AO3 rate-limits per IP address over a one-minute window and doesn't publish
 * the numbers. When you trip it you get HTTP 429 with a "Retry later" page,
 * and *every* request from your IP (including normal browsing) is blocked
 * until it clears. So this scheduler:
 *
 *   - runs requests one at a time (no parallel bursts),
 *   - uses a token bucket (default: burst of 2, then one request per 12s = 5/min),
 *   - enforces a minimum gap between request starts,
 *   - on 429 / "Retry later" pauses the whole queue for at least 5 minutes
 *     (longer if AO3's Retry-After says so), doubling on repeats up to 1 hour,
 *   - lets user-initiated work jump ahead of background refreshes, and background
 *     refreshes ahead of "idle" work (bulk downloads),
 *   - adds a little random jitter to the spacing so requests don't look metronomic,
 *   - after a pause, ramps back up slowly (half speed for a while) instead of
 *     immediately resuming at full speed and tripping the limit again.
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
  /** After a rate-limit pause, run at half speed for this long. */
  slowStartMs: number;
  /** Random source (testing). */
  random: () => number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

export const defaultLimiterOptions = (): RateLimiterOptions => ({
  burst: 2,
  refillMs: 12_000,
  minIntervalMs: 2_000,
  defaultPauseMs: 5 * 60_000,
  maxPauseMs: 60 * 60_000,
  maxQueue: 5_000,
  jitter: 0.25,
  slowStartMs: 10 * 60_000,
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
  /** Set while the limiter is running at half speed after a pause. */
  slowUntil: number | null;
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
  private high: Job[] = [];
  private low: Job[] = [];
  private idle: Job[] = [];
  private slowUntil = 0;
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

  status(): LimiterStatus {
    this.refill();
    const now = this.opts.now();
    return {
      pausedUntil: this.pausedUntil > now ? this.pausedUntil : null,
      queuedHigh: this.high.length,
      queuedLow: this.low.length,
      queuedIdle: this.idle.length,
      slowUntil: this.slowUntil > now ? this.slowUntil : null,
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
    const wait = retryAfterMs != null && retryAfterMs > 0 ? Math.max(retryAfterMs + 5_000, backoff) : backoff;
    this.pausedUntil = Math.max(this.pausedUntil, this.opts.now() + Math.min(wait, this.opts.maxPauseMs));
    this.slowUntil = this.pausedUntil + this.opts.slowStartMs;
    this.tokens = 0;
    this.emit();
    return this.pausedUntil;
  }

  /** Re-apply a pause remembered from before a restart, so a restart can't skip the penalty box. */
  restore(state: { pausedUntil?: number | null; consecutiveRateLimits?: number | null }) {
    const now = this.opts.now();
    if (state.pausedUntil && state.pausedUntil > now) {
      this.pausedUntil = Math.min(state.pausedUntil, now + this.opts.maxPauseMs);
      this.slowUntil = this.pausedUntil + this.opts.slowStartMs;
      this.tokens = 0;
    }
    if (state.consecutiveRateLimits) this.consecutive429 = state.consecutiveRateLimits;
    this.emit();
  }

  /** Pause for transient server trouble (5xx) without counting it as a rate limit. */
  reportServerTrouble(ms: number) {
    this.pausedUntil = Math.max(this.pausedUntil, this.opts.now() + ms);
    this.emit();
  }

  reportSuccess() {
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
    const gained = (now - this.lastRefill) / this.opts.refillMs;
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
      // Half speed while recovering from a rate limit; a little jitter always.
      const slow = this.slowUntil > now ? 2 : 1;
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
