import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkMeta } from '@ao3track/core';
import { MetaCache } from '../services/tracker/src/cache.ts';
import { Gateway } from '../services/tracker/src/gateway.ts';
import { Scheduler, tierOf, workDueAt, describeSchedule, type Targets } from '../services/tracker/src/scheduler.ts';
import { buildApp } from '../services/tracker/src/app.ts';
import { loadConfig } from '../services/tracker/src/config.ts';
import { blurb, searchPage, RETRY_LATER } from './fixtures.ts';

process.env.LOG_LEVEL = 'silent';

const H = 3600_000, D = 24 * H;
const NOW = Date.parse('2026-12-01T12:00:00Z');
const day = (n: number) => new Date(NOW - n * D).toISOString().slice(0, 10);
const meta = (id: number, o: { updated?: string | null; complete?: boolean; fetchedAt?: number } = {}) => ({
  workid: id, title: `W${id}`, authors: [], fandoms: [], rating: null, warnings: [], categories: [], relationships: [], characters: [], freeforms: [],
  summary: '', language: 'English', words: 1, chaptersPublished: 1, chaptersTotal: null, complete: o.complete ?? false, updated: o.updated === undefined ? day(1) : o.updated,
  series: [], kudos: null, hits: null, fetchedAt: o.fetchedAt ?? NOW,
}) as WorkMeta;

const cfgFor = (extra: Record<string, string> = {}) => loadConfig({ DB_PATH: ':memory:', AO3_CHECK_VIA: 'search', RATE_REFILL_SECONDS: '0.001', RATE_MIN_INTERVAL_SECONDS: '0', REFRESH_INTERVAL_HOURS: '0', WATCH_INTERVAL_MINUTES: '0', ...extra } as NodeJS.ProcessEnv);

test('tier math: ongoing/active 3h, 30-180d 12h, dormant 48h, complete or abandoned 7d', () => {
  const s = cfgFor().schedule;
  assert.equal(tierOf(meta(1, { updated: day(2) }), NOW, s), 'active');
  assert.equal(tierOf(meta(1, { updated: day(29) }), NOW, s), 'active');
  assert.equal(tierOf(meta(1, { updated: day(31) }), NOW, s), 'mid');
  assert.equal(tierOf(meta(1, { updated: day(179) }), NOW, s), 'mid');
  assert.equal(tierOf(meta(1, { updated: day(181) }), NOW, s), 'dormant');
  assert.equal(tierOf(meta(1, { updated: day(800) }), NOW, s), 'done', 'abandoned');
  assert.equal(tierOf(meta(1, { updated: day(1), complete: true }), NOW, s), 'done');
  assert.equal(tierOf(meta(1, { updated: null }), NOW, s), 'mid', 'unknown date: middle tier');
  assert.equal(tierOf(meta(1, { updated: '05 Mar 2026' }), Date.parse('2026-03-10'), s), 'active', 'blurb date format');

  const due = (m: WorkMeta, fetchedAt: number, attempts = 0) => workDueAt({ status: 'ok', meta: m, fetchedAt, attempts }, NOW, s).dueAt - fetchedAt;
  assert.equal(due(meta(1, { updated: day(2) }), NOW), 3 * H);
  assert.equal(due(meta(1, { updated: day(90) }), NOW), 12 * H);
  assert.equal(due(meta(1, { updated: day(300) }), NOW), 48 * H);
  assert.equal(due(meta(1, { complete: true }), NOW), 7 * D);
  // Works AO3 keeps not returning back off exponentially, up to 32x.
  assert.equal(due(meta(1, { updated: day(2) }), NOW, 2), 3 * H * 4);
  assert.equal(due(meta(1, { updated: day(2) }), NOW, 9), 3 * H * 32);
  assert.equal(workDueAt({ status: 'missing', meta: null, fetchedAt: NOW, attempts: 3 }, NOW, s).dueAt - NOW, 6 * H * 8);
  // Lost works (AO3 said 404) are looked at again only after a month.
  assert.deepEqual(workDueAt({ status: 'lost', meta: meta(1), fetchedAt: NOW, attempts: 0 }, NOW, s), { dueAt: NOW + 30 * D, tier: 'lost' });
  // Never fetched = due immediately.
  assert.deepEqual(workDueAt(undefined, NOW, s), { dueAt: 0, tier: 'unknown' });
});

