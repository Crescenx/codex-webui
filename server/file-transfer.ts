import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import path from 'node:path';
import { HttpError } from './security.ts';
import type { HostPeer } from '../shared/hosts.ts';
import type { FileTransfer, SendFileRequest } from '../shared/file-transfer.ts';

// Only this fixed program and base64 metadata enter the remote shell. Paths remain JSON data.
// Keep a published file linked to its temporary inode until the completed receipt is durable:
// a status query can then identify a publication interrupted between link() and receipt commit.
export const transferReceiver = String.raw`
import{open,mkdir,readFile,realpath,rename,unlink,link,stat,chmod}from'node:fs/promises';
import{constants,createReadStream}from'node:fs';import{createHash,randomUUID}from'node:crypto';import path from'node:path';import os from'node:os';
const m=JSON.parse(Buffer.from(process.argv[1],'base64url').toString()),out=v=>console.log(JSON.stringify(v));
const inside=(r,p)=>{const x=path.relative(r,p);return !x||!x.startsWith('../')&&x!=='..'&&!path.isAbsolute(x)};
let receipt,file,temporary,handle,dirHandle;
const save=async v=>{const t=file+'.'+randomUUID()+'.tmp',h=await open(t,'wx',0o600);try{await h.writeFile(JSON.stringify(v));await h.sync()}finally{await h.close()}await rename(t,file);const d=await open(path.dirname(file),'r');try{await d.sync()}finally{await d.close()}receipt=v};
try{
 if(!/^[a-f0-9-]{36}$/i.test(m.operationId)||!/^\w[\w-]*$/.test(m.sourceHostId)||!/^\w[\w-]*$/.test(m.destinationHostId)||!['send','status'].includes(m.action))throw Error('Invalid transfer identity');
 const c=JSON.parse(await readFile(path.join(m.runtimeDir,'peer.json'),'utf8'));
 if(c.id!==m.destinationHostId||c.protocolVersion!==1||c.origin!=='http://127.0.0.1:'+m.port||!/^[-\w]{43}$/.test(c.token))throw Error('目标机器身份不匹配');
 const api=async suffix=>{const r=await fetch(c.origin+suffix,{headers:{authorization:'Bearer '+c.token},signal:AbortSignal.timeout(10_000)});if(!r.ok)throw Error('目标目录授权检查失败 ('+r.status+')');return r.json()};
 const identity=await api('/api/host');if(identity.id!==m.destinationHostId||identity.protocolVersion!==1)throw Error('目标机器身份不匹配');
 const privateDir=path.join(process.env.XDG_STATE_HOME||path.join(os.homedir(),'.local/state'),'codex-viewer/file-transfers');
 await mkdir(privateDir,{recursive:true,mode:0o700});await chmod(privateDir,0o700);file=path.join(privateDir,m.sourceHostId+'-'+m.operationId+'.json');
 try{receipt=JSON.parse(await readFile(file,'utf8'))}catch(e){if(e.code!=='ENOENT')throw e}
 if(receipt&&receipt.fingerprint!==m.fingerprint)throw Error('传输标识已用于另一文件或目录');
 if(receipt&&receipt.stage==='publishing'){
   try{const a=await stat(receipt.temporary),b=await stat(receipt.destinationPath);if(a.dev===b.dev&&a.ino===b.ino&&b.size===receipt.size){const h=createHash('sha256');for await(const chunk of createReadStream(receipt.temporary))h.update(chunk);if(h.digest('hex')===receipt.sha256){await save({...receipt,stage:'completed'});await unlink(receipt.temporary).catch(()=>{})}}}catch{}
 }
 if(m.action==='status'||receipt){out({type:'receipt',receipt:receipt||null});process.exit(0)}
 if(typeof m.name!=='string'||!m.name||path.basename(m.name)!==m.name||/[\x00-\x1f\x7f]/.test(m.name)||!Number.isSafeInteger(m.size)||m.size<0)throw Error('Invalid source file');
 const roots=await api('/api/directories');if(!Array.isArray(roots.roots)||!roots.roots.length)throw Error('目标没有授权项目目录');
 let destination;
 if(m.directory!==undefined){if(typeof m.directory!=='string'||!path.isAbsolute(m.directory))throw Error('请输入目标机器的完整目录');const d=await api('/api/directories?path='+encodeURIComponent(m.directory));destination=d.path}
 else{const inbox=path.join(roots.roots[0],'Inbox');await mkdir(inbox,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e});destination=(await api('/api/directories?path='+encodeURIComponent(inbox))).path}
 destination=await realpath(destination);if(!roots.roots.some(r=>inside(r,destination)))throw Error('目标目录超出授权项目');
 dirHandle=await open(destination,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
 const anchored='/proc/self/fd/'+dirHandle.fd;
 const tempName='.codex-transfer-'+m.operationId+'-'+randomUUID()+'.tmp';temporary=path.join(destination,tempName);
 handle=await open(path.join(anchored,tempName),'wx',0o600);
 receipt={fingerprint:m.fingerprint,stage:'receiving',directory:destination,destinationName:m.name,size:m.size,temporary};
 try{const lock=await open(file,'wx',0o600);try{await lock.writeFile(JSON.stringify(receipt));await lock.sync()}finally{await lock.close()}}catch(e){if(e.code==='EEXIST'){await handle.close();handle=undefined;await unlink(path.join(anchored,tempName));out({type:'receipt',receipt:JSON.parse(await readFile(file,'utf8'))});process.exit(0)}throw e}
 out({type:'ready',directory:destination});
 const hash=createHash('sha256');let received=0,control='';
 for await(const chunk of process.stdin){const n=Math.min(chunk.length,m.size-received),data=chunk.subarray(0,n);if(n){hash.update(data);let written=0;while(written<n)written+=(await handle.write(data,written,n-written)).bytesWritten;received+=n}if(n<chunk.length)control+=chunk.subarray(n).toString('utf8')}
 const commit=JSON.parse(control),sha256=hash.digest('hex');
 if(received!==m.size||commit.unchanged!==true||commit.sha256!==sha256)throw Error('源文件在传输期间发生变化，未发布目标文件');
 await handle.sync();await handle.close();handle=undefined;
 let number=1;const ext=path.extname(m.name),stem=m.name.slice(0,m.name.length-ext.length);
 for(;;){const name=number===1?m.name:stem+' ('+number+')'+ext,dest=path.join(destination,name);await save({...receipt,stage:'publishing',destinationPath:dest,destinationName:name,sha256});try{await link(path.join(anchored,tempName),path.join(anchored,name));break}catch(e){if(e.code!=='EEXIST')throw e;number++}}
 await dirHandle.sync();await save({...receipt,stage:'completed'});await unlink(path.join(anchored,tempName));temporary=undefined;
 out({type:'receipt',receipt});
}catch(e){
 if(handle)await handle.close().catch(()=>{});
 // Never remove a potentially published inode before its receipt is resolved.
 if(receipt?.stage==='receiving'){if(temporary)await unlink(temporary).catch(()=>{});await save({...receipt,stage:'failed',error:e.message}).catch(()=>{})}
 out({type:'error',error:e.message,receipt});process.exitCode=1;
}finally{await dirHandle?.close().catch(()=>{})}
`;

