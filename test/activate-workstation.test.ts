import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { activateWorkstation } from '../scripts/activate-workstation.ts';
import timers from 'node:timers/promises';
import { syncBuiltinESMExports } from 'node:module';

test('activation respects an explicit busy rejection, requests one accepted restart and retains old assets', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'viewer-activation-'));
  let attempts = 0, accepted = 0, logins = 0;
  const token = 'p'.repeat(43);
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/?token=')) { logins++; res.writeHead(303, { location: '/', 'set-cookie': 'viewer=' + 's'.repeat(43) + '; Path=/' }).end(); return; }
    assert.equal(req.headers.authorization, 'Bearer ' + token);
    if (req.url === '/api/restart') {
      assert.equal(req.method, 'POST'); assert.equal(req.headers.origin, origin);
      attempts++; if (attempts === 1) res.writeHead(409).end('{"error":"busy"}');
      else { accepted++; res.end('{"ok":true}'); }
      return;
    }
    res.end(JSON.stringify({ id: 'host-a', protocolVersion: 1 }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as {port:number}).port}`;
  try {
    await mkdir(dir + '/assets'); await mkdir(dir + '/dist'); await mkdir(dir + '/run');
    await writeFile(dir + '/assets/index.html', 'new index'); await writeFile(dir + '/assets/new.js', 'new');
    await writeFile(dir + '/dist/old.js', 'old'); await writeFile(dir + '/dist/index.html', 'old index');
    await writeFile(dir + '/run/url', origin + '/?token=' + 'a'.repeat(43));
    await writeFile(dir + '/run/peer.json', JSON.stringify({ id: 'host-a', protocolVersion: 1, origin, token }), { mode: 0o600 });
    await activateWorkstation({ assets: dir + '/assets', destination: dir + '/dist', runtimeDir: dir + '/run', statusFile: dir + '/status.json' });
    assert.equal(attempts, 2); assert.equal(accepted, 1);
    assert.equal(logins, 0);
    assert.equal(await readFile(dir + '/dist/index.html', 'utf8'), 'new index');
    assert.equal(await readFile(dir + '/dist/old.js', 'utf8'), 'old');
    assert.equal(JSON.parse(await readFile(dir + '/status.json', 'utf8')).phase, 'complete');
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(dir, { recursive: true, force: true }); }
});

test('an unknown restart result is never replayed and leaves served assets unchanged', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'viewer-activation-unknown-'));
  let writes = 0;
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/?token=')) { res.writeHead(303, { location: '/', 'set-cookie': 'viewer=' + 's'.repeat(43) }).end(); }
    else { writes++; res.destroy(); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await mkdir(dir + '/assets'); await mkdir(dir + '/dist'); await mkdir(dir + '/run');
    await writeFile(dir + '/assets/index.html', 'new'); await writeFile(dir + '/dist/index.html', 'old');
    await writeFile(dir + '/run/url', `http://127.0.0.1:${(server.address() as {port:number}).port}/?token=` + 'a'.repeat(43));
    await writeFile(dir + '/run/peer.json', JSON.stringify({ id: 'host-a', protocolVersion: 1, origin: `http://127.0.0.1:${(server.address() as {port:number}).port}`, token: 'p'.repeat(43) }), { mode: 0o600 });
    await assert.rejects(activateWorkstation({ assets: dir + '/assets', destination: dir + '/dist', runtimeDir: dir + '/run', statusFile: dir + '/status.json' }));
    assert.equal(writes, 1); assert.equal(await readFile(dir + '/dist/index.html', 'utf8'), 'old');
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(dir, { recursive: true, force: true }); }
});

