import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, symlink, rm, writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import os from 'node:os';
import path from 'node:path';
import { serve } from '../server/main.ts';
import { AppServer } from '../server/adapter.ts';
import { reduceNotice, windowsEvidence } from '../shared/protocol.ts';
import { directoryPath } from '../server/files.ts';
import type { Notice, Thread } from '../shared/protocol.ts';

test('authentication renews both deadlines on access, but never revives an expired or invalid cookie', async t => {
  const dir = await mkdtemp('/tmp/viewer-auth-');
  const adapter = new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] });
  const app = await serve({ roots: [dir], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0, adapter });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  try {
    const login = await fetch(app.launchUrl, { redirect: 'manual' });
    const cookie = login.headers.get('set-cookie')!.split(';')[0];
    const read = () => fetch(app.origin + '/api/watchdogs', { headers: { cookie } });
    now += 23 * 3600_000;
    const renewed = await read(); assert.equal(renewed.status, 200);
    assert.equal(renewed.headers.get('set-cookie'), `${cookie}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400`);
    now += 2 * 3600_000;
    assert.equal((await read()).status, 200, 'still valid beyond the original 24 hours');
    const invalid = await fetch(app.origin + '/api/watchdogs', { headers: { cookie: `${cookie.split('=')[0]}=invalid` } });
    assert.equal(invalid.status, 401); assert.equal(invalid.headers.get('set-cookie'), null);
    now += 86400_000;
    const expired = await read(); assert.equal(expired.status, 401);
    assert.equal(expired.headers.get('set-cookie'), null);
    assert.match((await expired.json()).error, /登录已过期/);
  } finally { t.mock.restoreAll(); await app.stop(); await rm(dir, { recursive: true, force: true }); }
});

test('thread listing sorts merged timestamps and resolves an appended hybrid project root', async () => {
  const dir = await mkdtemp('/tmp/viewer-thread-order-');
  const root = path.join(dir, 'project'), cwd = path.join(root, 'native'), hybridCwd = path.join(root, 'hybrid');
  const dataDir = path.join(dir, 'data'), stateFile = path.join(dir, 'codex.json');
  let app: Awaited<ReturnType<typeof serve>> | undefined;
  try {
    await Promise.all([mkdir(cwd, { recursive: true }), mkdir(hybridCwd, { recursive: true }), mkdir(dataDir)]);
    execFileSync('git', ['init', '--quiet', root]);
    const native: Thread = { id: 'native', cwd, updatedAt: 20, status: { type: 'idle' }, turns: [] };
    const cached: Thread = { ...native, id: 'cached', updatedAt: 10 };
    const snapshot: Thread = { ...native, id: 'hybrid', cwd: hybridCwd, projectRoot: hybridCwd, updatedAt: 30 };
    await writeFile(stateFile, JSON.stringify({ threads: [native, cached], next: 0 }));
    const db = new DatabaseSync(path.join(dataDir, 'hybrid.sqlite'));
    try {
      db.exec('CREATE TABLE conversations(id TEXT PRIMARY KEY,data TEXT NOT NULL)');
      db.prepare('INSERT INTO conversations VALUES (?,?)').run(snapshot.id, JSON.stringify({
        id: snapshot.id, active: snapshot.id, bindings: [{ runtimeId: 'codex', sessionId: snapshot.id, cursor: 0 }],
        snapshot, handoffs: [], inherited: [],
      }));
    } finally { db.close(); }
    const adapter = new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')], env: { ...process.env, VIEWER_FAKE_STATE: stateFile } });
    app = await serve({ roots: [root], dataDir, runtimeDir: path.join(dir, 'run'), port: 0, adapter });
    const { origin, launchUrl } = app;
    const cookie = (await fetch(launchUrl, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0];
    const opened = await fetch(`${origin}/api/threads/${cached.id}/open`, { method: 'POST', headers: { cookie, origin, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(opened.status, 200);
    await opened.json();
    await adapter.call('mock/turn', { threadId: cached.id });
    const response = await fetch(`${origin}/api/threads`, { headers: { cookie } });
    assert.equal(response.status, 200);
    const { data } = await response.json() as { data: Thread[] };
    assert.deepEqual(data.map(t => t.id), [cached.id, snapshot.id, native.id]);
    assert.ok(data[0].updatedAt! > snapshot.updatedAt!);
    assert.deepEqual(data.slice(1).map(t => t.updatedAt), [snapshot.updatedAt, native.updatedAt]);
    assert.deepEqual(data.map(t => t.projectRoot), [root, root, root]);
  } finally { await app?.stop(); await rm(dir, { recursive: true, force: true }); }
});

test('native disconnect invalidates the cached running turn and pending approvals', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'viewer-disconnect-'));
  const adapter = new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] });
  const app = await serve({ roots: [dir], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0, adapter });
  try {
    const cookie = (await fetch(app.launchUrl, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0];
    const created = await fetch(app.origin + '/api/threads', { method: 'POST', headers: { cookie, origin: app.origin, 'content-type': 'application/json' }, body: JSON.stringify({ cwd: dir }) });
    const { thread } = await created.json();
    adapter.emit('notice', { method: 'turn/started', params: { threadId: thread.id, turn: { id: 'running', status: 'inProgress', items: [] } } });
    adapter.emit('request', { id: 'approval', method: 'item/commandExecution/requestApproval', params: { threadId: thread.id, turnId: 'running', command: 'pwd' } });
    adapter.emit('notice', { method: 'thread/disconnected', params: { threadId: thread.id, status: 'unknown', error: 'stream closed' } });
    const response = await fetch(app.origin + '/api/threads/' + thread.id, { headers: { cookie } });
    const snapshot = await response.json();
    assert.equal(snapshot.thread.status.type, 'systemError');
    assert.equal(snapshot.thread.executionUncertain, true);
    assert.equal(snapshot.thread.turns.at(-1).status, 'failed');
    assert.match(snapshot.thread.runtimeError, /stream closed/);
    assert.deepEqual(snapshot.requests, []);
  } finally { await app.stop(); await rm(dir, { recursive: true, force: true }); }
});