test('describeSchedule lists the tiers for the dashboard and follows the environment', () => {
  const d = describeSchedule(cfgFor({ SCHEDULE_ACTIVE_HOURS: '2', SCHEDULE_DONE_DAYS: '10', RATE_REFILL_SECONDS: '20' }));
  assert.deepEqual(d.tiers.map((t) => [t.id, t.everyHours]), [['active', 2], ['mid', 12], ['dormant', 48], ['done', 240]]);
  assert.equal(d.sustainedRequestsPerMinute, 3);
  assert.equal(d.sliceRequests, 15);
});

function setup(extra: Record<string, string> = {}, fetchImpl?: (url: string) => Promise<Response>) {
  const calls: string[] = [];
  const fetch = fetchImpl ?? (async (url: string) => {
    const u = new URL(url);
    const ids = [...(u.searchParams.get('work_search[query]') ?? '').matchAll(/\d+/g)].map((m) => Number(m[0]));
    return new Response(searchPage(ids.map((i) => blurb(i))));
  });
  const cfg = cfgFor(extra);
  const cache = new MetaCache(':memory:');
  const gw = new Gateway(cache, cfg, async (u) => { calls.push(u); return fetch(u); });
  let targets: Targets = { works: [], series: [] };
  const sched = new Scheduler(gw, cache, cfg, { info() {}, warn() {} }, { targets: async () => targets });
  return { cfg, cache, gw, sched, calls, setTargets: (t: Targets) => { targets = t; } };
}

test('scheduler: only due works are selected, oldest-due first; new works come first', () => {
  const { cache, sched } = setup();
  const now = Date.now();
  const iso = (n: number) => new Date(now - n * D).toISOString().slice(0, 10);
  cache.putWork(meta(1, { updated: iso(2), fetchedAt: now - 4 * H }));      // active, 4h old  -> due (3h)
  cache.putWork(meta(2, { updated: iso(2), fetchedAt: now - 1 * H }));      // active, 1h old  -> not due
  cache.putWork(meta(3, { updated: iso(100), fetchedAt: now - 14 * H }));   // mid, 14h old    -> due (12h), 2h overdue
  cache.putWork(meta(4, { updated: iso(100), fetchedAt: now - 11 * H }));   // mid, 11h old    -> not due
  cache.putWork(meta(5, { complete: true, fetchedAt: now - 6 * D }));       // done, 6d old    -> not due
  cache.putWork(meta(6, { complete: true, fetchedAt: now - 8 * D }));       // done, 8d old    -> due, oldest
  cache.putMissing(7, now - 1 * H);                                         // missing, backs off 6h
  const plan = sched.plan({ works: [1, 2, 3, 4, 5, 6, 7, 8], series: [] }, now);
  assert.deepEqual(plan.items.map((i) => i.id), [8, 6, 3, 1], 'never-fetched 8 first, then by how long overdue they are');
  assert.deepEqual(plan.tiers, { active: 2, mid: 2, dormant: 0, done: 2, missing: 1, lost: 0, tracked: 0, unknown: 1, series: 0 });
  assert.ok(plan.nextDueAt! > now, 'next due time reported');
});

test('scheduler: a slice spends at most its request budget, then the rest follows; the pass is recorded', async () => {
  const { sched, gw, calls, setTargets, cache } = setup({ SCHEDULE_SLICE_REQUESTS: '2' });
  const ids = Array.from({ length: 100 }, (_, i) => 1000 + i);   // 5 search batches
  setTargets({ works: ids, series: [] });
  const a = await sched.runSlice();
  assert.equal(a.works, 40, '2 requests x 20 works');
  assert.equal(a.stoppedBy, 'budget');
  assert.equal(calls.length, 2);
  assert.equal(sched.status().dueNow, 60);
  assert.equal(sched.status().pass!.total, 100);
  assert.equal(sched.status().pass!.done, 40);
  await sched.runSlice();
  const c = await sched.runSlice();
  assert.equal(c.stoppedBy, 'done');
  assert.equal(calls.length, 5);
  assert.equal(cache.getWorks(ids).size, 100);
  const idle = await sched.runSlice();
  assert.equal(idle.requests, 0, 'nothing due: no requests');
  const st = sched.status();
  assert.equal(st.pass, null);
  assert.equal(st.lastPass!.works, 100);
  assert.equal(st.lastPass!.requests, 5);
  assert.equal(st.lastPass!.rateLimited, 0);
  assert.ok(st.lastPass!.durationMs >= 0 && st.lastPass!.finishedAt >= st.lastPass!.startedAt);
  assert.equal(st.dueNow, 0);
  assert.ok(st.nextDueAt! > Date.now());
  assert.deepEqual(JSON.parse(cache.getKv('scheduler')!).lastPass.works, 100, 'persisted');
  void gw;
});

