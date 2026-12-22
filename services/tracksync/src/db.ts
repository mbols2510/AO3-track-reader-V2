import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { PgDatabase } from './pg.ts';
import type { Db, Statement } from './sql.ts';
export type { Db };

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

const SCHEMA_VERSION = 1;

/** SQLite at `path`, or PostgreSQL when a URL is given (DATABASE_URL). ':memory:' gets a throw-away schema there. */
export function openDb(path: string, url = process.env.DATABASE_URL): Db {
  const db: Db = url ? new PgDatabase(url, path === ':memory:' ? `mem_${randomBytes(6).toString('hex')}` : 'tracksync') : openSqlite(path) as unknown as Db;
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      email TEXT UNIQUE COLLATE NOCASE,
      roles TEXT NOT NULL DEFAULT 'users',
      pwhash TEXT NOT NULL,
      created INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      hash BLOB NOT NULL UNIQUE,
      label TEXT,
      created INTEGER NOT NULL,
      last_used INTEGER
    );
    CREATE TABLE IF NOT EXISTS works (
      userid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      id INTEGER NOT NULL,
      chapterid INTEGER NOT NULL,
      number INTEGER NOT NULL,
      timestamp INTEGER NOT NULL,
      location INTEGER,
      seq INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (userid, id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS works_ts ON works (userid, timestamp);
    -- Reading positions deleted from the dashboard, so the apps can forget them too
    -- (the original protocol has no deletions for works). Cleared if the work is read again.
    CREATE TABLE IF NOT EXISTS deleted_works (
      userid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      id INTEGER NOT NULL,
      timestamp INTEGER NOT NULL,
      PRIMARY KEY (userid, id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS deleted_works_ts ON deleted_works (userid, timestamp);
    CREATE TABLE IF NOT EXISTS reading_list (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      path TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      UNIQUE (userid, path)
    );
    CREATE TABLE IF NOT EXISTS list_filters (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      data TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      UNIQUE (userid, data)
    );
    -- Per tracked work: tell me on ntfy when it updates, and/or save it as an EPUB into a library.
    CREATE TABLE IF NOT EXISTS work_prefs (
      userid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      workid INTEGER NOT NULL,
      notify INTEGER NOT NULL DEFAULT 0,
      download TEXT CHECK (download IN ('regular', 'adult')),
      PRIMARY KEY (userid, workid)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS user_ntfy (
      userid INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      url TEXT NOT NULL,
      topic TEXT NOT NULL,
      token TEXT
    );
    -- Works already handled by series following: listed once, or removed by the user. Never added (again) automatically.
    CREATE TABLE IF NOT EXISTS series_seen (
      userid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      workid INTEGER NOT NULL,
      PRIMARY KEY (userid, workid)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS error_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      received INTEGER NOT NULL,
      body TEXT NOT NULL
    );
  `);
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT DO NOTHING').run('schema_version', String(SCHEMA_VERSION));
  return db;
}

/** Run fn inside a transaction (node:sqlite has no helper for this). */
export function tx<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/** Tiny prepared-statement cache. */
export class Stmts {
  private cache = new Map<string, Statement>();
  constructor(private readonly db: Db) {}
  get(sql: string): Statement {
    let s = this.cache.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.cache.set(sql, s);
    }
    return s;
  }
}
