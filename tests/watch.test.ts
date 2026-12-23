import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import * as cheerio from 'cheerio';
import { Ao3RateLimiter, normaliseNtfy, sendNtfy, TrackSyncClient, authHeader } from '../packages/core/src/index.ts';
import { openDb } from '../services/tracksync/src/db.ts';
import { SyncStore } from '../services/tracksync/src/sync.ts';
import { buildApp as buildSync } from '../services/tracksync/src/app.ts';
import { loadConfig as loadSyncConfig } from '../services/tracksync/src/config.ts';
import { buildApp } from '../services/tracker/src/app.ts';
import { loadConfig } from '../services/tracker/src/config.ts';
import { htmlToEpub } from '../services/tracker/src/epub/build.ts';
import { renderCover, wrapText, coverSvg } from '../services/tracker/src/epub/cover.ts';
import { bookPath, safeName } from '../services/tracker/src/library.ts';
import { isPublicHost } from '../services/tracker/src/downloader.ts';
import { blurb, searchPage } from './fixtures.ts';

process.env.LOG_LEVEL = 'silent';

/** The structure of AO3's "Download → HTML" files, trimmed down. */
function ao3Html(id: number, o: { title?: string; chapters?: number; series?: boolean; image?: string } = {}) {
  const n = o.chapters ?? 2;
  const title = o.title ?? 'A Test Work';
  const chapters = Array.from({ length: n }, (_, i) => `
<div class="meta group"><h2 class="heading">Chapter ${i + 1}: Part ${i + 1}</h2>${i === 0 ? '<p>Chapter Notes</p><blockquote class="userstuff"><p>chapter note &amp; more</p></blockquote>' : ''}</div>
<!--chapter content-->
<div class="userstuff"><p>Hello&nbsp;world ${i + 1}…</p><p>line<br>break</p>${o.image && i === 0 ? `<img src="${o.image}" alt="pic">` : ''}</div>`).join('\n');
  return `<!DOCTYPE html><html><head><title>${title} - Someone - Fandom</title><style>x{}</style></head><body>
<div id="preface"><p class="message"><b>${title}</b><br />Posted originally on the <a href="https://archiveofourown.org/">Archive of Our Own</a> at <a href="https://archiveofourown.org/works/${id}">https://archiveofourown.org/works/${id}</a>.</p>
<div class="meta"><dl class="tags">
<dt>Rating:</dt><dd><a href="/tags/Explicit">Explicit</a></dd>
<dt>Fandom:</dt><dd><a href="/tags/f">僕のヒーローアカデミア | My Hero Academia</a></dd>
<dt>Additional Tags:</dt><dd><a href="/tags/a">Slow Burn</a>, <a href="/tags/b">Angst &amp; Fluff</a></dd>
<dt>Language:</dt><dd>English</dd>
${o.series ? '<dt>Series:</dt><dd>Part 2 of <a href="/series/9">The Saga</a></dd>' : ''}
<dt>Stats:</dt><dd>Published: 2020-02-02 Updated: 2026-11-21 Words: 1,000 Chapters: ${n}/?</dd></dl>
<h1>${title}</h1><div class="byline">by <a rel="author" href="/users/Someone/pseuds/Someone">Someone</a></div>
<p>Summary</p><blockquote class="userstuff"><p>A summary &amp; stuff.</p></blockquote></div></div>
<div id="chapters" class="userstuff">${chapters}
<div class="meta" id="endnotes${n}"><h3>Chapter End Notes</h3><blockquote class="userstuff"><p>end note</p></blockquote></div>
</div>
<div id="afterword"><div class="meta"><h2 class="heading">Afterword</h2><p>Works inspired by this one</p></div><p class="message">Please drop by the Archive</p></div>
</body></html>`;
}

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

test('cover: PNG at 750×1100, long titles wrap and shrink, CJK counts as wide', async () => {
  const png = await renderCover('AMP', 'MizuTori');
  assert.deepEqual([...png.slice(0, 8)], [...PNG]);
  const view = new DataView(png.buffer, png.byteOffset);
  assert.equal(view.getUint32(16), 750);
  assert.equal(view.getUint32(20), 1100);
  const long = 'The Quiet Years of a Very Long Title That Keeps Going: A Tale of Two Heroes and Their Unfortunate Dilemmas';
  assert.ok(wrapText(long, 60, 630).length >= 3);
  assert.ok(wrapText('僕のヒーローアカデミア僕のヒーローアカデミア', 70, 630).length >= 2, 'CJK has no spaces but still wraps');
  assert.match(coverSvg('a <b> & "c"', 'x'), /a &lt;b&gt; &amp; &quot;c&quot;/, 'text is escaped');
});

