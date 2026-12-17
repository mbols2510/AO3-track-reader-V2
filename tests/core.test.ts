import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readingListKey, filterFromUrl, escapeTag, unescapeTag, ListFilterSet, isAhead, chaptersFinished,
  Ao3RateLimiter, Ao3Client, RateLimitedError, parseRetryAfter, solverFetch, statusOfPage,
} from '../packages/core/src/index.ts';
import { parseWorkBlurbs, parseWorkPage, searchUrlForIds, lookupWorks } from '../packages/core/src/parse.ts';
import { exportFromLegacyDb } from '../packages/core/src/legacydb.ts';
import { blurb, searchPage, workPage, RETRY_LATER } from './fixtures.ts';

test('reading-list keys match the original apps byte-for-byte', () => {
  assert.equal(readingListKey('https://archiveofourown.org/works/123/chapters/456#workskin'), 'http://archiveofourown.org/works/123');
  assert.equal(readingListKey('https://www.archiveofourown.org/collections/foo/works/9'), 'http://archiveofourown.org/works/9');
  assert.equal(readingListKey('https://archiveofourown.org/series/77?page=3'), 'http://archiveofourown.org/series/77');
  assert.equal(readingListKey('https://archiveofourown.org/tags/X/works?page=2&sort=kudos'), 'http://archiveofourown.org/tags/X/works?sort=kudos');
  assert.equal(readingListKey('https://example.com/works/1'), null);
});

test('tag escaping and list filters', () => {
  assert.equal(escapeTag('A/B & C.D?'), 'A*s*B *a* C*d*D*q*');
  assert.equal(unescapeTag(escapeTag('A/B & C.D?#')), 'A/B & C.D?#');
  assert.equal(filterFromUrl('https://archiveofourown.org/tags/Major%20Character%20Death/works'), 'Tag Major Character Death');
  assert.equal(filterFromUrl('/users/someone/pseuds/x'), 'Author someone');
  const f = new ListFilterSet(['Tag Major Character Death', 'Author Spammy', 'Work 5 Bad fic', 'Series 8']);
  assert.equal(f.match(1, [], ['major character death'], []), 'Tag Major Character Death');
  assert.equal(f.match(5, [], [], []), 'Work 5 Bad fic');
  assert.equal(f.match(2, ['spammy'], [], []), 'Author Spammy');
  assert.equal(f.match(2, [], [], [8]), 'Series 8');
  assert.equal(f.match(2, ['ok'], ['fine'], [1]), null);
});

test('position comparison', () => {
  assert.ok(isAhead({ number: 1, location: 0, seq: 0 }, { number: 1, location: null, seq: null }));
  assert.ok(!isAhead({ number: 2, location: 0, seq: 0 }, { number: 1, location: null, seq: null }));
  assert.ok(isAhead({ number: 9, location: null, seq: 0 }, { number: 1, location: 0, seq: 1 }), 'higher seq always wins');
  assert.equal(chaptersFinished({ number: 3, location: 5 }), 2);
  assert.equal(chaptersFinished({ number: 3, location: null }), 3);
});

test('parses AO3 blurbs and work pages', () => {
  const [w] = parseWorkBlurbs(searchPage([blurb(101, { title: 'Hello &amp; Goodbye', ch: '3/?', series: 44 })]));
  assert.equal(w.workid, 101);
  assert.equal(w.title, 'Hello & Goodbye');
  assert.deepEqual(w.authors, ['writer']);
  assert.equal(w.rating, 'Teen And Up Audiences');
  assert.deepEqual(w.relationships, ['Aziraphale/Crowley']);
  assert.equal(w.chaptersPublished, 3);
  assert.equal(w.chaptersTotal, null);
  assert.equal(w.words, 12345);
  assert.equal(w.kudos, 1024);
  assert.deepEqual(w.series, [{ id: 44, title: 'The Series', part: 2 }]);
  const p = parseWorkPage(workPage(7), 7)!;
  assert.equal(p.title, 'Restricted One');
  assert.equal(p.chaptersPublished, 2);
  assert.deepEqual(p.authors, ['secret']);
  assert.equal(p.rating, 'Explicit');
  assert.match(searchUrlForIds([1, 2]), /id%3A%281\+OR\+2%29/);
});

