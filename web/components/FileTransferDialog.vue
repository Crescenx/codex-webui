<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue';
import type { FileTransfer } from '../../shared/file-transfer.ts';
import type { FleetNavigation } from '../fleet.ts';
import { viewerWindow } from '../environment.ts';

const props = defineProps<{ fleet: FleetNavigation }>();
const dialog = ref<HTMLDialogElement>(), sourceId = ref(''), threadId = ref(''), target = ref('');
const destinationId = ref(''), customDirectory = ref(false), directory = ref(''), roots = ref<string[]>([]);
const transfer = ref<FileTransfer>(), operationId = ref(''), submitted = ref(false), working = ref(false), error = ref('');
const storageWarning = ref('');
const source = computed(() => props.fleet.nodes.find(node => node.info.id === sourceId.value));
const destinations = computed(() => props.fleet.nodes.filter(node => node.info.id !== sourceId.value));
const destination = computed(() => destinations.value.find(node => node.info.id === destinationId.value));
const choices = computed(() => [...new Set([...roots.value, ...(destination.value?.store.threads.value.map(thread => thread.cwd) || [])])]);
const inbox = computed(() => roots.value[0] ? roots.value[0].replace(/\/$/, '') + '/Inbox' : '对方的统一收件目录');
const pending = computed(() => transfer.value && ['preparing', 'transferring'].includes(transfer.value.state));
const labels: Record<FileTransfer['state'], string> = { preparing: '正在准备', transferring: '正在传送', completed: '已送达', failed: '发送失败', unknown: '结果尚未确认' };
type Saved = { id: string; destinationId: string; directory?: string };
const memory = new Map<string, Saved | undefined>();
let timer: ReturnType<typeof setTimeout> | undefined, generation = 0;
const key = () => JSON.stringify([sourceId.value, threadId.value, target.value]);
function saved(): Record<string, Saved | undefined> {
  let records: Record<string, Saved> = {};
  try { records = JSON.parse(viewerWindow().localStorage.getItem('viewer-file-transfers') || '{}') || {}; } catch {}
  return { ...records, ...Object.fromEntries(memory) };
}
function forget(taskKey: string, id: string) {
  if (saved()[taskKey]?.id !== id) return;
  memory.set(taskKey, undefined);
  try { viewerWindow().localStorage.setItem('viewer-file-transfers', JSON.stringify(saved())); } catch {}
}
function remember() {
  memory.set(key(), { id: operationId.value, destinationId: destinationId.value, ...(customDirectory.value ? { directory: directory.value.trim() } : {}) });
  try {
    const records = saved();
    viewerWindow().localStorage.setItem('viewer-file-transfers', JSON.stringify(records));
    storageWarning.value = '';
  } catch { storageWarning.value = '浏览器无法保存传送记录，请保持此页面打开，查询完成后再离开。'; }
}
function close() { generation++; clearTimeout(timer); working.value = false; }
async function loadRoots() {
  const node = destination.value, version = generation;
  roots.value = [];
  if (!node) return;
  try { const result = await node.store.directories(); if (version === generation && destination.value === node) roots.value = result.roots; }
  catch (e) { if (version === generation) error.value = e instanceof Error ? e.message : String(e); }
}
async function check() {
  const node = source.value, id = operationId.value, version = generation;
  if (!node || !id || working.value) return;
  clearTimeout(timer); working.value = true; error.value = '';
  try {
    const result = await node.store.fileTransfer(id);
    if (version !== generation) return;
    transfer.value = result;
    if (['preparing', 'transferring'].includes(result.state)) timer = setTimeout(() => void check(), 1000);
  } catch (e) { if (version === generation) error.value = e instanceof Error ? e.message : String(e); }
  finally { if (version === generation) working.value = false; }
}
async function show(hostId: string, id: string, file: string) {
  close(); sourceId.value = hostId; threadId.value = id; target.value = file;
  transfer.value = undefined; submitted.value = false; error.value = ''; customDirectory.value = false; directory.value = '';
  destinationId.value = destinations.value[0]?.info.id || ''; operationId.value = crypto.randomUUID();
  const previous = saved()[key()];
  if (previous && typeof previous.id === 'string' && destinations.value.some(node => node.info.id === previous.destinationId)) {
    operationId.value = previous.id; destinationId.value = previous.destinationId;
    directory.value = previous.directory || ''; customDirectory.value = !!previous.directory; submitted.value = true;
  }
  dialog.value?.showModal();
  void loadRoots(); if (submitted.value) void check();
}
async function send() {
  const node = source.value, version = generation;
  if (!node || !destination.value || submitted.value || working.value || customDirectory.value && !directory.value.trim()) return;
  const taskKey = key(), id = operationId.value;
  submitted.value = true; working.value = true; error.value = ''; remember();
  try {
    const result = await node.store.sendFile(threadId.value, target.value, destinationId.value, id, customDirectory.value ? directory.value.trim() : undefined);
    if (version !== generation) return;
    transfer.value = result;
    if (['preparing', 'transferring'].includes(result.state)) timer = setTimeout(() => void check(), 1000);
  } catch (e) {
    const status = e && typeof e === 'object' && 'status' in e ? Number(e.status) : 0;
    if (status >= 400 && status < 500) {
      forget(taskKey, id);
      if (key() !== taskKey || operationId.value !== id) return;
      generation++; clearTimeout(timer); working.value = false;
      submitted.value = false;
      error.value = e instanceof Error ? e.message : String(e);
    } else if (version === generation) error.value = (e instanceof Error ? e.message : String(e)) + '；可查询这次发送的结果。';
  }
  finally { if (version === generation) working.value = false; }
}
function another() { clearTimeout(timer); transfer.value = undefined; submitted.value = false; operationId.value = crypto.randomUUID(); error.value = ''; }
async function copyPath() {
  if (!transfer.value?.destinationPath) return;
  try { await viewerWindow().navigator.clipboard.writeText(transfer.value.destinationPath); }
  catch { error.value = '无法访问剪贴板，请选中目标路径复制。'; }
}
onBeforeUnmount(close);
defineExpose({ show });
</script>

