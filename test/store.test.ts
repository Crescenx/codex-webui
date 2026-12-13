import test from 'node:test';
import assert from 'node:assert/strict';
import { createViewerStore } from '../web/store.ts';
import { createClient } from '../web/api.ts';
import type { Snapshot, Update } from '../web/api.ts';
import { usageFrom } from '../shared/protocol.ts';
import { runtimeCapabilities } from '../shared/runtime.ts';
import type { Item, Thread } from '../shared/protocol.ts';

function deferred<T>() { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((a,b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
const thread = (id: string): Thread => ({ id, cwd: '/tmp/' + id, name: id, status: { type: 'idle' }, settings: { model: 'mock', effort: null, mode: 'default' }, turns: [] });
const snapshot = (id: string, seq = 0): Snapshot => ({ thread: thread(id), requests: [], seq });
const catalog = { models: [{ model: 'mock', displayName: 'Mock', supportedReasoningEfforts: [], defaultReasoningEffort: null }], modes: [{ mode: 'default', name: '普通' }], skills: [], errors: {}, skillErrors: [] };
function setup(nextCursor: string | null = null, {
  saved = new Map<string, string>(), storagePrefix = '', records = [thread('a'), thread('b')],
} = {}) {
  const pending: { path: string; data: unknown; signal?: AbortSignal; job: ReturnType<typeof deferred<unknown>> }[] = [];
  let listener: (n: Update, eventId: string) => void = () => {};
  let subscriptions = 0, disposals = 0;
  const held = new Set<string>();
  const calls: string[] = [];
  const client = createClient();
  client.request = async <T>(path: string, data?: unknown, signal?: AbortSignal): Promise<T> => {
    calls.push(path);
    if (path === '/watchdogs' && !held.has(path)) return {data:[]} as T;
    if (path.endsWith('/subagents') && !held.has(path)) return {data:[]} as T;
    if (path === '/usage' && !held.has(path)) return { weekly: null, resetCount: 2 } as T;
    if (path === '/threads' && data === undefined && !held.has(path)) return { data: structuredClone(records), nextCursor } as T;
    if (path.startsWith('/controls') && !held.has(path)) return catalog as T;
    const job = deferred<unknown>(); pending.push({ path, data, signal, job }); return await job.promise as T;
  };
  client.subscribe = update => { subscriptions++; listener = update; update({ method: 'viewer/resync', params: { online: true } }, 'one:0'); };
  client.dispose = () => { disposals++; };
  const store = createViewerStore(client, {
    getItem: k => saved.get(storagePrefix + k) ?? null,
    setItem: (k,v) => { saved.set(storagePrefix + k,v); },
    removeItem: k => { saved.delete(storagePrefix + k); },
  }, { storagePrefix });
  store.start();
  return { store, pending, held, records, calls, saved, emit: (n: Update, epoch = 'one') => {
    const record = records.find(t => t.id === n.params.threadId);
    if (record && n.method === 'thread/name/updated') record.name = n.params.threadName as string;
    listener(n, epoch + ':' + (n.seq ?? 0));
  }, counts: () => ({ subscriptions, disposals }) };
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

async function select(h: ReturnType<typeof setup>, id: string) {
  const opening = h.store.selectThread(id);
  h.pending.findLast(p => p.path === '/threads/' + id + '/open')!.job.resolve({
    ...snapshot(id), thread: structuredClone(h.records.find(t => t.id === id)!),
  });
  await opening;
}

test('first list establishes a read baseline while later background completions are unread', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const h = setup(null, { records: [{ ...thread('a'), updatedAt: 100 }, { ...thread('b'), updatedAt: 900 }] });
  try {
    await tick();
    assert.equal(h.saved.get('viewer-read-baseline'), '900');
    assert.deepEqual(h.store.threads.value.map(t => h.store.status(t)[0]), ['idle', 'idle']);
    t.mock.timers.tick(1000);
    h.emit({ method: 'turn/completed', params: { threadId: 'b', turn: { id: 'done', status: 'completed', items: [] } }, seq: 1 });
    await tick();
    assert.equal(h.store.status(h.store.state.entities.b)[0], 'unread');
  } finally { h.store.dispose(); }
});

test('opening a thread ahead of the browser clock keeps it read after switching away', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const h = setup();
  try {
    await tick();
    h.records[0].updatedAt = 1600;
    await h.store.loadThreads();
    const status = () => h.store.status(h.store.state.entities.a)[0];
    assert.equal(status(), 'unread');
    await select(h, 'a');
    await select(h, 'b');
    assert.equal(status(), 'idle');
    assert.equal(JSON.parse(h.saved.get('viewer-read')!).a, 1600);
  } finally { h.store.dispose(); }
});

test('resync, list refresh, and hybrid events keep the viewed thread read', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const h = setup();
  try {
    await tick();
    await select(h, 'a');
    h.records[0].updatedAt = 1600;
    const resync = h.store.resync();
    h.pending.findLast(p => p.path === '/threads/a/open')!.job.resolve({ ...snapshot('a'), thread: structuredClone(h.records[0]) });
    await resync;
    assert.equal(h.store.state.read.a, 1600);
    h.records[0].updatedAt++;
    await h.store.loadThreads();
    assert.equal(h.store.state.read.a, 1601);
    for (const [index, method] of ['viewer/hybridChanged', 'viewer/hybridMetadata'].entries()) {
      h.records[0].updatedAt++;
      h.emit({ method, params: { threadId: 'a', thread: structuredClone(h.records[0]) }, seq: index + 1 });
      assert.equal(h.store.state.read.a, h.records[0].updatedAt);
    }
    await select(h, 'b');
    assert.equal(h.store.status(h.store.state.entities.a)[0], 'idle');
  } finally { h.store.dispose(); }
});

test('fast switching and a failed open still mark the old thread read and visited', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const h = setup();
  try {
    await tick();
    h.records[0].updatedAt = 1600;
    await h.store.loadThreads();
    const opening = h.store.selectThread('a');
    await select(h, 'b');
    assert.equal(h.store.status(h.store.state.entities.a)[0], 'idle');
    h.pending.find(p => p.path === '/threads/a/open')!.job.reject(new Error('open unavailable'));
    await opening;
    assert.equal(h.store.status(h.store.state.entities.a)[0], 'idle');
    assert.ok(h.store.state.visited.a > 1600);
  } finally { h.store.dispose(); }
});

test('cross-tab writes merge newer markers and sync only matching host keys', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const target = new EventTarget(), documentBefore = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {
    defaultView: target, addEventListener() {}, removeEventListener() {},
  } });
  const prefix = 'viewer-host:remote:', saved = new Map<string, string>();
  const h = setup(null, { saved, storagePrefix: prefix });
  const storageEvent = (key: string | null) => target.dispatchEvent(Object.assign(new Event('storage'), { key }));
  try {
    await tick();
    await select(h, 'b');
    saved.set(prefix + 'viewer-read', JSON.stringify({ a: 1800, b: 1900 }));
    saved.set(prefix + 'viewer-visited', JSON.stringify({ a: 2000, b: 2100 }));
    await select(h, 'a');
    assert.deepEqual(JSON.parse(saved.get(prefix + 'viewer-read')!), { a: 1800, b: 1900 });
    assert.deepEqual(JSON.parse(saved.get(prefix + 'viewer-visited')!), { a: 2100.001, b: 2100 });

    saved.set(prefix + 'viewer-read', JSON.stringify({ a: 1750, b: 2200 }));
    storageEvent('viewer-read');
    assert.equal(h.store.state.read.b, 1900);
    storageEvent(prefix + 'viewer-read');
    assert.deepEqual(h.store.state.read, { a: 1800, b: 2200 });
    saved.set(prefix + 'viewer-visited', JSON.stringify({ a: 1800, b: 2300 }));
    saved.set(prefix + 'viewer-read-baseline', '1700');
    storageEvent(null);
    assert.deepEqual(h.store.state.visited, { a: 2100.001, b: 2300 });
    assert.equal(h.store.state.readBaseline, 1700);
    h.store.dispose();
    saved.set(prefix + 'viewer-read-baseline', '2400');
    storageEvent(null);
    assert.equal(h.store.state.readBaseline, 1700);
  } finally {
    h.store.dispose();
    if (documentBefore) Object.defineProperty(globalThis, 'document', documentBefore);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

test('mark all read persists a baseline across reload and clears individual markers', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const h = setup();
  try {
    await tick();
    h.records[0].updatedAt = 1500;
    h.records[1].updatedAt = 1600;
    await h.store.loadThreads();
    assert.deepEqual(h.store.threads.value.map(t => h.store.status(t)[0]), ['unread', 'unread']);
    h.store.markAllRead();
    assert.deepEqual(h.store.threads.value.map(t => h.store.status(t)[0]), ['idle', 'idle']);
    assert.equal(h.saved.get('viewer-read-baseline'), '1600');
    assert.equal(h.saved.get('viewer-read'), '{}');
    const reloaded = setup(null, { saved: h.saved, records: h.records });
    try {
      await tick();
      assert.deepEqual(reloaded.store.threads.value.map(t => reloaded.store.status(t)[0]), ['idle', 'idle']);
    } finally { reloaded.store.dispose(); }
  } finally { h.store.dispose(); }
});

test('recent visits outrank skewed server timestamps and remain bounded across reload', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const h = setup(null, { records: [{ ...thread('a'), updatedAt: 900 }, { ...thread('b'), updatedAt: 1600 }] });
  try {
    await tick();
    const seed = Object.fromEntries(Array.from({ length: 1005 }, (_, i) => ['old-' + i, i + 1]));
    h.saved.set('viewer-visited', JSON.stringify({ ...seed, invalid: '3000', negative: -1 }));
    await select(h, 'a');
    const visit = h.store.activityAt(h.records[0]);
    assert.ok(visit > h.store.activityAt(h.records[1]));
    assert.equal(Object.keys(h.store.state.visited).length, 1000);
    assert.equal(h.store.state.visited['old-5'], undefined);
    assert.equal(h.store.state.visited['old-6'], 7);
    assert.equal(h.store.state.visited.invalid, undefined);
    const reloaded = setup(null, { saved: h.saved, records: h.records });
    try {
      await tick();
      assert.equal(reloaded.store.activityAt(h.records[0]), visit);
      assert.ok(reloaded.store.activityAt(h.records[0]) > reloaded.store.activityAt(h.records[1]));
    } finally { reloaded.store.dispose(); }
  } finally { h.store.dispose(); }
});

