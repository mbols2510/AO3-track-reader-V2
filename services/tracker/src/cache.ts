import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { WorkMeta, SeriesMeta } from '@ao3track/core';
import { randomBytes } from 'node:crypto';
import { PgDatabase } from '../../tracksync/src/pg.ts';
import type { Db } from '../../tracksync/src/sql.ts';

function openSqlite(path: string): DatabaseSync {
  try {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    return new DatabaseSync(path);
  } catch (err) {
    const e = err as { code?: string; errcode?: number };
    if (e.code === 'EACCES' || e.code === 'EPERM' || e.errcode === 14) {
      const who = typeof process.getuid === 'function' ? ` (running as uid ${process.getuid()}, gid ${process.getgid?.()})` : '';
      throw new Error(
        `Cannot create or open the database at ${path}${who}. The folder isn't writable by this process. ` +
          'In Docker, set PUID/PGID to the owner of the mounted data folder, or chown that folder to the uid shown here.',
        { cause: err },
      );
    }
    throw err;
  }
}

/** SQLite cache of AO3 metadata. `missing` rows remember works AO3 didn't show us. */
export class MetaCache {
  readonly db: Db;
  constructor(path: string, url = process.env.DATABASE_URL) {
    this.db = url ? new PgDatabase(url, path === ':memory:' ? `mem_${randomBytes(6).toString('hex')}` : 'tracker') : openSqlite(path) as unknown as Db;
    this.db.exec(`
      PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS works (workid INTEGER PRIMARY KEY, status TEXT NOT NULL, json TEXT, fetched_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS series (seriesid INTEGER PRIMARY KEY, json TEXT NOT NULL, fetched_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      -- Last version of a work each user was told about (so one update = one notification).
      CREATE TABLE IF NOT EXISTS watch_notified (userid INTEGER NOT NULL, workid INTEGER NOT NULL, sig TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (userid, workid)) WITHOUT ROWID;
      -- Last version of a work saved to each library, and where the file went.
      CREATE TABLE IF NOT EXISTS watch_downloaded (workid INTEGER NOT NULL, category TEXT NOT NULL, sig TEXT NOT NULL, path TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (workid, category)) WITHOUT ROWID;
    `);
    // How many times in a row AO3 didn't show us a work; used to back off from works that stay missing.
    // Databases from before the column existed (only ever SQLite).
    if (!url) try { this.db.exec('ALTER TABLE works ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0'); } catch { /* already there */ }
  }

  getKv(key: string): string | null {
    const r = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined;
    return r?.value ?? null;
  }

  setKv(key: string, value: string) {
    this.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  deleteKv(key: string) {
    this.db.prepare('DELETE FROM kv WHERE key = ?').run(key);
  }

  getNotified(userid: number, workid: number): string | null {
    return (this.db.prepare('SELECT sig FROM watch_notified WHERE userid = ? AND workid = ?').get(userid, workid) as { sig: string } | undefined)?.sig ?? null;
  }

  setNotified(userid: number, workid: number, sig: string) {
    this.db.prepare('INSERT INTO watch_notified (userid, workid, sig, at) VALUES (?, ?, ?, ?) ON CONFLICT (userid, workid) DO UPDATE SET sig = excluded.sig, at = excluded.at').run(userid, workid, sig, Date.now());
  }

  getDownloaded(workid: number, category: string): { sig: string; path: string } | null {
    return (this.db.prepare('SELECT sig, path FROM watch_downloaded WHERE workid = ? AND category = ?').get(workid, category) as { sig: string; path: string } | undefined) ?? null;
  }

  setDownloaded(workid: number, category: string, sig: string, path: string) {
    this.db.prepare('INSERT INTO watch_downloaded (workid, category, sig, path, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (workid, category) DO UPDATE SET sig = excluded.sig, path = excluded.path, at = excluded.at').run(workid, category, sig, path, Date.now());
  }

  /** Drop watch history for works nobody watches any more, so enabling it again starts fresh. */
  pruneWatch(keepWorkIds: number[]) {
    const keep = new Set(keepWorkIds);
    for (const t of ['watch_notified', 'watch_downloaded']) {
      const rows = this.db.prepare(`SELECT DISTINCT workid FROM ${t}`).all() as { workid: number }[];
      for (const { workid } of rows) if (!keep.has(workid)) this.db.prepare(`DELETE FROM ${t} WHERE workid = ?`).run(workid);
    }
  }

  getWorks(ids: number[]): Map<number, { status: 'ok' | 'missing' | 'lost'; meta: WorkMeta | null; fetchedAt: number; attempts: number }> {
    const out = new Map<number, { status: 'ok' | 'missing' | 'lost'; meta: WorkMeta | null; fetchedAt: number; attempts: number }>();
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const rows = this.db.prepare(`SELECT * FROM works WHERE workid IN (${chunk.map(() => '?').join(',')})`).all(...chunk) as { workid: number; status: 'ok' | 'missing' | 'lost'; json: string | null; fetched_at: number; attempts: number }[];
      for (const r of rows) out.set(r.workid, { status: r.status, meta: r.json ? { ...JSON.parse(r.json), fetchedAt: r.fetched_at } : null, fetchedAt: r.fetched_at, attempts: r.attempts ?? 0 });
    }
    return out;
  }

