import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, type Db } from '../../tracksync/src/db.ts';
import { loadConfig as loadSyncConfig } from '../../tracksync/src/config.ts';
import { fastifyOptions, mountTracksync } from '../../tracksync/src/app.ts';
import { loadConfig as loadTrackerConfig } from '../../tracker/src/config.ts';
import { mountTracker, type TrackerParts } from '../../tracker/src/app.ts';
import { loadServerConfig, type ServerConfig } from './config.ts';
import pkg from '../package.json' with { type: 'json' };
import { importSqliteFiles } from './pgcopy.ts';
import { BackupManager, applyPendingRestore, makeGuards, mountBackupRoutes } from './backup.ts';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = [join(here, 'web'), join(here, '..', 'src', 'web')].find((p) => existsSync(join(p, 'index.html')));

export interface Server {
  app: FastifyInstance;
  db: Db;
  backups: BackupManager;
  tracker: TrackerParts;
  config: ServerConfig;
  close(): Promise<void>;
}

/** Everything in one process: sync API, tracker gateway/watcher, dashboard. */
export interface ServerOptions {
  /** Called after a restore has been staged, to bring the process down so the new files get applied. Default: SIGTERM after a second. */
  restart?: () => void;
}

const defaultRestart = () => { setTimeout(() => process.kill(process.pid, 'SIGTERM'), 1000).unref(); };

export async function buildServer(env: NodeJS.ProcessEnv = process.env, opts: ServerOptions = {}): Promise<Server> {
  const config = loadServerConfig(env);
  // A restore staged from the dashboard is applied here, before anything opens the databases.
  const restored = applyPendingRestore(config.dataDir, { syncDb: config.syncDb, trackerDb: config.trackerDb });
  // Both halves run in this process, so they share a throw-away secret unless one is configured.
  const internalToken = env.INTERNAL_TOKEN?.trim() || randomBytes(24).toString('hex');
  const syncCfg = loadSyncConfig({ ...env, PORT: String(config.port), DB_PATH: config.syncDb, INTERNAL_TOKEN: internalToken, TRACKER_URL: config.selfUrl });
  const trackerCfg = loadTrackerConfig({ ...env, PORT: String(config.port), DB_PATH: config.trackerDb, INTERNAL_TOKEN: internalToken, TRACKSYNC_URL: config.selfUrl,
    DOWNLOADS_DIR: env.DOWNLOADS_DIR ?? (existsSync('/app/downloads') ? '/app/downloads' : undefined) });
  // Switching to PostgreSQL (or restoring a backup while on it) loads the SQLite files into it.
  // What a restore put in place is noted on disk until it is in PostgreSQL, so a failed start doesn't lose it.
  const marker = join(config.dataDir, 'restore-import.json');
  if (process.env.DATABASE_URL && restored?.applied.length) writeFileSync(marker, JSON.stringify(restored.applied));
  const pendingImport = existsSync(marker) ? (JSON.parse(readFileSync(marker, 'utf8')) as string[]) : null;
  const imported = process.env.DATABASE_URL ? importSqliteFiles(process.env.DATABASE_URL, config, pendingImport) : 0;
  if (process.env.DATABASE_URL) rmSync(marker, { force: true });
  const db = openDb(config.syncDb);

  const app = Fastify(fastifyOptions(syncCfg));
  if (imported) app.log.warn(`Copied ${imported} rows from the SQLite files into PostgreSQL. The files are left as they were.`);
  if (restored?.error) app.log.error(`Pending restore failed and was set aside: ${restored.error}`);
  else if (restored) app.log.warn(`Restored from a backup (${restored.applied.join(', ')}). The previous databases were kept as *.pre-restore.`);

  // Browser preflights can hit any route, so answer them once for the whole server.
  const origins = new Set([...(syncCfg.corsOrigins === '*' ? [] : syncCfg.corsOrigins), ...trackerCfg.corsOrigins]);
  const anyOrigin = syncCfg.corsOrigins === '*' || trackerCfg.corsOrigins.includes('*');
  app.addHook('onRequest', async (req, reply) => {
    if (req.method !== 'OPTIONS') return;
    const o = req.headers.origin;
    if (o && (anyOrigin || origins.has(o) || /^(chrome|moz|ms-browser|safari-web)-extension:\/\//i.test(o))) {
      reply.header('Access-Control-Allow-Origin', o).header('Vary', 'Origin').header('Access-Control-Allow-Credentials', 'true')
        .header('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Api-Key').header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS').header('Access-Control-Max-Age', '604800');
    }
    return reply.code(204).send();
  });

  let tracker!: TrackerParts;
  await app.register(async (scope) => { await mountTracksync(scope, db, syncCfg, { healthz: false, dashboard: false }); });
  await app.register(async (scope) => { tracker = await mountTracker(scope, trackerCfg, undefined, undefined, { healthz: false }); });
  app.get('/healthz', async () => ({ ok: true }));

  // Backups and the combined system view. Scoped, with their own sign-in check (same credentials as /api/v2).
  const backups = new BackupManager(db, { dataDir: config.dataDir, backupDir: config.backupDir, settingsPath: config.backupSettingsPath, syncDb: config.syncDb, trackerDb: config.trackerDb }, { log: app.log });
  const guards = makeGuards(db);
  await app.register(async (scope) => {
    scope.addHook('onSend', async (_req, reply, payload) => { reply.header('Cache-Control', 'no-store'); return payload; });
    mountBackupRoutes(scope, backups, guards, opts.restart ?? defaultRestart);

    /** Everything the Overview page needs: the tracker's status (in-process, over loopback) plus backups. */
    scope.get('/api/v2/system', { preHandler: guards.requireUser }, async (req) => {
      const r = await fetch(`${config.selfUrl}/api/status`, { headers: { 'x-internal-token': internalToken }, signal: AbortSignal.timeout(5000) }).catch(() => null);
      const tracker = r?.ok ? await r.json().catch(() => null) : null;
      const owner = guards.isOwner(req);
      return {
        version: pkg.version, serverTime: new Date().toISOString(), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        tracker, trackerOk: !!tracker, isOwner: owner,
        backup: owner ? await backups.status() : null,
      };
    });
  });
  app.addHook('onReady', async () => { backups.start(); });
  app.addHook('onClose', async () => { await backups.stop(); });

  if (webRoot) await app.register(fastifyStatic, { root: webRoot, prefix: '/', index: ['index.html'], cacheControl: false, decorateReply: false,
    // A CDN in front (Cloudflare) caches .js and .css for hours unless told not to, which leaves browsers on an old dashboard after an upgrade.
    setHeaders: (reply) => { reply.header('Cache-Control', 'no-store'); } });

  return {
    app, db, backups, tracker, config,
    async close() { await app.close(); db.close(); },
  };
}
