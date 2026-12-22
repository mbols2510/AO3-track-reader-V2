import type { FastifyBaseLogger } from 'fastify';
import type { WorkMeta } from '@ao3track/core';
import { WORKS_PER_SEARCH } from '@ao3track/core/parse';
import type { Gateway } from './gateway.ts';
import type { MetaCache } from './cache.ts';
import type { Config } from './config.ts';

/**
 * One scheduler decides which works are due, instead of two independent full sweeps.
 *
 * Every work gets a due time from its own state:
 *   ongoing, updated in the last 30 days      -> every 3 h
 *   ongoing, updated 30-180 days ago          -> every 12 h
 *   ongoing, untouched for more than 180 days -> every 48 h
 *   complete, or untouched for 2+ years       -> every 7 days
 *   works AO3 does not return                 -> exponential back-off (x2 per miss, up to x32)
 *   works never fetched (just added)          -> due immediately
 * Only due works are fetched, oldest-due first, in slices of at most `sliceRequests` AO3 requests with an idle
 * gap in between; a slice stops the moment the limiter pauses.
 */

export type Tier = 'active' | 'mid' | 'dormant' | 'done';
export type ScheduleConfig = Config['schedule'];

const DAY = 86400_000;

/** `updated` comes from AO3 as "2026-08-01" (work page) or "05 Mar 2026" (blurb). */
export function parseUpdated(updated: string | null | undefined): number | null {
  if (!updated) return null;
  const t = Date.parse(updated);
  return Number.isNaN(t) ? null : t;
}

export function tierOf(meta: WorkMeta, now: number, s: ScheduleConfig): Tier {
  if (meta.complete) return 'done';
  const t = parseUpdated(meta.updated);
  if (t === null) return 'mid';
  const ageDays = Math.max(0, now - t) / DAY;
  if (ageDays <= s.activeDays) return 'active';
  if (ageDays <= s.dormantDays) return 'mid';
  if (ageDays <= s.abandonedDays) return 'dormant';
  return 'done';
}

export function intervalOf(tier: Tier, s: ScheduleConfig): number {
  return tier === 'active' ? s.activeMs : tier === 'mid' ? s.midMs : tier === 'dormant' ? s.dormantMs : s.doneMs;
}

export interface WorkRow { status: 'ok' | 'missing' | 'lost'; meta: WorkMeta | null; fetchedAt: number; attempts: number }

/** When a work is next due (epoch ms). 0 = never fetched, due right now. */
export function workDueAt(row: WorkRow | undefined, now: number, s: ScheduleConfig): { dueAt: number; tier: Tier | 'missing' | 'lost' | 'tracked' | 'unknown' } {
  if (!row) return { dueAt: 0, tier: 'unknown' };
  if (row.status === 'lost') return { dueAt: row.fetchedAt + s.lostMs, tier: 'lost' };
  const backoff = 2 ** Math.min(row.attempts, 5);
  if (!row.meta) return { dueAt: row.fetchedAt + s.missingMs * backoff, tier: 'missing' };
  const tier = tierOf(row.meta, now, s);
  return { dueAt: row.fetchedAt + intervalOf(tier, s) * backoff, tier };
}

/** For the dashboard: what the schedule is. */
export function describeSchedule(config: Pick<Config, 'schedule' | 'limiter'>) {
  const s = config.schedule, h = (ms: number) => Math.round((ms / 3600_000) * 100) / 100;
  return {
    tiers: [
      { id: 'active', label: `Ongoing, updated in the last ${s.activeDays} days`, everyHours: h(s.activeMs) },
      { id: 'mid', label: `Ongoing, updated ${s.activeDays}-${s.dormantDays} days ago`, everyHours: h(s.midMs) },
      { id: 'dormant', label: `Ongoing, not updated for ${s.dormantDays}+ days`, everyHours: h(s.dormantMs) },
      { id: 'done', label: `Complete, or not updated for ${s.abandonedDays}+ days`, everyHours: h(s.doneMs) },
    ],
    seriesEveryHours: h(s.seriesMs),
    trackedEveryDays: Math.round(s.trackedMs / 86400_000),
    lostEveryDays: Math.round(s.lostMs / 86400_000),
    missingBackoff: { baseHours: h(s.missingMs), maxMultiplier: 32 },
    newWorks: 'checked immediately',
    sliceRequests: s.sliceRequests,
    sliceGapSeconds: Math.round(s.sliceGapMs / 1000),
    sustainedRequestsPerMinute: Math.round((60_000 / config.limiter.refillMs) * 10) / 10,
  };
}

