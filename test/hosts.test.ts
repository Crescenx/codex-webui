import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { serve } from '../server/main.ts';
import { AppServer } from '../server/adapter.ts';
import { hostRoute, loadHosts } from '../server/hosts.ts';
import type { HostTransport } from '../server/hosts.ts';
import type { HostsSnapshot } from '../shared/hosts.ts';
import { peerCredentialsFrom } from '../shared/hosts.ts';
import { VaultAssistant } from '../server/vault.ts';
import { createHash } from 'node:crypto';

const fake = () => new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] });
const login = async (url: string) => (await fetch(url, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0];

async function pair(t: TestContext, restart?: (state: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'viewer-hosts-'));
  const remoteCodex = fake();
  const remote = await serve({ roots: [dir], dataDir: dir + '/b-data', runtimeDir: dir + '/b-run', port: 0, adapter: remoteCodex });
  const remoteCookie = await login(remote.launchUrl);
  const self = await loadHosts(dir + '/b-data');
  await mkdir(dir + '/a-data');
  await writeFile(dir + '/a-data/hosts.json', JSON.stringify({ id: 'host-a', name: 'Computer A', peers: [{ id: self.id, name: 'Computer B', ssh: 'computer-b', port: Number(new URL(remote.origin).port), runtimeDir: dir + '/b-run' }] }));
  let connections = 0, disconnected: (() => void) | undefined;
  const transport: HostTransport = async () => { connections++; return { origin: remote.origin, credentials: async () => peerCredentialsFrom(JSON.parse(await readFile(dir + '/b-run/peer.json', 'utf8'))), close() {}, onClose(callback) { disconnected = callback; } }; };
  const local = await serve({ roots: [dir], dataDir: dir + '/a-data', runtimeDir: dir + '/a-run', port: 0, adapter: fake(), hostTransport: transport, restart });
  const cookie = await login(local.launchUrl);
  t.after(async () => { await local.stop(); await remote.stop(); await rm(dir, { recursive: true, force: true }); });
  const call = (route: string, data?: unknown, headers?: Record<string, string>) => fetch(local.origin + route, { method: data === undefined ? 'GET' : 'POST', headers: { cookie, origin: local.origin, 'content-type': 'application/json', ...headers }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
  return { dir, local, remote, remoteCodex, cookie, remoteCookie, peer: self.id, call, connections: () => connections, disconnect: () => disconnected?.(), prefix: '/api/hosts/' + self.id };
}

test('host identity persists; peer configuration and proxy path validation reject ambiguous targets', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'viewer-identity-'));
  try {
    const first = await loadHosts(dir);
    assert.deepEqual(await loadHosts(dir), first);
    assert.deepEqual(first.peers, []);
    assert.deepEqual(hostRoute('/api/hosts/b/files/preview?target=%2Ftmp%2Fa'), { id: 'b', target: '/api/files/preview?target=%2Ftmp%2Fa' });
    for (const target of ['hosts/c/events', '%68osts/c/events', 'host', 'internal/context', 'vault/pair', '../threads', '%2e%2e/threads', '%252e%252e/threads', 'files%2fopen', 'files%5copen', 'files%00open', '%ZZ', '']) {
      assert.throws(() => hostRoute('/api/hosts/b/' + target), target);
    }
    for (const peer of [{ id: first.id }, { id: 'b', ssh: '-oProxyCommand=bad' }, { id: 'b', port: 0 }, { id: 'b', runtimeDir: '/tmp\ncommand' }]) {
      await writeFile(dir + '/hosts.json', JSON.stringify({ ...first, peers: [Object.assign({ id: 'b', name: 'B', ssh: 'host-b', port: 8788, runtimeDir: '/run/user/1000/codex-viewer-1000' }, peer)] }));
      await assert.rejects(loadHosts(dir), /Invalid/);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('failed credential publication removes stale private credentials and the readiness URL', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'viewer-peer-publication-'));
  try {
    await mkdir(dir + '/run');
    await writeFile(dir + '/run/peer.json', JSON.stringify({ id: 'stale', protocolVersion: 1, origin: 'http://127.0.0.1:8788', token: 'x'.repeat(43) }));
    await mkdir(dir + '/run/peer.json.' + process.pid + '.tmp');
    await assert.rejects(serve({ roots: [dir], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0, adapter: fake() }), /EISDIR/);
    await assert.rejects(readFile(dir + '/run/peer.json'), /ENOENT/);
    await assert.rejects(readFile(dir + '/run/url'), /ENOENT/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('two real Viewer instances isolate cookies and route identical thread IDs, files and approvals to their owner', async t => {
  const p = await pair(t), { call, local, remote } = p;
  const localName = `viewer_${new URL(local.origin).port}`;
  assert.ok(p.cookie.startsWith(localName + '='));
  assert.ok(p.remoteCookie.startsWith(`viewer_${new URL(remote.origin).port}=`));
  assert.equal((await fetch(local.origin + '/api/hosts')).status, 401);
  assert.equal((await fetch(local.origin + '/api/hosts', { headers: { cookie: p.remoteCookie } })).status, 401);
  const legacy = 'viewer=' + p.cookie.split('=')[1];
  const migrated = await call('/api/hosts', undefined, { cookie: legacy });
  assert.equal(migrated.status, 200); assert.ok(migrated.headers.get('set-cookie')?.startsWith(p.cookie + ';'));
  assert.equal((await call('/api/hosts', undefined, { cookie: `${localName}=invalid; ${legacy}` })).status, 401);
  assert.equal((await call('/api/hosts', undefined, { cookie: `${localName}=; ${legacy}` })).status, 401);
  for (const cookie of [`viewer=legacy; ${p.remoteCookie}; ${p.cookie}`, `${p.cookie}; viewer=legacy; ${p.remoteCookie}`]) assert.equal((await call('/api/hosts', undefined, { cookie })).status, 200);
  assert.equal((await call('/api/hosts/unknown/threads')).status, 404);
  assert.equal((await call(p.prefix + '/hosts/unknown/threads')).status, 403);
  assert.equal((await call(p.prefix + '/threads', {}, { origin: 'http://evil.example' })).status, 403);
  const observed: { cookie?: string; host?: string; origin?: string; auth?: string }[] = [];
  remote.server.on('request', req => { if (req.url === '/api/threads') observed.push({ cookie: req.headers.cookie, host: req.headers.host, origin: req.headers.origin, auth: req.headers.authorization }); });
  const a = await (await call('/api/threads', { cwd: p.dir })).json();
  const response = await call(p.prefix + '/threads', { cwd: p.dir });
  assert.equal(response.status, 200, await response.clone().text());
  assert.ok(response.headers.get('set-cookie')?.startsWith(localName + '='));
  const b = await response.json(); assert.equal(a.thread.id, b.thread.id, 'native IDs are scoped by their store, not rewritten');
  await call(p.prefix + '/threads/' + b.thread.id + '/name', { name: 'Remote only' });
  assert.equal((await (await call(p.prefix + '/threads/' + b.thread.id)).json()).thread.name, 'Remote only');
  assert.notEqual((await (await call('/api/threads/' + a.thread.id)).json()).thread.name, 'Remote only');
  const credentials = peerCredentialsFrom(JSON.parse(await readFile(p.dir + '/b-run/peer.json', 'utf8')));
  assert.ok(observed.every(v => v.host === new URL(remote.origin).host && v.origin === remote.origin && v.cookie === undefined && v.auth === 'Bearer ' + credentials.token));
  const snapshot = await (await call('/api/hosts')).json() as HostsSnapshot;
  assert.equal(snapshot.localId, 'host-a'); assert.equal(snapshot.hosts.find(h => h.id === p.peer)?.online, true); assert.equal(p.connections(), 1);
  assert.ok(!JSON.stringify(snapshot).includes('computer-b'), 'SSH configuration stays server-side');
  assert.ok(!JSON.stringify(snapshot).includes(credentials.token));
  const bytes = Buffer.from([0, 5, 9, 255]);
  const upload = await fetch(local.origin + p.prefix + '/attachments?name=data.bin', { method: 'POST', headers: { cookie: p.cookie, origin: local.origin, 'content-type': 'application/octet-stream' }, body: bytes });
  assert.equal(upload.status, 200, await upload.clone().text()); const attachment = await upload.json();
  const download = await call(p.prefix + '/attachments/' + attachment.id);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
  assert.equal((await call('/api/attachments/' + attachment.id)).status, 404);
  p.remoteCodex.emit('request', { id: 'approval', method: 'item/commandExecution/requestApproval', params: { threadId: b.thread.id, turnId: 'turn', command: 'pwd' } });
  const pending = (await (await call(p.prefix + '/threads/' + b.thread.id)).json()).requests;
  assert.equal(pending.length, 1);
  assert.equal((await call('/api/requests/' + pending[0].id, { decision: 'accept' })).status, 409);
  assert.equal((await call(p.prefix + '/requests/' + pending[0].id, { decision: 'accept' })).status, 200);
  assert.equal((await call(p.prefix + '/requests/' + pending[0].id, { decision: 'accept' })).status, 409);
  const v = new VaultAssistant(p.dir + '/a-data');
  v.db.prepare('INSERT INTO vaults VALUES(?,?,?,?,?)').run('v', 'test', p.dir, 'D:\\test', createHash('sha256').update('plugin-token').digest('hex')); v.close();
  for (const endpoint of ['/api/hosts', '/api/host', p.prefix + '/threads']) assert.equal((await fetch(local.origin + endpoint, { headers: { Authorization: 'Bearer plugin-token' } })).status, 403);
});

async function frame(reader: ReadableStreamDefaultReader<Uint8Array>, includes = 'data:') {
  let text = ''; while (!text.includes(includes)) { const part = await reader.read(); assert.equal(part.done, false); text += new TextDecoder().decode(part.value); } return text;
}
test('gateway streams SSE, replays the host event cursor and closes its upstream on cancellation', async t => {
  const p = await pair(t);
  const b = await (await p.call(p.prefix + '/threads', { cwd: p.dir })).json();
  const streams: IncomingMessage[] = [];
  p.remote.server.on('request', req => { if (req.url === '/api/events') streams.push(req); });
  const response = await p.call(p.prefix + '/events'), reader = response.body!.getReader();
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  const first = await frame(reader); const cursor = /^id: (.+)$/m.exec(first)![1];
  await reader.cancel();
  p.remote.adapter.emit('notice', { method: 'thread/name/updated', params: { threadId: b.thread.id, threadName: 'SSE replay' } });
  const replay = await p.call(p.prefix + '/events', undefined, { 'Last-Event-ID': cursor });
  const replayReader = replay.body!.getReader();
  const text = await frame(replayReader, 'SSE replay');
  assert.ok(text.includes(b.thread.id)); assert.ok(!text.includes('viewer/resync'));
  await replayReader.cancel();
  for (let i = 0; i < 100 && streams.some(s => !s.destroyed); i++) await delay(5);
  assert.ok(streams.every(s => s.destroyed));
});

test('an upstream disconnect after accepting a write never replays it', async t => {
  const p = await pair(t); let socket: Socket | undefined, writes = 0;
  p.remote.server.on('request', req => { if (req.url === '/api/threads' && req.method === 'POST') socket = req.socket; });
  const original = p.remote.adapter.call.bind(p.remote.adapter);
  p.remote.adapter.call = async (method, params) => {
    const result = await original(method, params);
    if (method === 'thread/start') { writes++; socket!.destroy(); }
    return result;
  };
  const response = await p.call(p.prefix + '/threads', { cwd: p.dir });
  assert.equal(response.status, 502); assert.match((await response.json()).error, /结果未知/);
  assert.equal(writes, 1);
  assert.equal(((await original('thread/list')).data as unknown[]).length, 1);
});

test('a disconnected peer stays offline until accessed and never replays requests', async t => {
  const p = await pair(t);
  let reads = 0;
  p.remote.server.on('request', req => { if (req.method === 'GET' && req.url === '/api/threads') reads++; });
  assert.equal((await p.call(p.prefix + '/threads')).status, 200);
  assert.equal(p.connections(), 1);
  p.disconnect();
  await delay(2200);
  const { hosts } = await (await p.call('/api/hosts')).json() as HostsSnapshot;
  const peer = hosts.find(h => h.id === p.peer);
  assert.equal(peer?.online, false);
  assert.equal(peer?.error, '远端连接不可用；请检查 SSH、Viewer 服务与机器身份');
  assert.equal(p.connections(), 1);
  assert.equal(reads, 1);
  assert.equal((await p.call(p.prefix + '/threads')).status, 200);
  assert.equal(p.connections(), 2);
  assert.equal(reads, 2);
});

test('repeated peer reconnects never consume or evict browser sessions', async t => {
  const p = await pair(t);
  let browserLogins = 0, peerCookies = 0;
  p.remote.server.on('request', (req, res) => {
    if (req.url?.startsWith('/?token=')) browserLogins++;
    if (req.url?.startsWith('/api/') && req.headers.authorization) res.once('finish', () => { if (res.getHeader('set-cookie')) peerCookies++; });
  });
  for (let i = 0; i < 40; i++) {
    assert.equal((await p.call(p.prefix + '/threads')).status, 200);
    p.disconnect();
  }
  const browser = await fetch(p.remote.origin + '/api/host', { headers: { cookie: p.remoteCookie } });
  assert.equal(browser.status, 200, `original browser session must survive 40 peer reconnects; peer browser logins=${browserLogins}`);
  assert.equal(browserLogins, 0); assert.equal(peerCookies, 0);
});

test('failed peer metadata and missing private credentials never fall back to browser login', async t => {
  const p = await pair(t), file = p.dir + '/b-run/peer.json';
  const credentials = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, JSON.stringify({ ...credentials, protocolVersion: 2 }));
  let browserLogins = 0, peerCookies = 0;
  p.remote.server.on('request', (req, res) => {
    if (req.url?.startsWith('/?token=')) browserLogins++;
    if (req.headers.authorization) res.once('finish', () => { if (res.getHeader('set-cookie')) peerCookies++; });
  });
  for (let i = 0; i < 40; i++) { p.disconnect(); assert.equal((await p.call(p.prefix + '/threads')).status, 503); }
  await rm(file);
  for (let i = 0; i < 40; i++) { p.disconnect(); assert.equal((await p.call(p.prefix + '/threads')).status, 503); }
  assert.equal((await fetch(p.remote.origin + '/api/host', { headers: { cookie: p.remoteCookie } })).status, 200);
  assert.equal(browserLogins, 0); assert.equal(peerCookies, 0);
});

test('remote SSE and a slow failing watchdog read permit local restart, while an in-flight write blocks it', async t => {
  let restarted = false;
  const p = await pair(t, async () => { restarted = true; });
  const response = await p.call(p.prefix + '/events'), reader = response.body!.getReader();
  await frame(reader);
  let accepted: () => void = () => {}, release: () => void = () => {};
  const reached = new Promise<void>(resolve => { accepted = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const original = p.remote.adapter.call.bind(p.remote.adapter);
  p.remote.adapter.call = async (method, params) => { if (method === 'thread/start') { accepted(); await held; } return original(method, params); };
  const [handler] = p.remote.server.listeners('request') as ((req: IncomingMessage, res: ServerResponse) => void)[];
  let acceptRead!: () => void, releaseRead!: () => void;
  const readReached = new Promise<void>(resolve => { acceptRead = resolve; });
  const readHeld = new Promise<void>(resolve => { releaseRead = resolve; });
  p.remote.server.removeListener('request', handler);
  p.remote.server.on('request', (req, res) => {
    if (req.method !== 'GET' || req.url !== '/api/watchdogs') { handler.call(p.remote.server, req, res); return; }
    acceptRead();
    void readHeld.then(() => { res.writeHead(503); res.end(); });
  });
  const read = p.call(p.prefix + '/watchdogs');
  try {
    await readReached;
    const write = p.call(p.prefix + '/threads', { cwd: p.dir });
    await reached;
    const blocked = await p.call('/api/restart', {});
    assert.equal(blocked.status, 409);
    const { error } = await blocked.json();
    assert.ok(error.startsWith('仍有请求、审批或检查未结束（写请求(1)'));
    assert.ok(error.includes(`POST ${p.prefix}/threads`));
    release(); assert.equal((await write).status, 200);
    const restart = await p.call('/api/restart', {});
    assert.equal(restart.status, 202, await restart.clone().text());
    await delay(5); assert.equal(restarted, true);
  } finally { release(); releaseRead(); await reader.cancel(); }
  assert.equal((await read).status, 503);
});

test('identity mismatches block dispatch; protocol incompatibility and rotated node tokens never use browser authentication', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'viewer-host-protocol-'));
  let id = 'b', version = 2, writes = 0, remoteOrigin = '', token = 'x'.repeat(43), browserLogins = 0;
  const fixture = createServer((req, res) => {
    assert.equal(req.headers.host, new URL(remoteOrigin).host);
    assert.equal(req.headers.cookie, undefined);
    if (req.url?.startsWith('/?token=')) { browserLogins++; res.writeHead(403); res.end(); }
    else if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401); res.end(); }
    else if (req.url === '/api/host') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ id, name: 'B', protocolVersion: version })); }
    else { if (req.method === 'POST') writes++; res.setHeader('content-type', 'application/json'); res.end('{"data":[]}'); }
  });
  await new Promise<void>(resolve => fixture.listen(0, '127.0.0.1', resolve));
  remoteOrigin = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;
  await mkdir(dir + '/data');
  await writeFile(dir + '/data/hosts.json', JSON.stringify({ id: 'a', name: 'A', peers: [{ id: 'b', name: 'B', ssh: 'b', port: Number(new URL(remoteOrigin).port), runtimeDir: '/run/b' }] }));
  const app = await serve({ roots: [dir], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0, adapter: fake(), hostTransport: async () => ({ origin: remoteOrigin, credentials: async () => ({ id: 'b', protocolVersion: version, origin: remoteOrigin, token }), close() {} }) });
  t.after(async () => { await app.stop(); fixture.closeAllConnections(); await new Promise<void>(resolve => fixture.close(() => resolve())); await rm(dir, { recursive: true, force: true }); });
  const cookie = await login(app.launchUrl);
  const call = (method: string) => fetch(app.origin + '/api/hosts/b/threads', { method, headers: { cookie, origin: app.origin, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}) });
  assert.equal((await call('GET')).status, 200);
  assert.equal((await call('POST')).status, 409); assert.equal(writes, 0);
  version = 1; token = 'y'.repeat(43);
  assert.equal((await call('POST')).status, 503, 'expired token is detected before dispatch, without replaying the write');
  assert.equal((await call('GET')).status, 200);
  assert.equal((await call('POST')).status, 200); assert.equal(writes, 1);
  id = 'wrong-host'; assert.equal((await call('POST')).status, 503); assert.equal(writes, 1);
  assert.equal(browserLogins, 0);
});