for (const reuse of [true, false]) test(`legacy busy polling ${reuse ? 'reuses an existing cookie' : 'allocates only its one migration session'} and switches to peer authentication`, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'viewer-activation-cached-'));
  const origin = 'http://127.0.0.1:8787', cookie = 'viewer=' + 's'.repeat(43), token = 'p'.repeat(43);
  let attempts = 0, accepted = 0, logins = 0, reads = 0;
  try {
    await mkdir(dir + '/assets'); await mkdir(dir + '/dist'); await mkdir(dir + '/run');
    await writeFile(dir + '/assets/index.html', 'new'); await writeFile(dir + '/dist/index.html', 'old');
    await writeFile(dir + '/run/url', origin + '/?token=' + 'a'.repeat(43));
    t.mock.method(globalThis, 'fetch', async (target: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(target)), headers = new Headers(init?.headers);
      if (url.searchParams.has('token')) {
        logins++;
        assert.equal(reuse, false, 'an existing migration cookie must be reused');
        return new Response(null, { status: 303, headers: { location: '/', 'set-cookie': cookie + '; Path=/' } });
      }
      if (url.pathname === '/api/restart') {
        assert.equal(headers.get('cookie'), cookie); attempts++;
        if (attempts <= 40) return Response.json({ error: 'busy' }, { status: 409 });
        accepted++;
        await writeFile(dir + '/run/peer.json', JSON.stringify({ id: 'host-a', protocolVersion: 1, origin, token }), { mode: 0o600 });
        return Response.json({ ok: true });
      }
      assert.equal(url.pathname, '/api/host'); assert.equal(headers.get('authorization'), 'Bearer ' + token); reads++;
      return Response.json({ id: 'host-a', protocolVersion: 1 });
    });
    t.mock.method(timers, 'setTimeout', async () => {}); syncBuiltinESMExports();
    await activateWorkstation({ assets: dir + '/assets', destination: dir + '/dist', runtimeDir: dir + '/run', statusFile: dir + '/status.json', legacyCookie: reuse ? cookie : undefined });
    assert.equal(attempts, 41); assert.equal(accepted, 1); assert.equal(logins, reuse ? 0 : 1); assert.equal(reads, 1);
    assert.equal(await readFile(dir + '/dist/index.html', 'utf8'), 'new');
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await rm(dir, { recursive: true, force: true }); }
});

test('a known peer authentication rejection rereads credentials without a browser login or unknown write replay', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'viewer-activation-rotate-'));
  const origin = 'http://127.0.0.1:8787';
  const credentials = { id: 'host-a', protocolVersion: 1, origin, token: 'a'.repeat(43) };
  let attempts = 0, accepted = 0, logins = 0;
  try {
    await mkdir(dir + '/assets'); await mkdir(dir + '/dist'); await mkdir(dir + '/run');
    await writeFile(dir + '/assets/index.html', 'new');
    await writeFile(dir + '/run/peer.json', JSON.stringify(credentials), { mode: 0o600 });
    t.mock.method(globalThis, 'fetch', async (target: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(target)), headers = new Headers(init?.headers);
      if (url.searchParams.has('token')) { logins++; throw Error('Peer authentication cannot allocate browser sessions'); }
      if (url.pathname === '/api/restart') {
        attempts++;
        if (attempts === 1) {
          assert.equal(headers.get('authorization'), 'Bearer ' + 'a'.repeat(43));
          credentials.token = 'b'.repeat(43);
          await writeFile(dir + '/run/peer.json', JSON.stringify(credentials), { mode: 0o600 });
          return Response.json({ error: 'expired' }, { status: 401 });
        }
        accepted++;
      }
      assert.equal(headers.get('authorization'), 'Bearer ' + credentials.token);
      return Response.json(url.pathname === '/api/restart' ? { ok: true } : { id: 'host-a', protocolVersion: 1 });
    });
    t.mock.method(timers, 'setTimeout', async () => {}); syncBuiltinESMExports();
    await activateWorkstation({ assets: dir + '/assets', destination: dir + '/dist', runtimeDir: dir + '/run', statusFile: dir + '/status.json' });
    assert.equal(attempts, 2); assert.equal(accepted, 1); assert.equal(logins, 0);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await rm(dir, { recursive: true, force: true }); }
});
