import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildServer } from '../services/ao3track/src/app.ts';
import { openDb } from '../services/tracksync/src/db.ts';
import { toPgDdl } from '../services/tracksync/src/pg.ts';
import { Auth } from '../services/tracksync/src/auth.ts';
import { SyncStore } from '../services/tracksync/src/sync.ts';
import { MetaCache } from '../services/tracker/src/cache.ts';
import { copyTables, exportToSqlite, importSqliteFiles, SYNC_TABLES } from '../services/ao3track/src/pgcopy.ts';

test('the SQLite schema is spelled the PostgreSQL way', () => {
  const out = toPgDdl("PRAGMA x; CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, n TEXT NOT NULL UNIQUE COLLATE NOCASE, h BLOB, at INTEGER, PRIMARY KEY (id)) WITHOUT ROWID;");
  assert.match(out, /id BIGSERIAL PRIMARY KEY, n public\.CITEXT NOT NULL UNIQUE, h BYTEA, at BIGINT/);
  assert.doesNotMatch(out, /PRAGMA|ROWID|NOCASE/);
});

/** A SQLite install with an account, a position, a list entry and cached metadata. */
function sqliteInstall() {
  const dir = mkdtempSync(join(tmpdir(), 'ao3pg-'));
  const paths = { syncDb: join(dir, 'tracksync.db'), trackerDb: join(dir, 'tracker.db') };
  const db = openDb(paths.syncDb, '');
  const auth = new Auth(db);
  const user = auth.createUser('Ann', null, 'correct horse');
  const token = auth.issueToken(user.id, 'x');
  new SyncStore(db).postWorks(user.id, { '42': { number: 3, chapterid: 9, location: null, timestamp: 1_797_000_000_000, seq: 0 } });
  new SyncStore(db).syncReadingList(user.id, { last_sync: 0, paths: { 'http://archiveofourown.org/works/42': 1_797_000_000_000 } });
  // Data from before 2.2.1: a number no other database would take.
  db.prepare('INSERT INTO works (userid, id, chapterid, number, timestamp, location, seq) VALUES (?, 43, 1, 1, ?, NULL, 0)').run(user.id, 9223372036854775807n);
  db.close();
  const cache = new MetaCache(paths.trackerDb, '');
  cache.setKv('k', 'v'); cache.setNotified(user.id, 42, '3|2026-01-01|10');
  cache.close();
  return { dir, paths, token };
}

const url = process.env.TEST_DATABASE_URL;

test('PostgreSQL: an existing SQLite install is copied once, works, and backs up to SQLite again', { skip: !url }, () => {
  const { dir, paths, token } = sqliteInstall();
  const admin = openDb(paths.syncDb, url);
  for (const t of [...SYNC_TABLES].reverse()) admin.prepare(`DELETE FROM ${t}`).run();   // a fresh database
  admin.close();

  assert.ok(importSqliteFiles(url!, paths) > 0);
  assert.equal(importSqliteFiles(url!, paths), 0, 'never again once there are accounts');

  const db = openDb(paths.syncDb, url);
  const auth = new Auth(db);
  assert.ok(auth.checkToken('ann', token), 'the old token works, and user names still ignore case');
  assert.ok(auth.createUser('bob', null, 'correct horse 2').id > 1, 'new ids follow the copied ones');
  assert.equal(new SyncStore(db).getWorks(1, 0)['42']?.timestamp, 1_797_000_000_000, 'millisecond timestamps survive');
  assert.equal(new SyncStore(db).getWorks(1, 0)['43']?.timestamp, Number.MAX_SAFE_INTEGER, 'absurd numbers are clamped, not fatal');

  const out = join(dir, 'backup.db');
  exportToSqlite(db, out, 'sync');
  const copy = openDb(out, '');
  assert.equal(Number((copy.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n), 2);
  copy.close();

  const cache = new MetaCache(paths.trackerDb, url);
  assert.equal(cache.getKv('k'), 'v');
  assert.equal(cache.getNotified(1, 42), '3|2026-01-01|10');
  cache.close();

  // A failed copy leaves the target as it was.
  const broken = openDb(':memory:', '');
  broken.exec('DROP TABLE users');
  assert.throws(() => copyTables(broken, db, SYNC_TABLES));
  assert.equal(Number((db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n), 2);
  db.close();
});

test('PostgreSQL: the whole server starts on it, imports the old files, and a dashboard restore goes into it', { skip: !url }, async () => {
  const admin = openDb(':memory:', url);
  admin.exec('DROP SCHEMA IF EXISTS tracksync CASCADE');
  admin.exec('DROP SCHEMA IF EXISTS tracker CASCADE');
  admin.close();
  const { dir, paths } = sqliteInstall();
  const env = { DATA_DIR: dir, BACKUP_DIR: join(dir, 'backups'), REFRESH_INTERVAL_HOURS: '0', WATCH_INTERVAL_MINUTES: '0', LOG_LEVEL: 'silent' } as NodeJS.ProcessEnv;
  process.env.DATABASE_URL = url;
  const names = (s: Awaited<ReturnType<typeof buildServer>>) => (s.db.prepare('SELECT username FROM users ORDER BY id').all() as { username: string }[]).map((u) => u.username);
  try {
    const s1 = await buildServer(env, { restart: () => {} });
    assert.deepEqual(names(s1), ['Ann'], 'imported from the SQLite files');
    const backup = await s1.backups.run('manual');
    new Auth(s1.db).createUser('after', null, 'secret1');
    await s1.backups.stageRestore(backup.name);
    await s1.close();
    const s2 = await buildServer(env, { restart: () => {} });
    try {
      assert.deepEqual(names(s2), ['Ann'], 'the backup replaced what was in PostgreSQL');
      assert.equal(paths.syncDb, join(dir, 'tracksync.db'));
    } finally { await s2.close(); }
  } finally { delete process.env.DATABASE_URL; }
});

test('PostgreSQL unreachable: a clear error within the time limit, not a 30 second hang', () => {
  const t = Date.now();
  assert.throws(() => openDb(':memory:', 'postgres://x:y@127.0.0.1:1/z'), /ECONNREFUSED/);
  assert.ok(Date.now() - t < 15_000);
});
