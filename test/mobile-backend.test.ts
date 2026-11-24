import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile, symlink, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { serve } from '../server/main.ts';
import { AppServer } from '../server/adapter.ts';

const adapter = () => new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] });
type App = Awaited<ReturnType<typeof serve>>;
function call(app: App, route: string, headers: Record<string, string> = {}, data?: unknown) {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; data: Buffer }>((resolve, reject) => {
    const req = request(new URL(route, app.origin), { method: data === undefined ? 'GET' : 'POST', headers: { ...headers, ...(data === undefined ? {} : { 'Content-Type': 'application/json' }) } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.once('error', reject);
      res.once('end', () => resolve({ status: res.statusCode!, headers: res.headers, data: Buffer.concat(chunks) }));
    });
    req.once('error', reject);
    req.end(data === undefined ? undefined : JSON.stringify(data));
  });
}
const cookie = (headers: IncomingHttpHeaders) => headers['set-cookie']![0].split(';')[0];

test('public browser origins must be a single HTTPS origin', async () => {
  for (const publicOrigin of ['bad', 'http://phone.test', 'https://user:secret@phone.test', 'https://phone.test/path', 'https://phone.test/?x=1', 'https://phone.test/#x', 'https://phone.test/?', 'https://phone.test/#']) {
    await assert.rejects(serve({ roots: [], dataDir: '', runtimeDir: '', port: 0, publicOrigin }), /Invalid --public-origin/);
  }
});

test('public HTTPS browsers keep exact source checks, secure independent cookies, and local node identity', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'viewer-mobile-origin-')), publicOrigin = 'https://phone.tail.test';
  const app = await serve({ roots: [dir], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0, adapter: adapter(), publicOrigin });
  const host = new URL(publicOrigin).host;
  try {
    const local = await call(app, new URL(app.launchUrl).pathname + new URL(app.launchUrl).search);
    assert.equal(local.status, 303); assert.doesNotMatch(local.headers['set-cookie']![0], /Secure/);
    const localCookie = cookie(local.headers);
    assert.equal(new URL(app.publicLaunchUrl!).origin, publicOrigin);
    const login = await call(app, new URL(app.publicLaunchUrl!).pathname + new URL(app.publicLaunchUrl!).search, { host });
    assert.equal(login.status, 303); assert.equal(login.headers.location, '/?ui=mobile');
    assert.match(login.headers['set-cookie']![0], /HttpOnly; SameSite=Strict; Path=\/; Max-Age=86400; Secure$/);
    const publicCookie = cookie(login.headers); assert.notEqual(publicCookie, localCookie);
    const authenticated = { host, cookie: publicCookie, origin: publicOrigin };
    const renewed = await call(app, '/api/watchdogs', authenticated);
    assert.equal(renewed.status, 200); assert.match(renewed.headers['set-cookie']![0], /; Secure$/);
    assert.equal((await call(app, '/api/watchdogs', { cookie: localCookie })).status, 200);
    assert.equal((await call(app, '/api/watchdogs', { host })).status, 401);
    assert.equal((await call(app, '/api/watchdogs', { ...authenticated, host: 'other.test' })).status, 403);
    assert.equal((await call(app, '/api/watchdogs', { ...authenticated, origin: app.origin })).status, 403);
    assert.equal((await call(app, '/api/watchdogs', { cookie: localCookie, origin: publicOrigin })).status, 403);
    assert.equal((await call(app, '/api/threads', { host, cookie: publicCookie }, { cwd: dir })).status, 403);
    assert.equal((await call(app, '/api/threads', authenticated, { cwd: dir })).status, 200);
    assert.equal((await call(app, '/internal/context', authenticated, {})).status, 403);
    const explicitDesktop = new URL(app.publicLaunchUrl!); explicitDesktop.searchParams.set('ui', 'desktop');
    assert.equal((await call(app, explicitDesktop.pathname + explicitDesktop.search, { host })).headers.location, '/?ui=desktop');
    explicitDesktop.searchParams.set('ui', '//untrusted.test');
    assert.equal((await call(app, explicitDesktop.pathname + explicitDesktop.search, { host })).headers.location, '/');
    assert.equal(JSON.parse(await readFile(dir + '/run/peer.json', 'utf8')).origin, app.origin);
    assert.equal((await readFile(dir + '/run/url', 'utf8')).trim(), app.launchUrl);
  } finally { await app.stop(); await rm(dir, { recursive: true, force: true }); }
});

