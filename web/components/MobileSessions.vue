<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { FleetNavigation } from '../fleet.ts';
import { threadTitle } from '../store.ts';
import { workspacePath } from '../workspace-path.ts';

const props = defineProps<{ fleet: FleetNavigation }>();
const emit = defineEmits<{ select: [hostId: string, threadId: string]; new: [] }>();
const query = ref(''), host = ref('');
const logo = new URL('../assets/icon.png', import.meta.url).href;
watch(() => props.fleet.nodes.map(node => node.info.id), ids => {
  if (host.value && !ids.includes(host.value)) host.value = '';
});
const nodes = computed(() => props.fleet.nodes.filter(node => !host.value || node.info.id === host.value));
const rows = computed(() => nodes.value.flatMap(node => node.store.threads.value.map(thread => ({ node, thread, status: node.store.status(thread) }))));
const running = computed(() => rows.value.filter(row => row.status[0] === 'running').length);
const attention = computed(() => rows.value.filter(row => row.status[0] === 'attention').length);
function compareActivity(a: (typeof rows.value)[number], b: (typeof rows.value)[number]) {
  return (b.node.store.activityAt(b.thread) - a.node.store.activityAt(a.thread))
    || ((b.thread.updatedAt || 0) - (a.thread.updatedAt || 0))
    || b.thread.id.localeCompare(a.thread.id);
}
const groups = computed(() => {
  const result = new Map<string, { key: string; name: string; path: string; hostName: string; rows: typeof rows.value }>();
  const search = query.value.trim().toLocaleLowerCase();
  for (const row of rows.value) {
    const path = workspacePath(row.thread.projectRoot || row.thread.cwd);
    if (search && !`${threadTitle(row.thread)} ${path} ${row.node.info.name}`.toLocaleLowerCase().includes(search)) continue;
    const key = row.node.info.id + ':' + path;
    if (!result.has(key)) result.set(key, { key, path, name: path.split('/').at(-1) || path, hostName: row.node.info.name, rows: [] });
    result.get(key)!.rows.push(row);
  }
  const grouped = [...result.values()];
  for (const group of grouped) group.rows.sort(compareActivity);
  return grouped.sort((a, b) => compareActivity(a.rows[0]!, b.rows[0]!));
});
const loading = computed(() => nodes.value.some(node => node.store.state.listLoading || node.store.state.moreLoading));
const errors = computed(() => nodes.value.map(node => node.store.state.listError).filter(Boolean));
const more = computed(() => nodes.value.some(node => node.store.state.cursor));
async function loadMore() { await Promise.all(nodes.value.filter(node => node.store.state.cursor).map(node => node.store.loadThreads(true))); }
async function refresh() { await Promise.all(nodes.value.map(node => node.direct && !node.info.online ? props.fleet.reconnect(node.info.id) : node.store.resync())); }
</script>

<template>
  <section class="mobile-sessions" aria-label="会话列表">
    <header class="mobile-home-bar">
      <div class="mobile-brand"><img :src="logo" alt="" width="30" height="30"><span>Codex <small>Viewer</small></span></div>
      <button v-if="fleet.manageNodes" type="button" class="quiet mobile-manage-nodes" aria-label="管理电脑" @click="fleet.manageNodes()">管理电脑</button>
      <button class="quiet mobile-icon-button" aria-label="刷新会话" :disabled="loading" @click="refresh"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M20 7v5h-5M4 17v-5h5M6.1 7a7 7 0 0 1 11.6-1L20 9M4 15l2.3 3A7 7 0 0 0 17.9 17"/></svg></button>
      <button class="mobile-icon-button primary" aria-label="新建任务" @click="emit('new')"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></button>
    </header>
    <div class="mobile-list-heading"><h1>会话</h1><p v-if="running || attention"><span v-if="running">{{ running }} 个进行中</span><span v-if="attention" class="attention">{{ attention }} 个待处理</span></p><p v-else>你的项目与对话</p></div>
    <div class="mobile-session-filters">
      <label class="mobile-search"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/></svg><input v-model="query" type="search" aria-label="搜索任务" placeholder="搜索已加载会话" autocomplete="off"></label>
      <label v-if="fleet.nodes.length > 1" class="mobile-host-filter"><span class="sr-only">筛选电脑</span><select v-model="host" aria-label="筛选电脑"><option value="">全部电脑</option><option v-for="node in fleet.nodes" :key="node.info.id" :value="node.info.id">{{ node.info.name }}</option></select></label>
    </div>
    <nav class="mobile-session-scroll" aria-label="任务列表">
      <section v-for="group in groups" :key="group.key" class="mobile-project" :data-host-id="group.rows[0]!.node.info.id">
        <header><span :title="group.path">{{ group.name }}</span><small>{{ group.hostName }}</small></header>
        <button v-for="row in group.rows" :key="row.thread.id" class="mobile-session-row" :data-host-id="row.node.info.id" :data-thread-id="row.thread.id" :aria-label="`${threadTitle(row.thread)} · ${row.node.info.name}`" @click="emit('select', row.node.info.id, row.thread.id)">
          <span class="mobile-session-text"><strong>{{ threadTitle(row.thread) }}</strong><span class="mobile-session-meta"><i :class="row.status[0]" aria-hidden="true"></i>{{ row.node.store.state.connection !== '已连接' ? row.node.store.state.connection : row.status[1] }}<span v-if="row.thread.preview" class="mobile-session-preview">· {{ row.thread.preview }}</span></span></span>
          <svg class="mobile-row-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>
        </button>
      </section>
      <div v-if="!groups.length" class="mobile-empty"><h2>{{ loading ? '正在读取会话…' : query ? '没有匹配的会话' : '从一个任务开始' }}</h2><p>{{ query ? '搜索覆盖已加载的会话，你也可以继续加载历史。' : '选择电脑上的项目，开始对话。' }}</p><button v-if="!query && !loading" class="primary" @click="emit('new')">新建任务</button></div>
      <p v-for="error in errors" :key="error" class="mobile-list-error" role="alert">{{ error }}</p>
      <button v-if="more" class="quiet mobile-load-more" :disabled="loading" @click="loadMore">{{ loading ? '正在加载…' : errors.length ? '重试加载' : '加载更早会话' }}</button>
      <div class="mobile-machines" aria-label="电脑连接状态"><span v-for="node in nodes" :key="node.info.id"><i :class="{ online: node.store.state.connection === '已连接' }" aria-hidden="true"></i>{{ node.info.name }} · {{ node.store.state.connection }}</span></div>
    </nav>
  </section>
</template>
