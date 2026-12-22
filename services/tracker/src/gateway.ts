import { solverFetch, Ao3Client, Ao3RateLimiter, RateLimitedError, type RateLimitInfo, type Priority, type WorkMeta, type SeriesMeta, type FetchLike } from '@ao3track/core';
import { lookupWorks, parseNavigatePage, parseSeriesPage, WORKS_PER_SEARCH, type ChapterLink } from '@ao3track/core/parse';
import type { MetaCache } from './cache.ts';
import type { Config } from './config.ts';
import { Ao3Session } from './session.ts';

/**
 * Collects work ids that need fetching and resolves them in batches of 20
 * (one AO3 search request each), de-duplicating across callers.
 */
export class Gateway {
  readonly limiter: Ao3RateLimiter;
  readonly client: Ao3Client;
  private readonly directClient: Ao3Client;
  readonly session: Ao3Session;
  private pending = new Map<number, Priority>();
  private waiters = new Map<number, Array<() => void>>();
  private draining = false;
  /** Works in the batch being fetched right now (taken out of `pending`, not finished yet). */
  private inFlight = 0;
  private timer: NodeJS.Timeout | null = null;
  lastError: string | null = null;
  /** What AO3 answered the last time it rate limited us (shown in /api/status and logged). */
  lastRateLimit: RateLimitInfo | null = null;
  onRateLimited: ((i: RateLimitInfo) => void) | null = null;

  constructor(private cache: MetaCache, private config: Config, fetchImpl?: FetchLike) {
    this.limiter = new Ao3RateLimiter(config.limiter);
    // A restart must not wipe a rate-limit penalty: remember it, and put it back on boot.
    try {
      const saved = JSON.parse(cache.getKv('limiter') ?? 'null') as { pausedUntil?: number; consecutiveRateLimits?: number; rateFactor?: number; lastRateLimitedAt?: number } | null;
      if (saved) this.limiter.restore(saved);
    } catch { /* unreadable state is as good as none */ }
    let lastSaved = '';
    this.limiter.onStatus((s) => {
      const state = JSON.stringify({ pausedUntil: s.pausedUntil, consecutiveRateLimits: s.consecutiveRateLimits, rateFactor: s.rateFactor, lastRateLimitedAt: s.lastRateLimitedAt });
      if (state === lastSaved) return;
      lastSaved = state;
      try { cache.setKv('limiter', state); } catch { /* cache closed */ }
    });
    this.session = new Ao3Session(cache, config.ao3Cookie);
    const clientOptions = (fetchImpl2: FetchLike | undefined) => ({
      limiter: this.limiter,
      fetch: fetchImpl2,
      userAgent: config.userAgent,
      headers: () => this.session.headers(),   // evaluated per request: a cookie saved through the API applies at once
      onSessionExpired: () => this.session.markExpired(),
      // Background work that hits a 429 is rescheduled later by the scheduler instead of probing again;
      // only a user waiting (high priority) retries after the pause.
      backgroundRetries: 0,
      onRateLimited: (i: RateLimitInfo) => { this.lastRateLimit = i; this.onRateLimited?.(i); },
      origin: config.ao3Origin,
    });
    // Tests inject their own fake AO3; otherwise pages go through the solver when one is configured.
    this.client = new Ao3Client(clientOptions(fetchImpl ?? (config.byparrUrl ? solverFetch({ url: config.byparrUrl, timeoutMs: config.byparrTimeoutMs }) : undefined)));
    // Same limiter, but straight to AO3: a browser-based solver cannot return a file download.
    this.directClient = config.byparrUrl && !fetchImpl ? new Ao3Client(clientOptions(undefined)) : this.client;
  }

  /**
   * Works AO3 keeps not showing us (restricted, deleted) back off exponentially, up to 32× the
   * normal interval, instead of costing a search slot and a page fetch every refresh.
   */
  isFresh(fetchedAt: number, maxAgeMs = this.config.cacheTtlMs, misses = 0, lost = false) {
    // A work AO3 said 404 for is not asked about again until the (long) lost interval is over.
    if (lost) return Date.now() - fetchedAt < this.config.schedule.lostMs;
    return Date.now() - fetchedAt < maxAgeMs * 2 ** Math.min(misses, 5);
  }

  /** Fetch (and wait for) every work whose cached copy is older than maxAgeMs. Used by the update watcher. */
  async refresh(ids: number[], maxAgeMs: number, priority: Priority = 'low'): Promise<void> {
    const unique = [...new Set(ids)].filter((n) => Number.isInteger(n) && n > 0);
    const cached = this.cache.getWorks(unique);
    const stale = unique.filter((id) => {
      const c = cached.get(id);
      return !c || !this.isFresh(c.fetchedAt, maxAgeMs, c.attempts, c.status === 'lost');
    });
    if (stale.length) await this.request(stale, priority);
  }

  /** The "Download → HTML" file AO3 serves for a work, fetched through the shared limiter (lowest priority unless a person asked for it). */
  downloadHtml(workid: number, priority: Priority = 'idle'): Promise<string> {
    // A person waiting for a save gets the rate-limit error right away instead of a request that hangs through the pause.
    return this.directClient.getHtml(`/downloads/${workid}/work.html`, priority, priority === 'high' ? { retries: 0 } : {});
  }

  /** Works someone asked for (the reader, the dashboard) that are waiting for AO3 or being fetched now. Separate from the scheduler's own slices. */
  queueStatus() { return { waiting: this.pending.size, fetching: this.inFlight, total: this.pending.size + this.inFlight }; }

  /** Until when AO3 requests are paused (rate limit), or null. */
  pausedUntil(): number | null { return this.limiter.status().pausedUntil; }