test('late turn/start cannot undo completion; Windows access is flagged', () => {
  const t: Thread = { id:'t',cwd:'/tmp',turns:[{id:'a',status:'completed',items:[]}],status:{type:'idle'} };
  reduceNotice(t,{method:'turn/started',params:{threadId:'t',turn:{id:'a',status:'inProgress',items:[]}}});
  assert.equal(t.status?.type,'idle'); assert.ok(windowsEvidence({command:'powershell.exe Get-Date'}).length); assert.equal(windowsEvidence({command:'pwd'}).length,0);
});
test('retired app and model-check endpoints cannot dispatch work, and stale app context is rejected', async () => {
  const dir = await mkdtemp('/tmp/viewer-retired-');
  const adapter = new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] });
  const app = await serve({ roots: [dir], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0, adapter });
  try {
    const login = await fetch(app.launchUrl, { redirect: 'manual' }), cookie = login.headers.get('set-cookie')!.split(';')[0];
    const request = (route: string, data: unknown = {}) => fetch(app.origin + '/api' + route, { method: 'POST', headers: { cookie, origin: app.origin, 'content-type': 'application/json' }, body: JSON.stringify(data) });
    const { thread } = await (await request('/threads', { cwd: dir })).json();
    let calls = 0;
    const call = adapter.call.bind(adapter);
    adapter.call = async (method, params) => { calls++; return call(method, params); };
    assert.equal((await request(`/threads/${thread.id}/mcp-apps/turn/item/open`)).status, 404);
    assert.equal((await request('/mcp-apps/' + 'a'.repeat(48) + '/rpc', { method: 'tools/call', params: {} })).status, 404);
    assert.equal((await request(`/threads/${thread.id}/model-check`)).status, 404);
    const stale = await request(`/threads/${thread.id}/turns`, { text: 'stale app message', attachments: [], appContexts: [] });
    assert.equal(stale.status, 400); assert.match((await stale.json()).error, /应用上下文已停用/);
    assert.equal(calls, 0);
    assert.match(login.headers.get('content-security-policy')!, /frame-src 'none'/);
  } finally { await app.stop(); await rm(dir, { recursive: true, force: true }); }
});
test('delta updates replace only their item and leave prior snapshots untouched', () => {
  const t: Thread = { id: 't', cwd: '/tmp', turns: [{ id: 'turn', status: 'inProgress', items: [
    { id: 'log', type: 'commandExecution', aggregatedOutput: 'old' },
    { id: 'reason', type: 'reasoning', summary: ['before'] },
  ] }] };
  const [log, reason] = t.turns![0].items;
  reduceNotice(t, { method: 'item/reasoning/summaryTextDelta', params: { threadId: 't', turnId: 'turn', itemId: 'reason', delta: '+after', summaryIndex: 0 } });
  assert.equal(t.turns![0].items[0], log);
  assert.notEqual(t.turns![0].items[1], reason);
  assert.deepEqual(reason.summary, ['before']);
  assert.deepEqual(t.turns![0].items[1].summary, ['before+after']);
  reduceNotice(t, { method: 'item/commandExecution/outputDelta', params: { threadId: 't', turnId: 'turn', itemId: 'log', delta: '+new' } });
  assert.equal(log.aggregatedOutput, 'old');
  assert.equal(t.turns![0].items[0].aggregatedOutput, 'old+new');
});
test('reasoning stream handles pre-start parts, out-of-order indices, late item/started, and ignores post-completion replays', () => {
  const t: Thread = { id: 't', cwd: '/tmp', turns: [{ id: 'turn', status: 'inProgress', retryMessage: 'retrying', items: [] }] };
  const base = { threadId: 't', turnId: 'turn', itemId: 'r1' };
  // Invalid indices before item/started must not create a stray item or clear retryMessage.
  for (const summaryIndex of [-1, 1.5, 1000, 'bad', null, '', false, true, []]) {
    reduceNotice(t, { method: 'item/reasoning/summaryTextDelta', params: { ...base, summaryIndex, delta: 'X' } });
    reduceNotice(t, { method: 'item/reasoning/summaryPartAdded', params: { ...base, summaryIndex } });
  }
  assert.equal(t.turns![0].items.length, 0);
  assert.equal(t.turns![0].retryMessage, 'retrying');
  reduceNotice(t, { method: 'item/reasoning/summaryPartAdded', params: { ...base, summaryIndex: 1 } });
  reduceNotice(t, { method: 'item/reasoning/summaryTextDelta', params: { ...base, summaryIndex: 1, delta: 'B' } });
  const beforeStart = t.turns![0].items[0];
  assert.equal(beforeStart.type, 'reasoning');
  assert.equal(beforeStart.summary?.[1], 'B');
  // Late item/started with empty summary must not wipe already-received deltas.
  reduceNotice(t, { method: 'item/started', params: { ...base, item: { id: 'r1', type: 'reasoning', summary: [] } } });
  assert.equal(t.turns![0].items[0].summary?.[1], 'B');
  reduceNotice(t, { method: 'item/reasoning/summaryTextDelta', params: { ...base, summaryIndex: 0, delta: 'A' } });
  reduceNotice(t, { method: 'item/reasoning/summaryTextDelta', params: { ...base, summaryIndex: 1, delta: '2' } });
  assert.deepEqual(t.turns![0].items[0].summary, ['A', 'B2']);
  // Empty summary on item/completed keeps streamed text while non-empty completed summary replaces it.
  reduceNotice(t, { method: 'item/completed', params: { ...base, item: { id: 'r1', type: 'reasoning', summary: [] } } });
  assert.deepEqual(t.turns![0].items[0].summary, ['A', 'B2']);
  reduceNotice(t, { method: 'item/completed', params: { ...base, item: { id: 'r1', type: 'reasoning', summary: ['A done', 'B2 done'] } } });
  assert.equal(t.turns![0].items[0].viewerState, 'completed');
  // Replayed deltas, late item/started, or late turn/started after completion must not duplicate text or regress state.
  reduceNotice(t, { method: 'item/reasoning/summaryTextDelta', params: { ...base, summaryIndex: 1, delta: ' dup' } });
  reduceNotice(t, { method: 'item/reasoning/summaryPartAdded', params: { ...base, summaryIndex: 2 } });
  reduceNotice(t, { method: 'item/started', params: { ...base, item: { id: 'r1', type: 'reasoning', summary: [] } } });
  reduceNotice(t, { method: 'turn/completed', params: { threadId: 't', turn: { id: 'turn', status: 'completed', items: [{ id: 'r1', type: 'reasoning', summary: [] }] } } });
  reduceNotice(t, { method: 'turn/started', params: { threadId: 't', turn: { id: 'turn', status: 'inProgress', items: [{ id: 'r1', type: 'reasoning', summary: [] }] } } });
  assert.deepEqual(t.turns![0].items[0].summary, ['A done', 'B2 done']);
  assert.equal(t.turns![0].items[0].viewerState, 'completed');

  // Missed item/completed is closed by completed turn/completed, whereas interrupted turn preserves running state.
  const t2: Thread = { id: 't2', cwd: '/tmp', turns: [
    { id: 'done', status: 'inProgress', items: [{ id: 'r2', type: 'reasoning', viewerState: 'running', summary: [null as unknown as string, 'part2'] }] },
    { id: 'stop', status: 'inProgress', items: [{ id: 'r3', type: 'reasoning', viewerState: 'running', summary: ['partial'] }] },
  ] };
  reduceNotice(t2, { method: 'item/reasoning/summaryPartAdded', params: { threadId: 't2', turnId: 'done', itemId: 'r2', summaryIndex: 0 } });
  assert.equal(t2.turns![0].items[0].summary?.[0], '');
  reduceNotice(t2, { method: 'turn/completed', params: { threadId: 't2', turn: { id: 'done', status: 'completed', items: [{ id: 'r2', type: 'reasoning', summary: [] }] } } });
  assert.equal(t2.turns![0].items[0].viewerState, 'completed');
  assert.deepEqual(t2.turns![0].items[0].summary, ['', 'part2']);
  reduceNotice(t2, { method: 'turn/completed', params: { threadId: 't2', turn: { id: 'stop', status: 'interrupted', items: [{ id: 'r3', type: 'reasoning', summary: [] }] } } });
  assert.equal(t2.turns![1].items[0].viewerState, 'running');
  assert.deepEqual(t2.turns![1].items[0].summary, ['partial']);
});
test('large SSE frames reach consuming clients, slow clients stay bounded, and only hashed assets are cached', { timeout: 15000 }, async () => {
  const dir = await mkdtemp('/tmp/viewer-transmission-');
  const staticDir = path.join(dir, 'static');
  await mkdir(path.join(staticDir, 'assets'), { recursive: true });
  await Promise.all(['index.html', 'assets/main-12345678.js', 'assets/current.js'].map(file => writeFile(path.join(staticDir, file), 'test resource')));
  const adapter = new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] });
  const app = await serve({ roots: [dir], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0, adapter, staticDir });
  const connections: IncomingMessage[] = [], streams: ServerResponse[] = [];
  app.server.on('request', (req, res) => { if (req.url === '/api/events') streams.push(res); });
  try {
    const cookie = (await fetch(app.launchUrl, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0];
    for (const file of ['/', '/assets/current.js', '/api/threads']) {
      const response = await fetch(app.origin + file, { headers: { cookie } });
      assert.equal(response.headers.get('cache-control'), 'no-store'); await response.arrayBuffer();
    }
    const cached = await fetch(app.origin + '/assets/main-12345678.js', { headers: { cookie } });
    assert.equal(cached.headers.get('set-cookie'), null);
    assert.equal(cached.headers.get('cache-control'), 'private, max-age=31536000, immutable'); await cached.arrayBuffer();
    assert.equal((await fetch(app.origin + '/assets/main-12345678.js')).status, 401);
    const { thread } = await (await fetch(app.origin + '/api/threads', { method: 'POST', headers: { cookie, origin: app.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ cwd: dir }) })).json();
    const connect = () => new Promise<IncomingMessage>((resolve, reject) => {
      get(app.origin + '/api/events', { headers: { cookie } }, res => { connections.push(res); resolve(res); }).on('error', reject);
    });
    const fast = await connect(); let text = '';
    fast.setEncoding('utf8'); fast.on('data', chunk => { text += chunk; });
    const delta = 'x'.repeat(131072);
    const emit = () => adapter.emit('notice', { method: 'item/agentMessage/delta', params: { threadId: thread.id, turnId: 'turn', itemId: 'answer', delta } });
    emit();
    for (let i = 0; i < 100 && !text.includes(delta); i++) await delay(5);
    assert.ok(text.includes(delta)); assert.equal(fast.destroyed, false);
    const huge='x'.repeat(8_100_000)+'end-of-large-frame';text='';
    adapter.emit('notice',{method:'thread/name/updated',params:{threadId:thread.id,threadName:huge}});
    adapter.emit('notice',{method:'thread/name/updated',params:{threadId:thread.id,threadName:'next-after-large-frame'}});
    for(let i=0;i<200&&!text.includes('next-after-large-frame');i++)await delay(5);
    assert.ok(text.includes('end-of-large-frame'));assert.ok(text.includes('next-after-large-frame'));
    const slow = await connect(); slow.pause();
    // Yield between writes so the consuming connection can drain; the paused peer cannot.
    for (let i = 0; i < 200 && !streams[1].destroyed; i++) { text = ''; emit(); await delay(2); }
    assert.equal(streams[1].destroyed,false);
    assert.ok(streams[1].writableLength<2*delta.length);
    let slowText='';slow.setEncoding('utf8');slow.on('data',chunk=>{slowText+=chunk;});slow.resume();
    for(let i=0;i<200&&(slowText.match(/viewer\/resync/g)||[]).length<2;i++)await delay(5);
    assert.ok((slowText.match(/viewer\/resync/g)||[]).length>=2);
    assert.equal(fast.destroyed, false);
    text = ''; emit();
    for (let i = 0; i < 100 && !text.includes(delta); i++) await delay(5);
    assert.ok(text.includes(delta));
  } finally { for (const res of connections) res.destroy(); await app.stop(); await rm(dir, { recursive: true, force: true }); }
});
test('active snapshots and automatic naming do not read an unfinished rollout; idle read failures remain visible', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'viewer-live-read-'));
  const adapter = new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] });
  const call = adapter.call.bind(adapter);
  let failReads = false, reads = 0;
  adapter.call = async (method, params = {}) => {
    if (method === 'thread/read') { reads++; if (failReads) throw new Error('failed to read thread: rollout at /tmp/session.jsonl is empty'); }
    return call(method, params);
  };
  const app = await serve({ roots: [dir], dataDir: path.join(dir, 'data'), runtimeDir: path.join(dir, 'run'), port: 0, adapter });
  try {
    const login = await fetch(app.launchUrl, { redirect: 'manual' }), cookie = login.headers.get('set-cookie')!.split(';')[0];
    const post = (url: string, data: unknown = {}) => fetch(app.origin + '/api' + url, { method: 'POST', headers: { cookie, origin: app.origin, 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    const { thread } = await (await post('/threads', { cwd: dir })).json();
    const named = new Promise<void>(resolve => {
      const finish = (n: Notice) => { if (n.method === 'thread/name/updated' && n.params.threadId === thread.id) { adapter.off('notice', finish); resolve(); } };
      adapter.on('notice', finish);
    });
    failReads = true;
    assert.equal((await post(`/threads/${thread.id}/turns`, { text: 'approve', attachments: [] })).status, 200);
    const opened = await post(`/threads/${thread.id}/open`);
    assert.equal(opened.status, 200);
    const snapshot = await opened.json();
    await named;
    assert.equal(snapshot.thread.status.type, 'active'); assert.equal(snapshot.thread.turns[0].items[0].content[0].text, 'approve');
    assert.equal(snapshot.requests.length, 1); assert.equal(reads, 0);
    assert.equal((await post('/threads/missing/open')).status, 502);
    const completed = new Promise<void>(resolve => {
      const finish = (n: Notice) => { if (n.method === 'turn/completed' && n.params.threadId === thread.id) { adapter.off('notice', finish); resolve(); } };
      adapter.on('notice', finish);
    });
    await post(`/threads/${thread.id}/interrupt`); await completed;
    assert.equal((await post(`/threads/${thread.id}/open`)).status, 502);
    failReads = false;
    assert.equal((await post(`/threads/${thread.id}/open`)).status, 200);
  } finally { await app.stop(); await rm(dir, { recursive: true, force: true }); }
});
test('authenticated HTTP, root boundaries, uploads, turns and single-use approval', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(),'viewer-test-'));
  const root = path.join(dir,'root'); await mkdir(root); await symlink(os.tmpdir(),path.join(root,'escape'));
  const app = await serve({ roots:[root],dataDir:path.join(dir,'data'),runtimeDir:path.join(dir,'run'),port:0,
    adapter:new AppServer({command:process.execPath,args:[path.resolve('test/fake-codex.ts')]}) });
  try {
    assert.equal((await fetch(app.origin+'/api/threads')).status,401);
    const login = await fetch(app.launchUrl,{redirect:'manual'}); const cookie = login.headers.get('set-cookie')!.split(';')[0];
    const request = (p:string, data?:unknown, origin=app.origin) => fetch(app.origin+'/api'+p,{method:data === undefined?'GET':'POST',headers:{cookie,origin,'Content-Type':'application/json'},body:data === undefined?undefined:JSON.stringify(data)});
    assert.equal((await request('/threads',{},'https://evil.example')).status,403);
    assert.equal((await request('/directories?path='+encodeURIComponent(path.join(root,'escape')))).status,403);
    const created = await (await request('/threads',{cwd:root})).json(); const id = created.thread.id;
    const usage = await (await request('/usage')).json();
    assert.equal(usage.weekly.usedPercent, 27); assert.equal(usage.resetCount, 2);
    const upload = await fetch(app.origin+'/api/attachments?name=hello.txt',{method:'POST',headers:{cookie,origin:app.origin},body:'hello'});
    assert.equal(upload.status,200); const file = await upload.json(); assert.equal(file.path,undefined);
    assert.equal(await (await fetch(app.origin+'/api/attachments/'+file.id,{headers:{cookie}})).text(),'hello');
    assert.equal((await request(`/threads/${id}/turns`,{text:'approve',attachments:[file.id]})).status,200);
    let snapshot;
    for (let i=0;i<30;i++) { snapshot = await (await request(`/threads/${id}`)).json(); if (snapshot.requests.length) break; await new Promise(r=>setTimeout(r,20)); }
    assert.equal(snapshot.requests.length,1); const approval = snapshot.requests[0]; assert.equal(approval.windows,true);
    assert.equal((await request('/requests/'+approval.id,{decision:'accept'})).status,200);
    assert.equal((await request('/requests/'+approval.id,{decision:'accept'})).status,409);
    for (let i=0;i<30;i++) { snapshot = await (await request(`/threads/${id}`)).json(); if (snapshot.thread.status.type==='idle') break; await new Promise(r=>setTimeout(r,20)); }
    assert.equal(snapshot.thread.turns[0].items.at(-1).text.includes('\\frac'),true);
    assert.equal(snapshot.thread.status.type,'idle'); assert.ok(snapshot.seq>0);
    assert.equal(snapshot.thread.tokenUsage.last.totalTokens, 25000);
  } finally { await app.stop(); await rm(dir,{recursive:true,force:true}); }
});

