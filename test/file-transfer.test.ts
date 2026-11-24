import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { FileTransfers, transferReceiver } from '../server/file-transfer.ts';
import type { TransferLauncher } from '../server/file-transfer.ts';
import type { SendFileRequest } from '../shared/file-transfer.ts';

async function setup(t: TestContext, stalledMetadata = false) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'viewer-file-transfer-'));
  const destination = root + '/target project 中文', runtime = root + '/run';
  await mkdir(destination); await mkdir(runtime);
  const token = 'a'.repeat(43);
  const server = createServer((req, res) => {
    void (async () => {
      assert.equal(req.headers.authorization, 'Bearer ' + token);
      const u = new URL(req.url!, 'http://localhost');
      if (stalledMetadata && u.pathname === '/api/host') return;
      res.setHeader('content-type', 'application/json');
      if (u.pathname === '/api/host') return res.end(JSON.stringify({ id: 'target-b', protocolVersion: 1 }));
      if (u.pathname === '/api/directories') {
        let selected = null;
        if (u.searchParams.has('path')) {
          selected = await realpath(u.searchParams.get('path')!);
          const relative = path.relative(destination, selected);
          if (relative === '..' || relative.startsWith('../') || path.isAbsolute(relative) || !(await stat(selected)).isDirectory()) { res.statusCode = 403; return res.end('{}'); }
        }
        return res.end(JSON.stringify({ roots: [destination], path: selected, directories: [destination] }));
      }
      res.statusCode = 404; res.end('{}');
    })().catch(() => { res.statusCode = 403; res.end('{}'); });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  await writeFile(runtime + '/peer.json', JSON.stringify({ id: 'target-b', protocolVersion: 1, origin: 'http://127.0.0.1:' + port, token }));
  const peer = { id: 'target-b', name: '目标电脑', ssh: 'configured-b', port, runtimeDir: runtime };
  const launches: ('send' | 'status')[] = [];
  const launcher: TransferLauncher = (_peer, metadata) => {
    assert.equal(_peer, peer); launches.push(metadata.action);
    return spawn(process.execPath, ['--input-type=module', '-e', transferReceiver, '--', Buffer.from(JSON.stringify(metadata)).toString('base64url')], { env: { ...process.env, XDG_STATE_HOME: root + '/private-state' }, stdio: ['pipe', 'pipe', 'pipe'] });
  };
  const instances: FileTransfers[] = [];
  const create = (overrides: { launch?: TransferLauncher; dataDir?: string } = {}) => {
    const transfers = new FileTransfers({ dataDir: overrides.dataDir || root + '/source-data', sourceHostId: 'source-a', peers: [peer], launch: overrides.launch || launcher }); instances.push(transfers); return transfers;
  };
  t.after(async () => { for (const transfers of instances) transfers.stop(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true, force: true }); });
  const request = (target: string, directory?: string): SendFileRequest => ({ threadId: 'thread-on-a', target, destinationHostId: peer.id, operationId: randomUUID(), ...(directory === undefined ? {} : { directory }) });
  return { root, destination, peer, launcher, launches, create, request };
}

async function finish(transfers: FileTransfers, id: string) {
  while (transfers.busy) await delay(5);
  return transfers.status(id);
}

test('streams files larger than 25 MiB with complete bytes and SHA256; duplicate requests reuse the receipt', async t => {
  const f = await setup(t), source = f.root + '/space 中文 \' " $().txt';
  const content = Buffer.alloc(25 * 1024 * 1024 + 13, 73); await writeFile(source, content);
  const transfers = f.create(), request = f.request(source);
  const first = await transfers.send(request, async () => source);
  assert.ok(['preparing', 'transferring'].includes(first.state));
  const result = await finish(transfers, request.operationId);
  assert.equal(result.state, 'completed', result.error);
  assert.equal(result.directory, f.destination + '/Inbox');
  assert.equal(result.destinationName, path.basename(source));
  assert.deepEqual(await readFile(result.destinationPath!), content);
  assert.deepEqual(await readFile(source), content);
  assert.equal(result.sha256, createHash('sha256').update(content).digest('hex'));
  const duplicate = await transfers.send(request, async () => { throw Error('must not read source again'); });
  assert.equal(duplicate.destinationPath, result.destinationPath); assert.deepEqual(f.launches, ['send']);
  await assert.rejects(transfers.send({ ...request, target: source + '-other' }, async () => source), /传输标识/);
});

test('same-name files remain distinct and an explicitly selected project directory is honored', async t => {
  const f = await setup(t), source = f.root + '/report.txt', project = f.destination + '/selected project'; await mkdir(project);
  await writeFile(source, 'new'); await writeFile(project + '/report.txt', 'existing');
  const transfers = f.create(), request = f.request(source, project);
  await transfers.send(request, async () => source); const result = await finish(transfers, request.operationId);
  assert.equal(result.state, 'completed', result.error); assert.equal(result.destinationName, 'report (2).txt');
  assert.equal(await readFile(project + '/report.txt', 'utf8'), 'existing'); assert.equal(await readFile(result.destinationPath!, 'utf8'), 'new');
});

