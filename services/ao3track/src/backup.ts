import { DatabaseSync } from 'node:sqlite';
import { constants as fsc, createReadStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, copyFileSync, unlinkSync, writeFileSync, accessSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, unlink, writeFile, statfs, access } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { strToU8, strFromU8, unzipSync, zipSync } from 'fflate';
import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import pkg from '../package.json' with { type: 'json' };
import type { Db } from '../../tracksync/src/db.ts';
import { MetaCache } from '../../tracker/src/cache.ts';
import { exportToSqlite } from './pgcopy.ts';
import { Auth, type UserRow } from '../../tracksync/src/auth.ts';

// ---------------------------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------------------------

export type Frequency = 'daily' | 'weekly' | 'everyNHours';
export interface BackupSettings {
  enabled: boolean;
  frequency: Frequency;
  /** 0 = Sunday … 6 = Saturday (used by 'weekly'). */
  weekday: number;
  /** Used by 'everyNHours'. */
  everyHours: number;
  /** 'HH:MM' in the server's local timezone (daily and weekly). */
  time: string;
  /** Keep the newest N backups; older ones are deleted. The newest PROTECTED_NEWEST are always kept. */
  keepLast: number;
  /** Also delete backups older than this many days (null = never by age). */
  maxAgeDays: number | null;
  includeTracker: boolean;
}

/** However aggressive the retention settings are, the newest backups are never pruned. */
export const PROTECTED_NEWEST = 3;

export const defaultSettings = (): BackupSettings => ({
  enabled: true, frequency: 'daily', weekday: 0, everyHours: 6, time: '03:00', keepLast: 14, maxAgeDays: null, includeTracker: true,
});

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);

/** Merges `input` over `base`, checking every field. Unknown keys are ignored. */
export function validateSettings(input: unknown, base: BackupSettings = defaultSettings()): { settings: BackupSettings; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const s = { ...base };
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  if ('enabled' in i) typeof i.enabled === 'boolean' ? (s.enabled = i.enabled) : (errors.enabled = 'Must be true or false.');
  if ('includeTracker' in i) typeof i.includeTracker === 'boolean' ? (s.includeTracker = i.includeTracker) : (errors.includeTracker = 'Must be true or false.');
  if ('frequency' in i) (i.frequency === 'daily' || i.frequency === 'weekly' || i.frequency === 'everyNHours') ? (s.frequency = i.frequency) : (errors.frequency = 'Choose daily, weekly or every N hours.');
  if ('weekday' in i) isInt(i.weekday) && i.weekday >= 0 && i.weekday <= 6 ? (s.weekday = i.weekday) : (errors.weekday = 'Weekday must be 0 (Sunday) to 6 (Saturday).');
  if ('everyHours' in i) isInt(i.everyHours) && i.everyHours >= 1 && i.everyHours <= 168 ? (s.everyHours = i.everyHours) : (errors.everyHours = 'Hours must be a whole number from 1 to 168.');
  if ('time' in i) typeof i.time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(i.time) ? (s.time = i.time) : (errors.time = 'Time must look like 03:00 (24-hour).');
  if ('keepLast' in i) isInt(i.keepLast) && i.keepLast >= 1 && i.keepLast <= 1000 ? (s.keepLast = i.keepLast) : (errors.keepLast = 'Keep between 1 and 1000 backups.');
  if ('maxAgeDays' in i) {
    if (i.maxAgeDays === null) s.maxAgeDays = null;
    else if (isInt(i.maxAgeDays) && i.maxAgeDays >= 1 && i.maxAgeDays <= 3650) s.maxAgeDays = i.maxAgeDays;
    else errors.maxAgeDays = 'Age must be a whole number of days from 1 to 3650, or empty for no limit.';
  }
  return { settings: s, errors };
}