test('EPUB: structure, metadata, valid XHTML, one file per chapter', async () => {
  const book = await htmlToEpub(ao3Html(321, { series: true }), { series: { title: 'The Saga', part: 2 } });
  assert.equal(book.title, 'A Test Work');
  assert.deepEqual(book.authors, ['Someone']);
  assert.equal(book.workId, 321);
  assert.equal(book.chapters, 2);

  const names = Object.keys(unzipSync(book.epub));
  assert.equal(names[0], 'mimetype', 'mimetype comes first');
  const files = unzipSync(book.epub);
  assert.equal(strFromU8(files.mimetype!), 'application/epub+zip');
  assert.deepEqual([...files['OEBPS/cover.png']!.slice(0, 8)], [...PNG], 'a generated cover is bundled');
  for (const f of ['OEBPS/content.opf', 'OEBPS/toc.ncx', 'OEBPS/nav.xhtml', 'OEBPS/chapter_001.xhtml', 'OEBPS/chapter_002.xhtml', 'OEBPS/info.xhtml', 'META-INF/container.xml']) assert.ok(files[f], f);

  // Every XML document must be well-formed (named entities and unclosed <br> are what usually break).
  for (const [name, data] of Object.entries(files)) {
    if (!/\.(xhtml|opf|ncx|xml)$/.test(name)) continue;
    const $ = cheerio.load(strFromU8(data), { xml: true });
    assert.ok($.root().children().length, name);
    assert.doesNotMatch(strFromU8(data), /&nbsp;|<br>|<img[^>]*[^/]>/, `${name} has HTML-only markup`);
  }
  const ch1 = strFromU8(files['OEBPS/chapter_001.xhtml']!);
  assert.match(ch1, /Hello&#160;world 1…/);
  assert.match(ch1, /line<br\/>break/);
  assert.match(ch1, /chapter note &amp; more/);

  const opf = strFromU8(files['OEBPS/content.opf']!);
  assert.match(opf, /<dc:title>A Test Work<\/dc:title>/);
  assert.match(opf, /<dc:creator[^>]*>Someone<\/dc:creator>/);
  assert.match(opf, /<dc:subject>Angst &amp; Fluff<\/dc:subject>/);
  assert.match(opf, /<dc:subject>僕のヒーローアカデミア \| My Hero Academia<\/dc:subject>/);
  assert.match(opf, /calibre:series" content="The Saga"/);
  assert.match(opf, /calibre:series_index" content="2"/);
  assert.match(opf, /belongs-to-collection[^>]*>The Saga</);
  assert.match(opf, /<dc:date>2026-11-21<\/dc:date>/);

  // Same work twice → same identifier, so a library replaces rather than duplicates it.
  const again = await htmlToEpub(ao3Html(321, { chapters: 3 }));
  assert.equal(strFromU8(unzipSync(again.epub)['OEBPS/content.opf']!).match(/urn:uuid:[\w-]+/)![0], opf.match(/urn:uuid:[\w-]+/)![0]);
});

test('EPUB: embedded images are bundled, unreachable ones dropped', async () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  const ok = await htmlToEpub(ao3Html(5, { image: 'https://img.example.com/a.jpg' }), { fetchImage: async () => ({ data: jpeg, type: 'image/jpeg' }) });
  const f = unzipSync(ok.epub);
  assert.ok(f['OEBPS/images/img0001.jpg']);
  assert.match(strFromU8(f['OEBPS/chapter_001.xhtml']!), /<img src="images\/img0001\.jpg" alt="pic"\/>/);
  assert.match(strFromU8(f['OEBPS/content.opf']!), /image\/jpeg/);
  const gone = await htmlToEpub(ao3Html(5, { image: 'https://img.example.com/a.jpg' }), { fetchImage: async () => null });
  assert.doesNotMatch(strFromU8(unzipSync(gone.epub)['OEBPS/chapter_001.xhtml']!), /<img/);
  assert.equal(isPublicHost('192.168.1.5'), false);
  assert.equal(isPublicHost('localhost'), false);
  assert.equal(isPublicHost('nas'), false);
  assert.equal(isPublicHost('img.example.com'), true);
});

test('library layout: Destination/<series or work>/<work>.epub, numbered inside a series', () => {
  const root = '/lib/regular';
  assert.equal(bookPath(root, { workid: 1, title: 'AMP' }), '/lib/regular/AMP/AMP.epub');
  assert.equal(bookPath(root, { workid: 2, title: 'Part Two', series: { title: 'The Saga', part: 2 } }), '/lib/regular/The Saga/02 - Part Two.epub');
  assert.equal(bookPath(root, { workid: 3, title: 'No Part', series: { title: 'The Saga', part: null } }), '/lib/regular/The Saga/No Part.epub');
  assert.equal(safeName('a/b\\c:d*e?f"g<h>i|j', 'x'), 'a b c d e f g h i j');
  assert.equal(safeName('../..', 'fallback'), 'fallback');
  assert.equal(safeName('...', 'fallback'), 'fallback');
  assert.ok(Buffer.byteLength(safeName('日本語'.repeat(80), 'x')) <= 150);
  assert.ok(bookPath(root, { workid: 4, title: '../../etc/passwd' }).startsWith('/lib/regular/'), 'cannot escape the library');
});

test('limiter: idle work (downloads) waits behind everything else; pause survives a restart', async () => {
  let now = 0;
  const mk = () => new Ao3RateLimiter({ now: () => now, sleep: async (ms) => { now += ms; }, random: () => 0 });
  const l = mk();
  const order: string[] = [];
  const first = l.schedule(async () => {}, 'high');   // starts straight away; the rest queue behind it
  await Promise.all([
    first,
    l.schedule(async () => { order.push('idle'); }, 'idle'),
    l.schedule(async () => { order.push('low'); }, 'low'),
    l.schedule(async () => { order.push('high'); }, 'high'),
  ]);
  assert.deepEqual(order, ['high', 'low', 'idle']);

  const until = l.reportRateLimited(null);
  assert.ok(l.status().slowUntil! > until, 'slow start after a pause');
  const rebooted = mk();
  rebooted.restore({ pausedUntil: until, consecutiveRateLimits: 1 });
  assert.equal(rebooted.status().pausedUntil, until, 'a restart does not clear the penalty');
});

test('ntfy: settings are validated, messages are posted as JSON with the token', async () => {
  assert.equal(normaliseNtfy({ url: '', topic: '' }).target, null);
  assert.ok(normaliseNtfy({ url: 'ftp://x', topic: 'a b' }).errors.url);
  assert.ok(normaliseNtfy({ url: 'https://ntfy.example.com', topic: 'a b' }).errors.topic);
  const { target } = normaliseNtfy({ url: 'https://ntfy.example.com/', topic: 'ao3', token: ' tk_1 ' });
  assert.deepEqual(target, { url: 'https://ntfy.example.com', topic: 'ao3', token: 'tk_1' });
  let seen: { url: string; init: RequestInit } | null = null;
  await sendNtfy(target!, { title: 'Ünïcode ✓', message: 'm', click: 'https://x' }, (async (url: string, init: RequestInit) => { seen = { url, init }; return new Response('{}'); }) as unknown as typeof fetch);
  assert.equal(seen!.url, 'https://ntfy.example.com');
  assert.equal((seen!.init.headers as Record<string, string>).Authorization, 'Bearer tk_1');
  assert.equal(JSON.parse(seen!.init.body as string).title, 'Ünïcode ✓');
  await assert.rejects(sendNtfy(target!, { title: 't', message: 'm' }, (async () => new Response('nope', { status: 403 })) as unknown as typeof fetch), /HTTP 403/);
});

test('watcher: notifies once per update, downloads into the chosen library, baseline never notifies', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ao3lib-'));
  let chapters = 3;
  const ao3Calls: string[] = [];
  const ao3 = async (url: string) => {
    ao3Calls.push(url);
    const u = new URL(url);
    if (u.pathname.startsWith('/downloads/')) return new Response(ao3Html(Number(u.pathname.split('/')[2]), { title: 'Watched Work', chapters, series: true }));
    const ids = [...(u.searchParams.get('work_search[query]') ?? '').matchAll(/\d+/g)].map((m) => Number(m[0]));
    return new Response(searchPage(ids.map((i) => blurb(i, { title: `Watched ${i}`, ch: `${chapters}/10`, series: 9 }))));
  };

  // A stand-in for TrackSync's internal endpoint.
  let targets: unknown[] = [];
  const sync = createServer((req, res) => {
    if (req.url === '/internal/watch-targets' && req.headers['x-internal-token'] === 'tok') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ works: targets })); } else { res.statusCode = 404; res.end(); }
  });
  await new Promise<void>((r) => sync.listen(0, '127.0.0.1', r));
  const syncUrl = `http://127.0.0.1:${(sync.address() as AddressInfo).port}`;

  const sent: { url: string; body: { title: string; message: string; topic: string } }[] = [];
  const ntfyFetch = (async (url: string, init: RequestInit) => { sent.push({ url, body: JSON.parse(init.body as string) }); return new Response('{}'); }) as unknown as typeof fetch;
  const cfg = loadConfig({
    DB_PATH: ':memory:', AO3_CHECK_VIA: 'search', RATE_REFILL_SECONDS: '0.001', RATE_MIN_INTERVAL_SECONDS: '0', REFRESH_INTERVAL_HOURS: '0', WATCH_INTERVAL_MINUTES: '0',
    TRACKSYNC_URL: syncUrl, INTERNAL_TOKEN: 'tok', LIBRARY_DIR_REGULAR: join(root, 'regular'), LIBRARY_DIR_ADULT: join(root, 'adult'),
  } as NodeJS.ProcessEnv);
  const app = await buildApp(cfg, ao3, undefined, { ntfyFetch, imageFetch: (async () => new Response('', { status: 404 })) as unknown as typeof fetch });
  const ntfy = { url: 'https://ntfy.example.com', topic: 'ao3', token: null };
  targets = [
    { workid: 700, users: [{ userid: 1, notify: true, download: 'regular', ntfy }] },
    { workid: 701, users: [{ userid: 1, notify: false, download: 'adult', ntfy }, { userid: 2, notify: true, download: null, ntfy: { ...ntfy, topic: 'other' } }] },
    { workid: 702, users: [{ userid: 2, notify: true, download: null, ntfy: null }] },   // wants notifications but has no ntfy settings
  ];

  // First run: baseline only. Books are saved (never downloaded yet), nobody is notified.
  let r = await app.watcher.runOnce();
  assert.equal(r?.error, undefined);
  assert.equal(r?.notified, 0, 'the first sighting is a baseline, not an update');
  assert.equal(r?.downloaded, 2);
  assert.ok(existsSync(join(root, 'regular', 'The Series', '02 - Watched Work.epub')), 'series work goes in its series folder, numbered');
  assert.ok(existsSync(join(root, 'adult', 'The Series', '02 - Watched Work.epub')));
  assert.equal(sent.length, 0);

  // Nothing changed: a second run does no work and sends nothing.
  const callsBefore = ao3Calls.filter((u) => u.includes('/downloads/')).length;
  r = await app.watcher.runOnce();
  assert.equal(r?.downloaded, 0);
  assert.equal(ao3Calls.filter((u) => u.includes('/downloads/')).length, callsBefore, 'no re-download without an update');

  // The author posts a chapter. Force a re-check by making the cache stale.
  chapters = 4;
  Object.assign(cfg.schedule, { activeMs: 1, midMs: 1, dormantMs: 1, doneMs: 1 }); // everything counts as due
  r = await app.watcher.runOnce();
  assert.equal(r?.notified, 2, 'user 1 for 700, user 2 for 701; 702 has no ntfy settings');
  assert.equal(r?.downloaded, 2);
  assert.deepEqual(sent.map((s) => s.body.topic).sort(), ['ao3', 'other']);
  const m = sent.find((s) => s.body.topic === 'ao3')!;
  assert.match(m.body.title, /^Updated: Watched 700$/);
  assert.match(m.body.message, /^Good Omens · Chapter 4 of 10/, 'the fandom comes first so it is clear which work world this is');
  const epub = unzipSync(readFileSync(join(root, 'regular', 'The Series', '02 - Watched Work.epub')));
  assert.match(strFromU8(epub['OEBPS/chapter_001.xhtml']!), /Hello/);
  assert.equal(readdirSync(join(root, 'regular', 'The Series')).length, 1, 'overwritten in place, no duplicates');

  // …and the same update is not announced again.
  r = await app.watcher.runOnce();
  assert.equal(r?.notified, 0);
  assert.equal(sent.length, 2);

  // A failing ntfy server is retried next run instead of being forgotten.
  chapters = 5;
  const failing = (async () => new Response('down', { status: 503 })) as unknown as typeof fetch;
  (app.watcher as unknown as { ntfyFetch: typeof fetch }).ntfyFetch = failing;
  assert.equal((await app.watcher.runOnce())?.notified, 0);
  (app.watcher as unknown as { ntfyFetch: typeof fetch }).ntfyFetch = ntfyFetch;
  assert.equal((await app.watcher.runOnce())?.notified, 2, 'retried after the server came back');

  await app.close();
  await new Promise((r) => sync.close(r));
});

