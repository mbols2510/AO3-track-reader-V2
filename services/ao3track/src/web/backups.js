// Backups page (server owner only): status, schedule + retention, and the list of backup files.
import { $, $$, h, icon, call, toast, confirmDialog, busy, field, status, ago, dateTime, bytes, plural, num, API } from './lib.js';

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const base = location.href.replace(/[?#].*$/, '').replace(/[^/]*$/, '');

export function backupsPage({ app, refreshSystem, markNav }) {
  const el = h('section.page');
  let data = null, poll = null, clock = null;
  const statusBox = h('div'), formBox = h('div'), listBox = h('div');

  el.append(
    h('div.page-head', h('h1', 'Backups'), h('p.lead', 'Safe copies of your accounts, reading positions and reading list, kept in a folder you choose. Only the server owner sees this page.')),
    statusBox,
    h('section.section', h('h2', 'Schedule and cleanup'), h('p.sub', 'Choose when backups run and how many to keep.'), formBox),
    h('section.section', listBox));

  // ---- status ----
  function drawStatus() {
    const s = data.status, set = data.settings;
    const fail = !!s.lastError;
    const headline = s.running ? status('busy', 'Backing up now…') : fail ? status('bad', 'The last backup failed')
      : s.lastOk ? status('ok', `Last backup ${ago(s.lastOk)}`) : status('warn', 'No backup yet');
    const clockEl = h('span', { id: 'srv-clock' });
    const tick = () => { try { clockEl.textContent = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium', timeZone: s.timezone }).format(Date.now() + (Date.parse(s.serverTime) - s.fetchedAt)); } catch { clockEl.textContent = new Date(s.serverTime).toLocaleTimeString(); } };
    s.fetchedAt = Date.now(); clearInterval(clock); tick(); clock = setInterval(tick, 1000);
    const runBtn = h('button.btn.primary', { type: 'button', disabled: s.running, onclick: (e) => busy(e.currentTarget, 'Backing up…', async () => {
      try { const r = await call('POST', '/v2/backups/run', {}); toast(`Backup created: ${r.backup.name}`); } catch (err) { toast(err.message, 'bad'); }
      await load();
    }) }, icon('archive'), 'Back up now');
    const rows = [
      ['Next backup', set.enabled ? (s.nextRun ? h('span', ago(s.nextRun), h('span.muted', ` (${dateTime(s.nextRun)})`)) : 'Working it out…') : 'Scheduled backups are off'],
      ['Saved to', h('span', h('code', s.dir), s.freeSpaceBytes != null ? h('span.muted', ` · ${bytes(s.freeSpaceBytes)} free`) : null)],
      ['Server time', h('span', clockEl, h('span.muted', ` · ${s.timezone}`))],
    ];
    if (fail && s.lastRun) rows.unshift(['Last attempt', dateTime(s.lastRun)]);
    statusBox.replaceChildren(...[
      !s.dirWritable ? h('p.notice.bad', h('strong', 'The backup folder isn’t writable. '), `Ao3Track can’t write to ${s.dir}. In Docker, mount a folder there (for example `, h('code', '- ./backups:/backups'), ') and make sure the container user can write to it (PUID and PGID).') : null,
      fail ? h('p.notice.bad', { role: 'alert' }, h('strong', 'Backup failed. '), s.lastError) : null,
      h('div.panel', h('div.row', { style: 'justify-content:space-between;align-items:flex-start' }, h('div', h('p', { style: 'font-size:1.05rem;margin:0 0 .6rem' }, headline)), runBtn), h('div', { style: 'margin-top:.4rem' }, kvList(rows)))].filter(Boolean));
    clearTimeout(poll);
    if (s.running) poll = setTimeout(load, 2500);
  }
  const kvList = (rows) => h('dl.kv', rows.flatMap(([k, v]) => [h('dt', k), h('dd', v)]));

  // ---- schedule + retention form ----
  function drawForm() {
    const s = data.settings, prot = data.protectedNewest ?? 3;
    const i = {
      enabled: h('input', { type: 'checkbox', checked: s.enabled }),
      frequency: h('select', { onchange: sync }, [['daily', 'Every day'], ['weekly', 'Every week'], ['everyNHours', 'Every few hours']].map(([v, l]) => h('option', { value: v, selected: s.frequency === v }, l))),
      weekday: h('select', DAYS.map((d, n) => h('option', { value: n, selected: s.weekday === n }, d))),
      everyHours: h('input', { type: 'number', min: 1, max: 168, step: 1, value: s.everyHours }),
      time: h('input', { type: 'time', value: s.time, required: true }),
      keepLast: h('input', { type: 'number', min: 1, max: 1000, step: 1, value: s.keepLast, required: true }),
      maxAgeDays: h('input', { type: 'number', min: 1, max: 3650, step: 1, value: s.maxAgeDays ?? '', placeholder: 'No limit' }),
      includeTracker: h('input', { type: 'checkbox', checked: s.includeTracker }),
    };
    const err = (k) => h('p.err', { role: 'alert', 'data-for': k });
    const wWeek = field('On', i.weekday), wHours = field('Every (hours)', i.everyHours, 'From the last successful backup.'), wTime = field('At', i.time, `Server time (${data.status.timezone}).`);
    function sync() { const f = i.frequency.value; wWeek.hidden = f !== 'weekly'; wHours.hidden = f !== 'everyNHours'; wTime.hidden = f === 'everyNHours'; i.weekday.disabled = i.time.disabled = i.everyHours.disabled = !i.enabled.checked; }
    i.enabled.addEventListener('change', sync);
    const preview = h('div'), outEl = h('output.out', { role: 'status' });

    const save = h('button.btn.primary', { type: 'submit' }, 'Save settings');
    const form = h('form.stack', { onsubmit: async (e) => {
      e.preventDefault(); $$('.err', form).forEach((x) => (x.textContent = ''));
      const ma = i.maxAgeDays.value.trim();
      const body = { enabled: i.enabled.checked, frequency: i.frequency.value, weekday: Number(i.weekday.value), everyHours: Number(i.everyHours.value), time: i.time.value,
        keepLast: Number(i.keepLast.value), maxAgeDays: ma === '' ? null : Number(ma), includeTracker: i.includeTracker.checked };
      await busy(save, 'Saving…', async () => {
        try { const r = await call('PUT', '/v2/backups/settings', body); data.settings = r.settings; data.status = r.status; toast('Backup settings saved.'); drawStatus(); preview.replaceChildren(); }
        catch (er) { const errors = er.data?.errors ?? {}; for (const [k, m] of Object.entries(errors)) { const t = $(`.err[data-for="${k}"]`, form); if (t) t.textContent = m; } toast(Object.keys(errors).length ? 'Fix the highlighted settings.' : er.message, 'bad'); }
      });
    } },
      h('fieldset', h('legend', 'When'),
        h('label.check', i.enabled, h('span', 'Back up automatically', h('small', 'Runs even if no one has the dashboard open. If the server was off at the scheduled time, it catches up shortly after starting.'))),
        h('div.inline-fields', { style: 'margin-top:.8rem' }, field('How often', i.frequency), wWeek, wHours, wTime), err('frequency'), err('weekday'), err('everyHours'), err('time')),
      h('fieldset', h('legend', 'What’s included'),
        h('label.check', h('input', { type: 'checkbox', checked: true, disabled: true }), h('span', 'Accounts, reading positions and reading list', h('small', 'Always included.'))),
        h('label.check', { style: 'margin-top:.5rem' }, i.includeTracker, h('span', 'AO3 cache and notification state', h('small', 'The tracker’s small database. Skipping it only means titles are looked up again after a restore.')))),
      h('fieldset', h('legend', 'How long to keep them'),
        h('div.inline-fields', field('Keep the newest', i.keepLast, 'backups'), field('Delete after (days)', i.maxAgeDays, 'Leave empty to keep by count only.')), err('keepLast'), err('maxAgeDays'),
        h('p.hint', { style: 'margin-top:.6rem' }, `A backup is deleted when it’s beyond the newest ${s.keepLast} or older than the day limit, whichever comes first. The newest ${prot} are always kept, whatever you set. Safety copies made before a restore are never cleaned up automatically.`)),
      h('div.row', save), outEl);
    sync();

    const prune = async (dry, btn) => {
      await busy(btn, dry ? 'Checking…' : 'Cleaning…', async () => {
        try {
          if (!dry) {
            const p = await call('POST', '/v2/backups/prune', { dryRun: true });
            if (!p.deleted.length) { toast('Nothing to clean up.'); return; }
            const ok = await confirmDialog({ title: `Delete ${plural(p.deleted.length, 'old backup')}?`, confirm: 'Delete', danger: true, body: [h('p', 'This permanently deletes:'), h('ul', p.deleted.map((d) => h('li', `${d.name} (${d.reason})`)))] });
            if (!ok) return;
          }
          const r = await call('POST', '/v2/backups/prune', { dryRun: dry });
          if (dry) preview.replaceChildren(h('div.preview', r.deleted.length
            ? [h('strong', `Would delete ${plural(r.deleted.length, 'backup')}:`), h('ul', r.deleted.map((d) => h('li', `${d.name} – ${d.reason}, ${bytes(d.size)}`)))]
            : `Nothing to delete. ${r.kept === 1 ? 'Your 1 backup is' : `All ${r.kept} backups are`} within your limits.`));
          else { preview.replaceChildren(); toast(`Deleted ${plural(r.deleted.length, 'backup')}.`); await load(); }
        } catch (er) { toast(er.message, 'bad'); }
      });
    };
    const pv = h('button.btn', { type: 'button', onclick: (e) => prune(true, e.currentTarget) }, 'Preview cleanup');
    const cl = h('button.btn', { type: 'button', onclick: (e) => prune(false, e.currentTarget) }, 'Clean up now');
    formBox.replaceChildren(h('div.panel', form), h('div.panel', h('h3', 'Clean up old backups'), h('p.hint', 'Cleanup also runs after every backup. Saved settings are what count; save first if you changed them.'), h('div.row', pv, cl), preview));
  }

  // ---- list ----
  function drawList() {
    const items = data.backups;
    const rows = items.map((b) => {
      const c = b.contents;
      const bits = [dateTime(b.createdAt), bytes(b.size)];
      if (c) { bits.push(plural(c.userCount, 'account')); bits.push(c.includesTracker ? 'with AO3 cache' : 'accounts only'); if (c.version) bits.push(`v${c.version}`); }
      else bits.push('can’t read contents');
      return h('li', { style: 'grid-template-columns:minmax(0,1fr) auto' },
        h('div', h('span.t.mono', b.name), b.kind === 'pre-restore' ? h('span.chip.warn.pill-pre', { title: 'Taken automatically right before a restore' }, 'Safety copy') : null, h('div.m', bits.join(' · '))),
        h('div.backup-actions', h('button.btn.sm', { type: 'button', onclick: (e) => download(b, e.currentTarget) }, icon('download'), 'Download'),
          h('button.btn.sm', { type: 'button', disabled: !c, onclick: () => restore(b) }, icon('restore'), 'Restore'),
          h('button.btn.sm.ghost.quiet-danger', { type: 'button', 'aria-label': `Delete ${b.name}`, onclick: () => remove(b) }, icon('trash'), 'Delete')));
    });
    listBox.replaceChildren(h('div.section-head', h('div', h('h2', 'Your backups'), h('p.hint', { style: 'margin:0' }, items.length ? `${plural(items.length, 'file')}, ${bytes(items.reduce((a, b) => a + b.size, 0))} in total.` : ''))),
      items.length ? h('ul.list', rows) : h('div.panel.empty', 'No backups yet. Press “Back up now” to make the first one.'));
  }

  async function download(b, btn) {
    await busy(btn, 'Preparing…', async () => {
      try {
        const res = await call('GET', `/v2/backups/${encodeURIComponent(b.name)}/download`, undefined, { raw: true });
        const url = URL.createObjectURL(await res.blob());
        h('a', { href: url, download: b.name }).click();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
      } catch (err) { toast(err.message, 'bad'); }
    });
  }
  async function remove(b) {
    const ok = await confirmDialog({ title: 'Delete this backup?', confirm: 'Delete backup', danger: true, body: [h('p', h('strong', b.name), ` from ${dateTime(b.createdAt)} will be permanently deleted.`)] });
    if (!ok) return;
    try { await call('DELETE', `/v2/backups/${encodeURIComponent(b.name)}`); toast('Backup deleted.'); await load(); } catch (err) { toast(err.message, 'bad'); }
  }
  async function restore(b) {
    const c = b.contents;
    const ok = await confirmDialog({ title: 'Restore this backup?', confirm: 'Restore and restart', danger: true, typed: 'restore',
      body: [h('p', 'Everything on this server goes back to how it was on ', h('strong', dateTime(b.createdAt)), `: ${plural(c?.userCount ?? 0, 'account')}${c?.includesTracker ? ' and the AO3 cache' : ''}. Changes made since then are lost.`),
        h('p', 'A safety copy of the current state is saved first, and the old database files are kept next to the new ones. The server restarts for a few seconds, and you may have to sign in again.')] });
    if (!ok) return;
    try {
      const r = await call('POST', `/v2/backups/${encodeURIComponent(b.name)}/restore`, { confirm: b.name });
      restarting(r.safetyBackup);
    } catch (err) { toast(err.message, 'bad'); }
  }
  function restarting(safety) {
    const o = h('div.overlay', { role: 'alert' }, h('div', h('h1', 'Restarting…'), h('p.lead', `The backup is verified and staged. The server is restarting to switch over. This page reloads when it's back.${safety ? ` Your previous state was saved as ${safety}.` : ''}`)));
    document.body.append(o);
    let sawDown = false; const started = Date.now();
    const t = setInterval(async () => {
      try { const r = await fetch(new URL('healthz', base), { cache: 'no-store' }); if (r.ok && (sawDown || Date.now() - started > 15000)) { clearInterval(t); location.reload(); } } catch { sawDown = true; }
    }, 1500);
  }

  async function load() {
    try {
      data = await call('GET', '/v2/backups');
      app.sys = { ...(app.sys ?? {}), backup: data.status }; markNav();
      drawStatus(); if (!formBox.firstChild || !formBox.contains(document.activeElement)) drawForm(); drawList();
    } catch (err) {
      if (err.status === 403) { statusBox.replaceChildren(h('p.notice.bad', 'Only the server owner can manage backups.')); return; }
      statusBox.replaceChildren(h('p.notice.bad', { role: 'alert' }, err.message), h('button.btn', { type: 'button', onclick: load }, 'Try again'));
    }
  }
  return { el, show: load, hide() { clearTimeout(poll); clearInterval(clock); } };
}
