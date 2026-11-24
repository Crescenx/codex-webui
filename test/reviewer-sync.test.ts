import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { AppServer } from '../server/adapter.ts';
import { serve } from '../server/main.ts';
import type { Obj } from '../shared/protocol.ts';

for (const mode of ['manual', 'bypass'] as const) test('first send succeeds after auto → ' + mode + ' before a rollout exists', async () => {
  const dir = await mkdtemp('/tmp/viewer-reviewer-sync-');
  const adapter = new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')], env: { ...process.env, VIEWER_FAKE_UNMATERIALIZED_RESUME: '1' } });
  const native = adapter.call.bind(adapter), calls: { method: string; params: Obj }[] = [];
  adapter.call = async (method, params = {}) => { calls.push({ method, params }); return native(method, params); };
  const app = await serve({ roots: [dir], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0, adapter });
  try {
    const cookie = (await fetch(app.launchUrl, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0];
    const http = (route: string, method = 'GET', body?: Obj) => fetch(app.origin + '/api' + route, { method, headers: { cookie, origin: app.origin, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const { thread } = await (await http('/threads', 'POST', { cwd: dir })).json();
    assert.equal(thread.approvalsReviewer, 'auto_review');
    await assert.rejects(native('thread/resume', { threadId: thread.id, excludeTurns: true }), error => (error as { codexRejected?: boolean }).codexRejected === true && /no rollout/.test(String(error)));
    assert.equal((await http('/threads/' + thread.id + '/permissions', 'PUT', { mode })).status, 200);
    assert.equal((await (await http('/threads/' + thread.id)).json()).thread.approvalsReviewer, 'auto_review', 'saved next-turn mode must not claim native reviewer changed');
    const first = await http('/threads/' + thread.id + '/turns', 'POST', { text: 'hold-tool', attachments: [] });
    assert.equal(first.status, 200, JSON.stringify(await first.clone().json()));
    const starts = calls.filter(c => c.method === 'turn/start' && c.params.threadId === thread.id);
    assert.equal(starts.length, 1);
    assert.equal(starts[0].params.approvalsReviewer, 'user');
    assert.equal(starts[0].params.approvalPolicy, mode === 'bypass' ? 'never' : 'on-request');
    assert.equal(calls.filter(c => c.method === 'thread/resume').length, 0);
    assert.equal((await (await http('/threads/' + thread.id)).json()).thread.approvalsReviewer, 'user');
    for (const active of [true, false]) {
      if (!active) await native('mock/goalTurnEnd', { threadId: thread.id });
      await native('thread/settings/update', { threadId: thread.id, approvalsReviewer: 'auto_review' });
      const after = calls.length;
      assert.equal((await http('/threads/' + thread.id + '/open', 'POST', {})).status, 200);
      const synced = calls.slice(after);
      assert.ok(synced.some(c => c.method === 'thread/settings/update' && c.params.approvalsReviewer === 'user'));
      assert.ok(synced.some(c => c.method === 'thread/resume' && c.params.excludeTurns === true), 'materialized threads still verify the effective reviewer');
      assert.equal(synced.some(c => c.method === 'turn/settings/update' && c.params.approvalsReviewer === 'user'), active, 'only active persisted turns need a live update');
    }
  } finally { await app.stop(); await rm(dir, { recursive: true, force: true }); }
});

test('Antigravity can reopen the running first turn when the saved approval mode changes', async () => {
  const dir = await mkdtemp('/tmp/viewer-reviewer-sync-');
  const fake = (env?: NodeJS.ProcessEnv) => new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')], env });
  const antigravity = fake({ ...process.env, VIEWER_FAKE_SILENT_TURN_SETTINGS: '1' });
  const native = antigravity.call.bind(antigravity);
  const running = new Set<string>();
  const calls: { method: string; params: Obj }[] = [];
  antigravity.call = async (method, params = {}) => {
    calls.push({ method, params });
    if (running.has(String(params.threadId))) {
      if (method === 'thread/settings/update') throw Object.assign(Error('configuration requires an idle thread'), { codexRejected: true });
      if (method === 'thread/resume' && params.approvalsReviewer === 'user') throw Object.assign(Error('reconcile unknown execution before resuming'), { codexRejected: true });
    }
    if (method === 'turn/start' && params.threadId) running.add(String(params.threadId));
    if (method === 'turn/interrupt') running.delete(String(params.threadId));
    return native(method, params);
  };
  const app = await serve({ roots: [dir], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0, adapter: fake(), antigravity });
  try {
    const cookie = (await fetch(app.launchUrl, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0];
    const http = (route: string, method: string, body: Obj) => fetch(app.origin + '/api' + route, { method, headers: { cookie, origin: app.origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const { thread } = await (await http('/threads', 'POST', { cwd: dir, model: 'antigravity/mock' })).json();
    const route = '/threads/' + thread.id;
    assert.equal((await http(route + '/turns', 'POST', { text: 'hold-tool', attachments: [] })).status, 200);

    const external = (await native('thread/start', { cwd: dir, model: 'mock', approvalsReviewer: 'auto_review' })).thread as Obj;
    const externalId = String(external.id);
    await antigravity.call('turn/start', { threadId: externalId, input: [{ type: 'text', text: 'hold-tool' }] });
    assert.equal((await http('/permissions/default', 'PUT', { mode: 'manual' })).status, 200);
    const before = calls.length;
    for (const open of [route, '/threads/agy:' + externalId]) {
      const response = await http(open + '/open', 'POST', {});
      const result = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result));
      assert.equal(result.thread.approvalsReviewer, 'auto_review');
      assert.equal(result.thread.turns.at(-1).status, 'inProgress');
    }
    assert.ok(calls.slice(before).every(c => !['thread/settings/update', 'turn/settings/update', 'turn/interrupt'].includes(c.method)));
    assert.equal((await http(route + '/interrupt', 'POST', {})).status, 200);
    assert.equal((await http(route + '/turns', 'POST', { text: 'hold-tool', attachments: [] })).status, 200);
    assert.equal(calls.findLast(c => c.method === 'turn/start')?.params.approvalsReviewer, 'user');

    await http('/permissions/default', 'PUT', { mode: 'auto' });
    const { thread: fresh } = await (await http('/threads', 'POST', { cwd: dir, model: 'antigravity/mock' })).json();
    assert.equal(fresh.approvalsReviewer, 'auto_review');
    const freshRoute = '/threads/' + fresh.id;
    assert.equal((await http(freshRoute + '/permissions', 'PUT', { mode: 'bypass' })).status, 200);
    assert.equal((await http(freshRoute + '/turns', 'POST', { text: 'hold-tool', attachments: [] })).status, 200);
    const opened = await http(freshRoute + '/open', 'POST', {});
    assert.equal(opened.status, 200);
    assert.equal((await opened.json()).thread.approvalsReviewer, 'user');
  } finally { await app.stop(); await rm(dir, { recursive: true, force: true }); }
});
