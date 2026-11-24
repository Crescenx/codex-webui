import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { AppServer } from '../server/adapter.ts';
import { serve } from '../server/main.ts';
import { goalFrom, reduceNotice, type Thread } from '../shared/protocol.ts';

test('Goal reducer accepts the active native alias and keeps foreign or inactive IDs scoped', () => {
  const thread:Thread={id:'logical',cwd:'/tmp',hybrid:{activeSessionId:'active-native',bindings:[{runtimeId:'codex',sessionId:'active-native'},{runtimeId:'codex',sessionId:'inactive-native'}],handoffs:[],locked:false}};
  const goal={threadId:'active-native',objective:'ongoing native goal',status:'active' as const,tokenBudget:null,tokensUsed:100,timeUsedSeconds:5,createdAt:1,updatedAt:2};
  assert.throws(()=>goalFrom(goal,thread.id),/无效 Goal 数据/,'strict validation must still reject mismatched IDs outside the binding-aware reducer');
  reduceNotice(thread,{method:'thread/goal/updated',params:{threadId:thread.id,goal}});
  assert.equal(thread.goal?.threadId,thread.id);assert.equal(goal.threadId,'active-native');
  const previous=thread.goal;
  for(const id of ['inactive-native','foreign-native']){
    assert.doesNotThrow(()=>reduceNotice(thread,{method:'thread/goal/updated',params:{threadId:thread.id,goal:{...goal,threadId:id}}}));
    assert.equal(thread.goal,previous);assert.match(thread.goalError!,/无效 Goal 数据/);
  }
  reduceNotice(thread,{method:'thread/goal/updated',params:{threadId:thread.id,goal:{...goal,tokensUsed:200}}});
  assert.equal(thread.goal?.tokensUsed,200);assert.equal(thread.goalError,undefined);
});

test('Goal set, get and snapshots expose logical IDs after switching native bindings', async () => {
  const dir=await mkdtemp('/tmp/viewer-hybrid-goal-');
  const adapter=new AppServer({command:process.execPath,args:[path.resolve('test/fake-codex.ts')]}),google=new AppServer({command:process.execPath,args:[path.resolve('test/fake-codex.ts')]});
  const app=await serve({roots:[dir],dataDir:dir+'/data',runtimeDir:dir+'/run',port:0,adapter,antigravity:google});
  try {
    const cookie=(await fetch(app.launchUrl,{redirect:'manual'})).headers.get('set-cookie')!.split(';')[0];
    const http=async(route:string,data?:unknown)=>{const response=await fetch(app.origin+'/api'+route,{method:data===undefined?'GET':'POST',headers:{cookie,origin:app.origin,'content-type':'application/json'},body:data===undefined?undefined:JSON.stringify(data)});const value=await response.json();assert.equal(response.status,200,JSON.stringify(value));return value;};
    const {thread}=await http('/threads',{cwd:dir,runtimeId:'antigravity'});
    const native=await app.hybrid.selectModel(thread.id,{model:'mock',effort:'medium',mode:'default'});
    assert.notEqual(native.id,thread.id);
    const set=await http('/threads/'+thread.id+'/goal',{objective:'finish the switched task'});
    assert.equal(goalFrom(set.goal,thread.id)?.status,'active');
    const get=await http('/threads/'+thread.id+'/goal');assert.equal(goalFrom(get.goal,thread.id)?.objective,'finish the switched task');
    const snapshot=await http('/threads/'+thread.id);assert.equal(goalFrom(snapshot.thread.goal,snapshot.thread.id)?.threadId,thread.id);
    const raw=await adapter.call('thread/goal/get',{threadId:native.id});assert.equal(goalFrom(raw.goal,native.id)?.threadId,native.id);
  } finally {await app.stop();await rm(dir,{recursive:true,force:true});}
});

test('handoff reports the exit code of a test invocation only',async()=>{
  const {handoffPacket}=await import('../server/handoff.ts');
  const records=['npm test','echo npm test','cargo test && true'].map((command,index)=>({type:'commandExecution',command,exitCode:index?0:1}));
  const packet=handoffPacket(records,records.map(r=>JSON.stringify(r)),'test','conversation',0,'');
  assert.deepEqual((packet as Record<string,unknown>).lastTest,{index:0,exitCode:1});
});