test('receiver rejects a directory outside authorized roots, including an Inbox symlink escape', async t => {
  const f = await setup(t), source = f.root + '/source.txt', outside = f.root + '/outside'; await writeFile(source, 'x'); await mkdir(outside);
  const transfers = f.create(), first = f.request(source, outside);
  await transfers.send(first, async () => source); assert.equal((await finish(transfers, first.operationId)).state, 'failed');
  await symlink(outside, f.destination + '/Inbox'); const second = f.request(source);
  await transfers.send(second, async () => source); assert.equal((await finish(transfers, second.operationId)).state, 'failed');
  assert.deepEqual(await readdir(outside), []);
  await assert.rejects(transfers.send(f.request(f.destination), async () => f.destination), /普通文件/);
});

test('source mutation detected after receiver readiness prevents publication and preserves source', async t => {
  const f = await setup(t), source = f.root + '/changing.txt'; await writeFile(source, 'before');
  const launcher: TransferLauncher = (peer, metadata) => {
    const child = f.launcher(peer, metadata); let changed = false;
    child.stdout.on('data', chunk => { if (!changed && chunk.toString().includes('"type":"ready"')) { changed = true; writeFileSync(source, 'after!'); } });
    return child;
  };
  const transfers = f.create({ launch: launcher }), request = f.request(source);
  await transfers.send(request, async () => source); const result = await finish(transfers, request.operationId);
  assert.equal(result.state, 'failed', result.error); assert.match(result.error!, /源文件/);
  assert.deepEqual(await readdir(f.destination + '/Inbox'), []); assert.equal(await readFile(source, 'utf8'), 'after!');
});

test('a lost completion response is reconciled by status only; duplicate operation never retransmits', async t => {
  const f = await setup(t), source = f.root + '/unknown.txt'; await writeFile(source, 'unique payload');
  let sends = 0, queries = 0;
  const launcher: TransferLauncher = (peer, metadata) => {
    if (metadata.action === 'status') { queries++; return f.launcher(peer, metadata); }
    sends++;
    const script = `import{spawn}from'node:child_process';const c=spawn(process.execPath,['--input-type=module','-e',${JSON.stringify(transferReceiver)},'--',${JSON.stringify(Buffer.from(JSON.stringify(metadata)).toString('base64url'))}],{stdio:['pipe','pipe','pipe']});process.stdin.pipe(c.stdin);c.stderr.pipe(process.stderr);let b='';c.stdout.on('data',x=>{b+=x;let i;while((i=b.indexOf('\\n'))>=0){const line=b.slice(0,i);b=b.slice(i+1);if(JSON.parse(line).type!=='receipt')console.log(line)}});c.on('close',n=>process.exit(n||0));`;
    return spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, XDG_STATE_HOME: f.root + '/private-state' }, stdio: ['pipe', 'pipe', 'pipe'] });
  };
  const transfers = f.create({ launch: launcher }), request = f.request(source);
  await transfers.send(request, async () => source); while (transfers.busy) await delay(5);
  const local = JSON.parse(await readFile(f.root + '/source-data/file-transfers/' + request.operationId + '.json', 'utf8'));
  assert.equal(local.transfer.state, 'unknown');
  const reconciled = await transfers.send(request, async () => { throw Error('duplicate must not read source'); });
  assert.equal(reconciled.state, 'completed', reconciled.error); assert.equal(sends, 1); assert.equal(queries, 1);
  assert.deepEqual(await readdir(f.destination + '/Inbox'), ['unknown.txt']);
});

test('offline destination stays unknown across duplicate requests without another send', async t => {
  const f = await setup(t), source = f.root + '/offline.txt'; await writeFile(source, 'x'); const actions: string[] = [];
  const launcher: TransferLauncher = (_peer, metadata) => { actions.push(metadata.action); return spawn(process.execPath, ['-e', 'process.exit(255)'], { stdio: ['pipe', 'pipe', 'pipe'] }); };
  const transfers = f.create({ launch: launcher }), request = f.request(source);
  await transfers.send(request, async () => source); const first = await finish(transfers, request.operationId); assert.equal(first.state, 'unknown');
  const duplicate = await transfers.send(request, async () => source); assert.equal(duplicate.state, 'unknown');
  assert.equal(actions.filter(x => x === 'send').length, 1); assert.ok(actions.filter(x => x === 'status').length >= 1);
});

