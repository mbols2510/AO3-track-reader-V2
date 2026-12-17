import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { RateLimitedError, Ao3HttpError, type FetchLike } from '@ao3track/core';
import { MetaCache } from './cache.ts';
import { Gateway } from './gateway.ts';
import { Refresher } from './refresher.ts';
import { UpdateChecker } from './updates.ts';
import { Downloader } from './downloader.ts';
import { Watcher, workSig } from './watcher.ts';
import { Scheduler } from './scheduler.ts';
import { Ao3Session } from './session.ts';
import { isCategory } from './library.ts';
import type { Config } from './config.ts';

const same = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export type TrackerApp = FastifyInstance & { gateway: Gateway; refresher: Refresher; updates: UpdateChecker; watcher: Watcher; downloader: Downloader; scheduler: Scheduler };

export type TrackerExtras = { ntfyFetch?: typeof fetch; imageFetch?: typeof fetch; /** Register /healthz (off when another service in the same server already has one). */ healthz?: boolean };

/** Standalone tracker (tests, or running it on its own). */
export async function buildApp(config: Config, fetchImpl?: FetchLike, githubFetch?: typeof fetch, extras: TrackerExtras = {}): Promise<TrackerApp> {
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info' } });
  let parts!: TrackerParts;
  await app.register(async (scope) => { parts = await mountTracker(scope, config, fetchImpl, githubFetch, extras); });
  return Object.assign(app, parts) as unknown as TrackerApp;
}

export type TrackerParts = { gateway: Gateway; refresher: Refresher; updates: UpdateChecker; watcher: Watcher; downloader: Downloader; scheduler: Scheduler };

