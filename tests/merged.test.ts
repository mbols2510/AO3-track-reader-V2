import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildServer } from '../services/ao3track/src/app.ts';

test('merged server: sync API, tracker API, dashboard and health check share one app', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ao3track-merged-'));
  const s = await buildServer({ DATA_DIR: dir, BACKUP_DIR: join(dir, 'backups'), PORT: '18080', ALLOW_REGISTRATION: 'true', GITHUB_REPO: '' } as NodeJS.ProcessEnv);
  try {
    const { app } = s;
    assert.equal((await app.inject({ url: '/healthz' })).statusCode, 200);
    // Sync side: create an account, then use its token.
    const created = await app.inject({ method: 'POST', url: '/api/User/Create', payload: { username: 'alice', password: 'secret123' } });
    assert.equal(created.statusCode, 200);
    const token = JSON.parse(created.body) as string;
    assert.ok(token.length > 10);
    // Tracker side lives next to it and keeps its own database file.
    const status = await app.inject({ url: '/api/status' });
    assert.equal(status.statusCode, 200);
    assert.ok('limiter' in status.json());
    assert.equal((await app.inject({ url: '/api/works?cacheOnly=1&ids=1' })).statusCode, 200);
    // The dashboard is served at /.
    const page = await app.inject({ url: '/' });
    assert.equal(page.statusCode, 200);
    assert.match(String(page.headers['content-type']), /html/);
    // Dashboard files must never be cached by a CDN or browser: a stale app.js next to a new server is a broken dashboard.
    for (const url of ['/', '/app.js', '/lib.js', '/style.css']) assert.equal((await app.inject({ url })).headers['cache-control'], 'no-store', url);
    // A browser preflight to any path is answered once, for extensions.
    const pre = await app.inject({ method: 'OPTIONS', url: '/api/works', headers: { origin: 'chrome-extension://abc', 'access-control-request-method': 'GET' } });
    assert.equal(pre.statusCode, 204);
    assert.equal(pre.headers['access-control-allow-origin'], 'chrome-extension://abc');
    // Internal endpoints stay closed without the (auto-generated) token.
    assert.equal((await app.inject({ url: '/internal/watch-targets' })).statusCode, 404);
  } finally {
    await s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
