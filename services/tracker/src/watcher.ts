import type { FastifyBaseLogger } from 'fastify';
import { sendNtfy, type NtfyTarget, type WorkMeta } from '@ao3track/core';
import type { Gateway } from './gateway.ts';
import type { MetaCache } from './cache.ts';
import type { Downloader } from './downloader.ts';
import type { Config } from './config.ts';
import type { Scheduler } from './scheduler.ts';
import { isCategory, type Category } from './library.ts';

export interface WatchUser { userid: number; notify: boolean; download: Category | null; ntfy: NtfyTarget | null }
export interface WatchTarget { workid: number; users: WatchUser[] }

/** What identifies one version of a work. The blurb's date is day-level, so chapters and words catch same-day edits. */
export const workSig = (m: WorkMeta) => `${m.chaptersPublished ?? ''}|${m.updated ?? ''}|${m.words ?? ''}`;

/** Never fetch more than this many never-seen works on a watch run's own account; the scheduler spreads the rest. */
const UNSEEN_CAP = 40;

/**
 * Acts on the works people asked to be told about / save when a new version appears. It reads the metadata cache;
 * the Scheduler keeps that cache fresh at its own pace, so a watch run costs (almost) no AO3 requests:
 * an ntfy message per user, and an EPUB in the chosen library. First sight of a work only records
 * its current version (no notification), so turning a switch on never floods you.
 */
export class Watcher {
  running = false;
  lastRun: number | null = null;
  lastResult: { works: number; notified: number; downloaded: number; error?: string } | null = null;
  private timer: NodeJS.Timeout | null = null;
  private again: 'full' | 'quick' | null = null;
  scheduler: Scheduler | null = null;

  constructor(private gw: Gateway, private cache: MetaCache, private downloader: Downloader, private config: Config, private log: FastifyBaseLogger, private ntfyFetch: typeof fetch = fetch) {}

  get enabled() { return !!(this.config.tracksyncUrl && this.config.internalToken); }

  start() {
    if (!this.enabled || !this.config.watchIntervalMs) {
      this.log.info('update watcher disabled (needs TRACKSYNC_URL, INTERNAL_TOKEN and WATCH_INTERVAL_MINUTES > 0)');
      return;
    }
    this.timer = setTimeout(() => void this.loop(), 60_000);
  }

  stop() { if (this.timer) clearTimeout(this.timer); }

  private async loop() {
    await this.runOnce().catch(() => {});
    this.timer = setTimeout(() => void this.loop(), this.config.watchIntervalMs);
  }

  async targets(): Promise<WatchTarget[]> {
    const r = await fetch(`${this.config.tracksyncUrl}/internal/watch-targets`, { headers: { 'x-internal-token': this.config.internalToken ?? '' }, signal: AbortSignal.timeout(15_000) });
    if (!r.ok) throw new Error(`tracksync returned HTTP ${r.status}`);
    const { works } = (await r.json()) as { works: WatchTarget[] };
    return works.filter((w) => Number.isInteger(w.workid) && w.workid > 0).map((w) => ({ ...w, users: w.users.map((u) => ({ ...u, download: isCategory(u.download) ? u.download : null })) }));
  }

  /**
   * Evaluates every watched work against the cache. `quick` only looks up works the cache has never seen
   * (used right after someone flips a switch); a full run also lets the scheduler fetch one slice of due works first.
   */
  async runOnce(opts: { quick?: boolean } = {}) {
    if (this.running) { this.again = opts.quick && this.again !== 'full' ? 'quick' : 'full'; return this.lastResult; }
    this.running = true;
    const result = { works: 0, notified: 0, downloaded: 0 } as NonNullable<Watcher['lastResult']>;
    try {
      const targets = await this.targets();
      result.works = targets.length;
      this.cache.pruneWatch(targets.map((t) => t.workid));
      const ids = targets.map((t) => t.workid);
      if (!opts.quick && this.scheduler) await this.scheduler.runSlice();
      // Works never seen get a baseline right away (a few); the scheduler picks up the rest in bounded slices.
      const cachedNow = this.cache.getWorks(ids);
      const unseen = ids.filter((id) => !cachedNow.has(id)).slice(0, UNSEEN_CAP);
      if (unseen.length) await this.gw.refresh(unseen, Number.POSITIVE_INFINITY);
      const known = this.cache.getWorks(ids);
      for (const t of targets) {
        const meta = known.get(t.workid)?.meta;
        if (!meta) continue;
        const sig = workSig(meta);
        for (const u of t.users) if (u.notify && u.ntfy) result.notified += await this.notify(u, meta, sig);
        const wanted = new Set(t.users.map((u) => u.download).filter((c): c is Category => !!c));
        for (const category of wanted) result.downloaded += await this.save(t.workid, category, meta, sig);
      }
      this.log.info(result, 'watch run finished');
    } catch (e) {
      result.error = (e as Error).message;
      this.log.warn({ err: e }, 'watch run failed');
    } finally {
      this.running = false;
      this.lastRun = Date.now();
      this.lastResult = result;
    }
    const next = this.again; this.again = null;
    if (next) void this.runOnce({ quick: next === 'quick' });
    return result;
  }

  private async notify(u: WatchUser, meta: WorkMeta, sig: string): Promise<number> {
    const prev = this.cache.getNotified(u.userid, meta.workid);
    if (prev === sig) return 0;
    if (prev === null) { this.cache.setNotified(u.userid, meta.workid, sig); return 0; } // baseline
    const chapters = meta.chaptersPublished != null ? `Chapter ${meta.chaptersPublished}${meta.chaptersTotal ? `/${meta.chaptersTotal}` : ''}` : 'New version';
    try {
      await sendNtfy(u.ntfy!, {
        title: `Updated: ${meta.title}`,
        message: [chapters, meta.authors.join(', ') && `by ${meta.authors.join(', ')}`, meta.words != null && `${meta.words.toLocaleString('en-US')} words`, meta.complete && 'Complete'].filter(Boolean).join(' · '),
        click: `https://archiveofourown.org/works/${meta.workid}`,
        tags: ['books'],
      }, this.ntfyFetch);
      this.cache.setNotified(u.userid, meta.workid, sig);
      return 1;
    } catch (e) {
      // Not recorded as sent, so the next run tries again.
      this.log.warn({ err: e, userid: u.userid, workid: meta.workid }, 'ntfy notification failed');
      return 0;
    }
  }

  private async save(workid: number, category: Category, meta: WorkMeta, sig: string): Promise<number> {
    if (!this.downloader.enabled(category)) {
      this.log.warn({ workid, category }, `auto-download wanted but LIBRARY_DIR_${category.toUpperCase()} is not set`);
      return 0;
    }
    if (this.cache.getDownloaded(workid, category)?.sig === sig) return 0;
    return (await this.downloader.download(workid, category, meta, sig)) ? 1 : 0;
  }
}
