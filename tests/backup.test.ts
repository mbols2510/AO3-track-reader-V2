import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync, utimesSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { unzipSync, strFromU8 } from 'fflate';
import { openDb } from '../services/tracksync/src/db.ts';
import { Auth } from '../services/tracksync/src/auth.ts';
import {
  BackupManager, applyPendingRestore, computeNextRun, defaultSettings, isBackupName, selectPrunable, validateSettings, type BackupEntry, type BackupSettings,
} from '../services/ao3track/src/backup.ts';
import { buildServer } from '../services/ao3track/src/app.ts';

process.env.LOG_LEVEL = 'silent';

const tmp = () => mkdtempSync(join(tmpdir(), 'ao3backup-'));
const DAY = 86400_000;

/** A data dir with a real sync DB (two users) and a tracker DB. */
function fixture() {
  const root = tmp();
  const dataDir = join(root, 'data'), backupDir = join(root, 'backups');
  mkdirSync(dataDir);
  const syncDb = join(dataDir, 'tracksync.db'), trackerDb = join(dataDir, 'tracker.db');
  const db = openDb(syncDb);
  const auth = new Auth(db);
  auth.createUser('alice', null, 'secret1');
  auth.createUser('bob', null, 'secret2');
  const t = new DatabaseSync(trackerDb);
  t.exec("PRAGMA journal_mode = WAL; CREATE TABLE works (workid INTEGER PRIMARY KEY, json TEXT); CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO kv VALUES ('a', 'one');");
  t.close();
  const paths = { dataDir, backupDir, settingsPath: join(dataDir, 'backup-settings.json'), syncDb, trackerDb };
  return { root, db, paths, manager: new BackupManager(db, paths), cleanup: () => { try { db.close(); } catch { /* */ } rmSync(root, { recursive: true, force: true }); } };
}

const entry = (name: string, ageDays: number, now: number, kind: BackupEntry['kind'] = 'backup'): BackupEntry => ({ name, size: 1, createdAt: now - ageDays * DAY, kind });

test('a backup is a valid zip with a manifest and openable databases', async () => {
  const f = fixture();
  try {
    const e = await f.manager.run('manual');
    assert.match(e.name, /^ao3track-backup-\d{8}-\d{6}\.zip$/);
    assert.deepEqual(readdirSync(f.paths.backupDir), [e.name], 'no .part or work files left behind');
    const zip = unzipSync(new Uint8Array(readFileSync(join(f.paths.backupDir, e.name))));
    const manifest = JSON.parse(strFromU8(zip['manifest.json']));
    assert.equal(manifest.app, 'ao3track');
    assert.equal(manifest.userCount, 2);
    assert.deepEqual(manifest.files.map((x: { name: string }) => x.name).sort(), ['tracker.db', 'tracksync.db']);
    assert.ok(manifest.files.every((x: { size: number }) => x.size > 0) && manifest.version && manifest.createdAt);
    const out = join(f.root, 'check.db');
    writeFileSync(out, zip['tracksync.db']);
    const c = new DatabaseSync(out);
    assert.equal((c.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n, 2);
    c.close();
    const list = await f.manager.list();
    assert.equal(list[0].contents?.userCount, 2);
    assert.equal(list[0].contents?.includesTracker, true);

    f.manager.saveSettings({ includeTracker: false });
    await new Promise((r) => setTimeout(r, 1100)); // names have one-second resolution
    const e2 = await f.manager.run('manual');
    const z2 = unzipSync(new Uint8Array(readFileSync(join(f.paths.backupDir, e2.name))));
    assert.deepEqual(Object.keys(z2).sort(), ['manifest.json', 'tracksync.db']);
  } finally { f.cleanup(); }
});

test('two backups in the same second get distinct names', async () => {
  const f = fixture();
  try {
    const m = new BackupManager(f.db, f.paths, { now: () => 1_700_000_000_000 });
    const a = await m.run('manual'), b = await m.run('manual');
    assert.notEqual(a.name, b.name);
    assert.ok(isBackupName(b.name));
  } finally { f.cleanup(); }
});

test('a failing backup records the error and does not throw out of the scheduler', async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.root, 'file'), 'x');
    const m = new BackupManager(f.db, { ...f.paths, backupDir: join(f.root, 'file', 'sub') }, { catchUpDelayMs: 20, retryMs: 60_000 });
    await assert.rejects(m.run('manual'));
    const st = await m.status();
    assert.ok(st.lastError);
    assert.equal(st.dirWritable, false);
    // the scheduler's own run swallows failures
    m.start();
    await new Promise((r) => setTimeout(r, 300));
    assert.ok((await m.status()).lastError);
    await m.stop();
  } finally { f.cleanup(); }
});

