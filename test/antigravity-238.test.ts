import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { AppServer } from '../server/adapter.ts';
import { serve } from '../server/main.ts';
import { RuntimeServers } from '../server/runtimes.ts';
import { generateTitle } from '../server/title.ts';
import { VaultAssistant } from '../server/vault.ts';
import { usageFrom } from '../shared/protocol.ts';
import type { Obj } from '../shared/protocol.ts';

const reset = {
  resetId: 'weekly', displayLabel: 'Weekly reset', expireTime: '2026-12-31T00:00:00Z',
  remainingCount: 2, claimable: true, bucketIds: ['google-weekly'],
};
const emptyUsage = { weekly: null, resetCount: null };
const fakeServer = () => new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] });

test('usageFrom preserves the existing shape and normalizes valid camelCase banked reset entries', () => {
  assert.deepEqual(usageFrom({}), emptyUsage);
  assert.deepEqual(usageFrom({ bankedResets: [] }), emptyUsage);
  assert.deepEqual(usageFrom({ bankedResets: [null, [], {}, { resetId: ' ' }, { resetId: 8 }] }), emptyUsage);
  assert.deepEqual(usageFrom({ bankedResets: [
    reset, null, { resetId: 'locked', ineligibleReason: 'PLAN_MANAGER_ONLY', claimable: false },
    { resetId: 'partial', displayLabel: 4, claimable: 'yes', remainingCount: -1, bucketIds: [4, 'external'] },
  ] }), { ...emptyUsage, bankedResets: [
    reset, { resetId: 'locked', ineligibleReason: 'PLAN_MANAGER_ONLY', claimable: false },
    { resetId: 'partial', bucketIds: ['external'] },
  ] });
});

test('RuntimeServers preserves Antigravity resets alongside Codex quotas and routes new calls', async () => {
  const codex = new AppServer(), google = new AppServer();
  const calls: [string, Obj][] = [];
  const c = { limitId: 'codex', secondary: { usedPercent: 45, windowDurationMins: 10080 } };
  const g = { limitId: 'antigravity-google', primary: { usedPercent: 90, windowDurationMins: 300 } };
  codex.call = async method => {
    assert.equal(method, 'account/rateLimits/read');
    return { rateLimits: c, rateLimitResetCredits: { availableCount: 3 } };
  };
  google.call = async (method, params = {}) => {
    calls.push([method, params]);
    return { rateLimits: g, bankedResets: [reset] };
  };
  const runtime = new RuntimeServers(codex, google);
  const merged = await runtime.call('account/rateLimits/read');
  assert.deepEqual(merged.rateLimits, c);
  assert.deepEqual(merged.rateLimitsByLimitId, { codex: c, 'antigravity-google': g });
  assert.equal(usageFrom(merged).resetCount, 3);
  assert.deepEqual(usageFrom(merged).bankedResets, [reset]);

  const notices: Obj[] = [];
  runtime.on('notice', n => notices.push(n.params));
  google.emit('notice', { method: 'account/rateLimits/updated', params: { rateLimits: g, bankedResets: [reset] } });
  google.emit('notice', { method: 'account/rateLimits/updated', params: { bankedResets: [] } });
  assert.deepEqual(notices, [
    { rateLimitsByLimitId: { 'antigravity-google': g }, bankedResets: [reset] },
    { runtimeId: 'antigravity', rateLimitsByLimitId: {}, bankedResets: [] },
  ]);

  await runtime.call('account/rateLimits/claimBankedReset', { resetId: 'weekly' });
  await runtime.call('account/rateLimits/claimBankedReset', { runtimeId: 'antigravity', resetId: 'weekly' });
  await runtime.call('model/respond', { runtimeId: 'antigravity', prompt: 'choose the default model' });
  await runtime.call('model/respond', { model: 'antigravity/mock', prompt: 'choose mock' });
  assert.deepEqual(calls, [
    ['account/rateLimits/read', {}],
    ['account/rateLimits/claimBankedReset', { resetId: 'weekly' }],
    ['account/rateLimits/claimBankedReset', { resetId: 'weekly' }],
    ['model/respond', { prompt: 'choose the default model' }],
    ['model/respond', { model: 'mock', prompt: 'choose mock' }],
  ]);
});

test('Antigravity title generation uses the warm client with a structured prompt', async () => {
  const codex = new AppServer(), google = new AppServer();
  codex.call = codex.fork = google.fork = () => assert.fail('unexpected Codex call or worker');
  const parent = new RuntimeServers(codex, google);
  google.call = async (method, params = {}) => {
    assert.equal(method, 'model/respond');
    assert.equal(params.model, 'mock');
    assert.equal(params.runtimeId, undefined);
    assert.match(String(params.systemPrompt), /Treat the user message as quoted task data/);
    assert.deepEqual(JSON.parse(String(params.prompt)), { task: 'x'.repeat(8000) });
    assert.deepEqual(params.outputSchema, {
      type: 'object', properties: { title: { type: 'string' } }, required: ['title'], additionalProperties: false,
    });
    return { text: '{"title":"概括任务目的"}' };
  };
  assert.equal(await generateTitle(parent, 'x'.repeat(8010), 'antigravity/mock'), '概括任务目的');
  assert.equal(parent.listenerCount('offline'), 0);
  assert.equal(parent.listenerCount('runtimeOffline'), 0);
});

