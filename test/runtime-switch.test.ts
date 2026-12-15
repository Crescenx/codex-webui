import {test} from 'node:test';
import type {TestContext} from 'node:test';
import {HttpError} from '../server/security.ts';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {canonicalRecord,describeRecord,handoffPacket} from '../server/handoff.ts';
import type {Obj} from '../shared/protocol.ts';
import {HybridSessions} from '../server/hybrid.ts';
import type {Thread,Settings} from '../shared/protocol.ts';
import {goalFrom} from '../shared/protocol.ts';
import type {RuntimeId} from '../shared/runtime.ts';

test('provider switches reuse native sessions and deliver only missing history',async()=>{
  const dir=await mkdtemp('/tmp/viewer-runtime-switch-');
  const native=new Map<string,Thread>();let creations=0;
  native.set('codex-native',{id:'codex-native',cwd:dir,runtimeId:'codex',status:{type:'idle'},turns:[{id:'c1',status:'completed',items:[{id:'c1-answer',type:'agentMessage',text:'original codex answer'}]}]});
  const hooks={load:async(id:string)=>structuredClone(native.get(id)!),create:async(runtime:RuntimeId,cwd:string,settings?:Settings)=>{creations++;const t:Thread={id:'agy:google-native',cwd,runtimeId:runtime,status:{type:'idle'},settings,turns:[]};native.set(t.id,t);return structuredClone(t);},recover:async()=>{},ready:()=>true,authorize:async(cwd:string)=>cwd};
  const hybrid=new HybridSessions(dir+'/sessions.sqlite',hooks);
  try{
    const g=await hybrid.selectModel('codex-native',{model:'antigravity/model',effort:null,mode:'default'});
    assert.equal(g.id,'agy:google-native');assert.equal(creations,1);
    const first=hybrid.pendingContext(g.id)!;assert.match(first,/original codex answer/);
    const confirmed=await hybrid.startWithContext(g.id,{input:[{type:'text',text:'continue'}]},async params=>{
      hybrid.observe({...g,turns:[{id:'confirmed',status:'completed',items:[{id:'u',type:'userMessage',clientId:params.clientUserMessageId}]}]});
      throw Error('timed out after native confirmation');
    });
    assert.equal((confirmed.turn as Obj).id,'confirmed');
    native.get(g.id)!.turns!.push({id:'g1',status:'completed',items:[{id:'g1-answer',type:'agentMessage',text:'new google answer'}]});
    hybrid.observe(native.get(g.id)!,true);
    const c=await hybrid.selectModel('codex-native',{model:'codex-model',effort:null,mode:'default'});
    assert.equal(c.id,'codex-native');assert.equal(creations,1);
    const delta=hybrid.pendingContext(c.id)!;assert.match(delta,/new google answer/);assert.doesNotMatch(delta,/original codex answer/);
    hybrid.contextDelivered(c.id,delta);
    assert.equal(hybrid.pendingContext(c.id),undefined);
    const again=await hybrid.selectModel(c.id,{model:'antigravity/other-model',effort:null,mode:'default'});
    assert.equal(again.id,g.id);assert.equal(creations,1);assert.equal(hybrid.pendingContext(g.id),undefined);
    assert.equal(hybrid.cached('codex-native').id,'codex-native');
    assert.equal(hybrid.cached('codex-native').runtimeId,'antigravity');
    const goal={threadId:g.id,objective:'finish switched task',status:'active' as const,tokenBudget:null,tokensUsed:100,timeUsedSeconds:5,createdAt:1,updatedAt:2};
    native.get(g.id)!.goal=goal;hybrid.observe(native.get(g.id)!);
    const view=hybrid.cached('codex-native');
    assert.equal(view.goal?.threadId,view.id);assert.equal(goal.threadId,g.id,'public mapping must preserve native state');
    const notice=hybrid.event({method:'thread/goal/updated',params:{threadId:g.id,goal}})!;
    assert.equal(notice.params.threadId,view.id);assert.equal(goalFrom(notice.params.goal,view.id)?.status,'active');
    const foreign=hybrid.event({method:'thread/goal/updated',params:{threadId:g.id,goal:{...goal,threadId:'foreign-native'}}})!;
    assert.throws(()=>goalFrom(foreign.params.goal,view.id),/无效 Goal 数据/,'unrelated Goal IDs must not be rewritten into valid data');
    native.get(g.id)!.goalError='Goal 状态待同步：无效 Goal 数据';hybrid.observe(native.get(g.id)!);
    assert.match(hybrid.cached(view.id).goalError!,/无效 Goal 数据/);
    delete native.get(g.id)!.goalError;hybrid.observe(native.get(g.id)!);
    assert.equal(hybrid.cached(view.id).goalError,undefined,'recovered native Goal state must remove old snapshot errors');
  }finally{await hybrid.stop();await rm(dir,{recursive:true,force:true});}
});

