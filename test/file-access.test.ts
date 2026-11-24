import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { openMountedFile, sshfsMounted, fileAccessConfig } from '../server/file-access.ts';
import { mountUnit } from '../scripts/file-access.ts';
import type { HostPeer } from '../shared/hosts.ts';

test('mounted opening enforces host roots and actual SSHFS source before invoking native Windows I/O', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'file-access-')), mount = dir + '/remote mount';
  await mkdir(mount + '/projects', { recursive: true }); await writeFile(mount + '/projects/空格 文件 [1].txt', 'content');
  await mkdir(dir + '/local'); await writeFile(dir + '/local/本机 file.txt', 'local');
  await mkdir(dir + '/private'); await writeFile(dir + '/private/peer.json', 'private');
  await mkdir(mount + '/other'); await writeFile(mount + '/other/outside.txt', 'outside');
  await symlink('../other/outside.txt', mount + '/projects/escape.txt');
  const config = { localId: 'a', localRoots: [dir], hosts: { b: { remoteRoot: '/', mountPath: mount, roots: ['/projects'] } } };
  await writeFile(dir + '/files.json', JSON.stringify(config));
  await writeFile(dir + '/hosts.json', JSON.stringify({ id: 'a', peers: [{ id: 'b', ssh: 'host-b', runtimeDir: '/private' }] }));
  const info = '1 2 0:1 / ' + mount.replaceAll(' ', '\\040') + ' rw - fuse.sshfs host-b:/ rw';
  let opened = 0, converted = 0;
  const options = { privateRuntime: dir + '/private', mountInfo: async () => info,
    windowsPath: async (value: string) => { converted++; return '\\\\wsl.localhost\\Ubuntu\\' + value.slice(1).replaceAll('/', '\\'); },
    opener: async (_value: string, _reveal = false) => { opened++; },
  };
  try {
    await assert.rejects(openMountedFile(dir, { hostId: 'b', path: '/projects/空格 文件 [1].txt' }, { ...options, mountInfo: async () => '' }), /挂载未就绪/);
    await assert.rejects(openMountedFile(dir, { hostId: 'b', path: '/projects/空格 文件 [1].txt' }, { ...options, mountInfo: async () => info.replace('host-b:/', 'wrong-host:/') }), /挂载未就绪/);
    assert.equal(opened, 0); assert.equal(converted, 0);
    await assert.rejects(openMountedFile(dir, { hostId: 'b', path: '/other/outside.txt' }, options), /授权/);
    await assert.rejects(openMountedFile(dir, { hostId: 'b', path: '/projects/../other/outside.txt' }, options), /授权/);
    await assert.rejects(openMountedFile(dir, { hostId: 'b', path: '/projects/.secret' }, options), /私有/);
    await assert.rejects(openMountedFile(dir, { hostId: 'b', path: '/projects/escape.txt' }, options), /授权/);
    const resolved = await openMountedFile(dir, { hostId: 'b', path: '/projects/空格 文件 [1].txt', resolveOnly: true }, options);
    assert.ok(resolved.path.endsWith('projects\\空格 文件 [1].txt')); assert.equal(opened, 0);
    await openMountedFile(dir, { hostId: 'b', path: '/projects/空格 文件 [1].txt', reveal: true }, options); assert.equal(opened, 1);
    await openMountedFile(dir, { hostId: 'a', path: dir + '/local/本机 file.txt' }, options); assert.equal(opened, 2);
    await assert.rejects(openMountedFile(dir, { hostId: 'a', path: dir + '/private/peer.json' }, options), /私有/);
    await assert.rejects(openMountedFile(dir, { hostId: 'b', path: 'relative.txt' }, options), /无效/);
    await assert.rejects(openMountedFile(dir, { hostId: 'unknown', path: '/projects/file.txt' }, options), /尚未配置/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('mount metadata parsing and service generation preserve spaces, foreground ownership and SSH identity boundaries', () => {
  assert.equal(sshfsMounted('1 2 0:1 / /a\\040b rw - fuse.sshfs host:/x\\040y rw', '/a b', 'host:/x y'), true);
  assert.equal(sshfsMounted('1 2 0:1 / /a rw - ext4 host:/ rw', '/a', 'host:/'), false);
  assert.throws(() => fileAccessConfig({ localId: 'a', localRoots: [], hosts: { b: { mountPath: 'relative', remoteRoot: '/', roots: [] } } }));
  const unit = mountUnit({ id: 'b', ssh: 'host-b' } as HostPeer, { remoteRoot: '/', mountPath: '/home/a/Workstations/中文 b', roots: ['/p'] }, '/data dir');
  assert.ok(unit.includes('"/usr/bin/sshfs" "-f"')); assert.ok(unit.includes('allow_other,default_permissions'));
  assert.ok(unit.includes('"/home/a/Workstations/中文 b"')); assert.ok(unit.includes('After=codex-viewer.service'));
  assert.ok(!unit.includes('Requires=codex-viewer')); assert.ok(unit.includes('StartLimitIntervalSec=0'));
  assert.throws(() => mountUnit({ id: 'b', ssh: '-oProxyCommand=bad' } as HostPeer, { remoteRoot: '/', mountPath: '/m', roots: [] }, '/d'));
});
