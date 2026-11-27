import {test} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {AppServer,onJsonLines,readJsonLines} from '../server/adapter.ts';

test('Viewer opts out of oversized raw snapshots while ordinary RPCs keep working',async()=>{
  const adapter=new AppServer({command:process.execPath,args:[path.resolve('test/fake-codex.ts')]});
  let offline=false;let protocolError=false;
  adapter.on('offline',()=>{offline=true;});
  adapter.on('protocolError',()=>{protocolError=true;});
  try{
    assert.equal((await adapter.call('mock/nativeSnapshot')).ready,true);
    assert.equal(String((await adapter.call('mock/largeFrame')).text).length,32_000_001);
    const sep=await adapter.call('mock/unicodeSeparators');
    assert.equal(sep.title,'DevSoR\u20292013');
    assert.equal(sep.line,'A\u2028B');
    assert.equal(((await adapter.call('model/list')).data as unknown[]).length,2);
    assert.equal(protocolError,false);
    assert.equal(offline,false);
  }finally{adapter.stop();}
});

test('onJsonLines and readJsonLines split only on LF and preserve U+2028/U+2029 across chunk boundaries',async()=>{
  const payload1=JSON.stringify({title:'DevSoR\u20292013',line:'A\u2028B',cn:'中文'});
  const payload2=JSON.stringify({ok:true,note:'crlf\u2029end'});
  const payload3=JSON.stringify({tail:'no-newline\u2028'});
  const raw=Buffer.concat([
    Buffer.from(payload1+'\n','utf8'),
    Buffer.from(payload2+'\r\n','utf8'),
    Buffer.from(payload3,'utf8'),
  ]);
  const feed=(stream:PassThrough)=>{
    // Slice at odd 1-byte and 2-byte steps so U+2028/U+2029 (E2 80 A8/A9), CJK, and \r\n split across chunks.
    for(let i=0;i<raw.length;){
      const step=(i%3)+1;
      stream.write(raw.subarray(i,i+step));
      i+=step;
    }
    stream.end();
  };

  const fromCallback:string[]=[];
  const s1=new PassThrough();
  const done1=new Promise<void>(resolve=>s1.once('end',resolve));
  onJsonLines(s1,line=>fromCallback.push(line));
  feed(s1);
  await done1;
  assert.deepEqual(fromCallback.map(l=>JSON.parse(l)),[
    {title:'DevSoR\u20292013',line:'A\u2028B',cn:'中文'},
    {ok:true,note:'crlf\u2029end'},
    {tail:'no-newline\u2028'},
  ]);

  const fromAsync:string[]=[];
  const s2=new PassThrough();
  feed(s2);
  for await(const line of readJsonLines(s2))fromAsync.push(line);
  assert.deepEqual(fromAsync.map(l=>JSON.parse(l)),[
    {title:'DevSoR\u20292013',line:'A\u2028B',cn:'中文'},
    {ok:true,note:'crlf\u2029end'},
    {tail:'no-newline\u2028'},
  ]);
});