test('native folder selection grants only the selected directory and survives restart', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'viewer-picker-'));
  const root = path.join(dir, 'root'), selected = path.join(dir, '中文 project'), sibling = path.join(dir, 'other');
  await Promise.all([mkdir(root), mkdir(selected), mkdir(sibling)]);
  await symlink(sibling, path.join(selected, 'escape'));
  let choice: string | null = selected, picks = 0;
  const start = () => serve({ roots: [root], dataDir: path.join(dir, 'data'), runtimeDir: path.join(dir, 'run'), port: 0,
    adapter: new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] }),
    picker: async initial => { assert.equal(initial, root); picks++; return choice; } });
  let app = await start();
  try {
    let cookie = (await fetch(app.launchUrl, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0];
    const request = (p: string, data?: unknown, origin = app.origin) => fetch(app.origin + '/api' + p, { method: data === undefined ? 'GET' : 'POST', headers: { cookie, origin, 'Content-Type': 'application/json' }, body: data === undefined ? undefined : JSON.stringify(data) });
    const browse = (p: string) => request('/directories?' + new URLSearchParams({ path: p }));
    assert.equal((await request('/directories/pick', {}, 'https://evil.example')).status, 403);
    assert.equal((await request('/directories/pick', { path: sibling })).status, 403);
    assert.equal(picks, 0);
    assert.equal((await browse(selected)).status, 403);
    assert.deepEqual(await (await request('/directories/pick', {})).json(), { path: selected });
    assert.equal((await browse(selected)).status, 200);
    assert.equal((await browse(path.join(selected, 'escape'))).status, 403);
    assert.equal((await browse(sibling)).status, 403);
    assert.equal((await request('/threads', { cwd: selected })).status, 200);
    choice = null;
    assert.deepEqual(await (await request('/directories/pick', {})).json(), { path: null });
    await app.stop(); app = await start();
    cookie = (await fetch(app.launchUrl, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0];
    assert.equal((await browse(selected)).status, 200);
    assert.equal((await browse(sibling)).status, 403);
    assert.equal(await directoryPath('~/project'), path.join(os.homedir(), 'project'));
    await assert.rejects(directoryPath('../relative'), /完整/);
    await assert.rejects(directoryPath('/tmp/line\nbreak'), /无效/);
    if (process.env.WSL_DISTRO_NAME) {
      assert.equal(await directoryPath(`\\\\wsl.localhost\\${process.env.WSL_DISTRO_NAME}${selected.replaceAll('/', '\\')}`), selected);
      assert.equal(await directoryPath('C:\\Users'), '/mnt/c/Users');
    }
  } finally { await app.stop(); await rm(dir, { recursive: true, force: true }); }
});

