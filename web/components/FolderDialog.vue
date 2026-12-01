<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, reactive, ref } from 'vue';
import { useViewer } from '../store.ts';
import { buildBreadcrumbs, computeTabCompletion, filterCandidates, folderEnv, folderName, inferHomeDir,
  isAuthorizedPath, parseInputForCompletion, recentDirectories, shortenWslPath, toWindowsDisplayPath,
  virtualChildrenForAncestor, type FolderEnv } from '../folder-picker.ts';

const store = useViewer();
const dialog = ref<HTMLDialogElement>(), input = ref<HTMLInputElement>();
const roots = ref<string[]>([]), env = ref<FolderEnv>('wsl'), browsedDir = ref<string | null>(null);
const location = ref(''), error = ref(''), loading = ref(false), picking = ref(false), creating = ref(false);
const highlightedIndex = ref(0), highlightExplicit = ref(false);
const dirCache = reactive(new Map<string, string[]>());
const home = computed(() => inferHomeDir(roots.value));
const parsed = computed(() => parseInputForCompletion(location.value, browsedDir.value, home.value));
const envRoots = computed(() => roots.value.filter(p => folderEnv(p) === env.value));
const recentDirs = computed(() => recentDirectories(store.threads.value, store.activityAt, roots.value, env.value));
const rootView = computed(() => !browsedDir.value && parsed.value.mode === 'filter' && !parsed.value.prefix);
const breadcrumbs = computed(() => buildBreadcrumbs(parsed.value.baseDir, roots.value, home.value));
const authorized = (path: string) => isAuthorizedPath(path, roots.value);
const rootSections = computed(() => {
  const recent = new Set(recentDirs.value);
  return [
    { label: '最近使用', paths: recentDirs.value },
    { label: '已授权目录', paths: envRoots.value.filter(p => !recent.has(p)) },
  ];
});
const candidates = computed(() => {
  if (rootView.value) return rootSections.value.flatMap(section => section.paths);
  const { baseDir, prefix, needsServerResolve } = parsed.value;
  if (needsServerResolve) return [];
  const paths = baseDir
    ? [...dirCache.get(baseDir) || [], ...virtualChildrenForAncestor(baseDir, roots.value)]
    : [...recentDirs.value, ...envRoots.value];
  return filterCandidates([...new Set(paths)], prefix);
});
const sections = computed(() => rootView.value ? rootSections.value : [{ label: '', paths: candidates.value }]);
const targetPath = computed(() => {
  const { exactDir, needsServerResolve, mode, prefix } = parsed.value;
  if (!exactDir || needsServerResolve || !authorized(exactDir) || (mode === 'filter' && prefix)) return null;
  if (exactDir === browsedDir.value || roots.value.includes(exactDir) || candidates.value.includes(exactDir)) return exactDir;
  return null;
});
const busy = computed(() => creating.value || picking.value);
const displayPath = (path: string, recent: boolean) => env.value === 'windows' ? toWindowsDisplayPath(path) : recent ? shortenWslPath(path, home.value) : path;
const focusInput = () => nextTick(() => input.value?.focus());
function resetHighlight() { highlightedIndex.value = 0; highlightExplicit.value = false; }

