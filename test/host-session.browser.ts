import { test, expect } from '@playwright/test';
import { createServer, request } from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import type { Socket } from 'node:net';
import { serve } from '../server/main.ts';
import { AppServer } from '../server/adapter.ts';

test('offline peers stay idle and reconnect from the sidebar without consuming browser sessions', async ({ page, context }, info) => {
  const dir = await mkdtemp('/tmp/viewer-peer-session-ui-'), project = dir + '/project';
  await Promise.all([mkdir(project), mkdir(dir + '/a'), mkdir(dir + '/b')]);
  await writeFile(dir + '/b/hosts.json', JSON.stringify({ id: 'host-b', name: 'Computer B', peers: [] }));
  const makeAdapter = () => new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] });
  const staticDir = process.env.VIEWER_TEST_STATIC_DIR ? path.resolve(process.env.VIEWER_TEST_STATIC_DIR) : undefined;
  const remote = await serve({ roots: [project], dataDir: dir + '/b', runtimeDir: dir + '/run-b', port: 0, adapter: makeAdapter(), staticDir });
  const sockets = new Set<Socket>();
  let online = false, reconnects = 0, missingMetadata = 0, socketErrors = 0, peerBootstrapGETs = 0;
  const proxy = createServer((req, res) => {
    if (req.url?.startsWith('/?token=')) peerBootstrapGETs++;
    if (req.url === '/api/host' && !online) {
      missingMetadata++;
      if (missingMetadata % 6 === 0) { socketErrors++; req.socket.destroy(); return; }
      res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'old peer has no metadata endpoint yet' })); return;
    }
    const upstream = request(new URL(req.url || '/', remote.origin), { method: req.method, headers: req.headers }, incoming => {
      res.writeHead(incoming.statusCode || 502, incoming.headers); incoming.pipe(res);
    });
    upstream.once('error', () => { if (!res.headersSent) { res.writeHead(502); res.end(); } else res.destroy(); });
    req.once('aborted', () => upstream.destroy()); res.once('close', () => { if (!res.writableEnded) upstream.destroy(); }); req.pipe(upstream);
  });
  proxy.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const proxyOrigin = 'http://127.0.0.1:' + (proxy.address() as { port: number }).port;
  let local: Awaited<ReturnType<typeof serve>> | undefined;
  try {
    await page.setViewportSize({ width: 1440, height: 1000 }); await page.goto(remote.launchUrl);
    const created = await page.request.post(remote.origin + '/api/threads', { headers: { origin: remote.origin }, data: { cwd: project } });
    const { thread } = await created.json(); await page.goto(remote.origin + '/#' + thread.id);
    await expect(page.locator('#send')).toBeEnabled(); await page.locator('#prompt').fill('original browser draft survives peer reconnects');
    const cookieName = 'viewer_' + new URL(remote.origin).port;
    const originalCookie = (await context.cookies(remote.origin)).find(cookie => cookie.name === cookieName)!.value;
    await writeFile(dir + '/a/hosts.json', JSON.stringify({ id: 'host-a', name: 'Computer A', peers: [{ id: 'host-b', name: 'Computer B', ssh: 'test-host-b', port: Number(new URL(remote.origin).port), runtimeDir: dir + '/run-b' }] }));
    local = await serve({ roots: [project], dataDir: dir + '/a', runtimeDir: dir + '/run-a', port: 0, adapter: makeAdapter(), staticDir,
      hostTransport: async () => {
        reconnects++;
        return { origin: proxyOrigin, credentials: async () => JSON.parse(await readFile(dir + '/run-b/peer.json', 'utf8')), close() {} };
      },
    });
    const controller = await context.newPage();
    let eventRequests = 0;
    controller.on('request', req => { if (req.url().endsWith('/api/hosts/host-b/events')) eventRequests++; });
    await controller.goto(local.launchUrl);
    const reconnect = controller.getByRole('button', { name: '重连 Computer B' });
    await expect(reconnect).toBeVisible();
    const initialConnections = reconnects;
    await delay(4200);
    expect(eventRequests).toBe(1); expect(reconnects).toBe(initialConnections);
    const remoteWatchdogs = local.origin + '/api/hosts/host-b/watchdogs';
    for (let i = 0; i < 36; i++) {
      const response = await controller.request.get(remoteWatchdogs);
      expect(response.status()).toBe(503);
      await response.dispose();
    }
    online = true;
    await reconnect.click();
    await expect(controller.locator('.project[data-host-id="host-b"] .thread')).toHaveCount(1);
    await expect(reconnect).toHaveCount(0);
    expect(eventRequests).toBe(2);
    const remoteReadStatus = (await controller.request.get(remoteWatchdogs)).status();
    const hosts = await (await controller.request.get(local.origin + '/api/hosts')).json();
    const originalCookieSurvived = (await context.cookies(remote.origin)).find(cookie => cookie.name === cookieName)!.value === originalCookie;
    await writeFile(info.outputPath('peer-session-reconnect.json'), JSON.stringify({ initialConnections, reconnects, missingMetadata, socketErrors, eventRequests, peerBootstrapGETs, originalCookieSurvived, remoteReadStatus, hosts }, null, 2));
    expect(remoteReadStatus).toBe(200);
    expect(missingMetadata).toBe(initialConnections + 36); expect(socketErrors).toBe(6);
    expect(peerBootstrapGETs).toBe(0);
    expect(originalCookieSurvived).toBe(true);
    expect((await page.request.get(remote.origin + '/api/watchdogs')).status()).toBe(200);
    await expect(page.locator('#connection')).toHaveText('已连接');
    await expect(page.locator('#prompt')).toHaveValue('original browser draft survives peer reconnects');
    await controller.close();
  } finally {
    await local?.stop(); for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => proxy.close(() => resolve()));
    await remote.stop(); await rm(dir, { recursive: true, force: true });
  }
});
