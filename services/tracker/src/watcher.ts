import type { FastifyBaseLogger } from 'fastify';
import { sendNtfy, type NtfyTarget, type WorkMeta } from '@ao3track/core';
import type { ChapterLink } from '@ao3track/core/parse';
import type { Gateway } from './gateway.ts';
import type { MetaCache } from './cache.ts';
import type { Downloader } from './downloader.ts';
import type { Config } from './config.ts';
import type { Scheduler } from './scheduler.ts';
import { isCategory, type Category } from './library.ts';

export interface WatchUser { userid: number; notify: boolean; download: Category | null; ntfy: NtfyTarget | null }
export interface WatchTarget { workid: number; users: WatchUser[] }

/** What identifies one version of a work. The blurb's date is day-level, so chapters and words catch same-day edits. */
export const workSig = (m: WorkMeta) => normalizeSig(`${m.chaptersPublished ?? ''}|${m.updated ?? ''}|${m.words ?? ''}`);

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * AO3 shows the same date two ways: "03 Apr 2017" in search blurbs and "2017-04-03" on the work page. The tracker reads
 * either, depending on how a work was fetched, so a version is compared with the date in one format (ISO). Without this
 * a change of how works are fetched looked like an update to every work and sent a notification for each.
 */
export function normalizeSig(sig: string): string {
  const parts = sig.split('|');
  const m = /^(\d{1,2}) ([A-Za-z]{3})[a-z]* (\d{4})$/.exec((parts[1] ?? '').trim());
  const mi = m ? MONTHS.indexOf(m[2].toLowerCase()) : -1;
  if (m && mi >= 0) parts[1] = `${m[3]}-${String(mi + 1).padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return parts.join('|');
}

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

  /** Puts every known work of a listed series (or of a listed work's series) on that user's reading list. Cache only: no AO3 requests. */
  private async followSeries() {
    const headers = { 'x-internal-token': this.config.internalToken ?? '', 'content-type': 'application/json' };
    const r = await fetch(`${this.config.tracksyncUrl}/internal/series-sources`, { headers, signal: AbortSignal.timeout(15_000) });
    if (!r.ok) return;
    const { users } = (await r.json()) as { users?: { userid: number; works: number[]; series: number[] }[] };
    for (const u of users ?? []) {
      const from = new Map<number, number | null>(u.series.map((id) => [id, null]));
      for (const [workid, row] of this.cache.getWorks(u.works)) for (const s of row.meta?.series ?? []) if (from.get(s.id) == null) from.set(s.id, workid);
      const offers: { workid: number; from: number | null }[] = [];
      for (const [seriesid, source] of from) for (const workid of this.cache.getSeries(seriesid)?.meta.workIds ?? []) offers.push({ workid, from: source });
      if (!offers.length) continue;
      const res = await fetch(`${this.config.tracksyncUrl}/internal/series-add`, { method: 'POST', headers, body: JSON.stringify({ userid: u.userid, offers }), signal: AbortSignal.timeout(30_000) });
      const added = res.ok ? ((await res.json()) as { added: number }).added : 0;
      if (added) this.log.info({ userid: u.userid, added }, 'added series works to the reading list');
    }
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
      if (this.config.followSeries) await this.followSeries().catch((e) => this.log.warn({ err: e }, 'following series failed'));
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
        let index: Promise<ChapterLink[]> | undefined; // fetched once, only if someone is actually told
        const chapterList = () => (index ??= this.gw.chapters(t.workid));
        for (const u of t.users) if (u.notify && u.ntfy) result.notified += await this.notify(u, meta, sig, chapterList);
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

  /** One message per update that added chapters. Edits to existing text (words, date) are recorded quietly. */
  private async notify(u: WatchUser, meta: WorkMeta, sig: string, chapterList: () => Promise<ChapterLink[]>): Promise<number> {
    const prev = this.cache.getNotified(u.userid, meta.workid);
    const before = prev === null ? NaN : Number.parseInt(prev.split('|')[0] ?? '', 10);
    const now = meta.chaptersPublished;
    // First sight (or a count we never knew) is a baseline; so is anything that didn't add a chapter.
    if (now == null || !(now > before)) {
      if (prev !== sig) this.cache.setNotified(u.userid, meta.workid, sig);
      return 0;
    }
    const first = before + 1;
    const added = (await chapterList()).filter((c) => c.number >= first && c.number <= now);
    const range = first === now ? `Chapter ${now}` : `Chapters ${first}-${now}`;
    const head = [meta.fandoms.slice(0, 2).join(' / '), `${range}${meta.chaptersTotal ? ` of ${meta.chaptersTotal}` : ''}`, meta.authors.length && `by ${meta.authors.join(', ')}`, meta.complete && 'Complete'].filter(Boolean).join(' · ');
    const shown = added.slice(0, 10).map((c) => `${c.number}. ${c.title}`);
    if (added.length > 10) shown.push(`and ${added.length - 10} more`);
    const work = `https://archiveofourown.org/works/${meta.workid}`;
    try {
      await sendNtfy(u.ntfy!, {
        title: `Updated: ${meta.title}`,
        message: [head, ...shown].join('\n'),
        click: added[0] ? `${work}/chapters/${added[0].chapterid}` : work,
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
    const had = this.cache.getDownloaded(workid, category)?.sig;
    if (had !== undefined && normalizeSig(had) === sig) return 0;
    return (await this.downloader.download(workid, category, meta, sig)) ? 1 : 0;
  }
}
