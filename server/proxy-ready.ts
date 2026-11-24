import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

export const proxyCheckUrl = 'https://www.gstatic.com/generate_204';
const workstationKeys = new Set(['VIEWER_REQUIRE_PROXY', 'VIEWER_PROXY_CHECK_URL', 'HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'NO_PROXY', 'no_proxy', 'TMPDIR', 'TMP', 'JOBLIB_TEMP_FOLDER', 'PYTEST_DEBUG_TEMPROOT', 'WSL_DISTRO_NAME']);

export async function loadWorkstationEnvironment(dataDir: string): Promise<NodeJS.ProcessEnv> {
  let value: unknown;
  try { value = JSON.parse(await readFile(path.join(dataDir, 'workstation.json'), 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw error; }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => key !== 'env')) throw Error('Invalid workstation.json');
  const env = (value as { env?: unknown }).env;
  if (!env || typeof env !== 'object' || Array.isArray(env) || Object.entries(env).some(([key, value]) => !workstationKeys.has(key) || typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value))) throw Error('Invalid workstation environment');
  const result = env as NodeJS.ProcessEnv;
  if (result.VIEWER_REQUIRE_PROXY !== '1' || !result.HTTPS_PROXY) throw Error('Workstation must explicitly require its HTTPS proxy');
  if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(new URL(result.HTTPS_PROXY).protocol)) throw Error('Invalid workstation proxy');
  for (const key of ['TMPDIR', 'TMP', 'JOBLIB_TEMP_FOLDER', 'PYTEST_DEBUG_TEMPROOT']) if (result[key] !== undefined && !path.posix.isAbsolute(result[key]!)) throw Error('Invalid workstation temporary directory');
  return { ...result };
}

export async function waitForProxy(env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal, report: (message: string) => void = message => console.error(message)) {
  if (env.VIEWER_REQUIRE_PROXY !== '1') return;
  const proxy = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy;
  if (!proxy || !['http:', 'https:', 'socks5:', 'socks5h:'].includes(new URL(proxy).protocol)) throw new Error('VIEWER_REQUIRE_PROXY needs a valid HTTPS_PROXY or HTTP_PROXY');
  const target = env.VIEWER_PROXY_CHECK_URL || proxyCheckUrl;
  const url = new URL(target);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname))) throw new Error('Proxy probe must use HTTPS');
  let waiting = false;
  for (;;) {
    signal?.throwIfAborted();
    const result = await new Promise<{ code: number | null; status: string }>((resolve, reject) => {
      const child = spawn('curl', ['--silent', '--output', '/dev/null', '--write-out', '%{http_code}', '--proxy', proxy, '--noproxy', '', '--connect-timeout', '10', '--max-time', '20', target], { stdio: ['ignore', 'pipe', 'ignore'], signal });
      let status = '';
      child.stdout.setEncoding('utf8'); child.stdout.on('data', chunk => { status += chunk; });
      child.once('error', reject); child.once('close', code => resolve({ code, status }));
    });
    signal?.throwIfAborted();
    if (result.code === 0 && result.status === '204') { if (waiting) report('代理检查通过，继续启动。'); return; }
    report(`等待代理可用（curl=${result.code}, HTTP=${result.status || '无响应'}）；尚未启动 Codex。`);
    waiting = true;
    await delay(2000, undefined, { signal });
  }
}