test('tracker: downloads are skipped, not crashed, when a library folder is not configured', async () => {
  const sync = createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ works: [{ workid: 800, users: [{ userid: 1, notify: false, download: 'adult', ntfy: null }] }] })); });
  await new Promise<void>((r) => sync.listen(0, '127.0.0.1', r));
  const cfg = loadConfig({ DB_PATH: ':memory:', AO3_CHECK_VIA: 'search', RATE_REFILL_SECONDS: '0.001', RATE_MIN_INTERVAL_SECONDS: '0', REFRESH_INTERVAL_HOURS: '0', WATCH_INTERVAL_MINUTES: '0', TRACKSYNC_URL: `http://127.0.0.1:${(sync.address() as AddressInfo).port}`, INTERNAL_TOKEN: 'tok' } as NodeJS.ProcessEnv);
  const app = await buildApp(cfg, async (url: string) => new Response(searchPage([blurb(800)])));
  const r = await app.watcher.runOnce();
  assert.equal(r?.error, undefined);
  assert.equal(r?.downloaded, 0);
  const status = (await app.inject({ url: '/api/status' })).json();
  assert.deepEqual(status.watcher.libraries, { regular: false, adult: false });
  await app.close();
  await new Promise((r) => sync.close(r));
});

/** A fake AO3 that serves search blurbs (chapters follow `state.chapters`), download pages, and can be told to rate-limit downloads. */
function fakeAo3(state: { chapters: number; limitDownloads?: boolean; hide?: number[] }) {
  const calls: string[] = [];
  const fetch = async (url: string) => {
    calls.push(url);
    const u = new URL(url);
    if (u.pathname.startsWith('/downloads/')) {
      if (state.limitDownloads) return new Response('Retry later', { status: 429, headers: { 'Retry-After': '600' } });
      return new Response(ao3Html(Number(u.pathname.split('/')[2]), { title: 'Saved Work', chapters: state.chapters }));
    }
    if (/^\/works\/\d+/.test(u.pathname)) return new Response('nope', { status: 404 });
    const ids = [...(u.searchParams.get('work_search[query]') ?? '').matchAll(/\d+/g)].map((m) => Number(m[0])).filter((i) => !state.hide?.includes(i));
    return new Response(searchPage(ids.map((i) => blurb(i, { title: `Work ${i}`, ch: `${state.chapters}/10` }))));
  };
  return { fetch, calls };
}