export interface Targets { works: number[]; series: number[]; /** Works with a reading position (scanned rarely, lowest priority). */ tracked?: number[] }
export type TargetSource = () => Promise<Targets>;

const isId = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n > 0;

/** Reading-list works and series plus watched works, as TrackSync reports them. */
export function tracksyncTargets(config: Pick<Config, 'tracksyncUrl' | 'internalToken'>): TargetSource {
  return async () => {
    if (!config.tracksyncUrl || !config.internalToken) throw new Error('TRACKSYNC_URL / INTERNAL_TOKEN not set');
    const get = async (path: string) => {
      const r = await fetch(`${config.tracksyncUrl}${path}`, { headers: { 'x-internal-token': config.internalToken ?? '' }, signal: AbortSignal.timeout(15_000) });
      if (!r.ok) throw new Error(`tracksync returned HTTP ${r.status} for ${path}`);
      return (await r.json()) as Record<string, unknown>;
    };
    const [rl, wt] = await Promise.allSettled([get('/internal/reading-list-targets'), get('/internal/watch-targets')]);
    if (rl.status === 'rejected' && wt.status === 'rejected') throw rl.reason;
    const works = new Set<number>(), series = new Set<number>(), tracked = new Set<number>();
    if (rl.status === 'fulfilled') {
      for (const w of (Array.isArray(rl.value.tracked) ? rl.value.tracked : [])) if (isId(w)) tracked.add(w);
      for (const w of (Array.isArray(rl.value.works) ? rl.value.works : [])) if (isId(w)) works.add(w);
      for (const s of (Array.isArray(rl.value.series) ? rl.value.series : [])) if (isId(s)) series.add(s);
    }
    if (wt.status === 'fulfilled') {
      for (const t of (Array.isArray(wt.value.works) ? wt.value.works : []) as { workid?: unknown }[]) if (isId(t?.workid)) works.add(t.workid);
    }
    for (const w of works) tracked.delete(w);   // reading-list and watched works follow the normal schedule
    return { works: [...works], series: [...series], tracked: [...tracked] };
  };
}

interface Item { kind: 'work' | 'series'; id: number; dueAt: number; heavy: boolean }

/** Slice budget for the monthly pass over tracked-only works: small, so it stays in the background. */
const TRACKED_SLICE_REQUESTS = 5;

export interface PassRecord { startedAt: number; finishedAt: number; durationMs: number; works: number; requests: number; rateLimited: number }
export interface PassProgress { startedAt: number; total: number; done: number; requests: number; rateLimited: number }
export interface SliceResult {
  at: number; works: number; series: number; requests: number; rateLimited: number;
  stoppedBy: 'done' | 'budget' | 'paused' | 'error' | 'idle'; error?: string;
}

export class Scheduler {
  running = false;
  lastSlice: SliceResult | null = null;
  lastError: string | null = null;
  nextRunAt: number | null = null;
  pass: (PassProgress & { base: { requests: number; rateLimited: number } }) | null = null;
  lastPass: PassRecord | null = null;
  /** Called after a slice that fetched something, so notifications / downloads follow new data quickly. */
  onFetched: (() => void) | null = null;
  private snapshot = { at: 0, dueNow: 0, nextDueAt: null as number | null, works: 0, series: 0, tiers: { active: 0, mid: 0, dormant: 0, done: 0, missing: 0, lost: 0, tracked: 0, unknown: 0, series: 0 } };
  private timer: NodeJS.Timeout | null = null;
  private current: Promise<SliceResult> | null = null;
  private skipUntil = new Map<string, number>();
  private forceBefore = 0;
  private stopped = false;
  private source: TargetSource;
  private now: () => number;

  constructor(private gw: Gateway, private cache: MetaCache, private config: Config, private log: Pick<FastifyBaseLogger, 'info' | 'warn'>, opts: { targets?: TargetSource; now?: () => number } = {}) {
    this.source = opts.targets ?? tracksyncTargets(config);
    this.now = opts.now ?? (() => Date.now());
    try {
      const saved = JSON.parse(cache.getKv('scheduler') ?? 'null') as { lastPass?: PassRecord; pass?: PassProgress } | null;
      if (saved?.lastPass) this.lastPass = saved.lastPass;
      if (saved?.pass) this.pass = { ...saved.pass, base: this.counters() };
    } catch { /* unreadable = none */ }
  }

