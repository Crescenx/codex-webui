import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { serve } from '../server/main.ts';
import { AppServer } from '../server/adapter.ts';
import { transferReceiver } from '../server/file-transfer.ts';
import { peerCredentialsFrom } from '../shared/hosts.ts';

test('file send routes preserve native authentication, source authorization and remote directory validation', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'viewer-file-send-api-'));
  const aRoot = root + '/project-a', bRoot = root + '/project-b';
  await mkdir(aRoot); await mkdir(bRoot);
  const fake = () => new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] });
  const b = await serve({ roots: [bRoot], dataDir: root + '/b-data', runtimeDir: root + '/b-run', port: 0, adapter: fake(), antigravity: false });
  const bc = async () => peerCredentialsFrom(JSON.parse(await readFile(root + '/b-run/peer.json', 'utf8')));
  const remote = await bc();
  await mkdir(root + '/a-data');
  await writeFile(root + '/a-data/hosts.json', JSON.stringify({ id: 'source-a', name: 'A', peers: [{ id: remote.id, name: 'B', ssh: 'configured-b', port: Number(new URL(b.origin).port), runtimeDir: root + '/b-run' }] }));
  const a = await serve({ roots: [aRoot], dataDir: root + '/a-data', runtimeDir: root + '/a-run', port: 0, adapter: fake(), antigravity: false,
    hostTransport: async () => ({ origin: b.origin, credentials: bc, close() {} }),
    fileTransferLauncher: (_peer, metadata) => spawn(process.execPath, ['--input-type=module', '-e', transferReceiver, '--', Buffer.from(JSON.stringify(metadata)).toString('base64url')], { env: { ...process.env, XDG_STATE_HOME: root + '/state' }, stdio: ['pipe', 'pipe', 'pipe'] }),
  });
  try {
    const ac = peerCredentialsFrom(JSON.parse(await readFile(root + '/a-run/peer.json', 'utf8')));
    const headers = { authorization: 'Bearer ' + ac.token, origin: a.origin, 'content-type': 'application/json' };
    const post = (route: string, body: unknown) => fetch(a.origin + route, { method: 'POST', headers, body: JSON.stringify(body) });
    const created = await post('/api/threads', { cwd: aRoot }); assert.equal(created.status, 200);
    const { thread } = await created.json();
    await writeFile(aRoot + '/visible.txt', 'route and receiver verified');
    await writeFile(aRoot + '/.private.txt', 'must stay private');
    await writeFile(root + '/outside.txt', 'outside root');
    const request = { threadId: thread.id, target: 'visible.txt', destinationHostId: remote.id, operationId: randomUUID() };
    assert.equal((await fetch(a.origin + '/api/files/send', { method: 'POST', headers: { origin: a.origin, 'content-type': 'application/json' }, body: JSON.stringify(request) })).status, 401);
    assert.equal((await post('/api/files/send', { ...request, destinationHostId: 'unconfigured' })).status, 400);
    assert.equal((await post('/api/files/send', { ...request, operationId: randomUUID(), target: '.private.txt' })).status, 403);
    assert.equal((await post('/api/files/send', { ...request, operationId: randomUUID(), target: root + '/outside.txt' })).status, 403);
    assert.equal((await post('/api/files/send', { ...request, operationId: randomUUID(), target: aRoot })).status, 400);
    // Node credentials still cannot traverse another host gateway or open this entry computer's desktop.
    assert.equal((await post('/api/hosts/' + remote.id + '/files/send', request)).status, 403);
    assert.equal((await post('/api/files/open-mounted', { hostId: ac.id, path: aRoot + '/visible.txt', resolveOnly: true })).status, 403);
    const sent = await post('/api/files/send', request); assert.equal(sent.status, 202, await sent.clone().text());
    let result = await sent.json();
    while (['preparing', 'transferring'].includes(result.state)) { await delay(5); const status = await fetch(a.origin + '/api/files/transfers/' + request.operationId, { headers }); assert.equal(status.status, 200); result = await status.json(); }
    assert.equal(result.state, 'completed', result.error);
    assert.equal(result.directory, bRoot + '/Inbox'); assert.equal(await readFile(result.destinationPath, 'utf8'), 'route and receiver verified');
    const duplicate = await post('/api/files/send', request); assert.equal(duplicate.status, 200); assert.equal((await duplicate.json()).destinationPath, result.destinationPath);
    const attachmentIds: string[] = [];
    for (let index = 0; index < 11; index++) {
      const upload = await fetch(a.origin + '/api/attachments?name=' + index + '.txt', { method: 'POST', headers: { ...headers, 'content-type': 'application/octet-stream' }, body: 'generated attachment ' + index });
      assert.equal(upload.status, 200); attachmentIds.push((await upload.json()).id);
    }
    const turn = await post('/api/threads/' + thread.id + '/turns', { text: 'Read the generated attachments.', attachments: attachmentIds, skills: [], delivery: 'start' });
    assert.equal(turn.status, 200, await turn.clone().text());
  } finally { await a.stop(); await b.stop(); await rm(root, { recursive: true, force: true }); }
});
