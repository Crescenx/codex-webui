import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { buildReferenceContext, readSession, References, searchSession, searchSessionCatalog } from '../server/references.ts';
import { recordEntry, referenceCategory, referenceSelectable } from '../shared/references.ts';
import type { Obj, Thread, Turn } from '../shared/protocol.ts';
import type { ReferenceInput } from '../shared/references.ts';
import { AppServer } from '../server/adapter.ts';
import { RuntimeServers } from '../server/runtimes.ts';
import { serve } from '../server/main.ts';

function source(): Thread {
  return {id:'source',cwd:'/tmp',name:'研究记录',updatedAt:42,turns:[{id:'turn',status:'completed',items:[
    {id:'user',type:'userMessage',content:[{type:'text',text:'Inspect ORCHID evidence'}, {type:'localImage',path:'/private/image.png'},
      {type:'pdf',name:'paper.pdf'}, {type:'audio',name:'meeting.wav'}, {type:'skill',name:'review'}]},
    {id:'reason',type:'reasoning',summary:['ORCHID rationale'],content:[{type:'text',text:'Reasoning details'}],encryptedContent:'secret reasoning'},
    {id:'tool',type:'mcpToolCall',tool:'lookup',arguments:{query:'context',token:'private-token'},status:'completed',
      result:{content:[{type:'text',text:'Tool evidence'}],_meta:{secret:'private-state'}}},
    {id:'files',type:'fileChange',changes:[{path:'src/viewer.ts',kind:{type:'update'},diff:'context change'}]},
    {id:'check',type:'commandExecution',command:'npm test',exitCode:0,aggregatedOutput:'pass\n'.repeat(1000)},
    {id:'answer',type:'agentMessage',text:'Orchid evidence, ORCHID confirmed with sk-learn and Bearer token'},
  ]}]};
}

test('digest uses session signals and excerpts preserve finished records in source order',async()=>{
  const thread=source(), turn=thread.turns![0];
  const refs: ReferenceInput[] = [{kind:'session',sourceThreadId:thread.id},{kind:'excerpt',sourceThreadId:thread.id,
    selected:[{turnId:turn.id,itemId:'answer'},{turnId:turn.id,itemId:'user'},{turnId:turn.id,itemId:'tool'}]}];
  let calls=0;
  const result=await buildReferenceContext(refs,async(id, history)=>{calls++;assert.equal(id,thread.id);assert.equal(history,true);return thread;});
  assert.equal(calls,1);
  assert.match(result.contextValue,/Historical reference data/);
  assert.match(result.contextValue,/Last test: npm test \(exit 0\)/);
  assert.match(result.contextValue,/Changed files: src\/viewer.ts/);
  assert.match(result.contextValue,/viewer_context\.session_read/);
  assert.match(result.contextValue,/sk-learn and Bearer token/);
  assert.match(result.contextValue,/\[图片: image\.png\][\s\S]*\[PDF: paper\.pdf\][\s\S]*\[音频: meeting\.wav\][\s\S]*\[\$review\]/);
  assert.doesNotMatch(result.contextValue,/private-token|private-state|\/private\/image|<transcript_snapshot>/);
  assert.deepEqual(result.items[1].entries?.map(e=>e.itemId),['user','tool','answer']);
  assert.equal(referenceCategory(turn.items[1]),'reasoning');
  assert.equal(recordEntry(turn.items[1],turn).text,'ORCHID rationale\nReasoning details');
  turn.status='inProgress';
  assert.equal(referenceSelectable(turn.items[0],turn),true);
  await assert.rejects(buildReferenceContext([refs[1]],async()=>thread),/仍在生成/);
});

test('an oversized excerpt folds to head and tail with an exact item address and lightweight persistence',async()=>{
  const thread=source(), item=thread.turns![0].items.at(-1)!;
  item.text='HEAD'+'😀中'.repeat(40000)+'TAIL';
  const {items,contextValue}=await buildReferenceContext([{kind:'excerpt',sourceThreadId:thread.id,selected:[{turnId:'turn',itemId:item.id}]}],async()=>thread);
  assert.match(contextValue,/HEAD[\s\S]+Full item: viewer_context\.session_read\(view="item", threadId="source", turnIndex=0, itemIndex=5\)[\s\S]+TAIL/);
  assert.ok(Buffer.byteLength(contextValue)<49*1024);
  assert.ok(items[0].entries![0].text.length<2000);
});