export function loadSettings(path: string): BackupSettings {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    // Field by field, so one bad value doesn't discard the rest.
    let s = defaultSettings();
    for (const [k, v] of Object.entries(raw ?? {})) {
      const r = validateSettings({ [k]: v }, s);
      if (!Object.keys(r.errors).length) s = r.settings;
    }
    return s;
  } catch {
    return defaultSettings();
  }
}

// ---------------------------------------------------------------------------------------------
// Schedule
// ---------------------------------------------------------------------------------------------

/**
 * When the next scheduled backup is due, strictly after `now` (ms). Uses wall-clock time in the
 * server's timezone, built from calendar fields so daylight-saving changes don't shift it.
 * For 'everyNHours' the clock starts at the last successful backup (`lastOk`) or now.
 */
export function computeNextRun(s: BackupSettings, now: number, lastOk: number | null = null): number {
  if (s.frequency === 'everyNHours') {
    const t = (lastOk ?? now) + s.everyHours * 3600_000;
    return Math.max(t, now + 1000);
  }
  const [h, m] = s.time.split(':').map(Number);
  const d = new Date(now);
  const y = d.getFullYear(), mo = d.getMonth(), day = d.getDate();
  for (let i = 0; i <= 8; i++) {
    const c = new Date(y, mo, day + i, h, m, 0, 0);
    if (c.getTime() <= now) continue;
    if (s.frequency === 'weekly' && c.getDay() !== s.weekday) continue;
    return c.getTime();
  }
  return now + 24 * 3600_000; // unreachable
}

/** One period of the schedule, for the "missed it while the server was down" catch-up. */
export const periodMs = (s: BackupSettings) => (s.frequency === 'everyNHours' ? s.everyHours * 3600_000 : s.frequency === 'weekly' ? 7 * 86400_000 : 86400_000);

// ---------------------------------------------------------------------------------------------
// Names, retention
// ---------------------------------------------------------------------------------------------

export const NAME_RE = /^(ao3track-backup|pre-restore)-\d{8}-\d{6}(-\d{1,3})?\.zip$/;
export const isBackupName = (n: unknown): n is string => typeof n === 'string' && n.length <= 64 && NAME_RE.test(n);

export type BackupKind = 'manual' | 'scheduled' | 'pre-restore';

export interface BackupEntry {
  name: string;
  size: number;
  /** ms since epoch (file time). */
  createdAt: number;
  kind: 'backup' | 'pre-restore';
}

/**
 * Which backups retention would delete. A backup goes when it is beyond the newest `keepLast`
 * OR older than `maxAgeDays` — except the newest PROTECTED_NEWEST, which always stay.
 * Safety copies taken before a restore (pre-restore-*) are never touched here.
 */
export function selectPrunable(entries: BackupEntry[], s: Pick<BackupSettings, 'keepLast' | 'maxAgeDays'>, now: number): { entry: BackupEntry; reason: string }[] {
  const regular = entries.filter((e) => e.kind === 'backup').sort((a, b) => b.createdAt - a.createdAt || (a.name < b.name ? 1 : -1));
  const out: { entry: BackupEntry; reason: string }[] = [];
  regular.forEach((e, idx) => {
    if (idx < PROTECTED_NEWEST) return;
    if (idx >= s.keepLast) out.push({ entry: e, reason: `beyond the newest ${s.keepLast}` });
    else if (s.maxAgeDays !== null && now - e.createdAt > s.maxAgeDays * 86400_000) out.push({ entry: e, reason: `older than ${s.maxAgeDays} days` });
  });
  return out;
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');
const stamp = (t: number) => { const d = new Date(t); return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`; };

// ---------------------------------------------------------------------------------------------
// Archive helpers
// ---------------------------------------------------------------------------------------------

export interface Manifest {
  app: 'ao3track';
  version: string;
  createdAt: string;
  kind: BackupKind;
  files: { name: string; size: number }[];
  userCount: number;
}
const SYNC_FILE = 'tracksync.db', TRACKER_FILE = 'tracker.db';
const REQUIRED_TABLES: Record<string, string[]> = {
  [SYNC_FILE]: ['users', 'tokens', 'works', 'reading_list', 'meta'],
  [TRACKER_FILE]: ['works', 'kv'],
};

const sqlQuote = (p: string) => `'${p.replace(/'/g, "''")}'`;

