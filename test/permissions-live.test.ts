import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { AppServer } from '../server/adapter.ts';
import { serve } from '../server/main.ts';
import type { Obj } from '../shared/protocol.ts';

test('permissions use a live blank Codex binding after switching from Google and still reject active changes', async () => {
  const dir = await mkdtemp('/tmp/viewer-permissions-live-');
  const codex = new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')], env: { ...process.env, VIEWER_FAKE_UNMATERIALIZED_READ: '1' } });
  const google = new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] });
  const native = codex.call.bind(codex), calls: { method: string; params: Obj }[] = [];
  let failRead = false;
  codex.call = async (method, params = {}) => { calls.push({ method, params }); if (method === 'thread/read' && failRead) throw Object.assign(new Error('filesystem permission denied'), { codexRejected: true }); return native(method, params); };
  const app = await serve({ roots: [dir], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0, adapter: codex, antigravity: google });
  try {
    const cookie = (await fetch(app.launchUrl, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0];
    const http = (route: string, method = 'GET', body?: Obj) => fetch(app.origin + '/api' + route, { method, headers: { cookie, origin: app.origin, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const created = await http('/threads', 'POST', { cwd: dir, runtimeId: 'antigravity', model: 'antigravity/mock' });
    assert.equal(created.status, 200, await created.clone().text());
    const { thread } = await created.json();
    const selected = await app.hybrid.selectModel(thread.id, { model: 'mock', effort: 'medium', mode: 'default' });
    assert.equal(selected.runtimeId, 'codex');
    assert.deepEqual(selected.turns, []);
    await assert.rejects(native('thread/read', { threadId: selected.id, includeTurns: false }), /rollout at .+ is empty$/);
    const route = '/threads/' + thread.id + '/permissions', since = calls.length;
    const initial = await http(route);
    assert.equal(initial.status, 200, await initial.clone().text());
    assert.equal((await initial.json()).threadId, selected.id);
    assert.equal((await http(route, 'PUT', { mode: 'bypass' })).status, 200);
    assert.equal((await (await http(route)).json()).mode, 'bypass');
    assert.equal(calls.slice(since).filter(c => c.method === 'thread/read').length, 3, 'each metadata request first attempts a fresh native read');
    const history = await http('/threads/' + thread.id + '?refresh=1');
    assert.equal(history.status, 502); assert.match((await history.json()).error, /rollout at .+ is empty$/);
    failRead = true;
    const unrelated = await http(route);
    assert.equal(unrelated.status, 502); assert.match((await unrelated.json()).error, /filesystem permission denied/);
    failRead = false;
    const turn = { id: 'native-running', status: 'inProgress', items: [] };
    codex.emit('notice', { method: 'turn/started', params: { threadId: selected.id, turn } });
    assert.equal((await http(route, 'PUT', { mode: 'manual' })).status, 409);
    assert.equal((await (await http(route)).json()).mode, 'bypass');
    assert.notEqual((await http('/threads/unknown-native-thread/permissions', 'PUT', { mode: 'bypass' })).status, 200);
    codex.emit('notice', { method: 'thread/disconnected', params: { threadId: selected.id, status: 'closed' } });
    assert.equal((await http(route)).status, 502, 'a cached snapshot without a live native binding cannot use the fallback');
  } finally { await app.stop(); await rm(dir, { recursive: true, force: true }); }
});