test('scheduler: a slice stops at the first rate limit and does nothing while paused', async () => {
  let limited = true;
  const { sched, calls, setTargets, gw } = setup({ SCHEDULE_SLICE_REQUESTS: '15' }, async () => (limited
    ? new Response(RETRY_LATER, { status: 429, headers: { 'Retry-After': '600' } })
    : new Response(searchPage([blurb(1)]))));
  setTargets({ works: Array.from({ length: 100 }, (_, i) => i + 1), series: [3, 4] });
  const a = await sched.runSlice();
  assert.equal(a.stoppedBy, 'paused');
  assert.equal(a.rateLimited, 1);
  assert.equal(calls.length, 1, 'one request hit the limit, nothing else was sent');
  assert.ok(gw.pausedUntil()! > Date.now() + 5 * 60_000);
  const b = await sched.runSlice();
  assert.equal(b.stoppedBy, 'paused');
  assert.equal(b.requests, 0);
  assert.equal(calls.length, 1);
  assert.ok(sched.status().pass, 'the pass stays open until the backlog is cleared');
  assert.equal(sched.status().pass!.rateLimited, 1);
  limited = false;
});

test('scheduler: series pages are scheduled too, and failed lookups are not retried every slice', async () => {
  const { sched, cache, setTargets, calls } = setup({}, async (url) => {
    if (url.includes('/series/')) return new Response('<html><body>nothing here</body></html>');
    return new Response(searchPage([]));  // search finds nothing, and the work page fallback 404s below
  });
  setTargets({ works: [], series: [9] });
  const r = await sched.runSlice();
  assert.equal(calls.filter((u) => u.includes('/series/9')).length, 1);
  assert.equal(r.series, 0, 'no series parsed: not counted as checked');
  await sched.runSlice();
  assert.equal(calls.filter((u) => u.includes('/series/9')).length, 1, 'skipped for a while after a failed check');
  void cache;
});

test('GET /api/status: scheduler + ao3 objects; the old fields stay', async () => {
  const app = await buildApp(cfgFor(), async (u) => new Response(searchPage([blurb(1)])));
  const s = (await app.inject({ url: '/api/status' })).json();
  for (const k of ['limiter', 'lastError', 'cache', 'watcher', 'refresher', 'scheduler', 'ao3']) assert.ok(k in s, k);
  assert.deepEqual(Object.keys(s.scheduler).sort(), ['checkedAt', 'dueNow', 'enabled', 'lastError', 'lastPass', 'lastSlice', 'nextDueAt', 'nextRunAt', 'pass', 'running', 'schedule', 'series', 'tiers', 'works'].sort());
  assert.equal(s.scheduler.schedule.tiers.length, 4);
  assert.equal(typeof s.limiter.rateFactor, 'number');
  assert.ok('requestsLastMinute' in s.limiter);
  assert.deepEqual(s.ao3, { loggedIn: false, cookieStatus: 'none', cookieSource: null });
  await app.close();
});

