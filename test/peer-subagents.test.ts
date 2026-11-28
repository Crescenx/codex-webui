import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { serve } from '../server/main.ts';
import { AppServer } from '../server/adapter.ts';
import { RuntimeServers } from '../server/runtimes.ts';
import type { Obj, Thread } from '../shared/protocol.ts';

const peerModule = fileURLToPath(new URL('../../antigravity-acp-exoskeleton/examples/viewer-peers.mjs', import.meta.url));

const stubPeers = 'data:text/javascript,' + encodeURIComponent(`
  export const archiveCalls = [];
  export class ViewerPeers {
    async archived(side, id) { archiveCalls.push([side, id]); }
    isChild(side, id) { return side === 'codex' && id.startsWith('cache-child-'); }
    event() { return false; }
    offline() {}
    async close() {}
  }
`);

class Recording extends AppServer {
  calls: { method: string; params: Obj }[] = [];
  responses = new Map<unknown, Obj>();
  override async call(method: string, params: Obj = {}) {
    this.calls.push({ method, params: structuredClone(params) });
    return super.call(method, params);
  }
  override respond(id: unknown, result: Obj) {
    this.responses.set(id, result);
  }
}

async function until(check: () => Promise<boolean>, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(25);
  }
  throw Error('condition did not settle');
}

test('successful archive RPCs call the PeerBridge hook for both native runtimes', async t => {
  const codex = new AppServer(), google = new AppServer();
  const archive = (method: string, params: Obj) => {
    assert.equal(method, 'thread/archive');
    if (params.threadId === 'rejected') throw Error('archive rejected');
    return { archived: true };
  };
  const codexCall = t.mock.method(codex, 'call', async (method: string, params: Obj) => archive(method, params));
  const googleCall = t.mock.method(google, 'call', async (method: string, params: Obj) => archive(method, params));
  const adapter = new RuntimeServers(codex, google);
  await adapter.enablePeers(stubPeers, '/tmp');
  try {
    const { archiveCalls } = await import(stubPeers);
    assert.deepEqual(await adapter.call('thread/archive', { threadId: 'codex-root' }), { archived: true });
    assert.deepEqual(await adapter.call('thread/archive', { threadId: 'agy:google-root' }), { archived: true });
    await assert.rejects(adapter.call('thread/archive', { threadId: 'rejected' }), /archive rejected/);
    assert.deepEqual(codexCall.mock.calls[0]!.arguments, ['thread/archive', { threadId: 'codex-root' }]);
    assert.deepEqual(googleCall.mock.calls[0]!.arguments, ['thread/archive', { threadId: 'google-root' }]);
    assert.deepEqual(archiveCalls, [['codex', 'codex-root'], ['antigravity', 'google-root']]);
  } finally { await adapter.closePeers(); }
});

