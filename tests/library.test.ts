import { test } from 'node:test';
import assert from 'node:assert/strict';
import { saveToLibrary, ao3CookieHeader, putAo3Cookie } from '../packages/core/src/library.ts';

type Call = { url: string; init: RequestInit };
const mk = (status: number, body: unknown, calls: Call[] = []) => (async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response(status === 204 ? null : JSON.stringify(body), { status }); }) as unknown as typeof fetch;

test('saveToLibrary posts workid/category with the API key', async () => {
  const calls: Call[] = [];
  const r = await saveToLibrary('http://t:8081/', 'k', 42, 'adult', mk(200, { ok: true, path: '/lib/a.epub' }, calls));
  assert.deepEqual(r, { ok: true, path: '/lib/a.epub' });
  assert.equal(calls[0].url, 'http://t:8081/api/library/save');
  assert.equal((calls[0].init.headers as Record<string, string>)['X-Api-Key'], 'k');
  assert.deepEqual(JSON.parse(calls[0].init.body as string), { workid: 42, category: 'adult' });
});

test('saveToLibrary reports tracker errors and unreachable trackers', async () => {
  assert.deepEqual(await saveToLibrary('http://t', '', 1, 'regular', mk(502, { error: 'AO3 said no' })), { ok: false, error: 'AO3 said no' });
  const down = (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch;
  const r = await saveToLibrary('http://t', '', 1, 'regular', down);
  assert.ok(!r.ok && /ECONNREFUSED/.test(r.error));
  assert.ok(!(await saveToLibrary('', '', 1, 'regular', down)).ok);
});

test('AO3 login cookies are only shared when logged in', () => {
  assert.equal(ao3CookieHeader([{ name: '_otwarchive_session', value: 's' }]), null);
  assert.equal(ao3CookieHeader([{ name: '_otwarchive_session', value: 's' }, { name: 'remember_user_token', value: 'r' }, { name: 'other', value: 'x' }]), '_otwarchive_session=s; remember_user_token=r');
});

test('putAo3Cookie sends PUT with the cookie and key', async () => {
  const calls: Call[] = [];
  assert.equal(await putAo3Cookie('http://t/', 'k', 'a=b', mk(204, {}, calls) as never), true);
  assert.equal(calls[0].init.method, 'PUT');
  assert.equal(calls[0].url, 'http://t/api/ao3-cookie');
});
