import type { ReferenceCapabilities } from "../shared/references.ts";
import type { ModeOption, Model, Notice, PendingRequest, Skill, Thread } from '../shared/protocol.ts';
import type { RuntimeCapabilities } from '../shared/runtime.ts';

export type PermissionSettings = { mode: 'auto' | 'manual' | 'bypass' | null; networkAccess?: boolean | null; effectiveNetworkAccess?: boolean; defaultNetworkAccess?: boolean; approvalsReviewer: 'user' | 'auto_review'; effectiveOn: 'nextTurn'; defaultMode?:'auto'|'manual' };
export type Attachment = { id: string; name: string; mime: string; size: number };
export type Catalog = { capabilities?: Partial<RuntimeCapabilities> & { references?: ReferenceCapabilities }; models: Model[]; modes: ModeOption[]; skills: Skill[]; errors: Record<string, string>; skillErrors: unknown[] };
export type Snapshot = { thread: Thread; requests: PendingRequest[]; uncertain?: boolean; seq: number };
export type Update = Notice & { seq?: number };
export type Directories = { roots: string[]; path: string | null; directories: string[] };
export type Preview = { path: string; line: number; start: number; lines: string[]; kind?: 'directory' };
export type TicketTarget = { threadId: string; target: string } | { attachmentId: string };
type DownloadTicket = { ticket: string; expiresAt: number; url: string };
export type ViewerClient = {
  downloadTicket?: (payload: TicketTarget) => Promise<DownloadTicket>;
  url?: (path: string) => string;
  request<T>(path: string, data?: unknown, signal?: AbortSignal, method?: 'POST' | 'PUT'): Promise<T>;
  upload(file: File): Promise<Attachment>;
  subscribe(update: (notice: Update, eventId: string) => void, connection: (online: boolean) => void, error: (error: unknown) => void, shouldRetry?: () => boolean): void;
  reconnect?: () => void;
  dispose(): void;
};

export function isAbsoluteApiBase(base: string): boolean { return /^https?:\/\//i.test(base); }
export function apiOrigin(base: string): string { return isAbsoluteApiBase(base) ? new URL(base).origin : ''; }

// Each application owns its connection and pending reads; importing this module does nothing.
export function createClient(base = '/api', { autoReconnect = true }: { autoReconnect?: boolean } = {}): ViewerClient {
  const origin = apiOrigin(base);
  const pending = new Set<AbortController>();
  let events: EventSource | undefined;
  let disposed = false;
  let unauthorized: Error | undefined;
  let report: (error: unknown) => void = () => {};
  let checkingConnection: Promise<void> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let reconnect: (() => void) | undefined;
  async function request<T>(path: string, init: RequestInit = {}, signal?: AbortSignal): Promise<T> {
    if (disposed) throw new DOMException('Client disposed', 'AbortError');
    if (unauthorized) throw unauthorized;
    const controller = new AbortController();
    pending.add(controller);
    try {
      const response = await fetch(base + path, { ...init, ...(init.method && init.method !== 'GET' && init.method !== 'HEAD' ? { headers: { ...init.headers, 'X-Viewer-Client': '1' } } : {}), signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal });
      const result = await response.json();
      if (!response.ok) {
        const error = Object.assign(new Error(result.error || response.statusText), { status: response.status });
        if (response.status === 401 && !unauthorized) {
          unauthorized = error; clearTimeout(retry); events?.close(); report(error);
        }
        throw error;
      }
      return result;
    } finally { pending.delete(controller); }
  }
  return {
    url: (path: string) => base + path,
    request<T>(path: string, data?: unknown, signal?: AbortSignal, method: 'POST' | 'PUT' = 'POST') {
      return request<T>(path, data === undefined ? {} : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }, signal);
    },
    async downloadTicket(payload) {
      const result = await request<DownloadTicket>('/files/download-ticket', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      });
      if (!result.url.startsWith('/api/')) throw Error('电脑返回的下载链接无效。');
      return { ...result, url: origin ? origin + result.url : base + result.url.slice('/api'.length) };
    },
    upload(file: File) {
      return request<Attachment>('/attachments?name=' + encodeURIComponent(file.name), { method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream' } });
    },
    reconnect: () => reconnect?.(),
    subscribe(update, connection, error, shouldRetry) {
      clearTimeout(retry); events?.close(); events = undefined;
      report = error;
      let manual = false;
      function connect() {
        if (disposed || unauthorized) return;
        const stream = events = new EventSource(base + '/events');
        const current = () => !disposed && !unauthorized && events === stream;
        stream.onopen = () => { if (current()) { manual = false; connection(true); } };
        stream.onerror = () => {
          if (!current()) return;
          if (!autoReconnect && !manual) {
            stream.close(); events = undefined;
            connection(false);
            if (shouldRetry?.()) {
              clearTimeout(retry);
              retry = setTimeout(() => { if (shouldRetry()) connect(); }, 2000);
            }
            return;
          }
          connection(false);
          // HTTP 503 closes EventSource permanently; check authentication before reopening it.
          const probe = checkingConnection ||= request<void>('/watchdogs').catch(() => {}).finally(() => { checkingConnection = undefined; });
          void probe.then(() => {
            if (!current() || stream.readyState !== EventSource.CLOSED) return;
            clearTimeout(retry); retry = setTimeout(connect, 2000);
          });
        };
        stream.addEventListener('update', event => {
          if (!current()) return;
          try { const message = event as MessageEvent; update(JSON.parse(message.data), message.lastEventId); }
          catch (e) { error(e); }
        });
      }
      reconnect = () => {
        if (disposed || unauthorized) return;
        clearTimeout(retry); events?.close();
        manual = !shouldRetry?.();
        connect();
      };
      connect();
    },
    dispose() {
      disposed = true; reconnect = undefined; clearTimeout(retry); events?.close(); events = undefined;
      for (const controller of pending) controller.abort();
      pending.clear();
    },
  };
}
