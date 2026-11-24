import { readFile, mkdir, writeFile, copyFile, cp, rename, readdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { launchUrl, readPeerCredentials } from './open.ts';

// The existing server decides whether every native task and approval is idle.
export async function activateWorkstation(options: { assets: string; destination: string; runtimeDir: string; statusFile: string; legacyCookie?: string }, signal?: AbortSignal) {
  await readFile(path.join(options.assets, 'index.html'));
  const status = async (phase: string, message: string) => {
    await mkdir(path.dirname(options.statusFile), { recursive: true });
    await writeFile(options.statusFile, JSON.stringify({ phase, message, updatedAt: new Date().toISOString() }) + '\n', { mode: 0o600 });
    console.log(message);
  };
  let legacyAuthentication: { origin: string; headers: Record<string, string> } | undefined;
  let pendingLegacyCookie = options.legacyCookie;
  let peerSeen = false;
  const cookiePattern = /^viewer(?:_[1-9][0-9]{0,4})?=[A-Za-z0-9_-]{43}$/;
  if (options.legacyCookie && !cookiePattern.test(options.legacyCookie)) throw Error('Invalid legacy Viewer cookie');
  async function authenticated() {
    const peer = await readPeerCredentials(options.runtimeDir);
    if (peer) { peerSeen = true; return { origin: peer.origin, headers: { authorization: 'Bearer ' + peer.token } as Record<string, string>, id: peer.id }; }
    if (peerSeen) throw Error('Viewer 节点凭据正在更新；未退回浏览器登录');
    if (legacyAuthentication) return legacyAuthentication;
    const url = launchUrl(await readFile(path.join(options.runtimeDir, 'url'), 'utf8'));
    if (pendingLegacyCookie) {
      legacyAuthentication = { origin: new URL(url).origin, headers: { cookie: pendingLegacyCookie } };
      pendingLegacyCookie = undefined;
      return legacyAuthentication;
    }
    // Only the pre-peer-auth migration needs a browser session; busy polling reuses it.
    const login = await fetch(url, { redirect: 'manual', signal: AbortSignal.any([AbortSignal.timeout(10000), ...(signal ? [signal] : [])]) });
    const cookie = login.headers.get('set-cookie')?.split(';')[0];
    await login.body?.cancel();
    if (login.status !== 303 || login.headers.get('location') !== '/' || !cookie || !cookiePattern.test(cookie)) throw Error('Viewer 旧版迁移登录未就绪');
    legacyAuthentication = { origin: new URL(url).origin, headers: { cookie } };
    return legacyAuthentication;
  }
  try {
    await status('waiting-idle', '等待 Viewer 确认全部任务空闲；现有执行保持不变。');
    for (;;) {
      signal?.throwIfAborted();
      const { origin, headers } = await authenticated();
      // A lost response is an unknown mutation: stop rather than request another restart.
      const response = await fetch(origin + '/api/restart', { method: 'POST', headers: { ...headers, origin, 'content-type': 'application/json' }, body: '{}', signal });
      const result = await response.json();
      if (response.status === 401) { legacyAuthentication = undefined; await delay(1000, undefined, { signal }); continue; }
      if (response.status === 409) { await delay(2000, undefined, { signal }); continue; }
      if (!response.ok) throw Error(`后端未接受更新（HTTP ${response.status}）：${result.error || '请检查服务日志'}`);
      break;
    }
    await status('waiting-ready', '后端已接受空闲重启，正在验证多机接口；没有重复提交重启。');
    for (;;) {
      signal?.throwIfAborted();
      try {
        const authentication = await authenticated();
        const { origin, headers } = authentication;
        const response = await fetch(origin + '/api/host', { headers, signal: AbortSignal.any([AbortSignal.timeout(10000), ...(signal ? [signal] : [])]) });
        const host = await response.json();
        if (response.status === 401) legacyAuthentication = undefined;
        if (response.ok && host.protocolVersion === 1 && typeof host.id === 'string' && (!('id' in authentication) || host.id === authentication.id)) break;
      } catch (error) { if (signal?.aborted) throw error; }
      await delay(1000, undefined, { signal });
    }
    await mkdir(options.destination, { recursive: true });
    for (const entry of await readdir(options.assets, { withFileTypes: true })) {
      if (entry.name === 'index.html') continue;
      await cp(path.join(options.assets, entry.name), path.join(options.destination, entry.name), { recursive: true });
    }
    const index = path.join(options.destination, `.index-${process.pid}.html`);
    await copyFile(path.join(options.assets, 'index.html'), index);
    await rename(index, path.join(options.destination, 'index.html'));
    await status('complete', '多机后端已验证，页面资源已切换；旧资源保留供已打开页面使用。');
  } catch (error) {
    await status(signal?.aborted ? 'cancelled' : 'failed', error instanceof Error ? error.message : '更新失败');
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { values } = parseArgs({ options: { assets: { type: 'string' } } });
  if (!values.assets) throw Error('Usage: node scripts/activate-workstation.ts --assets <validated build directory>');
  const dataDir = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local/share'), 'codex-viewer');
  const controller = new AbortController();
  for (const event of ['SIGINT', 'SIGTERM'] as const) process.once(event, () => controller.abort());
  await activateWorkstation({ assets: path.resolve(values.assets), destination: fileURLToPath(new URL('../dist', import.meta.url)), runtimeDir: path.join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid!()}`, `codex-viewer-${process.getuid!()}`), statusFile: path.join(dataDir, 'workstation-activation.json') }, controller.signal);
}