test('many references and history larger than the retired view cache limits remain readable',async()=>{
  const thread=source(), tail='unique evidence at the end';
  thread.turns![0].items.push({id:'large',type:'agentMessage',text:'x'.repeat(9*1024*1024)+tail});
  const hits=searchSession(thread,{query:'unique evidence'});
  assert.equal(hits.totalHits,1);
  assert.match(hits.hits[0].snippet,/unique evidence at the end/);
  const refs=Array.from({length:16},()=>({kind:'session' as const,sourceThreadId:thread.id}));
  const result=await buildReferenceContext(refs,async()=>thread);
  assert.equal(result.items.length,16);
  assert.ok(Buffer.byteLength(result.contextValue)<33*1024);
});

test('session read exposes a negative-index turn window, summary counts, and full tool output by item',()=>{
  const thread=source(), original=thread.turns![0];
  thread.turns=[0,1,2,3,4].map(i=>({...original,id:'turn-'+i}));
  const recent=readSession(thread,{fromTurn:-3,turnCount:3}) as Obj;
  assert.deepEqual((recent.turns as {turnIndex:number}[]).map(t=>t.turnIndex),[2,3,4]);
  const tool=(recent.turns as {items:Obj[]}[])[0].items.find(i=>i.itemId==='check')!;
  assert.match(String(tool.text),/npm test/);
  assert.ok(String(tool.text).length<700);
  assert.equal((recent.turns as {items:Obj[]}[])[0].items.some(i=>i.role==='reasoning'),false);
  const summary=readSession(thread,{view:'summary'}) as Obj;
  assert.equal(summary.totalTurns,5);
  assert.deepEqual(summary.changedFiles,['src/viewer.ts']);
  assert.equal((summary.lastTest as Obj).exitCode,0);
  assert.equal((summary.turns as Obj[])[0].reasoningCount,1);
  assert.equal((summary.turns as Obj[])[0].toolCount,3);
  assert.match(String((summary.turns as Obj[])[0].userPreview),/Inspect ORCHID/);
  const exact=readSession(thread,{view:'item',turnId:'turn-2',itemId:'check'}) as Obj;
  assert.match(String(exact.text),/pass\n(?:pass\n){999}/);
  assert.equal(exact.done,true);
});

test('item continuations round-trip UTF-16 and start at a safe boundary',()=>{
  const thread=source(), text='x'.repeat(999)+'😀中文\\\n'.repeat(800);
  thread.turns![0].items.push({type:'agentMessage',id:'large',text});
  let offset=0, reconstructed='', pages=0;
  do {
    const page=readSession(thread,{view:'item',turnIndex:0,itemIndex:6,charOffset:offset,maxChars:1000}) as Obj;
    assert.equal(page.totalChars,text.length);
    assert.equal(page.charOffset,offset);
    assert.doesNotMatch(String(page.text),/^[\udc00-\udfff]|[\ud800-\udbff]$/);
    reconstructed+=page.text;
    pages++;
    if(page.done)break;
    assert.ok(Number(page.nextCharOffset)>offset);
    offset=Number(page.nextCharOffset);
  } while (offset<text.length);
  assert.equal(reconstructed,text);
  assert.ok(pages>2);
  assert.equal((readSession(thread,{view:'item',turnIndex:0,itemIndex:6,charOffset:1000,maxChars:1000}) as Obj).charOffset,999);
});

test('session search matches AND terms or regex, counts hits, and pages original coordinates',()=>{
  const thread=source();
  const matches=searchSession(thread,{query:'evidence ORCHID',limit:1});
  assert.equal(matches.totalHits,2);assert.equal(matches.hasMore,true);
  assert.deepEqual(matches.hits.map(h=>[h.turnIndex,h.itemIndex,h.role,h.matchCount]),[[0,0,'user',2]]);
  const later=searchSession(thread,{query:'evidence ORCHID',offset:1,limit:1});
  assert.deepEqual(later.hits.map(h=>[h.itemId,h.matchCount]),[['answer',3]]);
  assert.equal(later.hasMore,false);
  assert.match(later.hits[0].snippet,/Orchid evidence/);
  assert.equal(searchSession(thread,{query:'orchid\\s+rationale',regex:true}).hits[0].role,'reasoning');
  assert.throws(()=>searchSession(thread,{query:'[',regex:true}),{status:400});
  const catalog=searchSessionCatalog([{id:'old',cwd:'/tmp/project',name:'Orchid',preview:'a note',updatedAt:1},
    {id:'new',cwd:'/other/project',name:'Orchid note',updatedAt:2}],{query:'project orchid',cwd:'/tmp/project',limit:1});
  assert.deepEqual(catalog.hits.map(h=>h.id),['old']);assert.equal(catalog.totalHits,2);assert.equal(catalog.hasMore,true);
});