const fastCfg = (extra: Record<string, string>) => loadConfig({ DB_PATH: ':memory:', AO3_CHECK_VIA: 'search', RATE_REFILL_SECONDS: '0.001', RATE_MIN_INTERVAL_SECONDS: '0', REFRESH_INTERVAL_HOURS: '0', WATCH_INTERVAL_MINUTES: '0', ...extra } as NodeJS.ProcessEnv);

test('POST /api/library/save: saves at high priority, answers with the path, and the watcher does not download it again', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ao3save-'));
  const state = { chapters: 3, limitDownloads: false, hide: [404] as number[] };
  const ao3 = fakeAo3(state);
  let targets: unknown[] = [];
  const sync = createServer((req, res) => {
    if (req.url === '/internal/watch-targets') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ works: targets })); } else { res.statusCode = 404; res.end(); }
  });
  await new Promise<void>((r) => sync.listen(0, '127.0.0.1', r));
  const cfg = fastCfg({ API_KEY: 'k3y', INTERNAL_TOKEN: 'tok', TRACKSYNC_URL: `http://127.0.0.1:${(sync.address() as AddressInfo).port}`, LIBRARY_DIR_REGULAR: join(root, 'regular') });
  const app = await buildApp(cfg, ao3.fetch, undefined, { imageFetch: (async () => new Response('', { status: 404 })) as unknown as typeof fetch });
  const key = { 'x-api-key': 'k3y' };
  const save = (payload: unknown, headers: Record<string, string> = key) => app.inject({ method: 'POST', url: '/api/library/save', headers, payload: payload as object });

  assert.equal((await save({ workid: 900, category: 'regular' }, {})).statusCode, 401, 'API key like every /api route');
  assert.equal((await save({ workid: 'x', category: 'regular' })).statusCode, 400);
  assert.equal((await save({ workid: 900, category: 'weird' })).statusCode, 400);
  const noLib = await save({ workid: 900, category: 'adult' });
  assert.equal(noLib.statusCode, 409);
  assert.match(noLib.json().error, /LIBRARY_DIR_ADULT/);
  assert.equal(ao3.calls.length, 0, 'nothing was fetched for a request that cannot succeed');

  // Unknown work: metadata is fetched at high priority, then the download. The call returns after the file exists.
  const r = await save({ workid: 900, category: 'regular' });
  assert.equal(r.statusCode, 200, r.body);
  const body = r.json();
  assert.equal(body.ok, true);
  assert.equal(body.title, 'Work 900');
  assert.ok(existsSync(body.path), 'the EPUB is on disk when the call returns');
  assert.ok(body.path.startsWith(join(root, 'regular')));
  assert.ok(ao3.calls.some((u) => u.includes('/downloads/900/')));

  // The watcher wants the same book in the same category: same version, so no second download.
  targets = [{ workid: 900, users: [{ userid: 1, notify: false, download: 'regular', ntfy: null }] }];
  const before = ao3.calls.filter((u) => u.includes('/downloads/')).length;
  const w = await app.watcher.runOnce({ quick: true });
  assert.equal(w?.downloaded, 0, 'dedupe: the saved version is recorded');
  assert.equal(ao3.calls.filter((u) => u.includes('/downloads/')).length, before);

  // A new chapter: saving again replaces the file in place.
  state.chapters = 4;
  const again = await save({ workid: 900, category: 'regular' });
  assert.equal(again.statusCode, 200);
  assert.equal(again.json().path, body.path);

  // Not on AO3 (search and page both come back empty).
  const gone = await save({ workid: 404, category: 'regular' });
  assert.equal(gone.statusCode, 404);
  assert.ok(gone.json().error);

  // AO3 rate limits the download itself: 503 right away, with when to come back.
  state.limitDownloads = true;
  const limited = await save({ workid: 900, category: 'regular' });
  assert.equal(limited.statusCode, 503, limited.body);
  assert.ok(limited.json().retryAt > Date.now() + 5 * 60_000);
  // …and while paused nothing else is sent.
  const calls = ao3.calls.length;
  const paused = await save({ workid: 901, category: 'regular' });
  assert.equal(paused.statusCode, 503);
  assert.equal(ao3.calls.length, calls);
  assert.ok(paused.json().retryAt);

  await app.close();
  await new Promise((r) => sync.close(r));
});