/** A consistent snapshot of a live database into `dest`, a SQLite file (works while it's being written). */
function snapshot(db: Db, dest: string, kind: 'sync' | 'tracker') {
  if (db.dialect === 'postgres') return exportToSqlite(db, dest, kind);
  db.exec(`VACUUM INTO ${sqlQuote(dest)}`);
}

function checkDb(path: string, file: string): { ok: true; users: number } | { ok: false; error: string } {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(path);
    const ic = db.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[];
    if (ic.length !== 1 || ic[0].integrity_check !== 'ok') return { ok: false, error: `${file} failed the integrity check.` };
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name));
    const missing = (REQUIRED_TABLES[file] ?? []).filter((t) => !tables.has(t));
    if (missing.length) return { ok: false, error: `${file} doesn't look like an Ao3Track database (missing ${missing.join(', ')}).` };
    const users = file === SYNC_FILE ? Number((db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n) : 0;
    return { ok: true, users };
  } catch (e) {
    return { ok: false, error: `${file} can't be opened as a database: ${(e as Error).message}` };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

/** Reads a backup zip: manifest and the database files. Throws a plain-language Error if it isn't a valid backup. */
export function openArchive(buf: Uint8Array, withFiles: boolean): { manifest: Manifest; files: Record<string, Uint8Array> } {
  let raw: Record<string, Uint8Array>;
  try {
    raw = unzipSync(buf, { filter: (f) => f.name === 'manifest.json' || (withFiles && (f.name === SYNC_FILE || f.name === TRACKER_FILE)) });
  } catch {
    throw new Error('This file is not a readable zip archive.');
  }
  if (!raw['manifest.json']) throw new Error('This archive has no manifest.json, so it is not an Ao3Track backup.');
  let manifest: Manifest;
  try { manifest = JSON.parse(strFromU8(raw['manifest.json'])); } catch { throw new Error('The backup manifest is damaged.'); }
  if (manifest?.app !== 'ao3track' || !Array.isArray(manifest.files)) throw new Error('This archive is not an Ao3Track backup.');
  const { 'manifest.json': _m, ...files } = raw;
  return { manifest, files };
}

// ---------------------------------------------------------------------------------------------
// Pending restore (applied before the databases are opened)
// ---------------------------------------------------------------------------------------------

export const RESTORE_DIR = 'restore-pending';

/**
 * If a restore was staged in DATA_DIR/restore-pending, swap it in: the current databases (and their
 * -wal/-shm files) are renamed `*.pre-restore`, the staged ones are moved into place.
 * Must run before anything opens the databases.
 */
export function applyPendingRestore(dataDir: string, paths: { syncDb?: string; trackerDb?: string } = {}): { applied: string[]; error?: string } | null {
  const pending = join(dataDir, RESTORE_DIR);
  if (!existsSync(pending)) return null;
  const targets: [string, string][] = [[SYNC_FILE, paths.syncDb ?? join(dataDir, SYNC_FILE)], [TRACKER_FILE, paths.trackerDb ?? join(dataDir, TRACKER_FILE)]];
  const moved: [string, string][] = [];       // [from, to] done so far, for rollback
  const applied: string[] = [];
  try {
    if (!existsSync(join(pending, SYNC_FILE))) throw new Error('The staged restore has no sync database.');
    for (const [file, dest] of targets) {
      const staged = join(pending, file);
      if (!existsSync(staged)) continue;
      for (const suffix of ['', '-wal', '-shm']) {
        const cur = dest + suffix;
        if (existsSync(cur)) { renameSync(cur, `${cur}.pre-restore`); moved.push([cur, `${cur}.pre-restore`]); }
      }
      mkdirSync(dirname(dest), { recursive: true });
      try { renameSync(staged, dest); } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
        copyFileSync(staged, dest); unlinkSync(staged);
      }
      moved.push([staged, dest]);
      applied.push(file);
    }
    rmSync(pending, { recursive: true, force: true });
    return { applied };
  } catch (e) {
    for (const [from, to] of moved.reverse()) { try { renameSync(to, from); } catch { /* best effort */ } }
    try { renameSync(pending, `${pending}.failed`); } catch { try { rmSync(pending, { recursive: true, force: true }); } catch { /* ignore */ } }
    return { applied: [], error: (e as Error).message };
  }
}

