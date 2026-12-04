import assert from 'node:assert/strict';
import test from 'node:test';
import { effectScope, ref, toRaw } from 'vue';
import type { Thread } from '../shared/protocol.ts';
import type { ReferenceExcerptEntry, ThreadSearchHit, TurnReferences } from '../shared/references.ts';
import { createClient } from '../web/api.ts';
import { filterLocalThreads, sessionTrigger, useSessionSearch } from '../web/references.ts';
import { createViewerStore } from '../web/store.ts';

const thread: Thread = { id: 'target', cwd: '/project/a', name: 'Current', turns: [] };
const source = { id: 'source', title: 'Research notes', cwd: '/project/b', runtimeId: 'codex' };
const entries: ReferenceExcerptEntry[] = [
  { turnId: 'first', itemId: 'x', type: 'agentMessage', role: 'assistant', text: 'answer' },
  { turnId: 'second', itemId: 'x', type: 'reasoning', role: 'reasoning', text: 'thought' },
];
const selected = entries.map(({ turnId, itemId }) => ({ turnId, itemId }));

function setup(saved = new Map<string, string>()) {
  const calls: { path: string; data: unknown }[] = [];
  const client = createClient();
  client.request = async <T>(path: string, data?: unknown) => {
    calls.push({ path, data });
    if (path === '/threads/target/open') return { thread: structuredClone(thread), requests: [], seq: 0 } as T;
    if (path === '/threads/target/turns') return { referenceWarning: 'test warning' } as T;
    if (path.startsWith('/threads/search?')) return { data: [source] } as T;
    return { data: [], models: [], modes: [], skills: [], errors: {}, skillErrors: [] } as T;
  };
  const store = createViewerStore(client, {
    getItem: key => saved.get(key) ?? null,
    setItem: (key, value) => saved.set(key, value),
    removeItem: key => { saved.delete(key); },
  });
  return { client, store, calls };
}

test('session trigger requires a standalone @ token at the caret', () => {
  assert.deepEqual(sessionTrigger('@', 1), { start: 0, end: 1, query: '' });
  assert.deepEqual(sessionTrigger('查阅 @记录 ', 6), { start: 3, end: 6, query: '记录' });
  assert.deepEqual(sessionTrigger('line\n@notes', 11), { start: 5, end: 11, query: 'notes' });
  for (const text of ['foo@bar', 'https://example.test/@abc', 'foo @@bar', 'foo @bar baz']) {
    assert.equal(sessionTrigger(text, text.length), null, text);
  }
  assert.equal(sessionTrigger('foo @bar', 6), null);
});

test('local matches exclude the active session and rank current cwd, score and recency', () => {
  const threads = [
    { ...thread, name: 'matching' },
    { id: 'newer', cwd: '/project/b', name: 'matching', updatedAt: 30 },
    { id: 'older', cwd: '/project/b', name: 'matching', updatedAt: 20 },
    { id: 'boosted', cwd: '/project/a', preview: 'matching', updatedAt: 10 },
    { id: 'unrelated', cwd: '/project/c', updatedAt: 90 },
  ];
  assert.deepEqual(filterLocalThreads(threads, 'MATCHing', 'target', thread.cwd).map(hit => hit.id), ['boosted', 'newer', 'older']);
  assert.deepEqual(filterLocalThreads(threads, 'matching project/a', 'target', thread.cwd).map(hit => hit.id), ['boosted']);
});

test('session lookup merges local and server results while ignoring a stale reply', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { client, store } = setup(), scope = effectScope(), query = ref<string | null>(null);
  type SearchResponse = { data: ThreadSearchHit[]; partial?: boolean; warning?: string };
  const waiting: { response: (value: SearchResponse) => void }[] = [];
  client.request = async <T>(path: string) => {
    if (path === '/threads') return { data: [thread, { ...source, name: source.title }] } as T;
    return await new Promise<SearchResponse>(response => waiting.push({ response })) as T;
  };
  try {
    await store.loadThreads();
    const search = scope.run(() => useSessionSearch(store, () => query.value, () => thread.id, () => thread.cwd))!;
    query.value = 'research';
    assert.deepEqual(search.hits.value.map(hit => hit.id), [source.id]);
    t.mock.timers.tick(180);
    query.value = 'notes';
    t.mock.timers.tick(180);
    waiting[1]!.response({ data: [source, { ...source, id: 'remote' }, { ...source, id: thread.id }], partial: true, warning: 'Partial catalog' });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(search.hits.value.map(hit => hit.id), [source.id, 'remote']);
    assert.equal(search.warning.value, 'Partial catalog');
    waiting[0]!.response({ data: [{ ...source, id: 'stale' }], partial: true, warning: 'Stale warning' });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(search.hits.value.map(hit => hit.id), [source.id, 'remote']);
    assert.equal(search.warning.value, 'Partial catalog');
    query.value = null;
    assert.equal(search.warning.value, '');
  } finally { scope.stop(); store.dispose(); }
});