  get enabled() { return !!(this.config.tracksyncUrl && this.config.internalToken && (this.config.refreshIntervalMs || this.config.watchIntervalMs)); }

  start() {
    if (!this.enabled) {
      this.log.info('scheduler disabled (needs TRACKSYNC_URL, INTERNAL_TOKEN and REFRESH_INTERVAL_HOURS or WATCH_INTERVAL_MINUTES > 0)');
      return;
    }
    this.stopped = false;
    this.arm(20_000);
  }

  stop() { this.stopped = true; if (this.timer) clearTimeout(this.timer); this.timer = null; }

  /** Look again soon (new works were added, a switch was flipped). `force` treats everything as due; slices still spread the work. */
  kick(force = false) {
    if (force) this.forceBefore = this.now();
    if (this.enabled && !this.stopped && !this.running) this.arm(1_000);
  }

  private arm(ms: number) {
    if (this.timer) clearTimeout(this.timer);
    this.nextRunAt = this.now() + ms;
    this.timer = setTimeout(() => void this.tick(), ms);
    this.timer.unref?.();
  }

  private async tick() {
    this.timer = null;
    const r = await this.runSlice().catch((e) => ({ at: this.now(), works: 0, series: 0, requests: 0, rateLimited: 0, stoppedBy: 'error', error: (e as Error).message } as SliceResult));
    if (this.stopped) return;
    const now = this.now();
    let wait: number;
    if (r.stoppedBy === 'paused') {
      const until = this.gw.pausedUntil() ?? now;
      wait = Math.max(5_000, until - now + 5_000 + Math.random() * 30_000);
    } else if (r.stoppedBy === 'budget') wait = this.config.schedule.sliceGapMs;
    else if (r.stoppedBy === 'error') wait = 120_000;
    else wait = Math.min(60_000, Math.max(5_000, (this.snapshot.nextDueAt ?? Infinity) - now));
    this.arm(wait);
  }

  private counters() {
    const s = this.gw.limiter.status();
    return { requests: s.totalRequests, rateLimited: s.totalRateLimited };
  }

  /** Works and series that are due, oldest-due first, plus tier counts. */
  plan(targets: Targets, now = this.now()) {
    const s = this.config.schedule;
    const rows = this.cache.getWorks(targets.works);
    const rows2 = this.cache.getWorks(targets.tracked ?? []);
    const items: Item[] = [];
    const tiers = { active: 0, mid: 0, dormant: 0, done: 0, missing: 0, lost: 0, tracked: 0, unknown: 0, series: targets.series.length };
    let nextDueAt: number | null = null;
    const consider = (item: Item, fetchedAt: number | null) => {
      let dueAt = item.dueAt;
      if (fetchedAt !== null && this.forceBefore > fetchedAt) dueAt = Math.min(dueAt, fetchedAt);
      const skip = this.skipUntil.get(`${item.kind}:${item.id}`);
      if (dueAt <= now) {
        if (skip && skip > now) return;
        items.push({ ...item, dueAt });
      } else if (nextDueAt === null || dueAt < nextDueAt) nextDueAt = dueAt;
    };
    for (const id of targets.works) {
      const row = rows.get(id);
      const { dueAt, tier } = workDueAt(row, now, s);
      tiers[tier]++;
      consider({ kind: 'work', id, dueAt, heavy: !!row && (row.status === 'missing' || row.attempts > 0) }, row?.fetchedAt ?? null);
    }
    // Series of followed works are read too, so their other parts can be found.
    const series = new Set(targets.series);
    for (const row of rows.values()) for (const s of row.meta?.series ?? []) series.add(s.id);
    tiers.series = series.size;
    for (const id of series) {
      const c = this.cache.getSeries(id);
      consider({ kind: 'series', id, dueAt: c ? c.fetchedAt + s.seriesMs : 0, heavy: false }, c?.fetchedAt ?? null);
    }
    items.sort((a, b) => a.dueAt - b.dueAt);
    // Tracked-only works: once a month each (a lost one at the lost interval), and only ever worked on when nothing else is due.
    const trackedItems: Item[] = [];
    const inList = new Set(targets.works);
    for (const id of targets.tracked ?? []) {
      if (inList.has(id)) continue;
      const row = rows2.get(id);
      tiers.tracked++;
      const dueAt = !row ? 0 : row.fetchedAt + (row.status === 'lost' ? s.lostMs : s.trackedMs);
      const skip = this.skipUntil.get(`work:${id}`);
      if (dueAt <= now && !(skip && skip > now)) trackedItems.push({ kind: 'work', id, dueAt, heavy: false });
      else if (dueAt > now && (nextDueAt === null || dueAt < nextDueAt)) nextDueAt = dueAt;
    }
    trackedItems.sort((a, b) => a.dueAt - b.dueAt);
    return { items, tracked: trackedItems, tiers, nextDueAt };
  }