test('node credentials stay private, bypass browser cookies and cannot traverse gateways or pair plugins', async t => {
  const p = await pair(t), peerFile = p.dir + '/b-run/peer.json';
  const credentials = peerCredentialsFrom(JSON.parse(await readFile(peerFile, 'utf8')));
  assert.equal((await stat(peerFile)).mode & 0o777, 0o600);
  assert.notEqual(credentials.token, new URL(p.remote.launchUrl).searchParams.get('token'));
  const headers = { authorization: 'Bearer ' + credentials.token, origin: p.remote.origin };
  const metadata = await fetch(p.remote.origin + '/api/host', { headers: { ...headers, cookie: 'viewer=invalid' } });
  assert.equal(metadata.status, 200); assert.equal(metadata.headers.get('set-cookie'), null);
  assert.ok(!JSON.stringify(await metadata.json()).includes(credentials.token));
  const invalid = await fetch(p.remote.origin + '/api/host', { headers: { authorization: 'Bearer invalid', cookie: p.remoteCookie } });
  assert.equal(invalid.status, 401); assert.equal(invalid.headers.get('set-cookie'), null);
  assert.equal((await fetch(p.remote.origin + '/api/host', { headers: { ...headers, origin: 'http://evil.example' } })).status, 403);
  for (const endpoint of ['/api/hosts', '/api/hosts/other/threads', '/api/vault/binding']) assert.equal((await fetch(p.remote.origin + endpoint, { headers })).status, 403);
  assert.equal((await fetch(p.remote.origin + '/api/vault/pair', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{}' })).status, 403);
  const thread = await (await p.call(p.prefix + '/threads', { cwd: p.dir })).json();
  const file = await p.call(p.prefix + '/files/preview?' + new URLSearchParams({ threadId: thread.thread.id, target: peerFile }));
  assert.equal(file.status, 403, 'even a broad project root cannot expose node credentials through file preview');
  await p.remote.stop(); await assert.rejects(readFile(peerFile), /ENOENT/);
});