test('regex search and catalog search return 400 within one second when their execution budget expires',()=>{
  const overBudget = () => {
    const until = performance.now() + 400;
    while (performance.now() < until) { /* Simulate expensive matching work inside the search. */ }
    return 'test';
  };
  const thread = source();
  const [answer] = thread.turns![0].items.slice(-1);
  Object.defineProperty(answer, 'text', {get: overBudget});
  for (const search of [
    () => searchSession(thread, {query:'test',regex:true}),
    () => searchSessionCatalog([{id:'test',cwd:'/tmp',get name(){ return overBudget(); }}], {query:'test',regex:true}),
  ]) {
    const start = performance.now();
    assert.throws(search, {status:400,message:'正则表达式匹配超时，请简化表达式或使用关键词检索'});
    assert.ok(performance.now() - start < 1000);
  }
});

test('legacy reference rows remain untouched and expose deduplicated legacy message text',async()=>{
  const dir=await mkdtemp('/tmp/reference-sqlite-'),file=dir+'/references.sqlite',legacy=new DatabaseSync(file);
  legacy.exec('CREATE TABLE refs(id TEXT PRIMARY KEY,target TEXT,data TEXT); CREATE TABLE reference_deliveries(target TEXT,id TEXT,data TEXT,PRIMARY KEY(target,id));');
  const row={id:'legacy-ref',kind:'snapshot',title:'Original',sourceThreadId:'source',entries:[recordEntry(source().turns![0].items[0],source().turns![0])]};
  legacy.prepare('INSERT INTO refs VALUES(?,?,?)').run(row.id,'target',JSON.stringify(row));
  const delivery=JSON.stringify({id:'legacy',references:[row.id],text:'Original text',state:'sending',fingerprint:'old'});
  legacy.prepare('INSERT INTO reference_deliveries VALUES(?,?,?)').run('target','legacy',delivery);
  const db=new References(file);
  try {
    assert.equal((await stat(file)).mode&0o777,0o600);
    assert.deepEqual(db.data('other'),{});
    assert.deepEqual(db.data('target').turnReferences?.[0],{messageId:'legacy',legacyText:'Original text',
      references:[{kind:'snapshot',title:'Original',sourceThreadId:'source',cwd:undefined,excerptCount:1,entries:row.entries}]});
    db.record('target','legacy',[{kind:'session',title:'New card',sourceThreadId:'new'}]);
    assert.deepEqual(db.data('target').turnReferences,[{messageId:'legacy',legacyText:'Original text',references:[{kind:'session',title:'New card',sourceThreadId:'new'}]}]);
    assert.equal(legacy.prepare('SELECT data FROM reference_deliveries').get()!.data,delivery);
    assert.equal(legacy.prepare('SELECT data FROM refs').get()!.data,JSON.stringify(row));
  } finally {db.close();legacy.close();await rm(dir,{recursive:true,force:true});}
});