test('notifications on by default: the backfill for existing reading-list works is silent, a later update notifies once, an opt-out stays quiet', async () => {
  const sdb = openDb(':memory:');
  const syncApp = await buildSync(sdb, loadSyncConfig({ INTERNAL_TOKEN: 'tok' } as NodeJS.ProcessEnv));
  await syncApp.listen({ port: 0, host: '127.0.0.1' });
  const syncUrl = `http://127.0.0.1:${(syncApp.server.address() as AddressInfo).port}`;
  const c = new TrackSyncClient(`${syncUrl}/api`);
  const made = await c.create('gus', 'hunter22') as { credential: string };
  c.auth = { username: 'gus', credential: made.credential };
  const headers = { Authorization: authHeader({ username: 'gus', credential: made.credential }), 'content-type': 'application/json' };
  // The reading list already existed before notifications became the default; ntfy is set up too.
  await c.syncReadingList({ last_sync: 0, paths: { 'https://archiveofourown.org/works/601': 1, 'https://archiveofourown.org/works/602': 1 } });
  const ntfySent: { topic: string; title: string }[] = [];
  const ntfyFetch = (async (_u: string, init: RequestInit) => { ntfySent.push(JSON.parse(init.body as string)); return new Response('{}'); }) as unknown as typeof fetch;
  const put = await fetch(`${syncUrl}/api/v2/ntfy`, { method: 'PUT', headers, body: JSON.stringify({ url: 'https://ntfy.example.com', topic: 'gus' }) });
  assert.equal(put.status, 200);

  const state = { chapters: 3 };
  const ao3 = fakeAo3(state);
  const cfg = fastCfg({ TRACKSYNC_URL: syncUrl, INTERNAL_TOKEN: 'tok' });
  const app = await buildApp(cfg, ao3.fetch, undefined, { ntfyFetch });

  const first = await app.watcher.runOnce();
  assert.equal(first?.error, undefined);
  assert.equal(first?.works, 2, 'both reading-list works are watched without any per-work switch');
  assert.equal(first?.notified, 0, 'backfill is a silent baseline');
  assert.equal(ntfySent.length, 0);
  assert.equal((await app.watcher.runOnce())?.notified, 0, 'still nothing without an update');

  state.chapters = 4;
  Object.assign(cfg.schedule, { activeMs: 1, midMs: 1, dormantMs: 1, doneMs: 1 }); // due again
  const second = await app.watcher.runOnce();
  assert.equal(second?.notified, 2, 'one notification per work for the update');
  assert.deepEqual(ntfySent.map((m) => m.title).sort(), ['Updated: Work 601', 'Updated: Work 602']);
  assert.equal((await app.watcher.runOnce())?.notified, 0, 'the same update is not announced twice');

  // Opt out of 602 over HTTP; the next update is announced for 601 only.
  assert.equal((await fetch(`${syncUrl}/api/v2/work-prefs`, { method: 'POST', headers, body: JSON.stringify({ ids: [602], notify: false }) })).status, 200);
  state.chapters = 5;
  const third = await app.watcher.runOnce();
  assert.equal(third?.notified, 1);
  assert.deepEqual(ntfySent.slice(2).map((m) => m.title), ['Updated: Work 601']);

  await app.close();
  await syncApp.close();
});