test('unacknowledged context delivery survives restart and is never replayed',async()=>{
 const dir=await mkdtemp('/tmp/viewer-context-ack-');
 const native=new Map<string,Thread>([['c',{id:'c',cwd:dir,runtimeId:'codex',status:{type:'idle'},turns:[{id:'t',status:'completed',items:[{id:'a',type:'agentMessage',text:'history'}]}]}]]);
 const hooks={load:async(id:string)=>structuredClone(native.get(id)!),create:async(runtime:RuntimeId,cwd:string,settings?:Settings)=>{const t:Thread={id:'agy:g',cwd,runtimeId:runtime,status:{type:'idle'},settings,turns:[]};native.set(t.id,t);return structuredClone(t);},recover:async()=>{},ready:()=>true,authorize:async(cwd:string)=>cwd};
 let hybrid=new HybridSessions(dir+'/sessions.sqlite',hooks);
 let attempts=0;
 try{
  const g=await hybrid.selectModel('c',{model:'antigravity/model',effort:null,mode:'default'});
  await assert.rejects(hybrid.deliverPendingContext(g.id,async()=>{attempts++;throw Error('acknowledgement lost');}),/acknowledgement lost/);
  assert.ok(hybrid.pendingContext(g.id));
  assert.equal(hybrid.uncertain(g.id),true);
  await hybrid.stop();
  hybrid=new HybridSessions(dir+'/sessions.sqlite',hooks);
  await assert.rejects(hybrid.deliverPendingContext(g.id,async()=>{attempts++;}),/尚未确认/);
  assert.equal(attempts,1);
  assert.ok(hybrid.cached(g.id).hybrid?.unknownGoalDelivery);
  await assert.rejects(hybrid.startWithContext(g.id,{},async()=>({})),/尚未确认/);
  await assert.rejects(hybrid.recover(g.id),/已送达还是未送达/);
  await hybrid.recover(g.id,{goalDelivery:'missing'});
  await assert.rejects(hybrid.deliverPendingContext(g.id,async()=>{attempts++;throw Error('second lost response');}));
  assert.equal(attempts,2);
  await hybrid.recover(g.id,{goalDelivery:'received'});
  await hybrid.deliverPendingContext(g.id,async()=>{attempts++;});
  assert.equal(attempts,2);
  assert.equal(hybrid.pendingContext(g.id),undefined);
 }finally{await hybrid.stop();await rm(dir,{recursive:true,force:true});}
});

