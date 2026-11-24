import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir, stat, chmod, symlink } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { AppServer } from '../server/adapter.ts';
import { serve, restartProcess } from '../server/main.ts';
import type { Thread } from '../shared/protocol.ts';

const authState = (runtimeDir: string, count = 1) => JSON.stringify({ runtimeDir, expires: Date.now() + 120000, port: 8787, token: randomBytes(32).toString('base64url'),
  sessions: Array.from({ length: count }, () => [randomBytes(32).toString('base64url'), Date.now() + 86400000]) });

test('restart persists private state before stopping and removes it after stop or exec failure', async t => {
  const dir = await mkdtemp('/tmp/viewer-restart-transfer-'); await chmod(dir, 0o700);
  const state = authState(dir, 2301); assert.ok(Buffer.byteLength(state) > 131072);
  let observed = false;
  try {
    await assert.rejects(restartProcess({ async stop() {
      const files = await readdir(dir); assert.equal(files.length, 1);
      const file = path.join(dir, files[0]);
      assert.equal((await stat(file)).mode & 0o777, 0o600);
      assert.equal((await readFile(file, 'utf8')) === state, true);
      observed = true; throw Error('stop failed');
    } }, state), /stop failed/);
    assert.equal(observed, true); assert.deepEqual(await readdir(dir), []);
    const executable = process as typeof process & { execve: NonNullable<typeof process.execve> };
    t.mock.method(executable, 'execve', () => { throw Error('exec failed'); });
    t.mock.method(process, 'exit', () => { throw Error('exit requested'); });
    t.mock.method(console, 'error', () => {});
    await assert.rejects(restartProcess({ async stop() {} }, state), /exit requested/);
    assert.deepEqual(await readdir(dir), []);
  } finally { t.mock.restoreAll(); await rm(dir, { recursive: true, force: true }); }
});

test('restart file restoration rejects external paths, symlinks and nonprivate files without deleting them', async () => {
  const dir = await mkdtemp('/tmp/viewer-restart-file-validation-');
  const runtime = dir + '/run'; await mkdir(runtime, { mode: 0o700 });
  const file = runtime + '/restart-state-' + 'a'.repeat(43) + '.json', outside = dir + '/outside.json';
  const previousFile = process.env.VIEWER_RESTART_STATE_FILE, previousLegacy = process.env.VIEWER_RESTART_STATE;
  const restore = () => serve({ roots: [dir], dataDir: dir + '/data', runtimeDir: runtime, port: 0, adapter: new AppServer() });
  try {
    delete process.env.VIEWER_RESTART_STATE;
    await writeFile(outside, 'external'); process.env.VIEWER_RESTART_STATE_FILE = outside;
    await assert.rejects(restore(), /Invalid restart state file/);
    assert.equal(await readFile(outside, 'utf8'), 'external');
    await symlink(outside, file); process.env.VIEWER_RESTART_STATE_FILE = file;
    await assert.rejects(restore(), /ELOOP/); assert.equal(await readFile(outside, 'utf8'), 'external');
    await rm(file); await writeFile(file, '{}'); await chmod(file, 0o644); process.env.VIEWER_RESTART_STATE_FILE = file;
    await assert.rejects(restore(), /permissions/); assert.equal(await readFile(file, 'utf8'), '{}');
    assert.equal(process.env.VIEWER_RESTART_STATE_FILE, undefined);
  } finally {
    if (previousFile === undefined) delete process.env.VIEWER_RESTART_STATE_FILE; else process.env.VIEWER_RESTART_STATE_FILE = previousFile;
    if (previousLegacy === undefined) delete process.env.VIEWER_RESTART_STATE; else process.env.VIEWER_RESTART_STATE = previousLegacy;
    await rm(dir, { recursive: true, force: true });
  }
});