test('a version is the same whether AO3 showed its date as "03 Apr 2017" or "2017-04-03" (no notification flood when the fetch route changes)', async () => {
  const { normalizeSig, workSig } = await import('../services/tracker/src/watcher.ts');
  assert.equal(normalizeSig('12|03 Apr 2017|215437'), '12|2017-04-03|215437');
  assert.equal(normalizeSig('6|7 Dec 2026|15729'), '6|2026-12-07|15729');
  assert.equal(normalizeSig('14|2026-11-28|151853'), '14|2026-11-28|151853');
  assert.equal(normalizeSig('3||100'), '3||100');
  const m = { chaptersPublished: 12, updated: '03 Apr 2017', words: 215437 } as never;
  const n = { chaptersPublished: 12, updated: '2017-04-03', words: 215437 } as never;
  assert.equal(workSig(m), workSig(n));
  assert.notEqual(workSig(m), workSig({ chaptersPublished: 13, updated: '2017-04-03', words: 215437 } as never));
});

test('notifications: only new chapters count, and they are listed by name with a link to the first', async () => {
  const state = { chapters: 5, words: 1000, index: true };
  const fetch = async (url: string) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/navigate')) {
      if (!state.index) return new Response('nope', { status: 500 });
      const li = Array.from({ length: state.chapters }, (_, i) => `<li><a href="/works/810/chapters/${9000 + i + 1}">${i + 1}. Title ${i + 1}</a> <span class="datetime">(2026-01-01)</span></li>`).join('');
      return new Response(`<html><body><ol class="chapter index group">${li}</ol></body></html>`);
    }
    return new Response(searchPage([blurb(810, { title: 'Work 810', ch: `${state.chapters}/?`, words: state.words })]));
  };
  const sync = createServer((_req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ works: [{ workid: 810, users: [{ userid: 1, notify: true, download: null, ntfy: { url: 'https://ntfy.example.com', topic: 't', token: null } }] }] })); });
  await new Promise<void>((r) => sync.listen(0, '127.0.0.1', r));
  const sent: { message: string; click: string }[] = [];
  const ntfyFetch = (async (_u: string, init: RequestInit) => { sent.push(JSON.parse(init.body as string)); return new Response('{}'); }) as unknown as typeof globalThis.fetch;
  const cfg = fastCfg({ TRACKSYNC_URL: `http://127.0.0.1:${(sync.address() as AddressInfo).port}`, INTERNAL_TOKEN: 'tok' });
  const app = await buildApp(cfg, fetch, undefined, { ntfyFetch });
  const run = async () => { Object.assign(cfg.schedule, { activeMs: 1, midMs: 1, dormantMs: 1, doneMs: 1 }); await new Promise((r) => setTimeout(r, 5)); return app.watcher.runOnce(); };

  await run();                       // baseline
  state.words = 1001;                // the author fixes a typo
  assert.equal((await run())?.notified, 0, 'an edit is not an update');

  state.chapters = 7;
  assert.equal((await run())?.notified, 1);
  assert.match(sent[0]!.message, /Chapters 6-7\b/);
  assert.match(sent[0]!.message, /\n6\. Title 6\n7\. Title 7$/);
  assert.equal(sent[0]!.click, 'https://archiveofourown.org/works/810/chapters/9006');

  state.chapters = 8; state.index = false;   // chapter index unavailable: still told, with numbers
  assert.equal((await run())?.notified, 1);
  assert.match(sent[1]!.message, /Chapter 8\b/);
  assert.equal(sent[1]!.click, 'https://archiveofourown.org/works/810');

  await app.close();
  await new Promise((r) => sync.close(r));
});