test('settings are validated server-side', () => {
  const ok = validateSettings({ frequency: 'weekly', weekday: 3, time: '22:15', keepLast: 5, maxAgeDays: 30 });
  assert.deepEqual(ok.errors, {});
  assert.equal(ok.settings.weekday, 3);
  assert.equal(validateSettings({ maxAgeDays: null }, ok.settings).settings.maxAgeDays, null);
  const bad = validateSettings({ frequency: 'hourly', weekday: 7, time: '25:00', keepLast: 0, maxAgeDays: 0, everyHours: 1.5, enabled: 'yes', includeTracker: 1 });
  assert.deepEqual(Object.keys(bad.errors).sort(), ['enabled', 'everyHours', 'frequency', 'includeTracker', 'keepLast', 'maxAgeDays', 'time', 'weekday']);
});

test('retention: by count, by age, and the newest three are always protected', () => {
  const now = Date.UTC(2025, 5, 15, 12);
  const mk = (n: number) => Array.from({ length: n }, (_, i) => entry(`ao3track-backup-20250101-0000${String(i).padStart(2, '0')}.zip`, i, now));
  // count: keep 5 of 8
  let r = selectPrunable(mk(8), { keepLast: 5, maxAgeDays: null }, now);
  assert.deepEqual(r.map((x) => x.entry.createdAt).sort(), [5, 6, 7].map((d) => now - d * DAY).sort());
  // age: 10 days, keepLast large -> days 11+ gone
  r = selectPrunable(mk(15), { keepLast: 100, maxAgeDays: 10 }, now);
  assert.equal(r.length, 4);
  assert.ok(r.every((x) => now - x.entry.createdAt > 10 * DAY));
  // protected: everything is ancient and keepLast is 1, yet the newest 3 stay
  const old = [30, 40, 50, 60, 70].map((d, i) => entry(`ao3track-backup-20240101-00000${i}.zip`, d, now));
  r = selectPrunable(old, { keepLast: 1, maxAgeDays: 7 }, now);
  assert.deepEqual(r.map((x) => x.entry.createdAt).sort(), [60, 70].map((d) => now - d * DAY).sort());
  // pre-restore copies are never pruned and don't count
  const withPre = [...mk(4), entry('pre-restore-20240101-000000.zip', 400, now, 'pre-restore')];
  r = selectPrunable(withPre, { keepLast: 3, maxAgeDays: 1 }, now);
  assert.ok(r.every((x) => x.entry.kind === 'backup'));
});

test('pruning deletes files, supports a dry run, and runs after each backup', async () => {
  const f = fixture();
  try {
    mkdirSync(f.paths.backupDir);
    const now = Date.now();
    const names: string[] = [];
    for (let i = 0; i < 6; i++) {
      const n = `ao3track-backup-2025010${i + 1}-030000.zip`;
      writeFileSync(join(f.paths.backupDir, n), 'not really a zip');
      utimesSync(join(f.paths.backupDir, n), new Date(now - (10 - i) * DAY), new Date(now - (10 - i) * DAY));
      names.push(n);
    }
    f.manager.saveSettings({ keepLast: 4 });
    const dry = await f.manager.prune(true);
    assert.deepEqual(dry.deleted.map((d) => d.name).sort(), [names[0], names[1]].sort());
    assert.equal(readdirSync(f.paths.backupDir).length, 6, 'dry run deletes nothing');
    await f.manager.run('manual'); // 7 backups now -> keeps 4
    const left = readdirSync(f.paths.backupDir).filter((n) => n.endsWith('.zip'));
    assert.equal(left.length, 4);
    assert.ok(!left.includes(names[0]) && left.includes(names[5]));
  } finally { f.cleanup(); }
});

