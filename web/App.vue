<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { createFleet } from './fleet.ts';
import type { FleetNavigation } from './fleet.ts';
import { viewerWindow } from './environment.ts';
import HostWorkspace from './HostWorkspace.vue';
import MobileWorkspace from './MobileWorkspace.vue';
import NodesDialog from './components/NodesDialog.vue';
import FileTransferDialog from './components/FileTransferDialog.vue';
import { createClient } from './api.ts';
import type { FileActions } from './file-actions.ts';
const fleet = createFleet(), workspace = ref<InstanceType<typeof HostWorkspace>>(), booting = ref(true);
const mobileWorkspace = ref<InstanceType<typeof MobileWorkspace>>();
const win = viewerWindow(), ui = new URLSearchParams(win.location.search).get('ui');
const mobile = ui === 'mobile' || ui !== 'desktop' && win.innerWidth < 1024;
const listing = ref(!win.location.hash);
const syncing = ref(false);
const transferDialog = ref<InstanceType<typeof FileTransferDialog>>(), localFiles = createClient();
const nodesDialog = ref<InstanceType<typeof NodesDialog>>();
function fileActions(node: FleetNavigation['nodes'][number]): FileActions {
  async function mountedPath(threadId: string, target: string, reveal: boolean, resolveOnly: boolean) {
    const file = await node.store.resolveFile(threadId, target);
    return localFiles.request<{ path: string }>('/files/open-mounted', { hostId: node.info.id, path: file.path, reveal, resolveOnly });
  }
  const localGateway = !fleet.standalone.value && fleet.nodes.find(candidate => candidate.info.local);
  const boundLocalNode = fleet.standalone.value && fleet.nodes.find(candidate => candidate.info.id === fleet.boundLocalId.value);
  const openLocal: FileActions['openLocalFile'] = (id, target, reveal) => reveal ? node.store.revealFile(id, target) : node.store.openFile(id, target);
  return {
    mobile,
    downloadUrl: mobile && !node.store.crossOrigin ? (threadId, target) => node.store.apiUrl('/files/download?' + new URLSearchParams({ threadId, target })) : undefined,
    downloadFile: node.store.crossOrigin ? async (threadId, target) => {
      const ticket = await node.store.downloadTicket({ threadId, target });
      const link = win.document.createElement('a');
      link.href = ticket.url; link.download = '';
      win.document.body.append(link); link.click(); link.remove();
    } : undefined,
    openLocalFile: localGateway && !node.direct ? node.info.local ? openLocal : (id, target, reveal = false) => mountedPath(id, target, reveal, false)
      : !mobile && boundLocalNode && node.info.id === boundLocalNode.info.id ? openLocal : undefined,
    copyWindowsPath: localGateway && !node.direct ? async (id, target) => {
      const result = await mountedPath(id, target, false, true);
      await win.navigator.clipboard.writeText(result.path); node.store.toast('已复制 Windows 路径');
    } : undefined,
    sendFile: !fleet.standalone.value && !node.direct && fleet.nodes.filter(candidate => !candidate.direct).length > 1 ? async (id, target) => { transferDialog.value?.show(node.info.id, id, target); } : undefined,
  };
}
const navigation: FleetNavigation = { ...fleet,
  manageNodes: () => nodesDialog.value?.show(),
  async newTask(hostId, path) { await fleet.select(hostId); await nextTick(); (mobile ? mobileWorkspace.value : workspace.value)?.showNew(path); },
  async rename(hostId, id) { await fleet.select(hostId); await nextTick(); (mobile ? mobileWorkspace.value : workspace.value)?.showName(id); },
};
function hashChanged() {
  if (booting.value) return;
  if (mobile) listing.value = !win.location.hash;
  if (win.location.hash || !mobile) void fleet.follow(win.location.hash);
}
function writeRoute() {
  const value = fleet.route();
  if (fleet.loading.value || booting.value) return;
  if (mobile && listing.value) return;
  if (value && win.location.hash.slice(1) !== value) win.location.hash = value;
  else if (!value && win.location.hash) win.history.replaceState(null, '', win.location.pathname + win.location.search);
}
watch(() => fleet.route(), writeRoute);
async function selectMobile(hostId: string, threadId: string) {
  await fleet.select(hostId, threadId); listing.value = false; writeRoute();
}
async function showConversation() {
  if (win.history.state?.viewerDialog === 'folder-dialog') await new Promise<void>(resolve => win.addEventListener('popstate', () => resolve(), { once: true }));
  listing.value = false; writeRoute();
}
function showList() { listing.value = true; win.history.pushState(null, '', win.location.pathname + win.location.search); }
function dialogToggled(event: Event) {
  const dialog = event.target;
  if (!mobile || !(dialog instanceof win.HTMLDialogElement)) return;
  if (dialog.open) win.history.pushState({ viewerDialog: dialog.id }, '', win.location.href);
  else if (win.history.state?.viewerDialog === dialog.id) win.history.back();
}
function historyChanged() {
  if (mobile) {
    const expected = win.history.state?.viewerDialog;
    for (const dialog of [...win.document.querySelectorAll<HTMLDialogElement>('dialog[open]')].reverse()) if (dialog.id !== expected) dialog.close();
    if (expected) return;
  }
  hashChanged();
}
async function resume() {
  if (!mobile || win.document.visibilityState !== 'visible' || syncing.value) return;
  syncing.value = true;
  try { await Promise.all(fleet.nodes.filter(node => !node.direct || node.info.online).map(node => node.store.resync())); }
  finally { syncing.value = false; }
}
onMounted(async () => {
  if (mobile) win.document.body.classList.add('viewer-mobile');
  win.addEventListener('hashchange', hashChanged);
  win.addEventListener('popstate', historyChanged);
  win.document.addEventListener('toggle', dialogToggled, true);
  win.document.addEventListener('visibilitychange', resume);
  win.addEventListener('online', resume);
  await fleet.start(viewerWindow().location.hash);
  if (!fleet.active.value?.direct || fleet.active.value.info.online) await fleet.follow(win.location.hash);
  booting.value = false;
});
onBeforeUnmount(() => {
  localFiles.dispose(); fleet.dispose(); win.document.body.classList.remove('viewer-mobile');
  win.removeEventListener('hashchange', hashChanged); win.removeEventListener('popstate', historyChanged);
  win.document.removeEventListener('toggle', dialogToggled, true); win.document.removeEventListener('visibilitychange', resume); win.removeEventListener('online', resume);
});
</script>
<template>
  <p v-if="fleet.loading.value" class="subtle workspace-loading" role="status">正在连接工作台…</p>
  <MobileWorkspace v-if="mobile && !fleet.loading.value && fleet.active.value" :key="fleet.active.value.key" ref="mobileWorkspace" :node="fleet.active.value" :fleet="navigation" :files="fileActions(fleet.active.value)" :listing="listing" :syncing="syncing" @select="selectMobile" @browse="showList" @conversation="showConversation" />
  <HostWorkspace v-else-if="!fleet.loading.value && fleet.active.value" :key="fleet.active.value.key + ':' + (fleet.boundLocalId.value === fleet.active.value.info.id) + ':' + (fleet.nodes.length > 1)" ref="workspace" :node="fleet.active.value" :fleet="navigation" :files="fleet.standalone.value || fleet.nodes.length > 1 ? fileActions(fleet.active.value) : undefined" />
  <main v-else-if="!fleet.loading.value && fleet.standalone.value && !fleet.nodes.length" class="standalone-onboarding">
    <h1>Codex Viewer · 独立前端模式</h1>
    <p>添加或导入执行电脑，即可查看会话与启动任务。</p>
    <button type="button" class="primary" @click="navigation.manageNodes?.()">管理电脑</button>
  </main>
  <NodesDialog ref="nodesDialog" :fleet="navigation" :mobile="mobile" />
  <FileTransferDialog ref="transferDialog" :fleet="navigation" />
  <p v-if="fleet.error.value" class="fleet-error" role="alert">{{ fleet.error.value }}</p>
</template>
