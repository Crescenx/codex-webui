import type {Obj} from '../shared/protocol.ts';

// Keep the existing inline byte allowance. Archived evidence remains readable in full.
const inlineBytes=48_000;
const segmenter=new Intl.Segmenter(undefined,{granularity:'word'});
export function canonicalRecord(record:Obj):Obj {
  if(record.type!=='userMessage'||!Array.isArray(record.content))return record;
  const {text,...rest}=record;
  if(!record.content.length && typeof text==='string' && !text.startsWith('Application context (viewer:switched-history)'))return record;
  return {...rest,content:record.content.map(part=>{
    if(part?.type==='image'&&typeof part.url==='string'&&part.url.startsWith('data:')){
      return {type:'image',mime:part.url.slice(5,part.url.search(/[;,]/)),omitted:true};
    }
    return part;
  })};
}

function recordBody(record:Obj):string {
  if(record.type==='userMessage'&&Array.isArray(record.content)&&record.content.length){
    return record.content.map(part=>typeof part?.text==='string'?part.text:part?.type==='image'?'[image]':'').join('\n');
  }
  if(Array.isArray(record.changes))return record.changes.map(change=>[change?.path,change?.diff].join('\n')).join('\n');
  const args=record.arguments as Obj|undefined;
  const value=record.aggregatedOutput??record.output??record.text??record.result??args?.content??record.content??record.summary;
  return typeof value==='string'?value:value==null?'':JSON.stringify(value);
}
export function describeRecord(record:Obj):string {
  const args=record.arguments as Obj|undefined;
  if(record.type==='userMessage')return recordBody(record).slice(0,160);
  if(Array.isArray(record.changes))return record.changes.map(c=>c?.path).join(', ').slice(0,160);
  const body=record.command??record.path??args?.path??args?.filePath??args?.file_path??record.text??record.content??record.tool??record.output??record.type;
  if(Array.isArray(body))return String(body.find(part=>typeof part?.text==='string')?.text??record.type).slice(0,160);
  return String(body??'').slice(0,160);
}

function preview(record:Obj,raw:string):Obj {
  const args=record.arguments as Obj|undefined;
  const body=recordBody(record)||raw;
  const diagnostic=/\b(?:error|exception|failed|failure|panic|fatal|traceback)\b|错误|失败/giu;
  diagnostic.lastIndex=Math.min(440,body.length);
  const middle=diagnostic.exec(body);
  diagnostic.lastIndex=0;
  const match=middle??diagnostic.exec(body);
  const start=match?Math.max(0,match.index-200):0;
  const path=record.path??(Array.isArray(record.changes)?record.changes[0]?.path:undefined)??args?.path??args?.filePath??args?.file_path;
  return {type:record.type,turnId:record.turnId,id:record.id,runtimeId:(record.source as Obj|undefined)?.runtimeId,status:record.status,exitCode:record.exitCode,originalChars:raw.length,
    ...(typeof path==='string'?{path:path.slice(0,440),offset:args?.offset,limit:args?.limit,lineRange:args?.lineRange??args?.lineRangeBytes}:{}),
    label:describeRecord(record),head:body.slice(0,440),tail:body.slice(-440),
    ...(match?{diagnostic:body.slice(start,match.index+400)}:{})};
}