let controller: AbortController | undefined, read: AbortController | undefined, picker: AbortController | undefined;
function cancelRead() { read?.abort(); read = undefined; loading.value = false; }
function cancelPick() { picker?.abort(); picker = undefined; picking.value = false; }
function close() {
  controller?.abort(); cancelRead(); cancelPick();
  dirCache.clear(); roots.value = []; creating.value = false;
}
function rootViewFor(segment: FolderEnv) {
  cancelRead(); cancelPick(); env.value = segment; browsedDir.value = null; location.value = ''; error.value = '';
  resetHighlight(); void focusInput();
}
function cache(path: string, children: string[]) {
  dirCache.set(path, children);
  if (dirCache.size > 64) dirCache.delete(dirCache.keys().next().value!);
}
async function fetchDir(path: string, resolve = false) {
  cancelRead();
  if (!resolve && (!authorized(path) || dirCache.has(path))) return;
  const job = read = new AbortController();
  loading.value = true;
  try {
    const result = await store.directories(path, job.signal);
    if (job.signal.aborted || !result.path) return;
    roots.value = result.roots;
    cache(result.path, result.directories);
    if (resolve || (path !== result.path && parsed.value.exactDir === path)) {
      browsedDir.value = result.path; location.value = result.path; env.value = folderEnv(result.path);
      resetHighlight();
    } else if (path !== result.path) cache(path, result.directories);
  } catch (e) { if (!job.signal.aborted) error.value = e instanceof Error ? e.message : String(e); }
  finally { if (read === job) { read = undefined; loading.value = false; } }
}
function enterDirectory(path: string, keepLocation = false) {
  browsedDir.value = path;
  if (!keepLocation) location.value = path;
  env.value = path === '/mnt' ? 'windows' : folderEnv(path);
  error.value = ''; resetHighlight(); void focusInput();
  return fetchDir(path);
}
function goUp() {
  const dir = parsed.value.baseDir;
  if (!dir || dir === '/' || dir === '/mnt') return rootViewFor(env.value);
  return enterDirectory(dir.slice(0, dir.lastIndexOf('/')) || '/');
}
function onInput() {
  error.value = ''; resetHighlight();
  if (!location.value) return rootViewFor(env.value);
  const { envHint, mode, baseDir, exactDir, prefix, needsServerResolve } = parsed.value;
  if (envHint) env.value = envHint;
  if (mode === 'path' && baseDir && !needsServerResolve) {
    if (!prefix && exactDir && authorized(exactDir)) browsedDir.value = exactDir;
    void fetchDir(baseDir);
  } else if (baseDir && mode === 'filter') void fetchDir(baseDir);
  else cancelRead();
}
async function show(path?: string) {
  close();
  const job = controller = new AbortController();
  rootViewFor('wsl');
  if (!dialog.value?.open) dialog.value?.showModal();
  loading.value = true;
  try {
    const result = await store.directories(undefined, job.signal);
    if (job.signal.aborted) return;
    roots.value = result.roots;
    loading.value = false;
    if (path) await enterDirectory(path);
    else if (location.value) onInput();
    else if (roots.value.length && roots.value.every(p => folderEnv(p) === 'windows')) env.value = 'windows';
  } catch (e) { if (!job.signal.aborted) error.value = e instanceof Error ? e.message : String(e); }
  finally { if (!job.signal.aborted) { if (!read) loading.value = false; void focusInput(); } }
}
async function pick() {
  if (busy.value) return;
  cancelRead(); dirCache.clear(); error.value = '';
  const job = picker = new AbortController();
  picking.value = true;
  try {
    const result = await store.pickDirectory(browsedDir.value || undefined, job.signal);
    if (!job.signal.aborted && result.path) await show(result.path);
  } catch (e) { if (!job.signal.aborted) error.value = e instanceof Error ? e.message : String(e); }
  finally { if (picker === job) { cancelPick(); void focusInput(); } }
}
async function create(path = targetPath.value) {
  if (!path || !authorized(path) || busy.value || error.value) return;
  creating.value = true;
  const opened = controller;
  const valid = () => opened === controller && !opened?.signal.aborted;
  try { await store.createThread(path); if (valid()) dialog.value?.close(); }
  catch (e) { if (valid()) error.value = e instanceof Error ? e.message : String(e); }
  finally { if (valid()) creating.value = false; }
}
function onKeydown(event: KeyboardEvent) {
  if (event.isComposing || busy.value) return;
  const paths = candidates.value, selected = paths[highlightedIndex.value];
  if (event.altKey && event.key === 'ArrowUp') { event.preventDefault(); void goUp(); return; }
  if (paths.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
    event.preventDefault();
    highlightedIndex.value = (highlightedIndex.value + (event.key === 'ArrowDown' ? 1 : -1) + paths.length) % paths.length;
    highlightExplicit.value = true;
    void nextTick(() => dialog.value?.querySelector('.folder.highlighted')?.scrollIntoView({ block: 'nearest' }));
  } else if (paths.length && event.key === 'Tab' && !event.shiftKey) {
    event.preventDefault();
    const result = computeTabCompletion({ candidates: paths, highlightedIndex: highlightedIndex.value, highlightExplicit: highlightExplicit.value,
      prefix: parsed.value.prefix, windowsSyntax: parsed.value.windowsSyntax, env: env.value });
    if (result) {
      location.value = result.nextInput;
      if (result.enteredDir) void enterDirectory(result.enteredDir, true);
      else onInput();
    }
  } else if (event.key === 'Enter') {
    event.preventDefault();
    const { prefix, mode, exactDir, needsServerResolve } = parsed.value;
    if (highlightExplicit.value && selected) void enterDirectory(selected);
    else if (needsServerResolve || /^\\\\wsl(?:\.localhost|\$)\\/i.test(location.value.trimStart())) void fetchDir(location.value.trimStart(), true);
    else if (prefix && selected && selected !== exactDir) void enterDirectory(selected);
    else if (mode === 'path' && exactDir && !authorized(exactDir) && virtualChildrenForAncestor(exactDir, roots.value).length) void enterDirectory(exactDir);
    else if (mode === 'path' && exactDir && exactDir !== browsedDir.value) void fetchDir(exactDir, true);
    else if (targetPath.value) void create();
    else if (selected) void enterDirectory(selected);
  }
}

// The first click replaces the row. The browser's second click still carries its native click count.
let clickedPath: string | null = null;
function clickRow(path: string) { clickedPath = path; void enterDirectory(path); }
function secondClick(event: MouseEvent) {
  if (event.detail === 2 && clickedPath && clickedPath === browsedDir.value) {
    event.stopPropagation();
    if (authorized(clickedPath)) void create(clickedPath);
  } else clickedPath = null;
}
onBeforeUnmount(close);
defineExpose({ show });
</script>