test('handoff freezes large evidence on first use, keeps middle corrections and reconciles a lost turn acknowledgement',async()=>{
  const dir=await mkdtemp('/tmp/viewer-handoff-evidence-');
  const literal='loading "C:\\config.json"\nfailed';
  const log=literal+' start line\n'+'x'.repeat(32000)+'\nERROR E_MIDDLE\n'+'z'.repeat(32000)+'\nend line';
  const c:Thread={id:'c',cwd:dir,runtimeId:'codex',turns:[{id:'t',status:'completed',items:[
    {id:'cmd',type:'commandExecution',command:'check fixture',exitCode:1,aggregatedOutput:log},
    {id:'u',type:'userMessage',content:[{type:'text',text:'Do not change production'}]},
    {id:'a',type:'agentMessage',text:'Ready to continue'}]}]};
  const g:Thread={id:'agy:g',cwd:dir,runtimeId:'antigravity',turns:[]};
  const hooks={history:async()=>g,load:async(id:string)=>id===c.id?c:g,create:async()=>g,recover:async()=>{},ready:()=>true,authorize:async(cwd:string)=>cwd};
  const file=dir+'/hybrid.sqlite';let h=new HybridSessions(file,hooks);
  try{
    const gs={model:'antigravity/model',effort:null,mode:'default' as const};
    await h.selectModel(c.id,gs);
    await h.selectModel(c.id,{...gs,model:'codex'});
    assert.equal(h.pendingContext(c.id),undefined);
    await h.selectModel(c.id,gs);
    const payload=h.pendingContext(g.id)!,packet=JSON.parse(payload);
    assert.ok(Buffer.byteLength(payload)<=48000);
    assert.match(payload,/Do not change production/);assert.match(payload,/ERROR E_MIDDLE/);
    assert.equal(packet.records[0].exitCode,1);assert.equal(packet.records[0].tail.endsWith('end line'),true);
    c.turns![0].items[0].aggregatedOutput='updated after observation';h.observe(c);
    let messageId='';
    await assert.rejects(h.startWithContext(g.id,{input:[]},async params=>{
      messageId=String(params.clientUserMessageId);throw Error('lost response');
    }),/lost response/);
    await h.stop();h=new HybridSessions(file,hooks);
    await assert.rejects(h.startWithContext(g.id,{},async()=>{throw Error('unsafe replay');}),/尚未确认/);
    assert.ok(h.isInactive(g.id));assert.ok(h.cached(g.id).runtimeError);assert.throws(()=>h.archive(g.id));
    assert.throws(()=>h.readContext(g.id,{source:'conversation'}),/待核对/);
    g.turns=[{id:'received',status:'completed',items:[{id:'u',type:'userMessage',clientId:messageId}]}];await h.tick();
    assert.equal(h.pendingContext(g.id),undefined);
    assert.deepEqual(h.cached(c.id).hybrid!.handoffs.at(-1)!.coverage,{packetId:packet.packetId,full:2,preview:1,directory:0});
    const args={source:'conversation',packetId:packet.packetId,index:0};
    const found=h.readContext(g.id,{...args,find:'E_MIDDLE'}) as {found:boolean;content:string;nextOffset:number};
    assert.ok(found.found);assert.match(found.content,/ERROR E_MIDDLE/);assert.ok(found.content.length<1000);
    assert.deepEqual(h.readContext(g.id,{...args,find:'E_MIDDLE',offset:found.nextOffset}),{index:0,found:false,done:true});
    const literalHit=h.readContext(g.id,{...args,find:literal}) as Obj;
    assert.equal(literalHit.found,true);
    assert.throws(()=>h.readContext(g.id,{...args,index:undefined,find:literal}),/index/);
    assert.throws(()=>h.readContext(g.id,{...args,packetId:'missing',directory:true}),/不存在/);
    let raw='',offset=0;
    for(;;){const page=h.readContext(g.id,{...args,offset}) as Record<string,unknown>;
      raw+=page.content;if(page.done)break;offset=Number(page.nextOffset);}
    assert.equal(JSON.parse(raw).aggregatedOutput,log);
    assert.throws(()=>h.readContext(g.id,{...args,source:'inherited'}),/不存在/);
  }finally{await h.stop();await rm(dir,{recursive:true,force:true});}
});

