import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { agentTree, mergeAgentHistory } from '../shared/agents.ts';
import type { Obj, Thread } from '../shared/protocol.ts';
import { AppServer } from '../server/adapter.ts';
import { serve } from '../server/main.ts';

test('agent hierarchy separates dispatch completion from execution and retains unknown states', () => {
  const root: Thread = { id: 'root', cwd: '/tmp', turns: [{ id: 'dispatch', status: 'completed', items: [{ id: 'spawn', type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'completed', receiverThreadIds: ['a', 'missing'], prompt: 'check tests', agentsStates: { a: { status: 'completed' } } }] }] };
  const child: Thread = { id: 'a', cwd: '/tmp', parentThreadId: 'root', agentNickname: 'Alpha', status: { type: 'active' } };
  const grandchild: Thread = { id: 'b', cwd: '/tmp', source: { subAgent: { thread_spawn: { parent_thread_id: 'a' } } }, status: { type: 'notLoaded' } };
  const unrelated: Thread = { id: 'other', cwd: '/tmp', parentThreadId: 'elsewhere' };
  const tree = agentTree(root, [child, grandchild, unrelated]);
  assert.deepEqual(tree.map(a => [a.id, a.depth, a.state]), [['a', 0, 'running'], ['b', 1, 'unknown'], ['missing', 0, 'unknown']]);
  assert.equal(tree[0]!.task, 'check tests');
  assert.equal(agentTree(root, [child], new Set(['a']))[0]!.state, 'waiting');
  child.status = { type: 'idle' }; child.turns = [{ id: 'work', status: 'failed', items: [] }];
  assert.equal(agentTree(root, [child])[0]!.state, 'errored');
  child.turns[0]!.status = 'interrupted'; assert.equal(agentTree(root, [child])[0]!.state, 'interrupted');
});

test('agent tree keeps depth-first ordering across 200 nested agents', () => {
  const root: Thread = { id: 'root', cwd: '/tmp' };
  const threads: Thread[] = Array.from({ length: 200 }, (_, depth) => ({
    id: 'child-' + depth, cwd: root.cwd, parentThreadId: depth ? 'child-' + (depth - 1) : root.id,
  }));
  const siblings: Thread[] = [
    { id: 'first', cwd: root.cwd, parentThreadId: root.id },
    { id: 'last', cwd: root.cwd, parentThreadId: root.id },
  ];
  const tree = agentTree(root, [siblings[0]!, ...threads.slice().reverse(), siblings[1]!]);
  assert.deepEqual(tree.map(({ id, parentId, depth }) => [id, parentId, depth]), [
    ['first', root.id, 0],
    ...threads.map(({ id, parentThreadId }, depth) => [id, parentThreadId, depth]),
    ['last', root.id, 0],
  ]);
});

test('agent tree exposes a trimmed failure reason from the failed turn', () => {
  const root: Thread = { id: 'root', cwd: '/tmp' };
  const child: Thread & { agentError: string } = {
    id: 'child', cwd: '/tmp', parentThreadId: root.id, agentError: 'Thread fallback',
    turns: [{ id: 'work', status: 'failed', items: [], error: { message: '  structured result is not JSON  ' } }],
  };
  const node = agentTree(root, [child])[0]!;
  assert.equal(node.state, 'errored');
  assert.equal(node.error, 'structured result is not JSON');
  assert.equal(node.summary, '');
  child.turns![0]!.error = null;
  assert.equal(agentTree(root, [child])[0]!.error, 'Thread fallback');
});

test('agent summary combines final replies from the latest answer turn', () => {
  const root: Thread = { id: 'root', cwd: '/tmp' };
  const child: Thread = {
    id: 'child', cwd: '/tmp', parentThreadId: root.id,
    turns: [{ id: 'work', status: 'completed', items: [
      { id: 'progress', type: 'agentMessage', phase: 'commentary', text: 'Still checking' },
      { id: 'main', type: 'agentMessage', phase: 'final_answer', text: ' Main answer ' },
      { id: 'followup', type: 'agentMessage', phase: 'final_answer', text: ' Follow-up note ' },
    ] }],
  };
  assert.equal(agentTree(root, [child])[0]!.summary, 'Main answer\n\nFollow-up note');
});

test('a stale rollout cannot erase live output; a later snapshot repairs missed completion', () => {
  const live: Thread = { id: 'a', cwd: '/tmp', status: { type: 'active' }, turns: [{ id: 'work', status: 'inProgress', items: [{ id: 'answer', type: 'agentMessage', text: 'live output' }] }] };
  const fresh = structuredClone(live); fresh.turns![0]!.items[0]!.text = 'live';
  fresh.turns!.unshift({ id: 'older', status: 'completed', items: [] });
  const merged = mergeAgentHistory(fresh, live, true);
  assert.equal(merged.turns!.at(-1)!.items[0]!.text, 'live output'); assert.equal(merged.turns!.length, 2);
  fresh.status = { type: 'idle' }; fresh.turns!.at(-1)!.status = 'completed'; fresh.turns!.at(-1)!.items[0]!.text = 'live output finished';
  assert.equal(mergeAgentHistory(fresh, live, false).turns!.at(-1)!.status, 'completed');
  assert.equal(mergeAgentHistory(fresh, live, false).turns!.at(-1)!.items[0]!.text, 'live output finished');
  assert.equal(mergeAgentHistory(fresh, live, true).status!.type, 'active');
});

