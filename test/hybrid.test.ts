import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import path from 'node:path';
import {serve} from '../server/main.ts';
import {AppServer} from '../server/adapter.ts';
import {HybridSessions} from '../server/hybrid.ts';
import {DatabaseSync} from 'node:sqlite';
import type {Thread,Obj} from '../shared/protocol.ts';
import {reduceNotice} from '../shared/protocol.ts';

async function fixture(dir:string){
  await mkdir(dir+'/project',{recursive:true});
  const adapter=new AppServer({command:process.execPath,args:[path.resolve('test/fake-codex.ts')],env:{...process.env,VIEWER_FAKE_STATE:dir+'/codex.json'}});
  const app=await serve({roots:[dir+'/project'],dataDir:dir+'/data',runtimeDir:dir+'/run',port:0,adapter});
  const cookie=(await fetch(app.launchUrl,{redirect:'manual'})).headers.get('set-cookie')!.split(';')[0];
  const http=async(route:string,body?:unknown)=>{const response=await fetch(app.origin+'/api'+route,{method:body===undefined?'GET':'POST',headers:{cookie,origin:app.origin,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});const value=await response.json();if(!response.ok)throw Object.assign(Error(value.error),{status:response.status});return value;};
  return {app,adapter,http};
}

test('hybrid checkpoints migrate legacy history and persist only changed items',async()=>{
  const dir=await mkdtemp('/tmp/viewer-hybrid-incremental-'),file=dir+'/hybrid.sqlite';
  const snapshot:Thread={id:'incremental',cwd:dir,status:{type:'idle'},turns:[{id:'old',status:'completed',items:[{id:'large',type:'agentMessage',text:'history '.repeat(100000)}]},{id:'current',status:'completed',items:[{id:'answer',type:'agentMessage',text:'before'}]}]};
  const db=new DatabaseSync(file);
  db.exec('CREATE TABLE conversations(id TEXT PRIMARY KEY,data TEXT NOT NULL)');
  db.prepare('INSERT INTO conversations VALUES (?,?)').run(snapshot.id,JSON.stringify({id:snapshot.id,active:snapshot.id,bindings:[{runtimeId:'codex',sessionId:snapshot.id,cursor:0}],snapshot,handoffs:[],inherited:[{text:'context '.repeat(100000)}]}));
  const unexpected=async():Promise<never>=>{throw Error('must not execute');};
  const hooks={load:unexpected,create:unexpected,recover:unexpected,ready:()=>true,authorize:async(cwd:string)=>cwd};
  let hybrid=new HybridSessions(file,hooks);
  try{
    db.exec('CREATE TABLE written(id TEXT); CREATE TRIGGER record_item_write AFTER INSERT ON conversation_items BEGIN INSERT INTO written VALUES(NEW.id); END;');
    const notice={method:'item/agentMessage/delta',params:{threadId:snapshot.id,turnId:'current',itemId:'answer',delta:' after'}};
    reduceNotice(snapshot,notice);hybrid.observe(snapshot,false,notice);
    hybrid.observe(snapshot,false,{method:'thread/tokenUsage/updated',params:{threadId:snapshot.id}});
    hybrid.rename(snapshot.id,'saved');
    assert.deepEqual(db.prepare('SELECT id FROM written').all().map(row=>row.id),['answer']);
    assert.ok(String(db.prepare('SELECT data FROM conversations').get()!.data).length<1000);
    assert.equal(hybrid.cached(snapshot.id).turns![1].items[0].text,'before after');
    await hybrid.stop();
    hybrid=new HybridSessions(file,hooks);
    assert.deepEqual(hybrid.cached(snapshot.id).turns!.map(t=>t.items.map(i=>i.text)),snapshot.turns!.map(t=>t.items.map(i=>i.text)));
  }finally{await hybrid.stop();db.close();await rm(dir,{recursive:true,force:true});}
});

test('stale observations and switching back to an older binding preserve the hybrid timestamp',async()=>{
  const dir=await mkdtemp('/tmp/viewer-hybrid-timestamp-');
  const codex:Thread={id:'codex-thread',cwd:dir,updatedAt:100,status:{type:'idle'}};
  const antigravity:Thread={id:'agy:thread',cwd:dir,runtimeId:'antigravity',updatedAt:200,status:{type:'idle'}};
  const hybrid=new HybridSessions(dir+'/hybrid.sqlite',{
    load:async id=>{assert.equal(id===codex.id||id===antigravity.id,true);return id===codex.id?codex:antigravity;},
    create:async runtime=>{assert.equal(runtime,'antigravity');return antigravity;},
    recover:async()=>{throw Error('unexpected recovery');},ready:()=>true,authorize:async cwd=>cwd,
  });
  try{
    await hybrid.selectModel(codex.id,{model:'antigravity/test',effort:null,mode:'default'});
    assert.equal(hybrid.cached(codex.id).updatedAt,200);
    await hybrid.selectModel(codex.id,{model:'gpt-test',effort:null,mode:'default'});
    assert.equal(hybrid.cached(codex.id).hybrid?.activeSessionId,codex.id);
    assert.equal(hybrid.cached(codex.id).updatedAt,200);
    hybrid.observe({...codex,updatedAt:300});
    hybrid.observe(codex);
    assert.equal(hybrid.cached(codex.id).updatedAt,300);
  }finally{await hybrid.stop();await rm(dir,{recursive:true,force:true});}
});

test('retired runtime APIs and removed /agents routes reject requests while Codex creation remains available',async()=>{
  const dir=await mkdtemp('/tmp/viewer-retired-runtime-'),f=await fixture(dir);
  try{
    assert.deepEqual((await f.http('/runtimes')).data.map((r:Obj)=>r.id),['codex']);
    await assert.rejects(f.http('/threads',{cwd:dir+'/project',runtimeId:'antigravity'}),{status:400});
    await assert.rejects(f.http('/thread-options?cwd='+encodeURIComponent(dir+'/project')+'&runtimeId=antigravity'),{status:400});
    await assert.rejects(f.http('/runtimes/antigravity/usage'),{status:404});
    await assert.rejects(f.http('/runtimes/antigravity/sync',{}),{status:404});
    await assert.rejects(f.http('/threads/antigravity:retired/open',{}),{status:410});
    const t=(await f.http('/threads',{cwd:dir+'/project'})).thread;
    assert.equal(t.runtimeId,'codex');assert.equal(t.capabilities.handoff,false);
    await assert.rejects(f.http('/threads/'+t.id+'/handoff',{operationId:'retired',runtimeId:'antigravity'}),{status:404});
    await assert.rejects(f.http('/threads/'+t.id+'/agents',{operationId:'retired',runtimeId:'antigravity',task:'must not run'}),{status:404});
  }finally{await f.app.stop();await rm(dir,{recursive:true,force:true});}
});

test('retired active bindings and legacy child records stay untouched and never reach Codex',async()=>{
  const dir=await mkdtemp('/tmp/viewer-retired-history-'),file=dir+'/hybrid.sqlite';
  const snapshot={id:'old-parent',cwd:dir,status:{type:'idle'},turns:[]};
  const parent={id:'old-parent',active:'antigravity:old',bindings:[{runtimeId:'codex',sessionId:'old-parent',cursor:0},{runtimeId:'antigravity',sessionId:'antigravity:old',cursor:0}],snapshot,handoffs:[],inherited:[]};
  const child={id:'old-child',active:'old-child',bindings:[{runtimeId:'codex',sessionId:'old-child',cursor:0}],snapshot:{...snapshot,id:'old-child'},handoffs:[],inherited:[],agent:{parentId:parent.id,task:'old task',workspace:{root:dir,cwd:dir,source:dir,excluded:[]},state:'completed',resultRevision:1,deliveredRevision:0,deliveryState:'pending'}};
  const db=new DatabaseSync(file);
  db.exec('CREATE TABLE conversations(id TEXT PRIMARY KEY,data TEXT NOT NULL)');
  for(const c of [parent,child])db.prepare('INSERT INTO conversations VALUES (?,?)').run(c.id,JSON.stringify(c));
  db.close();
  let calls=0;
  const unexpected=async():Promise<never>=>{calls++;throw Error('retired runtime reached execution hooks');};
  const hybrid=new HybridSessions(file,{load:unexpected,create:unexpected,recover:unexpected,ready:()=>true,authorize:async cwd=>cwd});
  try{
    assert.equal(hybrid.list().some(t=>t.id===parent.id),false);
    assert.throws(()=>hybrid.cached(parent.id),/运行时已移除/);
    assert.throws(()=>hybrid.readContext(parent.active,{source:'conversation'}),/运行时已移除/);
    assert.throws(()=>hybrid.readContext(parent.id,{source:'conversation'}),/交出主任务/);
    hybrid.observe({...snapshot,runtimeId:'codex'});
    await hybrid.tick();assert.equal(calls,0);
  }finally{await hybrid.stop();}
  const saved=new DatabaseSync(file);
  try{assert.equal(saved.prepare('SELECT data FROM conversations WHERE id=?').get(parent.id)?.data,JSON.stringify(parent));}
  finally{saved.close();await rm(dir,{recursive:true,force:true});}
});

test('legacy managed children stay readable without agent-workspaces and viewer_context only exposes read tools',async()=>{
  const dir=await mkdtemp('/tmp/viewer-legacy-readonly-');
  await mkdir(dir+'/project',{recursive:true});
  await mkdir(dir+'/data',{recursive:true});
  const parentId='thread-1',childId='legacy-child';
  const db=new DatabaseSync(dir+'/data/hybrid.sqlite');
  db.exec('CREATE TABLE conversations(id TEXT PRIMARY KEY,data TEXT NOT NULL)');
  db.prepare('INSERT INTO conversations VALUES (?,?)').run(parentId,JSON.stringify({
    id:parentId,active:parentId,bindings:[{runtimeId:'codex',sessionId:parentId,cursor:0}],
    snapshot:{id:parentId,cwd:dir+'/project',status:{type:'idle'},turns:[{id:'p1',status:'completed',items:[{id:'p1-a',type:'agentMessage',text:'parent turn'}]}]},
    handoffs:[],inherited:[],
  }));
  // Workspace cwd intentionally points to a deleted agent-workspaces copy; authorization uses workspace.source.
  db.prepare('INSERT INTO conversations VALUES (?,?)').run(childId,JSON.stringify({
    id:childId,active:childId,bindings:[{runtimeId:'codex',sessionId:childId,cursor:0}],
    snapshot:{id:childId,cwd:dir+'/data/agent-workspaces/deleted/work',status:{type:'idle'},turns:[{id:'c1',status:'completed',items:[{id:'c1-a',type:'agentMessage',text:'legacy child output'}]}]},
    handoffs:[],inherited:[],
    agent:{parentId,task:'Legacy inspection',workspace:{root:dir+'/data/agent-workspaces/deleted',cwd:dir+'/data/agent-workspaces/deleted/work',source:dir+'/project',excluded:[]},state:'completed',resultRevision:1,deliveredRevision:1},
  }));
  db.close();
  const f=await fixture(dir);
  try{
    const parent=(await f.http('/threads',{cwd:dir+'/project'})).thread;
    assert.equal(parent.id,parentId);
    await f.adapter.call('mock/agent',{threadId:parentId,id:'native-child'});
    const tree=(await f.http('/threads/'+parentId+'/subagents')).data as Thread[];
    assert.ok(tree.some(t=>t.id==='native-child'));
    assert.ok(tree.some(t=>t.id===childId&&t.parentThreadId===parentId&&t.readOnly===true));
    const detail=await f.http('/threads/'+childId+'?refresh=1');
    assert.equal(detail.thread.readOnly,true);
    assert.equal(detail.thread.turns[0].items[0].text,'legacy child output');
    const opened=await f.http('/threads/'+childId+'/open',{});
    assert.equal(opened.thread.readOnly,true);
    await assert.rejects(f.http('/threads/'+childId+'/turns',{text:'blocked',attachments:[]}),{status:409});
    await assert.rejects(f.http('/threads/'+childId+'/recover',{acknowledge:true}),{status:409});
    await assert.rejects(f.http('/threads/'+childId+'/archive',{}),{status:409});
    await assert.rejects(f.http('/threads/'+parentId+'/agents',{operationId:'gone',task:'blocked'}),{status:404});
    const ctx=await f.adapter.call('mock/context',{threadId:parentId,name:'read_context',arguments:{source:'conversation',index:0}});
    assert.match(String(ctx.content),/parent turn/);
    await assert.rejects(f.adapter.call('mock/context',{threadId:parentId,noIdentity:true,name:'read_context',arguments:{source:'conversation'}}),/身份/);
    await assert.rejects(f.adapter.call('mock/context',{threadId:parentId,name:'spawn_agent',arguments:{operationId:'gone',task:'blocked'}}),/未知上下文工具/);
  }finally{await f.app.stop();await rm(dir,{recursive:true,force:true});}
});