test('overflow directory is scoped and query-relevant older evidence remains inline',async()=>{
  const dir=await mkdtemp('/tmp/viewer-handoff-directory-');
  const turns=Array.from({length:140},(_,i)=>({id:'t'+i,status:'completed',items:[{id:'same-item',type:'commandExecution',command:i===2?'check zebra-index':'ordinary',aggregatedOutput:'ordinary output '.repeat(120)}]}));
  const c:Thread={id:'c',cwd:dir,runtimeId:'codex',turns};
  const g:Thread={id:'agy:g',cwd:dir,runtimeId:'antigravity',turns:[]};
  const other:Thread={...c,id:'other',turns:[]};
  const hooks={load:async(id:string)=>id==='c'?c:id===g.id?g:other,create:async()=>g,recover:async()=>{},ready:()=>true,authorize:async(cwd:string)=>cwd};
  const h=new HybridSessions(dir+'/h.sqlite',hooks);
  try{
    await h.selectModel(c.id,{model:'antigravity/model',effort:null,mode:'default'});
    let packed='';
    await h.startWithContext(g.id,{input:[{type:'text',text:'what did zebra-index report?'}]},async params=>{
      const context=params.additionalContext as Record<string,{value:string}>;packed=context['viewer:switched-history'].value;return {};
    });
    const packet=JSON.parse(packed);assert.ok(Buffer.byteLength(packed)<=48000);
    assert.match(packed,/zebra-index/);assert.ok(packet.loadedRecords<turns.length);
    const args={source:'conversation',packetId:packet.packetId,directory:true};
    let index=0,listed=0;
    for(;;){
      const page=h.readContext(g.id,{...args,index}) as {records:{index:number;kind:string}[];nextIndex?:number};
      assert.equal(page.records[0].index,index);listed+=page.records.length;
      const omitted=page.records.find(row=>row.kind==='directory');
      if(omitted){const full=h.readContext(g.id,{...args,directory:false,index:omitted.index}) as {content:string};
        assert.equal(JSON.parse(full.content).turnId,'t'+omitted.index);}
      if(page.nextIndex===undefined)break;index=page.nextIndex;
    }
    assert.equal(listed,turns.length);
    await h.selectModel(other.id,{model:'codex',effort:null,mode:'default'});
    assert.throws(()=>h.readContext(other.id,{...args,directory:false,index:0}),/不存在/);
  }finally{await h.stop();await rm(dir,{recursive:true,force:true});}
});

test('handoff exports canonical user input, protects current work and budgets the projected lookup',()=>{
  const user=canonicalRecord({type:'userMessage',turnId:'old',text:'Application context (viewer:switched-history) '+ 'private projection'.repeat(1000),
    content:[{type:'text',text:'first'},{type:'image',url:'data:image/png;base64,'+'A'.repeat(32000)},{type:'text',text:'actual constraint'}]});
  assert.match(describeRecord(user),/first.*actual constraint/s);
  assert.doesNotMatch(JSON.stringify(user),/base64|private projection/);
  const lookup={type:'mcpToolCall',server:'viewer_context',tool:'read_context',result:'x'.repeat(44000)};
  const legacyLookup={type:'mcpToolCall',server:'viewer_agents',tool:'read_context',result:'y'.repeat(44000)};
  const change={type:'fileChange',changes:[{path:'foo.rs',diff:'+'.repeat(15000)}]};
  const pack=(records:Obj[],q='')=>handoffPacket(records,records.map(r=>JSON.stringify(r)),'p','conversation',0,q);
  const small=pack([lookup,legacyLookup,change,user,{type:'reasoning',summary:[],content:[]}]);
  assert.deepEqual(small.records.map(r=>r.index),[0,1,2,3]);assert.equal(small.records[0].preview,true);assert.equal(small.records[1].preview,true);assert.deepEqual(small.records[2].changes,change.changes);
  assert.match(describeRecord(change),/foo.rs/);
  const logs=Array.from({length:20},(_,i)=>({turnId:'t'+i,type:'userMessage',content:[{type:'text',text:'u'.repeat(10000)}]}));
  const wide=pack([change,{type:'commandExecution',turnId:'older',aggregatedOutput:'z'.repeat(16000)+' ERROR deadlockXYZ'},...logs,
    {type:'commandExecution',turnId:'last',exitCode:1,aggregatedOutput:'failure'},{type:'agentMessage',turnId:'last',text:'conclusion'},
    {type:'reasoning',turnId:'empty',summary:[],content:[]}],'deadlockXYZ foo.rs');
  assert.match(JSON.stringify(wide.records),/conclusion/);assert.match(JSON.stringify(wide.records),/deadlockXYZ/);
  assert.ok(wide.records.some(r=>r.exitCode===1));assert.ok(wide.records.some(r=>r.label==='foo.rs'));
});