test('a corrupt row from each reference table is skipped without losing valid rows',async t=>{
  const dir=await mkdtemp('/tmp/reference-sqlite-'),file=dir+'/references.sqlite',legacy=new DatabaseSync(file);
  legacy.exec('CREATE TABLE refs(id TEXT PRIMARY KEY,target TEXT,data TEXT); CREATE TABLE reference_deliveries(target TEXT,id TEXT,data TEXT,PRIMARY KEY(target,id));');
  const db=new References(file), warn=t.mock.method(console,'warn',()=>{});
  try {
    legacy.prepare('INSERT INTO turn_references VALUES(?,?,?)').run('target','broken-current','{');
    legacy.prepare('INSERT INTO refs VALUES(?,?,?)').run('broken-ref','target','{');
    legacy.prepare('INSERT INTO refs VALUES(?,?,?)').run('good-ref','target',JSON.stringify({kind:'session',title:'Legacy',sourceThreadId:'old'}));
    const delivery=legacy.prepare('INSERT INTO reference_deliveries VALUES(?,?,?)');
    delivery.run('target','broken-delivery','{');
    delivery.run('target','good-delivery',JSON.stringify({references:['broken-ref','good-ref'],text:'Legacy message'}));
    db.record('target','good-current',[{kind:'session',title:'Current',sourceThreadId:'new'}]);
    const rows=db.data('target').turnReferences!;
    assert.deepEqual(rows.map(row=>row.messageId),['good-current','good-delivery']);
    assert.deepEqual(rows.map(row=>row.references.map(ref=>ref.sourceThreadId)),[['new'],['old']]);
    assert.equal(rows[1].legacyText,'Legacy message');
    assert.equal(warn.mock.callCount(),3);
  } finally {db.close();legacy.close();await rm(dir,{recursive:true,force:true});}
});

async function fixture(run:(dir:string,adapter:AppServer,http:(path:string,body?:unknown)=>Promise<Response>)=>Promise<void>) {
  const dir=await mkdtemp('/tmp/viewer-ref-http-'),adapter=new AppServer({command:process.execPath,args:[path.resolve('test/fake-codex.ts')],
    env:{...process.env,VIEWER_FAKE_PAGE_SIZE:'1'}});
  const app=await serve({roots:[dir],dataDir:dir+'/data',runtimeDir:dir+'/run',port:0,adapter});
  try {
    const cookie=(await fetch(app.launchUrl,{redirect:'manual'})).headers.get('set-cookie')!.split(';')[0];
    await run(dir,adapter,(p,b)=>fetch(app.origin+'/api'+p,{method:b===undefined?'GET':'POST',headers:{Cookie:cookie,Origin:app.origin,'Content-Type':'application/json'},body:b===undefined?undefined:JSON.stringify(b)}));
  } finally {await app.stop();await rm(dir,{recursive:true,force:true});}
}

async function ok(response: Promise<Response>) {
  const r=await response,v=await r.json();assert.equal(r.status,200,v.error);return v;
}

test('session catalog shares in-flight refreshes, patches notices and exposes partial cached results',()=>fixture(async(dir,adapter,http)=>{
  const native=adapter.call.bind(adapter);
  let enter!:()=>void, release!:()=>void;
  const entered=new Promise<void>(resolve=>{enter=resolve;}), gate=new Promise<void>(resolve=>{release=resolve;});
  let scans=0, mode:'ok'|'runtimeErrors'|'fail'='ok';
  const existing={id:'existing',cwd:dir,name:'Before rename'};
  adapter.call=async(method,params={})=>{
    if(method!=='thread/list')return native(method,params);
    if(++scans===1){enter();await gate;}
    if(mode==='fail')throw Error('thread list unavailable');
    if(mode==='runtimeErrors')return {data:[],runtimeErrors:{codex:'runtime offline'}};
    return {data:[existing]};
  };
  const notice=(method:string,params:Obj)=>adapter.emit('notice',{method,params});
  const lookup=(q='')=>ok(http('/threads/search?q='+encodeURIComponent(q)));
  const first=lookup();
  await entered;
  notice('thread/name/updated',{threadId:existing.id,threadName:'After rename'});
  notice('thread/started',{thread:{id:'new',cwd:dir,name:'New catalog session'}});
  const second=lookup();
  await new Promise(resolve=>setTimeout(resolve,25));
  release();
  for(const result of await Promise.all([first,second]))assert.deepEqual(result.data.map((t:Obj)=>t.title).sort(),['After rename','New catalog session']);
  assert.equal(scans,1);
  notice('viewer/threadPreview',{threadId:'new',preview:'A distinctive preview'});
  notice('turn/completed',{threadId:'new',turn:{id:'done',status:'completed',items:[]}});
  assert.equal((await lookup('distinctive')).data[0].id,'new');
  notice('thread/archived',{threadId:'new'});
  assert.deepEqual((await lookup('distinctive')).data,[]);
  assert.equal(scans,1);

  for(const failure of ['runtimeErrors','fail'] as const){
    mode=failure;
    adapter.emit('online');
    const partial=await lookup('rename');
    assert.deepEqual(partial.data.map((t:Obj)=>t.title),['After rename']);
    assert.equal(partial.partial,true);
    assert.match(partial.warning,failure==='fail'?/thread list unavailable/:/runtime offline/);
    assert.equal((await lookup()).warning,partial.warning);
  }
  assert.equal(scans,3);
  mode='ok';
  adapter.emit('online');
  const recovered=await lookup();
  assert.equal(recovered.warning,undefined);
  assert.equal(recovered.partial,undefined);
  assert.equal(scans,4);
}));

