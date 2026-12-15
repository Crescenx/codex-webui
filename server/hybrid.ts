import { canonicalRecord, describeRecord, handoffPacket } from './handoff.ts';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { chmodSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { HttpError } from './security.ts';
import { publicValue } from '../shared/references.ts';
import { runtimeOf, runtimeCapabilities, runtimeForModel } from '../shared/runtime.ts';
import type { RuntimeId } from '../shared/runtime.ts';
import type { HandoffRecord, HybridInfo, ManagedAgent } from '../shared/hybrid.ts';
import type { Item, Notice, Obj, Settings, Thread, Turn } from '../shared/protocol.ts';
import { object } from '../shared/protocol.ts';

export { attachmentPrefix } from "../shared/references.ts";

type Binding={runtimeId:RuntimeId;sessionId:string;cursor:number};
// `agent` marks a retired Viewer-managed child. Those records are history only.
type Conversation={id:string;active:string;nextSettings?:Settings;bindings:Binding[];snapshot:Thread;handoffs:HandoffRecord[];agent?:ManagedAgent;inherited:Obj[];uncertain?:boolean;archived?:boolean;pendingContext?:{sessionId:string;text?:string;start?:number;cursor:number;goalReceipt?:string;attempt?:{id:string;carriedImages?:boolean;unknown?:boolean}}};
type Receipt={id:string;owner:string;kind:string;state:'accepted'|'running'|'completed'|'failed'|'unknown';fingerprint:string;result?:Obj;error?:string;nativeId?:string;createdAt:number};
export type HybridHooks={
  load:(id:string,open?:boolean)=>Promise<Thread>;
  history?:(id:string)=>Promise<Thread>;
  confirmed?:(id:string)=>void;
  injectionPresent?:(id:string,text:string,receipt:string)=>Promise<boolean>;
  create:(runtime:RuntimeId,cwd:string,settings?:Settings)=>Promise<Thread>;
  recover:(id:string,input?:{outcome?:'completed'|'cancelled'|'failed';evidence?:string;terminationEvidence?:string})=>Promise<void>;
  ready:(id:string)=>boolean;
  authorize:(cwd:string)=>Promise<string>;
};
const copy=<T>(v:T):T=>structuredClone(v);
const fingerprint=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const isIdle=(t:Thread)=>t.status?.type!=='active'&&!t.turns?.some(v=>v.status==='inProgress')&&!t.executionUncertain;
const supportedBinding=(b:Binding|undefined)=>b?.runtimeId==='codex'||b?.runtimeId==='antigravity'&&b.sessionId.startsWith('agy:');
const missingNativeSession=(error:unknown)=>{
  if(!(error instanceof Error)||error instanceof HttpError)return false;
  const rejected=(error as Error&Obj).codexRejected===true||(error as Error&Obj).nativeRejected===true;
  return rejected&&/thread not (?:found|loaded)|session not found|conversation not found|no rollout found for thread id|thread .+ is not materialized yet|rollout at .+ is empty$/is.test(error.message);
};
const hasNativeItems=(c:Conversation,sessionId:string)=>
  (c.snapshot.turns||[]).some(turn=>turn.items.some(item=>(item.source as Obj|undefined)?.nativeSessionId===sessionId));
const key=(v:unknown)=>{if(typeof v!=='string'||!/^[\w-]{1,128}$/.test(v))throw new HttpError(400,'需要稳定的 operationId');return v;};

/** Logical conversations across runtimes; native threads and tools retain their identities. */
export class HybridSessions extends EventEmitter {
  private db:DatabaseSync;
  private records=new Map<string,Conversation>();
  private owners=new Map<string,string>();
  private locks=new Map<string,string>();
  private dirty=new Set<string>();
  private dirtyTurns=new Map<string,Map<string,{turn:Turn;position:number;items:Map<string,{item:Item;position:number}>}>>();
  private savedContext=new Set<string>();
  private checkpoint?:NodeJS.Timeout;
  private ticking=false;
  private acknowledgedTurns=new WeakMap<object,Turn>();
  private historyChecks=new Map<string,number>();
  private historyReads=new Map<string,Promise<void>>();
  private closed=false;
  private hooks:HybridHooks;
  constructor(file:string,hooks:HybridHooks){
    super();this.hooks=hooks;
    this.db=new DatabaseSync(file);chmodSync(file,0o600);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS conversations(id TEXT PRIMARY KEY,data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS actions(owner TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(owner,id));');
    this.db.exec('CREATE TABLE IF NOT EXISTS conversation_turns(owner TEXT, id TEXT, position INTEGER, data TEXT NOT NULL, PRIMARY KEY(owner,id)); CREATE TABLE IF NOT EXISTS conversation_items(owner TEXT, turn_id TEXT, id TEXT, position INTEGER, data TEXT NOT NULL, PRIMARY KEY(owner,turn_id,id)); CREATE TABLE IF NOT EXISTS conversation_context(owner TEXT PRIMARY KEY,data TEXT NOT NULL);');
    this.db.exec('CREATE TABLE IF NOT EXISTS handoff_blobs(hash TEXT PRIMARY KEY,data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS handoff_records(owner TEXT,source TEXT,packet TEXT,idx INTEGER,hash TEXT NOT NULL,label TEXT NOT NULL,kind TEXT NOT NULL,PRIMARY KEY(owner,source,packet,idx));');
    this.db.exec('CREATE TABLE IF NOT EXISTS attachment_grants(owner TEXT,upload TEXT,PRIMARY KEY(owner,upload)); CREATE INDEX IF NOT EXISTS attachment_grants_upload ON attachment_grants(upload)');
    for(const row of this.db.prepare('SELECT data FROM conversations').all()){
      const c=JSON.parse(String(row.data)) as Conversation;this.records.set(c.id,c);
      if(!c.snapshot.turns){
        c.snapshot.turns=this.db.prepare('SELECT data,id FROM conversation_turns WHERE owner=? ORDER BY position').all(c.id).map(row=>({...JSON.parse(String(row.data)),items:this.db.prepare('SELECT data FROM conversation_items WHERE owner=? AND turn_id=? ORDER BY position').all(c.id,String(row.id)).map(item=>JSON.parse(String(item.data)))}));
      }
      if(!c.inherited){c.inherited=JSON.parse(String(this.db.prepare('SELECT data FROM conversation_context WHERE owner=?').get(c.id)?.data||'[]'));this.savedContext.add(c.id);}
      for(const b of c.bindings)this.owners.set(b.sessionId,c.id);
      if(!this.supported(c))continue; // Retain retired runtime records without executing or rewriting them.
      if(c.agent)continue; // Retired Viewer-managed children are read-only history.
      if(c.pendingContext?.attempt)c.pendingContext.attempt.unknown=true;
      if(c.snapshot.turns?.some(t=>t.status==='inProgress')){c.uncertain=true;for(const t of c.snapshot.turns)if(t.status==='inProgress')t.status='failed';}
      for(const h of c.handoffs)if(h.state==='preparing'){h.state='unknown';c.uncertain=true;}
      for(const turn of c.snapshot.turns)this.changedTurn(c,turn);
      this.save(c,true);
    }
    for(const row of this.db.prepare('SELECT data FROM actions').all()){
      const r=JSON.parse(String(row.data)) as Receipt;
      const owner=this.records.get(this.logical(r.owner));if(owner&&!this.supported(owner))continue;
      // Receipts of retired agent operations are history; they never mark a conversation uncertain.
      if(owner?.agent||['spawn','apply','send_input','resume_agent','interrupt_agent','close_agent','child-result'].includes(r.kind))continue;
      if(r.state==='accepted'||r.state==='running'){r.state='unknown';r.error='服务已重启，操作未自动重放';this.saveReceipt(r);const c=this.records.get(this.logical(r.nativeId||r.owner));if(c){c.uncertain=true;this.save(c,true);}}
      const pending=owner?.pendingContext;
      if(r.kind==='context-delivery'&&pending?.text&&r.nativeId===pending.sessionId
        && (pending.goalReceipt===r.id || r.id.startsWith('context-'+fingerprint({id:r.nativeId,text:pending.text})+'-'))){
        if(r.state==='unknown'){pending.goalReceipt=r.id;owner!.uncertain=true;this.save(owner!,true);}
        if(r.state==='completed')this.contextDelivered(pending.sessionId,pending.text);
        if(r.state==='failed'&&pending.goalReceipt===r.id){delete pending.goalReceipt;this.save(owner!,true);}
      }

    }
  }
  private supported(c:Conversation){return supportedBinding(c.bindings.find(b=>b.sessionId===c.active));}
  logical(id:string){return this.owners.get(id)||id;}
  native(id:string){return this.records.get(this.logical(id))?.active||id;}
  grantAttachment(id:string,upload:string){this.db.prepare('INSERT OR IGNORE INTO attachment_grants VALUES(?,?)').run(this.logical(id),upload);}
  referencesUpload(upload:string){return !!this.db.prepare('SELECT 1 FROM attachment_grants WHERE upload=? LIMIT 1').get(upload);}
  hasAttachment(id:string,upload:string){return !!this.db.prepare('SELECT 1 FROM attachment_grants WHERE owner=? AND upload=?').get(this.logical(id),upload);}
  pendingContext(id:string,query=''){
    const c=this.records.get(this.logical(id)),pending=c?.pendingContext;
    if(!c||!pending||pending.sessionId!==id)return;
    if(pending.text===undefined){
      const start=pending.start??0;
      pending.text=this.pack(c,this.recordsFor(c,start,pending.cursor),'conversation',start,query);
      this.save(c,true);
    }
    return pending.text;
  }
  private latestImages(c:Conversation,start:number,end:number,selected?:Set<string>):Obj[]{
    if(selected?.size===0)return [];
    const forwarded=new Set(selected?[]:c.handoffs.map(h=>h.imageReceipt).filter(Boolean));
    const turns=c.snapshot.turns??[];
    let position=turns.reduce((total,turn)=>total+turn.items.length,0);
    for(let i=turns.length-1;i>=0&&position>start;i--){
      const items=turns[i].items;
      position-=items.length;
      for(let j=Math.min(items.length,end-position)-1;j>=Math.max(0,start-position);j--){
        const item=items[j];
        if(item.type!=='userMessage'||(selected&&!selected.has(item.id))||(typeof item.clientId==='string'&&forwarded.has(item.clientId))||!Array.isArray(item.content))continue;
        const images=item.content.filter(p=>p.type==='localImage'||p.type==='image');
        if(images.length)return images;
      }
    }
    return [];
  }
  referencedImages(id:string):Obj[]{
    const c=this.records.get(this.logical(id)),pending=c?.pendingContext;
    if(!c||!pending||pending.sessionId!==id)return [];
    return this.latestImages(c,pending.start??0,pending.cursor);
  }
  contextDelivered(id:string,text:string|undefined){
    const c=this.records.get(this.logical(id));if(!text||!c?.pendingContext||c.pendingContext.sessionId!==id||c.pendingContext.text!==text)return;
    const packet=JSON.parse(text),handoff=c.handoffs.at(-1);
    if(handoff){
      if(c.pendingContext.attempt?.carriedImages)handoff.imageReceipt=c.pendingContext.attempt.id;
      handoff.deliveredRecords=packet.loadedRecords;
      if(packet.version===2){
        const preview=packet.records.filter((r:Obj)=>r.preview===true).length;
        handoff.coverage={packetId:packet.packetId,full:packet.loadedRecords-preview,preview,directory:packet.totalRecords-packet.loadedRecords};
      }
    }
    c.bindings.find(b=>b.sessionId===id)!.cursor=c.pendingContext.cursor;delete c.pendingContext;this.save(c,true);
  }
  async startWithContext(id:string,params:Obj,send:(params:Obj)=>Promise<Obj>,carriedImages=false){
    const c=this.records.get(this.logical(id)),pending=c?.pendingContext;
    if(!c||!pending||pending.sessionId!==id)return send(params);
    if(pending.attempt||pending.goalReceipt||this.uncertain(id))throw new HttpError(409,'交接提交尚未确认，请先核对原生会话');
    const input=Array.isArray(params.input)?params.input as Obj[]:[];
    const query=input.map(part=>typeof part.text==='string'?part.text:'').join(' ');
    const text=this.pendingContext(id,query)!;
    const requestId=String(params.clientUserMessageId??randomUUID());
    pending.attempt={id:requestId,...(carriedImages?{carriedImages:true}:{})};this.save(c,true);
    try{
      const response=await send({...params,clientUserMessageId:requestId,
        additionalContext:{...object(params.additionalContext??{}),'viewer:switched-history':{kind:'application',value:text}}});
      this.contextDelivered(id,text);return response;
    }catch(error){
      const observed=this.acknowledgedTurns.get(pending);
      if(observed)return {turn:copy(observed)};
      if(error instanceof HttpError||(error as Obj)?.codexRejected||(error as Obj)?.nativeRejected){
        delete pending.attempt;
      }else if(pending.attempt){pending.attempt.unknown=true;}
      this.save(c,true);
      throw error;
    }
  }
  async deliverPendingContext(id:string,deliver:(text:string,receipt:string)=>Promise<void>,query=''){
    const text=this.pendingContext(id,query);if(!text)return;
    if(this.get(id).pendingContext?.attempt)throw new HttpError(409,'交接提交尚未确认');
    const c=this.get(id),pending=c.pendingContext!;
    if(pending.goalReceipt)throw new HttpError(409,'历史交付结果尚未确认，请先核对原生会话');
    const prefix='context-'+fingerprint({id,text,handoff:c.handoffs.at(-1)?.id});
    const attempt=this.operations(id).filter(r=>r.id.startsWith(prefix+'-')&&r.state==='failed').length;
    const receipt=await this.operation(id,prefix+'-'+attempt,'context-delivery',{id,text},async r=>{
      pending.goalReceipt=r.id;this.save(c,true);
      r.state='running';r.nativeId=id;this.saveReceipt(r);
      try{await deliver(text,r.id);}
      catch(error){
        if((error as Obj)?.codexRejected||(error as Obj)?.nativeRejected){
          r.state='failed';delete pending.goalReceipt;this.saveReceipt(r);this.save(c,true);throw error;
        }
        if(!await this.hooks.injectionPresent?.(id,text,r.id).catch(()=>false))throw error;
      }
      // Record acknowledgement before advancing the history cursor.
      r.state='completed';r.result={threadId:id};this.saveReceipt(r);
      this.contextDelivered(id,text);
      return r.result;
    });
    if(receipt.state!=='completed')throw new HttpError(409,'历史交付结果尚未确认，Goal 未启动；请先核对会话状态');
    this.contextDelivered(id,text);
  }
  has(id:string){return this.records.has(this.logical(id));}
  managed(id:string){return this.records.get(this.logical(id))?.agent;}
  bindings(id:string){return this.records.get(this.logical(id))?.bindings.filter(supportedBinding).map(v=>v.sessionId)||[id];}
  isInactive(id:string){const c=this.records.get(this.logical(id));return !!c&&(c.active!==id||this.locks.has(c.id)||this.uncertain(id)||!!c.archived);}
  get busy(){return !!this.locks.size||this.ticking;}
  locked(id:string){return this.locks.has(this.logical(id));}
  lockMessage(id:string){
    const action=this.locks.get(this.logical(id));
    const labels:Record<string,string>={'model-switch':'切换模型','context-delivery':'提交交接上下文',recover:'恢复会话'};
    return '正在'+(labels[action||'']||'处理协作操作')+'，请稍后重试';
  }
  uncertain(id:string){const c=this.records.get(this.logical(id));return !!(c?.uncertain||c?.pendingContext?.attempt?.unknown);}
  private get(id:string){const c=this.records.get(this.logical(id));if(!c||c.archived)throw new HttpError(404,'协作会话不存在');if(!this.supported(c))throw new HttpError(410,'此会话所属运行时已移除，历史数据仍保留');return c;}
  private async ensure(id:string){
    if(this.has(id))return this.get(id);
    const t=await this.hooks.load(id,true);await this.hooks.authorize(t.cwd);
    const {turns,...metadata}=t;
    const c:Conversation={id:t.id,active:t.id,bindings:[{runtimeId:runtimeOf(t),sessionId:t.id,cursor:0}],snapshot:{...copy(metadata),runtimeId:runtimeOf(t),turns:[]},handoffs:[],inherited:[]};
    this.records.set(c.id,c);this.owners.set(t.id,c.id);this.observe(t);this.save(c,true);return c;
  }
  private publicId(c:Conversation,native:string,id:string){return native===c.id?id:native+'::'+id;}
  nativeTurn(native:string,id:unknown){if(typeof id!=='string')return id;const prefix=native+'::';return id.startsWith(prefix)?id.slice(prefix.length):id;}
  private item(c:Conversation,native:string,item:Item):Item {
    let displayed=copy(item);
    if(item.type==='functionCallOutput'&&item.namespace==='viewer_agents'&&item.name==='agent_result'&&typeof item.output==='string'){
      try{
        const envelope=JSON.parse(item.output),receipt=this.operations(c.id).find(r=>r.kind==='child-result'&&r.id===envelope.operationId);
        if(receipt&&JSON.stringify(receipt.result?.results)===JSON.stringify(envelope.results)){
          const results=envelope.results as Obj[];
          displayed={...displayed,type:'collabAgentToolCall',tool:'agentResult',status:'completed',senderThreadId:c.id,
            receiverThreadIds:results.map(r=>r.agentId),prompt:results.map(r=>`${r.task}\n${r.answer}`).join('\n\n'),
            agentsStates:Object.fromEntries(results.map(r=>[String(r.agentId),{status:r.state,message:r.answer}]))};
        }
      }catch{}
    }
    return {...displayed,id:this.publicId(c,native,item.id),source:{...(typeof item.source==='object'?item.source:{}),runtimeId:c.bindings.find(b=>b.sessionId===native)?.runtimeId,nativeSessionId:native,nativeItemId:item.id}};
  }
  private turn(c:Conversation,native:string,t:Turn):Turn{const {items,...metadata}=t;return {...copy(metadata),id:this.publicId(c,native,t.id),items:items.map(i=>this.item(c,native,i))};}
  private changedTurn(c:Conversation,turn:Turn,items=turn.items){
    let turns=this.dirtyTurns.get(c.id);if(!turns)this.dirtyTurns.set(c.id,turns=new Map());
    let change=turns.get(turn.id);if(!change)turns.set(turn.id,change={turn,position:c.snapshot.turns!.indexOf(turn),items:new Map()});
    for(const item of items)change.items.set(item.id,{item,position:turn.items.indexOf(item)});
  }
  observe(t:Thread,terminal=false,notice?:Notice){
    const c=this.records.get(this.logical(t.id));if(!c||c.archived||c.agent||!this.supported(c))return;
    const turns=c.snapshot.turns??=[];
    const turnId=notice?.params.turnId||(notice?.params.turn as Turn|undefined)?.id;
    const sourceTurns=notice&&notice.method!=='thread/started'?(turnId?t.turns?.filter(v=>v.id===turnId)||[]:[]):t.turns||[];
    for(const raw of sourceTurns){
      const id=this.publicId(c,t.id,raw.id),previous=turns.find(v=>v.id===id);
      const itemId=notice?.params.itemId||(notice?.params.item as Item|undefined)?.id;
      const sourceItems=previous&&itemId?raw.items.filter(v=>v.id===itemId):raw.items;
      const {items:ignored,...metadata}=raw;
      const incoming={...copy(metadata),id,items:sourceItems.map(i=>this.item(c,t.id,i))};
      if(previous){
        for(const item of incoming.items){const index=previous.items.findIndex(v=>v.id===item.id);if(index<0)previous.items.push(item);else previous.items[index]={...previous.items[index],...item};}
        Object.assign(previous,metadata,{id,retryMessage:raw.retryMessage});this.changedTurn(c,previous,sourceItems.map(item=>previous.items.find(v=>v.id===this.publicId(c,t.id,item.id))!));
      }else{turns.push(incoming);this.changedTurn(c,incoming);}
    }
    if(t.id===c.active){
      const switched=c.snapshot.runtimeId!==c.bindings.find(b=>b.sessionId===t.id)!.runtimeId;
      const reset=switched?{contextManagement:undefined,goal:null,goalError:undefined,configOptions:undefined,settings:undefined,tokenUsage:undefined,approvalsReviewer:undefined,runtimeError:undefined,executionUncertain:false}:{};
      const {id,turns:ignored,...rawMetadata}=t;const metadata=copy(rawMetadata);c.snapshot={...c.snapshot,...reset,...metadata,updatedAt:Math.max(c.snapshot.updatedAt||0,metadata.updatedAt||0),goalError:metadata.goalError,name:c.snapshot.name??metadata.name,preview:c.snapshot.preview||metadata.preview,id:c.id,turns};
      c.snapshot.runtimeId=c.bindings.find(b=>b.sessionId===t.id)!.runtimeId;
      c.snapshot.capabilities=runtimeCapabilities(c.snapshot.runtimeId);
    }
    const pending=c.pendingContext,attempt=pending?.attempt;
    if(pending?.sessionId===t.id&&attempt){
      const seen=sourceTurns.find(turn=>turn.items.some(item=>item.type==='userMessage'&&item.clientId===attempt.id));
      if(seen){this.acknowledgedTurns.set(pending,seen);this.contextDelivered(t.id,pending.text);if(attempt.unknown){this.hooks.confirmed?.(t.id);this.emit('changed',c.id);}}
    }
    if(terminal && t.id===c.active && t.turns?.length && t.turns.at(-1)!.status!=='inProgress'){
      if(t.executionUncertain)c.uncertain=true;
      this.save(c,true);this.emit('changed',c.id);return;
    }
    this.save(c,terminal);
  }
  view(t:Thread,history=true):Thread {
    const c=this.records.get(this.logical(t.id));
    if(!c)return {...t,...(t.parentThreadId?{parentThreadId:this.logical(t.parentThreadId)}:{})};
    const hybrid:HybridInfo={activeSessionId:c.active,bindings:c.bindings.map(({cursor,...b})=>b),handoffs:copy(c.handoffs),locked:this.locks.has(c.id),...(c.uncertain&&c.pendingContext?.goalReceipt?{unknownGoalDelivery:true}:{}),...(c.agent?{agent:copy(c.agent)}:{})};
    const snapshot=copy(history?c.snapshot:{...c.snapshot,turns:undefined});
    if(snapshot.goal?.threadId===c.active)snapshot.goal.threadId=c.id;
    return {...snapshot,nextSettings:c.nextSettings?copy(c.nextSettings):undefined,id:c.id,hybrid,parentThreadId:c.agent?.parentId||c.snapshot.parentThreadId,agentNickname:c.agent?c.snapshot.name||c.agent.task.slice(0,40):c.snapshot.agentNickname,executionUncertain:this.uncertain(c.id)||!!c.snapshot.executionUncertain,...(this.uncertain(c.id)?{runtimeError:'协作操作结果未知，未自动重发；请核对记录后恢复'}:{}),capabilities:{...runtimeCapabilities(runtimeOf(c.snapshot)),...c.snapshot.capabilities},...(c.agent?{agentState:c.agent.state,readOnly:true}:{})};
  }
  contextSource(id:string):Thread { return this.get(id).snapshot; }
  cached(id:string,history=true){const c=this.get(id);return this.view(c.snapshot,history);}
  rename(id:string,name:string){const c=this.get(id);c.snapshot.name=name;this.save(c,true);this.emit('changed',c.id);}
  visible(t:Thread){const c=this.records.get(this.logical(t.id));return !c||this.supported(c)&&!c.archived&&t.id===c.active;}
  list(){return [...this.records.values()].filter(c=>this.supported(c)&&!c.archived).map(c=>this.view(c.snapshot,false));}
  children(id:string,history=true){const root=this.logical(id),out:Thread[]=[];const visit=(parent:string)=>{for(const c of this.records.values())if(this.supported(c)&&!c.archived&&c.agent?.parentId===parent){out.push(this.view(c.snapshot,history));visit(c.id);}};visit(root);return out;}
  event(n:Notice):Notice|null {
    const native=typeof n.params.threadId==='string'?n.params.threadId:undefined;
    if(!native)return n;
    const c=this.records.get(this.logical(native));if(!c)return n;if(!this.supported(c))return null;
    if(n.method==='viewer/referencesChanged'||n.method==='viewer/threadArchived'||n.method==='viewer/subagentsChanged')return {method:n.method,params:{...n.params,threadId:c.id}};
    if(native!==c.active)return null;
    const p:Obj={...n.params,threadId:c.id};
    if(p.goal && object(p.goal).threadId===native)p.goal={...object(p.goal),threadId:c.id};
    if(typeof p.turnId==='string')p.turnId=this.publicId(c,native,p.turnId);
    if(typeof p.itemId==='string')p.itemId=this.publicId(c,native,p.itemId);
    if(p.turn&&typeof p.turn==='object')p.turn=this.turn(c,native,p.turn as Turn);
    if(p.item&&typeof p.item==='object')p.item=this.item(c,native,p.item as Item);
    return {method:n.method,params:p};
  }
  private save(c:Conversation,immediate=false){this.dirty.add(c.id);if(immediate)this.flush();else this.checkpoint??=setTimeout(()=>this.flush(),200);}
  private flush(){
    clearTimeout(this.checkpoint);this.checkpoint=undefined;if(this.closed||!this.dirty.size)return;
    this.db.exec('BEGIN IMMEDIATE');
    try{
      for(const id of this.dirty){
        const c=this.records.get(id)!;const {snapshot,inherited,...metadata}=c;const {turns,...thread}=snapshot;
        this.db.prepare('INSERT OR REPLACE INTO conversations VALUES(?,?)').run(id,JSON.stringify({...metadata,snapshot:thread}));
        if(!this.savedContext.has(id))this.db.prepare('INSERT OR REPLACE INTO conversation_context VALUES(?,?)').run(id,JSON.stringify(inherited));
        for(const [turnId,change] of this.dirtyTurns.get(id)||[]){
          const {items,...turn}=change.turn;
          this.db.prepare('INSERT OR REPLACE INTO conversation_turns VALUES(?,?,?,?)').run(id,turnId,change.position,JSON.stringify(turn));
          for(const [itemId,value] of change.items)this.db.prepare('INSERT OR REPLACE INTO conversation_items VALUES(?,?,?,?,?)').run(id,turnId,itemId,value.position,JSON.stringify(value.item));
        }
      }
      this.db.exec('COMMIT');
      for(const id of this.dirty)this.savedContext.add(id);
      this.dirty.clear();this.dirtyTurns.clear();
    }catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  private saveReceipt(r:Receipt){this.db.prepare('INSERT OR REPLACE INTO actions VALUES(?,?,?)').run(r.owner,r.id,JSON.stringify(r));}
  operations(id:string){return this.db.prepare('SELECT data FROM actions WHERE owner=? ORDER BY rowid').all(this.logical(id)).map(r=>JSON.parse(String(r.data)) as Receipt);}
  private async operation(owner:string,id:unknown,kind:string,input:unknown,work:(r:Receipt)=>Promise<Obj>){
    owner=this.logical(owner);const operationId=key(id),digest=fingerprint({kind,input});
    const previous=this.operations(owner).find(r=>r.id===operationId);
    if(previous){
      if(previous.fingerprint!==digest)throw new HttpError(409,'同一操作 ID 已用于不同内容');
      if(previous.state==='failed')throw new HttpError(409,previous.error||'此操作此前失败');
      return copy(previous);
    }
    if(this.locks.has(owner))throw new HttpError(409,this.lockMessage(owner));
    if(this.uncertain(owner))throw new HttpError(409,'请先核对未知执行并恢复会话');
    const r:Receipt={id:operationId,owner,kind,fingerprint:digest,state:'accepted',createdAt:Date.now()};
    this.saveReceipt(r);this.locks.set(owner,kind);this.emit('changed',owner);
    try{r.result=await work(r);if(r.state==='accepted')r.state='completed';this.saveReceipt(r);return copy(r);}
    catch(error){r.error=error instanceof Error?error.message:String(error);r.state=r.state==='running'?'unknown':'failed';this.saveReceipt(r);if(r.state==='unknown'){const c=this.records.get(this.logical(r.nativeId||owner));if(c){c.uncertain=true;this.save(c,true);}}throw error;}
    finally{this.locks.delete(owner);this.emit('changed',owner);}
  }
  private recordsFor(c:Conversation,start=0,end=Infinity):Obj[]{
    const records:Obj[]=[];let position=0;
    for(const turn of c.snapshot.turns||[]){
      if(position>=end)break;
      for(const item of turn.items.slice(Math.max(0,start-position),Math.max(0,end-position))){
        records.push(canonicalRecord(publicValue({turnId:turn.id,status:turn.status,...item}) as Obj));
      }
      position+=turn.items.length;
    }
    return records;
  }
  private pack(c:Conversation,records:Obj[],source:'conversation'|'inherited',start=0,query=''){
    records=records.map(canonicalRecord);
    const raw=records.map(record=>JSON.stringify(record));
    const hashes=raw.map(value=>createHash('sha256').update(value).digest('hex'));
    const packetId=fingerprint([6,source,start,hashes,query]);
    const packet=handoffPacket(records,raw,packetId,source,start,query);
    const modes=new Map(packet.records.map(entry=>[entry.index,entry.preview?'preview':'full']));
    const blob=this.db.prepare('INSERT OR IGNORE INTO handoff_blobs VALUES(?,?)');
    const row=this.db.prepare('INSERT OR IGNORE INTO handoff_records VALUES(?,?,?,?,?,?,?)');
    this.db.exec('BEGIN');
    try{
      for(let i=0;i<records.length;i++){
        blob.run(hashes[i],raw[i]);
        row.run(c.id,source,packetId,i,hashes[i],describeRecord(records[i]),String(modes.get(i)??'directory'));
      }
      this.db.exec('COMMIT');
    }catch(error){this.db.exec('ROLLBACK');throw error;}
    return JSON.stringify(packet);
  }

  nextSettings(id:string){return this.records.get(this.logical(id))?.nextSettings;}
  async deferSelection(id:string,settings:Settings){
    const c=await this.ensure(id);
    if(this.locked(id)||this.uncertain(id)||c.active!==id||!this.hooks.ready(id)||!isIdle(c.snapshot))throw new HttpError(409,'会话状态已变化，请重新选择');
    if(c.agent||c.snapshot.goal?.status==='active'||c.pendingContext?.attempt||c.pendingContext?.goalReceipt)return false;
    if(runtimeOf(c.snapshot)===runtimeForModel(settings.model)){
      if(!c.nextSettings)return false;
      delete c.nextSettings;
    }else c.nextSettings=copy(settings);
    this.save(c,true);this.emit('changed',c.id);return true;
  }
  async selectModel(id:string,settings:Settings,configure?:(target:Thread)=>Promise<void>):Promise<Thread>{
    const c=await this.ensure(id),target=runtimeForModel(settings.model);
    const current=await this.hooks.load(c.active,true);
    if(runtimeOf(current)===target){
      if(c.nextSettings){delete c.nextSettings;this.save(c,true);this.emit('changed',c.id);}
      return current;
    }
    if(c.pendingContext?.attempt){
      const history=this.hooks.history?await this.hooks.history(c.active).catch(()=>undefined):current;
      if(history)this.observe(history);
    }
    if(c.pendingContext?.attempt)throw new HttpError(409,'交接提交尚未确认');
    if(!isIdle(current)||!this.hooks.ready(current.id))throw new HttpError(409,'请先结束当前执行再切换模型后端');
    if(current.goal?.status==='active')throw new HttpError(409,'请先暂停 Goal 再切换模型后端');
    let selected:Thread|undefined;
    await this.operation(c.id,randomUUID(),'model-switch',{settings},async()=>{
      if(c.active!==current.id || !this.hooks.ready(current.id))throw new HttpError(409,'会话执行状态已变化');
      this.observe(current);const count=(c.snapshot.turns||[]).reduce((n,t)=>n+t.items.length,0),from=c.bindings.find(b=>b.sessionId===c.active)!;
      const previous=c.bindings.find(b=>b.runtimeId===target&&supportedBinding(b));
      let binding=previous,reused=false;
      if(previous){
        try{selected=await this.hooks.load(previous.sessionId,true);reused=true;}
        catch(error){
          if(previous.cursor!==0||hasNativeItems(c,previous.sessionId)||!missingNativeSession(error))throw error;
          selected=await this.hooks.create(target,current.cwd,settings);binding=undefined;reused=false;
        }
      }else selected=await this.hooks.create(target,current.cwd,settings);
      if(!isIdle(selected))throw new HttpError(409,'目标模型会话仍在执行');
      if(configure)await configure(selected);
      // A switch without a send must not claim that pending context was delivered.
      if(c.pendingContext?.sessionId!==from.sessionId)from.cursor=count;
      if(!binding){
        binding={runtimeId:target,sessionId:selected.id,cursor:0};
        if(previous){
          const index=c.bindings.indexOf(previous);if(index>=0)c.bindings[index]=binding;else c.bindings.push(binding);
          if(previous.sessionId!==c.id)this.owners.delete(previous.sessionId);
        }else c.bindings.push(binding);
        this.owners.set(binding.sessionId,c.id);
      }
      const start=binding.cursor;
      delete c.nextSettings;c.active=binding.sessionId;
      c.pendingContext=count>start?{sessionId:c.active,start,cursor:count}:undefined;
      c.handoffs.push({id:randomUUID(),from:from.runtimeId,to:target,at:Date.now(),state:'accepted',deliveredRecords:0,availableRecords:Math.max(0,count-start)});
      this.observe(selected);this.save(c,true);
      return {threadId:c.id,sessionId:c.active,reused};
    });
    return selected!;
  }
  readContext(caller:string,args:Obj):Obj{
    if(this.isInactive(caller))throw new HttpError(409,'此执行者已交出主任务或状态待核对');
    const c=this.get(caller);
    const index=args.index??0,offset=args.offset??0;
    if(!Number.isSafeInteger(index)||Number(index)<0||!Number.isSafeInteger(offset)||Number(offset)<0)throw new HttpError(400,'无效记录位置');
    if((args.find!==undefined||args.directory===true)&&args.packetId===undefined)throw new HttpError(400,'查找和目录读取需要交接包 ID');
    if(args.packetId!==undefined){
      if(typeof args.packetId!=='string'||(args.source!=='inherited'&&args.source!=='conversation'))throw new HttpError(400,'无效交接记录引用');
      const scope=[c.id,args.source,args.packetId];
      if(args.find!==undefined&&args.index===undefined)throw new HttpError(400,'查找需要指定记录 index');
      if(args.directory===true){
        if(!this.db.prepare('SELECT 1 FROM handoff_records WHERE owner=? AND source=? AND packet=? LIMIT 1').get(...scope))throw new HttpError(404,'交接包不存在');
        const rows=this.db.prepare('SELECT idx AS "index",label,kind FROM handoff_records WHERE owner=? AND source=? AND packet=? AND idx>=? ORDER BY idx LIMIT 51').all(...scope,Number(index));
        return {records:rows.slice(0,50),...(rows.length>50?{nextIndex:rows[50].index}:{done:true})};
      }
      const row=this.db.prepare('SELECT data FROM handoff_records JOIN handoff_blobs USING(hash) WHERE owner=? AND source=? AND packet=? AND idx=?').get(...scope,Number(index));
      if(!row)throw new HttpError(404,'交接记录不存在');
      const text=String(row.data);
      if(args.find!==undefined){
        if(typeof args.find!=='string'||!args.find)throw new HttpError(400,'需要非空查找文字');
        const needle=JSON.stringify(args.find).slice(1,-1);
        const matchOffset=text.indexOf(needle,Number(offset));
        if(matchOffset<0)return {index,found:false,done:true};
        const start=Math.max(0,matchOffset-240),end=Math.min(text.length,matchOffset+480);
        return {index,found:true,matchOffset,offset:start,content:text.slice(start,end),totalChars:text.length,nextOffset:matchOffset+needle.length};
      }
      const next=Number(offset)+16000;
      return {index,offset,totalChars:text.length,content:text.slice(Number(offset),next),...(next<text.length?{nextOffset:next}:{done:true})};
    }
    const records=args.source==='inherited'?c.inherited.map(canonicalRecord):this.recordsFor(c);
    if(Number(index)>=records.length)return {total:records.length,done:true};
    const text=JSON.stringify(records[Number(index)]),content=text.slice(Number(offset),Number(offset)+16000);
    return {total:records.length,index,offset,content,...(Number(offset)+content.length<text.length?{nextOffset:Number(offset)+content.length}:{nextIndex:Number(index)+1})};
  }
  /** Reconcile unacknowledged handoff deliveries from native history; never resubmits them. */
  async tick(){
    if(this.closed||this.ticking)return;this.ticking=true;
    try{for(const c of this.records.values()){
      const pending=c.pendingContext;
      if(!pending?.attempt?.unknown||!this.hooks.history||c.archived||!this.supported(c)
        ||this.historyReads.has(c.id)||this.locks.has(c.id)||Date.now()<(this.historyChecks.get(c.id)??0))continue;
      // A disconnected runtime cannot hold up reconciliation for the other conversations.
      const read=this.hooks.history(c.active).then(t=>{
        if(!this.closed&&c.pendingContext===pending&&pending.attempt?.unknown)this.observe(t);
      }).catch(()=>{}).finally(()=>{
        this.historyReads.delete(c.id);
        if(c.pendingContext?.attempt?.unknown)this.historyChecks.set(c.id,Date.now()+5000);
        else this.historyChecks.delete(c.id);
      });
      this.historyReads.set(c.id,read);
    }}finally{this.ticking=false;}
  }
  async recover(id:string,input?:{outcome?:'completed'|'cancelled'|'failed';evidence?:string;terminationEvidence?:string;goalDelivery?:'received'|'missing'}){
    const c=this.get(id),pending=c.pendingContext;
    if(this.locks.has(c.id))throw new HttpError(409,'协作操作正在运行');
    this.locks.set(c.id,'recover');
    try{
      let delivery=input?.goalDelivery;
      if(pending?.goalReceipt&&pending.text){
        if(await this.hooks.injectionPresent?.(c.active,pending.text,pending.goalReceipt).catch(()=>false))delivery='received';
        if(delivery!=='received'&&delivery!=='missing')throw new HttpError(409,'请先核对 Goal 历史已送达还是未送达');
      }
      await this.hooks.recover(c.active,input);this.observe(await this.hooks.load(c.active,true));
      if(pending?.goalReceipt){
        const receipt=this.operations(id).find(r=>r.id===pending.goalReceipt);
        if(!receipt)throw new HttpError(409,'缺少交接回执');
        receipt.state=delivery==='received'?'completed':'failed';
        receipt.result={threadId:c.active,reviewedDelivery:delivery};this.saveReceipt(receipt);
        delete pending.goalReceipt;
        if(receipt.state==='completed')this.contextDelivered(c.active,pending.text);
      }
      if(c.pendingContext?.attempt)delete c.pendingContext.attempt;
      c.uncertain=false;this.save(c,true);
    }finally{this.locks.delete(c.id);this.emit('changed',c.id);}
    return this.view(c.snapshot);
  }
  archive(id:string){const c=this.get(id);if(this.locks.has(c.id)||this.uncertain(c.id)||this.children(c.id,false).some(t=>t.agentState==='running'))throw new HttpError(409,'请先结束并核对子任务');c.archived=true;this.save(c,true);}
  offline(runtimeId:RuntimeId){for(const c of this.records.values())if(c.bindings.find(b=>b.sessionId===c.active)?.runtimeId===runtimeId&&!isIdle(c.snapshot)){c.uncertain=true;if(c.agent)c.agent.state='unknown';this.save(c,true);this.emit('changed',c.id);}}
  async stop(){this.closed=true;clearTimeout(this.checkpoint);while(this.ticking)await new Promise(resolve=>setTimeout(resolve,20));await Promise.all(this.historyReads.values());this.closed=false;this.flush();this.closed=true;this.db.close();}
}