test('invalid pagination cursor is replaced by a new first-page cursor', async () => {
  const h = setup('page2');
  try {
    await tick();
    const firstPage = h.store.loadThreads(true);
    h.pending[0].job.resolve({ data: [thread('older')], nextCursor: 'stale' });
    await firstPage;
    const failedPage = h.store.loadThreads(true);
    h.pending[1].job.reject(new Error('Invalid cursor'));
    await failedPage;
    assert.equal(h.store.state.listError, 'Invalid cursor');
    assert.equal(h.store.state.cursor, 'stale');
    await h.store.loadThreads();
    assert.equal(h.store.state.cursor, 'page2');
    assert.equal(h.store.state.listError, '');
    const recovered = h.store.loadThreads(true);
    assert.equal(h.pending[2].path, '/threads?cursor=page2');
    h.pending[2].job.resolve({ data: [thread('recovered')], nextCursor: null });
    await recovered;
    assert.ok(h.store.state.ids.includes('recovered'));
  } finally { h.store.dispose(); }
});

test('server-behind-browser clock skew still surfaces new background completions without false unread history', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 2_000_000 });
  const h = setup(null, { records: [{ ...thread('a'), updatedAt: 1500 }, { ...thread('b'), updatedAt: 1400 }] });
  try {
    await tick();
    assert.equal(h.store.state.readBaseline, 1500);
    assert.deepEqual(h.store.threads.value.map(item => h.store.status(item)[0]), ['idle', 'idle']);
    h.records[1].updatedAt = 1510;
    await h.store.loadThreads();
    assert.equal(h.store.status(h.store.state.entities.b)[0], 'unread');
    await select(h, 'b');
    await select(h, 'a');
    assert.equal(h.store.status(h.store.state.entities.b)[0], 'idle');
    h.records[1].updatedAt = 1520;
    await h.store.loadThreads();
    assert.equal(h.store.status(h.store.state.entities.b)[0], 'unread');
    h.store.markAllRead();
    assert.equal(h.store.state.readBaseline, 1520);
    assert.equal(h.store.status(h.store.state.entities.b)[0], 'idle');
    h.records[1].updatedAt = 1530;
    await h.store.loadThreads();
    assert.equal(h.store.status(h.store.state.entities.b)[0], 'unread');
  } finally { h.store.dispose(); }
});

test('dual-runtime invalid cursor returned in runtimeErrors recovers on first-page refresh', async () => {
  const h = setup('page2');
  try {
    await tick();
    const firstPage = h.store.loadThreads(true);
    h.pending[0].job.resolve({ data: [thread('older')], nextCursor: 'stale-composite' });
    await firstPage;
    const partialFail = h.store.loadThreads(true);
    h.pending[1].job.resolve({ data: [], nextCursor: 'stale-composite', runtimeErrors: { antigravity: 'invalid cursor' } });
    await partialFail;
    assert.match(h.store.state.listError, /invalid cursor/i);
    await h.store.loadThreads();
    assert.equal(h.store.state.cursor, 'page2');
    assert.equal(h.store.state.listError, '');
  } finally { h.store.dispose(); }
});

test('native execution uncertainty gates sends even without a top-level uncertain flag',async()=>{
  const h=setup();
  try {
    await tick();const opening=h.store.selectThread('a');await tick();
    h.pending.find(p=>p.path==='/threads/a/open')!.job.resolve({...snapshot('a'),thread:{...thread('a'),executionUncertain:true}});
    await opening;
    assert.equal(h.store.draft.value?.uncertain,true);assert.equal(h.store.canSend.value,false);
  } finally {h.store.dispose();}
});

test('partial model refresh preserves known context capability and clears errors on recovery', async () => {
  const h=setup();
  try {
    await tick();
    h.held.add('/controls?threadId=a&section=settings');
    const opening=h.store.selectThread('a');await tick();
    h.pending.find(p=>p.path==='/threads/a/open')!.job.resolve({...snapshot('a'),thread:{...thread('a'),contextManagement:true}});
    await opening;await tick();
    h.pending.findLast(p=>p.path.includes('section=settings'))!.job.resolve({...catalog,models:[{...catalog.models[0],supportsExperimentalContext:true}]});await tick();
    const d=h.store.state.drafts.a!;
    h.held.add('/controls?threadId=a&section=settings&refresh=true');
    const refresh=h.store.loadControls();await tick();
    h.pending.findLast(p=>p.path.includes('section=settings'))!.job.resolve({...catalog,models:[],errors:{'models:codex':'timeout'}});
    await refresh;
    assert.equal(h.store.contextBlocked.value,false);
    assert.equal(d.catalog.models[0]?.model,'mock');
    assert.equal(d.catalog.errors['models:codex'],'timeout');
    const recovery=h.store.loadControls();await tick();
    h.pending.findLast(p=>p.path.includes('section=settings'))!.job.resolve({...catalog,models:[{...catalog.models[0],supportsExperimentalContext:false}]});
    await recovery;
    assert.equal(d.catalog.errors['models:codex'],undefined);
    assert.equal(h.store.contextBlocked.value,true,'explicitly unsupported models still block sends');
  } finally { h.store.dispose(); }
});

test('agent polling keeps cached detail, yields to live SSE, and syncs after silence or completion',async t=>{
  t.mock.timers.enable({apis:['setInterval','Date'],now:10_000});
  const h=setup();
  try{
    const opening=h.store.selectThread('a');h.pending[0].job.resolve({...snapshot('a'),thread:{...thread('a'),status:{type:'active'}}});await opening;
    const child={...thread('child'),parentThreadId:'a',turns:[{id:'done',status:'completed',items:[]}]};
    h.emit({method:'thread/started',params:{thread:child},seq:1});h.store.selectAgent('child');h.store.setAgentsVisible(true);
    h.pending.findLast(p=>p.path==='/threads/child?refresh=1')!.job.resolve({...snapshot('child'),thread:child});await tick();
    const reads=()=>h.calls.filter(p=>p==='/threads/child?refresh=1').length;
    const before=reads();t.mock.timers.tick(4000);await tick();assert.equal(reads(),before);
    h.emit({method:'turn/started',params:{threadId:'child',turn:{id:'next',status:'inProgress',items:[]}},seq:2});
    t.mock.timers.tick(2000);await tick();assert.equal(reads(),before);
    h.emit({method:'item/agentMessage/delta',params:{threadId:'child',turnId:'next',itemId:'answer',delta:'live'},seq:3});
    const lists=h.calls.filter(p=>p==='/threads/a/subagents').length;
    t.mock.timers.tick(4000);await tick();assert.equal(reads(),before);
    assert.ok(h.calls.filter(p=>p==='/threads/a/subagents').length>lists);
    t.mock.timers.tick(2000);await tick();assert.equal(reads(),before+1);
    const quietRead=h.pending.findLast(p=>p.path==='/threads/child?refresh=1')!;
    h.emit({method:'turn/completed',params:{threadId:'child',turn:{id:'next',status:'completed',items:[]}},seq:4});
    quietRead.job.resolve({...snapshot('child',3),thread:child});
    await tick();assert.equal(reads(),before+2);
  }finally{h.store.dispose();}
});


test('a successfully hydrated empty idle child does not poll on subsequent ticks', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 10_000 });
  const h = setup();
  try {
    const opening = h.store.selectThread('a');
    h.pending.find(p => p.path === '/threads/a/open')!.job.resolve(snapshot('a'));
    await opening;
    const child = { ...thread('empty-child'), parentThreadId: 'a' };
    h.emit({ method: 'thread/started', params: { thread: child }, seq: 1 });
    h.store.setAgentsVisible(true);
    h.store.selectAgent(child.id);
    const route = '/threads/empty-child?refresh=1';
    h.pending.find(p => p.path === route)!.job.resolve({ ...snapshot(child.id, 1), thread: child });
    await tick();
    assert.deepEqual(h.store.selectedAgent.value?.turns, []);
    for (let i = 0; i < 5; i++) {
      t.mock.timers.tick(2000);
      await tick();
      assert.equal(h.calls.filter(path => path === route).length, 1);
    }
  } finally { h.store.dispose(); }
});

test('deselecting or switching roots releases idle child history and reselecting reloads it', async () => {
  const h = setup();
  try {
    const opening = h.store.selectThread('a');
    h.pending.find(p => p.path === '/threads/a/open')!.job.resolve(snapshot('a'));
    await opening;
    const child: Thread = {
      ...thread('child'), parentThreadId: 'a',
      turns: [{ id: 'work', status: 'completed', items: [{ id: 'answer', type: 'agentMessage', text: 'Saved answer' }] }],
    };
    h.emit({ method: 'thread/started', params: { thread: structuredClone(child) }, seq: 1 });
    const route = '/threads/child?refresh=1';
    async function hydrate() {
      h.store.selectAgent(child.id);
      h.pending.findLast(p => p.path === route)!.job.resolve({ ...snapshot(child.id, 1), thread: structuredClone(child) });
      await tick();
      assert.equal(h.store.selectedAgent.value?.turns?.[0]?.items[0]?.text, 'Saved answer');
    }
    await hydrate();
    h.store.selectAgent('');
    assert.equal(h.store.state.entities.child?.turns, undefined);
    assert.equal(h.store.state.entities.child?.preview, 'Saved answer');
    assert.equal(h.store.state.entities.child?.parentThreadId, 'a');

    await hydrate();
    assert.equal(h.calls.filter(path => path === route).length, 2);
    const switching = h.store.selectThread('b');
    assert.equal(h.store.state.entities.child?.turns, undefined);
    assert.equal(h.store.state.entities.child?.preview, 'Saved answer');
    h.pending.find(p => p.path === '/threads/b/open')!.job.resolve(snapshot('b', 1));
    await switching;
  } finally { h.store.dispose(); }
});

test('a child completion leaves the main thread list alone while a root completion refreshes it', async () => {
  const h = setup();
  try {
    const opening = h.store.selectThread('a');
    h.pending.find(p => p.path === '/threads/a/open')!.job.resolve(snapshot('a'));
    await opening;
    const child = { ...thread('child'), parentThreadId: 'a' };
    h.emit({ method: 'thread/started', params: { thread: child }, seq: 1 });
    await tick();
    const lists = () => h.calls.filter(path => path === '/threads').length;
    const before = lists();
    h.emit({ method: 'turn/completed', params: { threadId: child.id, turn: { id: 'child-work', status: 'completed', items: [] } }, seq: 2 });
    await tick();
    assert.equal(lists(), before);

    h.emit({ method: 'turn/completed', params: { threadId: 'a', turn: { id: 'root-work', status: 'completed', items: [] } }, seq: 3 });
    await tick();
    assert.equal(lists(), before + 1);
  } finally { h.store.dispose(); }
});