test('an explicitly requested subagent bypasses its placeholder but stays out of the user catalog',t=>fixture(async(dir,adapter,http)=>{
  const parent=(await adapter.call('thread/start',{cwd:dir})).thread as Thread;
  const child='placeholder-child', prompt='Read this private subagent evidence';
  await adapter.call('mock/agent',{threadId:parent.id,id:child,prompt,silent:true});
  const native=adapter.call.bind(adapter), nativeRead:string[]=[];
  adapter.call=async(method,params={})=>{
    if(method==='thread/read')nativeRead.push(String(params.threadId));
    if(method==='thread/list')return {data:[parent,{id:child,cwd:dir,preview:prompt},{id:'native-child',cwd:dir,parentThreadId:parent.id,preview:prompt}]};
    return native(method,params);
  };
  t.mock.method(RuntimeServers.prototype,'isSubagent',(id:string)=>id===child);
  adapter.emit('notice',{method:'thread/status/changed',params:{threadId:child,status:{type:'idle'}}});
  assert.deepEqual((await ok(http('/threads/search?q=evidence'))).data,[]);
  const item=await adapter.call('mock/context',{threadId:parent.id,name:'session_read',arguments:{threadId:child,view:'item',turnIndex:0,itemIndex:0}});
  assert.equal(item.text,prompt);
  assert.equal(nativeRead.filter(id=>id===child).length,1);
}));

test('turn submissions reject self-session references in both the draft and queued inputs',()=>fixture(async(dir,adapter,http)=>{
  const {thread}=await ok(http('/threads',{cwd:dir})),route='/threads/'+thread.id+'/turns';
  const references=[{kind:'session',sourceThreadId:thread.id}];
  for(const input of [
    {references},
    {delivery:'flush',batchId:'flush',queued:[{id:'queued',turnId:'previous',references}]},
  ]) {
    const response=await http(route,{text:'test',attachments:[],...input});
    assert.equal(response.status,400);
    assert.deepEqual(await response.json(),{error:'无需引用当前会话'});
  }
  const native=(await adapter.call('thread/read',{threadId:thread.id,includeTurns:true})).thread as Thread;
  assert.equal(native.turns!.length,0);
}));