test('idle child reads return full history and both terminal paths retain metadata only', async () => {
  const dir = await mkdtemp('/tmp/viewer-child-cache-');
  const codex = new Recording({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] });
  const app = await serve({ roots: [dir], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0, adapter: codex, antigravity: new AppServer(), peerModule: stubPeers });
  try {
    const cookie = (await fetch(app.launchUrl, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]!;
    const root = (await codex.call('thread/start', { cwd: dir })).thread as Thread;
    const read = async (id: string) => {
      const response = await fetch(app.origin + '/api/threads/' + id + '?refresh=1', { headers: { cookie } });
      assert.equal(response.status, 200);
      return (await response.json()).thread as Thread;
    };
    const setReadError = (id: string, error: Obj | null) => codex.call('mock/threadReadError', { threadId: id, error });
    const emptyRollout = { code: -32600, message: 'rollout at /mock/agent.jsonl is empty' };

    for (const terminal of ['read', 'notice']) {
      const id = 'cache-child-' + terminal;
      await codex.call('mock/agent', { threadId: root.id, id, silent: true });
      await codex.call('mock/agentEvent', { threadId: id, delta: 'saved answer', status: terminal === 'read' ? 'completed' : 'inProgress', silent: true });
      const full = await read(id);
      assert.equal(full.turns?.[0]?.items.at(-1)?.text, 'saved answer');
      assert.equal(full.turns?.[0]?.status, terminal === 'read' ? 'completed' : 'inProgress');
      await setReadError(id, emptyRollout);
      if (terminal === 'notice') {
        assert.deepEqual((await read(id)).turns, full.turns);
        let entered!: () => void, release!: (result: Obj) => void;
        const started = new Promise<void>(resolve => { entered = resolve; });
        const stale = new Promise<Obj>(resolve => { release = resolve; });
        const call = codex.call.bind(codex);
        codex.call = async (method, params) => {
          if (method !== 'thread/read' || params?.threadId !== id) return call(method, params);
          entered();
          return stale;
        };
        const inFlight = read(id);
        await started;
        await codex.call('mock/agentEvent', { threadId: id, status: 'completed' });
        codex.call = call;
        release({ thread: full });
        assert.equal((await inFlight).turns?.[0]?.status, 'completed');
      }
      const cached = await read(id);
      assert.equal(cached.id, id);
      assert.equal(cached.parentThreadId, root.id);
      assert.equal(cached.status?.type, 'idle');
      assert.equal(cached.turns, undefined, terminal);
      await setReadError(id, null);
      assert.equal((await read(id)).turns?.[0]?.items.at(-1)?.text, 'saved answer');
    }
  } finally {
    await app.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('PeerBridge cross-provider subagents stay hidden from sidebar, stay read-only, survive restart, and stop cleanly', async (t) => {
  const dir = await mkdtemp('/tmp/viewer-peer-subagents-');
  await mkdir(dir + '/workspace');
  const make = (name: string, models: string) =>
    new Recording({
      command: process.execPath,
      args: [path.resolve('test/fake-codex.ts')],
      env: { ...process.env, VIEWER_FAKE_STATE: dir + '/' + name + '.json', VIEWER_FAKE_MODELS: models },
    });

  const codex = make('codex', 'codex-mock');
  const google = make('google', 'gem-mock');
  let app = await serve({
    roots: [dir + '/workspace'],
    dataDir: dir + '/data',
    runtimeDir: dir + '/run',
    port: 0,
    adapter: codex,
    antigravity: google,
    peerModule,
  });

  const connect = async (currentApp: typeof app) => {
    const cookie = (await fetch(currentApp.launchUrl, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0];
    const req = async (route: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => {
      const response = await fetch(currentApp.origin + '/api' + route, {
        method,
        headers: { cookie, origin: currentApp.origin, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, data: (await response.json()) as Obj };
    };
    return { cookie, req };
  };

  try {
    const { cookie, req } = await connect(app);

    // Subscribe to SSE so we can verify real-time viewer/subagentsChanged notifications.
    const sseEvents: { method: string; params: Obj }[] = [];
    const sseAbort = new AbortController();
    const sseResponse = await fetch(app.origin + '/api/events', { headers: { cookie }, signal: sseAbort.signal });
    const reader = sseResponse.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';
    const ssePump = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          sseBuf += decoder.decode(value, { stream: true });
          const frames = sseBuf.split('\n\n');
          sseBuf = frames.pop()!;
          for (const frame of frames) {
            const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
            if (dataLine) sseEvents.push(JSON.parse(dataLine.slice(6)));
          }
        }
      } catch { /* aborted on cleanup */ }
    })();

    // Start an Antigravity parent thread.
    const started = await req('/threads', { cwd: dir + '/workspace', model: 'antigravity/gem-mock' });
    assert.equal(started.status, 200);
    const parent = started.data.thread as Thread;
    const parentBare = parent.id.slice(4);

    await t.test('early branch and native subagent starts are forwarded before PeerBridge registration', async () => {
      for (const thread of [
        { id: 'early-branch', cwd: path.join(dir, 'data', 'peer-worktrees', 'trees', 'early-branch') },
        { id: 'early-native', cwd: path.join(dir, 'external'), parentThreadId: parent.id },
      ]) {
        codex.emit('notice', { method: 'thread/started', params: { thread } });
        codex.emit('notice', { method: 'turn/started', params: { threadId: thread.id, turn: { id: 'early-turn', status: 'inProgress', items: [] } } });
        await until(async () => sseEvents.some(e => e.params.threadId === thread.id && e.method === 'turn/started'));
        assert.deepEqual(sseEvents.filter(e => e.params.threadId === thread.id).map(e => e.method), ['thread/started', 'turn/started']);
      }
    });

    // Trigger PeerBridge cross-provider spawn from Antigravity -> Codex (running hold-tool).
    google.emit('request', {
      id: 'peer-call-1',
      method: 'item/tool/call',
      params: {
        threadId: parentBare,
        turnId: 'turn-p1',
        callId: 'call-spawn-1',
        namespace: 'collaboration',
        tool: 'invoke_subagent',
        arguments: {
          Subagents: [{ TypeName: 'self', Role: 'impl', Model: 'codex-mock', Prompt: 'hold-tool implement feature' }],
        },
      },
    });
    await until(async () => google.responses.has('peer-call-1'));

    // Real-time SSE notification must fire for the parent thread.
    await until(async () => sseEvents.some((e) => e.method === 'viewer/subagentsChanged' && e.params.threadId === parent.id));
    const startedChildId = codex.calls.find(c => c.method === 'turn/start')?.params.threadId;
    assert.equal(typeof startedChildId, 'string');
    await until(async () => sseEvents.some(e => e.params.threadId === startedChildId && e.method === 'turn/started'));

    // Top-level GET /api/threads must NEVER expose the Codex PeerBridge child.
    const topList = await req('/threads');
    assert.equal(topList.status, 200);
    const topIds = (topList.data.data as Thread[]).map((t) => t.id);
    assert.ok(topIds.includes(parent.id));

    // GET /api/threads/:parent/subagents must include the Codex child with metadata.
    const subRes = await req(`/threads/${encodeURIComponent(parent.id)}/subagents`);
    assert.equal(subRes.status, 200);
    const subs = subRes.data.data as Thread[];
    assert.equal(subs.length, 1);
    const child = subs[0]!;
    assert.equal(child.runtimeId, 'codex');
    assert.equal(child.parentThreadId, parent.id);
    assert.equal(child.readOnly, true);
    assert.equal(child.agentRole, 'impl');
    assert.equal(child.model, 'codex-mock');
    assert.match(child.agentTask || '', /hold-tool implement feature/);
    assert.equal(child.agentState, 'running');
    assert.equal(topIds.includes(child.id), false, 'PeerBridge child must not appear in top-level sidebar');

    // Direct child read/open are read-only and never call thread/resume; all mutations return 409.
    const resumeCountBefore = codex.calls.filter((c) => c.method === 'thread/resume').length;
    const childRead = await req(`/threads/${encodeURIComponent(child.id)}?refresh=1`);
    assert.equal(childRead.status, 200);
    assert.equal((childRead.data.thread as Thread).readOnly, true);
    await t.test('subagent history falls back for an empty rollout and surfaces unrelated RPC errors', async () => {
      const route = `/threads/${encodeURIComponent(child.id)}?refresh=1`;
      const setError = (error: Obj | null) => codex.call('mock/threadReadError', { threadId: child.id, error });
      try {
        await setError({ code: -32600, message: `rollout at /mock/rollout-${child.id}.jsonl is empty` });
        const fallback = await req(route);
        assert.equal(fallback.status, 200);
        assert.deepEqual((fallback.data.thread as Thread).turns, (childRead.data.thread as Thread).turns);

        const data = { threadId: child.id };
        await setError({ code: -32001, message: 'permission not found', data });
        assert.deepEqual(await req(route), { status: 502, data: { error: 'permission not found' } });
        await assert.rejects(codex.call('thread/read', { threadId: child.id, includeTurns: true }), {
          message: 'permission not found', codexRejected: true, rpcCode: -32001, rpcData: data,
        });
      } finally {
        await setError(null);
      }
    });
    const childOpen = await req(`/threads/${encodeURIComponent(child.id)}/open`, {});
    assert.equal(childOpen.status, 200);
    assert.equal((childOpen.data.thread as Thread).readOnly, true);
    assert.equal(codex.calls.filter((c) => c.method === 'thread/resume').length, resumeCountBefore);

    for (const [route, body, method] of [
      [`/threads/${encodeURIComponent(child.id)}/turns`, { text: 'hijack', attachments: [] }, 'POST'],
      [`/threads/${encodeURIComponent(child.id)}/model`, { settings: { model: 'codex-mock', effort: null, mode: 'default' } }, 'POST'],
      [`/threads/${encodeURIComponent(child.id)}/name`, { name: 'renamed' }, 'POST'],
      [`/threads/${encodeURIComponent(child.id)}/archive`, {}, 'POST'],
      [`/threads/${encodeURIComponent(child.id)}/interrupt`, {}, 'POST'],
      [`/threads/${encodeURIComponent(child.id)}/permissions`, { mode: 'manual' }, 'PUT'],
    ] as const) {
      const blocked = await req(route, body, method);
      assert.equal(blocked.status, 409, `${method} ${route} should be blocked with 409`);
    }

    // Cross-runtime model switch on parent is blocked while child is active.
    const blockedSwitch = await req(`/threads/${encodeURIComponent(parent.id)}/model`, {
      settings: { model: 'codex-mock', effort: null, mode: 'default' },
      deferIdle: true,
      selectionOnly: true,
    });
    assert.equal(blockedSwitch.status, 409);

    // Stopping all subagents via POST /subagents/stop stops the active child cleanly.
    const stoppedRes = await req(`/threads/${encodeURIComponent(parent.id)}/subagents/stop`, {});
    assert.equal(stoppedRes.status, 200);
    assert.equal(stoppedRes.data.ok, true);
    assert.ok(Number(stoppedRes.data.stopped) >= 1);

    await until(async () => {
      const after = await req(`/threads/${encodeURIComponent(parent.id)}/subagents`);
      const item = (after.data.data as Thread[]).find((t) => t.id === child.id);
      return !!item && item.agentState !== 'running';
    });

    // After stopping subagents, switching parent model backend succeeds.
    const allowedSwitch = await req(`/threads/${encodeURIComponent(parent.id)}/model`, {
      settings: { model: 'codex-mock', effort: null, mode: 'default' },
      deferIdle: true,
      selectionOnly: true,
    });
    assert.equal(allowedSwitch.status, 200);

    sseAbort.abort();
    await ssePump;

    // Restart Viewer server against the same dataDir and fake state files: child remains excluded from sidebar & visible under /subagents.
    await app.stop();
    const codex2 = make('codex', 'codex-mock');
    const google2 = make('google', 'gem-mock');
    app = await serve({
      roots: [dir + '/workspace'],
      dataDir: dir + '/data',
      runtimeDir: dir + '/run',
      port: 0,
      adapter: codex2,
      antigravity: google2,
      peerModule,
    });
    const afterRestart = await connect(app);
    const restartedTop = await afterRestart.req('/threads');
    assert.equal(restartedTop.status, 200);
    const restartedTopIds = (restartedTop.data.data as Thread[]).map((t) => t.id);
    assert.equal(restartedTopIds.includes(child.id), false, 'Child must stay out of sidebar after Viewer restart');
    const restartedSubs = await afterRestart.req(`/threads/${encodeURIComponent(parent.id)}/subagents`);
    assert.equal(restartedSubs.status, 200);
    assert.ok((restartedSubs.data.data as Thread[]).some((t) => t.id === child.id), 'Child must remain visible in /subagents after restart');
  } finally {
    await app.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('top-level thread/list advances cursor past an all-subagent page', async () => {
  const dir = await mkdtemp('/tmp/viewer-peer-page-');
  await mkdir(dir + '/workspace');
  const codex = new Recording({
    command: process.execPath,
    args: [path.resolve('test/fake-codex.ts')],
    env: { ...process.env, VIEWER_FAKE_MODELS: 'codex-mock' },
  });
  const google = new Recording({
    command: process.execPath,
    args: [path.resolve('test/fake-codex.ts')],
    env: { ...process.env, VIEWER_FAKE_MODELS: 'gem-mock' },
  });
  const nativeCodexCall = codex.call.bind(codex);
  let childId = '';
  let pageOneSent = false;
  codex.call = async (method, params = {}) => {
    if (method === 'thread/list' && !params.ancestorThreadId && childId) {
      if (!params.cursor) {
        pageOneSent = true;
        return { data: [{ id: childId, cwd: dir + '/workspace', name: 'hidden child', preview: '', status: { type: 'idle' } }], nextCursor: 'page-2' };
      }
      if (params.cursor === 'page-2') {
        return { data: [{ id: 'visible-root', cwd: dir + '/workspace', name: 'Visible Root', preview: '', status: { type: 'idle' } }], nextCursor: null };
      }
    }
    return nativeCodexCall(method, params);
  };

  const app = await serve({
    roots: [dir + '/workspace'],
    dataDir: dir + '/data',
    runtimeDir: dir + '/run',
    port: 0,
    adapter: codex,
    antigravity: google,
    peerModule,
  });
  try {
    const cookie = (await fetch(app.launchUrl, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0];
    const req = async (route: string, body?: unknown) => {
      const r = await fetch(app.origin + '/api' + route, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { cookie, origin: app.origin, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return r.json() as Promise<Obj>;
    };
    const parent = (await req('/threads', { cwd: dir + '/workspace', model: 'antigravity/gem-mock' })).thread as Thread;
    google.emit('request', {
      id: 'spawn-page-test',
      method: 'item/tool/call',
      params: {
        threadId: parent.id.slice(4),
        turnId: 't1',
        callId: 'c1',
        namespace: 'collaboration',
        tool: 'invoke_subagent',
        arguments: { Subagents: [{ TypeName: 'self', Role: 'worker', Model: 'codex-mock', Prompt: 'quick' }] },
      },
    });
    await until(async () => google.responses.has('spawn-page-test'));
    const subs = (await req(`/threads/${encodeURIComponent(parent.id)}/subagents`)).data as Thread[];
    childId = subs[0]!.id;

    const list = await req('/threads');
    assert.equal(pageOneSent, true);
    const ids = (list.data as Thread[]).map((t) => t.id);
    assert.equal(ids.includes(childId), false);
    assert.ok(ids.includes('visible-root'), 'Cursor should advance automatically when page 1 only contained subagents');
  } finally {
    await app.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('hosted cross-runtime approvals reach the root session, return to the child and clear on stop', async () => {
  const dir=await mkdtemp('/tmp/viewer-peer-approvals-');
  const make=(models:string)=>new Recording({command:process.execPath,args:[path.resolve('test/fake-codex.ts')],env:{...process.env,VIEWER_FAKE_MODELS:models}});
  const codex=make('codex-mock'),google=make('gem-mock');
  const app=await serve({roots:[dir],dataDir:dir+'/data',runtimeDir:dir+'/run',port:0,adapter:codex,antigravity:google,peerModule});
  const abort=new AbortController();
  let pump:Promise<void>|undefined;
  try {
    const cookie=(await fetch(app.launchUrl,{redirect:'manual'})).headers.get('set-cookie')!.split(';')[0];
    const req=async(route:string,data?:unknown,method=data===undefined?'GET':'POST')=>{
      const r=await fetch(app.origin+'/api'+route,{method,headers:{cookie,origin:app.origin,'content-type':'application/json'},body:data===undefined?undefined:JSON.stringify(data)});
      return {status:r.status,data:await r.json() as Obj};
    };
    const events:{method:string;params:Obj}[]=[];
    const stream=await fetch(app.origin+'/api/events',{headers:{cookie},signal:abort.signal});
    const reader=stream.body!.getReader(),decoder=new TextDecoder();
    pump=(async()=>{
      let buffer='';
      try {while(true){const {done,value}=await reader.read();if(done)break;buffer+=decoder.decode(value,{stream:true});const frames=buffer.split('\n\n');buffer=frames.pop()!;for(const frame of frames){const data=frame.split('\n').find(line=>line.startsWith('data: '));if(data)events.push(JSON.parse(data.slice(6)));}}}
      catch(e){if(!abort.signal.aborted)throw e;}
    })();
    const parent=(await req('/threads',{cwd:dir,model:'antigravity/gem-mock'})).data.thread as Thread;
    assert.equal((await req(`/threads/${parent.id}/turns`,{text:'long-stream',attachments:[]})).status,200);
    google.emit('request',{id:'spawn-approval-child',method:'item/tool/call',params:{threadId:parent.id.slice(4),turnId:'parent-turn',callId:'spawn-child',namespace:'collaboration',tool:'invoke_subagent',arguments:{Subagents:[{TypeName:'self',Role:'worker',Model:'codex-mock',Prompt:'hold-tool'}]}}});
    await until(async()=>google.responses.has('spawn-approval-child'));
    const childStart=codex.calls.find(c=>c.method==='thread/start'&&!c.params.ephemeral)!;
    assert.equal(childStart.params.approvalPolicy,'on-request');
    assert.equal(childStart.params.approvalsReviewer,'user');
    const childTurn=codex.calls.find(c=>c.method==='turn/start'&&(c.params.sandboxPolicy as Obj)?.type==='workspaceWrite')!;
    assert.ok(childTurn);
    assert.equal((childTurn.params.sandboxPolicy as Obj).networkAccess,true);
    const childId=String(childTurn.params.threadId);
    assert.equal((await req(`/threads/${parent.id}/subagents`)).status,200);
    assert.equal((await req(`/threads/${childId}`)).status,200);
    const emitApproval=(id:string)=>codex.emit('request',{id,method:'item/commandExecution/requestApproval',params:{threadId:childId,turnId:'child-turn',command:'touch ~/.ssh/test',reason:'write outside workspace',availableDecisions:['accept','decline','cancel']}});
    emitApproval('child-approval-1');
    await until(async()=>events.some(e=>e.method==='viewer/request'));
    const request=events.find(e=>e.method==='viewer/request')!.params;
    assert.equal(request.rootThreadId,parent.id);
    assert.deepEqual(request.subagent,{threadId:childId,role:'worker',model:'codex-mock',runtimeId:'codex',workflow:false});
    const snapshot=await req(`/threads/${parent.id}`);
    assert.equal(snapshot.status,200);
    assert.ok((snapshot.data.requests as Obj[]).some(r=>r.id===request.id&&r.rootThreadId===parent.id));
    assert.equal((await req('/requests/'+request.id,{decision:'accept'})).status,200);
    assert.deepEqual(codex.responses.get('child-approval-1'),{decision:'accept'});
    await until(async()=>events.some(e=>e.method==='viewer/requestResolved'&&e.params.id===request.id&&e.params.threadId===parent.id));
    emitApproval('child-approval-2');
    await until(async()=>events.filter(e=>e.method==='viewer/request').length===2);
    const unresolved=events.filter(e=>e.method==='viewer/request')[1]!.params;
    assert.equal((await req(`/threads/${parent.id}/subagents/stop`,{})).status,200);
    await until(async()=>events.some(e=>e.method==='viewer/requestResolved'&&e.params.id===unresolved.id&&e.params.threadId===parent.id));
    assert.deepEqual((await req(`/threads/${parent.id}`)).data.requests,[]);
    assert.equal((await req('/requests/'+unresolved.id,{decision:'accept'})).status,409);
  } finally {abort.abort();await pump;await app.stop();await rm(dir,{recursive:true,force:true});}
});

test('branched worktree subagent stays readable outside --root, after worktree cleanup, and across Viewer restart', async () => {
  const dir = await mkdtemp('/tmp/viewer-peer-branch-');
  const workspace = dir + '/workspace';
  const dataDir = dir + '/data';
  const tracked = workspace + '/tracked.txt';
  const uncommitted = 'uncommitted parent edit\n';
  const make = (name: string, models: string) => new Recording({
    command: process.execPath,
    args: [path.resolve('test/fake-codex.ts')],
    env: { ...process.env, VIEWER_FAKE_STATE: dir + '/' + name + '.json', VIEWER_FAKE_MODELS: models },
  });
  let app: Awaited<ReturnType<typeof serve>> | undefined;
  const start = async () => {
    const codex = make('codex', 'codex-mock');
    const google = make('google', 'gem-mock');
    const current = app = await serve({
      roots: [workspace], dataDir, runtimeDir: dir + '/run', port: 0, adapter: codex, antigravity: google, peerModule,
    });
    const cookie = (await fetch(current.launchUrl, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0];
    const req = async (route: string, body?: Obj) => {
      const response = await fetch(current.origin + '/api' + route, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { cookie, origin: current.origin, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, data: (await response.json()) as Obj };
    };
    return { google, req };
  };

  try {
    await mkdir(workspace);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: workspace, stdio: 'pipe' });
    git('init', '--quiet');
    await writeFile(tracked, 'initial content\n');
    git('add', 'tracked.txt');
    git('-c', 'user.name=Viewer Test', '-c', 'user.email=test@local', 'commit', '--quiet', '-m', 'Initial commit');
    await writeFile(tracked, uncommitted);

    const { google, req } = await start();
    const started = await req('/threads', { cwd: workspace, model: 'antigravity/gem-mock' });
    assert.equal(started.status, 200, JSON.stringify(started.data));
    const parent = started.data.thread as Thread;
    const subagentsRoute = `/threads/${encodeURIComponent(parent.id)}/subagents`;
    const callId = 'spawn-branch-child';
    google.emit('request', {
      id: callId,
      method: 'item/tool/call',
      params: {
        threadId: parent.id.slice(4),
        turnId: 'branch-parent-turn',
        callId,
        namespace: 'collaboration',
        tool: 'invoke_subagent',
        arguments: {
          Subagents: [{ TypeName: 'self', Role: 'branch-worker', Model: 'codex-mock', Workspace: 'branch', Prompt: 'hold-tool branch work' }],
        },
      },
    });
    await until(async () => google.responses.has(callId));
    const result = google.responses.get(callId)!;
    assert.equal(result.success, true, JSON.stringify(result));
    const [spawned] = JSON.parse((result.contentItems as { text: string }[])[0]!.text);
    assert.equal(typeof spawned.workspace, 'string', JSON.stringify(spawned));
    const worktreePath: string = spawned.workspace;
    assert.ok(worktreePath.startsWith(dataDir + '/peer-worktrees/trees/'), worktreePath);
    assert.ok(path.relative(workspace, worktreePath).startsWith('..' + path.sep), worktreePath);
    assert.equal(await readFile(path.join(worktreePath, 'tracked.txt'), 'utf8'), uncommitted);

    const findChild = async (request: typeof req, expectedId?: string) => {
      const response = await request(subagentsRoute);
      assert.equal(response.status, 200, JSON.stringify(response.data));
      const child = (response.data.data as (Thread & { workspaceMode?: string })[]).find((item) =>
        expectedId ? item.id === expectedId : item.cwd === worktreePath,
      );
      assert.ok(child, JSON.stringify(response.data));
      assert.equal(child.agentRole, 'branch-worker');
      assert.equal(child.workspaceMode, 'branch');
      assert.equal(child.cwd, worktreePath);
      return child;
    };
    const child = await findChild(req);
    assert.equal(child.agentState, 'running');
    const childRoute = `/threads/${encodeURIComponent(child.id)}`;
    const readChild = async (request: typeof req, suffix: string, phase: string, body?: Obj) => {
      const response = await request(childRoute + suffix, body);
      const context = `${phase}: ${body === undefined ? 'GET' : 'POST'} ${childRoute + suffix} ${JSON.stringify(response.data)}`;
      assert.equal(response.status, 200, context);
      const thread = response.data.thread as Thread;
      assert.equal(thread.id, child.id, context);
      assert.equal(thread.cwd, worktreePath, context);
      assert.equal(thread.readOnly, true, context);
    };

    await readChild(req, '?refresh=1', 'live worktree');
    await readChild(req, '', 'live worktree');
    await readChild(req, '/open', 'live worktree', {});

    const stopped = await req(subagentsRoute + '/stop', {});
    assert.equal(stopped.status, 200, JSON.stringify(stopped.data));
    assert.equal(stopped.data.ok, true);
    assert.equal(stopped.data.stopped, 1);
    await assert.rejects(access(worktreePath), { code: 'ENOENT' });
    assert.notEqual((await findChild(req, child.id)).agentState, 'running');
    await readChild(req, '?refresh=1', 'removed worktree');
    await readChild(req, '/open', 'removed worktree', {});

    await app!.stop();
    app = undefined;
    const restarted = await start();
    await assert.rejects(access(worktreePath), { code: 'ENOENT' });
    // Read directly before the list or refresh can populate the new Viewer's cache.
    await readChild(restarted.req, '', 'restarted Viewer');
    await findChild(restarted.req, child.id);
    await readChild(restarted.req, '?refresh=1', 'restarted Viewer');
    const blocked = await restarted.req('/threads', { cwd: dataDir, model: 'antigravity/gem-mock' });
    assert.equal(blocked.status, 403, JSON.stringify(blocked.data));
  } finally {
    try {
      await app?.stop();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});
