import {AppServer} from './adapter.ts';
import {imageMime} from './security.ts';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {object,string} from '../shared/protocol.ts';
import type {Obj} from '../shared/protocol.ts';
import {runtimeCapabilities, runtimeForModel, runtimeForThread} from '../shared/runtime.ts';
import type {RuntimeId, RuntimeState} from '../shared/runtime.ts';

type LaunchOptions = Parameters<AppServer['configureLaunch']>[0];

const threadPrefix='agy:', modelPrefix='antigravity/', cursorPrefix='viewer-runtimes:';
export const antigravityNativeThreadId=(id:string)=>id.startsWith(threadPrefix)?id.slice(threadPrefix.length):id;
const bareThread=(id:unknown)=>typeof id==='string'?antigravityNativeThreadId(id):id;
const bareModel=(model:unknown)=>typeof model==='string'&&model.startsWith(modelPrefix)?model.slice(modelPrefix.length):model;

function antigravityQuotaBuckets(params:Obj) {
  const buckets = {...object(params.rateLimitsByLimitId || {})};
  const primary = object(params.rateLimits || {});
  if (typeof primary.limitId === 'string') buckets[primary.limitId] = primary;
  return Object.fromEntries(Object.entries(buckets).filter(([id]) => id === 'antigravity-google' || id === 'antigravity-external'));
}