test('HTTP and MCP share authorized session sources, search metadata pages, and dispatch clean native context',()=>fixture(async(dir,adapter,http)=>{
  const current=dir+'/current',other=dir+'/other';await mkdir(current);await mkdir(other);
  const catalogThread=async(cwd:string,name:string)=>{
    const t=(await adapter.call('thread/start',{cwd})).thread as Thread;
    await adapter.call('thread/name/set',{threadId:t.id,name});return t.id;
  };
  const currentId=await catalogThread(current,'Orchid source');
  const otherId=await catalogThread(other,'Orchid notes');
  const outside=await catalogThread('/etc','Orchid outside');
  const target=(await ok(http('/threads',{cwd:current}))).thread.id as string;
  await adapter.call('mock/turn',{threadId:otherId,turnId:'source-turn',items:source().turns![0].items});
  const calls: {method:string;params:Obj}[]=[];
  const native=adapter.call.bind(adapter);
  adapter.call=async(method,params={})=>{calls.push({method,params});return native(method,params);};
  const search='/threads/search?q=orchid&cwd='+encodeURIComponent(current)+'&limit=3';
  assert.deepEqual((await ok(http(search))).data.map((v:Obj)=>v.id),[currentId,otherId]);
  assert.ok(calls.filter(c=>c.method==='thread/list').length>=3);
  assert.equal(calls.filter(c=>c.method==='thread/read').length,0);
  calls.length=0;
  assert.deepEqual((await ok(http(search))).data.map((v:Obj)=>v.id),[currentId,otherId]);
  assert.equal(calls.filter(c=>c.method==='thread/list').length,0);
  // The caller was seeded in the native runtime, without opening it in Viewer.
  const mcp=(name:string,args:Obj,threadId=currentId)=>adapter.call('mock/context',{threadId,name,arguments:args});
  const catalog=await mcp('session_search',{query:'orchid',limit:1});
  assert.equal(catalog.totalHits,2);assert.equal(catalog.hasMore,true);
  calls.length=0;
  const exact=await mcp('session_read',{threadId:otherId,view:'item',turnIndex:0,itemIndex:5});
  assert.match(String(exact.text),/sk-learn and Bearer token/);
  assert.equal(calls.filter(c=>c.method==='thread/read'&&c.params.threadId===otherId).length,1);
  calls.length=0;
  await mcp('session_read',{threadId:currentId});
  assert.equal(calls.filter(c=>c.method==='thread/read'&&c.params.threadId===currentId).length,1);
  await assert.rejects(mcp('session_read',{threadId:outside}),/未在 --root/);
  await assert.rejects(mcp('session_search',{threadId:outside,query:'orchid'}),/未在 --root/);
  await assert.rejects(mcp('session_read',{threadId:otherId},outside),/未在 --root/);
  const send=(body:Obj)=>http('/threads/'+target+'/turns',{text:'use the record',attachments:[],...body});
  assert.equal((await send({references:[{kind:'session',sourceThreadId:outside}]})).status,403);
  const payload={references:[{kind:'session',sourceThreadId:otherId}],clientMessageId:'ref-send'};
  const result=await ok(send(payload));
  assert.equal(result.messageId,'ref-send');
  const nativeTurn=((await adapter.call('thread/read',{threadId:target,includeTurns:true})).thread as Thread).turns![0] as Turn & {additionalContext: Record<string,Obj>};
  assert.deepEqual(nativeTurn.items[0].content,[{type:'text',text:'use the record',text_elements:[]}]);
  assert.equal(nativeTurn.items[0].clientId,'ref-send');
  assert.equal(nativeTurn.additionalContext['viewer:references'].kind,'application');
  assert.match(String(nativeTurn.additionalContext['viewer:references'].value),/Orchid evidence/);
  assert.deepEqual((await ok(http('/threads/'+target))).thread.turnReferences.map((v:Obj)=>v.messageId),['ref-send']);
}));

test('steer and flush send folded excerpts and validate the whole batch before interrupting',()=>fixture(async(dir,adapter,http)=>{
  const a=(await ok(http('/threads',{cwd:dir}))).thread.id,b=(await ok(http('/threads',{cwd:dir}))).thread.id,route='/threads/'+b+'/turns';
  const native=adapter.call.bind(adapter);let interrupts=0;
  adapter.call=async(method,params={})=>{if(method==='turn/interrupt')interrupts++;return native(method,params);};
  await adapter.call('mock/turn',{threadId:a,turnId:'src',items:[
    {id:'large',type:'agentMessage',text:'HEAD'+'界'.repeat(40000)+'TAIL'},
    {id:'small',type:'agentMessage',text:'small record'},
  ]});
  const ref=(itemId:string)=>({kind:'excerpt',sourceThreadId:a,selected:[{turnId:'src',itemId}]});
  const {turn}=await ok(http(route,{text:'hold-tool',attachments:[]}));
  const queuedReceipt=await ok(http(route,{text:'queued',attachments:[],references:[ref('large')],clientMessageId:'queued-ref',delivery:'steer',expectedTurnId:turn.id}));
  assert.equal(queuedReceipt.messageId,'queued-ref');
  const nativeBefore=((await adapter.call('thread/read',{threadId:b,includeTurns:true})).thread as Thread).turns![0] as Turn & {steeredContext:{messageId:string;additionalContext:Record<string,Obj>}[]};
  assert.match(String(nativeBefore.steeredContext[0].additionalContext['viewer:references'].value),/HEAD[\s\S]+Full item:[\s\S]+TAIL/);
  const queued=[{id:queuedReceipt.messageId,turnId:turn.id,text:'queued',attachments:[],references:[ref('large')]}];
  const flush={text:'replacement',attachments:[],queued,batchId:'replacement-ref',delivery:'flush',expectedTurnId:turn.id};
  assert.equal((await http(route,{...flush,references:[ref('absent')]})).status,409);
  assert.equal(interrupts,0);
  const sent=await ok(http(route,{...flush,references:[ref('small')]}));
  assert.equal(interrupts,1);
  assert.deepEqual(sent.handledQueuedIds,['queued-ref']);
  const nativeAfter=((await adapter.call('thread/read',{threadId:b,includeTurns:true})).thread as Thread).turns!.at(-1)! as Turn & {additionalContext:Record<string,Obj>};
  const item=nativeAfter.items.find(i=>i.type==='userMessage')!;
  assert.equal(item.clientId,'replacement-ref');
  assert.deepEqual(item.content?.map(p=>p.text),['queued','replacement']);
  assert.match(String(nativeAfter.additionalContext['viewer:references'].value),/Full item:[\s\S]+small record/);
  const projection=(await ok(http('/threads/'+b))).thread.turnReferences.find((r:Obj)=>r.messageId==='replacement-ref');
  assert.deepEqual(projection.references.map((r:{entries:{itemId:string}[]})=>r.entries[0].itemId),['large','small']);
}));

