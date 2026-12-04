<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, useId } from 'vue';
import type { DraftReference, ThreadSearchHit } from '../../shared/references.ts';
import { relativeSessionTime, sessionRuntimeLabel, shortDirectory, useSessionSearch } from '../references.ts';
import { useViewer } from '../store.ts';
import { closeMobileDialog } from '../environment.ts';

const props = defineProps<{ mobile?: boolean }>();
const emit = defineEmits<{ forwarded: [] }>();
const store = useViewer(), heading = useId(), dialog = ref<HTMLDialogElement>();
const search = ref<HTMLInputElement>(), folderSelect = ref<HTMLSelectElement>();
const open = ref(false), query = ref(''), origin = ref(''), cwd = ref<string>();
const forward = shallowRef<Omit<DraftReference, 'id'>>();
const creating = ref(false), folder = ref(''), roots = ref<string[]>([]);
const busy = ref(false), error = ref('');
let generation = 0;
const folders = computed(() => [...new Set([cwd.value || '', ...roots.value, ...store.threads.value.map(t => t.cwd)].filter(Boolean))]);
const { hits, pending, error: searchError, warning } = useSessionSearch(store, () => open.value && !creating.value ? query.value.trim() : null, () => origin.value, () => cwd.value);
const sessions = computed(() => forward.value ? hits.value.filter(t => !store.state.entities[t.id]?.readOnly) : hits.value);

async function show(reference?: Omit<DraftReference, 'id'>) {
  const thread = store.current.value;
  if (!thread || open.value) return;
  origin.value = reference?.sourceThreadId || thread.id;
  cwd.value = reference?.cwd || thread.cwd;
  forward.value = reference;
  open.value = true;
  await nextTick();
  dialog.value?.showModal();
}
function reset() {
  open.value = false;
  query.value = ''; creating.value = false; error.value = ''; folder.value = ''; roots.value = [];
  forward.value = undefined;
  generation++;
}
function canForward(target?: string) {
  if (target && store.isSending(target)) {
    error.value = '请等待目标会话提交完成';
    return false;
  }
  if (store.draft.value?.sending || store.draft.value?.uploading) {
    error.value = '请等待当前提交或上传完成';
    return false;
  }
  return true;
}
async function finishForward(target: string, reference: Omit<DraftReference, 'id'>) {
  if (!canForward(target)) return;
  if (reference.kind === 'excerpt') store.attachExcerptReference(target, reference);
  else store.attachSessionReference(target, { id: reference.sourceThreadId, title: reference.title, cwd: reference.cwd || '', runtimeId: reference.runtimeId });
  if (props.mobile) await closeMobileDialog(dialog.value);
  else dialog.value?.close();
  emit('forwarded');
  void store.selectThread(target);
}
function choose(hit: ThreadSearchHit) {
  if (forward.value) {
    void finishForward(hit.id, forward.value);
  } else {
    store.attachSessionReference(origin.value, hit);
    dialog.value?.close();
  }
}
async function chooseFolder() {
  if (!canForward()) return;
  const attempt = ++generation;
  folder.value = cwd.value || '';
  creating.value = true; error.value = '';
  void nextTick(() => folderSelect.value?.focus());
  try {
    const data = await store.directories();
    if (attempt === generation) roots.value = data.roots;
  } catch (e) {
    if (attempt === generation) error.value = e instanceof Error ? e.message : String(e);
  }
}
function back() {
  generation++; creating.value = false; error.value = '';
  void nextTick(() => search.value?.focus());
}
async function confirm() {
  const reference = forward.value;
  if (!reference || !folder.value || busy.value || !canForward()) return;
  busy.value = true; error.value = '';
  try {
    await finishForward(await store.referenceTarget(folder.value), reference);
  } catch (e) { error.value = e instanceof Error ? e.message : String(e); }
  finally { busy.value = false; }
}

onBeforeUnmount(() => { generation++; });
defineExpose({ show });
</script>

<template>
  <dialog :id="heading + '-dialog'" ref="dialog" class="workspace-dialog session-picker" :class="{ 'mobile-action-sheet': mobile }" :aria-labelledby="heading"
    @close="reset" @cancel="busy && $event.preventDefault()">
    <header class="dialog-header">
      <h2 :id="heading">{{ creating ? '新建对话' : forward ? '选择目标会话' : '引用会话' }}</h2>
      <button type="button" class="quiet" :disabled="busy" :autofocus="mobile" @click="dialog?.close()">关闭</button>
    </header>
    <form v-if="creating" @submit.prevent="confirm">
      <div class="dialog-body">
        <div class="session-picker-folder">
          <label :for="heading + '-folder'">文件夹</label>
          <select :id="heading + '-folder'" ref="folderSelect" v-model="folder" required :disabled="busy">
            <option disabled value="">选择文件夹</option>
            <option v-for="path in folders" :key="path" :value="path">{{ path }}</option>
          </select>
        </div>
        <p v-if="error" class="session-picker-error" role="alert">{{ error }}</p>
      </div>
      <div class="dialog-actions">
        <button type="button" class="quiet" :disabled="busy" @click="back">返回</button>
        <button type="submit" :disabled="!folder || busy">{{ busy ? '正在创建…' : '创建并添加引用' }}</button>
      </div>
    </form>
    <template v-else>
      <div class="session-picker-search">
        <label class="sr-only" :for="heading + '-search'">搜索所有项目的会话</label>
        <input :id="heading + '-search'" ref="search" v-model="query" type="search" placeholder="搜索所有项目的会话" :autofocus="!mobile">
      </div>
      <p v-if="warning" class="session-picker-status subtle" role="status">{{ warning }}</p>
      <div class="session-picker-results">
        <button v-for="hit in sessions" :key="hit.id" type="button" class="session-picker-option" @click="choose(hit)">
          <span class="session-hit-title" :title="hit.title">{{ hit.title }}</span>
          <span class="session-hit-meta">
            <span class="session-hit-directory" :title="hit.cwd">{{ shortDirectory(hit.cwd) }}</span>
            <span class="reference-badge">{{ sessionRuntimeLabel(hit.runtimeId) }}</span>
            <span class="session-hit-time">{{ relativeSessionTime(hit.updatedAt) }}</span>
          </span>
        </button>
        <p v-if="!sessions.length && !warning" class="session-picker-status subtle" role="status">{{ pending ? '正在搜索…' : searchError ? '未能搜索其他项目' : query ? '没有匹配的会话' : '暂无可选会话' }}</p>
        <p v-else-if="searchError" class="session-picker-status subtle" role="status">跨项目搜索暂不可用</p>
      </div>
      <p v-if="error" class="session-picker-error" role="alert">{{ error }}</p>
      <div v-if="forward" class="dialog-actions">
        <button type="button" class="quiet" @click="chooseFolder">＋ 新建对话</button>
      </div>
    </template>
  </dialog>
</template>
