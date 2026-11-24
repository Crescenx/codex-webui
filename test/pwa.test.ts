import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { serve } from '../server/main.ts';
import { AppServer } from '../server/adapter.ts';

test('mobile install manifest has a stable identity, token-free start URL and correctly sized icons', async () => {
  const text = await readFile('public/manifest.webmanifest', 'utf8'), manifest = JSON.parse(text);
  assert.equal(manifest.id, '/mobile'); assert.equal(manifest.start_url, '/?ui=mobile');
  assert.equal(manifest.scope, '/'); assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.name, 'Codex Viewer'); assert.equal(manifest.short_name, 'Viewer');
  assert.equal(manifest.theme_color, '#1b1917'); assert.equal(manifest.background_color, '#1b1917');
  assert.doesNotMatch(text, /token|credential|session|https?:\/\//i);
  assert.deepEqual(manifest.icons.map((icon: { sizes: string }) => icon.sizes), ['192x192', '512x512']);
  for (const icon of manifest.icons) {
    const data = await readFile(path.join('public', icon.src));
    assert.equal(data.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    const size = Number(icon.sizes.split('x')[0]);
    assert.equal(data.readUInt32BE(16), size); assert.equal(data.readUInt32BE(20), size);
    assert.equal(icon.type, 'image/png'); assert.match(icon.purpose, /\bany\b/);
  }
  const html = await readFile('index.html', 'utf8');
  assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest">/);
  assert.match(html, /<meta name="theme-color" content="#1b1917">/);
});

test('install branding is public without allocating or renewing sessions while application resources stay protected', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'viewer-pwa-'));
  const app = await serve({ roots: [dir], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0, publicOrigin: 'https://phone.tail.test', staticDir: path.resolve('public'), adapter: new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] }) });
  const call = (route: string, headers: Record<string, string> = {}) => new Promise<{ status: number; headers: IncomingHttpHeaders; data: Buffer }>((resolve, reject) => {
    const req = request(new URL(route, app.origin), { headers }, res => {
      const chunks: Buffer[] = []; res.on('data', chunk => chunks.push(chunk)); res.once('error', reject);
      res.once('end', () => resolve({ status: res.statusCode!, headers: res.headers, data: Buffer.concat(chunks) }));
    });
    req.once('error', reject); req.end();
  });
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  try {
    const assets = ['/manifest.webmanifest', '/assets/pwa-192.png', '/assets/pwa-512.png'];
    for (const host of [new URL(app.origin).host, 'phone.tail.test']) for (const asset of assets) {
      const response = await call(asset, { host });
      assert.equal(response.status, 200, asset); assert.equal(response.headers['set-cookie'], undefined);
      assert.equal(response.headers['content-type'], asset.endsWith('.png') ? 'image/png' : 'application/manifest+json');
      assert.deepEqual(response.data, await readFile(path.join('public', asset)));
    }
    for (const protectedPath of ['/', '/?ui=mobile', '/api/hosts', '/api/events', '/assets/private-12345678.js', '/assets/pwa-256.png']) {
      assert.equal((await call(protectedPath)).status, 401, protectedPath);
    }
    assert.equal((await call('/manifest.webmanifest', { host: 'other.tail.test' })).status, 403);
    assert.equal((await call('/manifest.webmanifest', { host: 'phone.tail.test', origin: 'https://other.tail.test' })).status, 403);
    const login = await call(new URL(app.launchUrl).search), cookie = login.headers['set-cookie']![0].split(';')[0];
    now += 23 * 3600_000;
    for (const asset of assets) assert.equal((await call(asset, { cookie })).headers['set-cookie'], undefined);
    now += 2 * 3600_000;
    assert.equal((await call('/api/watchdogs', { cookie })).status, 401, 'branding reads must not extend the browser session');
  } finally { t.mock.restoreAll(); await app.stop(); await rm(dir, { recursive: true, force: true }); }
});