test('status identifies a file published just before a crashed receipt commit without republishing', async t => {
  const f = await setup(t), source = f.root + '/crash-window.txt'; await writeFile(source, 'published once');
  let sends = 0;
  const launcher: TransferLauncher = (peer, metadata) => {
    if (metadata.action === 'status') return f.launcher(peer, metadata);
    sends++;
    const script = transferReceiver.replace("await dirHandle.sync();await save({...receipt,stage:'completed'})", 'await dirHandle.sync();process.exit(77);await save({...receipt,stage:\'completed\'})');
    assert.notEqual(script, transferReceiver);
    return spawn(process.execPath, ['--input-type=module', '-e', script, '--', Buffer.from(JSON.stringify(metadata)).toString('base64url')], { env: { ...process.env, XDG_STATE_HOME: f.root + '/private-state' }, stdio: ['pipe', 'pipe', 'pipe'] });
  };
  const transfers = f.create({ launch: launcher }), request = f.request(source);
  await transfers.send(request, async () => source); const result = await finish(transfers, request.operationId);
  assert.equal(result.state, 'completed', result.error); assert.equal(sends, 1);
  assert.equal(await readFile(result.destinationPath!, 'utf8'), 'published once');
  assert.deepEqual(await readdir(f.destination + '/Inbox'), ['crash-window.txt']);
});

test('a stalled target metadata response fails that preparation attempt and releases the active transfer', { timeout: 20_000 }, async t => {
  const f = await setup(t, true), source = f.root + '/stalled.txt'; await writeFile(source, 'x');
  const transfers = f.create(), request = f.request(source);
  await transfers.send(request, async () => source); const result = await finish(transfers, request.operationId);
  assert.equal(result.state, 'failed', result.error); assert.equal(transfers.busy, false);
  assert.deepEqual(await readdir(f.destination), []);
});

test('receipt storage failure after transfer starts retains its operation in memory and recovers without retransmitting', async t => {
  const f = await setup(t), source = f.root + '/receipt-write-failure.txt'; await writeFile(source, 'must be sent exactly once');
  const receiptDirectory = f.root + '/source-data/file-transfers/';
  const originalWrite = fsPromises.writeFile, originalRead = fsPromises.readFile;
  let failStorage = false, failedWrites = 0;
  t.mock.method(fsPromises, 'writeFile', (...args: Parameters<typeof fsPromises.writeFile>) => {
    if (failStorage && String(args[0]).startsWith(receiptDirectory)) { failedWrites++; return Promise.reject(Object.assign(Error('simulated full receipt disk'), { code: 'ENOSPC' })); }
    return originalWrite(...args);
  });
  t.mock.method(fsPromises, 'readFile', (...args: Parameters<typeof fsPromises.readFile>) => {
    if (failStorage && String(args[0]).startsWith(receiptDirectory)) return Promise.reject(Object.assign(Error('simulated unreadable receipt directory'), { code: 'EACCES' }));
    return originalRead(...args);
  });
  syncBuiltinESMExports();
  try {
    const transfers = f.create({ launch: (peer, metadata) => {
      const child = f.launcher(peer, metadata);
      child.stdout.on('data', chunk => { if (metadata.action === 'send' && chunk.toString().includes('"type":"ready"')) failStorage = true; });
      return child;
    } }), request = f.request(source);
    await transfers.send(request, async () => source);
    while (transfers.busy) await delay(5);
    assert.ok(failedWrites >= 2, 'progress and final receipt writes must both fail');
    const failedPersistence = await transfers.status(request.operationId);
    assert.equal(failedPersistence.state, 'completed', failedPersistence.error); assert.equal(transfers.busy, false);
    assert.match(failedPersistence.error!, /ENOSPC/); assert.ok(failedPersistence.error!.includes(request.operationId));
    const duplicate = await transfers.send(request, async () => { throw Error('must not reread or resend source'); });
    assert.equal(duplicate.destinationPath, failedPersistence.destinationPath);
    await assert.rejects(transfers.send({ ...request, target: source + '.different' }, async () => source), /传输标识/);
    assert.equal(f.launches.filter(action => action === 'send').length, 1);
    assert.ok(f.launches.filter(action => action === 'status').length >= 1);
    assert.deepEqual(await readdir(f.destination + '/Inbox'), ['receipt-write-failure.txt']);
    failStorage = false;
    const recovered = await transfers.status(request.operationId);
    assert.equal(recovered.state, 'completed'); assert.equal(recovered.error, undefined);
    const persisted = JSON.parse(await readFile(receiptDirectory + request.operationId + '.json', 'utf8'));
    assert.equal(persisted.transfer.state, 'completed'); assert.equal(persisted.fingerprint, createHash('sha256').update(JSON.stringify([request.threadId, request.target, request.destinationHostId, null])).digest('hex'));
    assert.equal(f.launches.filter(action => action === 'send').length, 1);
    assert.equal(await readFile(recovered.destinationPath!, 'utf8'), 'must be sent exactly once');
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});
