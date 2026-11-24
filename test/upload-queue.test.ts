import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '../web/api.ts';
import type { Attachment, Snapshot } from '../web/api.ts';
import { createViewerStore } from '../web/store.ts';

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
function deferred<T>() { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
function fixture(host = 'B') {
  const calls: { file: File; result: ReturnType<typeof deferred<Attachment>> }[] = [];
  const client = createClient('/api/hosts/' + host);
  client.request = async <T>(pathname: string) => pathname.endsWith('/open') ? snapshot as T : ({ models: [{ model: 'mock', displayName: 'mock', supportedReasoningEfforts: [] }], modes: [{ mode: 'default', name: '普通' }], skills: [], errors: {}, skillErrors: [], data: [], weekly: null }) as T;
  client.upload = file => { const result = deferred<Attachment>(); calls.push({ file, result }); return result.promise; };
  const store = createViewerStore(client, { getItem: () => null, setItem() {}, removeItem() {} }, { hostName: host, remote: true });
  const snapshot: Snapshot = { thread: { id: 'same', cwd: '/tmp/project', status: { type: 'idle' }, settings: { model: 'mock', effort: null, mode: 'default' }, turns: [] }, requests: [], seq: 0 };
  const open = async () => { await store.selectThread('same', snapshot); store.receive({ method: 'viewer/resync', params: { online: true } }, 'epoch:0'); await tick(); };
  const success = (index: number) => calls[index]!.result.resolve({ id: host + '-' + index, name: calls[index]!.file.name, mime: 'application/octet-stream', size: calls[index]!.file.size });
  const stop = () => { store.dispose(); for (let i = 0; i < calls.length; i++) success(i); };
  return { store, calls, open, success, stop };
}
const file = (name: string) => new File(['contents:' + name], name);

test('continuous file selections queue behind one upload and preserve their order', async () => {
  const h = fixture();
  try {
    await h.open(); const first = h.store.addFiles([file('first.txt')]); const second = h.store.addFiles([file('second.txt')]);
    await tick(); assert.equal(h.calls.length, 1);
    h.success(0); await first; await tick(); assert.equal(h.calls.length, 2, 'second paste must not be discarded');
    assert.equal(h.calls[1]!.file.name, 'second.txt'); h.success(1); await second;
    assert.deepEqual(h.store.draft.value!.attachments.map(a => a.name), ['first.txt', 'second.txt']);
    assert.equal(h.store.draft.value!.uploading, false);
  } finally { h.stop(); }
});

test('a failed file stays visible while later files continue and explicit retry attaches it once', async () => {
  const h = fixture();
  try {
    await h.open(); const batch = h.store.addFiles([file('first.txt'), file('bad.txt'), file('last.txt')]);
    h.success(0); await tick(); h.calls[1]!.result.reject(Object.assign(new Error('upload rejected'), { status: 413 })); await tick();
    assert.equal(h.calls.length, 3, 'a failed middle file must not swallow later selections');
    h.success(2); await batch;
    assert.deepEqual(h.store.draft.value!.attachments.map(a => a.name), ['first.txt', 'last.txt']);
    const failed = h.store.draft.value!.uploads[0]!; assert.equal(failed.file.name, 'bad.txt'); assert.equal(failed.status, 'failed');
    assert.equal(h.store.canSend.value, false);
    const retry = h.store.retryUpload(failed.id); assert.equal(h.calls.length, 4); h.success(3); await retry;
    assert.equal(h.store.draft.value!.uploads.length, 0); assert.equal(h.store.draft.value!.attachments.filter(a => a.name === 'bad.txt').length, 1);
    assert.equal(h.store.canSend.value, true);
  } finally { h.stop(); }
});

test('a successful upload belongs to its original host and draft even after a Codex epoch changes', async () => {
  const a = fixture('A'), b = fixture('B');
  try {
    await a.open(); await b.open(); const first = a.store.addFiles([file('from-A.txt')]), second = b.store.addFiles([file('from-B.txt')]);
    a.store.receive({ method: 'viewer/offline', params: {}, seq: 1 }, 'epoch:1');
    b.success(0); await second; a.success(0); await first;
    assert.deepEqual(a.store.draft.value!.attachments.map(item => item.name), ['from-A.txt']);
    assert.deepEqual(b.store.draft.value!.attachments.map(item => item.name), ['from-B.txt']);
    assert.equal(a.store.draft.value!.uploads.length, 0);
  } finally { a.stop(); b.stop(); }
});

test('unknown upload results are retained without automatic retransmission and can be removed', async () => {
  const h = fixture();
  try {
    await h.open(); const upload = h.store.addFiles([file('unknown.txt')]);
    h.calls[0]!.result.reject(Object.assign(new Error('提交结果未知，请核对；旧消息未重发'), { status: 502 })); await upload; await tick();
    assert.equal(h.calls.length, 1); const pending = h.store.draft.value!.uploads[0]!;
    assert.equal(pending.status, 'unknown'); assert.equal(h.store.canSend.value, false);
    h.store.removeUpload(pending.id); assert.equal(h.store.draft.value!.uploads.length, 0); assert.equal(h.store.canSend.value, true);
  } finally { h.stop(); }
});

test('removing a waiting file prevents its upload without dropping subsequent selections', async () => {
  const h = fixture();
  try {
    await h.open(); const batch = h.store.addFiles([file('first.txt'), file('removed.txt'), file('last.txt')]);
    const waiting = h.store.draft.value!.uploads.find(task => task.file.name === 'removed.txt')!;
    h.store.removeUpload(waiting.id); h.success(0); await tick();
    assert.deepEqual(h.calls.map(call => call.file.name), ['first.txt', 'last.txt']);
    h.success(1); await batch;
    assert.deepEqual(h.store.draft.value!.attachments.map(item => item.name), ['first.txt', 'last.txt']);
  } finally { h.stop(); }
});

test('pending and failed File objects prevent automatic draft reload rather than disappear in JSON', async () => {
  const h = fixture();
  try {
    await h.open(); const upload = h.store.addFiles([file('keep.txt')]);
    assert.throws(() => h.store.stashDrafts(), /待处理附件/);
    h.calls[0]!.result.reject(Object.assign(new Error('try again later'), { status: 503 })); await upload;
    assert.throws(() => h.store.stashDrafts(), /待处理附件/);
    await h.store.restartBackend(); assert.match(h.store.state.toast, /待处理附件/);
  } finally { h.stop(); }
});