test('rate limiter pauses on 429 (Retry-After or at least 5 minutes)', async () => {
  let now = 0;
  const sleeps: number[] = [];
  const limiter = new Ao3RateLimiter({ now: () => now, sleep: async (ms) => { sleeps.push(ms); now += ms; }, burst: 2, refillMs: 6000, minIntervalMs: 2000 });
  let calls = 0;
  const client = new Ao3Client({
    limiter, maxRateLimitRetries: 1,
    fetch: async () => {
      calls++;
      if (calls === 1) return new Response(RETRY_LATER, { status: 429, headers: { 'Retry-After': '120' } });
      return new Response('<html>ok</html>', { status: 200 });
    },
  });
  const html = await client.getHtml('/works/1');
  assert.equal(html, '<html>ok</html>');
  assert.equal(calls, 2);
  assert.ok(now >= 300_000, `waited at least 5 minutes, now=${now}`);
  assert.equal(limiter.status().totalRateLimited, 1);
  assert.equal(parseRetryAfter('30'), 30_000);
});

test('a short Retry-After still pauses at least 5 minutes (#6)', () => {
  let now = 0;
  const limiter = new Ao3RateLimiter({ now: () => now });
  // AO3 typically says "retry in 60 seconds"; going back that soon tends to trip it again.
  assert.equal(limiter.reportRateLimited(60_000) - now, 5 * 60_000);
  // Repeats double, as without Retry-After.
  assert.equal(limiter.reportRateLimited(60_000) - now, 10 * 60_000);
  // A Retry-After longer than the backoff is honoured (plus slack).
  const l2 = new Ao3RateLimiter({ now: () => now });
  assert.equal(l2.reportRateLimited(15 * 60_000) - now, 15 * 60_000 + 5_000);
});

test('default pace is about 5 requests a minute (#6)', async () => {
  let now = 0;
  const limiter = new Ao3RateLimiter({ now: () => now, sleep: async (ms) => { now += ms; } });
  const starts: number[] = [];
  await Promise.all(Array.from({ length: 7 }, () => limiter.schedule(async () => { starts.push(now); })));
  // Burst of 2, then one every 12 s: 7 requests take at least 60 s.
  assert.ok(starts[6] - starts[0] >= 60_000, `sustained rate ≈ 5/min: ${starts}`);
});

test('rate limiter gives up after repeated 429s and backs off exponentially', async () => {
  let now = 0;
  const limiter = new Ao3RateLimiter({ now: () => now, sleep: async (ms) => { now += ms; }, defaultPauseMs: 300_000 });
  const client = new Ao3Client({ limiter, maxRateLimitRetries: 2, fetch: async () => new Response(RETRY_LATER, { status: 429 }) });
  await assert.rejects(client.getHtml('/works/1'), RateLimitedError);
  // 5 min + 10 min of pauses before the third attempt, then a 20 min pause is set
  assert.ok(now >= 15 * 60_000, `now=${now}`);
  assert.ok(limiter.status().pausedUntil! >= now + 19 * 60_000);
});

test('limiter paces requests: burst then refill rate, one at a time', async () => {
  let now = 0;
  const limiter = new Ao3RateLimiter({ now: () => now, sleep: async (ms) => { now += ms; }, burst: 3, refillMs: 6000, minIntervalMs: 2000 });
  const starts: number[] = [];
  await Promise.all(Array.from({ length: 6 }, () => limiter.schedule(async () => { starts.push(now); })));
  const gaps = starts.slice(1).map((t, i) => t - starts[i]);
  assert.ok(gaps.every((g) => g >= 2000), `min interval respected: ${gaps}`);
  assert.ok(starts[5] - starts[0] >= 17_000, `sustained rate ≈ 10/min: ${starts}`);
});

test('high priority jumps the queue', async () => {
  let now = 0;
  const limiter = new Ao3RateLimiter({ now: () => now, sleep: async (ms) => { now += ms; } });
  const order: string[] = [];
  const lows = [1, 2, 3].map((i) => limiter.schedule(async () => { order.push(`low${i}`); }, 'low'));
  const hi = limiter.schedule(async () => { order.push('high'); }, 'high');
  await Promise.all([...lows, hi]);
  assert.equal(order.indexOf('high') <= 1, true, order.join(','));
});

