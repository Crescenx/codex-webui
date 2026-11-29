import { computed, shallowReactive, ref } from 'vue';
import type { InjectionKey } from 'vue';
import { createClient } from './api.ts';
import { createViewerStore } from './store.ts';
import { createTranscriptMemory } from './transcript.ts';
import { viewerWindow } from './environment.ts';
import type { HostInfo, HostsSnapshot } from '../shared/hosts.ts';

type StorageIO = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
export function hostStorage(storage: StorageIO, id: string): StorageIO {
  const key = (name: string) => 'viewer-host:' + id + ':' + name;
  return { getItem: name => storage.getItem(key(name)), setItem: (name, value) => storage.setItem(key(name), value), removeItem: name => storage.removeItem(key(name)) };
}
export function hostRoute(hash: string, localId: string): { hostId: string; threadId: string } {
  const value = hash.replace(/^#/, ''), slash = value.indexOf('/');
  try { return slash < 0 ? { hostId: localId, threadId: decodeURIComponent(value) } : { hostId: decodeURIComponent(value.slice(0, slash)), threadId: decodeURIComponent(value.slice(slash + 1)) }; }
  catch { return { hostId: localId, threadId: '' }; }
}
export function createFleet(storage: StorageIO = viewerWindow().localStorage) {
  const nodes = shallowReactive([] as { info: HostInfo; store: ReturnType<typeof createViewerStore>; memory: ReturnType<typeof createTranscriptMemory> }[]);
  const activeId = ref(''), loading = ref(true), error = ref('');
  const client = createClient();
  let localId = '', disposed = false;
  const active = computed(() => nodes.find(node => node.info.id === activeId.value));
  function stashDrafts() { for (const node of nodes) node.store.stashDrafts(); }
  async function start(hash = '') {
    let snapshot: HostsSnapshot;
    try { snapshot = await client.request<HostsSnapshot>('/hosts'); }
    catch (e) {
      if (disposed) return;
      if (!(e instanceof Error && 'status' in e && e.status === 404)) error.value = e instanceof Error ? e.message : String(e);
      snapshot = { localId: 'local', hosts: [{ id: 'local', name: '本机', local: true, online: true, protocolVersion: 1 }] };
    }
    if (disposed) return;
    localId = snapshot.localId;
    const route = hostRoute(hash, localId);
    for (const info of snapshot.hosts) {
      const api = createClient(info.local ? '/api' : '/api/hosts/' + encodeURIComponent(info.id), { autoReconnect: info.local });
      const store = createViewerStore(api, info.local ? storage : hostStorage(storage, info.id), {
        hostName: info.name, remote: !info.local, reloadOnRestart: info.local,
        storagePrefix: info.local ? '' : 'viewer-host:' + info.id + ':',
        sessionKey: info.local ? undefined : 'viewer-host:' + info.id + ':restart-drafts', beforeReload: stashDrafts,
      });
      nodes.push({ info, store, memory: createTranscriptMemory() });
      store.start(info.id === route.hostId ? route.threadId : '');
    }
    activeId.value = nodes.some(node => node.info.id === route.hostId) ? route.hostId : localId;
    if (route.hostId !== activeId.value) error.value = '链接中的电脑未配置，请选择可用电脑。';
    loading.value = false;
  }
  async function select(hostId: string, threadId?: string) {
    const node = nodes.find(node => node.info.id === hostId); if (!node) return;
    activeId.value = hostId;
    if (!node.info.local && node.store.state.connection === '已离线') node.store.reconnect();
    if (threadId) await node.store.selectThread(threadId);
  }
  function route() {
    const node = active.value; if (!node) return '';
    const id = node.store.state.currentId;
    return nodes.length === 1 && node.info.local ? encodeURIComponent(id) : encodeURIComponent(node.info.id) + '/' + encodeURIComponent(id);
  }
  function follow(hash: string) {
    const target = hostRoute(hash, localId);
    if (target.hostId === activeId.value && target.threadId === active.value?.store.state.currentId) return Promise.resolve();
    return select(target.hostId, target.threadId);
  }
  function dispose() { disposed = true; client.dispose(); for (const node of nodes) { node.store.dispose(); node.memory.clear(); } }
  return { nodes, activeId, active, loading, error, start, select, route, follow, dispose, stashDrafts,
    reconnect: (hostId: string) => nodes.find(node => node.info.id === hostId)?.store.reconnect(),
  };
}
export type Fleet = ReturnType<typeof createFleet>;
export type FleetNavigation = Fleet & { newTask: (hostId: string, path?: string) => void; rename: (hostId: string, threadId: string) => void };
export const fleetKey: InjectionKey<FleetNavigation> = Symbol('viewer-hosts');