test('archiving during an open discards the snapshot, buffered updates and draft', async () => {
  const h = setup();
  try {
    await tick();
    const opening = h.store.selectThread('a');
    const read = h.pending.find(p => p.path === '/threads/a/open')!;
    h.store.setText('draft');
    h.emit({ method: 'turn/started', params: { threadId: 'a', turn: { id: 'work', status: 'inProgress', items: [] } }, seq: 1 });
    h.emit({ method: 'viewer/threadArchived', params: { threadId: 'a' }, seq: 2 });
    assert.equal(read.signal?.aborted, true);
    read.job.resolve(snapshot('a'));
    await opening;
    h.emit({ method: 'turn/completed', params: { threadId: 'a', turn: { id: 'work', status: 'completed', items: [] } }, seq: 3 });
    await tick();
    assert.equal(h.store.state.entities.a, undefined);
    assert.equal(h.store.state.revisions.a, undefined);
    assert.equal(h.store.state.drafts.a, undefined);
    assert.equal(h.store.state.currentId, '');
  } finally { h.store.dispose(); }
});

test('managed Codex snapshots preserve local settings and drafts and gate sends while locked',async()=>{
  const h=setup();
  try{
    const opening=h.store.selectThread('a');h.pending[0].job.resolve(snapshot('a'));await opening;
    h.store.setText('retain my draft');h.store.setSettings({model:'codex-choice',effort:'high',mode:'plan'});
    const next:Thread={...thread('a'),runtimeId:'codex',settings:{model:'mock',effort:null,mode:'default'},hybrid:{activeSessionId:'managed:test',bindings:[{sessionId:'a',runtimeId:'codex'},{sessionId:'managed:test',runtimeId:'codex'}],handoffs:[],locked:true}};
    h.emit({method:'viewer/hybridChanged',seq:10,params:{threadId:'a',thread:next}});
    assert.equal(h.store.current.value?.runtimeId,'codex');assert.equal(h.store.draft.value?.text,'retain my draft');
    assert.equal(h.store.draft.value?.desired?.model,'codex-choice');assert.equal(h.store.draft.value?.dirty,true);assert.equal(h.store.canSend.value,false);
    const history=h.store.current.value?.turns;
    h.emit({method:'viewer/hybridMetadata',seq:11,params:{threadId:'a',thread:{...next,hybrid:{...next.hybrid,locked:false}}}});await tick();
    assert.equal(h.store.current.value?.turns,history);
    assert.equal(h.store.canSend.value,true);
  }finally{h.store.dispose();}
});

test('creation uses its snapshot and sends with effective settings while optional reads are pending', async () => {
  const h = setup();
  try {
    await tick(); h.held.add('/threads'); h.held.add('/controls?threadId=new&section=settings');
    const creating = h.store.createThread('/tmp/new', { model: 'mock', contextManagement: true });
    h.pending.find(p => p.path === '/threads' && p.data)!.job.resolve({ ...snapshot('new', 1), thread: { ...thread('new'), contextManagement: true }, models: [{ ...catalog.models[0], supportsExperimentalContext: true }] });
    await creating;
    assert.equal(h.store.state.currentId, 'new'); assert.equal(h.store.state.hydrating, false);
    assert.equal(h.calls.some(p => p.endsWith('/open')), false);
    assert.equal(h.store.state.listLoading, true); assert.equal(h.store.draft.value?.loading, true);
    assert.equal(h.store.canSend.value, true);
    h.store.setText('send before optional reads');
    const sending = h.store.send();
    const submit = h.pending.find(p => p.path === '/threads/new/turns')!;
    assert.equal((submit.data as { settings?: unknown }).settings, undefined);
    submit.job.resolve({ turn: { id: 'first', status: 'inProgress', items: [] } }); await tick();
    h.pending.find(p => p.path === '/threads/new/open')!.job.resolve({ ...snapshot('new', 2), thread: { ...thread('new'), contextManagement: true } }); await sending;
    h.store.setSettings({ model: 'mock', effort: null, mode: 'default' });
    assert.equal(h.store.canSend.value, false, 'changed settings still wait for validation options');
    h.pending.find(p => p.path.startsWith('/controls'))!.job.resolve({ ...catalog, models: [{ ...catalog.models[0], supportsExperimentalContext: true }] });
    h.pending.find(p => p.path === '/threads' && !p.data)!.job.reject(new Error('history unavailable'));
    await tick();
    assert.equal(h.store.state.listError, 'history unavailable'); assert.equal(h.store.canSend.value, true);
    assert.equal(h.store.current.value?.id, 'new');
  } finally { h.store.dispose(); }
});

test('creation resyncs a snapshot overtaken by live events and does not steal a changed selection', async () => {
  const h = setup();
  try {
    await tick();
    const creating = h.store.createThread('/tmp/new');
    h.emit({ method: 'thread/started', params: { thread: thread('new') }, seq: 1 });
    h.emit({ method: 'thread/name/updated', params: { threadId: 'new', threadName: 'newer title' }, seq: 3 });
    h.pending[0].job.resolve(snapshot('new', 2)); await tick();
    assert.equal(h.store.state.hydrating, true);
    h.pending.find(p => p.path === '/threads/new/open')!.job.resolve({ ...snapshot('new', 3), thread: { ...thread('new'), name: 'newer title' } });
    await creating; assert.equal(h.store.current.value?.name, 'newer title');
    const another = h.store.createThread('/tmp/another');
    const selecting = h.store.selectThread('b');
    h.pending.find(p => p.path === '/threads/b/open')!.job.resolve(snapshot('b', 3)); await selecting;
    h.pending.findLast(p => p.path === '/threads' && p.data)!.job.resolve(snapshot('another', 4)); await another;
    assert.equal(h.store.state.currentId, 'b'); assert.equal(h.calls.includes('/threads/another/open'), false);
  } finally { h.store.dispose(); }
});

test('agent detail ignores old selections and merges concurrent live output without touching the parent draft', async () => {
  const h = setup();
  try {
    const opening = h.store.selectThread('a'); h.pending[0]!.job.resolve(snapshot('a')); await opening;
    h.store.setText('parent draft');
    for (const [index, id] of ['child', 'sibling'].entries()) h.emit({ method: 'thread/started', params: { thread: { ...thread(id), parentThreadId: 'a', status: { type: 'active' } } }, seq: index + 1 });
    h.store.selectAgent('child');
    const old = h.pending.find(p => p.path === '/threads/child?refresh=1')!;
    h.store.selectAgent('sibling'); assert.equal(old.signal?.aborted, true);
    h.emit({ method: 'item/agentMessage/delta', params: { threadId: 'sibling', turnId: 'work', itemId: 'answer', delta: 'live output' }, seq: 3 });
    const read = h.pending.find(p => p.path === '/threads/sibling?refresh=1')!;
    read.job.resolve({ thread: { ...thread('sibling'), parentThreadId: 'a', turns: [{ id: 'work', status: 'inProgress', items: [{ id: 'answer', type: 'agentMessage', text: 'live' }] }] }, requests: [], seq: 2 });
    old.job.resolve({ ...snapshot('child'), thread: { ...thread('child'), parentThreadId: 'a' } });
    await tick();
    assert.equal(h.store.selectedAgent.value?.id, 'sibling');
    assert.equal(h.store.selectedAgent.value?.turns?.[0]?.items[0]?.text, 'live output');
    assert.equal(h.store.draft.value?.text, 'parent draft'); assert.equal(h.store.state.currentId, 'a');
    h.store.selectAgent('child'); await tick();
    h.pending.filter(p => p.path === '/threads/child?refresh=1').at(-1)!.job.reject(new Error('read failed')); await tick();
    assert.equal(h.store.state.agentError, 'read failed');
    assert.equal(h.store.agents.value.length, 2);
    h.store.selectAgent('child'); const held = h.pending.at(-1)!;
    h.store.selectAgent('sibling'); h.store.selectAgent('child');
    assert.notEqual(h.pending.at(-1), held);
    h.pending.at(-1)!.job.resolve({ ...snapshot('child'), thread: { ...thread('child'), parentThreadId: 'a' } });
    held.job.reject(new Error('stale failure')); await tick();
    assert.equal(h.store.selectedAgent.value?.id, 'child'); assert.equal(h.store.state.agentError, ''); assert.equal(h.store.state.agentLoading, false);
    h.held.add('/threads/a/subagents');
    const listing = h.store.loadSubagents(); h.store.selectAgent('sibling');
    h.pending.findLast(p => p.path === '/threads/a/subagents')!.job.resolve({ data: [{ ...thread('sibling'), parentThreadId: 'a' }] }); await listing;
    h.pending.findLast(p => p.path === '/threads/sibling?refresh=1')!.job.resolve({ thread: { ...thread('sibling'), parentThreadId: 'a', turns: [{ id: 'work', status: 'completed', items: [{ id: 'answer', type: 'agentMessage', text: 'live output finished' }] }] }, requests: [], seq: 4 }); await tick();
    assert.equal(h.store.selectedAgent.value?.turns?.at(-1)?.status, 'completed');
    assert.ok(h.calls.filter(p => p.includes('child') || p.includes('sibling')).every(p => p.endsWith('?refresh=1')));
  } finally { h.store.dispose(); }
});