test('series: every part of a listed work\'s series is added once; a removed one stays removed', async () => {
  const db = openDb(':memory:');
  const sync = await buildSync(db, loadSyncConfig({ DB_PATH: ':memory:', INTERNAL_TOKEN: 'tok' } as NodeJS.ProcessEnv));
  await sync.listen({ port: 0, host: '127.0.0.1' });
  const syncUrl = `http://127.0.0.1:${(sync.server.address() as AddressInfo).port}`;
  const store = new SyncStore(db);
  db.prepare("INSERT INTO users (username, pwhash, created) VALUES ('u', 'x', 0)").run();
  const path = (id: number) => `http://archiveofourown.org/works/${id}`;
  store.syncReadingList(1, { last_sync: 0, paths: { [`${path(1)}?view_adult=true`]: Date.now() } });
  db.prepare("INSERT INTO work_prefs (userid, workid, notify, download) VALUES (1, 1, 0, 'regular')").run();

  const seriesPage = `<html><body><div id="main"><h2 class="heading">Saga</h2><ol class="series work index group">${[1, 2].map((i) => blurb(i, { series: 9 })).join('')}</ol><ol class="pagination"><li class="next"><a href="/series/9?page=2">Next</a></li></ol></div></body></html>`;
  const page2 = `<html><body><div id="main"><h2 class="heading">Saga</h2><ol class="series work index group">${blurb(3, { series: 9 })}</ol></div></body></html>`;
  const fetch = async (url: string) => {
    const u = new URL(url);
    if (u.pathname === '/series/9') return new Response(u.searchParams.get('page') ? page2 : seriesPage);
    return new Response(searchPage([blurb(1, { series: 9 })]));
  };
  const off = await buildApp(fastCfg({ TRACKSYNC_URL: syncUrl, INTERNAL_TOKEN: 'tok' }), fetch);
  await off.watcher.runOnce();
  await off.gateway.series(9, 'low');
  await off.watcher.runOnce();
  const listed = () => Object.keys(store.readingList(1)).sort();
  assert.deepEqual(listed(), [`${path(1)}?view_adult=true`], 'nothing is added unless FOLLOW_SERIES=on');
  await off.close();

  const app = await buildApp(fastCfg({ TRACKSYNC_URL: syncUrl, INTERNAL_TOKEN: 'tok', FOLLOW_SERIES: 'on' }), fetch);
  await app.watcher.runOnce();                       // learns work 1
  await app.gateway.series(9, 'low');                // the scheduler reads the series
  await app.watcher.runOnce();

  assert.deepEqual(listed(), [`${path(1)}?view_adult=true`, path(2), path(3)], 'both pages of the series, and no second entry for work 1');
  const prefs = db.prepare('SELECT notify, download FROM work_prefs WHERE userid = 1 AND workid = 3').get() as { notify: number; download: string };
  assert.deepEqual({ ...prefs }, { notify: 0, download: 'regular' }, 'switches come from the work that pulled it in');
  const pulled = store.syncReadingList(1, { last_sync: 1, paths: {} });
  assert.ok(path(3) in pulled.paths, 'a device receives it at its next sync');

  store.removeFromReadingList(1, [3]);
  await app.watcher.runOnce();
  assert.deepEqual(listed(), [`${path(1)}?view_adult=true`, path(2)]);

  await app.close();
  await sync.close();
  db.close();
});
