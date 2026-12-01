<script setup lang="ts">
import { computed, nextTick, provide, ref, watch } from 'vue';
import type { FleetNavigation } from './fleet.ts';
import { fleetKey } from './fleet.ts';
import type { FileActions } from './file-actions.ts';
import { fileActionsKey } from './file-actions.ts';
import { viewerKey, threadTitle } from './store.ts';
import { transcriptMemoryKey } from './transcript.ts';
import MobileSessions from './components/MobileSessions.vue';
import Conversation from './components/Conversation.vue';
import Composer from './components/Composer.vue';
import ApprovalCard from './components/ApprovalCard.vue';
import MobileFolderDialog from './components/MobileFolderDialog.vue';
import NameDialog from './components/NameDialog.vue';
import SkillsDialog from './components/SkillsDialog.vue';
import { viewerWindow } from './environment.ts';

const props = defineProps<{ node: FleetNavigation['nodes'][number]; fleet: FleetNavigation; files: FileActions; listing: boolean; syncing?: boolean }>();
const emit = defineEmits<{ select: [hostId: string, threadId: string]; browse: []; conversation: [] }>();
const store = props.node.store;
provide(viewerKey, store); provide(fleetKey, props.fleet); provide(fileActionsKey, props.files); provide(transcriptMemoryKey, props.node.memory);
const { current, draft, approvals } = store;
const folder = ref<InstanceType<typeof MobileFolderDialog>>(), name = ref<InstanceType<typeof NameDialog>>(), skills = ref<InstanceType<typeof SkillsDialog>>();
const conversation = ref<InstanceType<typeof Conversation>>(), composer = ref<InstanceType<typeof Composer>>();
const actions = ref<HTMLDialogElement>(), machines = ref<HTMLDialogElement>(), newHost = ref(props.node.info.id);
watch(() => props.fleet.nodes.map(node => node.info.id), ids => {
  if (!ids.includes(newHost.value)) newHost.value = props.fleet.activeId.value;
});
const error = computed(() => {
  const detail = current.value?.turns?.at(-1)?.error;
  const message = detail && typeof detail === 'object' && 'message' in detail ? String(detail.message) : detail ? String(detail) : '';
  return store.state.error || draft.value?.error || draft.value?.readError || current.value?.runtimeError || (message === 'Native outcome unknown; input was not replayed' ? '上一轮执行结果未知，旧消息未重发。' : message);
});
const status = computed(() => props.syncing || store.state.hydrating ? '正在同步…' : store.state.connection !== '已连接' ? store.state.connection : current.value ? store.status(current.value)[1] : '正在读取…');
async function newTask() {
  if (props.fleet.nodes.length === 1) await props.fleet.newTask(props.node.info.id);
  else machines.value?.showModal();
}
async function chooseMachine() {
  await closeSheet(machines.value);
  await props.fleet.newTask(newHost.value);
}
async function action(kind: 'find' | 'rename') {
  await closeSheet(actions.value);
  if (kind === 'find') conversation.value?.openSearch();
  else name.value?.show();
}
async function closeSheet(dialog?: HTMLDialogElement) {
  if (!dialog) return;
  const win = viewerWindow();
  const closed = win.history.state?.viewerDialog === dialog.id ? new Promise<void>(resolve => win.addEventListener('popstate', () => resolve(), { once: true })) : Promise.resolve();
  dialog.close(); await closed; await nextTick();
}
defineExpose({ showNew: (path?: string) => folder.value?.show(path, !!path), showName: (id: string) => name.value?.show(id) });
</script>

<template>
  <div class="mobile-workspace">
    <MobileSessions v-if="listing" :fleet="fleet" @select="(hostId, threadId) => emit('select', hostId, threadId)" @new="newTask" />
    <main v-else class="mobile-chat" aria-label="手机对话">
      <header class="mobile-chat-bar">
        <button class="quiet mobile-icon-button" aria-label="返回会话列表" @click="emit('browse')"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="m14 5-7 7 7 7"/></svg></button>
        <div class="mobile-chat-heading"><h1 id="title">{{ current ? threadTitle(current) : '正在读取会话…' }}</h1><p><span>{{ node.info.name }}</span><span aria-hidden="true">·</span><span id="connection" role="status">{{ status }}</span></p></div>
        <button class="quiet mobile-icon-button" aria-label="会话设置" :disabled="!current" @click="composer?.openSettings()"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="3" fill="var(--bg-app)"/><circle cx="15" cy="17" r="3" fill="var(--bg-app)"/></svg></button>
        <button class="quiet mobile-icon-button" aria-label="更多会话操作" @click="actions?.showModal()"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg></button>
      </header>
      <p v-if="error" id="error" role="alert">{{ error }}</p>
      <section class="reading-area"><Conversation v-if="current" ref="conversation" mobile :key="store.state.currentId" /></section>
      <section class="mobile-interaction" aria-label="输入与待处理请求" :inert="syncing" :aria-busy="syncing">
        <section v-if="approvals.length" id="approvals" aria-label="待处理请求"><ApprovalCard v-for="request in approvals" :key="request.id" :request="request" /></section>
        <Composer ref="composer" mobile @skills="skills?.show($event)" />
      </section>
    </main>
    <MobileFolderDialog ref="folder" @created="emit('conversation')" /><NameDialog ref="name" /><SkillsDialog ref="skills" />
    <dialog id="mobile-actions" ref="actions" class="workspace-dialog mobile-action-sheet" aria-labelledby="mobile-actions-title"><header class="dialog-header"><h2 id="mobile-actions-title">对话操作</h2><button class="quiet" aria-label="关闭对话操作" @click="actions?.close()">关闭</button></header><div class="dialog-body"><p class="mobile-project-path">{{ current?.cwd }}</p><button class="quiet" @click="action('find')">查找对话</button><button class="quiet" @click="action('rename')">重命名</button><button class="quiet" @click="store.resync(); actions?.close()">重新同步</button></div></dialog>
    <dialog id="mobile-new-host" ref="machines" class="workspace-dialog mobile-action-sheet" aria-labelledby="mobile-new-host-title"><header class="dialog-header"><h2 id="mobile-new-host-title">在哪里开始？</h2><button class="quiet" aria-label="关闭电脑选择" @click="machines?.close()">关闭</button></header><div class="dialog-body"><label for="mobile-task-host">执行电脑</label><select id="mobile-task-host" v-model="newHost" aria-label="新任务执行电脑"><option v-for="host in fleet.nodes" :key="host.info.id" :value="host.info.id">{{ host.info.name }} · {{ host.store.state.connection }}</option></select></div><div class="dialog-actions"><button class="primary" @click="chooseMachine">选择项目</button></div></dialog>
    <div id="toast" role="status" :hidden="!store.state.toast">{{ store.state.toast }}</div>
  </div>
</template>