test('restart is single-use while pending; failed replacement preserves drafts and permits a manual retry', async () => {
  const h = setup();
  try {
    const selected = h.store.selectThread('a');
    h.pending[0].job.resolve(snapshot('a')); await selected; await tick();
    h.store.setText('keep this draft');
    const restart = h.store.restartBackend();
    await h.store.restartBackend();
    assert.equal(h.calls.filter(p => p === '/restart').length, 1);
    assert.equal(h.store.canSend.value, false);
    h.emit({ method: 'viewer/restarting', params: {}, seq: 1 });
    h.emit({ method: 'viewer/offline', params: { restarting: true }, seq: 2 });
    assert.equal(h.store.state.restarting, true);
    h.emit({ method: 'viewer/restartFailed', params: {}, seq: 3 });
    assert.equal(h.store.state.restarting, false);
    h.pending.find(p => p.path === '/restart')!.job.reject(new Error('replacement failed')); await restart;
    assert.equal(h.store.state.restartPending, false);
    assert.equal(h.store.draft.value?.text, 'keep this draft');
    assert.equal(h.store.state.error, 'replacement failed');
    assert.equal(h.calls.some(p => p.endsWith('/turns')), false);
    const retry = h.store.restartBackend();
    h.pending.filter(p => p.path === '/restart')[1].job.resolve({ ok: true, epoch: 'one' }); await retry;
    assert.equal(h.store.state.restartPending, true);assert.notEqual(h.store.state.toast,'整个后端已重启并重新连接');
    h.emit({method:'viewer/resync',params:{online:true}},'one');
    assert.equal(h.store.state.restartPending,true);
    h.emit({method:'viewer/resync',params:{online:false}},'two');
    assert.equal(h.store.state.restartPending,true);
    h.emit({method:'viewer/online',params:{},seq:1},'two');
    h.pending.filter(p=>p.path==='/threads/a/open').at(-1)!.job.resolve(snapshot('a'));await tick();
    assert.equal(h.store.state.toast, '整个后端已重启并重新连接');assert.equal(h.store.state.restartPending,false);
    assert.equal(h.store.draft.value?.text,'keep this draft');
  } finally { h.store.dispose(); }
});

test('restart waits for a new backend epoch and times out without replaying the request', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const h=setup();
  try {
    const selected=h.store.selectThread('a');h.pending[0].job.resolve(snapshot('a'));await selected;await tick();
    h.store.setText('retain after timeout');
    const restart=h.store.restartBackend();h.pending.find(p=>p.path==='/restart')!.job.resolve({ok:true,epoch:'one'});await restart;
    t.mock.timers.tick(60_000);
    assert.match(h.store.state.error,/60 秒/);assert.equal(h.store.state.restartPending,false);assert.equal(h.store.state.connection,'重连未完成 · 请检查服务');
    assert.equal(h.store.draft.value?.text,'retain after timeout');assert.equal(h.calls.filter(p=>p==='/restart').length,1);
    assert.equal(h.calls.some(p=>p.endsWith('/turns')),false);
  } finally {h.store.dispose();}
});

test('pagination coalesces callers, retains its cursor after failure and exposes retry state', async () => {
  const h = setup('page2');
  try {
    await tick();
    const first = h.store.loadThreads(true), joined = h.store.loadThreads(true);
    assert.equal(h.pending.length, 1); assert.equal(h.store.state.moreLoading, true);
    h.pending[0].job.reject(new Error('page unavailable'));
    await Promise.all([first, joined]);
    assert.equal(h.store.state.moreLoading, false); assert.equal(h.store.state.cursor, 'page2');
    assert.equal(h.store.state.listError, 'page unavailable');
    const retry = h.store.loadThreads(true);
    h.pending[1].job.resolve({ data: [thread('c')], nextCursor: 'page3' }); await retry;
    assert.equal(h.store.state.listError, ''); assert.equal(h.store.state.cursor, 'page3');
    assert.deepEqual([...h.store.state.ids], ['a', 'b', 'c']);
  } finally { h.store.dispose(); }
});

test('401 stops SSE and further requests, marks login expired and retains the draft', async () => {
  const h = setup();
  const originalFetch = globalThis.fetch, descriptor = Object.getOwnPropertyDescriptor(globalThis, 'EventSource');
  let calls = 0, closed = 0;
  let events: Events | undefined;
  class Events { constructor() { events = this; } onerror?: () => void; close() { closed++; } addEventListener() {} }
  Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: Events });
  globalThis.fetch = async () => { calls++; return new Response(JSON.stringify({ error: 'expired' }), { status: 401 }); };
  const client = createClient();
  try {
    const open = h.store.selectThread('a'); h.pending[0].job.resolve(snapshot('a')); await open;
    h.store.setText('keep this unsent draft');
    client.subscribe(() => {}, () => {}, h.store.report);
    events!.onerror!(); events!.onerror!(); await tick();
    assert.equal(closed, 1); assert.equal(h.store.state.authExpired, true);
    assert.equal(h.store.state.connection, '登录已过期'); assert.equal(h.store.canSend.value, false);
    assert.equal(h.store.draft.value?.text, 'keep this unsent draft');
    events!.onerror!();
    await assert.rejects(client.request('/threads')); assert.equal(calls, 1);
    client.subscribe(() => {}, () => {}, h.store.report);
  } finally {
    client.dispose(); h.store.dispose(); globalThis.fetch = originalFetch;
    if (descriptor) Object.defineProperty(globalThis, 'EventSource', descriptor); else Reflect.deleteProperty(globalThis, 'EventSource');
  }
});

test('metadata refresh queues pagination without cancelling it or replacing its cursor and loaded pages', async () => {
  const h = setup('page2');
  try {
    await tick();
    const more = h.store.loadThreads(true);
    h.pending[0].job.resolve({ data: [thread('c'), thread('d')], nextCursor: 'page3' }); await more;
    h.held.add('/threads');
    h.emit({ method: 'turn/completed', params: { threadId: 'a', turn: { id: 'done', status: 'completed', items: [] } }, seq: 1 });
    await tick();
    const last = h.store.loadThreads(true);
    assert.equal(h.pending.length, 2, 'pagination waits for the current metadata HTTP read');
    assert.equal(h.store.state.moreLoading, true);
    h.pending[1].job.resolve({ data: [thread('new'), thread('a')], nextCursor: 'obsolete-head' }); await tick();
    assert.equal(h.pending[2].path, '/threads?cursor=page3');
    h.pending[2].job.resolve({ data: [thread('e')], nextCursor: null }); await last;
    assert.deepEqual([...h.store.state.ids].sort(), ['a', 'b', 'c', 'd', 'e', 'new']);
    assert.equal(h.store.state.cursor, null);
    assert.ok(h.pending.slice(1).every(p => !p.signal?.aborted));
  } finally { h.store.dispose(); }
});

test('offline invalidation drops queued pagination and releases the reader for a fresh epoch', async () => {
  const h = setup('page2');
  try {
    await tick(); h.held.add('/threads');
    const refresh = h.store.loadThreads(), more = h.store.loadThreads(true);
    assert.equal(h.pending.length, 1);
    h.emit({ method: 'viewer/offline', params: {}, seq: 1 });
    assert.equal(h.pending[0].signal?.aborted, true);
    h.pending[0].job.resolve({ data: [thread('stale')], nextCursor: 'stale-cursor' });
    await Promise.all([refresh, more]);
    assert.equal(h.calls.includes('/threads?cursor=page2'), false);
    assert.equal(h.store.state.entities.stale, undefined);
    assert.equal(h.store.state.moreLoading, false);
    h.emit({ method: 'viewer/resync', params: { online: true }, seq: 0 }, 'two'); await tick();
    assert.equal(h.pending.length, 2);
    h.pending[1].job.resolve({ data: [thread('fresh')], nextCursor: 'page2' }); await tick();
    assert.equal(h.store.state.entities.fresh?.name, 'fresh');
    assert.equal(h.store.state.listLoading, false);
  } finally { h.store.dispose(); }
});

test('a queued page continues after a failed refresh and clears that completed read error', async () => {
  const h = setup('page2');
  try {
    await tick(); h.held.add('/threads');
    const refresh = h.store.loadThreads(), more = h.store.loadThreads(true);
    h.pending[0].job.reject(new Error('head refresh unavailable')); await refresh; await tick();
    assert.equal(h.pending[1].path, '/threads?cursor=page2');
    h.pending[1].job.resolve({ data: [thread('c')], nextCursor: null }); await more;
    assert.equal(h.store.state.listError, ''); assert.equal(h.store.state.cursor, null);
    assert.ok(h.store.state.ids.includes('c'));
  } finally { h.store.dispose(); }
});

test('bootstrap reads once; batched notices coalesce and changes during a read cause one follow-up', async () => {
  const h = setup();
  try {
    await tick();
    for (const path of ['/threads', '/usage', '/watchdogs']) assert.equal(h.calls.filter(p => p === path).length, 1);
    const changed = (seq: number) => h.emit({ method: 'viewer/watchdogsChanged', params: {}, seq });
    h.calls.length = 0;
    for (let i = 1; i <= 5; i++) changed(i);
    await tick(); assert.deepEqual(h.calls, ['/watchdogs']);
    h.held.add('/watchdogs'); changed(6); await tick();
    for (let i = 7; i <= 11; i++) changed(i);
    assert.equal(h.pending.length, 1); assert.equal(h.pending[0].signal?.aborted, false);
    h.pending[0].job.resolve({ data: [] }); await tick();
    assert.equal(h.pending.length, 2);
    h.pending[1].job.resolve({ data: [] }); await tick();
    assert.equal(h.calls.length, 3);
    const reading = h.store.loadWatchdogs(), explicit = h.store.resync();
    await tick(); assert.equal(h.pending.length, 3);
    h.pending[2].job.resolve({ data: [] }); await tick();
    assert.equal(h.pending.length, 4);
    h.pending[3].job.resolve({ data: [] }); await Promise.all([reading, explicit]);
  } finally { h.store.dispose(); }
});

test('successful resync clears its read failure while preserving action errors and live messages', async () => {
  const h = setup();
  try {
    const select = h.store.selectThread('a'); h.pending[0].job.resolve(snapshot('a')); await select;
    const failed = h.store.resync();
    h.pending[1].job.reject(new Error('rollout is empty')); await failed;
    assert.equal(h.store.draft.value?.readError, 'rollout is empty');
    h.emit({ method: 'item/agentMessage/delta', params: { threadId: 'a', turnId: 'turn', itemId: 'answer', delta: 'still running' }, seq: 1 });
    assert.equal(h.store.current.value?.turns?.[0].items[0].text, 'still running');
    h.store.report(new Error('approval failed'), 'a');
    const recovered = h.store.resync(); h.pending[2].job.resolve(snapshot('a', 1)); await recovered;
    assert.equal(h.store.draft.value?.readError, ''); assert.equal(h.store.draft.value?.error, 'approval failed');
  } finally { h.store.dispose(); }
});