test('project downloads stream complete files and preserve existing file authorization', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'viewer-mobile-files-')), project = dir + '/project';
  await mkdir(project);
  const app = await serve({ roots: [project], dataDir: dir + '/data', runtimeDir: project + '/runtime', port: 0, adapter: adapter() });
  try {
    const session = cookie((await call(app, new URL(app.launchUrl).search)).headers), headers = { cookie: session, origin: app.origin };
    const created = await call(app, '/api/threads', headers, { cwd: project });
    const id = JSON.parse(created.data.toString()).thread.id;
    const route = (target: string) => '/api/files/download?' + new URLSearchParams({ threadId: id, target });
    const files = [
      { name: "项目 产物(1)'*.PDF", data: Buffer.from('%PDF-1.7\nmobile report'), mime: 'application/pdf' },
      { name: 'bundle.zip', data: Buffer.from([0x50, 0x4b, 0, 5, 255, 9]), mime: 'application/zip' },
      { name: 'empty.bin', data: Buffer.alloc(0), mime: 'application/octet-stream' },
      { name: 'large.bin', data: Buffer.alloc(26 * 1024 * 1024, 7), mime: 'application/octet-stream' },
    ];
    for (const file of files) {
      await writeFile(project + '/' + file.name, file.data);
      const result = await call(app, route(file.name), headers);
      assert.equal(result.status, 200); assert.deepEqual(result.data, file.data);
      assert.equal(result.headers['content-type'], file.mime);
      assert.equal(Number(result.headers['content-length']), file.data.length);
      assert.equal(result.headers['cache-control'], 'no-store'); assert.equal(result.headers['x-content-type-options'], 'nosniff');
      assert.equal(decodeURIComponent(result.headers['content-disposition']!.split("filename*=UTF-8''")[1]), file.name);
    }
    await writeFile(project + '/.secret', 'hidden');
    await writeFile(dir + '/outside.txt', 'outside');
    await symlink(dir + '/outside.txt', project + '/escape.txt');
    assert.equal((await call(app, route('bundle.zip'))).status, 401);
    for (const target of ['.secret', '../outside.txt', 'escape.txt', 'runtime/peer.json']) assert.equal((await call(app, route(target), headers)).status, 403, target);
    assert.equal((await call(app, route('missing.zip'), headers)).status, 404);
    assert.equal((await call(app, route('.'), headers)).status, 400);
  } finally { await app.stop(); await rm(dir, { recursive: true, force: true }); }
});

test('a public mobile gateway downloads the owning peer file without forwarding browser cookies', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'viewer-mobile-peer-')), publicOrigin = 'https://phone.tail.test';
  await Promise.all([mkdir(dir + '/a-data'), mkdir(dir + '/a-project'), mkdir(dir + '/b-project')]);
  const remote = await serve({ roots: [dir + '/b-project'], dataDir: dir + '/b-data', runtimeDir: dir + '/b-run', port: 0, adapter: adapter() });
  const peer = JSON.parse(await readFile(dir + '/b-run/peer.json', 'utf8'));
  await writeFile(dir + '/a-data/hosts.json', JSON.stringify({ id: 'a', name: 'Computer A', peers: [{ id: peer.id, name: 'Computer B', ssh: 'b', port: Number(new URL(remote.origin).port), runtimeDir: dir + '/b-run' }] }));
  const local = await serve({ roots: [dir + '/a-project'], dataDir: dir + '/a-data', runtimeDir: dir + '/a-run', port: 0, adapter: adapter(), publicOrigin, hostTransport: async () => ({ origin: remote.origin, credentials: async () => peer, close() {} }) });
  try {
    const session = cookie((await call(local, new URL(local.publicLaunchUrl!).search, { host: new URL(publicOrigin).host })).headers);
    const headers = { host: new URL(publicOrigin).host, origin: publicOrigin, cookie: session };
    const prefix = '/api/hosts/' + peer.id;
    const a = JSON.parse((await call(local, '/api/threads', headers, { cwd: dir + '/a-project' })).data.toString()).thread;
    const b = JSON.parse((await call(local, prefix + '/threads', headers, { cwd: dir + '/b-project' })).data.toString()).thread;
    assert.equal(a.id, b.id);
    await writeFile(dir + '/a-project/output.zip', 'from A'); await writeFile(dir + '/b-project/output.zip', 'from B');
    let forwarded = false;
    remote.server.on('request', req => { if (req.url?.startsWith('/api/files/download')) { forwarded = true; assert.equal(req.headers.cookie, undefined); assert.equal(req.headers.origin, remote.origin); assert.equal(req.headers.authorization, 'Bearer ' + peer.token); } });
    const query = '/files/download?' + new URLSearchParams({ threadId: a.id, target: 'output.zip' });
    assert.equal((await call(local, '/api' + query, headers)).data.toString(), 'from A');
    const result = await call(local, prefix + query, headers);
    assert.equal(result.status, 200); assert.equal(result.data.toString(), 'from B'); assert.equal(forwarded, true);
    assert.match(result.headers['content-disposition']!, /^attachment;/);
  } finally { await local.stop(); await remote.stop(); await rm(dir, { recursive: true, force: true }); }
});
