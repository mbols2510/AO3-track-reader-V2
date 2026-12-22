// Small helpers shared by the dashboard pages: DOM builder, formatting, API client, toasts, dialogs.
export const $ = (s, r = document) => r.querySelector(s);
export const $$ = (s, r = document) => [...r.querySelectorAll(s)];

/** h('button.btn.primary', { onclick }, 'Save') — builds elements without innerHTML. */
export function h(spec, attrs, ...kids) {
  const [tag, ...classes] = spec.split('.');
  const el = document.createElement(tag || 'div');
  if (classes.length) el.className = classes.join(' ');
  if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) { kids.unshift(attrs); attrs = null; }
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === false || v == null) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'text') el.textContent = v;
    else if (k in el && !['list', 'form', 'type'].includes(k) && typeof v !== 'string') el[k] = v;
    else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'hidden') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat().filter((x) => x != null && x !== false));
  return el;
}

// ---- icons: tiny inline SVGs (stroke = currentColor) ----
const P = {
  home: 'M3 11l9-7 9 7M5 10v10h5v-6h4v6h5V10',
  book: 'M4 5a2 2 0 012-2h13v16H6a2 2 0 00-2 2zM4 21V5M9 7h6',
  bell: 'M6 9a6 6 0 1112 0c0 6 2 7 2 7H4s2-1 2-7M10 20a2 2 0 004 0',
  archive: 'M3 4h18v4H3zM5 8v12h14V8M10 12h4',
  plug: 'M9 3v5M15 3v5M6 8h12v3a6 6 0 01-12 0zM12 17v4',
  swap: 'M7 4L3 8l4 4M3 8h14M17 20l4-4-4-4M21 16H7',
  user: 'M12 12a4 4 0 100-8 4 4 0 000 8zM4 21a8 8 0 0116 0',
  out: 'M10 4H5v16h5M15 8l4 4-4 4M19 12H9',
  copy: 'M9 9h11v11H9zM5 15V4h11',
  download: 'M12 4v11M7 11l5 5 5-5M5 20h14',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13',
  restore: 'M4 12a8 8 0 108-8M4 4v5h5M12 8v5l3 2',
  check: 'M5 12l5 5 9-10',
  alert: 'M12 4l10 17H2zM12 10v5M12 18v.5',
  clock: 'M12 21a9 9 0 100-18 9 9 0 000 18zM12 7v5l3 2',
  menu: 'M4 7h16M4 12h16M4 17h16',
};
export const icon = (name) => {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('class', 'ico'); s.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', P[name] ?? ''); s.append(p);
  return s;
};

