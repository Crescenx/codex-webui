import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { AppServer } from '../server/adapter.ts';
import { serve } from '../server/main.ts';
import { reduceNotice, type Obj, type Thread } from '../shared/protocol.ts';

test('service tier notifications preserve omitted values and clear explicit null', () => {
  const thread: Thread = { id: 'tier', cwd: '/tmp', settings: { model: 'mock', effort: 'medium', mode: 'default', serviceTier: 'priority' } };
  const update = (extra: Obj) => reduceNotice(thread, { method: 'thread/settings/updated', params: { threadId: thread.id, threadSettings: { model: 'mock', effort: 'high', collaborationMode: { mode: 'plan' }, ...extra } } });
  update({}); assert.equal(thread.settings?.serviceTier, 'priority');
  update({ serviceTier: null }); assert.equal(thread.settings?.serviceTier, null);
  update({ serviceTier: 'priority' }); assert.equal(thread.settings?.serviceTier, 'priority');
  update({ serviceTier: 'default' }); assert.equal(thread.settings?.serviceTier, 'default');
});

test('Fast defaults, turn overrides and Goal settings reach Codex; unsupported tiers do not dispatch', async () => {
  const dir = await mkdtemp('/tmp/viewer-tier-');
  const adapter = new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')], env: { ...process.env, VIEWER_FAKE_SERVICE_TIER: 'fast' } });
  const native = adapter.call.bind(adapter), calls: { method: string; params: Obj }[] = [];
  adapter.call = async (method, params = {}) => { calls.push({ method, params }); return native(method, params); };
  const app = await serve({ roots: [dir], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0, adapter });
  try {
    const cookie = (await fetch(app.launchUrl, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0];
    const http = (route: string, body?: Obj) => fetch(app.origin + '/api' + route, { method: body ? 'POST' : 'GET', headers: { cookie, origin: app.origin, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const { thread } = await (await http('/threads', { cwd: dir })).json();
    const route = '/threads/' + thread.id;
    assert.equal(thread.settings.serviceTier, 'priority');
    assert.equal((await (await http(route + '/open', {})).json()).thread.settings.serviceTier, 'priority');
    const settings = { model: 'mock', effort: 'medium', mode: 'default' };
    for (const invalid of [42, {}, [], '', 'unknown']) {
      const result = await http(route + '/turns', { text: 'must not dispatch', attachments: [], settings: { ...settings, serviceTier: invalid } });
      assert.equal(result.status, 400);
    }
    assert.equal((await http(route + '/turns', { text: 'unsupported model tier', attachments: [], settings: { ...settings, model: 'mock-fast', serviceTier: 'priority' } })).status, 400);
    assert.equal(calls.filter(c => c.method === 'turn/start').length, 0);
    for (const tier of ['default', 'priority']) {
      const response = await http(route + '/turns', { text: 'hold-tool', attachments: [], settings: { ...settings, serviceTier: tier } });
      assert.equal(response.status, 200);
      const { turn } = await response.json();
      assert.equal(calls.findLast(c => c.method === 'turn/start')!.params.serviceTier, tier);
      assert.equal((await (await http(route)).json()).thread.settings.serviceTier, tier);
      await native('mock/goalTurnEnd', { threadId: thread.id });
      assert.equal(turn.status, 'inProgress');
    }
    assert.equal((await http(route + '/turns', { text: 'hold-tool', attachments: [], settings })).status, 200);
    assert.equal(calls.findLast(c => c.method === 'turn/start')!.params.serviceTier, undefined);
    assert.equal((await (await http(route)).json()).thread.settings.serviceTier, 'priority', 'older Settings inherit the active tier');
    await native('mock/goalTurnEnd', { threadId: thread.id });
    assert.equal((await http(route + '/turns', { text: 'hold-tool', attachments: [], settings: { ...settings, serviceTier: null } })).status, 200);
    assert.equal(calls.findLast(c => c.method === 'turn/start')!.params.serviceTier, null);
    assert.equal((await (await http(route)).json()).thread.settings.serviceTier, null);
    await native('mock/goalTurnEnd', { threadId: thread.id });
    assert.equal((await http(route + '/goal', { objective: 'tier follows Goal', settings: { ...settings, serviceTier: 'default' } })).status, 200);
    assert.equal(calls.findLast(c => c.method === 'thread/settings/update')!.params.serviceTier, 'default');
    assert.equal((await (await http(route + '/open', {})).json()).thread.settings.serviceTier, 'default');
    await native('thread/settings/update', { threadId: thread.id, serviceTier: null });
    assert.equal((await (await http(route)).json()).thread.settings.serviceTier, null);
    assert.equal((await (await http(route + '/open', {})).json()).thread.settings.serviceTier, null);
  } finally { await app.stop(); await rm(dir, { recursive: true, force: true }); }
});