test('actual process replacement preserves more than 2200 browser sessions without an oversized environment', { timeout: 60000 }, async () => {
  const dir = await mkdtemp('/tmp/viewer-restart-large-state-');
  await writeFile(dir + '/version', 'before');
  const child = spawn(process.execPath, [path.resolve('test/restart-fixture.ts'), dir], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, VIEWER_RESTART_STATE: undefined, VIEWER_RESTART_STATE_FILE: undefined, VIEWER_REQUIRE_PROXY: undefined } });
  const boot = async (marker: string) => {
    for (;;) {
      const info = await readFile(dir + '/boot.json', 'utf8').then(text => JSON.parse(text)).catch(() => undefined);
      if (info?.marker === marker) return info as { instance: string; pid: number; codexPid: number; origin: string; launchUrl: string };
      assert.equal(child.exitCode, null, 'fixture must remain running'); await delay(10);
    }
  };
  try {
    const before = await boot('before'), cookies: string[] = [];
    for (let i = 0; i < 2301; i++) {
      const login = await fetch(before.launchUrl, { redirect: 'manual' }); assert.equal(login.status, 303);
      cookies.push(login.headers.get('set-cookie')!.split(';')[0]); await login.arrayBuffer();
    }
    await writeFile(dir + '/version', 'after');
    const restarted = await fetch(before.origin + '/api/restart', { method: 'POST', headers: { cookie: cookies[0], origin: before.origin, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(restarted.status, 202); await restarted.arrayBuffer();
    const after = await boot('after'); assert.equal(after.pid, before.pid); assert.notEqual(after.instance, before.instance);
    for (const cookie of cookies) { const read = await fetch(after.origin + '/api/watchdogs', { headers: { cookie } }); assert.equal(read.status, 200); await read.arrayBuffer(); }
    assert.deepEqual((await readdir(dir + '/run')).filter(name => name.startsWith('restart-state-')), []);
    const childEnv = await readFile(`/proc/${after.codexPid}/environ`, 'utf8');
    assert.equal(childEnv.includes('VIEWER_RESTART_STATE'), false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) { const closed = once(child, 'close'); child.kill('SIGTERM'); await closed; }
    await rm(dir, { recursive: true, force: true });
  }
});

test('restart replaces the process once, preserves launch options, and can recover after launch failure', async () => {
  const dir = await mkdtemp('/tmp/viewer-restart-adapter-');
  const entry = path.join(dir, 'codex.mjs');
  const source = "import { createInterface } from 'node:readline'; createInterface({input:process.stdin}).on('line', l => {const m=JSON.parse(l); if(m.id)process.stdout.write(JSON.stringify({id:m.id,result:{pid:process.pid,setting:process.env.VIEWER_RESTART_TEST}})+'\\n');});";
  const adapter = new AppServer({ command: process.execPath, args: [entry] });
  adapter.configureLaunch({ env: { VIEWER_RESTART_TEST: 'preserved' } });
  try {
    await writeFile(entry, source);
    const before = await adapter.call('probe');
    let starts = 0; adapter.on('online', () => starts++);
    const restart = adapter.restart();
    assert.equal(adapter.restart(), restart);
    const [after] = await Promise.all([adapter.call('probe'), restart]);
    assert.notEqual(after.pid, before.pid);
    assert.equal(after.setting, 'preserved'); assert.equal(starts, 1);
    await rm(entry);
    await assert.rejects(adapter.restart(), /process exited/);
    await writeFile(entry, source);
    await adapter.restart(); assert.equal(starts, 2);
    adapter.stop(); await assert.rejects(adapter.restart(), /stopped/);
  } finally { adapter.stop(); await rm(dir, { recursive: true, force: true }); }
});

test('restart checks authorization, all native threads, in-flight requests, and saved history before replacing Codex', async () => {
  const dir = await mkdtemp('/tmp/viewer-restart-server-');
  const stateFile = path.join(dir, 'state.json');
  const makeAdapter = () => new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')], env: { ...process.env, VIEWER_FAKE_STATE: stateFile } });
  let adapter = makeAdapter();
  let app: Awaited<ReturnType<typeof serve>>;
  let restartFailure = false;
  const launch = () => serve({ roots: [dir], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0, adapter, restart: async state => {
    if (restartFailure) throw new Error('replacement failed');
    await app.stop(); adapter = makeAdapter(); process.env.VIEWER_RESTART_STATE = state; app = await launch();
  } });
  app = await launch();
  let release = () => {};
  try {
    await adapter.start();
    const cookie = (await fetch(app.launchUrl, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0];
    const post = (url: string, data: unknown = {}, origin = app.origin) => fetch(app.origin + '/api' + url, { method: 'POST', headers: { cookie, origin, 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    assert.equal((await fetch(app.origin + '/api/restart', { method: 'POST', headers: { origin: app.origin } })).status, 401);
    assert.equal((await post('/restart', {}, 'https://evil.example')).status, 403);
    assert.equal((await post('/restart', [])).status, 400);
    const { thread } = await (await post('/threads', { cwd: dir })).json();
    const pid = adapter.child!.pid;
    // This loaded native thread is deliberately absent from the bridge's cache.
    const hidden = (await adapter.call('thread/start', { cwd: dir })).thread as Thread;
    const { turn } = await adapter.call('turn/start', { threadId: hidden.id, input: [{ type: 'text', text: 'hold-tool' }] });
    assert.equal((await post('/restart')).status, 409); assert.equal(adapter.child!.pid, pid);
    const completion = new Promise<void>(resolve => {
      const finished = (n: { method: string }) => { if (n.method === 'turn/completed') { adapter.off('notice', finished); resolve(); } };
      adapter.on('notice', finished);
    });
    await adapter.call('turn/interrupt', { threadId: hidden.id, turnId: (turn as { id: string }).id }); await completion;
    const call = adapter.call.bind(adapter);
    let held = 'thread/read';
    adapter.call = async (method, params = {}) => {
      if (method === held) { held = ''; await new Promise<void>(resolve => { release = resolve; }); }
      return call(method, params);
    };
    const opening = post(`/threads/${hidden.id}/open`);
    while (held) await new Promise(resolve => setImmediate(resolve));
    assert.equal((await post('/restart')).status, 409);
    release(); assert.equal((await opening).status, 200);
    held = 'thread/loaded/list';
    const restarting = post('/restart');
    while (held) await new Promise(resolve => setImmediate(resolve));
    assert.equal((await post('/restart')).status, 409);
    assert.equal((await post(`/threads/${thread.id}/turns`, { text: 'must not run', attachments: [] })).status, 409);
    release(); assert.equal((await restarting).status, 202);
    for (let i = 0; i < 100 && (!adapter.child || adapter.child.pid === pid); i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.notEqual(adapter.child!.pid, pid);
    assert.equal((await post(`/threads/${hidden.id}/open`)).status, 200);
    const restored = await (await post(`/threads/${thread.id}/open`)).json();
    assert.equal(restored.thread.id, thread.id); assert.equal(restored.thread.turns.length, 0);
    const saved = JSON.parse(await readFile(stateFile, 'utf8'));
    assert.equal(saved.threads.find((t: Thread) => t.id === hidden.id).turns.length, 1);
    const replacementCall = adapter.call.bind(adapter);
    adapter.call = async (method, params = {}) => {
      if (method === 'thread/read') throw new Error('no rollout found');
      return replacementCall(method, params);
    };
    const replacement = adapter.child!.pid;
    assert.equal((await post('/restart')).status, 409); assert.equal(adapter.child!.pid, replacement);
    adapter.call = replacementCall; restartFailure = true;
    assert.equal((await post('/restart')).status, 202);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal((await post(`/threads/${hidden.id}/open`)).status, 200);
  } finally { release(); await app.stop(); await rm(dir, { recursive: true, force: true }); }
});
