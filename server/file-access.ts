import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { HttpError } from './security.ts';
import { openWindowsFile, windowsFilePath } from './files.ts';
import type { HostsConfig } from '../shared/hosts.ts';

export type FileMount = { remoteRoot: string; mountPath: string; roots: string[] };
export type FileAccessConfig = { localId: string; localRoots: string[]; hosts: Record<string, FileMount> };
export type MountedFile = { hostId: string; path: string; reveal?: boolean; resolveOnly?: boolean };
const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id);
const linuxPath = (value: unknown): value is string => typeof value === 'string' && path.posix.isAbsolute(value) && !/[\x00-\x1f\x7f\\]/.test(value);
const inside = (root: string, target: string) => target === root || target.startsWith(root === '/' ? '/' : root.replace(/\/+$/, '') + '/');
const visible = (value: string) => !value.split('/').some(p => p.startsWith('.'));
function authorize(value: string, roots: string[], denied?: string) {
  if (!visible(value) || !roots.some(root => inside(root, value)) || denied && inside(denied, value)) throw new HttpError(403, '文件不在授权范围或属于私有路径');
}
export function fileAccessConfig(value: unknown): FileAccessConfig {
  const c = value as FileAccessConfig;
  const roots = (r: unknown): r is string[] => Array.isArray(r) && r.every(linuxPath);
  if (!c || !validId(c.localId) || !roots(c.localRoots) || !c.hosts || typeof c.hosts !== 'object' || Array.isArray(c.hosts)) throw Error('Invalid files.json');
  for (const [id, entry] of Object.entries(c.hosts)) if (!validId(id) || id === c.localId || !entry || !linuxPath(entry.remoteRoot) || !linuxPath(entry.mountPath) || !roots(entry.roots)) throw Error('Invalid file mount');
  return c;
}
export function sshfsMounted(text: string, mountPath: string, source: string) {
  const unescape = (value: string) => value.replace(/\\(040|011|012|134)/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
  return text.split('\n').some(line => {
    const [before, after] = line.split(' - '); if (!after) return false;
    const left = before.split(' '), right = after.split(' ');
    return unescape(left[4] || '') === mountPath && right[0] === 'fuse.sshfs' && unescape(right[1] || '') === source;
  });
}
export async function openMountedFile(dataDir: string, input: MountedFile, options: {
  privateRuntime?: string; mountInfo?: () => Promise<string>; windowsPath?: typeof windowsFilePath; opener?: typeof openWindowsFile;
} = {}): Promise<{ path: string }> {
  if (!validId(input.hostId) || !linuxPath(input.path) || input.reveal !== undefined && typeof input.reveal !== 'boolean' || input.resolveOnly !== undefined && typeof input.resolveOnly !== 'boolean') throw new HttpError(400, '无效文件位置');
  let config: FileAccessConfig;
  try { config = fileAccessConfig(JSON.parse(await readFile(path.join(dataDir, 'files.json'), 'utf8'))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new HttpError(503, '本机尚未安装跨机文件访问'); throw error; }
  const source = path.posix.normalize(input.path);
  const privateRuntime = options.privateRuntime || path.join(process.env.XDG_RUNTIME_DIR || '/run/user/' + process.getuid!(), 'codex-viewer-' + process.getuid!());
  let local: string;
  if (input.hostId === config.localId) {
    authorize(source, config.localRoots, privateRuntime);
    local = await realpath(source);
    authorize(local, config.localRoots, privateRuntime);
  } else {
    const entry = Object.hasOwn(config.hosts, input.hostId) ? config.hosts[input.hostId] : undefined; if (!entry) throw new HttpError(404, '此电脑尚未配置文件挂载');
    const hosts = JSON.parse(await readFile(path.join(dataDir, 'hosts.json'), 'utf8')) as HostsConfig;
    const peer = hosts.peers.find(p => p.id === input.hostId); if (!peer) throw new HttpError(403, '未配置此电脑的 SSH 身份');
    authorize(source, entry.roots, peer.runtimeDir);
    if (!inside(entry.remoteRoot, source)) throw new HttpError(403, '文件不在挂载根目录');
    const mount = await realpath(entry.mountPath);
    const info = await (options.mountInfo || (() => readFile('/proc/self/mountinfo', 'utf8')))();
    if (!sshfsMounted(info, mount, peer.ssh + ':' + entry.remoteRoot)) throw new HttpError(503, '远端文件挂载未就绪，未打开本机同名目录');
    local = await realpath(path.join(mount, path.posix.relative(entry.remoteRoot, source)));
    if (!inside(mount, local)) throw new HttpError(403, '文件链接离开远端挂载');
    authorize(path.posix.join(entry.remoteRoot, path.relative(mount, local)), entry.roots, peer.runtimeDir);
  }
  const kind = await stat(local);
  if (!kind.isFile() && !kind.isDirectory()) throw new HttpError(400, '只支持普通文件或目录');
  const target = await (options.windowsPath || windowsFilePath)(local);
  if (!input.resolveOnly) await (options.opener || openWindowsFile)(target, !!input.reveal);
  return { path: target };
}
