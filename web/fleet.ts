import { computed, shallowReactive, ref } from 'vue';
import type { InjectionKey } from 'vue';
import { createClient } from './api.ts';
import { createViewerStore } from './store.ts';
import { createTranscriptMemory } from './transcript.ts';
import { viewerWindow } from './environment.ts';
import { hostProtocolVersion, normalizeNodeOrigin } from '../shared/hosts.ts';
import type { DirectHostEntry, HostInfo, HostsSnapshot } from '../shared/hosts.ts';
import { defaultDirectNodes, exportNodesConfig, importNodesConfig, loadBoundLocalHost, loadDirectNodes, probeNode, saveBoundLocalHost, saveDirectNodes } from './nodes.ts';
import type { ProbeResult, StorageIO } from './nodes.ts';

type FleetNode = {
  info: HostInfo;
  store: ReturnType<typeof createViewerStore>;
  memory: ReturnType<typeof createTranscriptMemory>;
  direct: boolean;
  key: number;
  pendingThread?: string;
};

export function hostStorage(storage: StorageIO, id: string): StorageIO {
  const key = (name: string) => 'viewer-host:' + id + ':' + name;
  return { getItem: name => storage.getItem(key(name)), setItem: (name, value) => storage.setItem(key(name), value), removeItem: name => storage.removeItem(key(name)) };
}
export function hostRoute(hash: string, localId: string): { hostId: string; threadId: string } {
  const value = hash.replace(/^#/, ''), slash = value.indexOf('/');
  try { return slash < 0 ? { hostId: localId, threadId: decodeURIComponent(value) } : { hostId: decodeURIComponent(value.slice(0, slash)), threadId: decodeURIComponent(value.slice(slash + 1)) }; }
  catch { return { hostId: localId, threadId: '' }; }
}
export function createFleet(storage: StorageIO = viewerWindow().localStorage, defaults: DirectHostEntry[] = defaultDirectNodes()) {
  const nodes = shallowReactive<FleetNode[]>([]);
  const activeId = ref(''), loading = ref(true), error = ref(''), standalone = ref(false), boundLocalId = ref('');
  const client = createClient(), lifecycle = new AbortController();
  const entries = new Map(loadDirectNodes(storage, defaults).map(entry => [entry.origin, entry]));
  const probes = new Map<string, Promise<ProbeResult>>();
  let localId = '', nodeKey = 0;
  const active = computed(() => nodes.find(node => node.info.id === activeId.value));
  function stashDrafts() { for (const node of nodes) node.store.stashDrafts(); }

  function createNode(info: HostInfo, direct = false): FleetNode {
    const base = direct ? info.origin + '/api' : info.local ? '/api' : '/api/hosts/' + encodeURIComponent(info.id);
    const store = createViewerStore(createClient(base, { autoReconnect: info.local }), info.local ? storage : hostStorage(storage, info.id), {
      hostName: info.name, remote: !info.local, reloadOnRestart: info.local,
      storagePrefix: info.local ? '' : 'viewer-host:' + info.id + ':',
      sessionKey: info.local ? undefined : 'viewer-host:' + info.id + ':restart-drafts', beforeReload: stashDrafts,
    });
    if (direct && !info.online) store.directProbeStatus(info.error || '无法连接电脑。');
    return { info, store, memory: createTranscriptMemory(), direct, key: ++nodeKey };
  }
  function disposeNode(node: FleetNode) { node.store.dispose(); node.memory.clear(); }
  function directAt(origin: string) { return nodes.find(node => node.direct && node.info.origin === origin); }
  function persist() { saveDirectNodes(storage, [...entries.values()]); }
  function probe(origin: string) {
    const pending = probes.get(origin) || probeNode(origin, { signal: lifecycle.signal }).finally(() => probes.delete(origin));
    probes.set(origin, pending);
    return pending;
  }
  function directInfo(entry: DirectHostEntry, result: ProbeResult, previous?: FleetNode): HostInfo {
    if (result.ok) return { ...result.host, name: entry.name || result.host.name, origin: entry.origin, local: false, online: true, error: undefined };
    let id = entry.id || 'direct-' + new URL(entry.origin).hostname;
    for (let suffix = 2; nodes.some(node => node !== previous && node.info.id === id); ++suffix) {
      id = 'direct-' + new URL(entry.origin).host + (suffix > 2 ? '-' + suffix : '');
    }
    return { id, name: entry.name, origin: entry.origin, local: false, online: false, protocolVersion: hostProtocolVersion, error: result.error };
  }
  function setBoundLocalHost(hostId: string) {
    if (!standalone.value) return;
    const node = nodes.find(candidate => candidate.info.id === hostId);
    if (hostId && (!node?.direct || entries.get(node.info.origin!)?.id !== hostId)) throw Error('请先连接这台电脑，再将它设为当前电脑。');
    saveBoundLocalHost(storage, hostId); boundLocalId.value = hostId;
  }
  async function start(hash = '') {
    let snapshot: HostsSnapshot | undefined;
    try {
      const result = await client.request<HostsSnapshot>('/hosts');
      if (typeof result?.localId === 'string' && Array.isArray(result.hosts)) snapshot = result;
    } catch { /* A static shell has no gateway API. */ }
    if (lifecycle.signal.aborted) return;
    standalone.value = !snapshot;
    localId = snapshot?.localId || '';
    boundLocalId.value = snapshot ? localId : loadBoundLocalHost(storage);
    const route = hostRoute(hash, localId);
    for (const info of snapshot?.hosts || []) {
      const node = createNode(info);
      nodes.push(node); node.store.start(info.id === route.hostId ? route.threadId : '');
    }
    const direct = await Promise.all([...entries.values()].filter(entry => !nodes.some(node => node.info.origin === entry.origin || node.info.id === entry.id))
      .map(async entry => ({ entry, result: await probe(entry.origin) })));
    if (lifecycle.signal.aborted) return;
    let changed = false;
    for (const { entry, result } of direct) {
      const info = directInfo(entry, result);
      if (nodes.some(node => node.info.id === info.id)) continue;
      if (result.ok && entry.id !== info.id) { entries.set(entry.origin, { ...entry, id: info.id }); changed = true; }
      const node = createNode(info, true);
      nodes.push(node);
      const threadId = info.id === route.hostId ? route.threadId : '';
      if (info.online) node.store.start(threadId);
      else node.pendingThread = threadId;
    }
    if (changed) persist();
    activeId.value = nodes.some(node => node.info.id === route.hostId) ? route.hostId : localId || nodes[0]?.info.id || '';
    if (hash && route.hostId && route.hostId !== activeId.value) error.value = '链接中的电脑未配置，请选择可用电脑。';
    loading.value = false;
  }
  async function register(entry: DirectHostEntry, allowOffline = false, adoptName = false): Promise<HostInfo | undefined> {
    const matching = nodes.find(node => node.info.origin === entry.origin || node.info.id === entry.id);
    if (entries.has(entry.origin) || matching) return undefined;
    const result = await probe(entry.origin);
    if (lifecycle.signal.aborted) throw Error('工作台已关闭。');
    if (!result.ok && !allowOffline) throw Object.assign(Error(result.error), { likelyLna: result.likelyLna });
    if (result.ok && adoptName) entry = { ...entry, name: result.host.name };
    const info = directInfo(entry, result);
    if (entries.has(entry.origin) || nodes.some(node => node.info.id === info.id || node.info.origin === entry.origin)) return undefined;
    entries.set(entry.origin, result.ok ? { ...entry, id: info.id } : entry);
    persist();
    const node = createNode(info, true);
    nodes.push(node);
    if (info.online) node.store.start();
    if (!activeId.value) activeId.value = info.id;
    return info;
  }
  async function addNode(value: string, name?: string, options?: { allowOffline?: boolean }): Promise<HostInfo> {
    const origin = normalizeNodeOrigin(value);
    const entry = { origin, name: name?.trim() || new URL(origin).hostname.split('.')[0]! };
    const info = await register(entry, options?.allowOffline, !name?.trim());
    if (!info) throw Error('这台执行电脑已配置。');
    return info;
  }
  function removeNode(id: string) {
    const index = nodes.findIndex(node => node.direct && node.info.id === id);
    if (index < 0) return;
    const node = nodes[index]!;
    if (boundLocalId.value === id) setBoundLocalHost('');
    entries.delete(node.info.origin!); persist();
    disposeNode(node); nodes.splice(index, 1);
    if (activeId.value === id) activeId.value = localId || nodes[0]?.info.id || '';
  }
  async function importNodes(text: string) {
    const result: { added: number; skipped: number; failed: { origin: string; error: string }[] } = { added: 0, skipped: 0, failed: [] };
    for (const entry of importNodesConfig(text)) {
      try { if (await register(entry)) ++result.added; else ++result.skipped; }
      catch (error) { result.failed.push({ origin: entry.origin, error: error instanceof Error ? error.message : String(error) }); }
    }
    return result;
  }
  async function restoreDefaultNodes() {
    const result: { added: number; skipped: number } = { added: 0, skipped: 0 };
    for (const entry of defaults) {
      if (await register({ ...entry }, true)) ++result.added;
      else ++result.skipped;
    }
    return result;
  }
  async function reconnect(hostId: string, threadId?: string): Promise<FleetNode | undefined> {
    const node = nodes.find(candidate => candidate.info.id === hostId);
    if (!node) return;
    if (!node.direct) { node.store.reconnect(); return node; }
    if (threadId) node.pendingThread = threadId;
    const origin = node.info.origin!, entry = entries.get(origin)!;
    const result = await probe(origin);
    if (lifecycle.signal.aborted || !entries.has(origin)) return;
    if (directAt(origin) !== node) return directAt(origin);
    const info = directInfo(entry, result, node);
    const duplicate = nodes.some(candidate => candidate !== node && candidate.info.id === info.id);
    if (!result.ok || duplicate) {
      const error = duplicate ? '这台执行电脑已通过另一个地址配置。' : info.error || '';
      node.store.directProbeStatus(error);
      nodes[nodes.indexOf(node)] = { ...node, info: { ...node.info, online: false, error } };
      return;
    }
    if (entry.id !== info.id) { entries.set(origin, { ...entry, id: info.id }); persist(); }
    if (info.id !== hostId || node.store.state.authExpired) {
      const replacement = createNode(info, true);
      disposeNode(node); nodes[nodes.indexOf(node)] = replacement;
      if (activeId.value === hostId) activeId.value = info.id;
      replacement.store.start(node.pendingThread || node.store.state.currentId);
      return replacement;
    }
    const refreshed = { ...node, info, pendingThread: undefined };
    nodes[nodes.indexOf(node)] = refreshed;
    if (!node.info.online) node.store.directProbeStatus('');
    if (!node.store.start(node.pendingThread)) {
      node.store.reconnect();
      if (node.pendingThread && !threadId) await node.store.selectThread(node.pendingThread);
    }
    return refreshed;
  }
  async function refreshDirectNodes() {
    await Promise.all(nodes.filter(node => node.direct).map(node => reconnect(node.info.id)));
  }
  async function select(hostId: string, threadId?: string) {
    let node = nodes.find(candidate => candidate.info.id === hostId);
    if (!node) return;
    activeId.value = hostId;
    if (node.direct && (!node.info.online || node.store.state.connection === '已离线' || node.store.state.authExpired)) node = await reconnect(hostId, threadId);
    else if (!node.info.local && node.store.state.connection === '已离线') node.store.reconnect();
    if (node && threadId && activeId.value === node.info.id) await node.store.selectThread(threadId);
  }
  function route() {
    const node = active.value; if (!node) return '';
    const id = node.store.state.currentId;
    return nodes.length === 1 && node.info.local ? encodeURIComponent(id) : encodeURIComponent(node.info.id) + '/' + encodeURIComponent(id);
  }
  function follow(hash: string) {
    const target = hostRoute(hash, localId || activeId.value);
    if (target.hostId === activeId.value && target.threadId === active.value?.store.state.currentId) return Promise.resolve();
    return select(target.hostId, target.threadId);
  }
  function dispose() { lifecycle.abort(); client.dispose(); for (const node of nodes) disposeNode(node); }
  return { nodes, activeId, active, loading, error, standalone, boundLocalId, hasDefaultNodes: defaults.length > 0, start, select, route, follow, dispose, stashDrafts, reconnect,
    addNode, removeNode, importNodes, restoreDefaultNodes, exportNodes: () => exportNodesConfig([...entries.values()]), setBoundLocalHost, refreshDirectNodes,
  };
}
export type Fleet = ReturnType<typeof createFleet>;
export type FleetNavigation = Fleet & { newTask: (hostId: string, path?: string) => void; rename: (hostId: string, threadId: string) => void; manageNodes?: () => void };
export const fleetKey: InjectionKey<FleetNavigation> = Symbol('viewer-hosts');