test('AO3 cookie: saved through the API, used at once, never shown, cleared when AO3 says the session expired', async () => {
  const SECRET = 'SeCrEt-session-value-123';
  const seen: (string | null)[] = [];
  let expire = false;
  const fetch = async (url: string, init?: RequestInit) => {
    seen.push(new Headers(init?.headers).get('cookie'));
    const r = new Response(searchPage([blurb(1), blurb(2), blurb(3)]));
    if (expire) Object.defineProperty(r, 'url', { value: 'https://archiveofourown.org/users/login?restricted=true' });
    return r;
  };
  const cfg = cfgFor({ API_KEY: 'k3y' });
  const app = await buildApp(cfg, fetch as never);
  const key = { 'x-api-key': 'k3y' };
  assert.equal((await app.inject({ method: 'PUT', url: '/api/ao3-cookie', payload: { cookie: SECRET } })).statusCode, 401, 'needs the API key like every /api route');
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/ao3-cookie' })).statusCode, 401);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/ao3-cookie', headers: key, payload: { cookie: '' } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/ao3-cookie', headers: key, payload: { cookie: 'a=b\r\nX: y' } })).statusCode, 400);
  const put = await app.inject({ method: 'PUT', url: '/api/ao3-cookie', headers: key, payload: { cookie: `_otwarchive_session=${SECRET}` } });
  assert.equal(put.statusCode, 204);
  assert.equal(put.body, '');

  const status = await app.inject({ url: '/api/status', headers: key });
  assert.deepEqual(status.json().ao3, { loggedIn: true, cookieStatus: 'ok', cookieSource: 'app' });
  assert.ok(!status.body.includes(SECRET), 'the cookie is never returned');

  await app.inject({ url: '/api/works?ids=1&wait=5&priority=high', headers: key });
  assert.equal(seen.at(-1), `_otwarchive_session=${SECRET}`, 'the very next AO3 request carries it');

  // Session expired: AO3 bounces a logged-in request to the login page.
  expire = true;
  await app.inject({ url: '/api/works?ids=2&wait=5&priority=high', headers: key });
  const after = (await app.inject({ url: '/api/status', headers: key })).json();
  assert.deepEqual(after.ao3, { loggedIn: false, cookieStatus: 'expired', cookieSource: null });
  expire = false;
  await app.inject({ url: '/api/works?ids=3&wait=5&priority=high', headers: key });
  assert.equal(seen.at(-1), null, 'the dead cookie is no longer sent');
  assert.equal(app.gateway.session.cookie(), null);

  // Saving again works; DELETE removes it.
  await app.inject({ method: 'PUT', url: '/api/ao3-cookie', headers: key, payload: { cookie: SECRET } });
  assert.equal(app.gateway.session.cookie(), `_otwarchive_session=${SECRET}`, 'a bare value is treated as the session cookie');
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/ao3-cookie', headers: key })).statusCode, 204);
  assert.deepEqual((await app.inject({ url: '/api/status', headers: key })).json().ao3, { loggedIn: false, cookieStatus: 'none', cookieSource: null });
  await app.close();
});

test('AO3 cookie from AO3_COOKIE is used until a saved one replaces it, and is reported as env', async () => {
  const seen: (string | null)[] = [];
  const app = await buildApp(cfgFor({ AO3_COOKIE: 'x=envcookie' }), (async (_u: string, init?: RequestInit) => { seen.push(new Headers(init?.headers).get('cookie')); return new Response(searchPage([blurb(1)])); }) as never);
  assert.deepEqual((await app.inject({ url: '/api/status' })).json().ao3, { loggedIn: true, cookieStatus: 'ok', cookieSource: 'env' });
  await app.inject({ url: '/api/works?ids=1&wait=5' });
  assert.equal(seen.at(-1), 'x=envcookie');
  await app.inject({ method: 'PUT', url: '/api/ao3-cookie', payload: { cookie: 'y=saved' } });
  assert.equal((await app.inject({ url: '/api/status' })).json().ao3.cookieSource, 'app');
  await app.inject({ url: '/api/works?ids=2&wait=5' });
  assert.equal(seen.at(-1), 'y=saved');
  await app.close();
});

test('gateway marks a work AO3 answers 404 for as lost, keeps its title, and does not ask again for a month', async () => {
  const cache = new MetaCache(':memory:');
  cache.putWork(meta(2, { fetchedAt: NOW - 10 * D }));
  const urls: string[] = [];
  const gw = new Gateway(cache, cfgFor(), async (url) => {
    urls.push(url);
    const u = new URL(url);
    if (u.pathname === '/works/search') return new Response(searchPage([]));
    return new Response('not found', { status: 404 });
  });
  await gw.refresh([2], 0, 'high');
  const got = await gw.works([2], { cacheOnly: true });
  assert.deepEqual(got.lost, [2]);
  assert.equal(got.works[0]?.title, 'W2', 'last known metadata is kept');
  assert.equal(cache.stats().lost, 1);
  const before = urls.length;
  await gw.refresh([2], 0, 'high');
  assert.equal(urls.length, before, 'a lost work is not requested again within the lost interval');
  // If it comes back, the search finds it and the lost flag clears.
  cache.putWork(meta(2));
  assert.equal(cache.getWorks([2]).get(2)?.status, 'ok');
});