// ---------------------------------------------------------------------------------------------
// Manager: backups, retention, schedule, restore
// ---------------------------------------------------------------------------------------------

export interface BackupPaths { dataDir: string; backupDir: string; settingsPath: string; syncDb: string; trackerDb: string }

export class BackupBusy extends Error { constructor() { super('A backup or restore is already running.'); } }
export class BackupError extends Error { constructor(message: string, readonly status = 400) { super(message); } }

interface State { lastRun: number | null; lastOk: number | null; lastError: string | null; lastName: string | null }

export interface BackupManagerOptions {
  log?: Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'>;
  now?: () => number;
  /** Delay before the catch-up backup after the server was down at the scheduled time. */
  catchUpDelayMs?: number;
  /** After a failed scheduled run, try again in this long. */
  retryMs?: number;
}

const QUIET = { info() {}, warn() {}, error() {} };

export class BackupManager {
  private settings: BackupSettings;
  private state: State;
  private busy = false;
  private current: Promise<unknown> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private nextRun: number | null = null;
  private started = false;
  private manifests = new Map<string, { key: string; contents: BackupContents | null }>();
  private readonly log: NonNullable<BackupManagerOptions['log']>;
  private readonly now: () => number;
  private readonly statePath: string;

  constructor(private readonly db: Db, private readonly paths: BackupPaths, private readonly opts: BackupManagerOptions = {}) {
    this.log = opts.log ?? QUIET;
    this.now = opts.now ?? Date.now;
    this.settings = loadSettings(paths.settingsPath);
    this.statePath = join(dirname(paths.settingsPath), 'backup-state.json');
    this.state = this.loadState();
  }

  // ---- settings ----
  getSettings(): BackupSettings { return { ...this.settings }; }

  saveSettings(input: unknown): { settings: BackupSettings } | { errors: Record<string, string> } {
    const { settings, errors } = validateSettings(input, this.settings);
    if (Object.keys(errors).length) return { errors };
    this.settings = settings;
    mkdirSync(dirname(this.paths.settingsPath), { recursive: true });
    const tmp = `${this.paths.settingsPath}.tmp`;
    writeFileSync(tmp, JSON.stringify(settings, null, 2));
    renameSync(tmp, this.paths.settingsPath);
    if (this.started) this.plan(false);
    return { settings };
  }

  private loadState(): State {
    try { return { lastRun: null, lastOk: null, lastError: null, lastName: null, ...JSON.parse(readFileSync(this.statePath, 'utf8')) }; }
    catch { return { lastRun: null, lastOk: null, lastError: null, lastName: null }; }
  }
  private saveState() {
    try { mkdirSync(dirname(this.statePath), { recursive: true }); writeFileSync(this.statePath, JSON.stringify(this.state)); } catch { /* not fatal */ }
  }

