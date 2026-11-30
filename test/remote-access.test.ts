import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AppServer } from '../server/adapter.ts';
import { serve } from '../server/main.ts';
import { DownloadTickets, loadRemoteAccess, normalizeRemoteAccess } from '../server/remote-access.ts';

const publicOrigin = 'https://node-a.tail.test';
const viewerOrigin = 'https://viewer.pages.dev';
const login = 'Alice@example.com';
const config = { allowedTailscaleUsers: [login], allowedOrigins: [viewerOrigin] };
const emptyConfig = { allowedTailscaleUsers: [], allowedOrigins: [] };

test('remote access configuration validates both allowlists and the config file', async t => {
  assert.deepEqual(normalizeRemoteAccess({}), emptyConfig);
  assert.deepEqual(normalizeRemoteAccess({
    allowedTailscaleUsers: [login, login],
    allowedOrigins: [viewerOrigin, viewerOrigin + '/', 'http://127.0.0.1:5173', 'http://localhost'],
  }), { ...config, allowedOrigins: [viewerOrigin, 'http://127.0.0.1:5173', 'http://localhost'] });
  for (const invalid of [null, [], 'config', { unknown: [] }, { allowedOrigins: null }, { allowedTailscaleUsers: login }]) {
    assert.throws(() => normalizeRemoteAccess(invalid));
  }
  for (const user of ['', ' ', ' ' + login, login + ' ', 'x\ny', 'x\x7fy', 1]) {
    assert.throws(() => normalizeRemoteAccess({ allowedTailscaleUsers: [user] }));
  }
  for (const origin of ['*', 'https://*.pages.dev', 'https://%2A.pages.dev', viewerOrigin + '/app', viewerOrigin + '/a/..',
    viewerOrigin + '/?q=1', viewerOrigin + '/?', viewerOrigin + '/#', 'https://user@viewer.pages.dev', 'http://viewer.pages.dev', 'http://[::1]']) {
    assert.throws(() => normalizeRemoteAccess({ allowedOrigins: [origin] }), origin);
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), 'viewer-remote-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'remote-access.json');
  assert.deepEqual(await loadRemoteAccess(dir), emptyConfig);
  await writeFile(file, JSON.stringify(config));
  assert.deepEqual(await loadRemoteAccess(dir), config);
  assert.deepEqual(await loadRemoteAccess(dir, emptyConfig), emptyConfig);
  await writeFile(file, '{');
  await assert.rejects(loadRemoteAccess(dir), SyntaxError);
});

test('download tickets expire, consume once, evict oldest, and clear', () => {
  const tickets = new DownloadTickets(2, 100);
  const file = { kind: 'file', threadId: 't', target: 'report.zip' } as const;
  const attachment = { kind: 'attachment', attachmentId: 'a' } as const;
  const first = tickets.issue(file, 0);
  const second = tickets.issue(attachment, 1);
  const third = tickets.issue(file, 2);
  assert.match(first.ticket, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(first.expiresAt, 100);
  assert.equal(tickets.consume(first.ticket, 3), undefined);
  assert.equal(tickets.consume('invalid', 3), undefined);
  assert.deepEqual(tickets.consume(second.ticket, 3), attachment);
  assert.equal(tickets.consume(second.ticket, 4), undefined);
  assert.equal(tickets.consume(third.ticket, third.expiresAt), undefined);
  assert.equal(tickets.consume(third.ticket, 4), undefined);
  const live = tickets.issue(file, 201);
  const expired = tickets.issue(attachment, 100);
  const replacement = tickets.issue(attachment, 200);
  assert.equal(tickets.consume(expired.ticket, 200), undefined);
  assert.deepEqual(tickets.consume(live.ticket, 200), file);
  tickets.clear();
  assert.equal(tickets.consume(replacement.ticket, 200), undefined);
});

const host = new URL(publicOrigin).host;
const remoteHeaders = { host, origin: viewerOrigin, 'Tailscale-User-Login': login };

async function connect(origin: string, route: string, options: {
  headers?: Record<string, string>; method?: string; data?: Buffer | string; signal?: AbortSignal;
} = {}) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const req = request(new URL(route, origin), options, resolve);
    req.once('error', reject);
    req.end(options.data);
  });
}

