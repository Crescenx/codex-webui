import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { peerCredentialsFrom } from '../shared/hosts.ts';
import type { PeerCredentials } from '../shared/hosts.ts';

export const psQuote = (value: string) => "'" + value.replaceAll("'", "''") + "'";
export const holderCommand = 'while state=$(/usr/bin/systemctl --user show --property=ActiveState --value codex-viewer.service); do case "$state" in active|activating|reloading) /usr/bin/sleep 30;; *) break;; esac; done';
export function powershell(script: string) {
  return execFileSync(process.env.VIEWER_PWSH || 'pwsh.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from("$ProgressPreference = 'SilentlyContinue'\n" + script, 'utf16le').toString('base64')],
    { encoding: 'utf8', timeout: 30_000 }).trim();
}

export function launchUrl(text: string) {
  const url = text.trim();
  if (!/^http:\/\/127\.0\.0\.1:[0-9]{1,5}\/\?token=[A-Za-z0-9_-]{43}$/.test(url)) throw new Error('Invalid local launch URL');
  const port = Number(new URL(url).port || 80);
  if (port < 1 || port > 65535) throw new Error('Invalid local port');
  return url;
}

export async function readPeerCredentials(runtimeDir: string): Promise<PeerCredentials | undefined> {
  try { return peerCredentialsFrom(JSON.parse(await readFile(path.join(runtimeDir, 'peer.json'), 'utf8'))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
}

export async function waitForViewer(file: string, timeout = Infinity, signal?: AbortSignal) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const text = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    if (text) {
      const url = launchUrl(text);
      const origin = new URL(url).origin;
      const peer = await readPeerCredentials(path.dirname(file));
      if (peer && peer.origin !== origin) { await delay(250, undefined, { signal }); continue; }
      const attempt = AbortSignal.timeout(Math.max(1, Math.min(2000, deadline - Date.now())));
      const response = await fetch(origin + (peer ? '/api/host' : '/healthz'), { headers: peer ? { authorization: 'Bearer ' + peer.token } : {}, redirect: 'manual', signal: signal ? AbortSignal.any([signal, attempt]) : attempt }).catch(() => undefined);
      const metadata = response?.ok ? await response.json().catch(() => undefined) : undefined;
      if (response && !response.ok) await response.body?.cancel();
      signal?.throwIfAborted();
      if (response?.status === 200 && (peer ? metadata?.id === peer.id && metadata?.protocolVersion === peer.protocolVersion : metadata?.ok === true)) {
        const current = launchUrl(await readFile(file, 'utf8'));
        if (new URL(current).origin === origin) return current;
      }
    }
    await delay(250, undefined, { signal });
  }
  throw new Error('Codex Viewer did not become ready. Check: journalctl --user -u codex-viewer -n 30');
}

async function main() {
  process.env.XDG_RUNTIME_DIR ||= `/run/user/${process.getuid!()}`;
  process.env.DBUS_SESSION_BUS_ADDRESS ||= `unix:path=${process.env.XDG_RUNTIME_DIR}/bus`;
  const controller = new AbortController();
  for (const event of ['SIGINT', 'SIGTERM'] as const) process.once(event, () => controller.abort());
  const checking = process.argv.includes('--check');
  const timer = checking ? setTimeout(() => controller.abort(new Error('Viewer diagnostic check timed out; background startup may still be waiting for the proxy')), 60_000) : undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn('/usr/bin/systemctl', ['--user', 'start', 'codex-viewer.service'], { stdio: 'inherit', signal: controller.signal });
      child.once('error', reject); child.once('close', code => code === 0 ? resolve() : reject(new Error('Viewer service failed to start. Check: journalctl --user -u codex-viewer -n 30')));
    });
    const runtime = path.join(process.env.XDG_RUNTIME_DIR, `codex-viewer-${process.getuid!()}`);
    const url = await waitForViewer(path.join(runtime, 'url'), Infinity, controller.signal);
    console.log('Codex Viewer is ready.');
    if (checking || process.argv.includes('--ready-only')) return;
    if (!process.argv.includes('--background')) powershell(`$ErrorActionPreference = 'Stop'; Start-Process -FilePath ${psQuote(url)}`);
    if (process.argv.includes('--open-only')) return;
    // WSL systemd services alone do not keep the distro alive. One holder serves all shortcut clicks.
    const holder = spawnSync('/usr/bin/flock', ['--nonblock', '--conflict-exit-code', '73', path.join(runtime, 'launcher.lock'),
      '/bin/sh', '-c', holderCommand], { stdio: 'ignore' });
    if (holder.error) throw holder.error;
    if (holder.status !== 0 && holder.status !== 73) throw new Error('Could not keep WSL running for Codex Viewer');
  } finally { clearTimeout(timer); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