  /** Queue ids for fetching; resolves when they've been attempted. */
  request(ids: number[], priority: Priority = 'low'): Promise<void> {
    // While AO3 has us paused, background work is not queued at all (it would only fire the moment the pause ends,
    // as a burst that tends to trip the limit again). The scheduler asks again later.
    if (priority !== 'high' && this.pausedUntil()) return Promise.resolve();
    const promises: Promise<void>[] = [];
    for (const id of ids) {
      const cur = this.pending.get(id);
      if (cur !== 'high') this.pending.set(id, priority === 'high' ? 'high' : (cur ?? 'low'));
      promises.push(new Promise((r) => {
        const list = this.waiters.get(id) ?? [];
        list.push(r);
        this.waiters.set(id, list);
      }));
    }
    // Short debounce so ids arriving together share a search request.
    if (!this.timer) this.timer = setTimeout(() => { this.timer = null; void this.drain(); }, 250);
    return Promise.all(promises).then(() => undefined);
  }

  private settle(id: number) {
    for (const r of this.waiters.get(id) ?? []) r();
    this.waiters.delete(id);
  }

  private async drain() {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.pending.size) {
        // High priority first, then fill the batch with low priority ids.
        const entries = [...this.pending.entries()].sort((a, b) => (a[1] === b[1] ? 0 : a[1] === 'high' ? -1 : 1));
        const batch = entries.slice(0, WORKS_PER_SEARCH);
        const priority: Priority = batch.some(([, p]) => p === 'high') ? 'high' : 'low';
        const ids = batch.map(([id]) => id);
        for (const id of ids) this.pending.delete(id);
        this.inFlight = ids.length;
        try {
          const { found, missing, gone } = await lookupWorks(this.client, ids, {
            priority,
            viaSearch: this.config.checkVia === 'search',
            onResult: (w) => this.cache.putWork(w),
          });
          for (const id of missing) this.cache.putMissing(id);
          for (const id of gone) this.cache.putLost(id);
          void found;
          this.lastError = null;
        } catch (e) {
          this.lastError = (e as Error).message;
          // On a rate limit the works stay as they were (still due); the caller or the scheduler asks again after the pause.
        }
        this.inFlight = 0;
        for (const id of ids) this.settle(id);
      }
    } finally {
      this.inFlight = 0;
      this.draining = false;
    }
  }

  /**
   * Cached metadata, queuing anything stale. With waitMs, waits (bounded) for fresh data.
   * With cacheOnly, returns what's cached (however old) and never contacts AO3.
   */
  async works(ids: number[], opts: { priority?: Priority; waitMs?: number; maxAgeMs?: number; cacheOnly?: boolean } = {}) {
    const unique = [...new Set(ids)].filter((n) => Number.isInteger(n) && n > 0).slice(0, 500);
    const cached = this.cache.getWorks(unique);
    const stale = unique.filter((id) => {
      const c = cached.get(id);
      return !c || !this.isFresh(c.fetchedAt, opts.maxAgeMs, c.attempts, c.status === 'lost');
    });
    if (stale.length && !opts.cacheOnly) {
      const done = this.request(stale, opts.priority ?? 'low');
      if (opts.waitMs) await Promise.race([done, new Promise((r) => setTimeout(r, opts.waitMs))]);
    }
    const now = this.cache.getWorks(unique);
    const works: WorkMeta[] = [], missing: number[] = [], lost: number[] = [], pending: number[] = [];
    for (const id of unique) {
      const c = now.get(id);
      if (c?.status === 'lost') lost.push(id);
      if (c?.meta) works.push(c.meta);
      else if (c?.status === 'lost') { /* reported in `lost` */ }
      else if (c?.status === 'missing') missing.push(id);
      else pending.push(id);
      if (!opts.cacheOnly && c && !this.isFresh(c.fetchedAt, opts.maxAgeMs, c.attempts, c.status === 'lost') && !pending.includes(id)) pending.push(id);
    }
    const scanned = Object.fromEntries([...now].map(([id, c]) => [id, c.fetchedAt]));
    return { works, missing, lost, pending, scanned, limiter: this.limiter.status() };
  }

  /** The work's chapter index (one request). Empty when AO3 can't be asked right now or doesn't answer. */
  async chapters(workid: number): Promise<ChapterLink[]> {
    if (this.pausedUntil()) return [];
    try {
      return parseNavigatePage(await this.client.getHtml(`/works/${workid}/navigate?view_adult=true`, 'low'));
    } catch (e) {
      this.lastError = (e as Error).message;
      return [];
    }
  }

  async series(id: number, priority: Priority = 'low', maxAgeMs = this.config.cacheTtlMs, cacheOnly = false): Promise<SeriesMeta | null> {
    const c = this.cache.getSeries(id);
    if (cacheOnly || (c && this.isFresh(c.fetchedAt, maxAgeMs))) return c?.meta ?? null;
    if (priority !== 'high' && this.pausedUntil()) return c?.meta ?? null;
    try {
      const { series, works, next } = parseSeriesPage(await this.client.getHtml(`/series/${id}`, priority), id);
      // Long series come in pages of 20.
      for (let page = 2, more = next; series && more && page <= 10; page++) {
        const p = parseSeriesPage(await this.client.getHtml(`/series/${id}?page=${page}`, priority), id);
        series.workIds.push(...p.works.map((w) => w.workid));
        works.push(...p.works);
        more = p.next;
      }
      for (const w of works) this.cache.putWork(w);
      if (series) this.cache.putSeries(series);
      return series ?? c?.meta ?? null;
    } catch (e) {
      this.lastError = (e as Error).message;
      return c?.meta ?? null;
    }
  }
}
