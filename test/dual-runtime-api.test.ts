import {test} from 'node:test';
import type {TestContext} from 'node:test';
import type {Thread} from '../shared/protocol.ts';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {serve} from '../server/main.ts';
import {AppServer} from '../server/adapter.ts';
import type {Obj} from '../shared/protocol.ts';
class Recording extends AppServer {
  calls:{method:string;params:Obj}[]=[];
  override async call(method:string,params:Obj={}){this.calls.push({method,params:structuredClone(params)});return super.call(method,params);}
}
async function until(check:()=>Promise<boolean>){for(let i=0;i<200;i++){if(await check())return;await delay(25);}throw Error('fixture did not settle');}
test('Viewer sends and switches back through the same model interface',async()=>{
  const dir=await mkdtemp('/tmp/viewer-dual-api-');await mkdir(dir+'/workspace');
  const make=(name:string)=>new Recording({command:process.execPath,args:[path.resolve('test/fake-codex.ts')],env:{...process.env,VIEWER_FAKE_STATE:dir+'/'+name+'.json'}});
  const codex=make('codex'),google=make('google');
  const app=await serve({roots:[dir+'/workspace'],dataDir:dir+'/data',runtimeDir:dir+'/run',port:0,adapter:codex,antigravity:google});
  const cookie=(await fetch(app.launchUrl,{redirect:'manual'})).headers.get('set-cookie')!.split(';')[0];
  const http=async(route:string,body?:unknown)=>{const response=await fetch(app.origin+'/api'+route,{method:body===undefined?'GET':'POST',headers:{cookie,origin:app.origin,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});const value=await response.json();if(!response.ok)throw Error(value.error);return value;};
  const settings=(model:string)=>({model,effort:null,mode:'default' as const});
  try{
    assert.ok((await http('/thread-options?cwd='+encodeURIComponent(dir+'/workspace'))).models.some((m:Obj)=>m.model==='antigravity/mock'));
    const parent=(await http('/threads',{cwd:dir+'/workspace',model:'mock'})).thread;
    const send=(text:string,model:string,attachments:string[]=[])=>http('/threads/'+parent.id+'/turns',{text,attachments,settings:settings(model)});
    await send('codex first','mock');
    await until(async()=>((await codex.call('thread/read',{threadId:parent.id})).thread as {status?:{type:string}}).status?.type==='idle');
    const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2czsAAAAASUVORK5CYII=','base64');
    const upload=await fetch(app.origin+'/api/attachments?name=pixel.png',{method:'POST',headers:{cookie,origin:app.origin,'content-type':'image/png'},body:image});
    assert.equal(upload.status,200);const attachment=await upload.json();
    await send('google second','antigravity/mock',[attachment.id]);
    const native=app.hybrid.native(parent.id);assert.match(native,/^agy:/);
    const input=google.calls.findLast(c=>c.method==='turn/start')!.params;
    assert.match(JSON.stringify(input.additionalContext),/codex first/);
    assert.ok((input.input as Obj[]).some(p=>p.type==='image'&&String(p.url).startsWith('data:image/png;base64,')));
    assert.equal(input.additionalDirectories,undefined);
    await until(async()=>((await google.call('thread/read',{threadId:native.slice(4)})).thread as {status?:{type:string}}).status?.type==='idle');
    const held=await send('hold-tool','antigravity/mock');
    const dropped=await http('/threads/'+parent.id+'/turns',{text:'withdraw on switched runtime',attachments:[],delivery:'steer',expectedTurnId:held.turn.id});
    await http('/threads/'+parent.id+'/retract',{messageId:dropped.messageId});
    assert.deepEqual(google.calls.findLast(c=>c.method==='turn/steer/cancel')?.params,{threadId:native.slice(4),clientUserMessageId:dropped.messageId});
    assert.equal(codex.calls.some(c=>c.method==='turn/steer/cancel'),false);
    const steered=await http('/threads/'+parent.id+'/turns',{text:'google queued',attachments:[],delivery:'steer',expectedTurnId:held.turn.id});
    assert.equal(google.calls.findLast(c=>c.method==='turn/steer')?.params.threadId,native.slice(4));
    await google.call('mock/release',{threadId:native.slice(4),turnId:google.calls.findLast(c=>c.method==='turn/steer')!.params.expectedTurnId});
    await until(async()=>((await google.call('thread/read',{threadId:native.slice(4)})).thread as {status?:{type:string}}).status?.type==='idle');
    const googleHistory=(await google.call('thread/read',{threadId:native.slice(4)})).thread as {turns:{items:Obj[]}[]};
    assert.equal(googleHistory.turns.flatMap(t=>t.items).filter(i=>i.type==='userMessage'&&i.clientId===steered.messageId).length,1);
    assert.equal(googleHistory.turns.flatMap(t=>t.items).some(i=>i.clientId===dropped.messageId),false);
    await send('继续','mock');
    assert.equal(app.hybrid.native(parent.id),parent.id);
    assert.equal(google.calls.filter(c=>c.method==='thread/start').length,1);
    const switched=codex.calls.findLast(c=>c.method==='turn/start')!.params;
    assert.match(JSON.stringify(switched.additionalContext),/google second/);
    assert.doesNotMatch(JSON.stringify(switched.additionalContext),/codex first/);
    const carried=(switched.input as Obj[]).filter(p=>p.type==='image');
    assert.equal(carried.length,1);assert.equal(carried[0].url,'data:image/png;base64,'+image.toString('base64'));
    await until(async()=>((await codex.call('thread/read',{threadId:parent.id})).thread as {status?:{type:string}}).status?.type==='idle');
    await send('ordinary follow-up','mock',[attachment.id]);
    assert.deepEqual(codex.calls.findLast(c=>c.method==='turn/start')!.params.additionalContext,{});
    await until(async()=>((await codex.call('thread/read',{threadId:parent.id})).thread as {status?:{type:string}}).status?.type==='idle');
    await send('continue','antigravity/mock');
    const googleInput=google.calls.findLast(c=>c.method==='turn/start')!.params.input as Obj[];
    assert.deepEqual(googleInput.filter(p=>p.type==='image'),carried);
    await until(async()=>((await google.call('thread/read',{threadId:native.slice(4)})).thread as {status?:{type:string}}).status?.type==='idle');
    await send('the previous image again','antigravity/mock');
    assert.equal((google.calls.findLast(c=>c.method==='turn/start')!.params.input as Obj[]).some(p=>p.type==='image'),false);
    await until(async()=>((await google.call('thread/read',{threadId:native.slice(4)})).thread as {status?:{type:string}}).status?.type==='idle');
    await send('continue on the original runtime','mock');
    const back=codex.calls.findLast(c=>c.method==='turn/start')!.params.input as Obj[];
    assert.equal(back.some(p=>p.type==='image'||p.type==='localImage'),false,'an automatically forwarded image must not bounce back');
    await until(async()=>((await codex.call('thread/read',{threadId:parent.id})).thread as {status?:{type:string}}).status?.type==='idle');
  }finally{await app.stop();await rm(dir,{recursive:true,force:true});}
});

test('Goal activation delivers switched history without an extra user turn in both directions',async()=>{
  const dir=await mkdtemp('/tmp/viewer-goal-switch-');await mkdir(dir+'/workspace');
  const make=(name:string)=>new Recording({command:process.execPath,args:[path.resolve('test/fake-codex.ts')],env:{...process.env,VIEWER_FAKE_STATE:dir+'/'+name+'.json'}});
  const codex=make('codex'),google=make('google');
  const app=await serve({roots:[dir+'/workspace'],dataDir:dir+'/data',runtimeDir:dir+'/run',port:0,adapter:codex,antigravity:google});
  const cookie=(await fetch(app.launchUrl,{redirect:'manual'})).headers.get('set-cookie')!.split(';')[0];
  const http=async(route:string,body?:unknown)=>{const response=await fetch(app.origin+'/api'+route,{method:body===undefined?'GET':'POST',headers:{cookie,origin:app.origin,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});const value=await response.json();assert.equal(response.status,200,JSON.stringify(value));return value;};
  const settings=(model:string)=>({model,effort:null,mode:'default' as const});
  try{
    const parent=(await http('/threads',{cwd:dir+'/workspace',model:'mock'})).thread;
    const route='/threads/'+parent.id;
    await http(route+'/turns',{text:'original Codex work',attachments:[]});
    await until(async()=>((await codex.call('thread/read',{threadId:parent.id})).thread as {status?:{type:string}}).status?.type==='idle');
    await http(route+'/goal',{objective:'finish switched task',tokenBudget:1000,settings:settings('antigravity/mock')});
    const native=app.hybrid.native(parent.id);
    const injection=google.calls.findIndex(c=>c.method==='thread/inject_items');
    const activation=google.calls.findIndex(c=>c.method==='thread/goal/set');
    assert.ok(injection>=0&&activation>injection);
    assert.match(JSON.stringify(google.calls[injection].params.items),/original Codex work/);
    assert.equal(google.calls.filter(c=>c.method==='turn/start').length,0,'Goal bootstrap must not create a synthetic paid user turn');
    assert.equal(app.hybrid.pendingContext(native),undefined);
    await http(route+'/goal',{status:'paused'});
    await google.call('mock/goalTurnEnd',{threadId:native.slice(4)});
    await http(route+'/turns',{text:'Google followup result',attachments:[],settings:settings('antigravity/mock')});
    await until(async()=>((await google.call('thread/read',{threadId:native.slice(4)})).thread as {status?:{type:string}}).status?.type==='idle');
    await http(route+'/goal',{objective:'continue back in Codex',settings:settings('mock')});
    const back=codex.calls.findIndex(c=>c.method==='thread/inject_items');
    assert.ok(back>=0&&codex.calls.findIndex(c=>c.method==='thread/goal/set')>back);
    assert.match(JSON.stringify(codex.calls[back].params.items),/Google followup result/);
    assert.equal(app.hybrid.pendingContext(parent.id),undefined);
  }finally{await app.stop();await rm(dir,{recursive:true,force:true});}
});


test('a new Google conversation gets an automatic title through its own backend',async()=>{
  const dir=await mkdtemp('/tmp/viewer-google-title-');await mkdir(dir+'/workspace');
  const codex=new Recording({command:process.execPath,args:[path.resolve('test/fake-codex.ts')]});
  const google=new Recording({command:process.execPath,args:[path.resolve('test/fake-codex.ts')]});
  codex.fork=()=>{throw Error('Google title cannot fork Codex');};
  const app=await serve({roots:[dir+'/workspace'],dataDir:dir+'/data',runtimeDir:dir+'/run',port:0,adapter:codex,antigravity:google});
  const cookie=(await fetch(app.launchUrl,{redirect:'manual'})).headers.get('set-cookie')!.split(';')[0];
  const http=async(route:string,body?:unknown)=>{const response=await fetch(app.origin+'/api'+route,{method:body===undefined?'GET':'POST',headers:{cookie,origin:app.origin,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});const value=await response.json();assert.equal(response.status,200,JSON.stringify(value));return value;};
  try {
    const {thread}=await http('/threads',{cwd:dir+'/workspace',model:'antigravity/mock'});
    await http('/threads/'+thread.id+'/turns',{text:'编写线性代数补习讲义',attachments:[]});
    await until(async()=>((await http('/threads/'+thread.id)).thread).name==='概括任务目的');
    assert.equal(google.calls.filter(c=>c.method==='thread/start').length,1);
    assert.equal(google.calls.filter(c=>c.method==='thread/name/set').length,1);
    assert.equal(codex.calls.filter(c=>c.method==='thread/name/set').length,0);
  } finally {await app.stop();await rm(dir,{recursive:true,force:true});}
});

test('lost Google Goal injection response is reconciled before activation',async()=>{
  const dir=await mkdtemp('/tmp/viewer-goal-readback-');await mkdir(dir+'/project');
  const make=()=>new Recording({command:process.execPath,args:[path.resolve('test/fake-codex.ts')]});
  const codex=make(),google=make(),native=google.call.bind(google);
  let injected:unknown,submissions=0,probes=0;
  google.call=async(method,params={})=>{
    const reply=await native(method,params);
    if(method==='thread/inject_items'){injected=(params.items as Obj[])[0];submissions++;throw Error('lost native acknowledgement');}
    if(method==='thread/read'&&params.matchContextInjection){probes++;return {...reply,injectionPresent:JSON.stringify(injected)===JSON.stringify(params.matchContextInjection)};}
    return reply;
  };
  const app=await serve({roots:[dir+'/project'],dataDir:dir+'/data',runtimeDir:dir+'/run',port:0,adapter:codex,antigravity:google});
  try{
    const cookie=(await fetch(app.launchUrl,{redirect:'manual'})).headers.get('set-cookie')!.split(';')[0];
    const post=async(route:string,body:Obj)=>{const r=await fetch(app.origin+'/api'+route,{method:'POST',headers:{cookie,origin:app.origin,'content-type':'application/json'},body:JSON.stringify(body)});const v=await r.json();assert.ok(r.ok,JSON.stringify(v));return v;};
    const parent=(await post('/threads',{cwd:dir+'/project',model:'mock'})).thread;
    await codex.call('mock/turn',{threadId:parent.id,turnId:'seed',items:[{type:'agentMessage',id:'a',text:'prior conclusion'}]});
    await post('/threads/'+parent.id+'/goal',{objective:'finish',settings:{model:'antigravity/mock',mode:'default',effort:null}});
    assert.equal(submissions,1);assert.equal(probes,1);
    assert.equal(app.hybrid.pendingContext(app.hybrid.native(parent.id)),undefined);
    assert.equal(app.hybrid.uncertain(parent.id),false);
  }finally{await app.stop();await rm(dir,{recursive:true,force:true});}
});

test('a deferred selection and explicit takeover preserve input, files and logical permissions',async()=>{
  const dir=await mkdtemp('/tmp/viewer-takeover-');
  const make=()=>new Recording({command:process.execPath,args:[path.resolve('test/fake-codex.ts')]});
  const c=make(),g=make(),app=await serve({roots:[dir],dataDir:dir+'/data',runtimeDir:dir+'/run',port:0,adapter:c,antigravity:g});
  const cookie=(await fetch(app.launchUrl,{redirect:'manual'})).headers.get('set-cookie')!.split(';')[0];
  const http=async(route:string,b?:Obj,method=b?'POST':'GET')=>{
    const r=await fetch(app.origin+'/api'+route,{method,headers:{cookie,origin:app.origin,'content-type':'application/json'},body:b?JSON.stringify(b):undefined});const j=await r.json();assert.ok(r.ok,j.error);return j;
  };
  const settings=(model:string)=>({model,effort:null,mode:'default' as const});
  try{
    const id=(await http('/threads',{cwd:dir,model:'mock'})).thread.id,route='/threads/'+id;
    await http(route+'/permissions',{mode:'manual'},'PUT');
    const selection=await http(route+'/model',{settings:settings('antigravity/mock'),deferIdle:true,selectionOnly:true});
    assert.equal(selection.selectionOnly,true);assert.equal(selection.thread.turns,undefined);
    assert.equal(g.calls.filter(x=>x.method==='thread/start').length,0);
    let entered!:()=>void,release!:()=>void;
    const locked=new Promise<void>(r=>{entered=r;}),released=new Promise<void>(r=>{release=r;});
    const switching=app.hybrid.selectModel(id,settings('antigravity/mock'),async()=>{entered();await released;});
    await locked;
    try {
      const blocked=await fetch(app.origin+'/api'+route+'/turns',{method:'POST',headers:{cookie,origin:app.origin,'content-type':'application/json'},body:'{}'});
      assert.equal(blocked.status,409);assert.match((await blocked.json()).error,/正在切换模型/);
      const opened=await http(route+'/open',{});
      assert.equal(opened.thread.id,id);assert.equal(opened.thread.hybrid.locked,true);
      assert.ok(Array.isArray(opened.thread.turns));
    } finally {release();await switching;}
    await app.hybrid.selectModel(app.hybrid.native(id),settings('mock'));
    await http(route+'/model',{settings:settings('antigravity/mock'),deferIdle:true});

    assert.equal((await http(route)).thread.nextSettings.model,'antigravity/mock');
    await http(route+'/model',{settings:settings('mock'),deferIdle:true});
    const add=async(name:string,body:string)=>{const r=await fetch(app.origin+'/api/attachments?name='+name,{method:'POST',headers:{cookie,origin:app.origin},body});return (await r.json()).id;};
    const large='元'.repeat(40000),big=await add('big.txt',large),small=await add('small.txt','unique inline fixture');
    const source=await http(route+'/turns',{text:'hold-tool',attachments:[big,small]});
    const result=await http(route+'/turns',{text:'continue carefully',attachments:[],settings:settings('antigravity/mock'),sourceSessionId:id,continueTurnId:source.turn.id});
    assert.ok(result.turn.id);const input=g.calls.findLast(x=>x.method==='turn/start')!.params;
    assert.match(JSON.stringify(input.additionalContext),/unique inline fixture/);assert.equal(input.approvalsReviewer,'user');
    assert.equal((await http(route+'/permissions')).mode,'manual');
    const native=app.hybrid.native(id),read=(threadId:string,offset:number)=>g.call('mock/context',{threadId,name:'read_attachment',arguments:{id:big,offset}});
    const page=await read(native,0),end=await read(native,Number(page.nextOffset));assert.equal(String(page.content)+end.content,large);
    const other=(await http('/threads',{cwd:dir,model:'mock'})).thread.id;
    await assert.rejects(c.call('mock/context',{threadId:other,name:'read_attachment',arguments:{id:big}}),/未附加/);
  }finally{await app.stop();await rm(dir,{recursive:true,force:true});}
});

async function unloadFixture(t:TestContext){
  const dir=await mkdtemp('/tmp/viewer-unload-');
  const make=()=>new Recording({command:process.execPath,args:[path.resolve('test/fake-codex.ts')]});
  const codex=make(),google=make();
  const app=await serve({roots:[dir],dataDir:dir+'/data',runtimeDir:dir+'/run',port:0,adapter:codex,antigravity:google});
  t.after(async()=>{await app.stop();await rm(dir,{recursive:true,force:true});});
  const cookie=(await fetch(app.launchUrl,{redirect:'manual'})).headers.get('set-cookie')!.split(';')[0];
  const post=async(route:string,body:Obj)=>{
    const r=await fetch(app.origin+'/api/threads'+route,{method:'POST',headers:{cookie,origin:app.origin,'content-type':'application/json'},body:JSON.stringify(body)});
    const value=await r.json();assert.ok(r.ok,JSON.stringify(value));return value;
  };
  const root:Thread=(await post('',{cwd:dir,model:'mock'})).thread;
  const send=async(text:string,model='mock')=>{
    await post('/'+root.id+'/turns',{text,attachments:[],settings:{model,effort:null,mode:'default'}});
    const native=app.hybrid.native(root.id),backend=native.startsWith('agy:')?google:codex;
    await until(async()=>((await backend.call('thread/read',{threadId:native.replace(/^agy:/,'')})).thread as Thread).status?.type==='idle');
    return native;
  };
  const open=async():Promise<Thread>=>(await post('/'+root.id+'/open',{})).thread;
  return {codex,root,send,open};
}

test('HTTP switch back replaces an unloaded empty Codex thread and reopens the merged transcript',async t=>{
  const {codex,root,send,open}=await unloadFixture(t);
  assert.equal(root.turns?.length,0);
  const google=await send('first Google work','antigravity/mock');
  assert.match(google,/^agy:/);
  await codex.call('mock/threadReadError',{threadId:root.id,error:{code:-32600,message:'thread not loaded: '+root.id}});
  codex.emit('notice',{method:'thread/closed',params:{threadId:root.id}});
  const offset=codex.calls.length;
  const fresh=await send('continue in Codex');
  assert.notEqual(fresh,root.id);
  const calls=codex.calls.slice(offset);
  assert.ok(calls.some(c=>c.method==='thread/read'&&c.params.threadId===root.id));
  assert.equal(calls.filter(c=>c.method==='thread/start'&&!c.params.ephemeral).length,1);
  const input=calls.find(c=>c.method==='turn/start'&&c.params.threadId===fresh)!.params;
  assert.match(JSON.stringify(input.additionalContext),/first Google work/);
  const merged=await open();
  assert.equal(merged.id,root.id);assert.equal(merged.hybrid?.activeSessionId,fresh);
  assert.deepEqual(merged.turns?.map(turn=>turn.items.find(i=>i.type==='userMessage')?.content?.[0].text),['first Google work','continue in Codex']);
  assert.ok(merged.turns!.every(turn=>turn.status==='completed'&&turn.items.some(i=>i.type==='agentMessage'&&i.text)));
});

test('closed and notLoaded notices each require a new Codex resume before continuing',async t=>{
  const {codex,root,send,open}=await unloadFixture(t);
  await send('first Codex turn');
  const threadId=root.id;
  const callsSince=(offset:number)=>codex.calls.slice(offset).filter(c=>c.params.threadId===threadId&&
    (c.method==='turn/start'||c.method==='thread/resume')).map(c=>c.method);
  let offset=codex.calls.length;
  codex.emit('notice',{method:'thread/closed',params:{threadId}});
  assert.equal((await open()).turns?.[0].status,'completed');
  assert.deepEqual(callsSince(offset),['thread/resume']);
  offset=codex.calls.length;
  codex.emit('notice',{method:'thread/status/changed',params:{threadId,status:{type:'notLoaded'}}});
  assert.equal(await send('second Codex turn'),threadId);
  assert.deepEqual(callsSince(offset),['thread/resume','turn/start']);
  assert.equal((await open()).turns?.length,2);
});