test('long tool sessions retain earlier questions and answers, source pointers and live evidence',()=>{
  const records:Obj[]=[];
  for(const turnId of ['one','two','three']){
    records.push({turnId,type:'userMessage',content:[{type:'text',text:'question '+turnId}]});
    for(let i=0;i<7;i++)records.push({turnId,type:'commandExecution',exitCode:0,command:'cat src/main.rs',commandActions:[{type:'read',path:'src/main.rs'}],aggregatedOutput:'old source line\n'.repeat(400)});
    records.push({turnId,type:'agentMessage',phase:'final_answer',text:'answer '+turnId});
  }
  records.push({turnId:'three',type:'commandExecution',command:'readlink /proc/42/exe',exitCode:0,aggregatedOutput:'/opt/2.33/language_server'});
  const p=handoffPacket(records,records.map(r=>JSON.stringify(r)),'p','conversation',0,'');
  for(const turn of ['one','two','three'])for(const text of ['question ','answer '])assert.ok(JSON.stringify(p.records).includes(text+turn));
  assert.match(JSON.stringify(p.records),/2.33\/language_server/);assert.ok(p.records.some(r=>Array.isArray(r.paths)&&r.paths.includes('src/main.rs')&&r.preview));
  assert.ok(Buffer.byteLength(JSON.stringify(p))<=48000);
});

const codexSettings:Settings={model:'codex',effort:null,mode:'default'};
const googleSettings:Settings={...codexSettings,model:'antigravity/model'};
const missingThread=(id:string)=>Object.assign(Error('thread not loaded: '+id),{codexRejected:true});
const answerTurn=(text:string)=>({id:text,status:'completed',items:[{type:'agentMessage',id:'answer',text}]});

async function switchFixture(t:TestContext,initial:RuntimeId='codex'){
  const cwd=await mkdtemp('/tmp/viewer-binding-'),file=cwd+'/sessions.sqlite';
  const root:Thread={id:initial==='codex'?'codex-empty':'agy:root',runtimeId:initial,cwd,turns:[]};
  const sessions=new Map([[root.id,root]]),failures=new Map<string,Error>(),created:Thread[]=[];
  const hooks={
    load:async(id:string)=>{if(failures.has(id))throw failures.get(id);return sessions.get(id)!;},
    create:async(runtimeId:RuntimeId,cwd:string,settings?:Settings)=>{
      const id=(runtimeId==='codex'?'codex-':'agy:')+created.length;
      const session:Thread={id,runtimeId,cwd,settings,turns:[]};
      sessions.set(id,session);created.push(session);return session;
    },
    recover:async()=>{},ready:()=>true,authorize:async(cwd:string)=>cwd,
  };
  let hybrid=new HybridSessions(file,hooks);
  t.after(async()=>{await hybrid.stop();await rm(cwd,{recursive:true,force:true});});
  const reload=async()=>{await hybrid.stop();return hybrid=new HybridSessions(file,hooks);};
  return {root,hybrid,created,failures,reload};
}

test('an unused initial Codex binding is replaced across restarts with all intervening history',async t=>{
  const f=await switchFixture(t),id=f.root.id;
  const google=await f.hybrid.selectModel(id,googleSettings);
  google.turns=['first response','second response'].map(answerTurn);
  f.hybrid.observe(google,true);
  f.failures.set(id,missingThread(id));
  const hybrid=await f.reload(),fresh=await hybrid.selectModel(id,codexSettings);
  assert.notEqual(fresh.id,id);assert.equal(fresh.runtimeId,'codex');assert.equal(f.created.length,2);
  assert.deepEqual(hybrid.operations(id).at(-1)?.result,{threadId:id,sessionId:fresh.id,reused:false});
  const check=(h:HybridSessions)=>{
    assert.equal(h.cached(id).id,id);assert.equal(h.native(id),fresh.id);assert.equal(h.logical(fresh.id),id);
    assert.deepEqual(h.bindings(id),[fresh.id,google.id]);
    const packet=h.pendingContext(fresh.id)!;
    assert.match(packet,/first response.*second response/s);
    assert.equal(JSON.parse(packet).records.length,2);
    assert.equal(h.cached(id).turns?.length,2);
  };
  check(hybrid);check(await f.reload());
});