test('mergeAgentHistory preserves concurrent reasoning summaries across refresh and prefers authoritative completed snapshots', () => {
  const sparseLive = JSON.parse(JSON.stringify({
    id: 'a', cwd: '/tmp', status: { type: 'active' },
    turns: [{
      id: 'work', status: 'inProgress', items: [
        { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'question' }] },
        { id: 'r1', type: 'reasoning', viewerState: 'running', summary: [undefined, 'sec'], content: [undefined, 'raw-2'] },
      ],
    }],
  })) as Thread;

  // Authoritative completed refresh repairs missing earlier summary parts and clears running viewerState.
  const completed: Thread = {
    id: 'a', cwd: '/tmp', status: { type: 'idle' },
    turns: [{
      id: 'work', status: 'completed', items: [
        { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'question' }] },
        { id: 'r1', type: 'reasoning', summary: ['first', 'second'], content: ['raw-1', 'raw-2 full'] as unknown as Obj[] },
      ],
    }],
  };
  const repaired = mergeAgentHistory(completed, sparseLive, false);
  assert.deepEqual(repaired.turns![0]!.items[0]!.content, [{ type: 'text', text: 'question' }]);
  assert.deepEqual(repaired.turns![0]!.items[1]!.summary, ['first', 'second']);
  assert.deepEqual(repaired.turns![0]!.items[1]!.content, ['raw-1', 'raw-2 full']);
  assert.equal(repaired.turns![0]!.items[1]!.viewerState, 'completed');

  // Rewritten/normalized completed summary also wins when no newer live event arrived during fetch.
  const normalized = structuredClone(completed);
  normalized.turns![0]!.items[1]!.summary = ['Normalized A', 'Normalized B'];
  assert.deepEqual(mergeAgentHistory(normalized, sparseLive, false).turns![0]!.items[1]!.summary, ['Normalized A', 'Normalized B']);

  // Empty or omitted rollout summary on completion never erases streamed summaries and cleans JSON null holes.
  const emptyCompleted = structuredClone(completed);
  emptyCompleted.turns![0]!.items[1]!.summary = [];
  const preserved = mergeAgentHistory(emptyCompleted, sparseLive, false).turns![0]!.items[1]!.summary!;
  assert.deepEqual(Array.from(preserved), [undefined, 'sec']);
  const omittedCompleted = structuredClone(completed);
  delete omittedCompleted.turns![0]!.items[1]!.summary;
  assert.deepEqual(Array.from(mergeAgentHistory(omittedCompleted, sparseLive, false).turns![0]!.items[1]!.summary!), [undefined, 'sec']);

  // Partial completed rollout keeps authoritative entries without dropping live-only parts at other indices.
  const partialCompleted = structuredClone(completed);
  partialCompleted.turns![0]!.items[1]!.summary = ['first', null as unknown as string];
  assert.deepEqual(mergeAgentHistory(partialCompleted, sparseLive, false).turns![0]!.items[1]!.summary, ['first', 'sec']);

  // During active concurrent streaming, element-wise prefix merge keeps the furthest text at every index.
  const mixedFresh: Thread = {
    id: 'a', cwd: '/tmp', status: { type: 'active' },
    turns: [{ id: 'work', status: 'inProgress', items: [{ id: 'r1', type: 'reasoning', summary: ['first full', 's'] }] }],
  };
  const mixedLive: Thread = {
    id: 'a', cwd: '/tmp', status: { type: 'active' },
    turns: [{ id: 'work', status: 'inProgress', items: [{ id: 'r1', type: 'reasoning', viewerState: 'running', summary: [undefined as unknown as string, 'second live'] }] }],
  };
  const merged = mergeAgentHistory(mixedFresh, mixedLive, true);
  assert.deepEqual(merged.turns![0]!.items[0]!.summary, ['first full', 'second live']);
  assert.equal(merged.turns![0]!.items[0]!.viewerState, 'running');
});

test('subagent reads include nested history, enforce directory boundaries and never resume or execute', async () => {
  const dir = await mkdtemp('/tmp/viewer-agents-'), adapter = new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] });
  const app = await serve({ roots: [dir], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0, adapter });
  try {
    const login = await fetch(app.launchUrl, { redirect: 'manual' }), cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const get = (route: string) => fetch(app.origin + '/api' + route, { headers: { Cookie: cookie } });
    const root = (await adapter.call('thread/start', { cwd: dir })).thread as Thread;
    await adapter.call('mock/agent', { threadId: root.id, id: 'child', silent: true });
    await adapter.call('mock/agent', { threadId: 'child', id: 'grandchild', silent: true });
    await adapter.call('mock/agent', { threadId: root.id, id: 'outside', cwd: '/etc', silent: true });
    const calls: string[] = [], call = adapter.call.bind(adapter);
    adapter.call = async (method, params) => { calls.push(method); return call(method, params); };
    const list = await (await get(`/threads/${root.id}/subagents`)).json();
    assert.deepEqual(list.data.map((t: Thread) => t.id), ['child', 'grandchild']);
    const ordinary = await (await get('/threads')).json(); assert.deepEqual(ordinary.data.map((t: Thread) => t.id), [root.id]);
    await get('/threads/child?refresh=1');
    await call('mock/agentEvent', { threadId: 'child', delta: 'live output' });
    const snapshot = await (await get('/threads/child?refresh=1')).json();
    assert.equal(snapshot.thread.turns.at(-1).items.at(-1).text, 'live output');
    assert.equal((await get('/threads/outside?refresh=1')).status, 403);
    assert.ok(calls.every(m => ['thread/read', 'thread/list', 'thread/goal/get'].includes(m)), calls.join(','));
  } finally { await app.stop(); await rm(dir, { recursive: true, force: true }); }
});
