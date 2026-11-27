import { realpath, stat, mkdir, readdir, chmod, open, unlink, writeFile, rename } from 'node:fs/promises';
import { constants, linkSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { snapshotLimit } from '../shared/references.ts';
import type { IncomingMessage } from 'node:http';

export class HttpError extends Error { status: number; constructor(status: number, message: string) { super(message); this.status = status; } }
export const secret = () => randomBytes(32).toString('base64url');
export function equal(a: string, b: string) { const x = Buffer.from(a); const y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); }
export function inside(root: string, target: string) {
  root = path.resolve(root); target = path.resolve(target);
  const r = path.relative(root, target);
  if (!r || (!r.startsWith('..' + path.sep) && r !== '..' && !path.isAbsolute(r))) return true;
  // DrvFS preserves input casing; accept aliases only when the filesystem confirms the same root.
  const prefix = target.slice(0, root.length);
  if (prefix.toLowerCase() !== root.toLowerCase() || (target.length > root.length && target[root.length] !== path.sep)) return false;
  try {
    const a = statSync(root, { bigint: true }), b = statSync(prefix, { bigint: true });
    return a.isDirectory() && b.isDirectory() && a.dev === b.dev && a.ino === b.ino;
  } catch { return false; }
}
export async function directory(value: string, roots: string[]) {
  const p = await realpath(value).catch(() => { throw new HttpError(404, '目录不存在'); });
  if (!roots.some(root => inside(root, p))) throw new HttpError(403, '目录未在 --root 中授权');
  if (!(await stat(p)).isDirectory()) throw new HttpError(400, '请选择目录');
  return p;
}
export async function bytes(req: IncomingMessage, max: number) {
  if (Number(req.headers['content-length']) > max) throw new HttpError(413, '上传过大');
  const chunks: Buffer[] = []; let size = 0;
  for await (const data of req) {
    const chunk = Buffer.from(data); size += chunk.length;
    if (size > max) throw new HttpError(413, '请求过大');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
export function imageMime(data: Buffer): string | undefined {
  if (data.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return 'image/png';
  if (['GIF87a', 'GIF89a'].includes(data.toString('latin1', 0, 6))) return 'image/gif';
  if (data[0] === 255 && data[1] === 216 && data[2] === 255) return 'image/jpeg';
  if (data.subarray(0, 4).toString() === 'RIFF' && data.subarray(8,12).toString() === 'WEBP') return 'image/webp';
}
const mediaSignatureBytes = 1024;
export function mediaMime(data: Buffer, filename = ''): string | undefined {
  const image = imageMime(data);
  if (image) return image;
  if (data.subarray(0, mediaSignatureBytes).includes('%PDF-')) return 'application/pdf';
  const signature = data.toString('latin1', 0, 4);
  if (signature === 'RIFF' && data.toString('latin1', 8, 12) === 'WAVE') return 'audio/wav';
  if (signature === 'OggS') return 'audio/ogg';
  if (signature === 'fLaC') return 'audio/flac';

  const ext = path.extname(filename).toLowerCase();
  const frame = data.length >= 4 && data[0] === 0xff && (data[1] & 0xe0) === 0xe0 &&
    (data[1] & 0x18) !== 0x08 && (data[1] & 0x06) !== 0 && (data[2] & 0xf0) !== 0xf0 &&
    (data[2] & 0x0c) !== 0x0c;
  if (signature.startsWith('ID3') || (ext === '.mp3' && frame)) return 'audio/mpeg';
  if (data.toString('latin1', 4, 8) === 'ftyp' &&
      (ext === '.m4a' || (ext === '.mp4' && data.toString('latin1', 8, 12) === 'M4A '))) return 'audio/mp4';
  if (signature === '\x1a\x45\xdf\xa3' && ['.webm', '.weba'].includes(ext)) return 'audio/webm';
}
export type Attachment = { id: string; name: string; size: number; mime: string; digest?:string; path: string; created: number };
export class Uploads {
  private writing = new Set<string>();
  constructor(root: string) { this.root = root; }
  root: string;
  isReferenced?:(id:string)=>boolean;
  async init() { await mkdir(this.root, { recursive: true, mode: 0o700 }); await this.cleanup(); }
  async get(id: string): Promise<Attachment> {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new HttpError(400, '无效附件');
    const metadata = path.join(this.root, id + '.json');
    const handle = await open(metadata, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => { throw new HttpError(404, '附件已失效'); });
    let a: Attachment;
    try { a = JSON.parse(await handle.readFile('utf8')); } finally { await handle.close(); }
    if (a.id !== id || path.dirname(a.path) !== this.root || !path.basename(a.path).startsWith(id + '.')) throw new HttpError(400, '附件元数据无效');
    const p = await realpath(a.path);
    if (!inside(this.root, p) || p !== a.path) throw new HttpError(403, '无效附件路径');
    return a;
  }
  async save(req: IncomingMessage, name: string): Promise<Attachment> {
    name = path.basename(name.replaceAll('\\', '/')).replace(/[\x00-\x1f]/g, '') || 'attachment';
    const id = randomUUID();
    const ext = /^\.[a-z0-9]{1,12}$/i.test(path.extname(name)) ? path.extname(name).toLowerCase() : '.bin';
    const file = path.join(this.root, id + '.file' + ext), metadata = path.join(this.root, id + '.json');
    const temporary = metadata + '.tmp';
    let owned = false, ready = false;
    this.writing.add(id);
    try {
      const f = await open(file, 'wx', 0o600); owned = true;
      const hash=createHash('sha256');
      const prefix = Buffer.alloc(mediaSignatureBytes); let prefixSize = 0, size = 0;
      try {
        for await (const part of req) {
          const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
          hash.update(chunk);
          if (prefixSize < prefix.length) prefixSize += chunk.copy(prefix, prefixSize, 0, Math.min(prefix.length - prefixSize, chunk.length));
          let written = 0;
          while (written < chunk.length) written += (await f.write(chunk, written, chunk.length - written)).bytesWritten;
          size += chunk.length;
        }
        await f.sync();
      } finally { await f.close(); }
      const a: Attachment = { id, name, mime: mediaMime(prefix.subarray(0, prefixSize), name) || 'application/octet-stream', size, path: file, created: Date.now() };
      {
        a.digest=hash.digest('hex');
        const blob=this.blobPath(a.digest);
        await chmod(file,0o400);
        try{
          // Keep link creation and the orphan check below synchronous within this Viewer.
          try{linkSync(file,blob);}
          catch(error){
            if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;
            linkSync(blob,temporary);
            await rename(temporary,file);
          }
        }catch(error){
          if(!['ENOTSUP','EOPNOTSUPP','EXDEV','EPERM','EMLINK','ENOSYS'].includes((error as NodeJS.ErrnoException).code||''))throw error;
          delete a.digest;
        }
      }
      const m = await open(temporary, 'wx', 0o600);
      try { await m.writeFile(JSON.stringify(a)); await m.sync(); } finally { await m.close(); }
      await rename(temporary, metadata); ready = true;
      return a;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOSPC' || code === 'EDQUOT') throw new HttpError(507, '存储空间不足，附件未保存，请释放目标电脑的空间后重试');
      throw error;
    } finally {
      this.writing.delete(id);
      if (!ready && owned) await Promise.all([unlink(file).catch(() => {}), unlink(temporary).catch(() => {})]);
    }
  }
  async range(a:Attachment,offset:number){
    if(!Number.isSafeInteger(offset)||offset<0||offset>a.size)throw new HttpError(400,'无效附件偏移');
    const file=await open(a.path,constants.O_RDONLY|constants.O_NOFOLLOW);
    try{
      const buffer=Buffer.alloc(Math.min(snapshotLimit,a.size-offset));
      let used=0;
      while(used<buffer.length){
        const {bytesRead}=await file.read(buffer,used,buffer.length-used,offset+used);
        if(!bytesRead)throw new HttpError(409,'附件内容已变化');
        used+=bytesRead;
      }
      const done=offset+used===a.size;
      let content:string,encoding='utf8';
      try{
        const decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
        content=decoder.decode(buffer,{stream:!done});
        if(content.includes('\0'))throw Error('binary');
        used=Buffer.byteLength(content);
      }catch{content=buffer.toString('base64');encoding='base64';}
      return {name:a.name,size:a.size,encoding,content,nextOffset:offset+used,done};
    }finally{await file.close();}
  }
  async pdfPage(a:Attachment,page:number){
    if(!Number.isSafeInteger(page)||page<1||(a.mime!=='application/pdf'&&!a.name.toLowerCase().endsWith('.pdf')))throw new HttpError(400,'需要 PDF 附件和有效页码');
    const proc=spawn('pdftotext',['-f',String(page),'-l',String(page),'-enc','UTF-8',a.path,'-'],{stdio:['ignore','pipe','pipe']});
    const output:Buffer[]=[];proc.stdout.on('data',b=>output.push(b));proc.stderr.resume();
    await new Promise<void>((resolve,reject)=>{proc.once('error',reject);proc.once('close',code=>code===0?resolve():reject(new HttpError(400,'无法提取该页 PDF 文本')));});
    return {name:a.name,page,text:Buffer.concat(output).toString('utf8')};
  }
  blobPath(digest:string){
    if(!/^[a-f0-9]{64}$/.test(digest))throw new HttpError(400,'无效附件摘要');
    return path.join(this.root,'.sha256-'+digest);
  }
  async pin(id:string){
    await writeFile(path.join(this.root,id+'.retained'),'Referenced by a conversation\n',{flag:'wx',mode:0o600}).catch(error=>{if(error.code!=='EEXIST')throw error;});
  }
  async cleanup() {
    const files=await readdir(this.root),retained=new Set(files.filter(n=>/^[0-9a-f-]{36}\.retained$/.test(n)).map(n=>n.slice(0,36)));
    // Evaluate the alias against its own metadata age before deleting expired metadata.
    const isMetadata=(name:string)=>/^[0-9a-f-]{36}\.json$/.test(name);
    for(const name of [...files.filter(n=>!isMetadata(n)),...files.filter(isMetadata)]){
      if (!/^[0-9a-f-]{36}\.(?:file\.)?[a-z0-9]+$/.test(name)) continue;
      if(retained.has(name.slice(0,36)) || this.writing.has(name.slice(0,36)))continue;
      const p = path.join(this.root, name);
      const meta=path.join(this.root,name.slice(0,36)+'.json');
      const age=await stat(meta).catch(error=>{if(error.code!=='ENOENT')throw error;return stat(p);});
      if(Date.now()-age.mtimeMs>30*86400_000&&!this.isReferenced?.(name.slice(0,36)))await unlink(p);

    }
    for(const name of files.filter(n=>/^\.sha256-[a-f0-9]{64}$/.test(n))){
      const blob=path.join(this.root,name);
      try{if(statSync(blob).nlink===1)unlinkSync(blob);}
      catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    }
  }
  async retainIn(records:unknown) {
    const text=JSON.stringify(records);
    for(const name of await readdir(this.root)) {
      if(!/^[0-9a-f-]{36}\.json$/.test(name))continue;
      const id=name.slice(0,36);
      if(!text.includes(id))continue;
      const file=await this.get(id);
      if(text.includes(file.path))await this.pin(id);
    }
  }
}
