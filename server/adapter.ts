import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { Readable } from 'node:stream';
import { object, string } from '../shared/protocol.ts';
import type { Obj } from '../shared/protocol.ts';
import { waitForProxy } from './proxy-ready.ts';

/** Split NDJSON strictly on ASCII LF (0x0A); unlike node:readline, U+2028/U+2029 stay intact inside JSON strings. */
export function onJsonLines(stream: Readable, onLine: (line: string) => void) {
  let parts: Buffer[] = [];
  const flush = (tail?: Buffer) => {
    if (tail && tail.length) parts.push(tail);
    if (!parts.length) return;
    let line = Buffer.concat(parts).toString('utf8');
    parts = [];
    if (line.endsWith('\r')) line = line.slice(0, -1);
    onLine(line);
  };
  stream.on('data', (chunk: Buffer | string) => {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    let start = 0;
    while (start < buf.length) {
      const nl = buf.indexOf(0x0a, start);
      if (nl < 0) {
        parts.push(start === 0 ? buf : buf.subarray(start));
        break;
      }
      flush(nl > start ? buf.subarray(start, nl) : undefined);
      start = nl + 1;
    }
  });
  stream.on('end', () => flush());
}

export async function* readJsonLines(stream: Readable): AsyncGenerator<string> {
  let parts: Buffer[] = [];
  for await (const raw of stream) {
    const buf = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : (raw as Buffer);
    let start = 0;
    while (start < buf.length) {
      const nl = buf.indexOf(0x0a, start);
      if (nl < 0) {
        parts.push(start === 0 ? buf : buf.subarray(start));
        break;
      }
      if (nl > start) parts.push(buf.subarray(start, nl));
      let line = parts.length ? Buffer.concat(parts).toString('utf8') : '';
      parts = [];
      if (line.endsWith('\r')) line = line.slice(0, -1);
      yield line;
      start = nl + 1;
    }
  }
  if (parts.length) {
    let line = Buffer.concat(parts).toString('utf8');
    if (line.endsWith('\r')) line = line.slice(0, -1);
    yield line;
  }
}

