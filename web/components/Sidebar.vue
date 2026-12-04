<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import DefaultPermissions from './DefaultPermissions.vue';
import DefaultModelPolicy from './DefaultModelPolicy.vue';
import DeleteThreadDialog from './DeleteThreadDialog.vue';
import { threadTitle, useViewer } from '../store.ts';
import { fleetKey } from '../fleet.ts';
import { inWorkspace, workspacePath } from '../workspace-path.ts';
const props=defineProps<{flat?:boolean;title?:string;busy?:boolean;embedded?:boolean;cwd?:string}>();
const emit = defineEmits<{ new: [path?: string]; selected: []; collapse: []; find: []; rename: [id:string] }>();
const deletion=ref<InstanceType<typeof DeleteThreadDialog>>();
const store = useViewer(), fleet = inject(fleetKey, undefined), { threads } = store;
const nodes = computed(() => fleet?.nodes || [{ info: { id: 'local', name: '', local: true }, store }]);
const offlineHosts = computed(() => nodes.value.filter(node => !node.info.local && node.store.state.connection === '已离线'));
const newHost = ref(fleet?.activeId.value || 'local');
watch(() => nodes.value.map(node => node.info.id), ids => {
  if (!ids.includes(newHost.value)) newHost.value = fleet?.activeId.value || ids[0] || '';
});
function newTask(path?: string, hostId = newHost.value) { if (fleet) fleet.newTask(hostId, path); else emit('new', path); }
function rename(hostId: string, id: string) { if (fleet) fleet.rename(hostId, id); else emit('rename', id); }
const query = ref('');
const scope = ref(''), autoBlocked = ref(false);
const positions = new Map<string, number>();
const nav = ref<HTMLElement>(), more = ref<HTMLElement>(), loading = ref(false);
let observer: IntersectionObserver | undefined, generation = 0, activeLoad: Promise<void> | undefined;
const logo = new URL('../assets/icon.png', import.meta.url).href;
const groups = computed(() => {
  const projects = new Map<string, { root: string; hostId: string; hostName: string; owner: typeof store; members: (typeof threads.value)[number][] }>();
  for (const node of nodes.value) for (const t of node.store.threads.value) {
    if (props.cwd && !inWorkspace(props.cwd, t.cwd)) continue;
    const root = props.flat ? props.title || 'Vault Assistant' : workspacePath(t.projectRoot || t.cwd);
    const key = nodes.value.length > 1 ? node.info.id + ':' + root : root;
    if (!projects.has(key)) projects.set(key, { root, hostId: node.info.id, hostName: node.info.name, owner: node.store, members: [] });
    projects.get(key)!.members.push(t);
  }
  const search = query.value.trim().toLowerCase();
  return [...projects].map(([key, group]) => {
    const { root, members, owner } = group;
    members.sort((a, b) => (owner.activityAt(b) - owner.activityAt(a))
      || ((b.updatedAt || 0) - (a.updatedAt || 0))
      || b.id.localeCompare(a.id));
    const visible = members.filter(t => `${threadTitle(t)} ${t.cwd} ${root} ${group.hostName}`.toLowerCase().includes(search));
    const waiting = members.filter(t => owner.status(t)[0] === 'attention').length, running = members.filter(t => owner.status(t)[0] === 'running').length;
    return { ...group, key, visible, waiting, running };
  }).sort((a, b) => {
    const aTop = a.visible[0] || a.members[0], bTop = b.visible[0] || b.members[0];
    return ((bTop ? b.owner.activityAt(bTop) : 0) - (aTop ? a.owner.activityAt(aTop) : 0))
      || ((bTop?.updatedAt || 0) - (aTop?.updatedAt || 0))
      || a.key.localeCompare(b.key);
  });
});
const visibleGroups = computed(() => groups.value.filter(g => (!scope.value || g.key === scope.value) && g.visible.length));
const paginationOwners = computed(() => scope.value ? groups.value.filter(g => g.key === scope.value).map(g => g.owner) : nodes.value.map(node => node.store));
const moreAvailable = computed(() => paginationOwners.value.some(owner => owner.state.cursor));
const paginationReady = computed(() => paginationOwners.value.filter(owner => owner.state.cursor && !owner.state.authExpired && !owner.state.moreLoading));
const paginationError = computed(() => paginationOwners.value.map(owner => owner.state.listError).filter(Boolean).join('；'));
function sessions(g: (typeof groups.value)[number]) {
  if (props.flat || scope.value || query.value.trim() || g.members.length <= 6) return g.visible;
  const recent = g.visible.slice(0, 6), selected = g.visible.find(t => g.owner === store && t.id === store.state.currentId);
  if (g.owner.state.collapsed[g.root]) return selected ? [selected] : [];
  return selected && !recent.some(t => t.id === selected.id) ? [...recent, selected] : recent;
}
function shownCount() { return visibleGroups.value.reduce((count, g) => count + sessions(g).length, 0); }
async function loadMore(automatic = false) {
  if (loading.value) return;
  const own = ++generation, root = scope.value, search = query.value, before = shownCount();
  loading.value = true;
  let job!: Promise<void>;
  job = (async () => {
    try {
      do {
        const ready = paginationReady.value.filter(owner => !automatic || !owner.remote || owner.state.connection === '已连接');
        if (!ready.length) break;
        await Promise.all(ready.map(owner => owner.loadThreads(true)));
        await nextTick();
        if (own !== generation || root !== scope.value || search !== query.value) break;
        if (ready.some(owner => owner.state.listError) || shownCount() > before) break;
      } while (moreAvailable.value);
    } finally {
      loading.value = false;
      if (own === generation) autoBlocked.value = shownCount() <= before;
      if (activeLoad === job) activeLoad = undefined;
    }
  })();
  activeLoad = job;
  return job;
}
function checkOuter() {
  if (!props.flat && !scope.value) return;
  const el = nav.value, sentinel = more.value;
  if (!el || !sentinel || !el.clientHeight || query.value || autoBlocked.value || paginationError.value) return;
  // Short lists have explicit buttons. Capped/collapsed projects must not drain history.
  if (el.scrollHeight <= el.clientHeight + 1 && threads.value.length) return;
  if (sentinel.getBoundingClientRect().top < el.getBoundingClientRect().bottom + 80) void loadMore(true);
}
async function openProject(g: (typeof groups.value)[number]) {
  const beforeCount = g.members.length;
  const needsFetch = beforeCount <= sessions(g).length && Boolean(g.owner.state.cursor);
  scope.value = g.key;
  if (needsFetch) {
    await nextTick();
    if (activeLoad) await activeLoad.catch(() => {});
    const currentGroup = groups.value.find(item => item.key === g.key);
    if (scope.value === g.key && currentGroup && currentGroup.members.length <= beforeCount && currentGroup.owner.state.cursor) await loadMore();
  }
}
function markAllRead() { for (const node of nodes.value) node.store.markAllRead(); }
function toggleProject(g: (typeof groups.value)[number]) { generation++; g.owner.toggleProject(g.root); }
watch([scope, query], async ([root, search], [oldRoot, oldSearch]) => {
  generation++; autoBlocked.value = false;
  if (nav.value) positions.set(oldRoot + ':' + !!oldSearch, nav.value.scrollTop);
  await nextTick();
  if (nav.value) nav.value.scrollTop = positions.get(root + ':' + !!search) || 0;
});
function referenceToCurrent(t: (typeof threads.value)[number]) {
  if (store.attachSessionReference(store.state.currentId, { id: t.id, title: threadTitle(t), cwd: t.cwd, runtimeId: t.runtimeId })) {
    store.toast('已添加到当前草稿引用');
  }
}
function rowLabel(g: (typeof groups.value)[number], t: (typeof threads.value)[number]) { return `${threadTitle(t)} · ${g.owner.status(t)[1]} · ${g.hostName ? g.hostName + ' · ' : ''}${t.cwd}`; }
onMounted(() => {
  observer = new IntersectionObserver(checkOuter, { root: nav.value, rootMargin: '80px' });
  if (more.value) observer.observe(more.value);
});
onBeforeUnmount(() => { generation++; observer?.disconnect(); });
async function select(hostId: string, id: string) { if (fleet) await fleet.select(hostId, id); else await store.selectThread(id); emit('selected'); }
async function notifications() { if ('Notification' in window) store.toast(await Notification.requestPermission() === 'granted' ? '通知已开启' : '浏览器未允许通知'); }
</script>

