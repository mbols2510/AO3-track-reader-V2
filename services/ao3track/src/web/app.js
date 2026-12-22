// Ao3Track dashboard: one page app (hash routes), hand-written, no build step, no external requests.
import { $, $$, h, icon, call, session, API, toast, confirmDialog, busy, field, status, ago, date, dateTime, dur, num, plural, bytes } from './lib.js';
import { listingTitle } from './listing.js';
import { backupsPage } from './backups.js';

const app = { me: null, info: {}, sys: null, owner: false };
let pages = {};
let current = null;

// ---------------------------------------------------------------- shell, auth, routing
const NAV = [
  ['overview', 'Overview', 'home'], ['library', 'Reading list & works', 'book'], ['notifications', 'Notifications', 'bell'],
  ['backups', 'Backups', 'archive'], ['connect', 'Connect apps', 'plug'], ['data', 'Import & export', 'swap'], ['account', 'Account', 'user'],
];

function setState(s) { document.body.dataset.state = s; setMenu(false); }

// On narrow screens the sidebar is a disclosure behind the header's menu button.
const narrow = matchMedia('(max-width: 760px)');
const menuBtn = $('#menu');
function setMenu(open) {
  const signedIn = document.body.dataset.state === 'app';
  menuBtn.hidden = !signedIn || !narrow.matches;
  menuBtn.setAttribute('aria-expanded', String(open));
  $('#nav').hidden = !signedIn || (narrow.matches && !open);
}
const menuOpen = () => menuBtn.getAttribute('aria-expanded') === 'true';
menuBtn.addEventListener('click', () => {
  const opening = !menuOpen();
  setMenu(opening);
  if (opening) ($('#nav a[aria-current]') ?? $('#nav a'))?.focus();
});
$('#nav').addEventListener('click', (e) => {
  if (!narrow.matches || !e.target.closest('a') || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
  setMenu(false);
  $('#main').focus({ preventScroll: true });
});
// Safari doesn't focus a clicked link, so a null relatedTarget must not close the menu under the pointer.
$('#nav').addEventListener('focusout', (e) => { if (e.relatedTarget && e.relatedTarget !== menuBtn && !$('#nav').contains(e.relatedTarget)) setMenu(false); });
addEventListener('pointerdown', (e) => { if (menuOpen() && !$('#nav').contains(e.target) && !menuBtn.contains(e.target)) setMenu(false); });
addEventListener('keydown', (e) => { if (e.key === 'Escape' && menuOpen()) { setMenu(false); menuBtn.focus(); } });
narrow.addEventListener('change', () => { const inNav = $('#nav').contains(document.activeElement); setMenu(false); if (narrow.matches && inNav) menuBtn.focus(); });

function buildNav() {
  const nav = $('#nav');
  nav.replaceChildren(h('ul.nav-list', NAV.filter(([id]) => id !== 'backups' || app.owner).map(([id, label, ic]) =>
    h('li', h('a', { href: `#/${id}`, 'data-page': id }, icon(ic), h('span', label), id === 'backups' ? h('i.dot', { id: 'backup-dot', hidden: true, title: 'Needs attention' }) : null)))));
}
function markNav() {
  $$('#nav a').forEach((a) => (a.dataset.page === current ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current')));
  const bad = app.sys?.backup && (app.sys.backup.lastError || app.sys.backup.dirWritable === false);
  const dot = $('#backup-dot'); if (dot) dot.hidden = !bad;
}

async function route() {
  if (!session.auth || !pages.overview) return;
  let id = location.hash.replace(/^#\/?/, '').split('?')[0] || 'overview';
  if (!pages[id] || (id === 'backups' && !app.owner)) id = 'overview';
  if (current && current !== id) pages[current].hide?.();
  const first = current !== id;
  current = id;
  for (const [pid, p] of Object.entries(pages)) p.el.hidden = pid !== id;
  markNav();
  document.title = `${NAV.find((n) => n[0] === id)[1]} · Ao3Track`;
  if (first) { $('#main').focus({ preventScroll: true }); window.scrollTo(0, 0); }
  await pages[id].show?.();
}
addEventListener('hashchange', route);

function mountPages() {
  pages = {
    overview: overviewPage(), library: libraryPage(), notifications: notificationsPage(),
    connect: connectPage(), data: dataPage(), account: accountPage(),
  };
  if (app.owner) pages.backups = backupsPage({ app, refreshSystem, markNav });
  const host = $('#pages');
  host.replaceChildren(...NAV.filter(([id]) => pages[id]).map(([id]) => { pages[id].el.id = `p-${id}`; return pages[id].el; }));
  host.hidden = false;
}

async function refreshSystem() {
  try { app.sys = await call('GET', '/v2/system', undefined, { quiet: false }); }
  catch (e) { if (e.status === 401 || e.status === 403) throw e; app.sys = null; }
  markNav();
  return app.sys;
}

async function render() {
  const info = await call('GET', '/v2/info', undefined, { quiet: true }).catch(() => ({}));
  app.info = info;
  $('#server-line').textContent = location.host;
  $('#tab-create').hidden = info.allowRegistration === false;
  $('#loading').hidden = true;
  if (!session.auth) {
    setState('auth'); pages = {}; current = null;
    $('#view-auth').hidden = false; $('#pages').hidden = true; $('#who').hidden = true;
    document.title = 'Sign in · Ao3Track';
    return;
  }
  try {
    const [me] = await Promise.all([call('GET', '/v2/me'), refreshSystem()]);
    app.me = me;
  } catch { return; }   // session expiry is handled by the 401 hook
  app.owner = !!app.sys?.isOwner;
  $('#view-auth').hidden = true; $('#who').hidden = false;
  $('#who-name').textContent = session.auth.username;
  buildNav(); mountPages();
  setState('app');
  await route();
}

session.onExpire = () => { if (!session.auth) return; session.set(null); toast('Your session expired. Sign in again.', 'bad'); render(); };

// auth tabs
const tabs = [$('#tab-login'), $('#tab-create')];
function selectTab(t) {
  tabs.forEach((x) => { x.setAttribute('aria-selected', String(x === t)); x.tabIndex = x === t ? 0 : -1; $('#' + x.getAttribute('aria-controls')).hidden = x !== t; });
}
tabs.forEach((t, i) => {
  t.addEventListener('click', () => selectTab(t));
  t.addEventListener('keydown', (e) => { if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { const n = tabs[(i + 1) % 2]; selectTab(n); n.focus(); } });
});
function showErrors(form, errors) { $$('.err', form).forEach((e) => (e.textContent = errors?.[e.dataset.for] ?? '')); }
for (const [sel, path] of [['#form-login', '/User/Login'], ['#form-create', '/User/Create']]) {
  const form = $(sel);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    showErrors(form, {});
    await busy($('button[type=submit]', form), 'Working…', async () => {
      try {
        const r = await call('POST', path, data, { quiet: true });
        if (typeof r === 'string') { session.set({ username: data.username, credential: r }); form.reset(); location.hash = '#/overview'; await render(); }
        else showErrors(form, r);
      } catch (err) { showErrors(form, err.data?.errors ?? err.data ?? { password: err.message }); }
    });
  });
}
$('#logout').addEventListener('click', signOut);
async function signOut() {
  await call('POST', '/v2/logout', {}, { quiet: true }).catch(() => {});
  session.set(null); app.owner = false; app.sys = null; location.hash = ''; render();
}

// ---------------------------------------------------------------- shared helpers
const out = (el, text, ok = true) => { el.textContent = text; el.className = `out ${ok ? 'ok' : 'bad'}`; };
const fmtCounts = (i) => `${plural(i.worksAdded ?? 0, 'work')} added, ${num(i.worksAdvanced ?? 0)} updated, ${num(i.worksKept ?? 0)} already up to date. ${plural(i.readingListAdded ?? 0, 'reading-list entry', 'reading-list entries')} and ${plural(i.listFiltersAdded ?? 0, 'filter')} added.`;
const pageHead = (title, lead) => h('div.page-head', h('h1', title), lead ? h('p.lead', lead) : null);
const section = (title, sub, ...kids) => h('section.section', h('h2', title), sub ? h('p.sub', sub) : null, ...kids);
const kv = (rows) => h('dl.kv', rows.filter(Boolean).flatMap(([k, v]) => [h('dt', k), h('dd', v)]));
const stale = { library: true, overview: true };   // refetch on next visit after imports/deletes
let tick = null;
function runTicker() {
  clearInterval(tick);
  tick = setInterval(() => {
    $$('[data-until]').forEach((el) => { const left = Number(el.dataset.until) - Date.now(); el.textContent = left > 0 ? dur(left) : 'now'; });
    $$('[data-clock]').forEach((el) => { el.textContent = new Date(Date.now() + Number(el.dataset.clock)).toLocaleTimeString(); });
  }, 1000);
}
export const countdown = (until) => h('span', { 'data-until': until }, dur(until - Date.now()));
runTicker();

// ---------------------------------------------------------------- Overview
function overviewPage() {
  const el = h('section.page');
  const metrics = h('div.metrics', { 'aria-label': 'Account totals' });
  const trackerBox = h('div'), backupBox = h('div');
  let timer = null;
  el.append(
    pageHead('Overview', 'What your server is doing right now.'),
    metrics,
    section('AO3 tracker', 'Looks up work details on AO3 politely, one slow request at a time, and tells you about updates.', trackerBox),
    h('div', { id: 'ov-backup' }, backupBox));

  const metric = (v, l, ic) => h('div.metric', h('div.metric-head', h('span.icon-tile', icon(ic)), h('span', l)), h('b', v));
  function drawMetrics() {
    const m = app.me ?? {};
    metrics.replaceChildren(metric(num(m.works), 'Works tracked', 'book'), metric(num(m.readingList), 'In reading list', 'archive'), metric(num(m.listFilters), 'List filters', 'swap'),
      metric(m.lastActivity ? ago(m.lastActivity) : 'Never', 'Last reading activity', 'clock'));
  }

  function drawTracker() {
    const t = app.sys?.tracker;
    if (!t) {
      trackerBox.replaceChildren(h('div.panel', status('bad', 'Tracker not responding'),
        h('p.hint', { style: 'margin-top:.5rem' }, 'The tracker part of this server didn’t answer. Titles and update checks pause until it does. If this keeps happening, check the container logs.')));
      return;
    }
    const lim = t.limiter ?? {}, now = Date.now();
    const onDemand = t.onDemand?.total ?? 0;   // works the reader/dashboard asked for, waiting for AO3
    const queued = (lim.queuedHigh ?? 0) + (lim.queuedLow ?? 0) + (lim.queuedIdle ?? 0) + onDemand;
    let state;
    if (lim.pausedUntil && lim.pausedUntil > now) state = [status('warn', 'Paused by AO3'), h('span.muted', ' · resumes in ', countdown(lim.pausedUntil))];
    else if ((lim.rateFactor ?? 1) < 1) state = [status('warn', `Slowed to ${Math.round(lim.rateFactor * 100)}% speed`), h('span.muted', ' · AO3 asked us to ease off')];
    else if (onDemand) state = [status('busy', 'Checking works for you'), h('span.muted', ` · ${plural(onDemand, 'work')} left, about ${Math.max(1, Math.ceil(onDemand * (lim.effectiveRefillMs ?? 18000) / 60000))} min at the current pace`)];
    else if (queued) state = [status('busy', 'Working'), h('span.muted', ` · ${plural(queued, 'request')} waiting`)];
    else state = [status('ok', 'Idle and ready')];

    const s = t.scheduler, ao3 = t.ao3, w = t.watcher, r = t.refresher;
    const limiter = h('div.panel', h('h3', 'Request limiter'), h('p', ...state),
      kv([['Queue', `${num(lim.queuedHigh ?? 0)} urgent, ${num(lim.queuedLow ?? 0)} normal, ${num(lim.queuedIdle ?? 0)} background`],
        onDemand ? ['Asked for by your apps', `${plural(onDemand, 'work')} still to check (a full scan from the reader goes through here, one work at a time)`] : null,
        ['Requests', `${num(lim.requestsLastMinute ?? 0)} in the last minute, ${num(lim.requestsLast10Minutes ?? 0)} in 10 minutes`],
        t.lastError ? ['Last error', t.lastError] : null,
        t.cache ? ['Cached', `${plural(t.cache.works, 'work')}${t.cache.missing ? `, ${num(t.cache.missing)} not visible on AO3` : ''}, ${plural(t.cache.series, 'series', 'series')}`] : null]));

    const passBits = [];
    if (s) {
      if (s.current) {
        const pct = s.current.total ? Math.min(100, Math.round((s.current.done / s.current.total) * 100)) : 0;
        passBits.push(['Pass in progress', h('div', `${num(s.current.done)} of ${num(s.current.total)} works · started ${ago(s.current.startedAt)}`,
          h('div.bar', { role: 'progressbar', 'aria-valuenow': pct, 'aria-valuemin': 0, 'aria-valuemax': 100 }, h('i', { style: `width:${pct}%` })))]);
      }
      passBits.push(['Last full pass', s.lastPass ? `${ago(s.lastPass.finishedAt)}, took ${dur(s.lastPass.durationMs)}` : 'None yet']);
      if (s.lastPass) passBits.push(['That pass', `${plural(s.lastPass.works, 'work')}, ${plural(s.lastPass.requests, 'request')}${s.lastPass.rateLimited ? `, rate limited ${s.lastPass.rateLimited}×` : ''}`]);
      passBits.push(['Next pass', s.nextRun ? h('span', ago(s.nextRun), h('span.muted', ` (${dateTime(s.nextRun)})`)) : 'Not scheduled']);
      passBits.push(['Due now', `${plural(s.dueNow ?? 0, 'work')} waiting for a refresh`]);
      const tiers = s.tiers && typeof s.tiers === 'object' ? Object.entries(s.tiers).map(([k, v]) => [k, typeof v === 'number' ? v : (v?.count ?? v?.works ?? v?.n)]).filter(([, v]) => typeof v === 'number') : [];
      if (tiers.length) passBits.push(['Refresh tiers', h('span.chips', { style: 'justify-content:flex-start' }, tiers.map(([k, v]) => h('span.chip', `${k} ${num(v)}`)))]);
    } else if (r) {
      passBits.push(['Reading-list refresh', r.enabled ? (r.running ? 'Running now' : r.lastRun ? `Last ran ${ago(r.lastRun)}` : 'Not run yet') : 'Off']);
      if (r.lastResult) passBits.push(['Last result', r.lastResult.error ? `Failed: ${r.lastResult.error}` : `${plural(r.lastResult.works, 'work')} and ${plural(r.lastResult.series, 'series', 'series')} refreshed`]);
    }
    const sched = h('div.panel', h('h3', 'Refresh schedule'), passBits.length ? kv(passBits) : h('p.hint', 'No schedule details reported.'));

    const ao3rows = [];
    if (ao3) {
      ao3rows.push(['AO3 login', ao3.loggedIn ? status('ok', 'Signed in') : status('warn', 'Not signed in')]);
      if (!ao3.loggedIn) ao3rows.push(['Effect', 'Works that need an AO3 account can’t be read.']);
      if (ao3.cookieStatus) ao3rows.push(['Session', String(ao3.cookieStatus).replace(/_/g, ' ')]);
      if (ao3.cookieSource) ao3rows.push(['Cookie from', String(ao3.cookieSource)]);
    }
    const libs = w?.libraries ?? {};
    const watchRows = w ? [
      ['Update checks', w.enabled ? (w.running ? status('busy', 'Checking now') : status('ok', `Every ${w.intervalMinutes} min`)) : status('warn', 'Off')],
      w.lastRun ? ['Last check', `${ago(w.lastRun)}${w.lastResult ? ` · ${plural(w.lastResult.works, 'work')} checked, ${num(w.lastResult.notified)} notified, ${num(w.lastResult.downloaded)} saved` : ''}`] : null,
      w.lastResult?.error ? ['Check error', w.lastResult.error] : null,
      ['Regular library folder', libs.regular ? status('ok', 'Set') : status('warn', 'Not set')],
      ['Adult library folder', libs.adult ? status('ok', 'Set') : status('warn', 'Not set')],
      w.booksSaved ? ['EPUBs saved', `${num(w.booksSaved)}${w.lastSaved ? `, last ${ago(w.lastSaved.at ?? w.lastSaved)}` : ''}`] : null,
      w.lastDownloadError ? ['Last download error', w.lastDownloadError] : null,
    ] : [];
    const watch = h('div.panel', h('h3', 'AO3 account & watcher'), kv([...ao3rows, ...watchRows]));
    trackerBox.replaceChildren(h('div.cols', limiter, sched, watch));
  }

  function drawBackup() {
    const b = app.sys?.backup;
    if (!app.owner || !b) { backupBox.replaceChildren(); return; }
    const bad = b.lastError || b.dirWritable === false;
    backupBox.replaceChildren(section('Backups', null, h('div.panel', h('div.row', { style: 'justify-content:space-between' },
      h('div', bad ? status('bad', b.lastError ? 'Last backup failed' : 'Backup folder not writable') : b.running ? status('busy', 'Backing up') : b.lastOk ? status('ok', `Last backup ${ago(b.lastOk)}`) : status('warn', 'No backup yet'),
        h('p.hint', { style: 'margin:.3rem 0 0' }, b.nextRun ? `Next one ${ago(b.nextRun)} (${dateTime(b.nextRun)}).` : 'Scheduled backups are off.', bad ? ` ${b.lastError ?? ''}` : '')),
      h('a.btn', { href: '#/backups' }, 'Manage backups')))));
  }

  async function load() {
    drawMetrics(); drawTracker(); drawBackup();
    const [me] = await Promise.allSettled([call('GET', '/v2/me'), refreshSystem()]);
    if (me.status === 'fulfilled') app.me = me.value;
    drawMetrics(); drawTracker(); drawBackup();
  }
  return {
    el,
    async show() { await load(); clearInterval(timer); timer = setInterval(() => { if (!document.hidden) load(); }, 15000); },
    hide() { clearInterval(timer); },
  };
}

// ---------------------------------------------------------------- Reading list & works
function libraryPage() {
  const el = h('section.page');
  const LIB = { regular: 'Regular', adult: 'Adult' };
  let works = new Map();   // id -> { id, pos, listed, title, meta, total }
  let others = [];         // reading-list entries that aren't works
  let prefs = {}, watchInfo = { tracker: false };
  const sel = new Set();
  const view = { q: '', filter: 'all', sort: 'recent', shown: 150 };
  let loaded = false, loadError = null;

  const notice = h('p.notice', { hidden: true });
  const listEl = h('ul.list');
  const count = h('span.count', 'Select works to change them together');
  const bulk = {
    on: h('button.btn.sm', { type: 'button', onclick: () => setPrefs([...sel], { notify: true }) }, 'Notify on'),
    off: h('button.btn.sm', { type: 'button', onclick: () => setPrefs([...sel], { notify: false }) }, 'Notify off'),
    dl: h('select', { 'aria-label': 'Auto-download selected as EPUB', onchange: (e) => { const v = e.target.value; e.target.value = ''; if (v) setPrefs([...sel], { download: v === 'none' ? null : v }); } },
      h('option', { value: '' }, 'Auto-download…'), h('option', { value: 'regular' }, 'Save to Regular library'), h('option', { value: 'adult' }, 'Save to Adult library'), h('option', { value: 'none' }, 'Don’t download')),
    del: h('button.btn.sm.quiet-danger', { type: 'button', onclick: () => deleteWorks([...sel].filter((id) => works.get(id)?.pos || works.get(id)?.listed)) }, 'Forget reading position'),
  };
  const all = h('input', { type: 'checkbox', id: 'lib-all', onchange: (e) => { for (const w of visible().slice(0, view.shown)) e.target.checked ? sel.add(w.id) : sel.delete(w.id); draw(); } });
  const bulkBar = h('div.bulk', { role: 'region', 'aria-label': 'Bulk actions' }, h('label.check', { title: 'Select all shown' }, all, h('span.sr', { style: 'position:absolute;left:-999px' }, 'Select all shown')), count, bulk.on, bulk.off, bulk.dl, bulk.del);

  const search = h('input', { type: 'search', placeholder: 'Search titles, authors, fandoms', 'aria-label': 'Search works', oninput: (e) => { view.q = e.target.value.trim().toLowerCase(); view.shown = 150; draw(); } });
  const sort = h('select', { 'aria-label': 'Sort by', onchange: (e) => { view.sort = e.target.value; draw(); } },
    h('option', { value: 'recent' }, 'Recently read'), h('option', { value: 'oldest' }, 'Least recently read'), h('option', { value: 'title' }, 'Title A to Z'));
  const FILTERS = [['all', 'All works'], ['reading', 'Tracked works'], ['listed', 'Reading list'], ['lost', 'Lost on AO3'], ['notify', 'Notifying'], ['download', 'Auto-download'], ['other', 'Other saved pages']];
  const seg = h('div.seg', { role: 'group', 'aria-label': 'Show' }, FILTERS.map(([k, l]) => h('button', { type: 'button', 'aria-pressed': String(k === view.filter), 'data-k': k, 'data-label': l, onclick: () => { view.filter = k; view.shown = 150; $$('button', seg).forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.k === k))); draw(); } }, l)));
  // Each filter shows how many it holds, so "Lost on AO3" is visible at a glance.
  function drawCounts() {
    const c = { all: works.size, reading: 0, listed: 0, lost: 0, notify: 0, download: 0, other: others.length };
    for (const w of works.values()) { if (w.pos) c.reading++; if (w.listed) c.listed++; if (w.lost) c.lost++; if (pref(w.id).notify) c.notify++; if (pref(w.id).download) c.download++; }
    for (const b of $$('button', seg)) { const n = c[b.dataset.k]; b.textContent = loaded ? `${b.dataset.label} · ${num(n)}` : b.dataset.label; b.classList.toggle('alert', b.dataset.k === 'lost' && n > 0); }
  }

  el.append(
    pageHead('Reading list & works', 'Every work you’ve read or saved. Choose which ones notify you or get saved as EPUBs.'),
    notice, seg,
    h('div.toolbar', h('div.grow', search), sort), bulkBar, listEl);

  const pref = (id) => prefs[id] ?? { notify: false, download: null };
  const visible = () => {
    let l = [...works.values()];
    const f = view.filter;
    if (f === 'reading') l = l.filter((w) => w.pos);
    else if (f === 'listed') l = l.filter((w) => w.listed);
    else if (f === 'lost') l = l.filter((w) => w.lost);
    else if (f === 'notify') l = l.filter((w) => pref(w.id).notify);
    else if (f === 'download') l = l.filter((w) => pref(w.id).download);
    if (view.q) l = l.filter((w) => `${w.title ?? ''} ${w.meta} ${w.id}`.toLowerCase().includes(view.q));
    const when = (w) => Math.max(w.pos?.timestamp ?? 0, w.listed ?? 0);
    if (view.sort === 'title') l.sort((a, b) => (a.title ?? `~${a.id}`).localeCompare(b.title ?? `~${b.id}`, undefined, { sensitivity: 'base' }));
    else l.sort((a, b) => (view.sort === 'oldest' ? when(a) - when(b) : when(b) - when(a)));
    return l;
  };

  function draw() {
    if (!loaded) { listEl.replaceChildren(...Array.from({ length: 5 }, () => h('li.skel'))); bulkBar.hidden = false; return; }
    if (loadError) {
      listEl.replaceChildren(h('li.flat', h('div', h('strong', 'Couldn’t load your works.'), h('div.m', loadError)), h('button.btn', { type: 'button', onclick: () => load(true) }, 'Try again')));
      return;
    }
    drawCounts();
    const isOther = view.filter === 'other';
    bulkBar.hidden = isOther;
    for (const id of [...sel]) if (!works.has(id)) sel.delete(id);
    if (isOther) {
      const l = others.filter((o) => !view.q || `${o.title} ${o.path}`.toLowerCase().includes(view.q)).sort((a, b) => b.ts - a.ts);
      listEl.replaceChildren(...(l.length ? l.slice(0, view.shown).map((o) => h('li.flat', h('div', h('a.t', { href: o.path.replace(/^http:/, 'https:'), target: '_blank', rel: 'noopener' }, o.title), h('div.m', o.series ? 'Series' : 'Saved listing, search or tag page'), o.series ? scanned(o.scanned) : null), h('span.when', date(o.ts)))) : [h('li.flat.empty', view.q ? 'Nothing matches that search.' : 'No other saved pages.')]));
      return more(l.length);
    }
    const l = visible(), vis = l.slice(0, view.shown);
    const n = sel.size;
    count.textContent = n ? `${plural(n, 'work')} selected` : 'Select works to change them together';
    for (const b of [bulk.on, bulk.off, bulk.dl]) b.disabled = !n;
    bulk.del.disabled = ![...sel].some((id) => works.get(id)?.pos || works.get(id)?.listed);
    all.checked = vis.length > 0 && vis.every((w) => sel.has(w.id));
    all.indeterminate = !all.checked && vis.some((w) => sel.has(w.id));
    if (!l.length) {
      listEl.replaceChildren(h('li.flat.empty', works.size ? 'No works match. Try another search or filter.' : 'Nothing here yet. Read a work with the desktop reader and it will show up.'));
      return more(0);
    }
    listEl.replaceChildren(...vis.map(row));
    more(l.length);
  }
  function more(total) {
    $('.pager', el)?.remove();
    if (total > view.shown) el.append(h('div.pager', h('button.btn', { type: 'button', onclick: () => { view.shown += 150; draw(); } }, `Show more (${num(total - view.shown)} left)`)));
  }
  /** undefined = not asked yet (or no tracker), 0 = never looked at. */
  const scanned = (ts) => (ts === undefined ? null : h('div.m.scanned', { title: ts ? dateTime(ts) : null }, ts ? `Scanned ${ago(ts)}` : 'Never scanned'));
  function row(w) {
    const p = pref(w.id);
    const where = w.pos ? (w.pos.location === null ? `Finished chapter ${w.pos.number}` : `Chapter ${w.pos.number}`) + (w.total ? ` of ${w.total}` : '') : 'In your reading list';
    const cb = h('input', { type: 'checkbox', checked: sel.has(w.id), 'aria-label': `Select ${w.title ?? `work ${w.id}`}`, onchange: () => { cb.checked ? sel.add(w.id) : sel.delete(w.id); draw(); } });
    return h('li', { class: sel.has(w.id) ? 'selected' : null }, cb,
      h('div', h('a.t', { href: `https://archiveofourown.org/works/${w.id}`, target: '_blank', rel: 'noopener' }, w.title ?? `Work ${w.id}`), h('div.m', [where, w.meta].filter(Boolean).join(' · ')), scanned(w.scanned)),
      h('div.chips', w.lost ? h('span.chip.lost', { title: 'AO3 says this work no longer exists (404), most likely deleted by its author. Your reading position is kept.' }, 'Lost') : null, p.notify ? h('span.chip.on', { title: 'You get an ntfy message when this work updates' }, 'Notify') : null,
        p.download ? h('span.chip.on', { title: `Saved to the ${LIB[p.download].toLowerCase()} library when it updates` }, `EPUB · ${LIB[p.download]}`) : null),
      h('span.when', { title: w.pos ? 'Last read' : 'Added to reading list' }, date(Math.max(w.pos?.timestamp ?? 0, w.listed ?? 0))));
  }

  function drawNotice() {
    const wanted = Object.values(prefs).filter((p) => p.download);
    const missing = [...new Set(wanted.map((p) => p.download).filter((c) => watchInfo.tracker && !watchInfo.libraries?.[c]))];
    let msg = '';
    if (wanted.length && !watchInfo.tracker) msg = 'Auto-download is on for some works, but the tracker isn’t reachable, so nothing will be saved.';
    else if (missing.length) msg = `Auto-download is set for the ${missing.map((c) => LIB[c].toLowerCase()).join(' and ')} library, but this server has no folder for it. Set LIBRARY_DIR_${missing[0].toUpperCase()} and mount that folder.`;
    else if (watchInfo.lastDownloadError) msg = `The last auto-download failed: ${watchInfo.lastDownloadError}`;
    notice.textContent = msg; notice.hidden = !msg;
  }

  async function setPrefs(ids, patch) {
    if (!ids.length) return;
    const before = JSON.parse(JSON.stringify(prefs));
    for (const id of ids) {
      const next = { ...pref(id), ...patch };
      if (!next.notify && !next.download) delete prefs[id]; else prefs[id] = next;
    }
    draw(); drawNotice();
    try {
      await call('POST', '/v2/work-prefs', { ids, ...patch });
      toast(`Updated ${plural(ids.length, 'work')}.`);
      call('GET', '/v2/watch-info').then((i) => { watchInfo = i ?? watchInfo; drawNotice(); }).catch(() => {});
    } catch (err) { prefs = before; draw(); drawNotice(); toast(err.message, 'bad'); }
  }

  async function deleteWorks(ids) {
    if (!ids.length) return;
    const name = ids.length === 1 ? `“${works.get(ids[0])?.title ?? `Work ${ids[0]}`}”` : `${ids.length} works`;
    const listed = ids.filter((id) => works.get(id)?.listed).length;
    const alsoList = listed ? h('input', { type: 'checkbox', checked: true }) : null;
    const ok = await confirmDialog({ title: 'Forget reading position?', confirm: 'Forget', danger: true,
      body: [h('p', 'This forgets where you were in ', h('strong', name), ' on every device, the next time each one syncs. If you read it again, it’s tracked again.'),
        alsoList ? h('label.check', { style: 'display:flex;gap:.5rem;align-items:center;margin-top:.6rem' }, alsoList, `Also remove ${plural(listed, 'work')} from your reading list`) : h('p', 'Reading-list entries stay.')] });
    if (!ok) return;
    try {
      const r = await call('POST', '/v2/works/delete', { ids, readingList: !!alsoList?.checked });
      ids.forEach((id) => sel.delete(id));
      toast([r.deleted ? `Forgot ${plural(r.deleted, 'position')}.` : '', r.removedFromList ? `Removed ${plural(r.removedFromList, 'reading-list entry', 'reading-list entries')}.` : ''].filter(Boolean).join(' ') || 'Nothing to forget.');
      await load(true);
      app.me = await call('GET', '/v2/me').catch(() => app.me);
    } catch (err) { toast(err.message, 'bad'); }
  }

  async function load(force = false) {
    if (loaded && !force && !stale.library) return;
    loaded = !force && loaded; loadError = null; if (!loaded) draw();
    try {
      const [list, rl] = await Promise.all([call('GET', '/v2/works'), call('GET', '/v2/reading-list')]);
      if (!Array.isArray(list)) throw new Error('The server sent an unexpected answer.');
      const old = works;
      works = new Map(); others = [];
      const get = (id) => { let w = works.get(id); if (!w) { const o = old.get(id); w = { id, pos: null, listed: null, title: o?.title ?? null, meta: o?.meta ?? '', total: o?.total, scanned: o?.scanned }; works.set(id, w); } return w; };
      for (const p of list) get(p.id).pos = p;
      for (const [path, ts] of Object.entries(rl ?? {})) {
        const m = path.match(/\/works\/(\d+)(?:[/?#]|$)/);
        if (m && !/\/(bookmarks|search)\b/.test(path)) get(Number(m[1])).listed = ts;
        else others.push({ path, ts, series: /\/series\/\d+$/.test(path), title: /\/series\/\d+$/.test(path) ? `Series ${path.match(/(\d+)$/)[1]}` : listingTitle(path) });
      }
      stale.library = false; loaded = true;
      draw();
      const seriesIds = others.map((o) => o.path.match(/\/series\/(\d+)$/)?.[1]).filter(Boolean);
      if (seriesIds.length) call('GET', `/v2/series-meta?ids=${seriesIds.join(',')}`, undefined, { quiet: true }).then((r) => {
        const names = new Map((r.series ?? []).map((s) => [String(s.seriesid), s]));
        for (const o of others) {
          const id = o.path.match(/\/series\/(\d+)$/)?.[1]; if (!id) continue;
          o.title = names.get(id)?.title ?? o.title; o.scanned = names.get(id)?.fetchedAt ?? 0;
        }
        draw();
      }).catch(() => {});   // the tracker is optional; the entry stays "Series 123"
      call('GET', '/v2/work-prefs').then((p) => { prefs = p ?? {}; draw(); drawNotice(); }).catch(() => {});
      call('GET', '/v2/watch-info').then((i) => { watchInfo = i ?? { tracker: false }; drawNotice(); }).catch(() => {});
      const missing = [...works.values()].map((w) => w.id);   // titles and the Lost flag, from the tracker's cache (never contacts AO3)
      for (let i = 0; i < missing.length; i += 200) {
        try {
          const r = await call('GET', `/v2/works-meta?ids=${missing.slice(i, i + 200).join(',')}`, undefined, { quiet: true });
          for (const m of r.works ?? []) {
            const w = works.get(m.workid); if (!w) continue;
            w.title = w.title ?? m.title; w.total = m.chaptersPublished ?? w.total;
            w.meta = w.meta || [m.authors?.join(', '), m.fandoms?.[0]].filter(Boolean).join(' · ');
          }
          for (const id of r.lost ?? []) { const w = works.get(id); if (w) w.lost = true; }
          for (const id of missing.slice(i, i + 200)) works.get(id).scanned = r.scanned?.[id] ?? 0;   // 0 = never
          draw();
        } catch { break; }   // the tracker is optional; titles just stay as "Work 123"
      }
    } catch (err) { loaded = true; loadError = err.message; draw(); }
  }
  return { el, async show() { await load(); } };
}

// ---------------------------------------------------------------- Notifications
function notificationsPage() {
  const el = h('section.page');
  const f = {
    url: h('input', { name: 'url', type: 'url', inputmode: 'url', placeholder: 'https://ntfy.example.com', autocomplete: 'off' }),
    topic: h('input', { name: 'topic', placeholder: 'ao3-updates', autocomplete: 'off', maxlength: 64 }),
    token: h('input', { name: 'token', type: 'password', autocomplete: 'off' }),
  };
  const errs = { url: h('p.err', { role: 'alert' }), topic: h('p.err', { role: 'alert' }) };
  const state = h('div'), outEl = h('output.out', { role: 'status' });
  const body = () => { const b = { url: f.url.value.trim(), topic: f.topic.value.trim(), token: f.token.value }; if (!b.token) delete b.token; return b; };
  const clearErrs = () => Object.values(errs).forEach((e) => (e.textContent = ''));
  const save = h('button.btn.primary', { type: 'submit' }, 'Save');
  const test = h('button.btn', { type: 'button', onclick: (e) => busy(e.currentTarget, 'Sending…', async () => {
    clearErrs(); try { await call('POST', '/v2/ntfy/test', body()); out(outEl, 'Test message sent. Check your device.'); } catch (err) { out(outEl, err.message, false); } }) }, 'Send test message');
  const off = h('button.btn.ghost', { type: 'button', onclick: async () => {
    try { await call('PUT', '/v2/ntfy', { url: '', topic: '', token: '' }); await load(); out(outEl, 'Notifications are off. Your per-work choices are kept.'); } catch (err) { out(outEl, err.message, false); } } }, 'Turn off');
  const form = h('form.stack', { onsubmit: async (e) => {
    e.preventDefault(); clearErrs(); out(outEl, '');
    await busy(save, 'Saving…', async () => {
      try { await call('PUT', '/v2/ntfy', body()); await load(); out(outEl, 'Saved. Use “Send test message” to check it reaches your phone.'); }
      catch (err) { const er = err.data?.errors ?? {}; for (const k of Object.keys(errs)) errs[k].textContent = er[k] ?? ''; out(outEl, err.data?.errors ? '' : err.message, false); }
    }); } },
    field('ntfy server', f.url, 'The address of your ntfy server, for example https://ntfy.sh or one you host.'),
    h('div.row', field('Topic', f.topic, 'Like a channel name. Pick something hard to guess.'), field('Access token', f.token, 'Only needed if the server requires a login.')),
    errs.url, errs.topic,
    h('div.row', save, test, off), outEl);

  el.append(pageHead('Notifications', 'Get a push message on your phone when a work you follow has a new chapter.'),
    h('div.panel', state, form),
    section('Which works notify you', 'Notifications are on by default for every work in your reading list. Change it for single works or many at once under Reading list & works.', h('a.btn', { href: '#/library' }, 'Choose works')));

  async function load() {
    const n = await call('GET', '/v2/ntfy');
    f.url.value = n.url; f.topic.value = n.topic; f.token.value = '';
    f.token.placeholder = n.hasToken ? 'Saved. Leave empty to keep it.' : '';
    state.replaceChildren(h('p', n.url && n.topic ? status('ok', `Sending to ${n.topic} on ${new URL(n.url).host}`) : status('warn', 'Not set up yet. You won’t get notifications until you add a server and topic.')));
  }
  return { el, async show() { try { await load(); } catch (e) { out(outEl, e.message, false); } } };
}

// ---------------------------------------------------------------- Connect apps
function connectPage() {
  const el = h('section.page');
  const copyRow = (label, value, hint) => {
    const b = h('button.btn', { type: 'button', onclick: async () => { try { await navigator.clipboard.writeText(value); b.textContent = 'Copied'; setTimeout(() => (b.textContent = 'Copy'), 1500); } catch { toast('Couldn’t copy. Select the address and copy it by hand.', 'bad'); } } }, icon('copy'), 'Copy');
    return h('div.field', h('span.lbl', label), h('div.copy', h('code', value), b), hint ? h('span.hint', hint) : null);
  };
  return {
    el,
    show() {
      const api = app.info.apiUrl || API;
      const root = api.replace(/\/api\/?$/, '');
      el.replaceChildren(
        pageHead('Connect apps', 'Point the desktop reader at this server. Sync and the AO3 tracker share one address.'),
        h('div.panel.stack', copyRow('Sync server (API) URL', api, 'Use this where an app asks for the sync or API address.'), copyRow('Tracker URL', root, 'Use this where an app asks for the tracker. It’s the same server.')),
        section('Set up an app', null, h('ol.steps', h('li', 'Open the app’s settings and find the sync section.'), h('li', 'Paste the addresses above.'),
          h('li', 'Sign in with your account here. Each device gets its own token.'), h('li', 'If you set an API key on the server, enter it in the app’s tracker key field. Otherwise leave it empty.')),
          h('p.hint', 'Changing your password signs every device out. You’ll sign them in again with the new password.')));
    },
  };
}

// ---------------------------------------------------------------- Import & export
function dataPage() {
  const el = h('section.page');
  const refreshed = async () => { stale.library = true; app.me = await call('GET', '/v2/me').catch(() => app.me); };
  const mOut = h('output.out', { role: 'status' }), lOut = h('output.out', { role: 'status' }), iOut = h('output.out', { role: 'status' });
  const legacy = h('input', { name: 'baseUrl', placeholder: 'https://wenchy.net/ao3track/api' });
  const migrate = h('form.stack', { onsubmit: async (e) => {
    e.preventDefault(); const form = e.currentTarget; out(mOut, '');
    await busy($('button[type=submit]', form), 'Contacting the original service…', async () => {
      try { const r = await call('POST', '/v2/migrate', Object.fromEntries(new FormData(form))); out(mOut, `Found ${plural(r.found.works, 'work')}, ${plural(r.found.readingList, 'reading-list entry', 'reading-list entries')} and ${plural(r.found.listFilters, 'filter')}.\n${fmtCounts(r.imported)}`); form.reset(); await refreshed(); }
      catch (err) { out(mOut, err.message, false); }
    }); } },
    h('div.row', field('Old username', h('input', { name: 'username', required: true, autocomplete: 'off' })), field('Old password', h('input', { name: 'password', type: 'password', required: true, autocomplete: 'off' }))),
    h('details', h('summary', 'Different address for the old service'), field('Old service API URL', legacy)),
    h('div', h('button.btn.primary', { type: 'submit' }, 'Migrate from original service')), mOut);
  const legacyDb = h('form.stack', { onsubmit: async (e) => {
    e.preventDefault(); const form = e.currentTarget; out(lOut, '');
    await busy($('button[type=submit]', form), 'Importing…', async () => {
      try { const r = await call('POST', '/v2/import-legacy-db', new FormData(form), { form: true }); out(lOut, `Found ${plural(r.found.works, 'work')} and ${plural(r.found.readingList, 'reading-list entry', 'reading-list entries')}.\n${fmtCounts(r.imported)}`); form.reset(); await refreshed(); }
      catch (err) { out(lOut, err.message, false); }
    }); } },
    h('p.path', 'On Windows the file is at ', h('code', '%LOCALAPPDATA%\\Packages\\<Archive Track Reader>\\LocalState\\Ao3TrackSQLite.db3')),
    field('Database file', h('input', { type: 'file', name: 'file', accept: '.db3,.db,.sqlite', required: true })),
    h('div', h('button.btn', { type: 'submit' }, 'Import database file')), lOut);
  const exportBtn = h('button.btn', { type: 'button', onclick: (e) => busy(e.currentTarget, 'Preparing…', async () => {
    try {
      const data = await call('GET', '/v2/export');
      const a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })), download: `ao3track-${session.auth.username}-${new Date().toISOString().slice(0, 10)}.json` });
      a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); toast('Export downloaded.');
    } catch (err) { toast(err.message, 'bad'); } }) }, icon('download'), 'Download your data');
  const importFile = h('input', { type: 'file', accept: '.json,application/json', hidden: true, onchange: async (e) => {
    const file = e.target.files[0]; if (!file) return;
    try { const r = await call('POST', '/v2/import', JSON.parse(await file.text())); out(iOut, fmtCounts(r.imported)); await refreshed(); } catch (err) { out(iOut, err instanceof SyntaxError ? 'That file isn’t valid JSON.' : err.message, false); }
    e.target.value = ''; } });

  el.append(pageHead('Import & export', 'Move your data in, or keep a copy of it. Nothing here deletes anything.'),
    section('Export your account', 'A JSON file with your reading positions, reading list and list filters. Server-wide backups are under Backups.',
      h('div.panel', h('div.row', exportBtn, h('button.btn', { type: 'button', onclick: () => importFile.click() }, 'Import an export file'), importFile), h('p.hint', { style: 'margin-top:.6rem' }, 'Importing merges into your account. It never removes anything.'), iOut)),
    section('Bring your data over from the original service', 'Copies everything from your account on the original Archive Track Reader cloud service. Nothing changes or is deleted there, and it’s safe to run again.', h('div.panel.tint', migrate)),
    section('Import the old app’s database', 'If the original service is unreachable, import straight from the Windows app’s local file.', h('div.panel', legacyDb)));
  return { el, show() { legacy.placeholder = app.info.legacyApiUrl || legacy.placeholder; } };
}