  /** One bounded slice: fetch up to `sliceRequests` requests' worth of due items. Concurrent calls share one slice. */
  runSlice(): Promise<SliceResult> {
    if (this.current) return this.current;
    this.running = true;
    this.current = this.slice().finally(() => { this.current = null; this.running = false; });
    return this.current;
  }

  private async slice(): Promise<SliceResult> {
    const startedAt = this.now();
    const result: SliceResult = { at: startedAt, works: 0, series: 0, requests: 0, rateLimited: 0, stoppedBy: 'idle' };
    const before = this.counters();
    let accounted = false;
    const account = () => {
      if (accounted) return;
      accounted = true;
      const after = this.counters();
      result.requests = after.requests - before.requests;
      result.rateLimited = after.rateLimited - before.rateLimited;
      this.lastSlice = result;
      this.updatePass(result);
    };
    try {
      const targets = await this.source();
      let plan = this.plan(targets);
      this.record(targets, plan);
      if (this.gw.pausedUntil()) { result.stoppedBy = 'paused'; return result; }
      if (!plan.items.length) {
        this.finishPass();
        // Nothing else is due: a few tracked-only works (a reading position, no reading list), the oldest first.
        // A daily cap spreads even a first pass over thousands of never-seen works across weeks.
        const days = Math.max(1, this.config.schedule.trackedMs / 86400_000);
        // While works have never been looked at, go faster so a backlog is done in about a week.
        const backlog = plan.tracked.some((i) => i.dueAt === 0);
        const cap = Math.max(backlog ? 250 : 50, Math.ceil(((targets.tracked?.length ?? 0) / days) * 1.5));
        const dayKey = new Date(this.now()).toISOString().slice(0, 10);
        const [kd, kn] = (this.cache.getKv('trackedToday') ?? '').split(':');
        const usedToday = kd === dayKey ? Number(kn) || 0 : 0;
        const room = Math.max(0, cap - usedToday);
        if (plan.tracked.length && room > 0) {
          const batch = plan.tracked.slice(0, Math.min(TRACKED_SLICE_REQUESTS, room)).map((i) => i.id);
          this.cache.setKv('trackedToday', `${dayKey}:${usedToday + batch.length}`);
          await this.gw.request(batch, 'low');
          const now = this.cache.getWorks(batch);
          for (const id of batch) {
            const r = now.get(id);
            if (r && r.fetchedAt >= startedAt) result.works++;
            else this.skipUntil.set(`work:${id}`, this.now() + 30 * 60_000);
          }
          result.stoppedBy = this.gw.pausedUntil() ? 'paused' : plan.tracked.length > batch.length && room > batch.length ? 'budget' : 'done';
          account();
        }
        return result;
      }
      if (!this.pass) this.pass = { startedAt, total: plan.items.length, done: 0, requests: 0, rateLimited: 0, base: this.counters() };

      // Pick what fits in this slice's request budget.
      let budget = this.config.schedule.sliceRequests;
      const works: number[] = [], series: number[] = [];
      let exhausted = false;
      for (const it of plan.items) {
        if (it.kind === 'series') {
          if (budget < 1) { exhausted = true; break; }
          budget -= 1; series.push(it.id);
        } else {
          const newBatch = works.length % WORKS_PER_SEARCH === 0;
          // By page every work is one request; by search a batch of 20 is one request, plus one for each work that needs its page.
          const cost = this.config.checkVia === 'page' ? 1 : (newBatch ? 1 : 0) + (it.heavy ? 1 : 0);
          if (budget < cost) { exhausted = true; break; }
          budget -= cost; works.push(it.id);
        }
      }
      result.stoppedBy = exhausted ? 'budget' : 'done';

      for (let i = 0; i < works.length; i += WORKS_PER_SEARCH) {
        if (this.gw.pausedUntil()) { result.stoppedBy = 'paused'; break; }
        const chunk = works.slice(i, i + WORKS_PER_SEARCH);
        await this.gw.request(chunk, 'low');
        const now = this.cache.getWorks(chunk);
        for (const id of chunk) {
          const r = now.get(id);
          if (r && r.fetchedAt >= startedAt) result.works++;
          else this.skipUntil.set(`work:${id}`, this.now() + 30 * 60_000);
        }
      }
      for (const id of series) {
        if (result.stoppedBy === 'paused' || this.gw.pausedUntil()) { result.stoppedBy = 'paused'; break; }
        await this.gw.series(id, 'low', 0);
        const c = this.cache.getSeries(id);
        if (c && c.fetchedAt >= startedAt) result.series++; else this.skipUntil.set(`series:${id}`, this.now() + 30 * 60_000);
      }
      if (this.gw.pausedUntil()) result.stoppedBy = 'paused';
      account();

      plan = this.plan(targets);
      this.record(targets, plan);
      if (!plan.items.length) this.finishPass();
      if (result.works + result.series) this.onFetched?.();
      this.lastError = null;
    } catch (e) {
      result.stoppedBy = 'error';
      result.error = this.lastError = (e as Error).message;
      this.log.warn({ err: e }, 'scheduler slice failed');
    } finally {
      account();
      if (result.works + result.series || result.rateLimited) {
        this.log.info({ works: result.works, series: result.series, requests: result.requests, rateLimited: result.rateLimited, stoppedBy: result.stoppedBy, dueNow: this.snapshot.dueNow }, 'scheduler slice finished');
      }
    }
    return result;
  }

