import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AppServer } from '../server/adapter.ts';
import { attachmentPrefix } from '../server/hybrid.ts';
import { serve } from '../server/main.ts';
import { RuntimeServers } from '../server/runtimes.ts';
import { mediaMime } from '../server/security.ts';
import type { Obj } from '../shared/protocol.ts';

const pdf = Buffer.from('header padded before %PDF-1.5\nexample PDF fixture');
const wav = Buffer.from('RIFF\x00\x00\x00\x00WAVEfmt ');

test('media MIME detection uses signatures and disambiguates MPEG containers', () => {
  for (const [file, data, mime] of [
    ['picture', Buffer.from([137,80,78,71,13,10,26,10]), 'image/png'],
    ['picture', Buffer.from([255,216,255]), 'image/jpeg'],
    ['picture', Buffer.from('RIFF____WEBP'), 'image/webp'],
    ['picture', Buffer.from('GIF87a'), 'image/gif'],
    ['picture', Buffer.from('GIF89a'), 'image/gif'],
    ['document', pdf, 'application/pdf'],
    ['document.pdf', Buffer.concat([Buffer.alloc(1024), pdf]), undefined],
    ['sound', wav, 'audio/wav'],
    ['sound', Buffer.from('OggS'), 'audio/ogg'],
    ['sound', Buffer.from('fLaC'), 'audio/flac'],
    ['sound', Buffer.from('ID3'), 'audio/mpeg'],
    ['sound.MP3', Buffer.from([0xff,0xfb,0x90,0]), 'audio/mpeg'],
    ['sound.mp3', Buffer.from([0xff,0xff,0xff,0xff]), undefined],
    ['sound', Buffer.from([0xff,0xfb,0x90,0]), undefined],
    ['sound.m4a', Buffer.from('____ftypM4A '), 'audio/mp4'],
    ['sound.mp4', Buffer.from('____ftypM4A '), 'audio/mp4'],
    ['video.mp4', Buffer.from('____ftypisom'), undefined],
    ['sound.webm', Buffer.from([0x1a,0x45,0xdf,0xa3]), 'audio/webm'],
    ['sound.m4a', Buffer.from('plain text'), undefined],
  ] as const) assert.equal(mediaMime(data, file), mime, file);
});