  // ---- listing ----
  async list(): Promise<(BackupEntry & { contents: BackupContents | null })[]> {
    let names: string[];
    try { names = await readdir(this.paths.backupDir); } catch { return []; }
    const out: (BackupEntry & { contents: BackupContents | null })[] = [];
    for (const name of names) {
      if (!isBackupName(name)) continue;
      const st = await stat(join(this.paths.backupDir, name)).catch(() => null);
      if (!st?.isFile()) continue;
      out.push({ name, size: st.size, createdAt: Math.round(st.mtimeMs), kind: name.startsWith('pre-restore') ? 'pre-restore' : 'backup', contents: await this.contents(name, st.size, st.mtimeMs) });
    }
    return out.sort((a, b) => b.createdAt - a.createdAt || (a.name < b.name ? 1 : -1));
  }

  private async contents(name: string, size: number, mtime: number): Promise<BackupContents | null> {
    const key = `${size}:${mtime}`;
    const hit = this.manifests.get(name);
    if (hit?.key === key) return hit.contents;
    let contents: BackupContents | null = null;
    try {
      const { manifest } = openArchive(await readFile(join(this.paths.backupDir, name)), false);
      contents = { version: manifest.version, files: manifest.files.map((f) => f.name), userCount: manifest.userCount, createdAt: manifest.createdAt, includesTracker: manifest.files.some((f) => f.name === TRACKER_FILE) };
    } catch { /* unreadable: contents stay null */ }
    this.manifests.set(name, { key, contents });
    return contents;
  }

  // ---- status ----
  async status() {
    const dir = this.paths.backupDir;
    let dirWritable = false;
    let probe = dir;
    while (!existsSync(probe) && dirname(probe) !== probe) probe = dirname(probe);
    try { await access(probe, fsc.W_OK); dirWritable = statSync(probe).isDirectory(); } catch { dirWritable = false; }
    let freeSpaceBytes: number | null = null;
    try { const f = await statfs(probe); freeSpaceBytes = Number(f.bavail) * Number(f.bsize); } catch { /* not available */ }
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const t = this.now();
    return {
      lastRun: this.state.lastRun, lastOk: this.state.lastOk, lastError: this.state.lastError, lastName: this.state.lastName,
      nextRun: this.settings.enabled ? this.nextRun : null,
      running: this.busy, freeSpaceBytes, dir, dirWritable,
      timezone: tz, serverTime: new Date(t).toISOString(), utcOffsetMinutes: -new Date(t).getTimezoneOffset(),
    };
  }