  putWork(w: WorkMeta) {
    this.db.prepare('INSERT INTO works (workid, status, json, fetched_at, attempts) VALUES (?, ?, ?, ?, 0) ON CONFLICT (workid) DO UPDATE SET status = excluded.status, json = excluded.json, fetched_at = excluded.fetched_at, attempts = excluded.attempts').run(w.workid, 'ok', JSON.stringify(w), w.fetchedAt);
  }

  putMissing(id: number, at = Date.now()) {
    // Keep stale metadata for a work that vanished from search; only mark truly unknown ones missing.
    const r = this.db.prepare("UPDATE works SET fetched_at = ?, attempts = attempts + 1 WHERE workid = ? AND status = 'ok'").run(at, id);
    if (!Number(r.changes)) {
      const prev = this.db.prepare("SELECT attempts FROM works WHERE workid = ? AND status = 'missing'").get(id) as { attempts: number } | undefined;
      this.db.prepare("INSERT INTO works (workid, status, json, fetched_at, attempts) VALUES (?, 'missing', NULL, ?, ?) ON CONFLICT (workid) DO UPDATE SET status = excluded.status, json = excluded.json, fetched_at = excluded.fetched_at, attempts = excluded.attempts").run(id, at, (prev?.attempts ?? 0) + 1);
    }
  }

  /** AO3 said 404: the work is gone. Keeps the last known metadata (title etc.) so it can still be shown. */
  putLost(id: number, at = Date.now()) {
    const r = this.db.prepare("UPDATE works SET status = 'lost', fetched_at = ?, attempts = 0 WHERE workid = ?").run(at, id);
    if (!Number(r.changes)) this.db.prepare("INSERT INTO works (workid, status, json, fetched_at, attempts) VALUES (?, 'lost', NULL, ?, 0)").run(id, at);
  }

  getSeries(id: number): { meta: SeriesMeta; fetchedAt: number } | null {
    const r = this.db.prepare('SELECT * FROM series WHERE seriesid = ?').get(id) as { json: string; fetched_at: number } | undefined;
    return r ? { meta: JSON.parse(r.json), fetchedAt: r.fetched_at } : null;
  }

  putSeries(s: SeriesMeta) {
    this.db.prepare('INSERT INTO series (seriesid, json, fetched_at) VALUES (?, ?, ?) ON CONFLICT (seriesid) DO UPDATE SET json = excluded.json, fetched_at = excluded.fetched_at').run(s.seriesid, JSON.stringify(s), s.fetchedAt);
  }

  stats() {
    const n = (sql: string) => (this.db.prepare(sql).get() as { n: number }).n;
    return { works: n("SELECT COUNT(*) AS n FROM works WHERE status='ok'"), missing: n("SELECT COUNT(*) AS n FROM works WHERE status='missing'"), lost: n("SELECT COUNT(*) AS n FROM works WHERE status='lost'"), series: n('SELECT COUNT(*) AS n FROM series') };
  }

  close() { this.db.close(); }
}
