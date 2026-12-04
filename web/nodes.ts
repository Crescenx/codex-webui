import { normalizeNodeOrigin } from '../shared/hosts.ts';
import type { DirectHostEntry, HostInfo } from '../shared/hosts.ts';

export type StorageIO = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const nodesKey = 'viewer-direct-nodes-v1', localKey = 'viewer-local-host-id-v1';

function parseEntry(value: unknown): DirectHostEntry {
  const entry = value as Partial<DirectHostEntry> | null;
  const origin = normalizeNodeOrigin(entry?.origin);
  const name = (typeof entry?.name === 'string' && entry.name.trim()) || new URL(origin).hostname.split('.')[0]!;
  const id = typeof entry?.id === 'string' ? entry.id.trim() : '';
  return { ...(id ? { id } : {}), name, origin };
}

function parseEntries(values: unknown[], ignoreInvalid = false): DirectHostEntry[] {
  const entries = new Map<string, DirectHostEntry>();
  for (const value of values) {
    try {
      const entry = parseEntry(value);
      if (!entries.has(entry.origin)) entries.set(entry.origin, entry);
    } catch (error) {
      if (!ignoreInvalid) throw error;
    }
  }
  return [...entries.values()];
}

export function defaultDirectNodes(raw?: string): DirectHostEntry[] {
  const source = raw ?? (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env?.VITE_DEFAULT_NODES;
  if (typeof source !== 'string' || !source.trim()) return [];
  try { return importNodesConfig(source); } catch { return []; }
}

export function hasSavedDirectNodes(storage: StorageIO): boolean {
  try { return storage.getItem(nodesKey) !== null; } catch { return false; }
}

export function loadDirectNodes(storage: StorageIO, defaults = defaultDirectNodes()): DirectHostEntry[] {
  if (!hasSavedDirectNodes(storage)) return defaults.map(entry => ({ ...entry }));
  try {
    const entries: unknown = JSON.parse(storage.getItem(nodesKey) || '[]');
    return Array.isArray(entries) ? parseEntries(entries, true) : [];
  } catch { return []; }
}

export function saveDirectNodes(storage: StorageIO, entries: DirectHostEntry[]): void {
  storage.setItem(nodesKey, JSON.stringify(entries));
}

export function loadBoundLocalHost(storage: StorageIO): string {
  try { return storage.getItem(localKey) || ''; } catch { return ''; }
}

export function saveBoundLocalHost(storage: StorageIO, hostId: string): void {
  storage.setItem(localKey, hostId);
}

export function exportNodesConfig(entries: DirectHostEntry[]): string {
  return JSON.stringify({ version: 1, nodes: entries.map(({ id, name, origin }) => ({ ...(id ? { id } : {}), name, origin })) }, null, 2);
}

export function importNodesConfig(raw: string): DirectHostEntry[] {
  const text = raw.trim();
  if (!text) throw Error('节点列表为空。');
  let values: unknown;
  if (/^[\[{]/.test(text)) {
    try {
      const parsed = JSON.parse(text);
      values = Array.isArray(parsed) ? parsed : parsed?.nodes;
    } catch { throw Error('节点列表的 JSON 格式无效。'); }
  } else {
    values = text.split(/\s+/).map(origin => ({ origin }));
  }
  if (!Array.isArray(values)) throw Error('节点列表须为数组或包含 nodes 数组的 JSON 对象。');
  if (!values.length) throw Error('节点列表为空。');
  return parseEntries(values);
}

export type ProbeResult = { ok: true; host: HostInfo } | { ok: false; error: string; likelyLna?: boolean };

export async function probeNode(origin: string, { signal, timeoutMs = 6000, fetcher = fetch, pageOrigin = globalThis.location?.origin }: {
  signal?: AbortSignal; timeoutMs?: number; fetcher?: typeof fetch; pageOrigin?: string;
} = {}): Promise<ProbeResult> {
  let target: string;
  try { target = normalizeNodeOrigin(origin); }
  catch (error) { return { ok: false, error: (error as Error).message }; }
  const timeout = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await fetcher(target + '/api/host', { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  } catch (error) {
    let page: URL | undefined;
    try { if (pageOrigin) page = new URL(pageOrigin); } catch { /* no public page origin */ }
    if (error instanceof TypeError && page?.protocol === 'https:' && !/\.ts\.net\.?$/i.test(page.hostname) &&
        !/^(?:localhost\.?|127\..+|\[::1\])$/i.test(page.hostname) && /\.ts\.net\.?$/i.test(new URL(target).hostname)) {
      return { ok: false, likelyLna: true, error: '无法连接 Tailscale 节点。请确认 Tailscale 已登录，并在 Chrome 中为此网站开启“本地网络访问”（允许访问本地网络设备）。' };
    }
    return { ok: false, error: timeout.aborted ? '连接电脑超时。' : '无法连接电脑：' + (error instanceof Error ? error.message : String(error)) };
  }
  if (response.status === 401 || response.status === 403) {
    return { ok: false, error: `电脑拒绝访问（${response.status}）。请检查 Tailscale 登录状态或 remote-access.json 的 allowedOrigins。` };
  }
  if (!response.ok) return { ok: false, error: `电脑返回 HTTP ${response.status}。` };
  try {
    const host = await response.json() as HostInfo | null;
    if (typeof host?.id === 'string' && host.id.trim() && typeof host.name === 'string' && host.name.trim()) return { ok: true, host };
  } catch {
    if (timeout.aborted) return { ok: false, error: '连接电脑超时。' };
  }
  return { ok: false, error: '电脑返回的节点信息无效。' };
}
