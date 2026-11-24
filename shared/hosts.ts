export const hostProtocolVersion = 1;
export type HostInfo = { id: string; name: string; local: boolean; online: boolean; error?: string; protocolVersion: number };
export type HostsSnapshot = { localId: string; hosts: HostInfo[] };
export type HostPeer = { id: string; name: string; ssh: string; port: number; runtimeDir: string };
export type HostsConfig = { id: string; name: string; peers: HostPeer[] };
export type PeerCredentials = { id: string; protocolVersion: number; origin: string; token: string };
export function peerCredentialsFrom(value: unknown): PeerCredentials {
  const c = value as PeerCredentials;
  const port = typeof c?.origin === 'string' && /^http:\/\/127\.0\.0\.1:([1-9]\d*)$/.exec(c.origin)?.[1];
  if (!c || typeof c.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(c.id) || !Number.isSafeInteger(c.protocolVersion) || c.protocolVersion < 1 ||
    !port || Number(port) > 65535 || typeof c.token !== 'string' || !/^[\w-]{43}$/.test(c.token)) throw Error('Invalid peer credentials');
  return { id: c.id, protocolVersion: c.protocolVersion, origin: c.origin, token: c.token };
}