test('usage keeps account scope, authoritative reset count and live context across snapshots', async () => {
  const window = { usedPercent: 35, windowDurationMins: 10080 };
  assert.deepEqual(usageFrom({ rateLimits: { limitId: 'other', secondary: window } }), { weekly: null, resetCount: null });
  assert.deepEqual(usageFrom({ rateLimits: { primary: { ...window, windowDurationMins: 300 } } }), { weekly: null, resetCount: null });
  assert.deepEqual(usageFrom({ rateLimitsByLimitId: { codex: { primary: window } }, rateLimitResetCredits: { availableCount: 4, credits: [] } }), { weekly: window, resetCount: 4 });
  const h = setup();
  try {
    await tick(); h.held.add('/usage');
    const read = h.store.loadUsage();
    h.emit({ method: 'account/rateLimits/updated', params: { rateLimits: { limitId: 'codex', secondary: window } }, seq: 1 });
    h.pending[0].job.resolve({ weekly: { ...window, usedPercent: 10 }, resetCount: 0 }); await read;
    assert.equal(h.store.state.usage.weekly?.usedPercent, 35); assert.equal(h.store.state.usage.resetCount, 0);
    h.emit({ method: 'account/rateLimits/updated', params: { rateLimits: { limitId: 'other', secondary: { ...window, usedPercent: 99 } } }, seq: 2 });
    assert.equal(h.store.state.usage.weekly?.usedPercent, 35);
    const opening = h.store.selectThread('a');
    h.emit({ method: 'thread/tokenUsage/updated', params: { threadId: 'a', tokenUsage: { last: { totalTokens: 25 }, modelContextWindow: 100 } }, seq: 4 });
    h.pending[1].job.resolve(snapshot('a', 3)); await opening;
    assert.equal(h.store.current.value?.tokenUsage?.last.totalTokens, 25);
    const other = h.store.selectThread('b'); h.pending[2].job.resolve(snapshot('b', 4)); await other;
    assert.equal(h.store.current.value?.tokenUsage, undefined);
    assert.equal(h.store.state.usage.weekly?.usedPercent, 35);
    const failed = h.store.loadUsage(); h.pending[3].job.reject(new Error('not supported')); await failed;
    assert.equal(h.store.state.usage.resetCount, null); assert.equal(h.store.state.error, '');
  } finally { h.store.dispose(); }
});

test('Google quotas survive conversion and newer events without changing Codex allowance', async () => {
  const primary={usedPercent:12,windowDurationMins:300};
  const raw={rateLimitsByLimitId:{'antigravity-google':{primary,secondary:{usedPercent:NaN,windowDurationMins:10080}},'antigravity-external':{primary:null,secondary:{usedPercent:42,windowDurationMins:10080}}}};
  const usage=usageFrom(raw);
  assert.equal(usage.weekly,null);
  assert.deepEqual(usage.antigravity?.google,{primary,secondary:null});
  assert.equal(usage.antigravity?.external.secondary?.usedPercent,42);
  const h=setup();
  try {
    await tick();h.held.add('/usage');
    const read=h.store.loadUsage();
    h.emit({method:'account/rateLimits/updated',params:raw,seq:1});
    h.pending[0].job.resolve({weekly:{usedPercent:27,windowDurationMins:10080},resetCount:2,errors:{antigravity:'stale failure'}});
    await read;
    assert.equal(h.store.state.usage.antigravity?.google.primary?.usedPercent,12);
    assert.equal(h.store.state.usage.weekly?.usedPercent,27);
    assert.ok(!h.store.state.usage.errors?.antigravity);
  } finally {h.store.dispose();}
});

test('banked reset notices supersede stale reads and clear only on Antigravity updates', async () => {
  const h = setup();
  try {
    await tick();
    h.held.add('/usage');
    const read = h.store.loadUsage();
    const reset = { resetId: 'weekly', remainingCount: 1 };
    h.emit({ method: 'account/rateLimits/updated', params: { runtimeId: 'antigravity', bankedResets: [reset] }, seq: 1 });
    h.pending.at(-1)!.job.resolve({ weekly: null, resetCount: 2 });
    await read;
    assert.deepEqual(h.store.state.usage.bankedResets, [reset]);
    h.emit({ method: 'account/rateLimits/updated', params: { rateLimits: { limitId: 'codex' } }, seq: 2 });
    assert.deepEqual(h.store.state.usage.bankedResets, [reset]);
    const stale = h.store.loadUsage();
    h.emit({ method: 'account/rateLimits/updated', params: { rateLimitsByLimitId: { 'antigravity-google': {} } }, seq: 3 });
    h.pending.at(-1)!.job.resolve({ weekly: null, resetCount: 2, bankedResets: [reset] });
    await stale;
    assert.equal(h.store.state.usage.bankedResets, undefined);
  } finally { h.store.dispose(); }
});

test('banked reset retries reuse the request saved before dispatch across store reloads', async () => {
  const h = setup();
  const key = 'viewer-banked-reset-request';
  let saved: { resetId: string; requestId: string };
  try {
    await tick();
    const claim = h.store.claimBankedReset('weekly');
    saved = JSON.parse(h.saved.get(key)!);
    assert.equal(saved.resetId, 'weekly');
    assert.match(saved.requestId, /^[a-f0-9-]{36}$/);
    const request = h.pending.at(-1)!;
    assert.equal(request.path, '/usage/claim-banked-reset');
    assert.deepEqual(request.data, { confirm: true, ...saved });
    assert.equal(await h.store.claimBankedReset('weekly'), false);
    request.job.reject(new Error('lost response'));
    await assert.rejects(claim, /lost response/);
    assert.deepEqual(h.store.state.bankedResetRequest, saved);
  } finally { h.store.dispose(); }
  const reload = setup(null, { saved: h.saved });
  try {
    await tick();
    await assert.rejects(reload.store.claimBankedReset('other'), /尚未确认/);
    const retry = reload.store.claimBankedReset('weekly');
    const request = reload.pending.at(-1)!;
    assert.deepEqual(request.data, { confirm: true, ...saved });
    request.job.resolve({ weekly: null, resetCount: null });
    assert.equal(await retry, true);
    assert.equal(reload.saved.has(key), false);
    assert.equal(reload.store.state.bankedResetRequest, null);
  } finally { reload.store.dispose(); }
});

test('list refresh repairs status without replacing history or racing live events and snapshots', async () => {
  const h = setup();
  try {
    await tick();
    h.records[1].status = { type: 'active' }; await h.store.loadThreads();
    assert.equal(h.store.state.entities.b.status?.type, 'active');
    h.held.add('/threads');
    const list = h.store.loadThreads();
    h.emit({ method: 'thread/status/changed', params: { threadId: 'b', status: { type: 'idle' } }, seq: 1 });
    const opening = h.store.selectThread('a'), fresh = snapshot('a', 2);
    fresh.thread.status = { type: 'active' };
    fresh.thread.turns = [{ id: 'turn', status: 'inProgress', items: [{ id: 'answer', type: 'agentMessage', text: 'live history' }] }];
    h.pending[1].job.resolve(fresh); await opening;
    h.pending[0].job.resolve({ data: structuredClone(h.records), nextCursor: null }); await list;
    assert.equal(h.store.state.entities.b.status?.type, 'idle');
    assert.equal(h.store.current.value?.status?.type, 'active');
    assert.equal(h.store.current.value?.turns?.[0].items[0].text, 'live history');
    h.held.delete('/threads');
    h.emit({ method: 'viewer/offline', params: {}, seq: 3 });
    const recovery = h.store.resync(); h.pending[2].job.resolve(snapshot('a', 3)); await recovery;
    assert.equal(h.store.state.entities.b.status?.type, 'active');
    assert.equal(h.store.current.value?.status?.type, 'idle');
  } finally { h.store.dispose(); }
});

test('skills changes refresh only the current catalog; switching reloads the other catalog', async () => {
  const h = setup();
  try {
    const a = h.store.selectThread('a'); h.pending[0].job.resolve(snapshot('a')); await a;
    const b = h.store.selectThread('b'); h.pending[1].job.resolve(snapshot('b')); await b;
    h.calls.length = 0;
    h.emit({ method: 'skills/changed', params: {}, seq: 1 }); await tick();
    assert.deepEqual(h.calls, ['/controls?threadId=b&section=settings&refresh=true', '/controls?threadId=b&section=extras&refresh=true']);
    const back = h.store.selectThread('a'); h.pending[2].job.resolve(snapshot('a', 1)); await back;
    assert.equal(h.calls.filter(p => p.startsWith('/controls')).at(-1), '/controls?threadId=a&section=extras');
  } finally { h.store.dispose(); }
});

test('cached selection is immediate, gates sends until revalidated, and retains history and drafts on failure', async () => {
  const h = setup();
  try {
    const cached = snapshot('a'); cached.thread.turns = [{ id: 'history', status: 'completed', items: [{ id: 'answer', type: 'agentMessage', text: 'cached answer' }] }];
    const first = h.store.selectThread('a'); h.pending[0]!.job.resolve(cached); await first; h.store.setText('draft A');
    const second = h.store.selectThread('b'); assert.equal(h.store.state.currentId, 'b'); h.pending[1]!.job.resolve(snapshot('b')); await second;
    const back = h.store.selectThread('a');
    assert.equal(h.store.current.value?.id, 'a'); assert.equal(h.store.current.value?.turns?.[0]?.items[0]?.text, 'cached answer');
    assert.equal(h.store.draft.value?.text, 'draft A'); assert.equal(h.store.canSend.value, false);
    h.emit({ method: 'item/agentMessage/delta', params: { threadId: 'a', turnId: 'history', itemId: 'answer', delta: '+live' }, seq: 1 });
    h.pending[2]!.job.reject(new Error('read failed')); await back;
    assert.equal(h.store.canSend.value, false); assert.equal(h.store.current.value?.turns?.[0]?.items[0]?.text, 'cached answer+live');
    const retry = h.store.selectThread('a'); h.pending[3]!.job.resolve({ ...cached, seq: 1 }); await retry;
    assert.equal(h.store.canSend.value, true); assert.equal(h.store.draft.value?.text, 'draft A'); assert.equal(h.store.draft.value?.readError, '');
  } finally { h.store.dispose(); }
});

test('A→B→A ignores stale success, failure and cleanup without losing the latest selection', async () => {
  const h = setup();
  try {
    const first = h.store.selectThread('a'), second = h.store.selectThread('b'), third = h.store.selectThread('a');
    assert.equal(h.pending[0].signal?.aborted, true);
    const latest = snapshot('a', 10); latest.thread.name = 'new A'; h.pending[2].job.resolve(latest); await third;
    h.pending[0].job.reject(new Error('obsolete A failed')); h.pending[1].job.resolve(snapshot('b', 1)); await Promise.all([first, second]);
    assert.equal(h.store.current.value?.id, 'a'); assert.equal(h.store.current.value?.name, 'new A');
    assert.equal(h.store.state.hydrating, false); assert.equal(h.store.draft.value?.loading, false);
    assert.equal(h.store.state.error, ''); assert.equal(h.store.draft.value?.error, '');
  } finally { h.store.dispose(); }
});