test('Antigravity title generation isolates fallback to unsupported methods', async () => {
  const parent = new AppServer();
  let forks = 0;
  parent.fork = runtime => {
    assert.equal(runtime, 'antigravity');
    forks++;
    return fakeServer();
  };
  for (const error of [
    Object.assign(new Error('Unavailable'), { rpcCode: -32601 }),
    new Error('model/respond requires Antigravity App core 2.38.0 or newer'),
  ]) {
    parent.call = async () => { throw error; };
    assert.equal(await generateTitle(parent, '概括任务', undefined, 'antigravity'), '概括任务目的');
  }
  assert.equal(forks, 2);
  for (const text of ['not JSON', '{"title":""}', JSON.stringify({ title: 'x'.repeat(41) }), '{"title":"a\\nb"}']) {
    parent.call = async () => ({ text });
    await assert.rejects(generateTitle(parent, '任务', 'antigravity/mock'));
  }
  const failure = Object.assign(new Error('native model request failed'), { rpcCode: -32000 });
  parent.call = async () => { throw failure; };
  await assert.rejects(generateTitle(parent, '任务', 'antigravity/mock'), error => error === failure);
  parent.call = async () => new Promise(() => {});
  const interrupted = generateTitle(parent, '任务', 'antigravity/mock');
  parent.emit('runtimeOffline', 'antigravity');
  await assert.rejects(interrupted, /自动标题生成未完成/);
  assert.equal(forks, 2);
  assert.equal(parent.listenerCount('offline'), 0);
  assert.equal(parent.listenerCount('runtimeOffline'), 0);
});

test('claim-banked-reset validates, excludes plugin callers, serializes and publishes usage changes', async () => {
  const dir = await mkdtemp('/tmp/viewer-banked-reset-api-');
  const google = new AppServer();
  let start!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { start = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const calls: Obj[] = [];
  let fail = false;
  google.call = async (method, params = {}) => {
    assert.equal(method, 'account/rateLimits/claimBankedReset');
    calls.push(params);
    start();
    await held;
    if (fail) throw Error('native claim failed');
    return { bankedResets: [null, { ...reset, remainingCount: 1 }] };
  };
  const app = await serve({ roots: [dir], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0, adapter: fakeServer(), antigravity: google });
  const stream = new AbortController();
  try {
    const cookie = (await fetch(app.launchUrl, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0];
    const data = { confirm: true, resetId: reset.resetId, requestId: randomUUID() };
    const pluginToken = randomUUID();
    const vault = new VaultAssistant(dir + '/data');
    try {
      vault.db.prepare('INSERT INTO vaults VALUES(?,?,?,?,?)').run('plugin', 'Test', dir, 'D:\\test', createHash('sha256').update(pluginToken).digest('hex'));
    } finally { vault.close(); }
    const post = (body: Obj, plugin = false) => fetch(app.origin + '/api/usage/claim-banked-reset', {
      method: 'POST',
      headers: { origin: app.origin, 'Content-Type': 'application/json', ...(plugin ? { authorization: 'Bearer ' + pluginToken } : { cookie }) },
      body: JSON.stringify(body),
    });
    for (const invalid of [{}, { ...data, confirm: undefined }, { ...data, resetId: ' ' }, { ...data, requestId: undefined }, { ...data, requestId: 'invalid' }]) {
      assert.equal((await post(invalid)).status, 400);
    }
    assert.equal((await post(data, true)).status, 403);
    assert.equal(calls.length, 0);

    const events = await fetch(app.origin + '/api/events', {
      headers: { cookie }, signal: AbortSignal.any([stream.signal, AbortSignal.timeout(5000)]),
    });
    assert.equal(events.status, 200);
    const reader = events.body!.pipeThrough(new TextDecoderStream()).getReader();
    const usageChanged = async () => {
      let buffer = '';
      while (!buffer.includes('"method":"viewer/usageChanged"')) {
        const next = await reader.read();
        assert.equal(next.done, false);
        buffer += next.value;
      }
    };
    const pending = post(data);
    await entered;
    assert.equal((await post({ ...data, requestId: randomUUID() })).status, 409);
    release();
    const response = await pending;
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ...emptyUsage, bankedResets: [{ ...reset, remainingCount: 1 }] });
    await usageChanged();

    fail = true;
    assert.equal((await post(data)).status, 502);
    await usageChanged();
    assert.deepEqual(calls, Array(2).fill({ resetId: reset.resetId, requestId: data.requestId }));
  } finally {
    release();
    stream.abort();
    await app.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