test('follow-up start, steer, and watchdog turns explicitly send empty additionalContext to clear prior references',()=>fixture(async(dir,adapter,http)=>{
  const src=(await ok(http('/threads',{cwd:dir}))).thread.id,target=(await ok(http('/threads',{cwd:dir}))).thread.id,route='/threads/'+target+'/turns';
  await adapter.call('mock/turn',{threadId:src,turnId:'src',items:[{id:'m1',type:'agentMessage',text:'prior session note'}]});
  const sent:{method:string;params:Obj}[]=[];
  const native=adapter.call.bind(adapter);
  adapter.call=async(method,params={})=>{
    if(method==='turn/start'||method==='turn/steer')sent.push({method,params:structuredClone(params)});
    return native(method,params);
  };
  const {turn}=await ok(http(route,{text:'hold-tool',attachments:[],references:[{kind:'session',sourceThreadId:src}],clientMessageId:'with-ref'}));
  assert.ok((sent.at(-1)!.params.additionalContext as Obj)['viewer:references']);
  // Steering without references explicitly sends {} rather than omitting additionalContext.
  await ok(http(route,{text:'plain steer',attachments:[],delivery:'steer',expectedTurnId:turn.id}));
  assert.equal(sent.at(-1)!.method,'turn/steer');
  assert.deepEqual(sent.at(-1)!.params.additionalContext,{});
  await native('mock/release',{threadId:target,turnId:turn.id});
  for(let i=0;i<60;i++){
    const state=(await ok(http('/threads/'+target))).thread as Thread;
    if(state.status?.type==='idle')break;
    await new Promise(r=>setTimeout(r,25));
  }
  // A subsequent plain turn explicitly sends {} so Codex 0.175+ clears prior references.
  await ok(http(route,{text:'plain follow-up',attachments:[]}));
  assert.equal(sent.at(-1)!.method,'turn/start');
  assert.deepEqual(sent.at(-1)!.params.additionalContext,{});
  for(let i=0;i<60;i++){
    const state=(await ok(http('/threads/'+target))).thread as Thread;
    if(state.status?.type==='idle')break;
    await new Promise(r=>setTimeout(r,25));
  }
  // A scheduled Watchdog turn on the same thread also clears foreground references with {}.
  const created=await ok(http('/watchdogs',{threadId:target,name:'clear-check',prompt:'check status',intervalMinutes:60}));
  const beforeWatchdog=sent.length;
  await ok(http('/watchdogs/'+created.watchdog.id,{revision:created.watchdog.revision,action:'run_now'}));
  for(let i=0;i<80&&sent.length===beforeWatchdog;i++)await new Promise(r=>setTimeout(r,25));
  assert.equal(sent.length,beforeWatchdog+1);
  assert.equal(sent.at(-1)!.method,'turn/start');
  assert.deepEqual(sent.at(-1)!.params.additionalContext,{});
}));