test('snapshot replay deduplicates deltas and preserves other threads and approvals', async () => {
  const h = setup();
  try {
    await tick(); const opening = h.store.selectThread('a'); h.pending[0].job.resolve(snapshot('a', 5)); await opening;
    const sync = h.store.resync();
    const delta: Update = { method: 'item/agentMessage/delta', params: { threadId: 'a', turnId: 'turn', itemId: 'answer', delta: '+live' }, seq: 11 };
    h.emit(delta); h.emit(delta);
    h.emit({ method: 'thread/name/updated', params: { threadId: 'b', threadName: 'B live' }, seq: 12 });
    h.emit({ method: 'viewer/request', params: { id: 'b-request', method: 'approve', params: { threadId: 'b' }, windows: false }, seq: 13 });
    h.emit({ method: 'viewer/request', params: { id: 'a-request', method: 'approve', params: { threadId: 'a' }, windows: false }, seq: 14 });
    h.emit({ method: 'viewer/requestResolved', params: { id: 'snapshot-only' }, seq: 15 });
    h.emit({ method: 'viewer/request', params: { id: 'buffered', method: 'approve', params: { threadId: 'a' }, windows: false }, seq: 16 });
    h.emit({ method: 'viewer/requestResolved', params: { id: 'buffered' }, seq: 17 });
    const fresh = snapshot('a', 10);
    fresh.thread.turns = [{ id: 'turn', status: 'inProgress', items: [{ id: 'answer', type: 'agentMessage', text: 'base' }] }];
    fresh.requests = [{ id: 'snapshot-only', method: 'approve', params: { threadId: 'a' }, windows: false }];
    h.pending[1].job.resolve(fresh); await sync;
    assert.equal(h.store.current.value?.turns?.[0].items[0].text, 'base+live');
    assert.equal(h.store.state.entities.b.name, 'B live');
    assert.deepEqual(Object.keys(h.store.state.requests).sort(), ['a-request', 'b-request']);
    // A later snapshot from A must not suppress an older valid event belonging to B.
    const next = h.store.resync(); h.pending[2].job.resolve(snapshot('a', 100)); await next;
    h.emit({ method: 'thread/name/updated', params: { threadId: 'b', threadName: 'B after A snapshot' }, seq: 18 });
    assert.equal(h.store.state.entities.b.name, 'B after A snapshot');
  } finally { h.store.dispose(); }
});

test('offline invalidates pending work, resets event epoch and never retries writes', async () => {
  const h = setup();
  try {
    const select = h.store.selectThread('a'); h.pending[0].job.resolve(snapshot('a')); await select; await tick();
    h.store.setText('exact draft'); const send = h.store.send();
    assert.equal(h.pending[1].path, '/threads/a/turns');
    h.emit({ method: 'viewer/offline', params: {}, seq: 100 });
    h.emit({ method: 'viewer/resync', params: { online: true } }, 'two');
    h.pending[2].job.resolve(snapshot('a', 1)); await tick();
    h.pending[1].job.resolve({}); await send;
    h.emit({ method: 'thread/name/updated', params: { threadId: 'a', threadName: 'new epoch' }, seq: 2 }, 'two');
    assert.equal(h.store.current.value?.name, 'new epoch');
    assert.equal(h.store.draft.value?.text, 'exact draft');
    assert.equal(h.pending.filter(r => r.path.endsWith('/turns')).length, 1);
    assert.equal(h.store.draft.value?.sending, false);
    h.store.start(); h.store.dispose(); h.store.dispose();
    assert.deepEqual(h.counts(), { subscriptions: 1, disposals: 1 });
    h.store.setText('stale UI callback'); await h.store.send();
    assert.equal(h.store.draft.value?.text, 'exact draft');
    assert.equal(h.pending.filter(r => r.path.endsWith('/turns')).length, 1);
    h.emit({ method: 'thread/name/updated', params: { threadId: 'a', threadName: 'disposed' }, seq: 3 }, 'two');
    assert.equal(h.store.current.value?.name, 'new epoch');
  } finally { h.store.dispose(); }
});

test('running sends target one turn, keep next-turn settings and retain failed or edited drafts', async () => {
  const h=setup();
  try {
    const live=snapshot('a');live.thread.status={type:'active'};live.thread.turns=[{id:'running',status:'inProgress',items:[]}];
    const selected=h.store.selectThread('a');h.pending[0].job.resolve(live);await selected;await tick();
    h.store.setSettings({model:'mock',effort:'high',mode:'default'});
    h.store.setText('queued');assert.equal(h.store.canSend.value,true);
    const send=h.store.send();await h.store.send();
    const payload=h.pending[1].data as Record<string,unknown>;
    assert.equal(payload.delivery,'steer');assert.equal(payload.expectedTurnId,'running');assert.equal(payload.settings,undefined);
    assert.equal(h.pending.filter(p=>p.path.endsWith('/turns')).length,1);
    h.store.setText('typed while sending');h.pending[1].job.resolve({turnId:'running',messageId:'queued-id'});await tick();
    h.pending[2].job.resolve(live);await send;
    assert.equal(h.store.draft.value?.text,'typed while sending');assert.equal(h.store.draft.value?.dirty,true);
    assert.equal(h.store.draft.value?.queued.length,1);
    h.emit({method:'item/started',params:{threadId:'a',turnId:'running',item:{id:'other-user',type:'userMessage',content:[{type:'text',text:'queued'}]}},seq:1});
    assert.equal(h.store.draft.value?.queued.length,1);
    h.emit({method:'item/started',params:{threadId:'a',turnId:'running',item:{id:'native-id',clientId:'queued-id',type:'userMessage',content:[{type:'text',text:'queued'}]}},seq:2});
    assert.equal(h.store.draft.value?.queued.length,0);
    const failed=h.store.send('interrupt');
    assert.equal((h.pending[3].data as Record<string,unknown>).delivery,'interrupt');
    h.pending[3].job.reject(new Error('Interrupt failed'));await failed;
    assert.equal(h.store.draft.value?.text,'typed while sending');assert.equal(h.store.draft.value?.sending,false);
    const stopped=h.store.interrupt();assert.equal(h.store.canSend.value,false);
    await h.store.send();assert.equal(h.pending.filter(p=>p.path.endsWith('/turns')).length,2);
    h.emit({method:'turn/completed',params:{threadId:'a',turn:{id:'running',status:'interrupted',items:[]}},seq:3});
    assert.equal(h.store.canSend.value,false);
    h.pending[4].job.resolve({});await tick();h.pending[5].job.resolve(snapshot('a',3));await stopped;
    assert.equal(h.store.canSend.value,true);assert.equal(h.store.draft.value?.text,'typed while sending');
    const timeout=h.store.send();h.pending[6].job.reject(new Error('Codex request timed out'));await timeout;
    assert.equal(h.store.canSend.value,false);assert.equal(h.store.draft.value?.text,'typed while sending');
  } finally {h.store.dispose();}
});

test('approval is sent once and late completion cannot remove a different request', async () => {
  const h = setup();
  try {
    await tick();
    h.emit({ method: 'viewer/request', params: { id: 'r', method: 'approve', params: { threadId: 'a' }, windows: false }, seq: 1 });
    const first = h.store.reply('r', 'accept', {}); await h.store.reply('r', 'accept', {});
    h.emit({ method: 'viewer/request', params: { id: 'other', method: 'approve', params: { threadId: 'b' }, windows: false }, seq: 2 });
    h.pending[0].job.resolve({}); await first;
    assert.equal(h.pending.length, 1); assert.deepEqual(Object.keys(h.store.state.requests), ['other']);
  } finally { h.store.dispose(); }
});

test('gateway lost acknowledgements retain the draft and gate sends and interrupts until an authoritative read', async () => {
  const h = setup();
  const unknown = () => Object.assign(new Error('远端连接中断，提交结果未知，请核对；旧消息未重发'), { status: 502 });
  try {
    const selected = h.store.selectThread('a'); h.pending[0].job.resolve(snapshot('a')); await selected; await tick();
    h.store.setText('keep the exact remote draft');
    const send = h.store.send(); h.pending[1].job.reject(unknown()); await send;
    assert.equal(h.store.draft.value?.text, 'keep the exact remote draft');
    assert.equal(h.store.draft.value?.uncertain, true); assert.equal(h.store.canSend.value, false);
    await h.store.send(); await tick();
    assert.equal(h.pending.filter(p => p.path.endsWith('/turns')).length, 1, 'lost write is never replayed');
    const read = h.store.reloadSession(); h.pending[2].job.resolve(snapshot('a')); await read;
    assert.equal(h.store.canSend.value, true);
    const stop = h.store.interrupt(); h.pending[3].job.reject(unknown()); await stop;
    assert.equal(h.store.draft.value?.uncertain, true); assert.equal(h.store.canSend.value, false);
    assert.equal(h.store.draft.value?.text, 'keep the exact remote draft');
    await h.store.interrupt();
    assert.equal(h.pending.filter(p => p.path.endsWith('/interrupt')).length, 1);
  } finally { h.store.dispose(); }
});

for (const outcome of ['consumed', 'pending', 'read-failed'] as const) test('unknown remote approval acknowledgement requires a fresh read: ' + outcome, async () => {
  const h = setup();
  try {
    const selected = h.store.selectThread('a'); h.pending[0].job.resolve(snapshot('a')); await selected; await tick();
    const request = { id: 'r', method: 'approve', params: { threadId: 'a' }, windows: false };
    h.emit({ method: 'viewer/request', params: request, seq: 1 });
    const reply = h.store.reply('r', 'accept', {});
    h.pending[1].job.reject(Object.assign(new Error('提交结果未知，请核对；旧消息未重发'), { status: 502 })); await tick();
    assert.equal(h.store.state.requests.r, undefined); assert.equal(h.store.canSend.value, false);
    await h.store.reply('r', 'accept', {});
    assert.equal(h.pending.filter(p => p.path === '/requests/r').length, 1);
    assert.equal(h.pending[2].path, '/threads/a/open');
    if (outcome === 'read-failed') h.pending[2].job.reject(new Error('remote still offline'));
    else h.pending[2].job.resolve({ ...snapshot('a', 1), requests: outcome === 'pending' ? [request] : [] });
    await reply;
    assert.equal(h.pending.filter(p => p.path === '/requests/r').length, 1, 'reconciliation performs no approval write');
    assert.equal(!!h.store.state.requests.r, outcome === 'pending');
    assert.equal(h.store.canSend.value, outcome !== 'read-failed');
    if (outcome === 'read-failed') { await h.store.reply('r', 'accept', {}); assert.equal(h.pending.filter(p => p.path === '/requests/r').length, 1); }
  } finally { h.store.dispose(); }
});

