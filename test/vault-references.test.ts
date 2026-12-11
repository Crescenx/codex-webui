import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { serve } from '../server/main.ts';
import { AppServer } from '../server/adapter.ts';
import { VaultAssistant } from '../server/vault.ts';

test('plugin and browser share cross-project references within authorized roots',async()=>{
  const dir=await mkdtemp('/tmp/vault-references-'),a=dir+'/a',b=dir+'/b';await mkdir(a);await mkdir(b);
  const adapter=new AppServer({command:process.execPath,args:[path.resolve('test/fake-codex.ts')]});
  const app=await serve({roots:[dir],dataDir:dir+'/data',runtimeDir:dir+'/run',port:0,adapter});
  try{
    const vaults=new VaultAssistant(dir+'/data');
    const token='fixture-vault-token';vaults.db.prepare('INSERT INTO vaults VALUES(?,?,?,?,?)').run('a','A',a,'D:\\fixture-a',createHash('sha256').update(token).digest('hex'));
    vaults.db.prepare('INSERT INTO vaults VALUES(?,?,?,?,?)').run('b','B',b,'D:\\fixture-b','unused');vaults.close();
    const cookie=(await fetch(app.launchUrl,{redirect:'manual'})).headers.get('set-cookie')!.split(';')[0];
    const req=(p:string,body?:unknown,plugin=true)=>fetch(app.origin+'/api'+p,{method:body===undefined?'GET':'POST',headers:{'Content-Type':'application/json',...(plugin?{Authorization:'Bearer '+token}:{Cookie:cookie,Origin:app.origin})},body:body===undefined?undefined:JSON.stringify(body)});
    const create=async(cwd:string,plugin=true)=>(await(await req('/threads',{cwd},plugin)).json()).thread.id;
    const source=await create(a),target=await create(a),outside=await create(b,false);
    await adapter.call('mock/turn',{threadId:source,turnId:'src',items:[{id:'message',type:'agentMessage',text:'same-vault record'}]});
    await adapter.call('mock/turn',{threadId:outside,turnId:'src',items:[{id:'message',type:'agentMessage',text:'other-vault private'}]});
    const search=await req('/threads/search?q=record&cwd='+encodeURIComponent(a));
    assert.equal(search.status,200);
    const send=async(target:string,sourceThreadId:string,clientMessageId:string,plugin=true)=>req(`/threads/${target}/turns`,{
      text:'inspect source',attachments:[],references:[{kind:'session',sourceThreadId}],clientMessageId,
    },plugin);
    assert.equal((await send(outside,source,'project-send',false)).status,200);
    const read=(threadId:string,sourceId:string)=>adapter.call('mock/context',{threadId,name:'session_read',arguments:{threadId:sourceId}});
    assert.match(JSON.stringify(await read(outside,source)),/same-vault record/);
    assert.match(JSON.stringify(await read(target,outside)),/other-vault private/);
    const state=new VaultAssistant(dir+'/data');state.bind(source,'b');state.close();
    assert.match(JSON.stringify(await read(target,source)),/same-vault record/,'origin metadata does not change reference authorization');
    const hidden=(await adapter.call('thread/start',{cwd:'/etc'})).thread as {id:string};
    assert.equal((await send(target,hidden.id,'outside-root')).status,403);
    await assert.rejects(read(target,hidden.id),/未在 --root/);
    assert.equal((await send(target,outside,'vault-send')).status,200);
    const turn=await adapter.call('thread/read',{threadId:target,includeTurns:true});
    assert.match(JSON.stringify(turn),/viewer:references/);
    const {thread}=await (await req('/threads/'+target)).json();
    assert.equal(thread.turnReferences[0].messageId,'vault-send');
    assert.equal(thread.turnReferences[0].references[0].sourceThreadId,outside);
    assert.equal((await req('/threads/'+target)).status,200,'old plugin reads are unchanged');
    for(let i=0;i<60;i++){
      const state=(await (await req('/threads/'+target)).json()).thread;
      if(state.status?.type==='idle')break;
      await new Promise(r=>setTimeout(r,25));
    }
    const startContexts:Record<string,unknown>[]=[];
    const native=adapter.call.bind(adapter);
    adapter.call=async(method,params={})=>{
      if(method==='turn/start')startContexts.push(structuredClone(params.additionalContext as Record<string,unknown>));
      return native(method,params);
    };
    assert.equal((await req(`/threads/${target}/turns`,{text:'plain vault follow-up',attachments:[]})).status,200);
    assert.deepEqual(Object.keys(startContexts.at(-1)!),['vault:environment']);
    for(let i=0;i<60;i++){
      const state=(await (await req('/threads/'+target)).json()).thread;
      if(state.status?.type==='idle')break;
      await new Promise(r=>setTimeout(r,25));
    }
    const created=await (await req('/watchdogs',{threadId:target,name:'vault-wd',prompt:'check vault',intervalMinutes:60},false)).json();
    const before=startContexts.length;
    assert.equal((await req(`/watchdogs/${created.watchdog.id}`,{revision:created.watchdog.revision,action:'run_now'},false)).status,200);
    for(let i=0;i<80&&startContexts.length===before;i++)await new Promise(r=>setTimeout(r,25));
    assert.equal(startContexts.length,before+1);
    assert.deepEqual(Object.keys(startContexts.at(-1)!),['vault:environment']);
  }finally{await app.stop();await rm(dir,{recursive:true,force:true});}
});
