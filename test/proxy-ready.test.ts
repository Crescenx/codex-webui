import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { waitForProxy } from '../server/proxy-ready.ts';
import { loadWorkstationEnvironment } from '../server/proxy-ready.ts';
import { AppServer } from '../server/adapter.ts';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';

async function proxyFixture() {
  let status = 503;
  const requests: string[] = [];
  const server = createServer((req, res) => { requests.push(req.url || ''); res.writeHead(status).end(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return {
    env: { ...process.env, VIEWER_REQUIRE_PROXY: '1', HTTPS_PROXY: `http://127.0.0.1:${address.port}`, VIEWER_PROXY_CHECK_URL: 'http://127.0.0.1:1/probe', NO_PROXY: '*' }, requests,
    ready() { status = 204; },
    close() { return new Promise<void>(resolve => server.close(() => resolve())); },
  };
}

test('proxy readiness requires a successful request through the explicit proxy, ignoring NO_PROXY', async () => {
  const fixture = await proxyFixture();
  const controller = new AbortController();
  const reports: string[] = [];
  try {
    let finished = false;
    const waiting = waitForProxy(fixture.env, controller.signal, message => reports.push(message)).then(() => { finished = true; });
    while (!fixture.requests.length) await delay(10);
    assert.equal(finished, false, 'a listening proxy that returns 503 must not release startup');
    fixture.ready(); await waiting;
    assert.ok(fixture.requests.length >= 2);
    assert.ok(fixture.requests.every(url => url === fixture.env.VIEWER_PROXY_CHECK_URL));
    assert.match(reports.at(-1)!, /通过/);
  } finally { controller.abort(); await fixture.close(); }
});

test('native processes and forked workers wait for the proxy; stopping cancels a pending spawn', async () => {
  const fixture = await proxyFixture();
  const adapter = new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')], env: fixture.env });
  const cancelled = adapter.fork();
  const worker = adapter.fork();
  try {
    const starting = adapter.start();
    const pending = cancelled.start();
    while (fixture.requests.length < 2) await delay(10);
    assert.equal(adapter.child, undefined); assert.equal(cancelled.child, undefined);
    const rejoining = adapter.restart();
    await delay(50); assert.equal(fixture.requests.length, 2, 'restart joins the pending launch instead of starting another probe/spawn');
    cancelled.stop(); await assert.rejects(pending, /abort|stopped/i);
    fixture.ready(); await Promise.all([starting, rejoining]);
    assert.equal(((await adapter.call('model/list')).data as unknown[]).length, 2);
    await worker.start(); assert.ok(worker.child?.pid);
    assert.equal(((await worker.call('model/list')).data as unknown[]).length, 2);
  } finally { adapter.stop(); cancelled.stop(); worker.stop(); await fixture.close(); }
});

test('direct connections remain unchanged and invalid proxy configuration fails without waiting', async () => {
  await waitForProxy({});
  await assert.rejects(waitForProxy({ VIEWER_REQUIRE_PROXY: '1' }), /valid HTTPS_PROXY/);
  await assert.rejects(waitForProxy({ VIEWER_REQUIRE_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:7897', VIEWER_PROXY_CHECK_URL: 'http://example.com' }), /HTTPS/);
});

test('managed workstation environment survives process replacement and rejects unrelated executable settings', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'viewer-workstation-env-'));
  try {
    assert.deepEqual(await loadWorkstationEnvironment(dir), {});
    const env = { VIEWER_REQUIRE_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:7897', TMPDIR: '/scratch/tmp', TMP: '/scratch/tmp', WSL_DISTRO_NAME: 'Test Ubuntu' };
    await writeFile(dir + '/workstation.json', JSON.stringify({ env }));
    assert.deepEqual(await loadWorkstationEnvironment(dir), env);
    await writeFile(dir + '/workstation.json', JSON.stringify({ env: { ...env, NODE_OPTIONS: '--require untrusted.js' } }));
    await assert.rejects(loadWorkstationEnvironment(dir), /Invalid workstation environment/);
    await writeFile(dir + '/workstation.json', JSON.stringify({ env: { ...env, TMPDIR: 'relative' } }));
    await assert.rejects(loadWorkstationEnvironment(dir), /temporary directory/);
    await writeFile(dir + '/workstation.json', JSON.stringify({ env: { ...env, VIEWER_REQUIRE_PROXY: '0' } }));
    await assert.rejects(loadWorkstationEnvironment(dir), /explicitly require/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