export class AppServer extends EventEmitter {
  child?: ChildProcessWithoutNullStreams;
  viewerImageRefs=false;
  mediaInputTypes: string[] = [];
  private next = 0;
  private pending = new Map<number, { resolve: (v: Obj) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private starting?: Promise<void>;
  private restarting?: Promise<void>;
  private closed = false;
  private launchAbort = new AbortController();
  constructor(privateOptions: { command?: string; args?: string[]; cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
    super(); this.options = privateOptions;
  }
  private options: { command?: string; args?: string[]; cwd?: string; env?: NodeJS.ProcessEnv };
  private launchOptions: { args?: string[]; env?: NodeJS.ProcessEnv } = {};
  configureLaunch(options: { args?: string[]; env?: NodeJS.ProcessEnv }) {
    if (this.child) throw new Error('Configure launch before starting Codex');
    // Per-instance additions survive reconnects, but are not inherited by forked workers.
    this.launchOptions = options;
  }
  async start(): Promise<void> {
    if (this.closed) throw new Error('App Server stopped');
    if (this.restarting) return this.restarting;
    if (this.starting) return this.starting;
    this.starting = this.launch();
    try { await this.starting; } catch (error) { this.child?.kill(); this.starting = undefined; throw error; }
  }
  private async launch(): Promise<void> {
    const args = [...(this.options.args || ['app-server', '--listen', 'stdio://']), ...(this.launchOptions.args || [])];
    const env = { ...(this.options.env || process.env) };
    // Internal client credentials belong to one app-server, never incidental parent processes or forked workers.
    for (const key of ['VIEWER_RESTART_STATE','VIEWER_RESTART_STATE_FILE','VIEWER_WATCHDOG_URL','VIEWER_WATCHDOG_TOKEN','VIEWER_VAULT_LOG_URL','VIEWER_VAULT_LOG_TOKEN','VIEWER_REFERENCES_URL','VIEWER_REFERENCES_TOKEN','VIEWER_CONTEXT_URL','VIEWER_CONTEXT_TOKEN','VIEWER_AGENTS_URL','VIEWER_AGENTS_TOKEN']) delete env[key];
    Object.assign(env,this.launchOptions.env);
    delete env.VIEWER_RESTART_STATE; delete env.VIEWER_RESTART_STATE_FILE;
    await waitForProxy(env, this.launchAbort.signal, message => this.emit('diagnostic', message));
    if (this.closed) throw new Error('App Server stopped');
    const child = spawn(this.options.command || 'codex', args, {
      cwd: this.options.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], shell: false,
    });
    this.child = child;
    onJsonLines(child.stdout, line => {
      if (this.child === child && line.trim()) this.receive(line);
    });
    // Drain diagnostics without persisting or forwarding native stderr.
    child.stderr.resume();
    child.stdin.on('error', () => {});
    const failed = (error: Error) => {
      if (this.child !== child) return;
      this.child = undefined; this.starting = undefined;
      for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(error); }
      this.pending.clear(); this.emit('offline');
    };
    child.once('error', failed);
    child.once('exit', () => failed(new Error('Codex process exited; previous actions will not be replayed')));
    const handshake=await this.raw('initialize', { clientInfo: { name: 'codex_viewer', title: 'Codex Viewer', version: '0.2.0' }, capabilities: { experimentalApi: true, optOutNotificationMethods: ['native/event'] } });
    this.viewerImageRefs=handshake.viewerImageRefs===true;
    this.mediaInputTypes = Array.isArray(handshake.mediaInputTypes) ? handshake.mediaInputTypes.filter((v): v is string => typeof v === 'string') : [];
    this.send({ method: 'initialized' });
    this.emit('online');
  }
  private receive(line: string) {
    try {
      const m = object(JSON.parse(line));
      if (typeof m.method === 'string') {
        const params = object(m.params ?? {});
        this.emit(m.id !== undefined ? 'request' : 'notice', { ...m, params });
      } else if (typeof m.id === 'number') {
        const p = this.pending.get(m.id); if (!p) return;
        clearTimeout(p.timer); this.pending.delete(m.id);
        if (m.error) {
          const error = object(m.error);
          p.reject(Object.assign(new Error(string(error.message)), { codexRejected: true, rpcCode: error.code, rpcData: error.data }));
        } else p.resolve(object(m.result ?? {}));
      }
    } catch { this.emit('protocolError'); this.child?.kill(); }
  }
  private send(value: unknown) {
    if (!this.child?.stdin.writable) throw new Error('Codex is offline');
    this.child.stdin.write(JSON.stringify(value) + '\n');
  }
  private raw(method: string, params: Obj): Promise<Obj> {
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('Codex request timed out; check state before retrying')); }, 60_000);
      this.pending.set(id, { resolve, reject, timer });
      try { this.send({ id, method, params }); }
      catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e); }
    });
  }
  async call(method: string, params: Obj = {}): Promise<Obj> { await this.start(); return this.raw(method, params); }
  respond(id: unknown, result: Obj) { this.send({ id, result }); }
  unsupported(id: unknown) { this.send({ id, error: { code: -32601, message: 'This client does not support this request' } }); }
  fork(_runtime?: 'codex' | 'antigravity') { return new AppServer(this.options); }
  restart(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('App Server stopped'));
    if (this.restarting) return this.restarting;
    if (this.starting && !this.child) return this.starting;
    const job = (async () => {
      const child = this.child;
      if (child) await new Promise<void>(resolve => {
        const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
        child.once('close', () => { clearTimeout(timer); resolve(); });
        child.kill();
      });
      if (this.closed) throw new Error('App Server stopped');
      this.starting = this.launch();
      try { await this.starting; }
      catch (error) { this.child?.kill(); this.starting = undefined; throw error; }
    })();
    this.restarting = job;
    void job.finally(() => { if (this.restarting === job) this.restarting = undefined; }).catch(() => {});
    return job;
  }
  stop() { this.closed = true; this.launchAbort.abort(); this.child?.kill(); }
}