test('next-run computation: daily, weekly, every N hours, around midnight', () => {
  const s = (o: Partial<BackupSettings>): BackupSettings => ({ ...defaultSettings(), ...o });
  const at = (y: number, mo: number, d: number, h = 0, mi = 0, sec = 0) => new Date(y, mo - 1, d, h, mi, sec).getTime();
  // daily 03:00
  assert.equal(computeNextRun(s({}), at(2025, 3, 10, 2, 59)), at(2025, 3, 10, 3, 0));
  assert.equal(computeNextRun(s({}), at(2025, 3, 10, 3, 0)), at(2025, 3, 11, 3, 0), 'strictly after now');
  assert.equal(computeNextRun(s({}), at(2025, 3, 10, 23, 59, 59)), at(2025, 3, 11, 3, 0));
  assert.equal(computeNextRun(s({ time: '00:00' }), at(2025, 3, 10, 23, 59, 59)), at(2025, 3, 11, 0, 0));
  assert.equal(computeNextRun(s({ time: '00:00' }), at(2025, 12, 31, 0, 0, 1)), at(2026, 1, 1, 0, 0));
  assert.equal(computeNextRun(s({ time: '23:59' }), at(2025, 3, 10, 23, 59, 30)), at(2025, 3, 11, 23, 59));
  // weekly: Sunday (0) 03:00. 2025-03-10 is a Monday.
  assert.equal(new Date(2025, 2, 10).getDay(), 1);
  assert.equal(computeNextRun(s({ frequency: 'weekly', weekday: 0 }), at(2025, 3, 10, 12)), at(2025, 3, 16, 3, 0));
  assert.equal(computeNextRun(s({ frequency: 'weekly', weekday: 1 }), at(2025, 3, 10, 2)), at(2025, 3, 10, 3, 0));
  assert.equal(computeNextRun(s({ frequency: 'weekly', weekday: 1 }), at(2025, 3, 10, 4)), at(2025, 3, 17, 3, 0));
  // every N hours counts from the last good backup
  const last = at(2025, 3, 10, 22);
  assert.equal(computeNextRun(s({ frequency: 'everyNHours', everyHours: 6 }), at(2025, 3, 10, 23), last), last + 6 * 3600_000);
  assert.equal(computeNextRun(s({ frequency: 'everyNHours', everyHours: 6 }), at(2025, 3, 11, 12), last), at(2025, 3, 11, 12) + 1000, 'overdue: due now');
  assert.equal(computeNextRun(s({ frequency: 'everyNHours', everyHours: 4 }), at(2025, 3, 10, 12), null), at(2025, 3, 10, 16));
  // daylight saving: wherever the clock jumps, 03:00 stays 03:00 local, every day for two years
  for (let t = at(2025, 1, 1, 12); t < at(2026, 12, 31); t += 6 * 3600_000) {
    const n = new Date(computeNextRun(s({}), t));
    assert.ok(n.getHours() === 3 && n.getMinutes() === 0, `local 03:00 on ${n.toString()}`);
    assert.ok(n.getTime() > t && n.getTime() - t <= 25 * 3600_000);
  }
});

test('scheduler catches up shortly after start when the last backup is older than one period', async () => {
  const f = fixture();
  try {
    const m = new BackupManager(f.db, f.paths, { catchUpDelayMs: 30 });
    m.start();
    await new Promise((r) => setTimeout(r, 400));
    assert.equal((await m.list()).length, 1, 'ran once');
    const st = await m.status();
    assert.ok(st.lastOk && !st.lastError && st.nextRun && st.nextRun > Date.now());
    await m.stop();

    // A fresh backup exists: starting again must not take another one.
    const m2 = new BackupManager(f.db, f.paths, { catchUpDelayMs: 30 });
    m2.start();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal((await m2.list()).length, 1);
    await m2.stop();
  } finally { f.cleanup(); }
});

test('never two runs at once', async () => {
  const f = fixture();
  try {
    const first = f.manager.run('manual');
    await assert.rejects(f.manager.run('manual'), /already running/);
    await first;
  } finally { f.cleanup(); }
});