/** Both providers speak app-server. Only identifiers and transport ownership differ here. */
export class RuntimeServers extends AppServer {
  private peers?: {
    attach(side:RuntimeId, method:string, params:Obj):Promise<Obj>;
    descendants(side:RuntimeId,id:string):{side:RuntimeId;parentSide:RuntimeId;parentId:string;thread:Obj}[];
    archived?(side:RuntimeId,id:string):Promise<void>;
    isChild?(side:RuntimeId,id:string):boolean;
    parentOf?(side:RuntimeId,id:string):{parentSide:RuntimeId;parentId:string;rootSide?:RuntimeId;rootId?:string;live?:boolean;role?:string|null;model?:string|null;task?:string;workflow?:boolean;state?:string;answer?:string|null;cwd?:string;rootCwd?:string;workspaceMode?:string}|undefined;
    hasActiveChildren?(side:RuntimeId,id:string):boolean;
    activeChildCount?(side:RuntimeId,id:string):number;
    pauseWake?(side:RuntimeId,id:string,paused:boolean):void;
    stopChildren?(side:RuntimeId,id:string):Promise<{stopped:number}>;
    settings(side:RuntimeId, params:Obj):void;
    offline(side:RuntimeId):void;
    event(side:RuntimeId, message:Obj):boolean;
    onChange?:(side:RuntimeId,threadId:string)=>void;
    close():Promise<void>;
  };
  async enablePeers(file:string, dataDir:string) {
    if (!this.google) return;
    const {ViewerPeers}=await import(file);
    this.peers=new ViewerPeers({codex:this.codex,antigravity:this.google},dataDir);
    if (this.peers) {
      this.peers.onChange=(side,threadId)=>{
        this.emit('notice',{method:'viewer/subagentsChanged',params:{threadId:side==='antigravity'?threadPrefix+threadId:threadId}});
      };
    }
  }
  get peerCollaboration(){return !!this.peers;}
  isSubagent(id:string){return this.peers?.isChild?.(runtimeForThread(id),String(bareThread(id)))??false;}
  subagentOwner(id:string):{rootThreadId:string;parentThreadId:string;role:string|null;model:string|null;runtimeId:RuntimeId;workflow:boolean;live:boolean;rootCwd?:string;workspaceMode?:string}|undefined {
    const runtime=runtimeForThread(id),info=this.peers?.parentOf?.(runtime,String(bareThread(id)));
    if(!info||!info.rootId||!info.rootSide)return undefined;
    const rootThreadId=info.rootSide==='antigravity'?threadPrefix+info.rootId:info.rootId;
    const parentThreadId=info.parentSide==='antigravity'?threadPrefix+info.parentId:info.parentId;
    const model=info.model&&runtime==='antigravity'&&!info.model.startsWith(modelPrefix)?modelPrefix+info.model:info.model;
    return {rootThreadId,parentThreadId,role:info.role??null,model:model??null,runtimeId:runtime,workflow:Boolean(info.workflow),live:Boolean(info.live),rootCwd:info.rootCwd||undefined,workspaceMode:info.workspaceMode||undefined};
  }
  hasActiveSubagents(id:string){return this.peers?.hasActiveChildren?.(runtimeForThread(id),String(bareThread(id)))??false;}
  pauseSubagentWake(id:string,paused:boolean){this.peers?.pauseWake?.(runtimeForThread(id),String(bareThread(id)),paused);}
  async stopSubagents(id:string){return this.peers?.stopChildren?.(runtimeForThread(id),String(bareThread(id)))??{stopped:0};}
  async closePeers(){await this.peers?.close();}
  private codex:AppServer;
  private google?:AppServer;
  private live=new Set<RuntimeId>();
  private usedGoogle=false;
  private requests=new Map<string,{runtime:RuntimeId;id:unknown}>();
  private requestSequence=0;
  private errors=new Map<RuntimeId,string>();
  private catalogReads=new Map<string,{promise:Promise<Obj>;timedOut:boolean}>();
  private lateCatalogResults=new Map<string,{result:Obj;expires:number}>();
  constructor(codex:AppServer,google?:AppServer){
    super();this.codex=codex;this.google=google;
    for(const [runtime,client] of [['codex',codex],['antigravity',google]] as const){
      if(!client)continue;
      client.on('online',()=>{this.live.add(runtime);this.errors.delete(runtime);if(runtime==='codex'){this.child=codex.child;this.emit('online');}else this.emit('runtimeOnline',runtime);});
      client.on('offline',()=>{this.peers?.offline(runtime);this.live.delete(runtime);for(const map of [this.catalogReads,this.lateCatalogResults])for(const key of map.keys())if(key.startsWith(`["${runtime}",`))map.delete(key);for(const [key,r] of this.requests)if(r.runtime===runtime)this.requests.delete(key);if(runtime==='codex'){this.child=undefined;this.emit('offline');}else this.emit('runtimeOffline',runtime);});
      client.on('protocolError',()=>this.emit('protocolError',runtime));
      client.on('notice',n=>{
        if(this.peers?.event(runtime,n))return;
        if(n.method==='native/event')return; // Raw diagnostics stay in the provider journal.
        const params=this.output(n.params,runtime);
        if(runtime==='antigravity'&&n.method==='account/rateLimits/updated'){
          const buckets=antigravityQuotaBuckets(params);
          params.rateLimitsByLimitId=buckets;
          if(!Object.keys(buckets).length)params.runtimeId=runtime;
          delete params.rateLimits;delete params.rateLimitResetCredits;
        }
        if(n.method==='serverRequest/resolved')for(const [key,r] of this.requests)if(r.runtime===runtime&&r.id===params.requestId){params.requestId=key;this.requests.delete(key);break;}
        this.emit('notice',{...n,params});
      });
      client.on('request',r=>{if(this.peers?.event(runtime,r))return;const id='runtime-request-'+(++this.requestSequence);this.requests.set(id,{runtime,id:r.id});this.emit('request',{...r,id,params:this.output(r.params,runtime)});});
    }
  }
  async imageInput(runtime:RuntimeId,file:{path:string;digest?:string;mime?:string}):Promise<Obj>{
    if(runtime==='codex')return {type:'localImage',path:file.path};
    if(this.google?.viewerImageRefs&&file.digest)return {type:'image',fileId:'viewer:'+file.digest};
    const bytes=await readFile(file.path);
    const mime=file.mime??imageMime(bytes);
    if(!mime)throw Error('无法识别附件图片格式');
    return {type:'image',url:'data:'+mime+';base64,'+bytes.toString('base64')};
  }
  async mediaInput(runtime: RuntimeId, file: { path: string; digest?: string; mime?: string }): Promise<Obj | null> {
    if (file.mime?.startsWith('image/')) return this.imageInput(runtime, file);
    const type = file.mime === 'application/pdf' ? 'pdf' : file.mime?.startsWith('audio/') ? 'audio' : undefined;
    if (!type || runtime !== 'antigravity' || !this.google?.mediaInputTypes.includes(type)) return null;
    if (this.google.viewerImageRefs && file.digest) return {type, fileId: 'viewer:' + file.digest};
    const bytes = await readFile(file.path);
    return {type, url: 'data:' + file.mime + ';base64,' + bytes.toString('base64')};
  }
  states():RuntimeState[]{return [{id:'codex',name:'Codex',available:true,online:this.live.has('codex'),error:this.errors.get('codex')},...(this.google?[{id:'antigravity' as const,name:'Antigravity',available:true,online:this.live.has('antigravity'),error:this.errors.get('antigravity')}]:[])];}
  available(runtime:RuntimeId){return runtime==='codex'||!!this.google;}
  override configureLaunch(options: LaunchOptions | ((runtime: RuntimeId) => LaunchOptions)) {
    this.codex.configureLaunch(typeof options === 'function' ? options('codex') : options);
    this.google?.configureLaunch(typeof options === 'function' ? options('antigravity') : options);
  }
  override async start(){await this.codex.start();this.child=this.codex.child;}
  private client(runtime:RuntimeId){if(runtime==='codex')return this.codex;if(!this.google)throw Object.assign(Error('Antigravity app-server 未配置'),{codexRejected:true});this.usedGoogle=true;return this.google;}
  private thread(raw:unknown):Obj{
    const t=object(raw);
    const parent=typeof t.source==='object'&&t.source?object(object(t.source).subAgent||{}).thread_spawn:undefined;
    const executionUncertain=object(t.status||{}).type==='systemError';
    return {...t,id:threadPrefix+String(t.id),nativeSessionId:t.id,runtimeId:'antigravity',capabilities:runtimeCapabilities('antigravity'),executionUncertain,
      ...(executionUncertain?{runtimeError:'Antigravity 已断开，上次执行结果未知。旧消息不会自动重发；请核对历史后确认恢复。'}:{}),...(typeof t.model==='string'?{model:modelPrefix+t.model}:{}),
      ...(parent && typeof object(parent).parent_thread_id==='string'?{parentThreadId:threadPrefix+object(parent).parent_thread_id}:{}),
      ...(Array.isArray(t.turns)?{turns:t.turns.map(v=>this.turn(v))}:{})};
  }
  private item(raw:unknown):Obj{
    const item=object(raw);
    if(item.type!=='collabAgentToolCall')return item;
    return {...item,
      ...(typeof item.senderThreadId==='string'?{senderThreadId:threadPrefix+item.senderThreadId}:{}),
      ...(Array.isArray(item.receiverThreadIds)?{receiverThreadIds:item.receiverThreadIds.map(id=>threadPrefix+id)}:{}),
      ...(item.agentsStates?{agentsStates:Object.fromEntries(Object.entries(object(item.agentsStates)).map(([id,state])=>[threadPrefix+id,state]))}:{})};
  }
  private turn(raw:unknown):Obj{
    const turn=object(raw), error=turn.error as Obj|undefined;
    const stop=turn.nativeStop as Obj|undefined, nativeError=stop?.error as Obj|undefined;
    const message=nativeError?.modelErrorMessage||nativeError?.shortError;
    return {...turn,
      ...(turn.status==='failed'&&!error?.message&&typeof message==='string'?{error:{...error,message}}:{}),
      ...(Array.isArray(turn.items)?{items:turn.items.map(i=>this.item(i))}:{})};
  }
  private decoratePeerChild(thread:Obj,runtime:RuntimeId):Obj{
    const info=this.peers?.parentOf?.(runtime,String(bareThread(thread.id)));
    if(!info)return thread;
    const parentThreadId=info.parentSide==='antigravity'?threadPrefix+info.parentId:info.parentId;
    const model=info.model?(runtime==='antigravity'&&!info.model.startsWith(modelPrefix)?modelPrefix+info.model:info.model):thread.model;
    return {
      ...thread,
      runtimeId:runtime,
      parentThreadId,
      readOnly:true,
      ...(info.workspaceMode==='branch'?{workspaceMode:'branch'}:{}),
      ...(info.role&&!thread.name?{name:info.role}:{}),
      ...(info.role?{agentRole:info.role}:{}),
      ...(model?{model}:{}),
      ...(info.task?{agentTask:info.task}:{}),
      ...(info.workflow?{agentWorkflow:true}:{}),
      ...(info.state&&!thread.agentState?{agentState:info.state}:{}),
    };
  }
  private output(raw:Obj,runtime:RuntimeId):Obj{
    if(runtime==='codex'){
      if(raw.thread&&typeof raw.thread==='object'){
        const decorated=this.decoratePeerChild(object(raw.thread),'codex');
        if(decorated!==raw.thread)return {...raw,thread:decorated};
      }
      return raw;
    }
    const result={...raw};
    if(typeof result.threadId==='string')result.threadId=threadPrefix+result.threadId;
    if(result.thread)result.thread=this.decoratePeerChild(this.thread(result.thread),'antigravity');
    if(result.turn)result.turn=this.turn(result.turn);
    if(result.item)result.item=this.item(result.item);
    if(result.goal&&typeof result.goal==='object')result.goal={...object(result.goal),threadId:threadPrefix+String(object(result.goal).threadId)};
    if(typeof result.model==='string')result.model=modelPrefix+result.model;
    if(result.threadSettings){const settings=object(result.threadSettings);result.threadSettings={...settings,...(typeof settings.model==='string'?{model:modelPrefix+settings.model}:{})};}
    return result;
  }
  private async routed(method:string,params:Obj,runtime:RuntimeId):Promise<Obj>{
    const client=this.client(runtime),p={...params};delete p.runtimeId;delete p.viewerIncludePeerChildren;
    if(runtime==='antigravity'){
      for(const key of ['threadId','ancestorThreadId'])if(key in p)p[key]=bareThread(p[key]);
      if('model' in p)p.model=bareModel(p.model);
      if(p.collaborationMode){const mode=object(p.collaborationMode),settings=object(mode.settings);p.collaborationMode={...mode,settings:{...settings,model:bareModel(settings.model)}};}
    }
    try {
      let result:Obj;
      if(this.peers && (method==='thread/start'||method==='thread/resume')) result=await this.peers.attach(runtime,method,p);
      else {
        if(method==='turn/start')this.peers?.settings(runtime,p);
        result=await client.call(method,p);
        if(method==='thread/settings/update')this.peers?.settings(runtime,p);
        if(method==='thread/archive' && this.peers){
          if(this.peers.archived)await this.peers.archived(runtime,String(p.threadId));
          // Older PeerBridge versions expose cleanup through the native notification handler.
          else this.peers.event(runtime,{method:'thread/archived',params:{threadId:p.threadId}});
        }
      }
      if(method==='thread/list' && !p.ancestorThreadId && params.viewerIncludePeerChildren!==true && this.peers?.isChild) {
        const keep=(rows:unknown[])=>rows.filter(raw=>!this.peers!.isChild!(runtime,String(bareThread(object(raw).id))));
        let filtered=keep(result.data as unknown[]||[]);
        let nextCursor=result.nextCursor;
        while(!filtered.length && nextCursor) {
          const more=await client.call(method,{...p,cursor:nextCursor});
          filtered=keep(more.data as unknown[]||[]);
          nextCursor=more.nextCursor;
        }
        result={...result,data:filtered,nextCursor};
      }
      this.errors.delete(runtime);
      const out=this.output(result,runtime);
      if(runtime==='antigravity'&&method==='thread/list')out.data=(result.data as unknown[]||[]).map(t=>this.decoratePeerChild(this.thread(t),'antigravity'));
      if(runtime==='antigravity'&&method==='thread/loaded/list')out.data=(result.data as string[]||[]).map(id=>threadPrefix+id);
      if(method==='thread/list' && typeof p.ancestorThreadId==='string' && !p.cursor && this.peers) {
        const native=out.data as Obj[];
        const indices=new Map<string,number>();
        for(const [index,row] of native.entries()){
          if(typeof row.id==='string' && !indices.has(row.id))indices.set(row.id,index);
        }
        for(const member of this.peers.descendants(runtime,p.ancestorThreadId)){
          const row=this.output({thread:member.thread},member.side).thread as Obj;
          const id=string(row.id),idx=indices.get(id);
          const entry={...row,runtimeId:member.side,readOnly:true,parentThreadId:member.parentSide==='antigravity'?threadPrefix+member.parentId:member.parentId};
          if(idx===undefined){indices.set(id,native.length);native.push(entry);}
          else native[idx]={...native[idx],...entry};
        }
      }
      return out;
    }catch(error){this.errors.set(runtime,error instanceof Error?error.message:String(error));throw error;}
  }
  private async catalogRead(method:string,params:Obj,runtime:RuntimeId):Promise<Obj>{
    const key=JSON.stringify([runtime,method,params]);
    const cached=this.lateCatalogResults.get(key);
    if(cached && cached.expires>Date.now())return cached.result;
    this.lateCatalogResults.delete(key);
    let pending=this.catalogReads.get(key);
    if(!pending){
      pending={promise:this.routed(method,params,runtime),timedOut:false};
      this.catalogReads.set(key,pending);
      const read=pending;
      void read.promise.then(result=>{
        if(this.catalogReads.get(key)!==read)return;
        this.catalogReads.delete(key);
        if(read.timedOut && ['model/list','account/rateLimits/read'].includes(method)){
          // Keep late successes for the refresh they announce, instead of starting another slow read.
          this.lateCatalogResults.set(key,{result,expires:Date.now()+60_000});
          this.emit('notice',{method:'viewer/catalogUpdated',params:{runtimeId:runtime,method}});
        }
      },()=>{if(this.catalogReads.get(key)===read)this.catalogReads.delete(key);});
    }
    const read=pending;
    // Session pages must reach the caller; discarding slow pages makes history inaccessible.
    if(method==='thread/list'||method==='thread/loaded/list')return read.promise;
    let timer:NodeJS.Timeout|undefined;
    try{
      return await Promise.race([read.promise,new Promise<Obj>((_,reject)=>{
        timer=setTimeout(()=>{read.timedOut=true;reject(Error(`${runtime} 响应过慢，已先返回其他后端的结果`));},2000);
      })]);
    }catch(error){this.errors.set(runtime,error instanceof Error?error.message:String(error));throw error;}
    finally{clearTimeout(timer);}
  }
  override async call(method:string,params:Obj={}):Promise<Obj>{
    if(method==='account/rateLimits/claimBankedReset'){
      try { return await this.routed(method,params,'antigravity'); }
      finally {
        // A refresh after a claim needs a quota snapshot taken after the mutation.
        const key=JSON.stringify(['antigravity','account/rateLimits/read',{}]);
        this.catalogReads.delete(key);
        this.lateCatalogResults.delete(key);
      }
    }
    if(method==='model/respond' && (params.runtimeId==='antigravity' || runtimeForModel(params.model)==='antigravity')){
      return this.routed(method,params,'antigravity');
    }
    if(method==='account/rateLimits/read'&&!params.runtimeId&&!params.threadId){
      if(!this.google)return this.routed(method,params,'codex');
      const [c,g]=await Promise.allSettled([this.catalogRead(method,params,'codex'),this.catalogRead(method,{},'antigravity')]);
      const codex=c.status==='fulfilled'?c.value:{},google=g.status==='fulfilled'?g.value:{};
      const runtimeErrors:Record<string,string>={};
      for(const [id,result] of [['codex',c],['antigravity',g]] as const)if(result.status==='rejected')runtimeErrors[id]=result.reason instanceof Error?result.reason.message:String(result.reason);
      const original=codex.rateLimitsByLimitId as Obj|null|undefined,primary=codex.rateLimits as Obj|undefined;
      // Only merge the provider-owned buckets; never replace Codex credits or limits.
      return {...codex,runtimeErrors,
        ...(Array.isArray(google.bankedResets)&&google.bankedResets.length?{bankedResets:google.bankedResets}:{}),
        rateLimitsByLimitId:{...(!original&&primary?{[String(primary.limitId||'codex')]:primary}:original||{}),
        ...antigravityQuotaBuckets(google)}};
    }
    if(method==='model/list'){
      const [c,g]=await Promise.allSettled([
        this.google?this.catalogRead(method,params,'codex'):this.routed(method,params,'codex'),
        this.google&&!params.cursor?this.catalogRead(method,{...params,cursor:null},'antigravity'):Promise.resolve({data:[]} as Obj),
      ]);
      if(c.status==='rejected'&&(!this.google||params.cursor||g.status==='rejected'))throw c.reason;
      const codex=c.status==='fulfilled'?c.value:{},runtimeErrors:Record<string,string>={};
      for(const [id,result] of [['codex',c],['antigravity',g]] as const)if(result.status==='rejected')runtimeErrors[id]=result.reason instanceof Error?result.reason.message:String(result.reason);
      const data=(codex.data as Obj[]||[]).map(m=>({...m,runtimeId:'codex',supportsServiceTier:true}));
      if(g.status==='fulfilled'){
        let page=g.value;
        do{
          data.push(...(page.data as Obj[]||[]).map(m=>({...m,id:modelPrefix+String(m.id||m.model),model:modelPrefix+String(m.model),displayName:'Antigravity · '+String(m.displayName||m.model),runtimeId:'antigravity',supportsServiceTier:false,goalsInPlan:runtimeCapabilities('antigravity').goalsInPlan,isDefault:false,supportedModes:['default','plan','commander','judge']})));
          if(!page.nextCursor||data.length>=1000)break;
          try{page=await this.catalogRead(method,{...params,cursor:page.nextCursor},'antigravity');}
          catch(error){runtimeErrors.antigravity=error instanceof Error?error.message:String(error);break;}
        }while(true);
      }
      return {...codex,data,runtimeErrors};
    }
    if(['thread/list','thread/loaded/list'].includes(method)&&!params.ancestorThreadId&&this.google){
      if(params.cursor&&!String(params.cursor).startsWith(cursorPrefix))throw Error('Invalid runtime page cursor');
      const page=params.cursor?JSON.parse(Buffer.from(String(params.cursor).slice(cursorPrefix.length),'base64url').toString()):{codex:null,antigravity:null};
      if(params.cursor&&!String(params.cursor).startsWith(cursorPrefix))throw Error('Invalid runtime page cursor');
      if(!page||typeof page!=='object'||!['codex','antigravity'].every(k=>page[k]===null||page[k]===false||typeof page[k]==='string'))throw Error('Invalid runtime page cursor');
      const all:unknown[]=[];const next:Record<string,unknown>={};const runtimeErrors:Record<string,string>={};
      await Promise.all((['codex','antigravity'] as const).map(async runtime=>{
        if(page[runtime]===false){next[runtime]=false;return;}
        try{const r=await this.catalogRead(method,{...params,cursor:page[runtime]},runtime);all.push(...r.data as unknown[]||[]);next[runtime]=r.nextCursor??false;}
        catch(error){next[runtime]=page[runtime];runtimeErrors[runtime]=error instanceof Error?error.message:String(error);}
      }));
      const cursor={codex:next.codex,antigravity:next.antigravity};
      if(method==='thread/list')all.sort((a,b)=>Number(object(b).updatedAt||0)-Number(object(a).updatedAt||0));
      return {data:all,runtimeErrors,nextCursor:Object.values(next).every(v=>v===false)?null:cursorPrefix+Buffer.from(JSON.stringify(cursor)).toString('base64url')};
    }
    const runtime=typeof params.threadId==='string'?runtimeForThread(params.threadId):typeof params.ancestorThreadId==='string'?runtimeForThread(params.ancestorThreadId):params.runtimeId==='antigravity'?'antigravity':runtimeForModel(params.model);
    const model=params.collaborationMode?object(object(params.collaborationMode).settings).model:params.model;
    if(typeof params.threadId==='string'&&typeof model==='string'&&runtimeForModel(model)!==runtime)throw Object.assign(Error('切换后端需要先选择会话绑定'),{codexRejected:true});
    return this.routed(method,params,runtime);
  }
  override respond(id:unknown,result:Obj){const request=this.requests.get(String(id));if(!request)throw Error('Unknown native approval');this.requests.delete(String(id));this.client(request.runtime).respond(request.id,result);}
  override unsupported(id:unknown){const request=this.requests.get(String(id));if(!request)return;this.requests.delete(String(id));this.client(request.runtime).unsupported(request.id);}
  override fork(runtime:RuntimeId='codex'){return this.client(runtime).fork();}
  override async restart(){await Promise.all([this.codex.restart(),...(this.usedGoogle&&this.google?[this.google.restart()]:[])]);this.child=this.codex.child;}
  override stop(){void this.peers?.close();this.codex.stop();this.google?.stop();this.requests.clear();}
}

