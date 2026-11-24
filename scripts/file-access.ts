import { readFile, writeFile, mkdir, rename, copyFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { request } from 'node:http';
import { promisify, parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { sshTransport } from '../server/hosts.ts';
import { hostProtocolVersion, peerCredentialsFrom } from '../shared/hosts.ts';
import type { HostsConfig, HostPeer, PeerCredentials } from '../shared/hosts.ts';
import { fileAccessConfig, openMountedFile, sshfsMounted } from '../server/file-access.ts';
import type { FileAccessConfig, FileMount } from '../server/file-access.ts';
import { loadWorkstationEnvironment, waitForProxy } from '../server/proxy-ready.ts';
import { psQuote } from './open.ts';

const exec = promisify(execFile);
const project = fileURLToPath(new URL('..', import.meta.url));
const unitQuote = (value: string) => '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%').replaceAll('\n', '\\n') + '"';
export const mountUnitName = (id: string) => 'codex-files-' + id + '.service';
export function mountUnit(peer: HostPeer, mount: FileMount, dataDir: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(peer.id) || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(peer.ssh)) throw Error('Invalid SSH identity');
  const args = ['/usr/bin/sshfs', '-f', peer.ssh + ':' + mount.remoteRoot, mount.mountPath, '-o', 'allow_other,default_permissions,reconnect,transform_symlinks,BatchMode=yes,StrictHostKeyChecking=yes,ConnectTimeout=10,ServerAliveInterval=15,ServerAliveCountMax=3'];
  return `[Unit]\nDescription=Codex remote files ${peer.id}\nAfter=codex-viewer.service\nStartLimitIntervalSec=0\n\n[Service]\nType=simple\nExecStartPre=${[process.execPath, path.join(project, 'scripts/file-access.ts'), 'prepare', '--data-dir', dataDir].map(unitQuote).join(' ')}\nExecStart=${args.map(unitQuote).join(' ')}\nExecStop=${['/usr/bin/fusermount3', '-u', mount.mountPath].map(unitQuote).join(' ')}\nEnvironment=VIEWER_REQUIRE_PROXY=1\nEnvironmentFile=-%h/.config/workstation/environment\nRestart=on-failure\nRestartSec=3\nTimeoutStartSec=infinity\n\n[Install]\nWantedBy=default.target\n`;
}
async function windows(script: string) {
  const result = await exec(process.env.VIEWER_PWSH || 'pwsh.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from("$ErrorActionPreference='Stop'\n[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)\n" + script, 'utf16le').toString('base64')]);
  return result.stdout.trim();
}
async function ensureFuse() {
  const distro = process.env.WSL_DISTRO_NAME; if (!distro) throw Error('Install file access inside WSL.');
  const command = `set -eu\nif ! command -v sshfs >/dev/null; then DEBIAN_FRONTEND=noninteractive apt-get install --yes --no-install-recommends sshfs; fi\nif ! grep -Eq '^[[:space:]]*user_allow_other[[:space:]]*$' /etc/fuse.conf; then backup=/etc/fuse.conf.codex-files-${Date.now()}.bak; test ! -e "$backup"; cp -a /etc/fuse.conf "$backup"; printf '\\nuser_allow_other\\n' >> /etc/fuse.conf; printf 'FUSE_BACKUP=%s\\n' "$backup"; fi\nsshfs --version`;
  const args = ['-d', distro, '-u', 'root', '-e', '/bin/sh', '-c', command];
  const output = await windows('& "$env:WINDIR\\System32\\wsl.exe" ' + args.map(psQuote).join(' ') + '\nif($LASTEXITCODE -ne 0){throw "FUSE installation failed"}');
  console.log(output); return output;
}
async function privateRead(origin: string, credentials: PeerCredentials, endpoint: string) {
  return new Promise<unknown>((resolve, reject) => {
    const req = request(new URL(endpoint, origin), { headers: { host: new URL(credentials.origin).host, origin: credentials.origin, authorization: 'Bearer ' + credentials.token }, signal: AbortSignal.timeout(10_000) }, res => {
      let text = ''; res.setEncoding('utf8'); res.on('data', part => { text += part; }); res.once('error', reject);
      res.once('end', () => { if (res.statusCode !== 200) { reject(Error('Private node API unavailable: HTTP ' + res.statusCode)); return; } try { resolve(JSON.parse(text)); } catch { reject(Error('Invalid node metadata')); } });
    }); req.once('error', reject); req.end();
  });
}
async function rootsFor(id: string, origin: string, credentials: PeerCredentials) {
  if (credentials.id !== id || credentials.protocolVersion !== hostProtocolVersion) throw Error('Node identity or protocol mismatch');
  const host = await privateRead(origin, credentials, '/api/host') as { id: string; protocolVersion: number };
  if (host.id !== id || host.protocolVersion !== hostProtocolVersion) throw Error('Node handshake mismatch');
  const data = await privateRead(origin, credentials, '/api/directories') as { roots: string[] };
  if (!Array.isArray(data.roots) || !data.roots.every(p => typeof p === 'string' && path.posix.isAbsolute(p))) throw Error('Invalid authorized roots');
  return data.roots;
}
export async function installFileAccess(dataDir: string, options: { peer?: string; remoteRoot?: string; replace?: boolean } = {}) {
  const hosts = JSON.parse(await readFile(path.join(dataDir, 'hosts.json'), 'utf8')) as HostsConfig;
  const runtimeDir = path.join(process.env.XDG_RUNTIME_DIR || '/run/user/' + process.getuid!(), 'codex-viewer-' + process.getuid!());
  const local = peerCredentialsFrom(JSON.parse(await readFile(path.join(runtimeDir, 'peer.json'), 'utf8')));
  const localRoots = await rootsFor(hosts.id, local.origin, local);
  let previous: FileAccessConfig | undefined;
  try { previous = fileAccessConfig(JSON.parse(await readFile(path.join(dataDir, 'files.json'), 'utf8'))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (previous && previous.localId !== hosts.id) throw Error('Existing file access belongs to a different host');
  const config: FileAccessConfig = { localId: hosts.id, localRoots, hosts: { ...previous?.hosts } };
  const peers = hosts.peers.filter(p => !options.peer || p.id === options.peer);
  if (options.peer && !peers.length) throw Error('Unknown peer');
  for (const peer of peers) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(peer.ssh)) throw Error('Invalid SSH alias');
    const controller = new AbortController();
    let connection: Awaited<ReturnType<typeof sshTransport>> | undefined;
    try {
      connection = await sshTransport(peer, controller.signal);
      const credentials = peerCredentialsFrom(await connection.credentials());
      if (credentials.origin !== `http://127.0.0.1:${peer.port}`) throw Error('Unexpected peer origin');
      config.hosts[peer.id] = { remoteRoot: options.remoteRoot || previous?.hosts[peer.id]?.remoteRoot || '/', mountPath: path.join(os.homedir(), 'Workstations', peer.id), roots: await rootsFor(peer.id, connection.origin, credentials) };
    } finally { controller.abort(); connection?.close(); }
  }
  fileAccessConfig(config);
  const directory = path.join(os.homedir(), '.config/systemd/user'); await mkdir(directory, { recursive: true });
  const units = peers.map(peer => ({ name: mountUnitName(peer.id), mount: config.hosts[peer.id], content: mountUnit(peer, config.hosts[peer.id], dataDir) }));
  for (const unit of units) {
    let old: string | undefined; try { old = await readFile(path.join(directory, unit.name), 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (old !== undefined && old !== unit.content && !options.replace) throw Error('Existing mount unit differs; inspect and use --replace: ' + unit.name);
  }
  const changes = await ensureFuse(), stamp = Date.now();
  if (previous) await copyFile(path.join(dataDir, 'files.json'), path.join(dataDir, 'files.json.' + stamp + '.bak'));
  const temporary = path.join(dataDir, 'files.json.' + stamp + '.tmp');
  await writeFile(temporary, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 }); await rename(temporary, path.join(dataDir, 'files.json'));
  for (const unit of units) {
    const file = path.join(directory, unit.name);
    try { await copyFile(file, file + '.' + stamp + '.bak'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    await mkdir(unit.mount.mountPath, { recursive: true }); await writeFile(file, unit.content, { mode: 0o600 });
  }
  await exec('/usr/bin/systemctl', ['--user', 'daemon-reload']);
  if (units.length) await exec('/usr/bin/systemctl', ['--user', 'enable', '--now', '--no-block', ...units.map(u => u.name)]);
  const record = { installedAt: new Date().toISOString(), config: path.join(dataDir, 'files.json'), units: units.map(u => u.name), fuseChanges: changes, foreground: true };
  await writeFile(path.join(dataDir, 'file-access-installation.json'), JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
  return record;
}
async function check(dataDir: string, hostId?: string, source?: string) {
  const config = fileAccessConfig(JSON.parse(await readFile(path.join(dataDir, 'files.json'), 'utf8')));
  const hosts = hostId ? [hostId] : Object.keys(config.hosts);
  for (const id of hosts) {
    const file = source || (id === config.localId ? config.localRoots[0] : config.hosts[id]?.roots[0]);
    if (!file) throw Error('No authorized root for ' + id);
    const resolved = await openMountedFile(dataDir, { hostId: id, path: file, resolveOnly: true });
    const encoded = Buffer.from(resolved.path).toString('base64');
    const output = await windows(`$target=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))\nif(!(Test-Path -LiteralPath $target -ErrorAction Stop)){throw 'UNC file is not visible'}\n[PSCustomObject]@{path=$target;exists=$true;hash=$(if(Test-Path -LiteralPath $target -PathType Leaf){(Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash}else{$null})}|ConvertTo-Json -Compress`);
    console.log(JSON.stringify({ hostId: id, ...JSON.parse(output) }));
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { 'data-dir': { type: 'string' }, peer: { type: 'string' }, path: { type: 'string' }, 'remote-root': { type: 'string' }, replace: { type: 'boolean' }, 'self-check': { type: 'boolean' } } });
  if (values['self-check']) {
    assert.equal(sshfsMounted('1 2 0:1 / /home/a/Workstations/b rw - fuse.sshfs alias:/ rw', '/home/a/Workstations/b', 'alias:/'), true);
    assert.throws(() => mountUnit({ id: 'b', ssh: '-bad' } as HostPeer, { remoteRoot: '/', mountPath: '/a b', roots: ['/p'] }, '/d'));
    console.log('File access CLI checks passed.');
  } else {
    const dataDir = values['data-dir'] || path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local/share'), 'codex-viewer');
    if (positionals[0] === 'install') console.log(JSON.stringify(await installFileAccess(dataDir, { peer: values.peer, remoteRoot: values['remote-root'], replace: values.replace })));
    else if (positionals[0] === 'check') await check(dataDir, values.peer, values.path);
    else if (positionals[0] === 'prepare') {
      Object.assign(process.env, await loadWorkstationEnvironment(dataDir)); await waitForProxy(process.env);
    } else throw Error('Usage: file-access.ts install|check [--peer id] [--path /absolute/file]');
  }
}