test('restore round trip: stage a backup, apply it at start-up, old files are kept aside', async () => {
  const f = fixture();
  try {
    const e = await f.manager.run('manual');
    // change the data after the backup
    new Auth(f.db).createUser('carol', null, 'secret3');
    assert.equal((f.db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n, 3);

    const r = await f.manager.stageRestore(e.name);
    assert.match(r.safetyBackup, /^pre-restore-\d{8}-\d{6}\.zip$/);
    assert.ok(existsSync(join(f.paths.backupDir, r.safetyBackup)));
    assert.ok(existsSync(join(f.paths.dataDir, 'restore-pending', 'tracksync.db')));
    // the live files are untouched until the next start
    assert.equal((f.db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n, 3);

    f.db.close(); // "the process exits"
    const applied = applyPendingRestore(f.paths.dataDir, { syncDb: f.paths.syncDb, trackerDb: f.paths.trackerDb });
    assert.deepEqual(applied?.applied.sort(), ['tracker.db', 'tracksync.db']);
    assert.ok(!existsSync(join(f.paths.dataDir, 'restore-pending')));
    assert.ok(existsSync(`${f.paths.syncDb}.pre-restore`));
    assert.ok(existsSync(`${f.paths.trackerDb}.pre-restore`));
    const back = openDb(f.paths.syncDb);
    assert.equal((back.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n, 2, 'carol is gone, as in the backup');
    back.close();
    const aside = new DatabaseSync(`${f.paths.syncDb}.pre-restore`);
    assert.equal((aside.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n, 3);
    aside.close();
    assert.equal(applyPendingRestore(f.paths.dataDir), null, 'nothing pending the second time');
    // the safety backup holds the pre-restore state
    const safety = unzipSync(new Uint8Array(readFileSync(join(f.paths.backupDir, r.safetyBackup))));
    assert.equal(JSON.parse(strFromU8(safety['manifest.json'])).userCount, 3);
  } finally { f.cleanup(); }
});

test('restore refuses damaged or foreign archives and leaves nothing staged', async () => {
  const f = fixture();
  try {
    mkdirSync(f.paths.backupDir);
    writeFileSync(join(f.paths.backupDir, 'ao3track-backup-20250101-030000.zip'), 'garbage');
    await assert.rejects(f.manager.stageRestore('ao3track-backup-20250101-030000.zip'), /zip/);
    assert.ok(!existsSync(join(f.paths.dataDir, 'restore-pending')));
    assert.ok(!existsSync(join(f.paths.dataDir, '.restore-staging')));
    // a zip whose "database" isn't one
    const { zipSync, strToU8 } = await import('fflate');
    const bad = zipSync({ 'manifest.json': strToU8(JSON.stringify({ app: 'ao3track', version: '1', createdAt: '', files: [], userCount: 0 })), 'tracksync.db': strToU8('this is not sqlite') });
    writeFileSync(join(f.paths.backupDir, 'ao3track-backup-20250102-030000.zip'), bad);
    await assert.rejects(f.manager.stageRestore('ao3track-backup-20250102-030000.zip'), /database/);
    assert.ok(!existsSync(join(f.paths.dataDir, 'restore-pending')));
    // the live database is intact and no safety copy was made for a refused restore
    assert.equal(readdirSync(f.paths.backupDir).filter((n) => n.startsWith('pre-restore')).length, 0);
  } finally { f.cleanup(); }
});

test('backup names are strictly validated', () => {
  for (const ok of ['ao3track-backup-20250101-030000.zip', 'pre-restore-20250101-030000.zip', 'ao3track-backup-20250101-030000-2.zip']) assert.ok(isBackupName(ok), ok);
  for (const bad of ['../etc/passwd', '..%2f..%2fetc%2fpasswd', 'ao3track-backup-20250101-030000.zip/../x', 'ao3track-backup-1.zip', 'x.zip', '', 'ao3track-backup-20250101-030000.zip.part', '/ao3track-backup-20250101-030000.zip', 'ao3track-backup-20250101-030000.zip\0']) assert.ok(!isBackupName(bad), bad);
  assert.ok(!isBackupName(undefined));
});

test('HTTP: owner only, traversal rejected, restore stages and restarts', async () => {
  const root = tmp();
  const dataDir = join(root, 'data'), backupDir = join(root, 'backups');
  let restarts = 0;
  const server = await buildServer({ DATA_DIR: dataDir, BACKUP_DIR: backupDir, REFRESH_INTERVAL_HOURS: '0', WATCH_INTERVAL_MINUTES: '0', LOG_LEVEL: 'silent' } as NodeJS.ProcessEnv, { restart: () => { restarts++; } });
  try {
    const auth = new Auth(server.db);
    auth.createUser('owner', null, 'secret1');
    auth.createUser('guest', null, 'secret2');
    const hdr = (user: string) => {
      const tok = auth.issueToken(auth.findUser(user)!.id);
      return { authorization: `Ao3track ${Buffer.from(`${user}\n${tok}`).toString('base64')}` };
    };
    const owner = hdr('owner'), guest = hdr('guest');
    const call = (method: string, url: string, headers: Record<string, string>, payload?: unknown) => server.app.inject({ method: method as 'GET', url, headers, payload: payload as object });

    assert.equal((await call('GET', '/api/v2/backups', {})).statusCode, 401);
    assert.equal((await call('GET', '/api/v2/backups', { authorization: 'Ao3track ' + Buffer.from('owner\nnope').toString('base64') })).statusCode, 403);
    for (const [m, u] of [['GET', '/api/v2/backups'], ['PUT', '/api/v2/backups/settings'], ['POST', '/api/v2/backups/run'], ['POST', '/api/v2/backups/prune'], ['GET', '/api/v2/backups/ao3track-backup-20250101-030000.zip/download'],
      ['DELETE', '/api/v2/backups/ao3track-backup-20250101-030000.zip'], ['POST', '/api/v2/backups/ao3track-backup-20250101-030000.zip/restore']]) {
      assert.equal((await call(m, u, guest, m === 'GET' || m === 'DELETE' ? undefined : {})).statusCode, 403, `${m} ${u} as non-owner`);
    }
    // any signed-in user may read /system, but only the owner gets backup info
    const sysGuest = (await call('GET', '/api/v2/system', guest)).json();
    assert.equal(sysGuest.isOwner, false);
    assert.equal(sysGuest.backup, null);
    assert.equal((await call('GET', '/api/v2/system', owner)).json().isOwner, true);
    assert.equal((await call('GET', '/api/v2/system', {})).statusCode, 401);

    // settings
    const put = await call('PUT', '/api/v2/backups/settings', owner, { keepLast: 5, time: '04:30' });
    assert.equal(put.statusCode, 200);
    assert.equal(put.json().settings.keepLast, 5);
    assert.equal((await call('PUT', '/api/v2/backups/settings', owner, { keepLast: -2 })).statusCode, 400);

    const run = await call('POST', '/api/v2/backups/run', owner, {});
    assert.equal(run.statusCode, 200);
    const name: string = run.json().backup.name;
    const list = (await call('GET', '/api/v2/backups', owner)).json();
    assert.equal(list.backups.length, 1);
    assert.equal(list.status.dirWritable, true);
    assert.equal(list.settings.time, '04:30');
    assert.ok(list.status.timezone && list.status.serverTime);

    const dl = await call('GET', `/api/v2/backups/${name}/download`, owner);
    assert.equal(dl.statusCode, 200);
    assert.equal(dl.headers['content-type'], 'application/zip');
    assert.ok(dl.rawPayload.length > 100);

    // path traversal and junk names never reach the file system
    for (const bad of ['..%2F..%2Fdata%2Ftracksync.db', '%2e%2e%2f%2e%2e%2fetc%2fpasswd', 'x.zip', 'ao3track-backup-20250101-030000.zip.part']) {
      assert.equal((await call('GET', `/api/v2/backups/${bad}/download`, owner)).statusCode, 404, bad);
      assert.equal((await call('DELETE', `/api/v2/backups/${bad}`, owner)).statusCode, 404, bad);
      assert.equal((await call('POST', `/api/v2/backups/${bad}/restore`, owner, { confirm: decodeURIComponent(bad) })).statusCode, 404, bad);
    }
    assert.ok(existsSync(join(dataDir, 'tracksync.db')));

    // restore needs the typed confirmation, then stages and asks for a restart
    assert.equal((await call('POST', `/api/v2/backups/${name}/restore`, owner, {})).statusCode, 400);
    assert.equal(restarts, 0);
    const rr = await call('POST', `/api/v2/backups/${name}/restore`, owner, { confirm: name });
    assert.equal(rr.statusCode, 202);
    assert.match(rr.json().safetyBackup, /^pre-restore-/);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(restarts, 1);
    assert.ok(existsSync(join(dataDir, 'restore-pending', 'tracksync.db')));

    // dry-run prune, then delete
    const pr = await call('POST', '/api/v2/backups/prune', owner, { dryRun: true });
    assert.equal(pr.statusCode, 200);
    assert.equal(pr.json().dryRun, true);
    assert.equal((await call('DELETE', `/api/v2/backups/${name}`, owner)).statusCode, 204);
    assert.equal((await call('DELETE', `/api/v2/backups/${name}`, owner)).statusCode, 404);
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }

  // The pending restore from above is applied by the next buildServer (before the DBs open).
});

test('buildServer applies a pending restore before opening the databases', async () => {
  const root = tmp();
  const env = { DATA_DIR: join(root, 'data'), BACKUP_DIR: join(root, 'backups'), REFRESH_INTERVAL_HOURS: '0', WATCH_INTERVAL_MINUTES: '0', LOG_LEVEL: 'silent' } as NodeJS.ProcessEnv;
  try {
    const s1 = await buildServer(env, { restart: () => {} });
    new Auth(s1.db).createUser('before', null, 'secret1');
    const e = await s1.backups.run('manual');
    new Auth(s1.db).createUser('after', null, 'secret1');
    await s1.backups.stageRestore(e.name);
    await s1.close();
    const s2 = await buildServer(env, { restart: () => {} });
    try {
      const names = (s2.db.prepare('SELECT username FROM users ORDER BY id').all() as { username: string }[]).map((u) => u.username);
      assert.deepEqual(names, ['before']);
      assert.ok(existsSync(join(root, 'data', 'tracksync.db.pre-restore')));
    } finally { await s2.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