// Short read-only tasks own their worker, tool policy and native cleanup.
export async function withToolFreeThread<T>(parent:AppServer,target:{model?:string;runtime?:RuntimeId},instructions:{baseInstructions:string;developerInstructions:string},timeoutMs:number,
  run:(worker:AppServer,threadId:string,turnOptions:Obj)=>Promise<T>):Promise<T>{
  const {model}=target;
  const runtime=target.runtime??runtimeForModel(model);
  const google=runtime==='antigravity';
  const worker=parent.fork(runtime);
  const stop = () => worker.stop();
  parent.on('offline', stop);
  const timer = setTimeout(stop, timeoutMs);
  let cwd: string | undefined;
  try {
    cwd = await mkdtemp(path.join(os.tmpdir(), 'codex-viewer-title-'));
    if (google) worker.configureLaunch({env:{AGY_APP_SERVER_HOME:path.join(cwd,'state')}});
    // A fresh worker needs the catalog to resolve UI model groups to native variants.
    if (google) await worker.call('model/list', {});
    const config = google ? {} : object((await worker.call('config/read', { cwd })).config);
    const overrides: Obj = {
      'features.shell_tool': false, 'features.unified_exec': false, 'features.apps': false,
      'features.multi_agent': false, 'features.multi_agent_v2': false, 'features.memories': false, 'web_search': 'disabled',
      'project_doc_max_bytes': 0,
    };
    for (const group of ['mcp_servers', 'plugins']) {
      for (const key of Object.keys(object(config[group] || {}))) overrides[`${group}.${key}.enabled`] = false;
    }
    worker.on('request', m => worker.unsupported(m.id));
    const started = await worker.call('thread/start', {
      cwd, model: google ? bareModel(model) : model, ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only',
      config: google ? {tools_disabled:true,mcp_servers:{}} : overrides, selectedCapabilityRoots: [],
      ...(google ? {budget:{maxModelCalls:2,maxTotalTokens:8000,scope:"BUDGET_SCOPE_LIFETIME"}} : {}),
      ...instructions,
    });
    const threadId=string(object(started.thread).id);
    const result=await run(worker,threadId,google?{}:{effort:'low'});
    if(google)await worker.call('thread/unload',{threadId});
    return result;
  } finally {
    clearTimeout(timer); parent.off('offline', stop);
    const child = worker.child;
    worker.stop();
    if (google && child && child.exitCode === null && child.signalCode === null) {
      await new Promise<void>(resolve => {
        const kill = setTimeout(() => child.kill('SIGKILL'), 8000);
        child.once('close', () => {clearTimeout(kill);resolve();});
      });
    }
    if (cwd) await rm(cwd, { recursive: true, force: true });
  }
}