  // ---- running ----
  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.busy) throw new BackupBusy();
    this.busy = true;
    const p = fn();
    this.current = p.catch(() => {});
    try { return await p; } finally { this.busy = false; this.current = null; }
  }

  /** Takes a backup now. Records the outcome (lastRun / lastError) and rethrows failures. */
  async run(kind: 'manual' | 'scheduled' = 'manual'): Promise<BackupEntry> {
    return this.exclusive(async () => {
      this.state.lastRun = this.now();
      try {
        const e = await this.write(kind, this.settings.includeTracker);
        this.state.lastOk = this.now(); this.state.lastError = null; this.state.lastName = e.name;
        this.saveState();
        this.log.info({ name: e.name, size: e.size }, 'backup written');
        try { await this.pruneNow(false); } catch (err) { this.log.warn({ err }, 'backup pruning failed'); }
        return e;
      } catch (err) {
        this.state.lastError = friendly(err);
        this.saveState();
        this.log.error({ err }, 'backup failed');
        throw err;
      }
    });
  }

  /** Builds the zip. Not locked: callers go through exclusive(). */
  private async write(kind: BackupKind, includeTracker: boolean): Promise<BackupEntry> {
    const dir = this.paths.backupDir;
    await mkdir(dir, { recursive: true });
    const work = await mkdtemp(join(dir, '.work-'));
    try {
      const files: Record<string, Uint8Array> = {};
      const sizes: { name: string; size: number }[] = [];
      const addDb = async (file: string, db: Db) => {
        const p = join(work, file);
        snapshot(db, p, file === SYNC_FILE ? 'sync' : 'tracker');
        const data = new Uint8Array(await readFile(p));
        files[file] = data; sizes.push({ name: file, size: data.byteLength });
        await unlink(p);
      };
      await addDb(SYNC_FILE, this.db);
      if (includeTracker && this.db.dialect === 'postgres') {
        const cache = new MetaCache(this.paths.trackerDb);
        try { await addDb(TRACKER_FILE, cache.db); } finally { cache.close(); }
      } else if (includeTracker && existsSync(this.paths.trackerDb)) {
        const tdb = new DatabaseSync(this.paths.trackerDb);
        try { tdb.exec('PRAGMA busy_timeout = 5000'); await addDb(TRACKER_FILE, tdb as unknown as Db); } finally { tdb.close(); }
      }
      const userCount = Number((this.db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n);
      const t = this.now();
      const manifest: Manifest = { app: 'ao3track', version: pkg.version, createdAt: new Date(t).toISOString(), kind, files: sizes, userCount };
      const zip = zipSync({ 'manifest.json': strToU8(JSON.stringify(manifest, null, 2)), ...files }, { level: 6 });

      const prefix = kind === 'pre-restore' ? 'pre-restore' : 'ao3track-backup';
      let name = `${prefix}-${stamp(t)}.zip`;
      for (let n = 1; existsSync(join(dir, name)); n++) name = `${prefix}-${stamp(t)}-${n}.zip`;
      const finalPath = join(dir, name);
      const part = `${finalPath}.part`;
      await writeFile(part, zip);
      await rename(part, finalPath);
      const st = await stat(finalPath);
      return { name, size: st.size, createdAt: Math.round(st.mtimeMs), kind: kind === 'pre-restore' ? 'pre-restore' : 'backup' };
    } finally {
      await rm(work, { recursive: true, force: true }).catch(() => {});
    }
  }

  // ---- retention ----
  /** What retention would delete (dryRun) or deleting it. */
  async pruneNow(dryRun: boolean): Promise<{ dryRun: boolean; deleted: { name: string; size: number; createdAt: number; reason: string }[]; kept: number }> {
    const all = await this.list();
    const doomed = selectPrunable(all, this.settings, this.now());
    const deleted: { name: string; size: number; createdAt: number; reason: string }[] = [];
    for (const { entry, reason } of doomed) {
      if (!dryRun) await unlink(join(this.paths.backupDir, entry.name)).catch(() => {});
      deleted.push({ name: entry.name, size: entry.size, createdAt: entry.createdAt, reason });
    }
    return { dryRun, deleted, kept: all.length - deleted.length };
  }

  async prune(dryRun: boolean) {
    if (!dryRun && this.busy) throw new BackupBusy();
    return this.pruneNow(dryRun);
  }

  pathFor(name: string): string {
    if (!isBackupName(name) || basename(name) !== name) throw new BackupError('No such backup.', 404);
    return join(this.paths.backupDir, name);
  }

  async remove(name: string) {
    const p = this.pathFor(name);
    if (!existsSync(p)) throw new BackupError('No such backup.', 404);
    await unlink(p);
    this.manifests.delete(name);
  }

  // ---- restore ----
  /**
   * Verifies a backup, takes a safety backup of the current state, and stages the files in
   * DATA_DIR/restore-pending. The swap itself happens at the next start (applyPendingRestore).
   */
  async stageRestore(name: string): Promise<{ safetyBackup: string; manifest: Manifest; restored: string[] }> {
    const p = this.pathFor(name);
    if (!existsSync(p)) throw new BackupError('No such backup.', 404);
    return this.exclusive(async () => {
      let archive: ReturnType<typeof openArchive>;
      try { archive = openArchive(new Uint8Array(await readFile(p)), true); } catch (e) { throw new BackupError((e as Error).message, 422); }
      if (!archive.files[SYNC_FILE]) throw new BackupError('This backup has no sync database, so it cannot be restored.', 422);

      const stagingDir = join(this.paths.dataDir, '.restore-staging');
      await rm(stagingDir, { recursive: true, force: true });
      await mkdir(stagingDir, { recursive: true });
      try {
        for (const [file, data] of Object.entries(archive.files)) {
          const dest = join(stagingDir, file);
          await writeFile(dest, data);
          const r = checkDb(dest, file);
          if (!r.ok) throw new BackupError(r.error, 422);
          for (const s of ['-wal', '-shm', '-journal']) await rm(dest + s, { force: true });
        }
        // Verified. Now the safety copy of what is live today.
        const safety = await this.write('pre-restore', true);
        const pending = join(this.paths.dataDir, RESTORE_DIR);
        await rm(pending, { recursive: true, force: true });
        await rename(stagingDir, pending);
        this.log.info({ name, safety: safety.name }, 'restore staged; restart required');
        return { safetyBackup: safety.name, manifest: archive.manifest, restored: Object.keys(archive.files) };
      } catch (e) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
        throw e;
      }
    });
  }

  // ---- scheduler ----
  start() {
    if (this.started) return;
    this.started = true;
    void this.list().then((all) => {
      // The newest backup file also counts (state may have been lost, or the file copied in).
      const newest = all.find((e) => e.kind === 'backup');
      if (newest && newest.createdAt > (this.state.lastOk ?? 0)) this.state.lastOk = newest.createdAt;
      if (this.started) this.plan(true);
    }).catch(() => { if (this.started) this.plan(true); });
  }

  async stop() {
    this.started = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.current;
  }

  /** Works out nextRun and arms the timer. `atStart` allows the catch-up backup. */
  private plan(atStart: boolean) {
    if (!this.started) return;
    const s = this.settings, t = this.now();
    if (!s.enabled) this.nextRun = null;
    else if (atStart && (this.state.lastOk === null || t - this.state.lastOk > periodMs(s))) this.nextRun = t + (this.opts.catchUpDelayMs ?? 60_000);
    else this.nextRun = computeNextRun(s, t, this.state.lastOk);
    this.arm();
  }

  private arm() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.started || this.nextRun === null) return;
    // Wake at least hourly and re-check against the clock, so clock changes and DST can't strand the timer.
    const delay = Math.min(Math.max(this.nextRun - this.now(), 250), 3600_000);
    this.timer = setTimeout(() => void this.tick(), delay);
    this.timer.unref();
  }

  private async tick() {
    this.timer = null;
    if (!this.started) return;
    if (this.nextRun !== null && this.settings.enabled && this.now() >= this.nextRun) {
      if (this.busy) { this.nextRun = this.now() + 60_000; return this.arm(); }
      try {
        await this.run('scheduled');
        this.nextRun = this.settings.enabled ? computeNextRun(this.settings, this.now(), this.state.lastOk) : null;
      } catch (e) {
        if (e instanceof BackupBusy) this.nextRun = this.now() + 60_000;
        else this.nextRun = this.now() + (this.opts.retryMs ?? 3600_000);
      }
    }
    this.arm();
  }
}