<template>
  <aside id="sidebar" class="sidebar" :class="{'flat-sessions':flat}" :aria-label="flat?'会话':'项目与会话'">
    <div class="brand"><img class="brand-mark" :src="logo" alt="" width="36" height="36"><span>{{flat?title||'Vault Assistant':'Codex'}} <small v-if="!flat">VIEWER</small></span><button id="sidebar-collapse" class="quiet" aria-label="收起侧栏" title="收起侧栏" @click="emit('collapse')">⇤</button></div>
    <button id="new" class="new-thread" :disabled="busy || store.state.restarting || store.state.restartPending" @click="newTask()">＋ {{flat?'新对话':'新任务'}}</button>
    <div v-if="fleet?.standalone.value || nodes.length > 1" class="host-controls">
      <label class="sr-only" for="host-select">新任务执行电脑</label>
      <select id="host-select" v-model="newHost" aria-label="新任务执行电脑"><option v-for="node in nodes" :key="node.info.id" :value="node.info.id">{{ node.info.name }} · {{ node.store.state.connection }}</option></select>
      <button v-if="fleet?.manageNodes" type="button" class="quiet" @click="fleet.manageNodes()">管理电脑</button>
      <button v-for="node in offlineHosts" :key="node.info.id" type="button" class="quiet host-reconnect" @click="fleet?.reconnect(node.info.id)">重连 {{ node.info.name }}</button>
    </div>
    <label class="sr-only" for="search">搜索任务</label><input id="search" v-model="query" type="search" :placeholder="flat?'搜索会话标题…':'搜索已加载任务…'">
    <button type="button" class="quiet conversation-find" :disabled="!store.current.value" @click="emit('find')">查找对话</button>
    <div id="sidebar-conversation-search"></div>
    <div v-if="!flat" class="sidebar-heading"><button v-if="scope" id="all-projects" class="quiet" @click="scope = ''">← 全部项目</button><span v-else>项目概览 · {{ groups.length }}</span></div>
    <label v-if="!flat" class="sr-only" for="project-scope">查看项目</label><select v-if="!flat" id="project-scope" v-model="scope"><option value="">全部项目</option><option v-for="g in groups" :key="g.key" :value="g.key">{{ nodes.length > 1 ? g.hostName + ' · ' : '' }}{{ g.root.split('/').at(-1) || g.root }}</option></select>
    <nav ref="nav" id="threads" aria-label="任务列表" @scroll.passive="checkOuter">
      <p v-if="store.state.listLoading && !threads.length" class="subtle" role="status">正在读取会话…</p><p v-else-if="!visibleGroups.length" class="subtle" role="status">{{ query ? '已加载会话中没有匹配。可清空搜索或继续加载历史。' : scope ? '此项目暂无已加载会话。' : flat ? '从新对话开始。' : '选择项目，新建你的第一个任务。' }}<button v-if="scope && query" class="quiet" @click="scope = ''">搜索全部项目</button><button v-if="query" class="quiet" @click="query = ''">清空搜索</button></p>
      <section v-for="g in visibleGroups" :key="g.key" class="project" :data-host-id="g.hostId">
        <div v-if="!flat" class="project-header">
          <button class="project-toggle quiet" :title="g.root" :disabled="!!scope || g.members.length <= 6" :aria-expanded="!!scope || g.members.length <= 6 || !g.owner.state.collapsed[g.root] || !!query" @click="!scope && toggleProject(g)"><span v-if="!scope && g.members.length > 6" class="project-chevron" aria-hidden="true">{{ g.owner.state.collapsed[g.root] && !query ? '▸' : '▾' }}</span><svg class="project-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M2.5 5a1.5 1.5 0 0 1 1.5-1.5h4l2 2h6a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 16 16.5H4A1.5 1.5 0 0 1 2.5 15Z"/></svg><span class="project-name"><small v-if="nodes.length > 1" class="project-host">{{ g.hostName }}</small>{{ g.root.split('/').at(-1) || g.root }}</span></button>
          <small :class="g.waiting ? 'attention' : g.running ? 'running' : ''" :title="`已加载 ${g.members.length} 个会话 · ${g.waiting} 待输入 · ${g.running} 运行中`">{{ g.waiting ? `${g.waiting} 待输入` : g.running ? `${g.running} 运行中` : g.members.length }}</small>
          <button class="project-new quiet" title="在此项目新建对话" :aria-label="`在 ${g.root.split('/').at(-1)} 新建会话`" @click="newTask(g.root, g.hostId)">＋</button>
        </div>
        <div v-show="flat || scope || g.members.length <= 6 || !g.owner.state.collapsed[g.root] || query || g.members.some(t => g.owner === store && t.id === store.state.currentId)" class="project-sessions" :aria-label="`${g.root.split('/').at(-1)} 的会话`">
          <div v-for="t in sessions(g)" :key="t.id" class="thread-row"><button class="thread" :data-thread-id="t.id" :class="{ selected: g.owner === store && t.id === store.state.currentId }" :aria-current="g.owner === store && t.id === store.state.currentId ? 'page' : undefined" :title="rowLabel(g, t)" :aria-label="rowLabel(g, t)" :disabled="busy" @click="select(g.hostId, t.id)">
            <strong>{{ threadTitle(t) }}</strong><span class="thread-state" :class="g.owner.status(t)[0]" aria-hidden="true">{{ { attention: '◆', running: '▶', failed: '▲', unread: '●', idle: '' }[g.owner.status(t)[0]] }}</span>
          </button><div class="thread-actions">
            <button v-if="store.current.value && g.owner === store && t.id !== store.state.currentId" type="button" class="quiet thread-reference"
              :disabled="busy" aria-label="引用到当前对话" title="引用到当前对话" @click="referenceToCurrent(t)">@</button>
            <button type="button" class="quiet" :disabled="busy" :aria-label="'重命名 '+threadTitle(t)" title="重命名会话" @click="rename(g.hostId, t.id)">✎</button><button type="button" class="quiet" :disabled="busy" :aria-label="'删除 '+threadTitle(t)" title="删除会话" @click="deletion?.show(t.id, g.owner)">×</button></div></div>
          <button v-if="!flat && !scope && !query.trim() && (g.members.length > sessions(g).length || g.owner.state.cursor)" class="quiet project-more" @click="openProject(g)">
            {{ g.members.length > sessions(g).length
              ? (g.owner.state.cursor ? `查看全部会话 · 已加载 ${g.members.length}+ →` : `查看全部会话 · ${g.members.length} →`)
              : '查看更多历史会话 →' }}
          </button>
        </div>
      </section>
      <div ref="more" class="thread-pagination">
        <p v-if="paginationError" role="alert">{{ paginationError }}</p>
        <button id="more" class="quiet" :hidden="!moreAvailable" :disabled="loading || !paginationReady.length" @click="loadMore()">{{ loading || paginationOwners.some(owner => owner.state.moreLoading) ? '加载中…' : paginationError ? '重试加载' : flat || scope ? '加载更早会话' : '加载更多项目与会话' }}</button>
      </div>
    </nav>
    <footer><span id="connection" role="status">{{ store.state.connection }}</span><details v-if="!flat" class="sidebar-more"><summary>更多操作</summary><div><DefaultPermissions v-if="!embedded"/><DefaultModelPolicy v-if="!embedded"/><button v-if="fleet?.manageNodes" type="button" class="quiet" @click="fleet.manageNodes()">管理电脑</button><button id="refresh" class="quiet" @click="store.resync()">刷新会话</button><button id="mark-all-read" class="quiet" @click="markAllRead">全部标为已读</button><button id="notifications" class="quiet" @click="notifications">开启通知</button><button v-if="!embedded" id="restart-backend" class="quiet" :disabled="store.state.restarting || store.state.restartPending" :title="`重启 ${store.hostName || '本机'} 的 Viewer 和 Codex；运行中的任务须先结束`" @click="store.restartBackend()">{{ store.state.restarting || store.state.restartPending ? '正在重启…' : nodes.length > 1 ? '重启 ' + store.hostName + ' 后端' : '重启整个后端' }}</button></div></details></footer>
    <slot />
    <DeleteThreadDialog ref="deletion"/>
  </aside>
</template>

<style scoped>
.host-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
#host-select { flex: 1 1 auto; min-width: 0; }
.host-reconnect { max-width: 100%; overflow-wrap: anywhere; }
</style>