test('Viewer sessions on different ports keep separate cookies on the same host',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'viewer-port-cookies-'));
 const apps:Awaited<ReturnType<typeof serve>>[]=[];
 try{
  for(const name of ['first','second']){
   const adapter=new AppServer({command:process.execPath,args:[path.resolve('test/fake-codex.ts')]});
   apps.push(await serve({roots:[dir],dataDir:dir+'/'+name+'-data',runtimeDir:dir+'/'+name+'-run',port:0,adapter}));
  }
  const cookies=await Promise.all(apps.map(async app=>{
   const login=await fetch(app.launchUrl,{redirect:'manual'});
   assert.equal(login.status,303);
   return login.headers.get('set-cookie')!.split(';')[0];
  }));
  assert.notEqual(cookies[0].split('=')[0],cookies[1].split('=')[0]);
  for(let index=0;index<apps.length;index++){
   const app=apps[index],own=cookies[index],other=cookies[1-index];
   assert.equal(own.split('=')[0],'viewer_'+new URL(app.origin).port);
   for(const ordered of [cookies,[...cookies].reverse()]){
    const cookie=['viewer=stale-legacy-session',...ordered].join('; ');
    const result=await fetch(app.origin+'/api/watchdogs',{headers:{cookie}});
    assert.equal(result.status,200);
    assert.equal(result.headers.get('set-cookie'),own+'; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400');
   }
   const wrong=await fetch(app.origin+'/api/watchdogs',{headers:{cookie:other}});
   assert.equal(wrong.status,401);
  }
 }finally{
  await Promise.all(apps.map(app=>app.stop()));
  await rm(dir,{recursive:true,force:true});
 }
});