test('async question answers require explicit completion, preserve drafts, and distinguish queued from received', async () => {
  const h = setup();
  const question: Item = { id: 'question', type: 'agentMessage', delivery: 'async', questions: [{title:'比较范围？',options:['DeepSeek','全部模型']},{title:'图的用途？'}] };
  const live = snapshot('a'); live.thread.status = {type:'active'}; live.thread.turns = [{id:'running',status:'inProgress',items:[{id:'initial-user',type:'userMessage',content:[{type:'text',text:'请比较历史实验'}]},question]}];
  try {
    const select = h.store.selectThread('a'); h.pending[0].job.resolve(live); await select; await tick();
    h.store.setText('另一个任务的草稿'); h.store.setAnswer(question.id, 0, 'DeepSeek');
    assert.equal(await h.store.send('steer', question.id), false); assert.equal(h.pending.length, 1);
    h.store.setAnswer(question.id, 1, '用于组会');
    const failed = h.store.send('steer', question.id);
    const data = h.pending[1].data as Record<string, unknown>;
    assert.equal(data.delivery, 'steer'); assert.equal(data.expectedTurnId, 'running');
    assert.deepEqual(data.attachments, []); assert.deepEqual(data.skills, []);
    assert.match(String(data.text), /比较范围？[\s\S]*图的用途？[\s\S]*DeepSeek[\s\S]*用于组会/);
    h.pending[1].job.reject(new Error('回答发送失败')); assert.equal(await failed, false);
    assert.deepEqual(h.store.questionResponse(question), { status: '', text: '' }); assert.deepEqual(h.store.draft.value?.answers.question, ['DeepSeek','用于组会']);
    const send = h.store.send('steer', question.id);
    assert.equal(await h.store.send('steer', question.id), false);
    h.pending[2].job.resolve({turnId:'running',messageId:'reply-id'}); await tick();
    h.pending[3].job.resolve(live); assert.equal(await send, true);
    h.store.setAnswer(question.id, 0, '尚未提交的草稿');
    assert.deepEqual(h.store.questionResponse(question), { status: 'queued', text: '1. DeepSeek\n2. 用于组会' }); assert.equal(h.store.draft.value?.text, '另一个任务的草稿');
    assert.equal(await h.store.send('steer', question.id), false);
    h.emit({method:'item/completed',params:{threadId:'a',turnId:'running',item:{id:'native-reply',clientId:'reply-id',type:'userMessage',content:[{type:'text',text:data.text}]}},seq:1});
    assert.deepEqual(h.store.questionResponse(question), { status: 'received', text: '1. DeepSeek\n2. 用于组会' }); assert.equal(h.store.draft.value?.queued.length, 0);
    // The same question asked later is a new decision, despite matching text.
    const later = {...question,id:'later-question'};
    h.emit({method:'item/completed',params:{threadId:'a',turnId:'running',item:later},seq:2});
    assert.deepEqual(h.store.questionResponse(later), { status: '', text: '' });
    h.emit({method:'item/completed',params:{threadId:'a',turnId:'running',item:{id:'manual',type:'userMessage',content:[{type:'text',text:'我先补充一点背景'}]}},seq:3});
    assert.deepEqual(h.store.questionResponse(later), { status: 'history', text: '' });
    const other = h.store.selectThread('b'); h.pending[4].job.resolve(snapshot('b',3)); await other;
    assert.equal(await h.store.send('steer', question.id), false);
    assert.equal(h.store.state.drafts.a.text, '另一个任务的草稿');
  } finally { h.store.dispose(); }
});

test('configuration requests and local drafts retain thread ownership across switching', async () => {
  const h = setup(); h.held.add('/controls?threadId=a&section=settings');
  try {
    const a = h.store.selectThread('a'); h.pending[0].job.resolve(snapshot('a')); await a;
    h.store.setText('A draft'); h.store.setSettings({ model: 'mock', effort: 'high', mode: 'plan' });
    const b = h.store.selectThread('b'); h.pending[2].job.resolve(snapshot('b')); await b;
    h.store.setText('B draft');
    const back = h.store.selectThread('a'); h.pending[3].job.resolve(snapshot('a', 5)); await back;
    assert.equal(h.pending[1].signal?.aborted, true);
    h.pending[4].job.resolve({ ...catalog, models: [{ ...catalog.models[0], displayName: 'Newest catalog' }] }); await tick();
    h.pending[1].job.reject(new Error('old catalog failed')); await tick();
    assert.equal(h.store.draft.value?.catalog.models[0].displayName, 'Newest catalog');
    assert.deepEqual(h.store.draft.value?.catalog.errors, {}); assert.equal(h.store.draft.value?.loading, false);
    assert.equal(h.store.draft.value?.text, 'A draft'); assert.equal(h.store.draft.value?.desired?.mode, 'plan');
    assert.equal(h.store.state.drafts.b.text, 'B draft'); assert.equal(h.store.state.drafts.b.desired?.mode, 'default');
  } finally { h.store.dispose(); }
});

test('disposing the HTTP client aborts reads and closes each replaced SSE connection', async () => {
  const fetch = globalThis.fetch, descriptor = Object.getOwnPropertyDescriptor(globalThis, 'EventSource');
  let closed = 0, signal: AbortSignal | null | undefined;
  class Events { onopen = null; onerror = null; addEventListener() {} close() { closed++; } }
  Object.defineProperty(globalThis, 'EventSource', { configurable: true, writable: true, value: Events });
  globalThis.fetch = async (_, init) => {
    signal = init?.signal;
    return new Promise<Response>((_, reject) => signal?.addEventListener('abort', () => reject(signal!.reason), { once: true }));
  };
  const client = createClient();
  try {
    client.subscribe(() => {}, () => {}, () => {}); client.subscribe(() => {}, () => {}, () => {});
    assert.equal(closed, 1);
    const pending = client.request('/threads'); const rejected = assert.rejects(pending, { name: 'AbortError' });
    client.dispose(); client.dispose(); await rejected;
    assert.equal(signal?.aborted, true); assert.equal(closed, 2);
    await assert.rejects(client.request('/threads'), { name: 'AbortError' });
    client.subscribe(() => {}, () => {}, () => {}); assert.equal(closed, 2);
  } finally { client.dispose(); globalThis.fetch = fetch; if (descriptor) Object.defineProperty(globalThis, 'EventSource', descriptor); else Reflect.deleteProperty(globalThis, 'EventSource'); }
});

test('flush captures all queued inputs, preserves new typing and reconciles a lost batch acknowledgement', async () => {
  const h = setup();
  try {
    const live = snapshot('a'); live.thread.status = { type: 'active' }; live.thread.turns = [{ id: 'running', status: 'inProgress', items: [] }];
    const select = h.store.selectThread('a'); h.pending[0].job.resolve(live); await select; await tick();
    for (let i = 0; i < 3; i++) {
      h.store.setText('queued ' + i); const next = h.pending.length, sending = h.store.send();
      h.pending[next].job.resolve({ turnId: 'running', messageId: 'message-' + i }); await tick(); h.pending[next + 1].job.resolve(live); await sending;
    }
    h.store.setSettings({model:'mock',effort:'high',mode:'default'});
    assert.equal(h.store.draft.value!.text, '');
    const index = h.pending.length, flush = h.store.send('interrupt');
    const payload = h.pending[index].data as { delivery: string; text: string; queued: { id: string; text: string }[]; batchId: string; settings: unknown };
    assert.equal(payload.delivery, 'flush'); assert.equal(payload.text, ''); assert.equal(payload.queued.length, 3);
    assert.deepEqual(payload.queued.map(q => q.text), ['queued 0', 'queued 1', 'queued 2']);
    assert.deepEqual(payload.settings,{model:'mock',effort:'high',mode:'default'});
    assert.ok(payload.batchId); assert.equal(h.store.canSend.value, false);
    h.store.setText('typed during interruption'); h.pending[index].job.reject(new Error('Interrupted request failed')); await flush;
    assert.equal(h.store.draft.value!.queued.length, 3); assert.equal(h.store.draft.value!.text, 'typed during interruption');
    const retryIndex = h.pending.length, retry = h.store.send('interrupt');
    h.store.setText('typed during retry');
    h.emit({method:'turn/started',params:{threadId:'a',turn:{id:'next',status:'inProgress',items:[{id:'native-batch',clientId:payload.batchId,type:'userMessage',content:[]}]}},seq:1});
    assert.equal(h.store.draft.value!.queued.length, 0);
    h.pending[retryIndex].job.reject(new Error('Codex request timed out')); await retry;
    assert.equal(h.store.draft.value!.text, 'typed during retry'); assert.equal(h.store.canSend.value, false);
  } finally { h.store.dispose(); }
});

test('malformed background Goal updates stay scoped and recover without clearing unrelated errors', async () => {
  const h=setup(),goal={threadId:'b',objective:'background task',status:'active' as const,tokenBudget:null,tokensUsed:100,timeUsedSeconds:10,createdAt:1,updatedAt:2};
  try {
    const opening=h.store.selectThread('a');h.pending[0].job.resolve(snapshot('a'));await opening;
    h.emit({method:'thread/goal/updated',params:{threadId:'b',goal},seq:1});
    const previous=h.store.state.entities.b.goal;
    assert.doesNotThrow(()=>h.emit({method:'thread/goal/updated',params:{threadId:'b',goal:{...goal,threadId:'native-b'}},seq:2}));
    assert.equal(h.store.state.entities.b.goal,previous);assert.match(h.store.state.entities.b.goalError!,/无效 Goal 数据/);
    assert.equal(h.store.state.entities.a.goalError,undefined);assert.equal(h.store.state.error,'');assert.equal(h.store.draft.value?.error,'');
    h.store.report(new Error('unrelated action failed'));
    h.emit({method:'thread/goal/updated',params:{threadId:'b',goal:{...goal,tokensUsed:200,updatedAt:3}},seq:3});
    assert.equal(h.store.state.entities.b.goalError,undefined);assert.equal(h.store.state.entities.b.goal?.tokensUsed,200);
    assert.equal(h.store.state.error,'unrelated action failed','Goal recovery cannot dismiss another operation error');
    const switchToB=h.store.selectThread('b');h.pending.findLast(p=>p.path==='/threads/b/open')!.job.resolve({...snapshot('b',3),thread:{...thread('b'),goal}});await switchToB;
    assert.equal(h.store.state.error,'');assert.equal(h.store.draft.value?.error,'');
  } finally {h.store.dispose();}
});

