import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { spawn, execFile } from 'node:child_process';
import { request } from 'node:http';
import type { IncomingMessage, ServerResponse, ClientRequest } from 'node:http';
import { createServer, connect } from 'node:net';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { HttpError } from './security.ts';
import { hostProtocolVersion, peerCredentialsFrom } from '../shared/hosts.ts';
import type { HostInfo, HostPeer, HostsConfig, HostsSnapshot, PeerCredentials } from '../shared/hosts.ts';

const exec = promisify(execFile);
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const sshOptions = ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3'];
const responseHeaders = ['content-type', 'content-length', 'content-disposition', 'content-range', 'accept-ranges', 'etag', 'last-modified', 'x-accel-buffering'];
const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
export type HostConnection = { origin: string; credentials: () => Promise<PeerCredentials>; close: () => void; onClose?: (callback: () => void) => void };
export type HostTransport = (peer: HostPeer, signal: AbortSignal) => Promise<HostConnection>;

function configFrom(value: unknown): HostsConfig {
  const c = value as HostsConfig;
  const name = (v: unknown) => typeof v === 'string' && !!v.trim() && !/[\x00-\x1f\x7f]/.test(v);
  if (!c || typeof c !== 'object' || typeof c.id !== 'string' || !idPattern.test(c.id) || !name(c.name) || !Array.isArray(c.peers)) throw Error('Invalid hosts.json identity');
  const ids = new Set([c.id]);
  for (const p of c.peers) {
    if (!p || typeof p !== 'object' || typeof p.id !== 'string' || !idPattern.test(p.id) || ids.has(p.id) || !name(p.name) ||
      typeof p.ssh !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(p.ssh) || !Number.isInteger(p.port) || p.port < 1 || p.port > 65535 ||
      typeof p.runtimeDir !== 'string' || !p.runtimeDir.startsWith('/') || /[\x00-\x1f\x7f]/.test(p.runtimeDir)) throw Error('Invalid hosts.json peer');
    ids.add(p.id);
  }
  return c;
}