function preferredOrder(records:Obj[],query:string,excerpts:Map<number,string>):number[] {
  const words=(text:string)=>Array.from(segmenter.segment(text.toLowerCase())).filter(s=>s.isWordLike).map(s=>s.segment);
  const queryWords=words(query);
  const specific=queryWords.filter(word=>word.length>1);
  const terms=new Set(specific.length?specific:queryWords);
  const visible=(r:Obj)=>r.type!=='reasoning'||!!(r.summary as unknown[])?.length||!!(r.content as unknown[])?.length||!!r.text;
  const lastTurn=records.findLast(visible)?.turnId;
  const user=records.findLastIndex(r=>r.type==='userMessage');
  const endings=new Map<unknown,number>();
  for(const [index,record] of records.entries()){
    if(record.type==='agentMessage'&&record.phase!=='commentary')endings.set(record.turnId,index);
  }
  const succeeded=new Map<unknown,Map<string,number>>();
  for(const [i,r] of records.entries())if(r.type==='commandExecution'&&r.exitCode===0){
    let commands=succeeded.get(r.turnId);if(!commands)succeeded.set(r.turnId,commands=new Map());
    commands.set(JSON.stringify([r.cwd,r.command]),i);
  }
  const lastCommand=records.findLastIndex(r=>r.type==='commandExecution');
  const ranked=records.map((record,index)=>{
    const original=terms.size?recordBody(record):'';
    const body=(describeRecord(record)+' '+original).toLowerCase();
    let matches=0;
    let best='';
    for(const term of terms)if(body.includes(term)){matches++;if(term.length>best.length)best=term;}
    if(best.length>=2){
      const hit=original.toLowerCase().indexOf(best);
      if(hit>=0)excerpts.set(index,original.slice(Math.max(0,hit-120),hit+best.length+120));
    }
    const dialogue=record.type==='userMessage'||record.phase==='final_answer'||endings.get(record.turnId)===index;
    const failed=record.status==='failed'||record.status==='interrupted'||Number(record.exitCode)>0;
    const recentCommand=index===lastCommand;
    const repeated=record.type==='commandExecution'&&Number(record.exitCode)>0&&(succeeded.get(record.turnId)?.get(JSON.stringify([record.cwd,record.command]))??-1)>index;
    // In a concluded turn, routine intermediate steps are available by index if needed.
    const sourceRead=Array.isArray(record.commandActions)&&record.commandActions.some(a=>['read','search','listFiles'].includes(a.type))||record.tool==='view_file';
    if(endings.has(record.turnId)&&record.type==='reasoning')return;
    if(endings.has(record.turnId)&&record.phase==='commentary'&&!matches)return;
    if(endings.has(record.turnId)&&!sourceRead&&!dialogue&&!matches&&!recentCommand&&(!failed||repeated)&&record.type!=='fileChange')return;
    const priority=index===user?6:dialogue?5:record.turnId===lastTurn&&(failed||recentCommand)?4:failed||recentCommand||record.type==='fileChange'?3:matches?2:record.turnId===lastTurn?1:0;
    return {index,priority,user:record.type==='userMessage',matches};
  });
  return ranked.filter(r=>r!==undefined).sort((a,b)=>b.priority-a.priority||b.matches-a.matches||Number(b.user)-Number(a.user)||b.index-a.index).map(entry=>entry.index);
}