<template>
  <dialog id="folder-dialog" ref="dialog" class="workspace-dialog desktop-folder-dialog" aria-labelledby="folder-title"
    @close="!dialog?.open && close()" @click.capture="secondClick">
    <header class="dialog-header">
      <h2 id="folder-title">新建任务</h2>
      <span v-if="store.remote && store.hostName" class="host-badge">{{ store.hostName }}</span>
      <div class="folder-env-tabs" role="tablist" aria-label="目录环境">
        <button v-for="segment in (['wsl', 'windows'] as const)" :key="segment" role="tab" :aria-selected="env === segment"
          :disabled="busy" @click="rootViewFor(segment)">{{ segment === 'wsl' ? 'WSL' : 'Windows' }}</button>
      </div>
      <button type="button" class="quiet" aria-label="关闭" @click="dialog?.close()">关闭</button>
    </header>
    <div class="dialog-body">
      <div class="folder-pathbar">
        <label class="sr-only" for="folder-location">文件夹路径</label>
        <input id="folder-location" ref="input" v-model="location" autofocus autocomplete="off" spellcheck="false"
          :placeholder="env === 'windows' ? '输入路径，如 D:\\... 或按 / 自动补全' : '输入路径，如 /home/... 或按 / 自动补全'"
          :disabled="busy" @input="onInput" @keydown="onKeydown">
        <button v-if="location && !busy" class="quiet" aria-label="清空路径" @click="rootViewFor(env)">×</button>
        <button v-if="!store.remote" id="folder-native" class="quiet folder-native-btn" :disabled="busy || loading" @click="pick">{{ picking ? '选择中…' : '系统选择…' }}</button>
        <button v-if="picking" id="folder-cancel-pick" class="quiet" @click="cancelPick(); onInput(); focusInput()">取消选择</button>
      </div>
      <nav v-if="breadcrumbs.length" class="folder-breadcrumbs" aria-label="当前目录">
        <button id="folder-up" class="quiet" aria-label="上一级" :disabled="busy" @click="goUp">↑</button>
        <button class="quiet" :disabled="busy" @click="rootViewFor(env)">{{ env === 'windows' ? 'Windows' : 'WSL' }}</button>
        <template v-for="(item, idx) in breadcrumbs" :key="item.path">
          <span aria-hidden="true">›</span>
          <button class="quiet" :title="item.title" :aria-current="idx === breadcrumbs.length - 1 ? 'location' : undefined"
            :disabled="busy" @click="enterDirectory(item.path)">{{ item.path === '/mnt' ? '/mnt' : item.label }}</button>
        </template>
      </nav>
      <p id="folder-error" role="alert" :hidden="!error">{{ error }}</p>
      <div id="folders" :aria-busy="loading">
        <template v-for="(section, s) in sections" :key="section.label">
          <h3 v-if="section.label && section.paths.length">{{ section.label }}</h3>
          <button v-for="(dir, idx) in section.paths" :key="dir" class="folder folder-entry" :data-path="dir" :title="dir"
            :class="{ highlighted: highlightedIndex === idx + (s ? recentDirs.length : 0) }" :disabled="busy" @click="clickRow(dir)">
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M3 7V5a1 1 0 0 1 1-1h5l2 3h9a1 1 0 0 1 1 1v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/></svg>
            <span class="folder-name">{{ folderName(dir) }}</span>
            <span v-if="rootView" class="folder-entry-path">{{ displayPath(dir, s === 0) }}</span>
            <span v-else-if="!authorized(dir)" class="folder-entry-hint">上级路径</span>
            <kbd v-if="!rootView && idx === highlightedIndex">Tab</kbd>
          </button>
        </template>
        <p v-if="!candidates.length" class="subtle folder-empty">
          <template v-if="loading">正在读取目录…</template>
          <template v-else-if="rootView">{{ env === 'windows' ? '暂无已授权的 Windows 目录，可直接输入 C:\\ 或 D:\\' : '暂无已授权的 WSL 目录' }}</template>
          <template v-else-if="parsed.prefix">没有匹配「{{ parsed.prefix }}」的子文件夹</template>
          <template v-else-if="targetPath">此目录没有子文件夹，按 Enter 或点击下方按钮即可在此新建任务</template>
          <template v-else>暂无已授权的子目录</template>
        </p>
      </div>
    </div>
    <footer class="dialog-actions">
      <span class="subtle">↑ ↓ 选择 · Tab 补全 · Enter 确认</span>
      <button id="folder-select" class="primary" :disabled="!targetPath || busy || !!error" @click="create()">{{ creating ? '正在新建…' : '在此新建任务' }}</button>
    </footer>
  </dialog>
</template>