// ---- formatting ----
const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
export function ago(ts) {
  if (!ts) return 'never';
  const s = Math.round((ts - Date.now()) / 1000), a = Math.abs(s);
  if (a < 45) return s > 0 ? 'in a few seconds' : 'just now';
  if (a < 3600) return rtf.format(Math.round(s / 60), 'minute');
  if (a < 86400) return rtf.format(Math.round(s / 3600), 'hour');
  if (a < 86400 * 45) return rtf.format(Math.round(s / 86400), 'day');
  return rtf.format(Math.round(s / (86400 * 30)), 'month');
}
export const date = (ts) => (ts ? new Date(ts).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '—');
export const dateTime = (ts) => (ts ? new Date(ts).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
export function bytes(n) {
  if (n == null) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${u[i]}`;
}
export function dur(ms) {
  if (ms == null) return '—';
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}
export const num = (n) => (n == null ? '—' : Number(n).toLocaleString());
export const plural = (n, one, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;

// ---- API ----
const base = location.href.replace(/[?#].*$/, '').replace(/[^/]*$/, '');
export const API = new URL('api', base).href.replace(/\/$/, '');
const KEY = 'ao3track.dashboard.auth';
export const session = {
  auth: (() => { try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch { return null; } })(),
  set(a) { this.auth = a; if (a) localStorage.setItem(KEY, JSON.stringify(a)); else localStorage.removeItem(KEY); },
  onExpire: () => {},
};
const b64 = (s) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));
export const authHeader = () => (session.auth ? { Authorization: `Ao3track ${b64(`${session.auth.username}\n${session.auth.credential}`)}` } : {});

export async function call(method, path, body, { form = false, raw = false, quiet = false } = {}) {
  const headers = { ...authHeader() };
  if (body !== undefined && !form) headers['Content-Type'] = 'application/json';
  let res;
  try { res = await fetch(API + path, { method, headers, body: body === undefined ? undefined : form ? body : JSON.stringify(body) }); }
  catch { throw Object.assign(new Error('Can’t reach the server. Check your connection and try again.'), { offline: true }); }
  // A 403 from a backup route means "signed in but not the owner"; only 401 or a 403 on /v2/me means the session is gone.
  if (res.status === 401 || (res.status === 403 && !path.startsWith('/v2/backups'))) {
    if (!quiet) session.onExpire();
    throw Object.assign(new Error('Your session expired. Sign in again.'), { status: res.status });
  }
  if (raw && res.ok) return res;
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!res.ok) throw Object.assign(new Error(data?.error || data?.message || `The server answered ${res.status}.`), { data, status: res.status });
  return data;
}

// ---- toasts ----
export function toast(msg, kind = 'ok') {
  const box = $('#toasts');
  const t = h('div.toast.' + kind, { role: kind === 'bad' ? 'alert' : null }, icon(kind === 'bad' ? 'alert' : 'check'), h('span', msg));
  box.append(t);
  const close = () => { t.classList.add('out'); setTimeout(() => t.remove(), 200); };
  t.addEventListener('click', close);
  setTimeout(close, kind === 'bad' ? 9000 : 4500);
}

// ---- dialogs ----
/** Modal confirm. `typed`: the visitor must type this word before the button enables. Resolves true/false. */
export function confirmDialog({ title, body, confirm = 'Confirm', danger = false, typed = null }) {
  return new Promise((resolve) => {
    const dlg = $('#dlg');
    const input = typed ? h('input', { id: 'dlg-typed', autocomplete: 'off', spellcheck: false, 'aria-describedby': 'dlg-body' }) : null;
    let confirmed = false;
    // Don't rely on dialog.returnValue: a method=dialog submit can overwrite it with the button's (empty) value.
    const ok = h('button.btn.' + (danger ? 'danger' : 'primary'), { type: 'submit', value: 'ok', disabled: !!typed, onclick: () => { confirmed = true; } }, confirm);
    const form = h('form', { method: 'dialog', class: 'dlg-form' },
      h('h2', { id: 'dlg-title' }, title),
      h('div', { id: 'dlg-body', class: 'dlg-body' }, body),
      typed ? h('label.field', h('span', 'Type ', h('strong', typed), ' to continue'), input) : null,
      h('div.row.end', h('button.btn.ghost', { type: 'button', onclick: () => dlg.close('cancel') }, 'Cancel'), ok));
    if (input) input.addEventListener('input', () => { ok.disabled = input.value.trim().toLowerCase() !== typed.toLowerCase(); });
    dlg.setAttribute('aria-labelledby', 'dlg-title');
    dlg.replaceChildren(form);
    dlg.returnValue = '';
    dlg.addEventListener('close', () => resolve(confirmed), { once: true });
    dlg.showModal();
    (input ?? ok).focus();
  });
}

/** Disable a button and swap its label while an async job runs. */
export async function busy(btn, label, fn) {
  const old = btn.textContent;
  btn.disabled = true; btn.setAttribute('aria-busy', 'true'); btn.textContent = label;
  try { return await fn(); } finally { btn.disabled = false; btn.removeAttribute('aria-busy'); btn.textContent = old; }
}

export const field = (label, input, hint) => h('label.field', h('span.lbl', label), input, hint ? h('span.hint', hint) : null);
export const status = (kind, text) => h('span.state.' + kind, h('i', { 'aria-hidden': 'true' }), text);