export async function loadHosts(dataDir: string): Promise<HostsConfig> {
  const file = path.join(dataDir, 'hosts.json');
  try { return configFrom(JSON.parse(await readFile(file, 'utf8'))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const initial: HostsConfig = { id: randomUUID(), name: os.hostname(), peers: [] };
  try { await writeFile(file, JSON.stringify(initial, null, 2) + '\n', { flag: 'wx', mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  return configFrom(JSON.parse(await readFile(file, 'utf8')));
}

export const sshTransport: HostTransport = async (peer, signal) => {
  const listener = createServer();
  await new Promise<void>((resolve, reject) => { listener.once('error', reject); listener.listen(0, '127.0.0.1', resolve); });
  const port = (listener.address() as { port: number }).port;
  await new Promise<void>(resolve => listener.close(() => resolve()));
  signal.throwIfAborted();
  const child = spawn('ssh', [...sshOptions, '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ExitOnForwardFailure=yes', '-N', '-L', `127.0.0.1:${port}:127.0.0.1:${peer.port}`, '--', peer.ssh], { stdio: ['ignore', 'ignore', 'ignore'] });
  let ended = false, closed: (() => void) | undefined;
  const stop = () => { if (!ended) child.kill(); };
  signal.addEventListener('abort', stop, { once: true });
  child.once('error', () => { ended = true; closed?.(); });
  child.once('close', () => { ended = true; signal.removeEventListener('abort', stop); closed?.(); });
  try {
    while (!ended) {
      signal.throwIfAborted();
      const ready = await new Promise<boolean>(resolve => {
        const socket = connect(port, '127.0.0.1');
        socket.once('connect', () => { socket.destroy(); resolve(true); });
        socket.once('error', () => { socket.destroy(); resolve(false); });
      });
      if (ready) return {
        origin: `http://127.0.0.1:${port}`,
        async credentials() {
          const result = await exec('ssh', [...sshOptions, '--', peer.ssh, 'cat -- ' + shellQuote(path.posix.join(peer.runtimeDir, 'peer.json'))], { encoding: 'utf8', signal, timeout: 10_000 });
          return peerCredentialsFrom(JSON.parse(result.stdout));
        },
        close: stop,
        onClose(callback) { closed = callback; if (ended) callback(); },
      };
      await delay(50, undefined, { signal });
    }
    throw Error('SSH 连接失败；请检查已配置别名、公钥和主机指纹');
  } catch (error) { stop(); throw error; }
};

async function response(origin: string, target: string, headers: Record<string, string>, signal: AbortSignal) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const req = request(new URL(target, origin), { headers, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) }, res => { res.once('error', reject); resolve(res); });
    req.once('error', reject); req.end();
  });
}
async function json(res: IncomingMessage) {
  let text = ''; for await (const part of res) text += part;
  return JSON.parse(text);
}

class Peer {
  info: HostInfo;
  connection?: HostConnection;
  private credentials?: PeerCredentials;
  private opening?: Promise<void>;
  private retry?: NodeJS.Timeout;
  private controller = new AbortController();
  private stopped = false;
  private requests = new Set<ClientRequest>();
  private transport: HostTransport;
  readonly config: HostPeer;
  constructor(config: HostPeer, transport: HostTransport) {
    this.config = config; this.transport = transport;
    this.info = { id: config.id, name: config.name, local: false, online: false, protocolVersion: hostProtocolVersion };
  }
  private headers() { return { Host: new URL(this.credentials!.origin).host, Origin: this.credentials!.origin, Authorization: 'Bearer ' + this.credentials!.token }; }
  private async metadata(connection = this.connection!) {
    const res = await response(connection.origin, '/api/host', this.headers(), this.controller.signal);
    if (this.connection !== connection) { res.destroy(); throw Error('远端连接已变化，未转发操作'); }
    if (res.statusCode !== 200) { res.resume(); throw Error('远端登录已过期或不支持多机协议'); }
    const host = await json(res) as HostInfo;
    if (this.connection !== connection) throw Error('远端连接已变化，未转发操作');
    if (host.id !== this.config.id || host.protocolVersion !== this.credentials!.protocolVersion) throw Error('远端机器身份或协议不匹配；未转发操作');
    if (!Number.isInteger(host.protocolVersion)) throw Error('远端未声明多机协议版本');
    this.info = { ...this.info, online: true, protocolVersion: host.protocolVersion,
      ...(host.protocolVersion === hostProtocolVersion ? { error: undefined } : { error: '远端协议版本不兼容，仅允许读取' }) };
  }
  async ready() {
    if (this.stopped) throw new HttpError(503, '连接已关闭');
    if (this.info.online && this.connection && this.credentials) return;
    if (this.opening) return this.opening;
    clearTimeout(this.retry); this.retry = undefined;
    this.opening = this.open().catch(() => {
      this.failed(); throw new HttpError(503, this.info.error!);
    }).finally(() => { this.opening = undefined; });
    return this.opening;
  }
  private async open() {
    const connection = await this.transport(this.config, this.controller.signal);
    if (this.stopped) { connection.close(); throw Error('连接已关闭'); }
    this.connection = connection;
    connection.onClose?.(() => { if (this.connection === connection && !this.stopped) this.failed(); });
    const credentials = peerCredentialsFrom(await connection.credentials());
    if (credentials.id !== this.config.id || credentials.origin !== `http://127.0.0.1:${this.config.port}`) throw Error('远端机器凭据与配置不匹配');
    if (this.connection !== connection) throw Error('远端连接已变化');
    this.credentials = credentials;
    await this.metadata();
  }
  private failed(expected?: HostConnection) {
    if (expected && this.connection !== expected) return;
    this.info = { ...this.info, online: false, error: '远端连接不可用；请检查 SSH、Viewer 服务与机器身份' };
    const connection = this.connection; this.connection = undefined; this.credentials = undefined; connection?.close();
    if (!this.stopped && !this.retry) this.retry = setTimeout(() => { this.retry = undefined; void this.ready().catch(() => {}); }, 2000).unref();
  }
  async proxy(req: IncomingMessage, res: ServerResponse, target: string) {
    const write = !['GET', 'HEAD'].includes(req.method || 'GET');
    await this.ready();
    if (req.aborted || res.destroyed) return;
    const connection = this.connection!;
    if (write) {
      try { await this.metadata(connection); } catch { this.failed(connection); throw new HttpError(503, '远端身份或登录未确认，尚未提交操作'); }
      if (this.info.protocolVersion !== hostProtocolVersion) throw new HttpError(409, '远端协议版本不兼容，未提交操作');
    }
    if (req.aborted || res.destroyed) return;
    if (this.connection !== connection) throw new HttpError(503, '远端连接已变化，尚未提交操作');
    await new Promise<void>((resolve, reject) => {
      let upstream: IncomingMessage | undefined, finished = false;
      const headers: Record<string, string> = this.headers();
      for (const key of ['content-type', 'content-length', 'accept', 'last-event-id', 'range', 'if-range']) {
        const value = req.headers[key]; if (typeof value === 'string') headers[key] = value;
      }
      const outgoing = request(new URL(target, connection.origin), { method: req.method, headers, signal: this.controller.signal }, incoming => {
        upstream = incoming;
        if (incoming.statusCode === 401 || incoming.statusCode && incoming.statusCode >= 300 && incoming.statusCode < 400) {
          incoming.resume(); this.failed(connection); finish(new HttpError(503, write ? '远端登录或响应异常，提交结果未知，请核对；旧消息未重发' : '远端登录正在恢复，请稍后重试')); return;
        }
        res.statusCode = incoming.statusCode || 502;
        for (const key of responseHeaders) {
          const value = incoming.headers[key]; if (value !== undefined) res.setHeader(key, value);
        }
        incoming.once('error', () => finish(new HttpError(502, write ? '远端连接中断，提交结果未知，请核对；旧消息未重发' : '远端连接中断')));
        incoming.pipe(res);
      });
      this.requests.add(outgoing);
      const close = () => finish();
      const aborted = () => finish();
      const finish = (error?: Error) => {
        if (finished) return; finished = true;
        this.requests.delete(outgoing); req.off('aborted', aborted); res.off('close', close); res.off('finish', close);
        req.unpipe(outgoing); outgoing.destroy(); upstream?.destroy();
        if (error && !res.headersSent) for (const key of responseHeaders) res.removeHeader(key);
        if (error) reject(error); else resolve();
      };
      outgoing.once('error', () => { if (!finished) { this.failed(connection); finish(new HttpError(502, write ? '远端连接中断，提交结果未知，请核对；旧消息未重发' : '远端连接中断')); } });
      req.once('aborted', aborted); res.once('close', close); res.once('finish', close);
      req.pipe(outgoing);
    });
  }
  stop() {
    this.stopped = true; clearTimeout(this.retry); this.retry = undefined;
    this.controller.abort(); this.connection?.close();
    for (const req of this.requests) req.destroy(); this.requests.clear();
  }
}

export function hostRoute(raw: string): { id: string; target: string } | undefined {
  if (!raw.startsWith('/api/hosts/')) return;
  const query = raw.indexOf('?'), pathname = query < 0 ? raw : raw.slice(0, query);
  const segments = pathname.slice('/api/hosts/'.length).split('/');
  let decoded: string[];
  try { decoded = segments.map(segment => decodeURIComponent(segment)); } catch { throw new HttpError(400, '无效远端路径'); }
  if (decoded.some(s => /[\x00-\x1f\x7f\\/%?#]/.test(s) || s === '.' || s === '..') || !idPattern.test(decoded[0]) || decoded.length < 2 || !decoded[1]) throw new HttpError(400, '无效远端路径');
  if (['host', 'hosts', 'internal', 'vault'].includes(decoded[1])) throw new HttpError(403, '此接口不允许跨机器代理');
  return { id: decoded[0], target: '/api/' + segments.slice(1).join('/') + (query < 0 ? '' : raw.slice(query)) };
}

export class Hosts {
  private peers: Map<string, Peer>;
  readonly self: HostInfo;
  constructor(config: HostsConfig, transport: HostTransport = sshTransport) {
    this.self = { id: config.id, name: config.name, local: true, online: true, protocolVersion: hostProtocolVersion };
    this.peers = new Map(config.peers.map(p => [p.id, new Peer(p, transport)]));
  }
  start() { for (const peer of this.peers.values()) void peer.ready().catch(() => {}); }
  snapshot(): HostsSnapshot { return { localId: this.self.id, hosts: [this.self, ...[...this.peers.values()].map(p => ({ ...p.info }))] }; }
  async proxy(req: IncomingMessage, res: ServerResponse, route: { id: string; target: string }) {
    const peer = this.peers.get(route.id); if (!peer) throw new HttpError(404, '未知机器');
    return peer.proxy(req, res, route.target);
  }
  stop() { for (const peer of this.peers.values()) peer.stop(); }
}