/** Adds every tracker route to `app`. Call it inside `app.register(...)` so its hooks stay scoped to these routes. */
export async function mountTracker(app: FastifyInstance, config: Config, fetchImpl?: FetchLike, githubFetch?: typeof fetch, extras: TrackerExtras = {}): Promise<TrackerParts> {
  const cache = new MetaCache(config.dbPath);
  const gw = new Gateway(cache, config, fetchImpl);
  const scheduler = new Scheduler(gw, cache, config, app.log);
  const refresher = new Refresher(scheduler, config);
  const updates = new UpdateChecker(config, githubFetch);
  const downloader = new Downloader(gw, cache, config, app.log, extras.imageFetch);
  const watcher = new Watcher(gw, cache, downloader, config, app.log, extras.ntfyFetch);
  watcher.scheduler = scheduler;
  // New data in the cache: let the watcher notify / download without waiting for its own timer (no AO3 requests of its own).
  scheduler.onFetched = () => { if (watcher.enabled && config.watchIntervalMs > 0) void watcher.runOnce({ quick: true }).catch(() => {}); };

  gw.onRateLimited = (i) => app.log.warn({ ao3: i }, 'AO3 refused a request');
  let loggedPause = 0;
  gw.limiter.onStatus((s) => {
    if (s.pausedUntil && s.consecutiveRateLimits && s.pausedUntil !== loggedPause) {
      loggedPause = s.pausedUntil;
      app.log.warn({ until: new Date(s.pausedUntil).toISOString(), consecutive: s.consecutiveRateLimits, rateFactor: s.rateFactor }, 'AO3 rate limit reached — pausing all requests');
    }
  });

  app.addHook('onRequest', async (req, reply) => {
    const o = req.headers.origin;
    if (o && (/^(chrome|moz)-extension:\/\//.test(o) || config.corsOrigins.includes(o) || config.corsOrigins.includes('*'))) {
      reply.header('Access-Control-Allow-Origin', o).header('Vary', 'Origin')
        .header('Access-Control-Allow-Headers', 'Content-Type, X-Api-Key, Authorization').header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    }
    if (req.method === 'OPTIONS') return reply.code(204).send();
    // Optional API key: keeps strangers from using your tracker (and your AO3 request budget).
    if (config.apiKey && req.url.startsWith('/api/')) {
      const auth = req.headers.authorization;
      const given = String(req.headers['x-api-key'] ?? (auth?.startsWith('Bearer ') ? auth.slice(7) : ''));
      const internal = String(req.headers['x-internal-token'] ?? '');
      if (!same(given, config.apiKey) && !(config.internalToken && same(internal, config.internalToken))) {
        return reply.code(401).send({ error: 'API key required' });
      }
    }
  });

  const q = (req: { query: unknown }) => req.query as Record<string, string | undefined>;
  const ids = (s?: string) => (s ?? '').split(',').map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n > 0);

  /** A work a person just opened (high priority) is re-checked when it is older than the most frequent schedule tier, not only after the cache TTL. */
  const openedMaxAge = (high: boolean) => (high ? Math.min(config.cacheTtlMs, config.schedule.activeMs) : undefined);

  /**
   * GET /api/works?ids=1,2,3[&priority=high][&wait=10][&maxAge=hours][&cacheOnly=1]
   * Returns cached metadata immediately; stale/unknown ids are queued and listed in `pending`.
   * cacheOnly=1 returns only what's cached and never contacts AO3.
   */
  app.get('/api/works', async (req) => {
    const p = q(req);
    return gw.works(ids(p.ids), {
      priority: p.priority === 'high' ? 'high' : 'low',
      waitMs: Math.min(Number(p.wait ?? 0), 60) * 1000,
      maxAgeMs: p.maxAge !== undefined ? Number(p.maxAge) * 3600_000 : openedMaxAge(p.priority === 'high'),
      cacheOnly: p.cacheOnly === '1' || p.cacheOnly === 'true',
    });
  });

  app.post('/api/works', async (req) => {
    const b = (req.body ?? {}) as { ids?: number[]; priority?: string; wait?: number; maxAge?: number; cacheOnly?: boolean };
    return gw.works(b.ids ?? [], {
      priority: b.priority === 'high' ? 'high' : 'low',
      waitMs: Math.min(Number(b.wait ?? 0), 60) * 1000,
      maxAgeMs: b.maxAge !== undefined ? b.maxAge * 3600_000 : openedMaxAge(b.priority === 'high'),
      cacheOnly: b.cacheOnly === true,
    });
  });

  app.get<{ Params: { id: string } }>('/api/series/:id', async (req, reply) => {
    const p = q(req);
    const s = await gw.series(Number(req.params.id), p.priority === 'high' ? 'high' : 'low', undefined, p.cacheOnly === '1' || p.cacheOnly === 'true');
    return s ?? reply.code(404).send({ error: 'Series not found or not yet fetched' });
  });

  app.get('/api/status', async () => ({
    limiter: gw.limiter.status(),
    lastError: gw.lastError,
    lastRateLimit: gw.lastRateLimit,
    fetchVia: config.byparrUrl ? 'byparr' : 'direct',
    onDemand: gw.queueStatus(),
    cache: cache.stats(),
    watcher: {
      enabled: watcher.enabled && config.watchIntervalMs > 0, running: watcher.running, lastRun: watcher.lastRun, lastResult: watcher.lastResult, intervalMinutes: config.watchIntervalMs / 60_000,
      libraries: { regular: !!config.libraryDirs.regular, adult: !!config.libraryDirs.adult },
      lastDownloadError: downloader.lastError, lastSaved: downloader.lastSaved, booksSaved: downloader.total,
    },
    refresher: { enabled: refresher.enabled, running: refresher.running, lastRun: refresher.lastRun, lastResult: refresher.lastResult, intervalHours: refresher.intervalHours },
    scheduler: scheduler.status(),
    ao3: gw.session.describe(),
  }));

  /** Look at the reading list now. ?force=1 treats every work as due (still fetched in bounded slices). */
  app.post('/api/refresh', async (req) => {
    void refresher.runOnce(q(req).force === '1');
    return { started: true };
  });

  // ---- the AO3 login cookie (saved by the dashboard; never returned, never logged) ----
  app.put('/api/ao3-cookie', async (req, reply) => {
    const { cookie, error } = Ao3Session.normalise((req.body as { cookie?: unknown } | null)?.cookie);
    if (!cookie) return reply.code(400).send({ error });
    gw.session.set(cookie);
    return reply.code(204).send();
  });

  app.delete('/api/ao3-cookie', async (_req, reply) => {
    gw.session.clear();
    return reply.code(204).send();
  });

  /**
   * POST /api/library/save {workid, category} — save a work as an EPUB into the regular/adult library now,
   * at high priority. Waits for the file; 200 {ok, path, title}.
   */
  app.post('/api/library/save', async (req, reply) => {
    const b = (req.body ?? {}) as { workid?: unknown; category?: unknown };
    const workid = Number(b.workid);
    if (!Number.isInteger(workid) || workid <= 0) return reply.code(400).send({ error: 'workid must be a positive number' });
    if (!isCategory(b.category)) return reply.code(400).send({ error: 'category must be "regular" or "adult"' });
    const category = b.category;
    if (!downloader.enabled(category)) {
      return reply.code(409).send({ error: `No ${category} library folder is set on the server (LIBRARY_DIR_${category.toUpperCase()}), so this work cannot be saved there.` });
    }
    const limited = (until: number) => reply.code(503).send({ error: 'AO3 is rate limiting this server; try again later.', retryAt: until });
    const pausedUntil = gw.pausedUntil();
    if (pausedUntil) return limited(pausedUntil);
    try {
      const got = await gw.works([workid], { priority: 'high', waitMs: 30_000 });
      const meta = got.works[0];
      if (!meta) {
        if (got.lost.includes(workid)) return reply.code(404).send({ error: 'This work is lost: AO3 reports it no longer exists (deleted or removed).' });
        if (got.missing.includes(workid)) return reply.code(404).send({ error: 'AO3 does not show this work (restricted, deleted or hidden). Add an AO3 login cookie to reach restricted works.' });
        const until = gw.pausedUntil();
        if (until) return limited(until);
        return reply.code(504).send({ error: 'AO3 did not answer in time; try again in a moment.' });
      }
      const path = await downloader.save(workid, category, meta, workSig(meta), 'high');
      return { ok: true, path, title: meta.title };
    } catch (e) {
      if (e instanceof RateLimitedError) return limited(e.retryAt);
      if (e instanceof Ao3HttpError && e.status === 404) return reply.code(404).send({ error: 'AO3 has no download for this work (deleted, hidden or restricted).' });
      if (e instanceof Ao3HttpError && e.status === 401) return reply.code(404).send({ error: 'This work needs an AO3 login (the saved cookie is missing or has expired).' });
      downloader.lastError = `${workid}: ${(e as Error).message}`;
      req.log.warn({ err: e, workid }, 'library save failed');
      return reply.code(502).send({ error: `Saving failed: ${(e as Error).message}` });
    }
  });

  /** Check the watched works now (TrackSync calls this when someone turns on notifications or auto-download). */
  app.post('/api/watch/run', async (req) => {
    void watcher.runOnce({ quick: (req.query as Record<string, string | undefined>).full !== '1' });
    scheduler.kick();
    return { started: true };
  });

  /** Newest desktop-reader release, for the reader's update check (on by default; set GITHUB_REPO empty to turn off). */
  app.get('/api/app-update', async (req) => {
    if (!updates.configured) return { configured: false };
    const { release, error } = await updates.latest(q(req).force === '1');
    return { configured: true, error, ...(release ? { version: release.version, name: release.name, notes: release.notes, url: release.url, publishedAt: release.publishedAt, files: release.assets.map(({ name, size, sha256 }) => ({ name, size, ...(sha256 ? { sha256 } : {}) })) } : {}) };
  });

  app.get<{ Params: { name: string } }>('/api/app-update/download/:name', async (req, reply) => {
    if (!updates.configured) return reply.code(404).send({ error: 'Updates are not configured (GITHUB_REPO)' });
    const r = await updates.download(req.params.name).catch(() => null);
    if (!r) return reply.code(404).send({ error: 'No such file in the latest release' });
    reply.header('Content-Type', 'application/octet-stream').header('Content-Disposition', `attachment; filename="${req.params.name.replace(/"/g, '')}"`);
    const len = r.headers.get('content-length');
    if (len) reply.header('Content-Length', len);
    const { Readable } = await import('node:stream');
    return reply.send(Readable.fromWeb(r.body as import('node:stream/web').ReadableStream));
  });

  if (extras.healthz !== false) app.get('/healthz', async () => ({ ok: true }));

  if (config.downloadsDir && existsSync(config.downloadsDir)) {
    await app.register(fastifyStatic, { root: config.downloadsDir, prefix: '/downloads/', list: true });
  }

  app.addHook('onReady', async () => { scheduler.start(); watcher.start(); });
  app.addHook('onClose', async () => { scheduler.stop(); watcher.stop(); cache.close(); });
  return { gateway: gw, refresher, updates, watcher, downloader, scheduler };
}
