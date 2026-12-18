import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { openDb } from '../services/tracksync/src/db.ts';
import { buildApp } from '../services/tracksync/src/app.ts';
import { loadConfig } from '../services/tracksync/src/config.ts';
import { TrackSyncClient, authHeader } from '../packages/core/src/index.ts';

process.env.LOG_LEVEL = 'silent';

test('per-work notify / auto-download switches and ntfy settings (dashboard right-click menu)', async () => {
  // A stand-in tracker and ntfy server.
  const pokes: string[] = [];
  const ntfyPosts: { auth?: string; body: { topic: string; title: string } }[] = [];
  const other = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.url === '/api/watch/run') { pokes.push(req.headers['x-internal-token'] as string); res.end('{}'); }
      else if (req.url === '/api/status') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ watcher: { enabled: true, libraries: { regular: true, adult: false }, lastDownloadError: null } })); }
      else { ntfyPosts.push({ auth: req.headers.authorization, body: JSON.parse(body) }); res.end('{}'); }
    });
  });
  await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;

  const db = openDb(':memory:');
  const app = await buildApp(db, loadConfig({ INTERNAL_TOKEN: 'tok', TRACKER_URL: base } as NodeJS.ProcessEnv));
  await app.listen({ port: 0, host: '127.0.0.1' });
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/api`;
  const c = new TrackSyncClient(url);
  const made = await c.create('erin', 'hunter22');
  assert.ok('credential' in made);
  const headers = { Authorization: authHeader({ username: 'erin', credential: (made as { credential: string }).credential }), 'content-type': 'application/json' };
  const call = (method: string, path: string, body?: unknown) => fetch(`${url}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  await c.postValues({ 11: { number: 1, chapterid: 1, location: 0, timestamp: 1_700_000_000_000, seq: 0 }, 12: { number: 2, chapterid: 2, location: null, timestamp: 1_700_000_001_000, seq: 0 } });

  // Requires a login.
  assert.equal((await fetch(`${url}/v2/work-prefs`)).status, 401);

  // Switch things on (partial updates: each call changes only the fields it names).
  assert.equal((await call('POST', '/v2/work-prefs', { ids: [11, 12], notify: true })).status, 200);
  assert.equal((await call('POST', '/v2/work-prefs', { ids: [12], download: 'adult' })).status, 200);
  assert.deepEqual(await (await call('GET', '/v2/work-prefs')).json(), { 11: { notify: true, download: null }, 12: { notify: true, download: 'adult' } });
  assert.ok(pokes.includes('tok'), 'the tracker is asked to check right away');
  assert.equal((await call('POST', '/v2/work-prefs', { ids: [11], download: 'weird' })).status, 400);
  assert.equal((await call('POST', '/v2/work-prefs', { ids: [], notify: true })).status, 400);

  // The tracker's view: only with the internal token, with the user's ntfy settings joined in.
  assert.equal((await fetch(`${url.replace('/api', '')}/internal/watch-targets`)).status, 404);
  assert.equal((await call('PUT', '/v2/ntfy', { url: 'nope', topic: 'a b' })).status, 400);
  const saved = await (await call('PUT', '/v2/ntfy', { url: `${base}/`, topic: 'ao3', token: 'tk_secret' })).json();
  assert.deepEqual(saved, { url: base, topic: 'ao3', hasToken: true }, 'the token is never sent back');
  const targets = await (await fetch(`${url.replace('/api', '')}/internal/watch-targets`, { headers: { 'x-internal-token': 'tok' } })).json();
  assert.deepEqual(targets.works.map((w: { workid: number }) => w.workid), [11, 12]);
  assert.deepEqual(targets.works[1].users[0], { userid: 1, notify: true, download: 'adult', ntfy: { url: base, topic: 'ao3', token: 'tk_secret' } });

  // Saving again without a token keeps the old one; "Send test" uses it.
  await call('PUT', '/v2/ntfy', { url: base, topic: 'ao3' });
  assert.equal((await call('POST', '/v2/ntfy/test', {})).status, 200);
  assert.equal(ntfyPosts.at(-1)!.auth, 'Bearer tk_secret');
  assert.equal(ntfyPosts.at(-1)!.body.topic, 'ao3');
  const bad = await call('POST', '/v2/ntfy/test', { url: 'http://127.0.0.1:1', topic: 'x' });
  assert.equal(bad.status, 502);

  assert.deepEqual(await (await call('GET', '/v2/watch-info')).json(), { tracker: true, watcher: true, libraries: { regular: true, adult: false }, lastDownloadError: null });

  // Turning both switches off removes the row; removing a work from "Works tracked" removes its switches too.
  await call('POST', '/v2/work-prefs', { ids: [11], notify: false });
  assert.deepEqual(Object.keys(await (await call('GET', '/v2/work-prefs')).json()), ['12']);
  await call('POST', '/v2/works/delete', { ids: [12] });
  assert.deepEqual(await (await call('GET', '/v2/work-prefs')).json(), {});
  assert.deepEqual((await (await fetch(`${url.replace('/api', '')}/internal/watch-targets`, { headers: { 'x-internal-token': 'tok' } })).json()).works, []);

  // The same switches through the client the desktop reader uses.
  c.auth = { username: 'erin', credential: (made as { credential: string }).credential };
  await c.postValues({ 21: { number: 1, chapterid: 1, location: 0, timestamp: 1_700_000_002_000, seq: 0 } });
  await c.setWorkPrefs([21], { notify: true, download: 'regular' });
  assert.deepEqual(await c.workPrefs(), { 21: { notify: true, download: 'regular' } });
  assert.deepEqual(await c.deleteWorks([21]), { deleted: 1, removedFromList: 0 });
  assert.deepEqual(await c.workPrefs(), {});

  // Clearing ntfy settings.
  assert.deepEqual(await (await call('PUT', '/v2/ntfy', { url: '', topic: '', token: '' })).json(), { url: '', topic: '', hasToken: false });
  await app.close();
  await new Promise((r) => other.close(r));
});