// ---------------------------------------------------------------- Account
function accountPage() {
  const el = h('section.page');
  const pwOut = h('output.out', { role: 'status' });
  const errs = { current: h('p.err', { role: 'alert' }), password: h('p.err', { role: 'alert' }) };
  const pw = h('form.stack', { onsubmit: async (e) => {
    e.preventDefault(); const form = e.currentTarget; Object.values(errs).forEach((x) => (x.textContent = '')); out(pwOut, '');
    await busy($('button[type=submit]', form), 'Changing…', async () => {
      try { const r = await call('POST', '/v2/password', Object.fromEntries(new FormData(form))); session.set({ ...session.auth, credential: r.credential }); form.reset(); out(pwOut, 'Password changed. Your other devices have been signed out.'); }
      catch (err) { for (const k of Object.keys(errs)) errs[k].textContent = err.data?.[k] ?? ''; if (!err.data) out(pwOut, err.message, false); }
    }); } },
    field('Current password', h('input', { name: 'current', type: 'password', autocomplete: 'current-password', required: true })),
    field('New password', h('input', { name: 'password', type: 'password', autocomplete: 'new-password', minlength: 6, required: true }), 'At least 6 characters.'),
    errs.current, errs.password, h('div', h('button.btn', { type: 'submit' }, 'Change password')), pwOut);
  const profile = h('div.panel');
  el.append(pageHead('Account'), profile,
    section('Change password', 'Changing it signs out every other device.', h('div.panel', pw)),
    section('Sign out', null, h('button.btn', { type: 'button', onclick: signOut }, icon('out'), 'Sign out on this device')));
  return { el, async show() {
    const m = app.me ?? {};
    profile.replaceChildren(kv([['Username', m.username ?? session.auth.username], ['Email', m.email || h('span.muted', 'None')], ['Created', m.created ? dateTime(m.created) : '—'], ['Role', app.owner ? 'Server owner (can manage backups)' : 'Member'], ['Version', app.sys?.version ?? app.info.version ?? '—']]));
  } };
}

render();