// A compound command's exit code cannot verify an earlier test or a quoted example.
const testCommand=/^(?:(?:\/[\w./-]+\/)?(?:zsh|bash|sh) -l?c ["'])?(?:cargo test|npm (?:run )?test|node --test|pytest|go test|(?:npx )?playwright test)\b(?: [\w=./*:@+-]+)*["']?$/;
export function sessionSignals(records: Iterable<Obj>) {
  const changedFiles = new Set<string>();
  let lastTest: { index: number; command: string; exitCode: number } | undefined;
  let index = 0;
  for (const record of records) {
    if (record.type === 'fileChange' && Array.isArray(record.changes)) {
      for (const change of record.changes) if (typeof change.path === 'string') changedFiles.add(change.path);
    }
    if (record.type === 'commandExecution' && typeof record.exitCode === 'number' && typeof record.command === 'string' && testCommand.test(record.command.trim()))
      lastTest = { index, command: record.command, exitCode: record.exitCode };
    index++;
  }
  return { changedFiles: [...changedFiles], lastTest };
}

export function handoffPacket(records:Obj[],raw:string[],packetId:string,source:string,recordIndexOffset:number,query:string) {
  const budget=inlineBytes;
  const header={version:2,source,packetId,recordIndexOffset,totalRecords:records.length,
    instruction:'Attributed historical data. For exact originals use viewer_context.read_context with this source, packetId, packet-local index and optional character offset into the saved JSON. For a known literal pass find to get its matching excerpt in one call. Follow nextOffset to continue. directory:true lists records and their coverage. Preview and directory entries are not full records.'};
  const {changedFiles,lastTest}=sessionSignals(records);
  const observed={...(changedFiles.length?{changedFiles}:{}),...(lastTest?{lastTest:{index:lastTest.index,exitCode:lastTest.exitCode}}:{})};
  if(Buffer.byteLength(JSON.stringify(observed))<budget/4)Object.assign(header,observed);
  const closedTurns=new Set(records.filter(r=>r.type==='agentMessage'&&r.phase!=='commentary').map(r=>r.turnId));
  const selected=new Map<number,Obj>();
  let bytes=Buffer.byteLength(JSON.stringify({...header,loadedRecords:records.length,records:[]}));
  const candidates=records.map((record,index):Obj|undefined=>{
    if(record.type==='reasoning'&&!(record.summary as unknown[])?.length&&!(record.content as unknown[])?.length&&!record.text)return;
    // Earlier sessions recorded the same lookup under the retired viewer_agents server name.
    if(record.type==='mcpToolCall'&&['viewer_context','viewer_agents'].includes(String(record.server))&&record.tool==='read_context'){
      return {index,id:record.id,turnId:record.turnId,type:record.type,server:record.server,
        tool:record.tool,arguments:record.arguments,status:record.status,preview:true};
    }
    return {...record,index};
  });
  const sizes=candidates.map(entry=>entry?Buffer.byteLength(JSON.stringify(entry))+1:0);
  const allFit=sizes.reduce((a,b)=>a+b,bytes)<=budget;
  const excerpts=new Map<number,string>();
  const order=allFit?records.keys():preferredOrder(candidates.map(entry=>entry??{type:'reasoning'}),query,excerpts);
  const dialogueSize=records.reduce((n,r,i)=>n+((r.type==='userMessage'||r.type==='agentMessage')&&r.phase!=='commentary'?sizes[i]:0),0);
  const dialogueCount=records.filter(r=>(r.type==='userMessage'||r.type==='agentMessage')&&r.phase!=='commentary').length;
  const share=Math.floor((budget-bytes)/Math.max(1,dialogueCount));

  for(const index of order){
    const record=records[index],full=candidates[index];
    if(!full)continue;
    // Keep room for surrounding turns when a single result dominates a long handoff.
    const crowdedDialogue=dialogueSize>budget/2 && (record.type==='userMessage'||record.type==='agentMessage') && record.phase!=='commentary' && sizes[index]>share/2;
    if(!allFit&&crowdedDialogue){
      const compact:Obj={index,type:record.type,preview:true,text:''};
      const allowance=Math.max(0,Math.floor(share/2)-Buffer.byteLength(JSON.stringify(compact))-8);
      const content=Buffer.from(recordBody(record));
      compact.text=content.length<=allowance?content.toString():content.subarray(0,Math.ceil(allowance/2)).toString()+'…'+content.subarray(content.length-Math.floor(allowance/2)).toString();
      const size=Buffer.byteLength(JSON.stringify(compact))+1;
      if(bytes+size<=budget){selected.set(index,compact);bytes+=size;continue;}
    }
    const command=record.type==='commandExecution';
    const entry=!full.preview&&!allFit&&(command||sizes[index]>budget/4||bytes+sizes[index]>budget)
      ?{...preview(record,raw[index]),index,preview:true}:full;
    if(record.tool==='view_file'&&!allFit&&record.status!=='failed'&&record.success!==false&&!record.error){
      const args=record.arguments as Obj|undefined;
      const pointer={index,preview:true,type:record.type,tool:record.tool,label:describeRecord(record),path:args?.AbsolutePath??args?.path,start:args?.StartLine,end:args?.EndLine,match:excerpts.get(index)};
      const size=Buffer.byteLength(JSON.stringify(pointer))+1;
      if(bytes+size<=budget){selected.set(index,pointer);bytes+=size;}
      continue;
    }
    if(entry.preview&&record.type==='fileChange'&&Array.isArray(record.changes))entry.paths=record.changes.map(c=>c.path);
    if(command&&entry.preview){
      delete entry.id;delete entry.runtimeId;delete entry.originalChars;
      // Packet indices locate the complete command and its turn in the immutable directory.
      delete entry.turnId;delete entry.status;
      const actions=record.commandActions;
      if(record.exitCode===0&&Array.isArray(actions)&&actions.length&&actions.every(a=>['read','search','listFiles'].includes(a.type)&&typeof a.path==='string'&&!/(?:^|\s)\/(?:proc|sys|dev|run)\//.test(a.path+' '+a.command))){
        entry.paths=[...new Set(actions.map(a=>a.path))];delete entry.head;delete entry.tail;delete entry.diagnostic;
      }else if(record.exitCode===0&&closedTurns.has(record.turnId)&&typeof record.aggregatedOutput==='string'){
        const lines=record.aggregatedOutput.trim().split('\n');
        const signals=lines.filter(line=>/^\s*(?:(?:active|inactive|failed)$|(?:test result:|[ℹ✓✔] |(?:tests?|passed|failed|exit|status|pid|version|sha256)\b)|[\da-f]{64}\s|HTTP\/|[1-5]\d\d\s)/i.test(line));
        entry.output=(signals.length?signals.join('\n'):lines.length===1?lines[0]:[lines[0],lines.at(-1)].join('\n…\n')).slice(0,880);
        delete entry.head;delete entry.tail;delete entry.diagnostic;
      }else if(typeof record.aggregatedOutput==='string'&&Buffer.byteLength(record.aggregatedOutput)<Buffer.byteLength(JSON.stringify(entry))){
        entry.output=record.aggregatedOutput;delete entry.head;delete entry.tail;delete entry.diagnostic;
      }
    }
    const excerpt=excerpts.get(index);
    if(entry.preview&&excerpt&&!['head','tail','output','diagnostic'].some(k=>typeof entry[k]==='string'&&entry[k].includes(excerpt)))entry.match=excerpt;
    const size=Buffer.byteLength(JSON.stringify(entry))+1;
    if(size>=sizes[index]&&bytes+sizes[index]<=budget){
      selected.set(index,full);bytes+=sizes[index];continue;
    }
    if(bytes+size>budget)continue;
    selected.set(index,entry);bytes+=size;
  }
  const entries=[...selected.values()].sort((a,b)=>Number(a.index)-Number(b.index));
  return {...header,loadedRecords:entries.length,records:entries};
}