  private record(targets: Targets, plan: ReturnType<Scheduler['plan']>) {
    this.snapshot = { at: this.now(), dueNow: plan.items.length, nextDueAt: plan.nextDueAt, works: targets.works.length, series: targets.series.length, tiers: plan.tiers };
    if (this.pass) this.pass.total = Math.max(this.pass.total, this.pass.done + plan.items.length);
  }

  private updatePass(r: SliceResult) {
    if (this.pass) {
      const c = this.counters();
      this.pass.done += r.works + r.series;
      this.pass.requests = c.requests - this.pass.base.requests;
      this.pass.rateLimited = c.rateLimited - this.pass.base.rateLimited;
    }
    this.persist();
  }

  private finishPass() {
    if (!this.pass) return;
    const c = this.counters(), now = this.now();
    this.lastPass = {
      startedAt: this.pass.startedAt, finishedAt: now, durationMs: now - this.pass.startedAt, works: this.pass.done,
      requests: c.requests - this.pass.base.requests, rateLimited: c.rateLimited - this.pass.base.rateLimited,
    };
    this.pass = null;
    this.log.info(this.lastPass, 'scheduler pass finished (nothing is due)');
  }

  private persist() {
    try {
      const pass = this.pass ? { startedAt: this.pass.startedAt, total: this.pass.total, done: this.pass.done, requests: this.pass.requests, rateLimited: this.pass.rateLimited } : null;
      this.cache.setKv('scheduler', JSON.stringify({ lastPass: this.lastPass, pass }));
    } catch { /* cache closed */ }
  }

  status() {
    const { at, ...snap } = this.snapshot;
    return {
      enabled: this.enabled, running: this.running, nextRunAt: this.nextRunAt, lastError: this.lastError,
      lastSlice: this.lastSlice, checkedAt: at || null,
      dueNow: snap.dueNow, nextDueAt: snap.nextDueAt, works: snap.works, series: snap.series, tiers: snap.tiers,
      pass: this.pass ? { startedAt: this.pass.startedAt, total: this.pass.total, done: this.pass.done, requests: this.pass.requests, rateLimited: this.pass.rateLimited } : null,
      lastPass: this.lastPass,
      schedule: describeSchedule(this.config),
    };
  }
}