import { PrefsStore, NOTIFY_DEFAULT } from '../services/tracksync/src/prefs.ts';
import { SyncStore } from '../services/tracksync/src/sync.ts';

const listPath = (id: number) => `https://archiveofourown.org/works/${id}`;

function seeded() {
  const db = openDb(':memory:');
  const ins = db.prepare("INSERT INTO users (username, pwhash, created) VALUES (?, 'x', 0)");
  const u1 = Number(ins.run('ann').lastInsertRowid), u2 = Number(ins.run('bob').lastInsertRowid);
  const store = new SyncStore(db), prefs = new PrefsStore(db);
  store.syncReadingList(u1, { last_sync: 0, paths: { [listPath(1)]: 100, [listPath(2)]: 100, 'https://archiveofourown.org/series/5': 100 } });
  store.syncReadingList(u2, { last_sync: 0, paths: { [listPath(2)]: 100 } });
  return { db, store, prefs, u1, u2 };
}

test('notifications are on by default for every reading-list work; an opt-out sticks', () => {
  const { store, prefs, u1, u2, db } = seeded();
  assert.equal(NOTIFY_DEFAULT, true);
  // No rows at all, yet both works notify (series are not works).
  assert.deepEqual(prefs.all(u1), { 1: { notify: true, download: null }, 2: { notify: true, download: null } });
  assert.equal(Number((db.prepare('SELECT COUNT(*) AS n FROM work_prefs').get() as { n: number }).n), 0);

  // Switch one off: kept as an explicit row.
  prefs.set(u1, [1], { notify: false });
  assert.deepEqual(prefs.all(u1)['1'], { notify: false, download: null });
  assert.equal(Number((db.prepare('SELECT COUNT(*) AS n FROM work_prefs WHERE notify = 0').get() as { n: number }).n), 1);
  // Setting a download keeps the opt-out; clearing the download keeps the row (still not the default).
  prefs.set(u1, [1], { download: 'regular' });
  assert.deepEqual(prefs.all(u1)['1'], { notify: false, download: 'regular' });
  prefs.set(u1, [1], { download: null });
  assert.deepEqual(prefs.all(u1)['1'], { notify: false, download: null });
  // Switching back on equals the default: the row goes away.
  prefs.set(u1, [1], { notify: true });
  assert.equal(Number((db.prepare('SELECT COUNT(*) AS n FROM work_prefs').get() as { n: number }).n), 0);

  // Another user's list is independent.
  prefs.set(u1, [2], { notify: false });
  assert.equal(prefs.all(u2)['2']!.notify, true);

  // Deleting a reading position keeps the opt-out while the work is still in the reading list…
  store.deleteWorks(u1, [2]);
  assert.equal(prefs.all(u1)['2']!.notify, false);
  // …and a work that left the reading list leaves nothing behind that says anything.
  store.syncReadingList(u1, { last_sync: 1000, paths: { [listPath(1)]: 100 } });
  assert.deepEqual(Object.keys(prefs.all(u1)), ['1'], 'the opt-out of a work no longer listed is not reported');
  assert.deepEqual(prefs.watchTargets().filter((t) => t.workid === 2).flatMap((t) => t.users.map((u) => u.userid)), [u2]);
});