test('public Viewer API authorizes Tailscale, enforces CORS, and streams one-time downloads', { timeout: 25_000 }, async t => {
  const dir = await mkdtemp('/tmp/viewer-remote-api-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const project = path.join(dir, 'project'), runtimeDir = path.join(project, 'run');
  await mkdir(project);
  const app = await serve({
    roots: [project], dataDir: path.join(dir, 'data'), runtimeDir, port: 0, publicOrigin, remoteAccess: config,
    adapter: new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] }),
  });
  t.after(() => app.stop());
  async function call(route: string, options?: Parameters<typeof connect>[2]) {
    const res = await connect(app.origin, route, options);
    const chunks: Buffer[] = [];
    for await (const chunk of res) chunks.push(chunk);
    return { status: res.statusCode, headers: res.headers, data: Buffer.concat(chunks) };
  }
  const post = (route: string, body: unknown, headers = remoteHeaders, client = '1') => call(route, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', ...(client ? { 'X-Viewer-Client': client } : {}) },
    data: JSON.stringify(body),
  });
  const preflight = await call('/api/threads', { method: 'OPTIONS', headers: { host, origin: viewerOrigin,
    'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type,x-viewer-client',
    'Access-Control-Request-Private-Network': 'true' } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers['access-control-allow-origin'], viewerOrigin);
  assert.equal(preflight.headers.vary, 'Origin');
  assert.equal(preflight.headers['access-control-allow-private-network'], 'true');
  assert.equal(preflight.headers['access-control-allow-methods'], 'GET, POST, PUT, DELETE, OPTIONS');
  assert.equal(preflight.headers['access-control-allow-headers'], 'Content-Type, X-Viewer-Client, Last-Event-ID');
  assert.equal(preflight.headers['access-control-max-age'], '600');
  assert.equal(preflight.headers['access-control-allow-credentials'], undefined);
  const denied = await call('/api/threads', { method: 'OPTIONS', headers: { host, origin: 'https://other.pages.dev' } });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers['access-control-allow-origin'], undefined);
  assert.equal((await call('/api/threads', { method: 'OPTIONS', headers: { host } })).status, 403);

  const metadata = await call('/api/host', { headers: remoteHeaders });
  assert.equal(metadata.status, 200);
  assert.equal(metadata.headers['set-cookie'], undefined);
  assert.equal(metadata.headers['access-control-allow-origin'], viewerOrigin);
  const self = JSON.parse(metadata.data.toString());
  assert.equal(self.origin, publicOrigin);
  assert.deepEqual(self.capabilities, { directAuth: true, downloadTickets: true });
  const snapshot = await call('/api/hosts', { headers: remoteHeaders });
  assert.equal(snapshot.status, 200);
  assert.deepEqual(JSON.parse(snapshot.data.toString()).hosts.find((h: { id: string }) => h.id === self.id), self);
  const unauthorized = await call('/api/host', { headers: { ...remoteHeaders, 'Tailscale-User-Login': login.toLowerCase() } });
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers['access-control-allow-origin'], viewerOrigin);
  assert.equal((await call('/api/host', { headers: { ...remoteHeaders, host: new URL(app.origin).host } })).status, 401);
  assert.equal((await call('/api/host', { headers: { ...remoteHeaders, host: 'wrong.tail.test' } })).status, 403);
  assert.equal((await call('/internal/context', { headers: remoteHeaders })).status, 403);

  const missingClient = await post('/api/threads', { cwd: project }, remoteHeaders, '');
  assert.equal(missingClient.status, 403);
  assert.equal(missingClient.headers['access-control-allow-origin'], viewerOrigin);
  assert.equal(JSON.parse(missingClient.data.toString()).error, '跨源写操作缺少客户端标识');
  const created = await post('/api/threads', { cwd: project });
  assert.equal(created.status, 200, created.data.toString());
  assert.equal(created.headers['set-cookie'], undefined);
  const threadId = JSON.parse(created.data.toString()).thread.id;
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO/aJxkAAAAASUVORK5CYII=', 'base64');
  const contents = Buffer.from([80, 75, 3, 4, 0, 255]);
  await Promise.all([writeFile(path.join(project, 'pixel.png'), png), writeFile(path.join(project, 'bundle.zip'), contents),
    writeFile(path.join(project, '.secret'), 'private'), writeFile(path.join(dir, 'outside.zip'), 'unshared')]);
  const image = await call('/api/files/image?' + new URLSearchParams({ threadId, target: 'pixel.png' }), { headers: remoteHeaders });
  assert.equal(image.status, 200);
  assert.deepEqual(image.data, png);
  assert.equal(image.headers['access-control-allow-origin'], viewerOrigin);
  assert.equal(image.headers['cross-origin-resource-policy'], 'cross-origin');

  const issued = await post('/api/files/download-ticket', { threadId, target: 'bundle.zip' });
  assert.equal(issued.status, 200, issued.data.toString());
  const file = JSON.parse(issued.data.toString());
  assert.match(file.ticket, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(file.expiresAt > Date.now());
  assert.equal(file.url, '/api/files/download?ticket=' + file.ticket);
  const download = await call(file.url + '&threadId=ignored&target=ignored', { headers: { host } });
  assert.equal(download.status, 200);
  assert.deepEqual(download.data, contents);
  assert.equal(download.headers['set-cookie'], undefined);
  assert.equal((await call(file.url, { headers: remoteHeaders })).status, 401);
  for (const target of ['.secret', '../outside.zip', 'run/peer.json']) {
    assert.equal((await post('/api/files/download-ticket', { threadId, target })).status, 403, target);
  }
  assert.equal((await post('/api/files/download-ticket', {})).status, 400);
  assert.equal((await post('/api/files/download-ticket', { threadId, target: 'bundle.zip' }, { ...remoteHeaders, 'Tailscale-User-Login': 'other' })).status, 401);

  const upload = await call('/api/attachments?name=image.png', { method: 'POST', data: png,
    headers: { ...remoteHeaders, 'Content-Type': 'image/png', 'X-Viewer-Client': '1' } });
  assert.equal(upload.status, 200);
  const attachmentId = JSON.parse(upload.data.toString()).id;
  async function ticketForAttachment() {
    const result = await post('/api/files/download-ticket', { attachmentId });
    assert.equal(result.status, 200);
    return JSON.parse(result.data.toString());
  }
  const attachment = await ticketForAttachment();
  assert.equal(attachment.url, '/api/attachments/' + attachmentId + '?ticket=' + attachment.ticket);
  const attached = await call(attachment.url, { headers: { host } });
  assert.equal(attached.status, 200);
  assert.deepEqual(attached.data, png);
  assert.equal((await call(attachment.url, { headers: { host } })).status, 401);
  const mismatch = await ticketForAttachment();
  assert.equal((await call('/api/attachments/other?ticket=' + mismatch.ticket, { headers: { host } })).status, 403);
  assert.equal((await call(mismatch.url, { headers: { host } })).status, 401);
  const replaced = JSON.parse((await post('/api/files/download-ticket', { threadId, target: 'bundle.zip' })).data.toString());
  await unlink(path.join(project, 'bundle.zip'));
  await symlink(path.join(dir, 'outside.zip'), path.join(project, 'bundle.zip'));
  assert.equal((await call(replaced.url, { headers: { host } })).status, 403);

  const events = await connect(app.origin, '/api/events', { headers: remoteHeaders, signal: AbortSignal.timeout(20_000) });
  try {
    assert.equal(events.statusCode, 200);
    assert.equal(events.headers['access-control-allow-origin'], viewerOrigin);
    assert.equal(events.headers['set-cookie'], undefined);
    let frames = '';
    for await (const chunk of events) {
      frames += chunk.toString();
      if (frames.includes(': heartbeat\n\n')) break;
    }
    assert.match(frames, /viewer\/resync/);
    assert.match(frames, /: heartbeat\n\n/);
  } finally {
    events.destroy();
  }
});
