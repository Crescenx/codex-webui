import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { serve } from '../server/main.ts';
import { AppServer } from '../server/adapter.ts';

const adapter = () => new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] });
const cookieFrom = (response: Response) => response.headers.get('set-cookie')!.split(';')[0];

test('reopening a valid browser launch link renews the same session, including legacy-cookie migration', async () => {
  const dir = await mkdtemp('/tmp/viewer-session-reopen-');
  const app = await serve({ roots: [dir], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0, adapter: adapter() });
  try {
    const first = await fetch(app.launchUrl, { redirect: 'manual' }), cookie = cookieFrom(first);
    for (let i = 0; i < 40; i++) {
      const opened = await fetch(app.launchUrl, { redirect: 'manual', headers: { cookie } });
      assert.equal(opened.status, 303); assert.equal(cookieFrom(opened) === cookie, true, 'valid browser session is reused');
    }
    const read = await fetch(app.origin + '/api/watchdogs', { headers: { cookie } });
    assert.equal(read.status, 200);
    const legacy = 'viewer=' + cookie.slice(cookie.indexOf('=') + 1);
    const migrated = await fetch(app.launchUrl, { redirect: 'manual', headers: { cookie: legacy } });
    assert.equal(cookieFrom(migrated) === cookie, true, 'legacy session is renamed without rotation');
    const invalid = new URL(app.launchUrl); invalid.searchParams.set('token', 'invalid');
    assert.equal((await fetch(invalid, { redirect: 'manual', headers: { cookie } })).status, 401, 'valid cookie does not bypass launch-token validation');
  } finally { await app.stop(); await rm(dir, { recursive: true, force: true }); }
});

test('other independently authenticated browser sessions never evict an unexpired session', async () => {
  const dir = await mkdtemp('/tmp/viewer-session-count-');
  const app = await serve({ roots: [dir], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0, adapter: adapter() });
  try {
    const original = cookieFrom(await fetch(app.launchUrl, { redirect: 'manual' }));
    for (let i = 0; i < 40; i++) assert.equal((await fetch(app.launchUrl, { redirect: 'manual' })).status, 303);
    assert.equal((await fetch(app.origin + '/api/watchdogs', { headers: { cookie: original } })).status, 200);
  } finally { await app.stop(); await rm(dir, { recursive: true, force: true }); }
});

test('process replacement restores every valid session beyond the former count threshold', async () => {
  const dir = await mkdtemp('/tmp/viewer-session-restore-');
  const options = { roots: [dir], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0 };
  let app = await serve({ ...options, adapter: adapter() });
  const previous = process.env.VIEWER_RESTART_STATE;
  try {
    const original = cookieFrom(await fetch(app.launchUrl, { redirect: 'manual' }));
    const session = original.slice(original.indexOf('=') + 1), port = Number(new URL(app.origin).port), token = new URL(app.launchUrl).searchParams.get('token');
    const sessions = [session, ...Array.from({ length: 40 }, () => randomBytes(32).toString('base64url'))].map(id => [id, Date.now() + 86400_000]);
    await app.stop();
    process.env.VIEWER_RESTART_STATE = JSON.stringify({ runtimeDir: options.runtimeDir, port, token, sessions, expires: Date.now() + 60_000 });
    app = await serve({ ...options, adapter: adapter() });
    assert.equal((await fetch(app.origin + '/api/watchdogs', { headers: { cookie: original } })).status, 200);
    const migrated = await fetch(app.origin + '/api/watchdogs', { headers: { cookie: 'viewer=' + session } });
    assert.equal(migrated.status, 200); assert.equal(cookieFrom(migrated) === original, true);
  } finally {
    if (previous === undefined) delete process.env.VIEWER_RESTART_STATE; else process.env.VIEWER_RESTART_STATE = previous;
    await app.stop(); await rm(dir, { recursive: true, force: true });
  }
});