test('draft references reject stale entries and self references, dedupe and remove locally', async () => {
  const saved = new Map([['viewer-references:target', JSON.stringify([
    { version: 1, kind: 'session', sourceThreadId: 'legacy', id: 'old', title: 'Old' },
    { kind: 'excerpt', sourceThreadId: 'source', id: 'invalid', selected: [] },
  ])]]);
  const { store, calls } = setup(saved);
  try {
    await store.selectThread(thread.id);
    assert.equal(store.draft.value?.references.length, 0);
    const before = calls.length;
    assert.equal(store.attachSessionReference(thread.id, { ...source, id: thread.id }), false);
    assert.equal(store.attachSessionReference(thread.id, source), true);
    assert.equal(store.attachSessionReference(thread.id, source), false);
    assert.equal(store.attachExcerptReference(thread.id, { kind: 'excerpt', sourceThreadId: source.id, title: source.title, entries, selected }), true);
    assert.equal(store.attachSessionReference('other', source), true);
    assert.equal(store.state.currentId, thread.id);
    assert.equal(calls.length, before);

    const [session, excerpt] = store.draft.value!.references;
    store.removeReferenceEntry(excerpt!.id, selected[0]!);
    assert.deepEqual(store.draft.value?.references[1]?.selected, [selected[1]]);
    assert.deepEqual(store.draft.value?.references[1]?.entries, [entries[1]]);
    store.removeReferenceEntry(excerpt!.id, selected[1]!);
    assert.deepEqual(JSON.parse(saved.get('viewer-references:target')!).map((r: { id: string }) => r.id), [session!.id]);
    const reopened = setup(saved);
    try {
      await reopened.store.selectThread(thread.id);
      assert.equal(reopened.store.draft.value?.references[0]?.id, session!.id);
      reopened.store.removeReference(session!.id);
      assert.deepEqual(JSON.parse(saved.get('viewer-references:target')!), []);
    } finally { reopened.store.dispose(); }
  } finally { store.dispose(); }
});

test('excerpt drafts deduplicate exact position sets and persist small Unicode-safe previews', () => {
  const saved = new Map<string, string>(), {store} = setup(saved);
  const excerpt = {kind:'excerpt' as const, sourceThreadId:source.id, title:source.title, selected,
    entries:[{...entries[0]!,text:'x'.repeat(1199)+'😀'+'a'.repeat(2_000_000)},entries[1]!]};
  try {
    assert.equal(store.attachExcerptReference(thread.id,excerpt),true);
    assert.equal(store.attachExcerptReference(thread.id,{...excerpt,selected:[selected[1]!,selected[0]!,selected[1]!]}),false);
    assert.equal(store.attachExcerptReference(thread.id,{...excerpt,sourceThreadId:'other'}),true);
    assert.equal(store.attachExcerptReference(thread.id,{...excerpt,selected:[selected[0]!]}),true);
    const persisted=JSON.parse(saved.get('viewer-references:target')!);
    assert.equal(persisted.length,3);
    assert.deepEqual(persisted[0].selected,selected);
    assert.equal(persisted[0].entries[0].text,'x'.repeat(1199)+'…');
    assert.equal(persisted[0].entries[1].text,'thought');
  } finally { store.dispose(); }
});

test('a failed reference storage write keeps the draft and shows a warning', () => {
  const store=createViewerStore(createClient(), {getItem:()=>null, removeItem:()=>{}, setItem:()=>{ throw Error('Quota exceeded'); }});
  try {
    assert.equal(store.attachSessionReference(thread.id,source),true);
    assert.equal(store.state.drafts[thread.id]?.references.length,1);
    assert.match(store.state.toast,/引用未保存到本地/);
  } finally { store.dispose(); }
});

test('forwarding can distinguish a sending destination draft from the current draft', async () => {
  const {store}=setup();
  try {
    await store.selectThread(thread.id);
    store.attachSessionReference('other-target',source);
    Object.assign(toRaw(store.state.drafts['other-target']!), {sending:true});
    assert.equal(store.isSending('other-target'),true);
    assert.equal(store.isSending(thread.id),false);
    assert.equal(store.isSending('no-draft'),false);
  } finally { store.dispose(); }
});

test('reference notices update existing entities and reference-only flushes send structured inputs', async () => {
  const saved = new Map([['viewer-queued:target', JSON.stringify([{
    id: 'queued', turnId: 'waiting', text: '', attachments: [], skills: [],
    references: [{ id: 'draft-excerpt', kind: 'excerpt', sourceThreadId: source.id, title: source.title, selected, entries }],
  }])]]);
  const { store, calls } = setup(saved);
  try {
    store.receive({ method: 'viewer/online', params: { online: true } });
    await store.selectThread(thread.id);
    const references: TurnReferences[] = [{ messageId: 'old-message', legacyText: 'visible text', references: [] }];
    const revision = store.state.revisions[thread.id]!;
    const before = calls.length;
    store.receive({ method: 'viewer/referencesChanged', params: { threadId: thread.id, turnReferences: references }, seq: 2 });
    assert.deepEqual(store.current.value?.turnReferences, references);
    assert.equal(store.state.revisions[thread.id], revision + 1);
    assert.equal(calls.length, before);

    assert.deepEqual(await store.searchThreads('some notes', '/path with space', 7), {data:[source]});
    const url = new URL(calls.at(-1)!.path, 'http://localhost');
    assert.deepEqual(Object.fromEntries(url.searchParams), { q: 'some notes', cwd: '/path with space', limit: '7' });
    assert.equal(calls.at(-1)!.data, undefined);
    store.attachSessionReference(thread.id, source);
    assert.equal(store.canSend.value, true);
    assert.equal(await store.send(), true);
    const submitted = calls.find(call => call.path === '/threads/target/turns')!.data as {
      text: string; clientMessageId: string; batchId: string; references: unknown[]; queued: { references: unknown[] }[];
    };
    assert.equal(submitted.text, '');
    assert.match(submitted.batchId, /^[\da-f-]{36}$/);
    assert.equal(submitted.clientMessageId, submitted.batchId);
    assert.deepEqual(submitted.references, [{ kind: 'session', sourceThreadId: source.id }]);
    assert.deepEqual(submitted.queued[0]?.references, [{ kind: 'excerpt', sourceThreadId: source.id, selected }]);
    assert.equal(store.draft.value?.references.length, 0);
    assert.equal(store.draft.value?.error, 'test warning');
  } finally { store.dispose(); }
});