export interface BackupContents { version: string; files: string[]; userCount: number; createdAt: string; includesTracker: boolean }

function friendly(err: unknown): string {
  const e = err as NodeJS.ErrnoException;
  if (e.code === 'EACCES' || e.code === 'EPERM' || e.code === 'EROFS') return `The backup folder isn't writable (${e.code}). Mount a writable folder at the backup path, or fix its permissions.`;
  if (e.code === 'ENOSPC') return 'The disk is full.';
  return e.message || String(err);
}

// ---------------------------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------------------------

/** Signed-in checks with the same credentials as the rest of /api/v2. */
export function makeGuards(db: Db) {
  const auth = new Auth(db);
  const owner = () => (db.prepare('SELECT MIN(id) AS id FROM users').get() as { id: number | null }).id;
  const users = new WeakMap<FastifyRequest, UserRow>();
  const deny = (reply: FastifyReply, code: number, message: string) => { reply.header('WWW-Authenticate', 'Ao3track'); return reply.code(code).send({ message, error: message }); };
  const requireUser = async (req: FastifyRequest, reply: FastifyReply) => {
    const creds = Auth.parseHeader(req.headers.authorization);
    if (!creds) return deny(reply, 401, 'Authorization has been denied for this request.');
    const user = auth.checkToken(creds.username, creds.credential);
    if (!user) return deny(reply, 403, 'Authorization has been denied for this request.');
    users.set(req, user);
  };
  const requireOwner = async (req: FastifyRequest, reply: FastifyReply) => {
    const r = await requireUser(req, reply);
    if (r) return r;
    if (users.get(req)!.id !== owner()) return reply.code(403).send({ message: 'Only the server owner (the first account) can manage backups.', error: 'Only the server owner (the first account) can manage backups.' });
  };
  return { requireUser, requireOwner, userOf: (req: FastifyRequest) => users.get(req) ?? null, isOwner: (req: FastifyRequest) => users.get(req)?.id === owner() };
}
export type Guards = ReturnType<typeof makeGuards>;

