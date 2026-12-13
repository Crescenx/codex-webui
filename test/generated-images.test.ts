import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AppServer } from '../server/adapter.ts';
import { serve } from '../server/main.ts';
import { RuntimeServers } from '../server/runtimes.ts';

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

test('out-of-root imageView files allow exact thread-scoped image viewing and downloads with strict security boundaries', async t => {
  const dir = await mkdtemp('/tmp/viewer-imageview-root-');
  const outside = await mkdtemp('/tmp/viewer-imageview-outside-');
  const privateBase = await mkdtemp('/tmp/viewer-imageview-private-');
  const dataDir = privateBase + '/data', runtimeDir = privateBase + '/runtime', home = privateBase + '/antigravity';
  const stateFile = privateBase + '/fake-codex-state.json';
  const priorHome = process.env.AGY_APP_SERVER_HOME;
  process.env.AGY_APP_SERVER_HOME = home;
  t.after(async () => {
    if (priorHome === undefined) delete process.env.AGY_APP_SERVER_HOME;
    else process.env.AGY_APP_SERVER_HOME = priorHome;
    await Promise.all([dir, outside, privateBase].map(p => rm(p, { recursive: true, force: true })));
  });

  const pngA = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  const pngB = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const viewed = outside + '/diff-all.png';
  const childImg0 = outside + '/me-diff-0.png';
  const childImg1 = outside + '/me-diff-1.png';
  const sibling = outside + '/unviewed-sibling.png';
  const fakeImg = outside + '/not-an-image.png';
  const deletedImg = outside + '/deleted.png';
  const hiddenFile = outside + '/.hidden.png';
  const hiddenDirImg = outside + '/.secret/pic.png';
  const realSub = outside + '/real-sub';
  const realSubImg = realSub + '/pic.png';
  const linkFile = outside + '/file-link.png';
  const linkDir = outside + '/dir-link';
  const linkDirImg = linkDir + '/pic.png';
  const workspaceEscape = dir + '/escape.png';
  const workspaceHidden = dir + '/.hidden-in-root/pic.png';

  await mkdir(outside + '/.secret', { recursive: true });
  await mkdir(realSub, { recursive: true });
  await mkdir(dir + '/.hidden-in-root', { recursive: true });
  await writeFile(viewed, pngA);
  await writeFile(childImg0, pngA);
  await writeFile(childImg1, pngB);
  await writeFile(sibling, pngB);
  await writeFile(fakeImg, 'plain text pretending to be png');
  await writeFile(deletedImg, pngA);
  await writeFile(hiddenFile, pngA);
  await writeFile(hiddenDirImg, pngA);
  await writeFile(realSubImg, pngA);
  await writeFile(workspaceHidden, pngA);
  await symlink(viewed, linkFile);
  await symlink(realSub, linkDir);
  await symlink(viewed, workspaceEscape);

  const makeCodex = () => new AppServer({
    command: process.execPath,
    args: [path.resolve('test/fake-codex.ts')],
    env: { ...process.env, VIEWER_FAKE_STATE: stateFile },
  });
  const makeGoogle = () => new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] });

  let mainThreadId = '';
  let otherThreadId = '';
  let childThreadId = '';
  let hybridThreadId = '';
  const privateRuntimePng = runtimeDir + '/private.png';
  const privateDataPng = dataDir + '/attachments/leak.png';
  const privateAgyPng = home + '/generated-images/foreign/out.png';

  const startApp = async () => {
    const codex = makeCodex();
    let historyReadCalls = 0;
    let historyDelayMs = 0;
    const rawCall = codex.call.bind(codex);
    codex.call = async (method, params = {}) => {
      if (method === 'thread/read' && params.includeTurns === true && historyDelayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, historyDelayMs));
      }
      const result = await rawCall(method, params);
      if (method === 'thread/read') {
        if (params.includeTurns === true) historyReadCalls++;
        else if (result?.thread && typeof result.thread === 'object') {
          return { ...result, thread: { ...(result.thread as Record<string, unknown>), turns: undefined } };
        }
      }
      return result;
    };
    const google = makeGoogle();
    const app = await serve({ roots: [dir], dataDir, runtimeDir, port: 0, adapter: codex, antigravity: google });
    const cookie = (await fetch(app.launchUrl, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]!;
    const post = (route: string, payload: unknown) => fetch(app.origin + route, {
      method: 'POST', headers: { cookie, origin: app.origin, 'content-type': 'application/json' }, body: JSON.stringify(payload),
    });
    const get = (route: string, threadId: string, target: string) => fetch(
      app.origin + '/api/files/' + route + '?' + new URLSearchParams({ threadId, target }),
      { headers: { cookie } },
    );
    return { app, codex, google, post, get, historyReads: () => historyReadCalls, setHistoryDelay: (ms: number) => { historyDelayMs = ms; } };
  };

  t.mock.method(RuntimeServers.prototype, 'isSubagent', (id: string) => Boolean(childThreadId) && id === childThreadId);

  {
    const { app, codex, post, get, historyReads, setHistoryDelay } = await startApp();
    try {
      await mkdir(path.dirname(privateDataPng), { recursive: true });
      await mkdir(path.dirname(privateAgyPng), { recursive: true });
      await writeFile(privateRuntimePng, pngA);
      await writeFile(privateDataPng, pngA);
      await writeFile(privateAgyPng, pngA);
      const inRootSecret = dir + '/secret.txt';
      await writeFile(inRootSecret, 'top-secret-text');
      const liveImg = outside + '/live-mid-turn.png';
      await writeFile(liveImg, pngB);

      const create = async (model = 'mock') => {
        const response = await post('/api/threads', { cwd: dir, model });
        assert.equal(response.status, 200);
        return (await response.json()).thread.id as string;
      };
      mainThreadId = await create();
      otherThreadId = await create();
      hybridThreadId = await create();

      // Mid-turn live imageView (before turn/completed) authorizes immediately from in-memory live state with zero history RPCs.
      const beforeLive = historyReads();
      codex.emit('notice', { method: 'turn/started', params: { threadId: mainThreadId, turn: { id: 'live-turn', status: 'inProgress', items: [] } } });
      codex.emit('notice', { method: 'item/completed', params: { threadId: mainThreadId, turnId: 'live-turn', item: { id: 'v-live', type: 'imageView', path: liveImg } } });
      const liveRes = await get('image', mainThreadId, liveImg);
      assert.equal(liveRes.status, 200);
      assert.deepEqual(Buffer.from(await liveRes.arrayBuffer()), pngB);
      assert.equal(historyReads(), beforeLive);

      // Record legitimate and adversarial imageView items on mainThreadId.
      await codex.call('mock/turn', {
        threadId: mainThreadId,
        items: [
          { id: 'v-ok', type: 'imageView', path: viewed },
          { id: 'v-fake', type: 'imageView', path: fakeImg },
          { id: 'v-deleted', type: 'imageView', path: deletedImg },
          { id: 'v-hidden', type: 'imageView', path: hiddenFile },
          { id: 'v-hidden-dir', type: 'imageView', path: hiddenDirImg },
          { id: 'v-link', type: 'imageView', path: linkFile },
          { id: 'v-link-dir', type: 'imageView', path: linkDirImg },
          { id: 'v-runtime', type: 'imageView', path: privateRuntimePng },
          { id: 'v-data', type: 'imageView', path: privateDataPng },
          { id: 'v-agy', type: 'imageView', path: privateAgyPng },
          { id: 'v-root-hidden', type: 'imageView', path: workspaceHidden },
          { id: 'msg-mention', type: 'agentMessage', text: `see ${sibling}` },
        ],
      });
      await rm(deletedImg);

      // Legitimate viewed out-of-root image succeeds for image, download, and ticketed download.
      for (const route of ['image', 'download']) {
        const res = await get(route, mainThreadId, viewed);
        assert.equal(res.status, 200, route);
        assert.equal(res.headers.get('content-type'), 'image/png');
        assert.deepEqual(Buffer.from(await res.arrayBuffer()), pngA);
      }
      const ticket = await post('/api/files/download-ticket', { threadId: mainThreadId, target: viewed });
      assert.equal(ticket.status, 200);
      const downloaded = await fetch(app.origin + (await ticket.json()).url);
      assert.equal(downloaded.status, 200);
      assert.equal(downloaded.headers.get('content-type'), 'image/png');
      assert.match(downloaded.headers.get('content-disposition')!, /^attachment/);
      assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), pngA);

      // An image-only download ticket cannot be redeemed as an ordinary in-root file if the target is swapped to a symlink.
      const swapTicket = await post('/api/files/download-ticket', { threadId: mainThreadId, target: viewed });
      assert.equal(swapTicket.status, 200);
      const swapUrl = app.origin + (await swapTicket.json()).url;
      await rm(viewed);
      await symlink(inRootSecret, viewed);
      try {
        assert.equal((await fetch(swapUrl)).status, 403);
      } finally {
        await rm(viewed);
        await writeFile(viewed, pngA);
      }

      // Non-image routes MUST still forbid out-of-root viewed images.
      assert.equal((await get('preview', mainThreadId, viewed)).status, 403);
      for (const action of ['open', 'reveal']) {
        assert.equal((await post('/api/files/' + action, { threadId: mainThreadId, target: viewed })).status, 403);
      }

      // Cross-thread isolation: otherThreadId cannot access mainThreadId's viewed image.
      for (const route of ['image', 'download']) {
        assert.equal((await get(route, otherThreadId, viewed)).status, 403, 'cross-thread ' + route);
      }
      assert.equal((await post('/api/files/download-ticket', { threadId: otherThreadId, target: viewed })).status, 403);

      // Hostile paths on mainThreadId MUST fail with exact expected statuses.
      for (const [target, status] of [
        [sibling, 403],
        [outside + '/real-sub/../diff-all.png', 403],
        [outside + '/./diff-all.png', 403],
        [outside + '//diff-all.png', 403],
        [viewed + ':1:1', 403],
        [hiddenFile, 403],
        [hiddenDirImg, 403],
        [linkFile, 403],
        [linkDirImg, 403],
        [workspaceEscape, 403],
        [workspaceHidden, 403],
        ['.hidden-in-root/pic.png', 403],
        [privateRuntimePng, 403],
        [privateDataPng, 403],
        [privateAgyPng, 403],
        [fakeImg, 415],
        [deletedImg, 404],
      ] as const) {
        for (const route of ['image', 'download']) {
          assert.equal((await get(route, mainThreadId, target)).status, status, `${route} ${target}`);
        }
        assert.equal((await post('/api/files/download-ticket', { threadId: mainThreadId, target })).status, status, `ticket ${target}`);
      }

      // Idle subagent thread (whose in-memory turns are genuinely compacted on turn/completed) coalesces concurrent reads.
      const agent = await codex.call('mock/agent', { threadId: mainThreadId, name: 'inspector' });
      childThreadId = (agent.thread as { id: string }).id;
      await codex.call('mock/turn', {
        threadId: childThreadId,
        items: [
          { id: 'cv-0', type: 'imageView', path: childImg0 },
          { id: 'cv-1', type: 'imageView', path: childImg1 },
        ],
      });
      await codex.call('mock/agentEvent', { threadId: childThreadId, status: 'completed' });
      const beforeChild = historyReads();
      setHistoryDelay(40);
      let c0: Response, c1: Response, cForbidden: Response;
      try {
        [c0, c1, cForbidden] = await Promise.all([
          get('image', childThreadId, childImg0),
          get('image', childThreadId, childImg1),
          get('image', childThreadId, sibling),
        ]);
      } finally {
        setHistoryDelay(0);
      }
      assert.equal(c0.status, 200);
      assert.deepEqual(Buffer.from(await c0.arrayBuffer()), pngA);
      assert.equal(c1.status, 200);
      assert.deepEqual(Buffer.from(await c1.arrayBuffer()), pngB);
      assert.equal(cForbidden.status, 403);
      assert.equal(historyReads() - beforeChild, 1, 'concurrent idle subagent image requests should coalesce into one history read');

      // Hybrid thread: Codex views out-of-root image, then switches to Antigravity; both logical GET and rewritten POST ticket work.
      await codex.call('mock/turn', {
        threadId: hybridThreadId,
        items: [{ id: 'hv-0', type: 'imageView', path: viewed }],
      });
      const switched = await post('/api/threads/' + hybridThreadId + '/turns', {
        text: 'switch to antigravity',
        attachments: [],
        settings: { model: 'antigravity/mock', effort: null, mode: 'default' },
      });
      assert.equal(switched.status, 200, await switched.text());
      const hImg = await get('image', hybridThreadId, viewed);
      assert.equal(hImg.status, 200);
      assert.deepEqual(Buffer.from(await hImg.arrayBuffer()), pngA);
      const hTicket = await post('/api/files/download-ticket', { threadId: hybridThreadId, target: viewed });
      assert.equal(hTicket.status, 200);
      const hDownload = await fetch(app.origin + (await hTicket.json()).url);
      assert.equal(hDownload.status, 200);
      assert.deepEqual(Buffer.from(await hDownload.arrayBuffer()), pngA);
      assert.equal((await get('image', hybridThreadId, sibling)).status, 403);
    } finally {
      await app.stop();
    }
  }

  // After a cold server restart (thread not opened and includeTurns:false strips turns), persisted imageView paths still authorize cleanly.
  {
    const { app, get, historyReads } = await startApp();
    try {
      const beforeRestartRead = historyReads();
      const restarted = await get('image', mainThreadId, viewed);
      assert.equal(restarted.status, 200);
      assert.deepEqual(Buffer.from(await restarted.arrayBuffer()), pngA);
      assert.equal(historyReads() - beforeRestartRead, 1, 'cold restart should fall back to persisted history read');
      assert.equal((await get('image', mainThreadId, sibling)).status, 403);
      assert.equal((await get('image', otherThreadId, viewed)).status, 403);
    } finally {
      await app.stop();
    }
  }
});
