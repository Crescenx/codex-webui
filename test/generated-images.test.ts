import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AppServer } from '../server/adapter.ts';
import { serve } from '../server/main.ts';

test('thread-owned generated images support inline and ticketed downloads with strict isolation', async t => {
  const dir = await mkdtemp('/tmp/viewer-generated-images-');
  const dataDir = dir + '/data', runtimeDir = dir + '/runtime';
  const home = dir + '/antigravity';
  const priorHome = process.env.AGY_APP_SERVER_HOME;
  process.env.AGY_APP_SERVER_HOME = home;
  t.after(async () => {
    if (priorHome === undefined) delete process.env.AGY_APP_SERVER_HOME;
    else process.env.AGY_APP_SERVER_HOME = priorHome;
    await rm(dir, { recursive: true, force: true });
  });
  const root = home + '/generated-images';
  const make = () => new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] });
  const google = make();
  const app = await serve({ roots: [dir], dataDir, runtimeDir, port: 0, adapter: make(), antigravity: google });
  try {
    const cookie = (await fetch(app.launchUrl, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]!;
    const post = (route: string, payload: unknown) => fetch(app.origin + route, {
      method: 'POST', headers: { cookie, origin: app.origin, 'content-type': 'application/json' }, body: JSON.stringify(payload),
    });
    const get = (route: string, threadId: string, target: string) => fetch(app.origin + '/api/files/' + route + '?' + new URLSearchParams({ threadId, target }), { headers: { cookie } });
    const settings = { model: 'antigravity/mock', effort: null, mode: 'default' };
    async function create(model: string) {
      const response = await post('/api/threads', { cwd: dir, model });
      assert.equal(response.status, 200);
      return (await response.json()).thread.id as string;
    }
    const pure = await create(settings.model), pureNative = pure.slice('agy:'.length);
    assert.match(pure, /^agy:/);
    await create('mock'); await create('mock'); await create('mock');
    const hybrid = await create('mock');
    const switched = await post('/api/threads/' + hybrid + '/turns', { text: 'switch backend', attachments: [], settings });
    assert.equal(switched.status, 200, await switched.text());
    const hybridNative = app.hybrid.native(hybrid).slice('agy:'.length);
    assert.notEqual(hybridNative, hybrid);
    assert.equal(new Set([pure, pureNative, hybrid, hybridNative]).size, 4);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
    const core = (id: string) => home + '/app-core/' + id;
    const uploads = (id: string, brainId = id) => core(id) + '/.gemini/antigravity-ide/brain/' + brainId + '/.user_uploaded';
    for (const id of [pure, pureNative, hybrid, hybridNative]) {
      const base = root + '/' + id;
      await mkdir(base + '/inputs/nested', { recursive: true });
      for (const name of ['out.png', 'inputs/in.png', '.hidden.png', 'inputs/nested/inner.png']) await writeFile(base + '/' + name, png);
      await writeFile(base + '/fake.png', 'not an image');
      const inputDir = uploads(id);
      await mkdir(inputDir + '/nested', { recursive: true });
      for (const name of ['reference.png', '.hidden.png', 'nested/inner.png']) await writeFile(inputDir + '/' + name, png);
      await writeFile(inputDir + '/fake.png', 'not an image');
    }
    const base = root + '/' + pureNative;
    await writeFile(base + '/motion.gif', 'GIF89a');
    await symlink(root + '/' + hybridNative + '/out.png', base + '/link.png');
    await symlink(base + '/out.png', base + '/internal-link.png');
    const inputDir = uploads(pureNative);
    await symlink(inputDir + '/reference.png', inputDir + '/internal-link.png');
    await symlink(uploads(hybridNative) + '/reference.png', inputDir + '/cross-link.png');
    const mixedIds = uploads(pureNative, pure);
    await mkdir(mixedIds, { recursive: true });
    await writeFile(mixedIds + '/reference.png', png);
    for (const item of ['config.json', 'hooks.json']) await writeFile(core(pureNative) + '/.gemini/' + item, png);
    await writeFile(core(pureNative) + '/outside.png', png);
    const brain = path.dirname(inputDir);
    await mkdir(brain + '/.tempmediaStorage');
    await writeFile(brain + '/.tempmediaStorage/reference.png', png);
    const allowed = [
      [pure, root + '/' + pure + '/out.png'], [pure, base + '/out.png'], [pure, inputDir + '/reference.png'],
      [hybrid, root + '/' + hybrid + '/out.png'], [hybrid, root + '/' + hybridNative + '/out.png'],
      [hybrid, uploads(hybridNative) + '/reference.png'],
    ] as const;
    for (const [threadId, target] of allowed) {
      for (const route of ['image', 'download']) {
        const res = await get(route, threadId, target);
        assert.equal(res.status, 200, route + ' ' + target);
        assert.equal(res.headers.get('content-type'), 'image/png');
        assert.deepEqual(Buffer.from(await res.arrayBuffer()), png);
      }
      const ticket = await post('/api/files/download-ticket', { threadId, target });
      assert.equal(ticket.status, 200);
      const download = await fetch(app.origin + (await ticket.json()).url);
      assert.equal(download.status, 200);
      assert.equal(download.headers.get('content-type'), 'image/png');
      assert.match(download.headers.get('content-disposition')!, /^attachment/);
      assert.deepEqual(Buffer.from(await download.arrayBuffer()), png);
      assert.equal((await get('preview', threadId, target)).status, 403);
      for (const action of ['open', 'reveal']) assert.equal((await post('/api/files/' + action, { threadId, target })).status, 403);
    }
    assert.equal((await get('download', pure, base + '/motion.gif')).headers.get('content-type'), 'image/gif');
    await symlink(base + '/out.png', dir + '/workspace-alias.png');
    await rm(uploads(pure), { recursive: true });
    await symlink(root + '/missing-directory', uploads(pure));
    for (const hidden of ['.tmp', '.gemini']) {
      await mkdir(dir + '/' + hidden);
      await writeFile(dir + '/' + hidden + '/out.png', png);
    }
    await writeFile(runtimeDir + '/hidden.png', png);
    await writeFile(dir + '/workspace.png', png);
    assert.equal((await get('download', pure, 'workspace.png')).headers.get('content-type'), 'image/png');
    for (const [target, status] of [
      [root + '/' + hybridNative + '/out.png', 403], [root + '/' + hybrid + '/out.png', 403],
      [base + '/../' + pureNative + '/out.png', 403], [base + '/.hidden.png', 403],
      [base + '/inputs/nested/inner.png', 403], [base + '/link.png', 403], [base + '/internal-link.png', 403],
      [base + '/inputs/in.png', 403], [base + '/fake.png', 415], ['workspace-alias.png', 403], ['.tmp/out.png', 403], ['.gemini/out.png', 403], ['.tmp/../workspace.png', 403],
      [core(pureNative) + '/outside.png', 403], [core(pureNative) + '/.gemini/config.json', 403], [core(pureNative) + '/.gemini/hooks.json', 403],
      [uploads(hybridNative) + '/reference.png', 403], [mixedIds + '/reference.png', 403], [brain + '/.tempmediaStorage/reference.png', 403],
      [inputDir + '/.hidden.png', 403], [inputDir + '/nested/inner.png', 403], [inputDir + '/../.user_uploaded/reference.png', 403],
      [inputDir + '/internal-link.png', 403], [inputDir + '/cross-link.png', 403], [uploads(pure) + '/reference.png', 403], [inputDir + '/fake.png', 415],
      [runtimeDir + '/hidden.png', 403],
    ] as const) {
      for (const route of ['image', 'download']) assert.equal((await get(route, pure, target)).status, status, route + ' ' + target);
      assert.equal((await post('/api/files/download-ticket', { threadId: pure, target })).status, status, target);
    }
    const gifHint = await get('image', pure, base + '/fake.png');
    assert.match((await gifHint.json()).error, /GIF/);
  } finally { await app.stop(); }
});