test('watch targets: reading-list works of every user, explicit rows, ntfy joined, opt-outs and missing ntfy handled', () => {
  const { prefs, u1, u2 } = seeded();
  prefs.setNtfy(u1, { url: 'https://ntfy.example.com', topic: 'ann' });          // bob has no ntfy settings
  prefs.set(u1, [2], { notify: false });                                        // ann opted out of 2
  prefs.set(u1, [99], { notify: true, download: 'adult' });                     // explicit, not in the reading list
  const t = prefs.watchTargets();
  assert.deepEqual(t.map((x) => x.workid), [1, 2, 99]);
  const ann = { url: 'https://ntfy.example.com', topic: 'ann', token: null };
  assert.deepEqual(t[0]!.users, [{ userid: u1, notify: true, download: null, ntfy: ann }]);
  assert.deepEqual(t[1]!.users, [{ userid: u2, notify: true, download: null, ntfy: null }], 'ann opted out; bob without ntfy is listed with ntfy: null');
  assert.deepEqual(t[2]!.users, [{ userid: u1, notify: true, download: 'adult', ntfy: ann }]);
  // An opted-out work that still has an auto-download is a target for the download only.
  prefs.set(u1, [2], { download: 'regular' });
  assert.deepEqual(prefs.watchTargets().find((x) => x.workid === 2)!.users.find((u) => u.userid === u1), { userid: u1, notify: false, download: 'regular', ntfy: ann });
});

test('HTTP: work-prefs shows the effective defaults, the opt-out persists, /info has notifyDefault', async () => {
  const db = openDb(':memory:');
  const app = await buildApp(db, loadConfig({ INTERNAL_TOKEN: 'tok' } as NodeJS.ProcessEnv));
  await app.listen({ port: 0, host: '127.0.0.1' });
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/api`;
  assert.equal((await (await fetch(`${url}/v2/info`)).json()).notifyDefault, true);
  const c = new TrackSyncClient(url);
  const made = await c.create('fay', 'hunter22') as { credential: string };
  c.auth = { username: 'fay', credential: made.credential };
  await c.syncReadingList({ last_sync: 0, paths: { [listPath(31)]: 1, [listPath(32)]: 1 } });
  assert.deepEqual(await c.workPrefs(), { 31: { notify: true, download: null }, 32: { notify: true, download: null } });
  await c.setWorkPrefs([31], { notify: false });
  assert.deepEqual(await c.workPrefs(), { 31: { notify: false, download: null }, 32: { notify: true, download: null } });
  const targets = await (await fetch(`${url.replace('/api', '')}/internal/watch-targets`, { headers: { 'x-internal-token': 'tok' } })).json();
  assert.deepEqual(targets.works.map((w: { workid: number }) => w.workid), [32]);
  await app.close();
});