test('goal notifications distinguish continuation from completion and replay clear after a stale snapshot', async () => {
  const messages: string[] = [];
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document'), originalNotification = Object.getOwnPropertyDescriptor(globalThis, 'Notification');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { hidden: true, addEventListener() {}, removeEventListener() {} } });
  Object.defineProperty(globalThis, 'Notification', { configurable: true, value: class { static permission = 'granted'; constructor(text: string) { messages.push(text); } } });
  const h = setup();
  const goal = { threadId: 'a', objective: 'finish task', status: 'active' as const, tokenBudget: 1000, tokensUsed: 100, timeUsedSeconds: 10, createdAt: 1, updatedAt: 2 };
  try {
    const opening = h.store.selectThread('a'); h.pending[0].job.resolve({ ...snapshot('a'), thread: { ...thread('a'), goal: null } }); await opening;
    h.store.setText('keep draft');
    h.emit({ method: 'thread/goal/updated', params: { threadId: 'a', goal }, seq: 1 });
    h.emit({ method: 'turn/completed', params: { threadId: 'a', turn: { id: 'first', status: 'completed', items: [] } }, seq: 2 });
    assert.deepEqual(messages, []);
    h.emit({ method: 'thread/goal/updated', params: { threadId: 'a', turnId: 'second', goal: { ...goal, status: 'complete', updatedAt: 3 } }, seq: 3 });
    h.emit({ method: 'turn/completed', params: { threadId: 'a', turn: { id: 'second', status: 'completed', items: [] } }, seq: 4 });
    assert.deepEqual(messages, ['Goal 已完成']);
    const refresh = h.store.refreshGoal();
    h.emit({ method: 'thread/goal/cleared', params: { threadId: 'a' }, seq: 6 });
    h.pending.findLast(p => p.path === '/threads/a/open')!.job.resolve({ ...snapshot('a', 5), thread: { ...thread('a'), goal } });
    await refresh;
    assert.equal(h.store.current.value!.goal, null); assert.equal(h.store.draft.value!.text, 'keep draft');
    h.emit({ method: 'thread/goal/updated', params: { threadId: 'b', goal: { ...goal, threadId: 'b' } }, seq: 7 });
    assert.equal(h.store.current.value!.goal, null); assert.equal(h.store.state.entities.b.goal!.status, 'active');
  } finally {
    h.store.dispose();
    if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument); else Reflect.deleteProperty(globalThis, 'document');
    if (originalNotification) Object.defineProperty(globalThis, 'Notification', originalNotification); else Reflect.deleteProperty(globalThis, 'Notification');
  }
});

test('slow extras do not gate settings; refresh failures retain usable options and drafts', async () => {
  const h = setup(); h.held.add('/controls?threadId=a&section=extras');
  try {
    const opening = h.store.selectThread('a'); h.pending[0].job.resolve(snapshot('a')); await opening; await tick();
    assert.equal(h.store.draft.value?.loading, false);
    assert.equal(h.store.draft.value?.extrasLoading, true);
    h.store.setText('keep text'); h.store.setSettings({model:'mock',effort:null,mode:'default'});
    assert.equal(h.store.canSend.value, true);
    h.held.add('/controls?threadId=a&section=settings&refresh=true');
    const refreshing = h.store.loadControls(); await tick();
    assert.equal(h.store.draft.value?.loading, false);
    assert.equal(h.store.canSend.value, true);
    h.pending.find(p=>p.path.endsWith('section=settings&refresh=true'))!.job.reject(new Error('temporary failure'));
    await refreshing;
    h.pending.find(p=>p.path.endsWith('section=extras'))!.job.resolve({...catalog,skills:[{name:'stale',path:'/stale',enabled:true}]});await tick();
    assert.equal(h.store.draft.value?.catalog.models[0].model, 'mock');
    assert.deepEqual(h.store.draft.value?.catalog.skills, []);
    assert.equal(h.store.draft.value?.catalog.errors.load, 'temporary failure');
    assert.equal(h.store.draft.value?.text, 'keep text');
  } finally { h.store.dispose(); }
});

test('read-only historical threads preserve drafts and never send',async()=>{
 const h=setup();
 try{
  const opening=h.store.selectThread('a');h.pending[0].job.resolve({...snapshot('a'),thread:{...snapshot('a').thread,readOnly:true}});await opening;await tick();
  h.store.setText('keep this draft');assert.equal(h.store.canSend.value,false);assert.equal(await h.store.send(),false);assert.equal(h.store.draft.value?.text,'keep this draft');
 }finally{h.store.dispose();}
});

test('retraction restores queued content before live edits, deduplicates resources and reconciles a lost race', async () => {
  const entry = (id:string, resources:string[]) => ({
    id, text:id, turnId:'running',
    attachments:resources.map(id => ({id,name:id,mime:'text/plain',size:1})),
    skills:resources.map(path => ({path,name:path,description:'',enabled:true})),
    references:resources.map(id => ({id,kind:'session',sourceThreadId:id,title:id})),
  });
  const queue = [entry('discard',[]),entry('later',['shared','new']),entry('earlier',['old','shared']),entry('consumed',[])];
  queue[2].references[1].id = 'same-session-another-card';
  const saved = new Map([['viewer-queued:a',JSON.stringify(queue)]]);
  const live = thread('a');
  live.runtimeId = 'antigravity';
  live.capabilities = runtimeCapabilities('antigravity');
  live.status = {type:'active'};
  live.turns = [{id:'running',status:'inProgress',items:[]}];
  const h = setup(null,{saved,records:[live]});
  try {
    await select(h,'a');
    const {store} = h;
    store.dismissQueued('discard');
    assert.equal(store.draft.value!.queued.length,4);
    const draft = store.draft.value!;
    const saving = store.saveGoal(null);
    assert.equal(await store.retractQueued('discard'),false);
    h.pending.at(-1)!.job.resolve({});
    await tick();
    h.pending.at(-1)!.job.resolve({...snapshot('a'),thread:live});
    assert.equal(await saving,true);
    const failed = store.retractQueued('discard', {restoreDraft:true});
    h.pending.at(-1)!.job.reject(Object.assign(Error('cancel failed'), {status:502}));
    assert.equal(await failed,false);
    assert.equal(store.draft.value!.error,'cancel failed');
    assert.equal(store.draft.value!.queued.length,4);
    assert.equal(store.draft.value!.text,'');
    assert.equal(store.isRetracting('discard'),false);
    for (const messageId of ['discard','later','earlier']) {
      const restoreDraft = messageId !== 'discard';
      const pending = store.retractQueued(messageId,{restoreDraft});
      const request = h.pending.at(-1)!;
      assert.equal(request.path,'/threads/a/retract');
      assert.deepEqual(request.data,{messageId});
      assert.equal(store.isRetracting(messageId),true);
      assert.equal(store.canSend.value,false);
      assert.equal(await store.retractQueued(messageId),false);
      assert.equal(await store.retractQueued('consumed'),false);
      assert.equal(await store.saveGoal(null),false);
      await store.restartBackend();
      assert.equal(h.pending.at(-1),request);
      assert.equal(saved.get('viewer-queued:a')!.includes('retracting'),false);
      if (messageId === 'later') store.setText('edited while waiting');
      request.job.resolve({retracted:true,messageId});
      assert.equal(await pending,true);
      assert.equal(store.isRetracting(messageId),false);
      assert.equal(store.state.toast,restoreDraft?'已撤回并放回输入框':'已撤回，未发送给模型');
    }
    assert.equal(draft.text,'earlier\nlater\nedited while waiting');
    assert.equal(saved.get('viewer-draft:a'),draft.text);
    assert.deepEqual(draft.attachments.map(a=>a.id),['shared','new','old']);
    assert.deepEqual(draft.skills.map(s=>s.path),['shared','new','old']);
    assert.deepEqual(draft.references.map(r=>r.id),['shared','new','old']);
    assert.equal(saved.get('viewer-references:a'),JSON.stringify(draft.references));
    const unknown = store.retractQueued('consumed',{restoreDraft:true});
    h.pending.at(-1)!.job.reject(Object.assign(Error('unknown queued message'),{status:409}));
    await tick();
    assert.equal(h.pending.at(-1)!.path,'/threads/a/open');
    h.pending.at(-1)!.job.resolve({...snapshot('a'),thread:live});
    assert.equal(await unknown,false);
    assert.equal(draft.queued.length,1);
    const pending = store.retractQueued('consumed',{restoreDraft:true});
    h.pending.at(-1)!.job.reject(Object.assign(Error('already consumed'),{status:409}));
    await tick();
    const refresh = h.pending.at(-1)!;
    assert.equal(refresh.path,'/threads/a/open');
    live.turns[0].items.push({id:'receipt',type:'userMessage',clientId:'consumed'});
    refresh.job.resolve({...snapshot('a'),thread:live});
    assert.equal(await pending,false);
    assert.equal(draft.error,'already consumed');
    assert.equal(draft.text,'earlier\nlater\nedited while waiting');
    assert.equal(draft.queued.length,0);
    assert.equal(saved.get('viewer-queued:a'),'[]');
    assert.equal(store.isRetracting('consumed'),false);
  } finally { h.store.dispose(); }
});

test('Codex can locally recover a queued draft only after the turn ends', async () => {
  const queue = [{id:'q',text:'recover',turnId:'run',attachments:[],skills:[]}];
  const live = thread('a');
  live.capabilities = runtimeCapabilities('codex');
  live.turns = [{id:'run',status:'inProgress',items:[]}];
  const h = setup(null,{records:[live],saved:new Map([['viewer-queued:a',JSON.stringify(queue)]])});
  try {
    await select(h,'a');
    assert.equal(await h.store.retractQueued('q'),false);
    h.store.dismissQueued('q');
    assert.equal(h.store.draft.value!.queued.length,1);
    h.emit({method:'turn/completed',params:{threadId:'a',turn:{id:'run',status:'interrupted',items:[]}},seq:1});
    h.store.dismissQueued('q',{restoreDraft:true});
    assert.equal(h.store.draft.value!.text,'recover');
    assert.equal(h.store.draft.value!.queued.length,0);
    assert.equal(h.calls.some(path=>path.endsWith('/retract')),false);
  } finally { h.store.dispose(); }
});