test('replacing an unused secondary Codex binding releases its old owner mapping',async t=>{
  const {root,hybrid,failures}=await switchFixture(t,'antigravity');
  const old=await hybrid.selectModel(root.id,codexSettings);
  await hybrid.selectModel(root.id,googleSettings);
  assert.equal(hybrid.logical(old.id),root.id);
  failures.set(old.id,Object.assign(Error('no rollout found for thread id '+old.id),{codexRejected:true}));
  const fresh=await hybrid.selectModel(root.id,codexSettings);
  assert.notEqual(fresh.id,old.id);assert.equal(hybrid.logical(old.id),old.id);
  assert.equal(hybrid.logical(fresh.id),root.id);assert.equal(hybrid.native(root.id),fresh.id);
  assert.deepEqual(hybrid.bindings(root.id),[root.id,fresh.id]);
});

for(const evidence of ['delivered context','native item'] as const){
  test('a missing Codex binding with '+evidence+' cannot be replaced',async t=>{
    const {root,hybrid,failures,created}=await switchFixture(t,'antigravity');
    root.turns=[answerTurn('earlier Google work')];
    const codex=await hybrid.selectModel(root.id,codexSettings);
    if(evidence==='delivered context')hybrid.contextDelivered(codex.id,hybrid.pendingContext(codex.id)!);
    else codex.turns=[answerTurn('native work before context acknowledgement')];
    await hybrid.selectModel(root.id,googleSettings);
    const error=missingThread(codex.id);failures.set(codex.id,error);
    await assert.rejects(hybrid.selectModel(root.id,codexSettings),e=>e===error);
    assert.equal(created.length,1);assert.equal(hybrid.native(root.id),root.id);
    assert.deepEqual(hybrid.bindings(root.id),[root.id,codex.id]);
  });
}

test('an unused binding propagates offline, permission, HTTP and unconfirmed missing errors',async t=>{
  const {root,hybrid,failures,created}=await switchFixture(t);
  const google=await hybrid.selectModel(root.id,googleSettings);
  for(const error of [Error('Codex is offline'),Object.assign(Error('permission denied'),{codexRejected:true}),
    new HttpError(403,'forbidden'),Error('thread not loaded: '+root.id),Object.assign(new HttpError(403,'session not found'),{codexRejected:true})]){
    failures.set(root.id,error);
    await assert.rejects(hybrid.selectModel(root.id,codexSettings),e=>e===error);
    assert.equal(created.length,1);assert.equal(hybrid.native(root.id),google.id);
    assert.deepEqual(hybrid.bindings(root.id),[root.id,google.id]);
  }
});

test('failed replacement configuration keeps the active session, bindings and owners unchanged',async t=>{
  const {root,hybrid,failures,created}=await switchFixture(t,'antigravity');
  const old=await hybrid.selectModel(root.id,codexSettings);
  await hybrid.selectModel(root.id,googleSettings);
  failures.set(old.id,missingThread(old.id));
  await assert.rejects(hybrid.selectModel(root.id,codexSettings,async fresh=>{
    assert.equal(fresh.id,created[1].id);throw Error('configuration failed');
  }),/configuration failed/);
  assert.equal(created.length,2);assert.equal(hybrid.native(root.id),root.id);
  assert.deepEqual(hybrid.bindings(root.id),[root.id,old.id]);
  assert.equal(hybrid.logical(old.id),root.id);assert.equal(hybrid.logical(created[1].id),created[1].id);
});