/** Mounts /api/v2/backups*. Call inside app.register() so the hooks stay scoped. */
export function mountBackupRoutes(app: FastifyInstance, manager: BackupManager, guards: Guards, restart: () => void) {
  const pre = { preHandler: guards.requireOwner };
  const fail = (reply: FastifyReply, err: unknown) => {
    if (err instanceof BackupBusy) return reply.code(409).send({ error: err.message });
    if (err instanceof BackupError) return reply.code(err.status).send({ error: err.message });
    return reply.code(500).send({ error: friendly(err) });
  };

  app.get('/api/v2/backups', pre, async () => ({ settings: manager.getSettings(), backups: await manager.list(), status: await manager.status(), protectedNewest: PROTECTED_NEWEST }));

  app.put('/api/v2/backups/settings', pre, async (req, reply) => {
    const r = manager.saveSettings(req.body);
    if ('errors' in r) return reply.code(400).send({ errors: r.errors, error: Object.values(r.errors)[0] });
    return { settings: r.settings, status: await manager.status() };
  });

  app.post('/api/v2/backups/run', pre, async (_req, reply) => {
    try { return { backup: await manager.run('manual'), status: await manager.status() }; } catch (e) { return fail(reply, e); }
  });

  app.post('/api/v2/backups/prune', pre, async (req, reply) => {
    const dryRun = (req.body as { dryRun?: unknown } | null)?.dryRun === true;
    try { return await manager.prune(dryRun); } catch (e) { return fail(reply, e); }
  });

  app.get<{ Params: { name: string } }>('/api/v2/backups/:name/download', pre, async (req, reply) => {
    try {
      const p = manager.pathFor(req.params.name);
      const st = await stat(p).catch(() => null);
      if (!st?.isFile()) throw new BackupError('No such backup.', 404);
      reply.header('Content-Type', 'application/zip').header('Content-Length', st.size).header('Content-Disposition', `attachment; filename="${req.params.name}"`);
      return reply.send(createReadStream(p));
    } catch (e) { return fail(reply, e); }
  });

  app.delete<{ Params: { name: string } }>('/api/v2/backups/:name', pre, async (req, reply) => {
    try { await manager.remove(req.params.name); return reply.code(204).send(); } catch (e) { return fail(reply, e); }
  });

  app.post<{ Params: { name: string } }>('/api/v2/backups/:name/restore', pre, async (req, reply) => {
    if ((req.body as { confirm?: unknown } | null)?.confirm !== req.params.name) return reply.code(400).send({ error: 'Confirm the restore by sending the backup name as "confirm".' });
    try {
      const r = await manager.stageRestore(req.params.name);
      void reply.code(202).send({ ok: true, restarting: true, safetyBackup: r.safetyBackup, restored: r.restored });
      setImmediate(restart);
      return reply;
    } catch (e) { return fail(reply, e); }
  });
}