<template>
  <dialog id="file-transfer-dialog" ref="dialog" class="workspace-dialog" aria-labelledby="file-transfer-title" @close="close">
    <header class="dialog-header"><h2 id="file-transfer-title">发送至另一台机器</h2><button type="button" class="quiet" @click="dialog?.close()">关闭</button></header>
    <div class="dialog-body transfer-body">
      <p>{{ source?.info.name }} → {{ destination?.info.name }}</p>
      <p class="transfer-path">{{ target }}</p>
      <fieldset :disabled="submitted || working">
        <label for="transfer-destination">接收电脑</label>
        <select id="transfer-destination" v-model="destinationId" @change="error = ''; loadRoots()"><option v-for="node in destinations" :key="node.info.id" :value="node.info.id">{{ node.info.name }}</option></select>
        <label><input v-model="customDirectory" type="radio" :value="false">统一收件目录</label>
        <p v-if="!customDirectory" class="subtle transfer-path">{{ inbox }}</p>
        <label><input v-model="customDirectory" type="radio" :value="true">指定项目目录</label>
        <label v-if="customDirectory" for="transfer-directory" class="sr-only">目标项目目录</label>
        <input v-if="customDirectory" id="transfer-directory" v-model="directory" list="transfer-projects" placeholder="对方电脑上的项目完整路径" autocomplete="off" spellcheck="false">
        <datalist id="transfer-projects"><option v-for="path in choices" :key="path" :value="path" /></datalist>
      </fieldset>
      <p class="subtle">保留原文件；同名文件分别保留。关闭窗口后传送继续。</p>
      <div v-if="transfer" role="status" aria-live="polite">
        <p>{{ labels[transfer.state] }}<span v-if="transfer.size"> · {{ transfer.transferredBytes.toLocaleString() }} / {{ transfer.size.toLocaleString() }} 字节</span></p>
        <progress v-if="pending" :value="transfer.transferredBytes" :max="transfer.size || undefined" aria-label="文件传送进度" />
        <p v-if="transfer.destinationPath" class="transfer-path">{{ transfer.destinationPath }}</p>
        <p v-if="transfer.error">{{ transfer.error }}</p>
      </div>
      <p v-if="error" role="alert">{{ error }}</p>
      <p v-if="storageWarning" role="status">{{ storageWarning }}</p>
    </div>
    <footer class="dialog-actions">
      <button v-if="transfer?.destinationPath" type="button" class="quiet" @click="copyPath">复制目标路径</button>
      <button v-if="submitted" type="button" class="quiet" :disabled="working" @click="check">查询结果</button>
      <button v-if="transfer && ['completed', 'failed'].includes(transfer.state)" type="button" class="quiet" @click="another">另发一份</button>
      <button v-if="!submitted" id="transfer-send" type="button" :disabled="!destination || working || customDirectory && !directory.trim()" @click="send">发送文件</button>
    </footer>
  </dialog>
</template>

<style scoped>
.transfer-body { display: grid; gap: 12px; }
.transfer-body p { margin: 0; }
.transfer-body fieldset { display: grid; gap: 10px; border: 0; padding: 0; min-width: 0; }
.transfer-body fieldset label { display: flex; align-items: center; gap: 8px; }
.transfer-path { white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; }
.transfer-body progress { width: 100%; }
</style>
