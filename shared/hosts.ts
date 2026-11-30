export const hostProtocolVersion = 1;
export type HostCapabilities = {
  directAuth?: boolean;
  downloadTickets?: boolean;
};
export type HostInfo = {
  id: string;
  name: string;
  local: boolean;
  online: boolean;
  error?: string;
  protocolVersion: number;
  origin?: string;
  capabilities?: HostCapabilities;
};
export type HostsSnapshot = { localId: string; hosts: HostInfo[] };
export type HostPeer = { id: string; name: string; ssh: string; port: number; runtimeDir: string };
export type HostsConfig = { id: string; name: string; peers: HostPeer[] };
export type PeerCredentials = { id: string; protocolVersion: number; origin: string; token: string };
export type DirectHostEntry = {
  id?: string;
  name: string;
  origin: string;
};

const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function normalizeNodeOrigin(value: unknown): string {
  const invalid = () => Error('无效节点地址：请使用 https:// 域名（或本机 http://127.0.0.1 / http://localhost）');
  if (typeof value !== 'string') throw invalid();
  const trimmed = value.trim().replace(/\/+$/, '');
  if (!trimmed || /[\x00-\x1f\x7f\s]/.test(trimmed)) throw invalid();
  let url: URL;
  try { url = new URL(trimmed); } catch { throw invalid(); }
  if (url.username || url.password || url.search || url.hash || (url.pathname && url.pathname !== '/')) throw invalid();
  if (url.protocol === 'https:') return url.origin;
  if (url.protocol === 'http:' && loopbackHosts.has(url.hostname.toLowerCase())) return url.origin;
  throw invalid();
}

export function peerCredentialsFrom(value: unknown): PeerCredentials {
  const c = value as PeerCredentials;
  const port = typeof c?.origin === 'string' && /^http:\/\/127\.0\.0\.1:([1-9]\d*)$/.exec(c.origin)?.[1];
  if (!c || typeof c.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(c.id) || !Number.isSafeInteger(c.protocolVersion) || c.protocolVersion < 1 ||
    !port || Number(port) > 65535 || typeof c.token !== 'string' || !/^[\w-]{43}$/.test(c.token)) throw Error('Invalid peer credentials');
  return { id: c.id, protocolVersion: c.protocolVersion, origin: c.origin, token: c.token };
}
