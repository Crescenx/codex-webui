import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, utimes } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Uploads } from '../server/security.ts';

const incoming = (chunks: Iterable<Buffer> | AsyncIterable<Buffer>) => Object.assign(Readable.from(chunks), { headers: {} }) as unknown as IncomingMessage;
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; };

test('uploads stream past the old size limit and JSON data never collides with metadata', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'viewer-upload-stream-'));
  try {
    const uploads = new Uploads(root); await uploads.init();
    const block = Buffer.alloc(1024 * 1024, 91), expected = createHash('sha256');
    async function* chunks() { for (let i = 0; i < 26; i++) { expected.update(block); yield block; } }
    const file = await uploads.save(incoming(chunks()), 'large report.json');
    const stored = await uploads.get(file.id);
    assert.equal(stored.size, 26 * 1024 * 1024); assert.equal((await stat(stored.path)).size, stored.size);
    assert.equal(createHash('sha256').update(await readFile(stored.path)).digest('hex'), expected.digest('hex'));
    assert.equal(stored.name, 'large report.json');
    assert.notEqual(stored.path, path.join(root, stored.id + '.json'));
    const data = Buffer.from('{"file":"original JSON content"}');
    const json = await uploads.save(incoming([data]), 'settings.json');
    assert.deepEqual(await readFile((await uploads.get(json.id)).path), data);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('parallel uploads retain correct bytes and split image signatures without a shared busy rejection', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'viewer-upload-parallel-'));
  const entered = deferred(), release = deferred();
  try {
    const uploads = new Uploads(root); await uploads.init();
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    async function* image() { yield png.subarray(0, 1); entered.resolve(); await release.promise; yield png.subarray(1, 4); yield png.subarray(4); }
    const first = uploads.save(incoming(image()), 'screenshot.png'); await entered.promise;
    const second = await uploads.save(incoming([Buffer.from('second file')]), 'note.txt');
    assert.equal(await readFile(second.path, 'utf8'), 'second file');
    release.resolve(); const result = await first;
    assert.equal(result.mime, 'image/png'); assert.deepEqual(await readFile(result.path), png);
  } finally { release.resolve(); await rm(root, { recursive: true, force: true }); }
});

test('an interrupted upload leaves no attachment, metadata or temporary files', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'viewer-upload-aborted-'));
  try {
    const uploads = new Uploads(root); await uploads.init();
    async function* interrupted() { yield Buffer.from('partial bytes'); throw Error('connection dropped'); }
    await assert.rejects(uploads.save(incoming(interrupted()), 'partial.txt'), /connection dropped/);
    assert.deepEqual(await readdir(root), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('age cleanup preserves a live upload and cleans the completed data and metadata together', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'viewer-upload-cleanup-'));
  const entered = deferred(), release = deferred();
  try {
    const uploads = new Uploads(root); await uploads.init();
    async function* paused() { yield Buffer.from('before'); entered.resolve(); await release.promise; yield Buffer.from('after'); }
    const pending = uploads.save(incoming(paused()), 'archive.retained'); await entered.promise;
    const [active] = await readdir(root); assert.ok(active);
    await utimes(root + '/' + active, new Date(0), new Date(0)); await uploads.cleanup();
    assert.deepEqual(await readdir(root), [active]);
    release.resolve(); const file = await pending;
    assert.equal(await readFile(file.path, 'utf8'), 'beforeafter');
    for (const name of await readdir(root)) await utimes(root + '/' + name, new Date(0), new Date(0));
    await uploads.cleanup(); assert.deepEqual(await readdir(root), []);
  } finally { release.resolve(); await rm(root, { recursive: true, force: true }); }
});

test('concurrent identical image uploads share bytes but retain separate identities and expiry',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'viewer-picture-'));
  try{
    const u=new Uploads(root);await u.init();const image=Buffer.from('89504e470d0a1a0a0000000d49484452','hex');
    const [a,b]=await Promise.all(['one.png','two.png'].map(name=>u.save(incoming([image]),name)));
    assert.notEqual(a.id,b.id);assert.equal(a.digest,b.digest);
    assert.equal((await stat(a.path)).ino,(await stat(b.path)).ino);
    await u.pin(a.id);for(const name of await readdir(root))await utimes(path.join(root,name),new Date(0),new Date(0));
    await u.cleanup();assert.deepEqual(await readFile((await u.get(a.id)).path),image);
    await assert.rejects(u.get(b.id));assert.deepEqual(await readFile(u.blobPath(a.digest!)),image);
  }finally{await rm(root,{recursive:true,force:true});}
});

test('attached PDF text is retrieved by page without changing its stored bytes',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'viewer-pdf-'));
  try{
    let pdf='%PDF-1.4\n';const offsets=[0];const stream='BT /F1 12 Tf 20 50 Td (page proof) Tj ET';
    for(const entry of ['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>','<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>','<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>','<< /Length '+stream.length+' >>\nstream\n'+stream+'\nendstream']){
      offsets.push(pdf.length);pdf+=(offsets.length-1)+' 0 obj\n'+entry+'\nendobj\n';
    }
    const start=pdf.length;pdf+='xref\n0 6\n0000000000 65535 f \n'+offsets.slice(1).map(i=>String(i).padStart(10,'0')+' 00000 n \n').join('')+'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n'+start+'\n%%EOF\n';
    const u=new Uploads(root);await u.init();const a=await u.save(incoming([Buffer.from(pdf)]),'source.pdf');
    assert.match((await u.pdfPage(a,1)).text,/page proof/);
    assert.equal(await readFile(a.path,'utf8'),pdf);
  }finally{await rm(root,{recursive:true,force:true});}
});