test('lookupWorks batches 20 per search and falls back to the work page', async () => {
  const urls: string[] = [];
  const limiter = new Ao3RateLimiter({ sleep: async () => {}, minIntervalMs: 0, refillMs: 1 });
  const client = new Ao3Client({
    limiter,
    fetch: async (url) => {
      urls.push(url);
      const u = new URL(url);
      if (u.pathname === '/works/search') {
        const ids = [...(u.searchParams.get('work_search[query]') ?? '').matchAll(/\d+/g)].map((m) => Number(m[0])).filter((i) => i !== 999);
        return new Response(searchPage(ids.map((i) => blurb(i))));
      }
      if (u.pathname === '/works/999') return new Response(workPage(999));
      return new Response('nope', { status: 404 });
    },
  });
  const ids = [...Array.from({ length: 24 }, (_, i) => i + 1), 999];
  const { found, missing } = await lookupWorks(client, ids);
  assert.equal(found.size, 25);
  assert.deepEqual(missing, []);
  assert.equal(urls.filter((u) => u.includes('/works/search')).length, 2, '25 works = 2 search requests');
  assert.equal(urls.length, 3, 'plus one page fetch for the restricted work');
});

test('imports the original Windows app database', () => {
  const path = join(tmpdir(), `legacy-${process.pid}.db3`);
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE Work (id INTEGER PRIMARY KEY, chapterid INTEGER, number INTEGER, timestamp INTEGER, location INTEGER, seq INTEGER);
    CREATE TABLE ReadingList (Uri TEXT PRIMARY KEY, Timestamp INTEGER, Unread INTEGER, Favourite INTEGER, Model TEXT);
    CREATE TABLE ListFilter (data TEXT PRIMARY KEY, timestamp INTEGER);
    CREATE TABLE Variable (name TEXT PRIMARY KEY, value TEXT);
    INSERT INTO Work VALUES (10, 100, 2, 1500000000000, NULL, 0), (11, 0, 1, 1500000000001, 3000000000, 1), (12, 120, 1, 1500000000002, 0, 637000000000000000);
    INSERT INTO ReadingList VALUES ('http://archiveofourown.org/works/10', 1500000000000, 3, 1, '{}');
    INSERT INTO ListFilter VALUES ('Author Nope', 1500000000000);
    INSERT INTO Variable VALUES ('authorization.username', 'erin');
  `);
  db.close();
  const x = exportFromLegacyDb(path);
  assert.equal(x.username, 'erin');
  assert.deepEqual(x.works['10'], { number: 2, chapterid: 100, location: null, timestamp: 1500000000000, seq: 0 });
  assert.equal(x.works['11'].location, 3000000000);
  assert.ok(x.works['12'].seq > Number.MAX_SAFE_INTEGER, 'an out-of-range value no longer aborts the import');
  assert.deepEqual(Object.keys(x.readingList), ['http://archiveofourown.org/works/10']);
  assert.deepEqual(x.favourites, ['http://archiveofourown.org/works/10']);
  assert.deepEqual(Object.keys(x.listFilters), ['Author Nope']);
});

test('listingTitle names tag listings, filtered fandom listings, searches and user pages', async () => {
  const { listingTitle, listingFilters } = await import('../packages/core/src/ao3url.ts');
  const cases: [string, string][] = [
    ['http://archiveofourown.org/tags/Bugs%20*a*%20Insects/works?commit=Sort+and+Filter&include_work_search%5Bfandom_ids%5D%5B%5D=2692&work_search%5Blanguage_id%5D=en', 'Bugs & Insects'],
    // AO3's "Sort and Filter" on a fandom page redirects to /works?...&tag_id=<fandom> (issue #2)
    ['http://archiveofourown.org/works?work_search%5Bsort_column%5D=revised_at&work_search%5Bother_tag_names%5D=&work_search%5Bcomplete%5D=T&commit=Sort+and+Filter&tag_id=Original+Work', 'Original Work'],
    ['http://archiveofourown.org/tags/Harry%20Potter%20-%20J*d*%20K*d*%20Rowling', 'Harry Potter - J. K. Rowling'],
    ['http://archiveofourown.org/tags/Fluff/bookmarks', 'Fluff (bookmarks)'],
    ['http://archiveofourown.org/works/search?work_search%5Bquery%5D=dragons&work_search%5Bfandom_names%5D=Harry+Potter', 'Search: dragons, Harry Potter'],
    ['http://archiveofourown.org/users/someone/pseuds/alt/works', 'Works by alt (someone)'],
    ['http://archiveofourown.org/users/someone/bookmarks', 'Bookmarks by someone'],
    ['http://archiveofourown.org/works?user_id=someone', 'Works by someone'],
    ['http://archiveofourown.org/collections/yuletide/works', 'Collection: yuletide'],
    ['http://archiveofourown.org/works', 'All works'],
  ];
  const { listingTitle: webTitle } = await import('../services/ao3track/src/web/listing.js');
  for (const [url, want] of cases) {
    assert.equal(listingTitle(url), want, url);
    assert.equal(webTitle(url), want, `dashboard copy: ${url}`);
  }
  assert.equal(listingFilters(cases[1][0]), 'complete only');
  assert.equal(listingFilters(cases[0][0]), '1 included tag · English');
  assert.equal(
    listingFilters('http://archiveofourown.org/works?tag_id=Marvel&work_search%5Bother_tag_names%5D=Fluff%2CAngst&work_search%5Bexcluded_tag_names%5D=Death&work_search%5Bwords_from%5D=10000&work_search%5Bsort_column%5D=kudos_count'),
    'with Fluff, Angst · excluding Death · 10000+ words · sorted by kudos',
  );
  assert.equal(listingFilters(cases[4][0]), '');
});

test('fandom display names: English part for non-Latin originals, user names win (#9)', async () => {
  const { fandomDisplayName, autoFandomName } = await import('../packages/core/src/index.ts');
  assert.equal(autoFandomName('魔道祖师 - 墨香铜臭 | Módào Zǔshī - Mòxiāng Tóngxiù'), 'Módào Zǔshī - Mòxiāng Tóngxiù');
  assert.equal(autoFandomName('鬼滅の刃 | Demon Slayer: Kimetsu no Yaiba (Anime)'), 'Demon Slayer: Kimetsu no Yaiba (Anime)');
  assert.equal(autoFandomName('Мастер и Маргарита | The Master and Margarita'), 'The Master and Margarita');
  assert.equal(autoFandomName('Harry Potter - J. K. Rowling'), 'Harry Potter - J. K. Rowling', 'no "|": unchanged');
  assert.equal(autoFandomName('Les Misérables | Les Mis (Musical)'), 'Les Misérables | Les Mis (Musical)', 'Latin original: unchanged');
  assert.equal(autoFandomName('天官赐福 | 天官賜福'), '天官赐福 | 天官賜福', 'no English part: unchanged');
  assert.equal(fandomDisplayName('天官赐福 | 天官賜福', { '天官赐福 | 天官賜福': 'Heaven Official\'s Blessing' }), 'Heaven Official\'s Blessing');
  assert.equal(fandomDisplayName('魔道祖师 - 墨香铜臭 | Módào Zǔshī', { '魔道祖师 - 墨香铜臭 | Módào Zǔshī': '  ' }), 'Módào Zǔshī', 'blank rename = automatic');
});

test('version comparison for the update check (#5)', async () => {
  const { isNewerVersion } = await import('../packages/core/src/index.ts');
  assert.ok(isNewerVersion('2.2.0', '2.1.0'));
  assert.ok(isNewerVersion('v2.10.0', '2.9.1'));
  assert.ok(!isNewerVersion('2.1.0', '2.1.0'));
  assert.ok(!isNewerVersion('2.0.9', '2.1.0'));
});

test('AIMD: a 429 halves the sustained rate, 10% comes back per clean 10 minutes, never above configured', () => {
  let now = 0;
  const l = new Ao3RateLimiter({ now: () => now, refillMs: 18_000 });
  assert.equal(l.status().rateFactor, 1);
  l.reportRateLimited(null);
  const until = l.status().pausedUntil!;
  assert.equal(l.status().rateFactor, 0.5);
  assert.equal(l.status().effectiveRefillMs, 36_000, 'half the rate = twice the spacing');
  // Clean time counts from the END of the pause, not from the 429.
  now = until - 1;
  assert.equal(l.status().rateFactor, 0.5);
  now = until + 10 * 60_000;
  assert.equal(l.status().rateFactor, 0.55);
  now = until + 20 * 60_000;
  assert.equal(l.status().rateFactor, 0.605);
  // A second 429 cuts again (and restarts the clean window).
  l.reportRateLimited(null);
  assert.ok(l.status().rateFactor < 0.31 && l.status().rateFactor > 0.3);
  now += 24 * 3600_000;
  assert.equal(l.status().rateFactor, 1, 'fully recovered after a long clean stretch, never above 1');
  assert.equal(l.status().slowUntil, null);
  // The floor.
  for (let i = 0; i < 10; i++) l.reportRateLimited(null);
  assert.equal(l.status().rateFactor, 0.125);
});

test('AIMD: spacing follows the factor, and the state survives a restart', async () => {
  let now = 0;
  const mk = () => new Ao3RateLimiter({ now: () => now, sleep: async (ms) => { now += ms; }, random: () => 0, burst: 1, refillMs: 10_000, minIntervalMs: 0 });
  const l = mk();
  l.reportRateLimited(null);
  now = l.status().pausedUntil! + 1;
  const starts: number[] = [];
  await Promise.all([1, 2, 3].map(() => l.schedule(async () => { starts.push(now); })));
  assert.ok(starts[2]! - starts[1]! >= 19_000, `half rate: ~20 s between requests, got ${starts[2]! - starts[1]!}`);
  const s = l.status();
  const rebooted = mk();
  rebooted.restore({ pausedUntil: s.pausedUntil, consecutiveRateLimits: 1, rateFactor: 0.5, lastRateLimitedAt: s.lastRateLimitedAt });
  assert.equal(rebooted.status().rateFactor, 0.5);
});

test('Retry-After beyond the usual cap is honoured; our own backoff stays capped', () => {
  const now = 0;
  const l = new Ao3RateLimiter({ now: () => now });
  assert.equal(l.reportRateLimited(2 * 3600_000) - now, 2 * 3600_000 + 5_000);
  const l2 = new Ao3RateLimiter({ now: () => now });
  for (let i = 0; i < 12; i++) l2.reportRateLimited(null);
  assert.equal(l2.status().pausedUntil! - now, 60 * 60_000);
});

test('Ao3Client: headers are evaluated per request; a logged-in request bounced to login reports the expired session', async () => {
  const limiter = new Ao3RateLimiter({ sleep: async () => {}, minIntervalMs: 0, refillMs: 1 });
  let cookie = '';
  let expired = 0;
  const seen: (string | null)[] = [];
  let login = false;
  const client = new Ao3Client({
    limiter, headers: (): Record<string, string> => (cookie ? { Cookie: cookie } : {}), onSessionExpired: () => { expired++; },
    fetch: async (_u, init) => {
      seen.push(new Headers(init?.headers).get('cookie'));
      const r = new Response('<html>page</html>');
      if (login) Object.defineProperty(r, 'url', { value: 'https://archiveofourown.org/users/login?restricted=true' });
      return r;
    },
  });
  await client.getHtml('/works/1');
  cookie = 'a=b';
  await client.getHtml('/works/2');
  assert.deepEqual(seen, [null, 'a=b'], 'a cookie set later is used by the very next request');
  login = true;
  await assert.rejects(client.getHtml('/works/3'), /HTTP 401/);
  assert.equal(expired, 1);
  cookie = '';
  await client.getHtml('/works/4'); // anonymous request that lands on login is not "an expired session"
  assert.equal(expired, 1);
});

test('Ao3Client: background requests are not retried after a 429 (the scheduler asks again later); high priority is', async () => {
  let now = 0;
  const limiter = new Ao3RateLimiter({ now: () => now, sleep: async (ms) => { now += ms; } });
  let calls = 0;
  const client = new Ao3Client({ limiter, maxRateLimitRetries: 2, backgroundRetries: 0, fetch: async () => { calls++; return calls === 1 ? new Response(RETRY_LATER, { status: 429 }) : new Response('ok'); } });
  await assert.rejects(client.getHtml('/works/1', 'low'), RateLimitedError);
  assert.equal(calls, 1);
  assert.equal(await client.getHtml('/works/1', 'high'), 'ok');
});

test('lookupWorks reports a work whose page is 404 as gone, not merely missing', async () => {
  const limiter = new Ao3RateLimiter({ sleep: async () => {}, minIntervalMs: 0, refillMs: 1 });
  const client = new Ao3Client({
    limiter,
    fetch: async (url) => {
      const u = new URL(url);
      if (u.pathname === '/works/search') return new Response(searchPage([blurb(1)]));
      if (u.pathname === '/works/2') return new Response('gone', { status: 404 });
      return new Response('busy', { status: 403 });   // restricted: shown as missing, not gone
    },
  });
  const { found, missing, gone } = await lookupWorks(client, [1, 2, 3]);
  assert.deepEqual([...found.keys()], [1]);
  assert.deepEqual(gone, [2]);
  assert.deepEqual(missing, [3]);
});

test('a 429 reports what AO3 answered (url, headers, page text, whether a cookie was sent) but never the cookie', async () => {
  const seen: unknown[] = [];
  const client = new Ao3Client({
    limiter: new Ao3RateLimiter({ sleep: async () => {}, minIntervalMs: 0, refillMs: 1 }),
    headers: () => ({ Cookie: '_otwarchive_session=SECRET' }),
    backgroundRetries: 0,
    onRateLimited: (i) => seen.push(i),
    fetch: async () => new Response('<html><body><h1>Too many requests</h1></body></html>', { status: 429, headers: { server: 'cloudflare', 'cf-ray': 'abc-BRU', 'content-type': 'text/html' } }),
  });
  await assert.rejects(client.getHtml('/works/5?view_adult=true', 'low'), /rate limit/i);
  assert.equal(seen.length, 1);
  const i = seen[0] as Record<string, unknown>;
  assert.equal(i.url, '/works/5?view_adult=true'); assert.equal(i.status, 429); assert.equal(i.sentCookie, true);
  assert.equal(i.server, 'cloudflare'); assert.equal(i.cfRay, 'abc-BRU'); assert.match(String(i.body), /Too many requests/);
  assert.equal(JSON.stringify(i).includes('SECRET'), false);
});

test('through a Byparr-style solver: pages parse, 404 pages become lost works, the bot page becomes a rate limit', async () => {
  const seen: { body: Record<string, unknown> }[] = [];
  const page = (html: string, url = 'https://archiveofourown.org/works/1') => new Response(JSON.stringify({ status: 'ok', solution: { url, status: 200, response: html, contentType: 'text/html' } }), { status: 200 });
  const byparr = async (endpoint: string, init?: RequestInit) => {
    assert.equal(endpoint, 'http://byparr.test:8191/v1');
    const body = JSON.parse(String(init?.body));
    seen.push({ body });
    const id = Number(new URL(body.url).pathname.split('/').pop());
    if (id === 404) return page('<html><head><title>Error 404 | Archive of Our Own</title></head><body><p>The page you were looking for doesn\'t exist.</p></body></html>');
    if (id === 429) return page('The bot servers are currently overloaded, please try again later. You are seeing this page because our systems think you may be a robot.');
    if (id === 500) return new Response('boom', { status: 408 });
    return page(workPage(id));
  };
  const refused: unknown[] = [];
  const client = new Ao3Client({
    limiter: new Ao3RateLimiter({ sleep: async () => {}, minIntervalMs: 0, refillMs: 1 }),
    fetch: solverFetch({ url: 'http://byparr.test:8191/', timeoutMs: 30_000, fetch: byparr }),
    headers: () => ({ Cookie: 'x=SECRET' }), backgroundRetries: 0, onRateLimited: (i) => refused.push(i),
  });
  const { found, gone, missing } = await lookupWorks(client, [7, 404], { viaSearch: false });
  assert.deepEqual([...found.keys()], [7]);
  assert.deepEqual(gone, [404]);
  assert.deepEqual(missing, []);
  assert.equal(seen[0].body.cmd, 'request.get');
  assert.equal(seen[0].body.maxTimeout, 30_000);
  assert.equal(JSON.stringify(seen).includes('SECRET'), false, 'the AO3 login is never sent to the solver');
  await assert.rejects(client.getHtml('/works/429', 'low'), /rate limit/i);
  assert.equal((refused[0] as { status: number }).status, 429);
  await assert.rejects(client.getHtml('/works/500', 'low'), /HTTP 504/);
  assert.equal(statusOfPage(workPage(1) + 'Error 404'), 200, 'real work content is never mistaken for a 404 page');
});