type Metadata = { action: 'send' | 'status'; operationId: string; sourceHostId: string; destinationHostId: string; runtimeDir: string; port: number; name: string; size: number; directory?: string; fingerprint: string };
type RemoteReceipt = { stage: 'receiving' | 'publishing' | 'completed' | 'failed'; directory: string; destinationName: string; destinationPath?: string; sha256?: string; size: number; error?: string };
type Record = { request: SendFileRequest; fingerprint: string; version: string; transfer: FileTransfer; persistenceError?: string };
export type TransferLauncher = (peer: HostPeer, metadata: Metadata) => ChildProcessWithoutNullStreams;
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
const launch: TransferLauncher = (peer, metadata) => spawn('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '--', peer.ssh, 'node --input-type=module -e ' + quote(transferReceiver) + ' -- ' + Buffer.from(JSON.stringify(metadata)).toString('base64url')], { stdio: ['pipe', 'pipe', 'pipe'] });
const version = (s: BigIntStats) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
const validId = (id: string) => /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id);

export class FileTransfers {
  private active = new Map<string, Record>();
  private unsaved = new Map<string, Record>();
  private starting = new Map<string, Promise<Record>>();
  private checking = new Map<string, Promise<FileTransfer>>();
  private children = new Set<ChildProcessWithoutNullStreams>();
  private directory: string;
  private stopped = false;
  private options: { dataDir: string; sourceHostId: string; peers: HostPeer[]; launch?: TransferLauncher };
  constructor(options: { dataDir: string; sourceHostId: string; peers: HostPeer[]; launch?: TransferLauncher }) { this.options = options; this.directory = path.join(options.dataDir, 'file-transfers'); }
  get busy() { return this.active.size > 0 || this.starting.size > 0; }
  private file(id: string) { if (!validId(id)) throw new HttpError(400, '无效传输标识'); return path.join(this.directory, id + '.json'); }
  private async read(id: string) { try { return JSON.parse(await readFile(this.file(id), 'utf8')) as Record; } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; } }
  private async save(record: Record) { const file = this.file(record.transfer.id), temp = file + '.' + randomUUID() + '.tmp'; record.transfer.updatedAt = new Date().toISOString(); try { await writeFile(temp, JSON.stringify(record), { mode: 0o600 }); await rename(temp, file); } finally { await unlink(temp).catch(() => {}); } }
  private view(record: Record, error?: string): FileTransfer { return { ...record.transfer, error: [record.transfer.error, record.persistenceError, error].filter(Boolean).join('；') || undefined }; }
  private async persist(record: Record) {
    delete record.persistenceError;
    try { await this.save(record); this.unsaved.delete(record.transfer.id); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code || '写入失败';
      record.persistenceError = `本机回执暂未保存（${code}）；操作 ${record.transfer.id} 已保留，请仅核对状态，不会自动重新发送`;
      this.unsaved.set(record.transfer.id, record);
    }
  }
  private peer(id: string) { const peer = this.options.peers.find(p => p.id === id); if (!peer) throw new HttpError(400, '只能发送至已配置的另一台机器'); return peer; }
  private metadata(record: Record, action: Metadata['action']): Metadata { const t = record.transfer, peer = this.peer(t.destinationHostId); return { action, operationId: t.id, sourceHostId: t.sourceHostId, destinationHostId: peer.id, runtimeDir: peer.runtimeDir, port: peer.port, name: t.sourceName, size: t.size, directory: record.request.directory, fingerprint: createHash('sha256').update(JSON.stringify([record.fingerprint, record.version, t.sourcePath])).digest('hex') }; }
  async send(request: SendFileRequest, source: () => Promise<string>): Promise<FileTransfer> {
    this.file(request.operationId); this.peer(request.destinationHostId);
    if (typeof request.threadId !== 'string' || !request.threadId || typeof request.target !== 'string' || !request.target || request.directory !== undefined && (typeof request.directory !== 'string' || !path.isAbsolute(request.directory) || /[\x00-\x1f\x7f]/.test(request.directory))) throw new HttpError(400, '无效文件或目标目录');
    const fingerprint = createHash('sha256').update(JSON.stringify([request.threadId, request.target, request.destinationHostId, request.directory ?? null])).digest('hex');
    const existing = this.active.get(request.operationId) || this.unsaved.get(request.operationId) || await this.read(request.operationId);
    if (existing) { if (existing.fingerprint !== fingerprint) throw new HttpError(409, '传输标识已用于另一文件或目录'); return this.status(request.operationId); }
    let beginning = this.starting.get(request.operationId);
    if (!beginning) {
      beginning = (async () => {
        const sourcePath = await source(), info = await stat(sourcePath, { bigint: true });
        if (!info.isFile()) throw new HttpError(400, '仅支持发送普通文件');
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        await chmod(this.directory, 0o700);
        const now = new Date().toISOString(), peer = this.peer(request.destinationHostId);
        const record: Record = { request, fingerprint, version: version(info), transfer: { id: request.operationId, state: 'preparing', sourceHostId: this.options.sourceHostId, destinationHostId: peer.id, destinationHostName: peer.name, sourcePath, sourceName: path.basename(sourcePath), size: Number(info.size), transferredBytes: 0, createdAt: now, updatedAt: now } };
        let handle;
        try { handle = await open(this.file(request.operationId), 'wx', 0o600); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; const prior = await this.read(request.operationId); if (!prior || prior.fingerprint !== fingerprint) throw new HttpError(409, '传输标识已用于另一文件或目录'); return prior; }
        try { await handle.writeFile(JSON.stringify(record)); await handle.sync(); } finally { await handle.close(); }
        this.active.set(request.operationId, record);
        void this.run(record).catch(error => {
          if (!['completed', 'failed'].includes(record.transfer.state)) record.transfer.state = 'unknown';
          record.transfer.error = error instanceof Error ? error.message : String(error);
          this.unsaved.set(request.operationId, record);
        }).finally(() => this.active.delete(request.operationId));
        return record;
      })();
      this.starting.set(request.operationId, beginning);
    }
    try { const record = await beginning; if (record.fingerprint !== fingerprint) throw new HttpError(409, '传输标识已用于另一文件或目录'); return this.view(record); }
    finally { if (this.starting.get(request.operationId) === beginning) this.starting.delete(request.operationId); }
  }
  private async exchange(record: Record, action: Metadata['action'], ready?: (child: ChildProcessWithoutNullStreams) => Promise<void>) {
    if (this.stopped) throw Error('文件传输服务已停止');
    const child = (this.options.launch || launch)(this.peer(record.transfer.destinationHostId), this.metadata(record, action));
    this.children.add(child);
    child.stdout.setEncoding('utf8');
    let buffer = '', result: RemoteReceipt | null | undefined, failure: string | undefined, writing: Promise<void> | undefined;
    child.stderr.resume();
    const finished = new Promise<void>((resolve, reject) => { child.once('error', reject); child.once('close', () => resolve()); });
    finished.catch(() => {});
    child.stdin.on('error', () => {});
    try {
      for await (const chunk of child.stdout) {
        buffer += chunk.toString(); let end: number;
        while ((end = buffer.indexOf('\n')) >= 0) {
          const frame = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
          if (frame.type === 'ready' && ready && !writing) { record.transfer.directory = frame.directory; writing = ready(child).catch(e => { child.stdin.destroy(); throw e; }); writing.catch(() => {}); }
          if (frame.type === 'receipt') result = frame.receipt;
          if (frame.type === 'error') { result = frame.receipt; failure = frame.error; }
        }
      }
      await finished; await writing;
      if (failure) throw Object.assign(Error(failure), { receipt: result, remoteError: true });
      if (result === undefined) throw Error('连接中断，传输结果未确认；请核对状态，不要重新发送');
      return result;
    } finally { child.stdin.destroy(); this.children.delete(child); }
  }
  private apply(record: Record, remote: RemoteReceipt | null) {
    const t = record.transfer;
    if (!remote) { t.state = 'unknown'; t.error = '目标尚无可确认回执；不会自动重新发送'; return; }
    t.directory = remote.directory; t.destinationName = remote.destinationName; t.destinationPath = remote.destinationPath; t.sha256 = remote.sha256;
    t.size = remote.size;
    t.state = remote.stage === 'completed' ? 'completed' : remote.stage === 'failed' ? 'failed' : 'unknown';
    t.error = remote.error || (t.state === 'unknown' ? '目标传输未确认完成；仅核对状态，不会自动重新发送' : undefined);
    if (t.state === 'completed') t.transferredBytes = t.size;
  }
  private async run(record: Record) {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(record.transfer.sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW);
      if (version(await handle.stat({ bigint: true })) !== record.version) throw new HttpError(409, '源文件已变化，未开始传输');
      const source = handle;
      const remote = await this.exchange(record, 'send', async child => {
        record.transfer.state = 'transferring'; await this.persist(record);
        const hash = createHash('sha256'); let lastSave = Date.now();
        if (record.transfer.size) for await (const chunk of source.createReadStream({ autoClose: false, start: 0, end: record.transfer.size - 1 })) {
          hash.update(chunk); await new Promise<void>((resolve, reject) => child.stdin.write(chunk, error => error ? reject(error) : resolve()));
          record.transfer.transferredBytes += chunk.length;
          if (Date.now() - lastSave >= 1000) { await this.persist(record); lastSave = Date.now(); }
        }
        const unchanged = version(await source.stat({ bigint: true })) === record.version && version(await stat(record.transfer.sourcePath, { bigint: true })) === record.version && record.transfer.transferredBytes === record.transfer.size;
        child.stdin.end(JSON.stringify({ sha256: hash.digest('hex'), unchanged }));
      });
      this.apply(record, remote);
    } catch (error) {
      const e = error as Error & { receipt?: RemoteReceipt; remoteError?: boolean };
      if (e.receipt?.stage === 'failed' || e.receipt?.stage === 'completed') this.apply(record, e.receipt);
      else { record.transfer.state = e instanceof HttpError || e.remoteError && e.receipt?.stage !== 'publishing' ? 'failed' : 'unknown'; record.transfer.error = e.message; }
    } finally { try { await handle?.close(); } finally { await this.persist(record); } }
  }
  async status(id: string): Promise<FileTransfer> {
    const active = this.active.get(id); if (active) return this.view(active);
    let checking = this.checking.get(id);
    if (!checking) { checking = this.checkStatus(id); this.checking.set(id, checking); }
    try { return { ...await checking }; }
    finally { if (this.checking.get(id) === checking) this.checking.delete(id); }
  }
  private async checkStatus(id: string): Promise<FileTransfer> {
    const unsaved = this.unsaved.get(id), record = unsaved || await this.read(id); if (!record) throw new HttpError(404, '未找到该传输回执');
    const terminal = ['completed', 'failed'].includes(record.transfer.state);
    if (terminal && !unsaved) return this.view(record);
    let verificationError: string | undefined;
    try { const remote = await this.exchange(record, 'status'); if (!terminal || remote?.stage === 'completed') this.apply(record, remote); }
    catch (error) {
      const message = error instanceof Error ? error.message : '目标回执暂时无法核对';
      if (terminal) verificationError = message;
      else { record.transfer.state = 'unknown'; record.transfer.error = message; }
    }
    await this.persist(record); return this.view(record, verificationError);
  }
  stop() { this.stopped = true; for (const child of this.children) child.kill(); }
}