test('native media uses data URLs when digest references are unavailable', async () => {
  const dir = await mkdtemp('/tmp/viewer-media-input-');
  try {
    const google = new AppServer();
    const adapter = new RuntimeServers(new AppServer(), google);
    const file = { path: path.join(dir, 'attachment'), digest: 'a'.repeat(64), mime: 'audio/wav' };
    assert.equal(await adapter.mediaInput('antigravity', file), null);
    google.mediaInputTypes = ['audio'];
    await writeFile(file.path, wav);
    assert.deepEqual(await adapter.mediaInput('antigravity', file), { type: 'audio', url: 'data:audio/wav;base64,' + wav.toString('base64') });
    assert.equal(await adapter.mediaInput('codex', file), null);
    assert.equal(await adapter.mediaInput('antigravity', { ...file, mime: 'application/pdf' }), null);
    await writeFile(file.path, pdf);
    google.mediaInputTypes.push('pdf');
    assert.deepEqual(await adapter.mediaInput('antigravity', { path: file.path, mime: 'application/pdf' }),
      { type: 'pdf', url: 'data:application/pdf;base64,' + pdf.toString('base64') });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

class Recording extends AppServer {
  configuredLaunch!: Parameters<AppServer['configureLaunch']>[0];
  inputs: Obj[][] = [];
  constructor(model: string, media: boolean) {
    super({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')],
      env: { ...process.env, VIEWER_FAKE_MODELS: model, VIEWER_FAKE_MEDIA: media ? '1' : '0' } });
  }
  override configureLaunch(options: Parameters<AppServer['configureLaunch']>[0]) {
    this.configuredLaunch = options;
    super.configureLaunch(options);
  }
  override call(method: string, params: Obj = {}) {
    if (method === 'turn/start' && !params.toolOutput) this.inputs.push(params.input as Obj[]);
    return super.call(method, params);
  }
}

test('Viewer MCP serves both runtimes and preserves attachment grants for native and fallback media', async () => {
  const dir = await mkdtemp('/tmp/viewer-mcp-http-');
  const codex = new Recording('mock', false), google = new Recording('gem-mock', true);
  const app = await serve({ roots: [dir], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0, adapter: codex, antigravity: google });
  try {
    const cookie = (await fetch(app.launchUrl, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0];
    const api = (route: string, body: object | Buffer, isUpload = false) => fetch(app.origin + '/api' + route, {
      method: 'POST', headers: { cookie, origin: app.origin, 'Content-Type': isUpload ? 'application/octet-stream' : 'application/json' },
      body: Buffer.isBuffer(body) ? Uint8Array.from(body) : JSON.stringify(body),
    });
    const attachments: string[] = [], media: Obj[] = [];
    for (const [name, data, mime, type] of [['document', pdf, 'application/pdf', 'pdf'], ['sound.wav', wav, 'audio/wav', 'audio']] as const) {
      const response = await api('/attachments?name=' + name, data, true);
      assert.equal(response.status, 200);
      const { id, digest, mime: detected } = await response.json();
      assert.equal(detected, mime);
      assert.equal(digest, createHash('sha256').update(data).digest('hex'));
      const uploads = path.join(dir, 'data', 'attachments');
      const [file, blob] = await Promise.all([
        stat(path.join(uploads, id + '.file' + (path.extname(name) || '.bin'))),
        stat(path.join(uploads, '.sha256-' + digest)),
      ]);
      assert.equal(file.ino, blob.ino);
      attachments.push(id);
      media.push({ type, fileId: 'viewer:' + digest });
    }
    for (const [runtime, backend, model] of [['codex', codex, 'mock'], ['antigravity', google, 'antigravity/gem-mock']] as const) {
      const created = await api('/threads', { cwd: dir, model });
      assert.equal(created.status, 200, await created.clone().text());
      const threadId: string = (await created.json()).thread.id;
      const turn = await api('/threads/' + encodeURIComponent(threadId) + '/turns', { text: 'hold-tool', attachments });
      assert.equal(turn.status, 200, await turn.clone().text());
      const input = backend.inputs.at(-1)!;
      if (runtime === 'antigravity') {
        assert.deepEqual(backend.mediaInputTypes, ['pdf', 'audio']);
        assert.equal(backend.configuredLaunch.env!.AGY_CLIENT_THREAD_PREFIX, undefined);
        assert.deepEqual(input.slice(1), media);
      } else {
        assert.deepEqual(backend.mediaInputTypes, []);
        const list: Obj[] = JSON.parse(String(input[1].text).slice(attachmentPrefix.length));
        assert.deepEqual(list.map(a => [a.id, a.read, a.page, a.offset]),
          [[attachments[0], 'viewer_context.read_attachment', 1, undefined], [attachments[1], 'viewer_context.read_attachment', undefined, 0]]);
      }
      const nativeId = runtime === 'antigravity' ? threadId.slice(4) : threadId;
      for (const [service, tokenKey, tool, args] of [
        ['context', 'VIEWER_CONTEXT_TOKEN', 'read_attachment', { id: attachments[1] }],
        ['references', 'VIEWER_REFERENCES_TOKEN', 'references_list', {}],
        ['watchdogs', 'VIEWER_WATCHDOG_TOKEN', 'watchdog_list', {}],
      ] as const) {
        const url = app.origin + '/internal/mcp/' + runtime + '/' + service;
        assert.ok(backend.configuredLaunch.args!.includes(`mcp_servers.viewer_${service}.url=${JSON.stringify(url)}`));
        const token = backend.configuredLaunch.env![tokenKey]!;
        const request = (method: string, body?: Obj, bearer = token) => fetch(url, {
          method, headers: { Authorization: 'Bearer ' + bearer, Accept: 'text/event-stream, application/json', 'Content-Type': 'application/json' },
          body: body && JSON.stringify({ jsonrpc: '2.0', ...body }),
        });
        const init = await request('POST', { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } });
        assert.equal(init.status, 200);
        assert.equal(init.headers.get('content-type'), 'application/json');
        assert.equal(init.headers.get('mcp-session-id'), null);
        const { instructions, ...info } = (await init.json()).result;
        assert.deepEqual(info, { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'viewer_' + service, version: '1.0.0' } });
        if (service !== 'references') assert.equal(typeof instructions, 'string');
        const initialized = await request('POST', { method: 'notifications/initialized' });
        assert.equal(initialized.status, 202);
        assert.equal(await initialized.text(), '');
        const list = await request('POST', { id: 2, method: 'tools/list' });
        assert.equal(list.status, 200);
        assert.ok((await list.json()).result.tools.some((item: Obj) => item.name === tool));

        const call = (id: string) => request('POST', { id: 3, method: 'tools/call', params: { name: tool, arguments: args, _meta: { threadId: id } } });
        const called = await call(nativeId);
        assert.equal(called.status, 200);
        const result = (await called.json()).result;
        assert.equal(result.isError, undefined, JSON.stringify(result));
        const payload = JSON.parse(result.content[0].text);
        if (service === 'context') assert.equal(payload.content, wav.toString('base64'));
        if (runtime === 'antigravity') assert.deepEqual((await (await call(threadId)).json()).result, result);
        assert.equal((await (await call('unopened')).json()).result.isError, true);
        assert.equal((await request('POST', { id: 4, method: 'ping' }, 'wrong')).status, 401);
        assert.deepEqual(await (await request('POST', { id: 5, method: 'ping' })).json(), { jsonrpc: '2.0', id: 5, result: {} });
        assert.equal((await (await request('POST', { id: 6, method: 'unsupported' })).json()).error.code, -32601);
        assert.equal((await request('GET')).status, 405);
        const deleted = await request('DELETE');
        assert.equal(deleted.status, 200);
        assert.deepEqual(await deleted.json(), {});
      }
    }
  } finally { await app.stop(); await rm(dir, { recursive: true, force: true }); }
});