test('default check mode reads each work\'s own page (no search), one request per work, and slices budget one per work', async () => {
  const cache = new MetaCache(':memory:');
  const urls: string[] = [];
  const cfg = cfgFor({ AO3_CHECK_VIA: 'page' });
  const gw = new Gateway(cache, cfg, async (url) => {
    urls.push(url);
    const id = Number(new URL(url).pathname.split('/').pop());
    if (id === 3) return new Response('gone', { status: 404 });
    return new Response(searchPage([]).replace('</body>', '') + '');   // an unparseable page: counts as missing, not lost
  });
  await gw.refresh([1, 2, 3], 0, 'high');
  assert.equal(urls.filter((u) => u.includes('/works/search')).length, 0, 'no search requests');
  assert.equal(urls.length, 3, 'one page request per work');
  assert.equal(cache.getWorks([3]).get(3)?.status, 'lost');
  assert.equal(cache.getWorks([1]).get(1)?.status, 'missing');
});

test('tracked-only works (a reading position, not in any list) are scanned monthly, a few at a time, and only when nothing else is due', async () => {
  const cache = new MetaCache(':memory:');
  const seen: string[] = [];
  const cfg = cfgFor({ AO3_CHECK_VIA: 'page' });
  const gw = new Gateway(cache, cfg, async (url) => { seen.push(url); return new Response('x', { status: 404 }); });
  cache.putWork(meta(10, { updated: day(1), fetchedAt: NOW - 1000 }));             // reading list, fresh: nothing regular is due
  cache.putWork(meta(21, { fetchedAt: NOW - 5 * D }));                              // tracked, looked at 5 days ago: not due for a month
  cache.putWork(meta(22, { fetchedAt: NOW - 40 * D }));                             // tracked, 40 days ago: due
  const targets: Targets = { works: [10], series: [], tracked: [10, 21, 22, 23, 24, 25, 26, 27, 28] };
  const sched = new Scheduler(gw, cache, cfg, { info() {}, warn() {} }, { targets: async () => targets, now: () => NOW });
  const plan = sched.plan(targets, NOW);
  assert.equal(plan.items.length, 0, 'the reading-list work is fresh');
  assert.deepEqual(plan.tracked.map((i) => i.id).sort((a, b) => a - b), [22, 23, 24, 25, 26, 27, 28], '10 follows the normal schedule, 21 is not due, never-seen ones are');
  assert.equal(plan.tiers.tracked, 8);
  const r = await sched.runSlice();
  assert.equal(seen.length, 5, 'at most 5 requests per background slice');
  assert.equal(r.stoppedBy, 'budget');
  // A regular due work takes over: tracked ones wait.
  const plan2 = sched.plan({ works: [10, 11], series: [], tracked: [30] }, NOW);
  assert.deepEqual(plan2.items.map((i) => i.id), [11]);
});

test('tracked-only scan is capped per day: faster while works were never looked at, slower afterwards', async () => {
  const run = async (scannedBefore: boolean) => {
    const cache = new MetaCache(':memory:');
    const seen: string[] = [];
    const cfg = cfgFor({ AO3_CHECK_VIA: 'page' });
    const gw = new Gateway(cache, cfg, async (url) => { seen.push(url); return new Response('x', { status: 404 }); });
    const tracked = Array.from({ length: 600 }, (_, i) => 1000 + i);
    if (scannedBefore) for (const id of tracked) cache.putWork(meta(id, { fetchedAt: NOW - 40 * D }));
    const sched = new Scheduler(gw, cache, cfg, { info() {}, warn() {} }, { targets: async () => ({ works: [], series: [], tracked }), now: () => NOW });
    for (let i = 0; i < 60; i++) await sched.runSlice();
    return { used: cache.getKv('trackedToday')?.split(':')[1], requests: seen.length };
  };
  assert.deepEqual(await run(false), { used: '250', requests: 250 }, 'a backlog of never-seen works: 250 a day');
  assert.deepEqual(await run(true), { used: '50', requests: 50 }, 'routine monthly rechecks: 50 a day');
});

