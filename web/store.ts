import { viewerDocument, viewerWindow, viewerRoot } from './environment.ts';
import { computed, inject, reactive, readonly } from 'vue';
import type { DeepReadonly, InjectionKey } from 'vue';
import { messageReceived, mergeThreadMetadata, reduceNotice, threadTitle, usageFrom, goalLabels } from '../shared/protocol.ts';
import type { GoalUpdate, Item, NewThreadOptions, PendingRequest, Settings, Skill, Thread, Turn, Usage, UsageResetOutcome } from '../shared/protocol.ts';
import { isAbsoluteApiBase, createClient } from './api.ts';
import type { PermissionSettings, Attachment, Catalog, Directories, Preview, Snapshot, TicketTarget, Update } from './api.ts';
import type { Watchdog, WatchdogConfig, WatchdogRun } from '../shared/watchdogs.ts';
import { agentParent, agentTree, latestAgentAnswer, mergeAgentHistory } from '../shared/agents.ts';
import type { Obj } from '../shared/protocol.ts';
import type { DraftReference, ReferenceInput, ReferencePosition, ThreadSearchHit, TurnReferences } from '../shared/references.ts';
import { readDraftReferences, referencePreview, sameReferencePosition } from './references.ts';
import { runtimeOf, runtimeName, runtimeForModel, runtimeForThread } from '../shared/runtime.ts';
import type { RuntimeId, RuntimeState } from '../shared/runtime.ts';
import type { FileTransfer } from '../shared/file-transfer.ts';

const emptyCatalog = (): Catalog => ({ models: [], modes: [], skills: [], errors: {}, skillErrors: [] });
type QueuedMessage = { id: string; turnId: string; text: string; attachments: Attachment[]; skills: Skill[]; references?: DraftReference[]; forwardedAs?: string[] };
type UploadTask = { id: string; file: File; status: 'pending' | 'uploading' | 'failed' | 'unknown'; error: string };
type Draft = { text: string; attachments: Attachment[]; uploads: UploadTask[]; skills: Skill[]; references: DraftReference[]; queued: QueuedMessage[]; retracting: Set<string>; answers: Record<string, string[]>; desired?: Settings; dirty: boolean; catalog: Catalog; loading: boolean; extrasLoading: boolean; sending: boolean; stopping: boolean; uploading: boolean; goalSaving: boolean; switching?:Settings; uncertain: boolean; error: string; readError: string };
type ReloadDraft = Pick<Draft, 'text' | 'attachments' | 'skills' | 'references' | 'queued' | 'answers' | 'desired' | 'dirty' | 'uncertain'>;
const reloadKey = 'viewer-restart-drafts-v1';
const bankedResetKey = 'viewer-banked-reset-request';
type BankedResetRequest = { resetId: string; requestId: string };
const message = (e: unknown) => e instanceof Error ? e.message : String(e);
const uncertainOutcome = (error: unknown) => /timed out|中断尚未确认|结果未知/i.test(message(error));
const streamingMethods = new Set([
  'turn/started', 'item/started', 'item/completed', 'item/agentMessage/delta', 'item/plan/delta',
  'item/reasoning/summaryPartAdded', 'item/reasoning/summaryTextDelta', 'item/reasoning/textDelta', 'item/commandExecution/outputDelta',
]);
const questionPrefix = (item: DeepReadonly<Pick<Item, 'questions'>>) => '回答 Codex 提问：\n' + (item.questions || []).map((q, i) => `${i + 1}. ${q.title}`).join('\n') + '\n\n';

function compactTimestamps(map: Record<string, number>, minExclusive = 0, maxEntries = 1000) {
  const entries = Object.entries(map).filter(([, time]) => Number.isFinite(time) && time > minExclusive);
  if (entries.length > maxEntries) entries.sort((a, b) => b[1] - a[1]);
  return Object.fromEntries(entries.slice(0, maxEntries));
}

export function createViewerStore(client = createClient(), storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> = viewerWindow().localStorage, options: { reloadOnRestart?: boolean; sessionKey?: string; beforeReload?: () => void; hostName?: string; remote?: boolean; storagePrefix?: string } = {}) {
  const restartDraftKey = options.sessionKey || reloadKey;
  const prefix = options.storagePrefix || '';
  const read = <T>(key: string, fallback: T): T => { try { return JSON.parse(storage.getItem(key) || 'null') ?? fallback; } catch { return fallback; } };
  const save = (key: string, value: unknown) => { try { if (value === undefined) storage.removeItem(key); else storage.setItem(key, JSON.stringify(value)); } catch {} };
  const state = reactive({
    entities: {} as Record<string, Thread>, ids: [] as string[], currentId: '', hydrating: false, cursor: null as string | null,
    revisions: {} as Record<string, number>,
    drafts: {} as Record<string, Draft>, requests: {} as Record<string, PendingRequest>, replying: {} as Record<string, boolean>,
    read: read<Record<string, number>>('viewer-read', {}),
    readBaseline: read<number>('viewer-read-baseline', 0),
    visited: read<Record<string, number>>('viewer-visited', {}),
    collapsed: read<Record<string, boolean>>('viewer-projects', {}),
    connection: '连接中', restarting: false, restartPending: false, authExpired: false, error: '', toast: '',
    runtimes: [] as RuntimeState[], permissionSaving: '', permissionRevision:0, modelPolicyRevision:0,
    listLoading: false, moreLoading: false, listError: '',
    usage: { weekly: null, resetCount: null } as Usage, usageError: '', usageResetPending: false, usageResetKey: read<string>('viewer-usage-reset-key', ''),
    bankedResetPending: false, bankedResetRequest: read<BankedResetRequest | null>(bankedResetKey, null),
    watchdogs: [] as Watchdog[], watchdogError: '', watchdogTimeZone: '', targetTurn: '', targetItem: '',
    selectedAgentId: '', agentsVisible: false, agentsLoading: false, agentsStopping: false, agentLoading: false, agentsError: '', agentError: '',
  });
  let alive = true, started = false, connectionGeneration = 0, selectionGeneration = 0;
  let targetId = '', epoch = '', lastSeq = -1;
  let restartEpoch = '', restartTimer: ReturnType<typeof setTimeout> | undefined;
  let streamOnline = false;
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  let usageTimer: ReturnType<typeof setInterval> | undefined, usageRevision = 0, googleUsageRevision = 0;
  let agentTimer: ReturnType<typeof setInterval> | undefined;
  let storageWindow: ReturnType<typeof viewerWindow> | undefined;
  const reads = new Map<string, AbortController>();
  const snapshots = new Map<string, number>();
  const agentHydrated = new Set<string>();
  const liveStreamAt = new Map<string, number>();
  const syncing = new Map<string, Update[]>();
  const notified = new Set<string>();
  const uploadQueue: { threadId: string; task: UploadTask; resolve: () => void }[] = [];
  let uploading = false;
  let paginated = false, staleCursor = false;
  let threadRead: Promise<void> | undefined;
  const refreshes = new Map<string, { running: boolean; dirty: boolean; promise: Promise<void> }>();
  function refresh(scope: string, read: () => Promise<void>, changed = false): Promise<void> {
    const pending = refreshes.get(scope);
    if (pending) {
      if (changed && pending.running) pending.dirty = true;
      return pending.promise;
    }
    const job = { running: false, dirty: false, promise: Promise.resolve() };
    refreshes.set(scope, job);
    job.promise = (async () => {
      try {
        // Batch event invalidations; explicit reads start immediately and join an existing read.
        if (changed) await Promise.resolve();
        do {
          if (!alive || refreshes.get(scope) !== job) return;
          job.dirty = false;
          job.running = true;
          await read();
          job.running = false;
        } while (job.dirty);
      } finally { if (refreshes.get(scope) === job) refreshes.delete(scope); }
    })();
    return job.promise;
  }

  function restoredQueue(data: QueuedMessage[], targetId: string) {
    if (!Array.isArray(data)) return [];
    return data.flatMap(q => {
      if (!q || typeof q.text !== 'string' || !Array.isArray(q.attachments) || !Array.isArray(q.skills)) return [];
      const references = readDraftReferences(q.references, targetId);
      return q.text.trim() || q.attachments.length || references.length ? [{ ...q, references }] : [];
    });
  }

  function draftFor(id: string): Draft {
    if (!state.drafts[id]) {
      const desired = read<Settings | undefined>('viewer-settings:' + id, undefined);
      let text = ''; try { text = storage.getItem('viewer-draft:' + id) || ''; } catch {}
      state.drafts[id] = { text, attachments: [], uploads: [], skills: [], references: readDraftReferences(read('viewer-references:' + id, []), id), retracting: new Set<string>(), queued: restoredQueue(read('viewer-queued:' + id, []), id), answers: read<Record<string, string[]>>('viewer-answers:' + id, {}), desired, dirty: !!desired, catalog: emptyCatalog(), loading: false, extrasLoading: false, sending: false, stopping: false, uploading: false, goalSaving: false, uncertain: false, error: '', readError: '' };
    }
    return state.drafts[id];
  }
  let pageRestored = false;
  try {
    const saved = viewerWindow().sessionStorage.getItem(restartDraftKey);
    if (saved) {
      const drafts = JSON.parse(saved) as Record<string, ReloadDraft>;
      for (const [id, { text, attachments, skills, references, queued, answers, desired, dirty, uncertain }] of Object.entries(drafts)) {
        Object.assign(draftFor(id), { text, attachments, skills, references: readDraftReferences(references, id),
          queued: restoredQueue(queued, id), answers, desired, dirty, uncertain } satisfies ReloadDraft);
      }
      viewerWindow().sessionStorage.removeItem(restartDraftKey);
      pageRestored = true;
    }
  } catch { /* Browser storage can be unavailable; keep the existing drafts. */ }
  const current = computed(() => state.entities[state.currentId]);
  const draft = computed(() => state.drafts[state.currentId]);
  const threads = computed(() => state.ids.map(id => state.entities[id]).filter((t): t is Thread => !!t));
  const approvals = computed(() => Object.values(state.requests).filter(r => (r.params.threadId === state.currentId || r.rootThreadId === state.currentId)));
  const agents = computed(() => {
    const nodes = current.value ? agentTree(current.value, Object.values(state.entities), new Set(Object.values(state.requests).map(r => String(r.params.threadId)))) : [];
    return state.connection === '已连接' ? nodes : nodes.map(a => ({ ...a, state: 'unknown', label: '连接中断 · 待同步' }));
  });
  const runningSubagents = computed(() => agents.value.filter(a => ['running', 'pendingInit', 'waiting'].includes(a.state)).length);
  const selectedAgent = computed(() => state.entities[state.selectedAgentId]);
  const active = computed(() => current.value?.status?.type === 'active' || !!draft.value?.uncertain);
  const activeTurn = computed(() => current.value?.turns?.findLast(t => t.status === 'inProgress'));
  const contextBlocked = computed(() => {
    const settings = draft.value?.desired || current.value?.settings;
    const model = draft.value?.catalog.models.find(m => m.model === settings?.model);
    return !!current.value?.contextManagement && model?.supportsExperimentalContext !== true;
  });
  const canSend = computed(() => {
    const d = draft.value;
    if (state.connection !== '已连接' || state.permissionSaving===state.currentId || !current.value || current.value.readOnly || current.value.hybrid?.locked || !d || state.authExpired || state.restarting || state.restartPending || state.hydrating || d.readError || d.retracting.size || d.sending || d.switching || d.stopping || d.uploading || d.uploads.length || d.goalSaving || d.uncertain) return false;
    const runtime=state.runtimes.find(r=>r.id===runtimeOf(current.value));
    if(runtime && !runtime.online)return false;
    if (active.value) return current.value.capabilities?.steer!==false && !!activeTurn.value;
    const settingsUnavailable = d.dirty && (d.loading || !d.catalog.models.length || !d.catalog.modes.length);
    return !contextBlocked.value && !settingsUnavailable;
  });
  const archived=new Set<string>();
  function removeThread(id:string){
    archived.add(id); liveStreamAt.delete(id);
    if (state.selectedAgentId === id || state.currentId === id) selectAgent('');
    reads.get('open:'+id)?.abort(); reads.delete('open:'+id); syncing.delete(id);
    snapshots.delete(id); agentHydrated.delete(id);
    state.ids=state.ids.filter(v=>v!==id); delete state.entities[id]; delete state.revisions[id]; delete state.drafts[id];
    for (const field of ['read', 'visited'] as const) {
      const map = state[field], key = 'viewer-' + field;
      if (!Object.hasOwn(map, id)) continue;
      delete map[id];
      mergeTimestamps(key, map);
      state[field] = compactTimestamps(map, field === 'read' ? state.readBaseline : 0);
      save(key, state[field]);
    }
    if(state.currentId===id){++selectionGeneration;targetId='';state.currentId='';state.hydrating=false;}
  }
  async function archiveThread(id:string){await client.request(`/threads/${encodeURIComponent(id)}/archive`,{});if(!alive)return;removeThread(id);toast('已删除会话');}
  function report(e: unknown, id?: string) {
    if (!alive || (e instanceof Error && e.name === 'AbortError')) return;
    if (e instanceof Error && 'status' in e && e.status === 401) {
      invalidate(); state.authExpired = true; state.connection = '登录已过期';
      state.error = 'Viewer 登录已过期，请重新打开启动链接'; return;
    }
    if (id) draftFor(id).error = message(e); else state.error = message(e);
  }
  function toast(text: string) { if (!alive) return; state.toast = text; clearTimeout(toastTimer); toastTimer = setTimeout(() => { state.toast = ''; }, 2500); }
  function saveReferences(id: string, references: DraftReference[]) {
    try { storage.setItem('viewer-references:' + id, JSON.stringify(references)); }
    catch { toast('会话引用未保存到本地，刷新后可能丢失'); }
  }
  function begin(scope: string) {
    reads.get(scope)?.abort();
    const controller = new AbortController(), generation = connectionGeneration;
    reads.set(scope, controller);
    return { signal: controller.signal, valid: () => alive && generation === connectionGeneration && reads.get(scope) === controller && !controller.signal.aborted };
  }
  function mergeTimestamps(key: string, map: Record<string, number>) {
    for (const [id, time] of Object.entries(read<Record<string, number>>(key, {}))) {
      if (!archived.has(id) && Number.isFinite(time)) map[id] = Math.max(map[id] || 0, time);
    }
  }
  function readAt(id: string) { return Math.max(state.read[id] || 0, state.readBaseline || 0); }
  function markRead(id: string, updatedAt?: number) {
    mergeTimestamps('viewer-read', state.read);
    state.readBaseline = Math.max(state.readBaseline, read<number>('viewer-read-baseline', 0));
    const entityTime = updatedAt ?? state.entities[id]?.updatedAt ?? 0;
    state.read[id] = Math.max(entityTime > 0 ? entityTime : Date.now() / 1000, readAt(id));
    state.read = compactTimestamps(state.read, Math.max(state.readBaseline, 0));
    save('viewer-read', state.read);
  }
  function markAllRead() {
    const maxUpdated = Object.values(state.entities).reduce((m, t) => Math.max(m, t.updatedAt || 0), 0);
    const next = Math.max(maxUpdated > 0 ? maxUpdated : Date.now() / 1000, state.readBaseline || 0, read<number>('viewer-read-baseline', 0));
    state.readBaseline = next;
    save('viewer-read-baseline', next);
    state.read = {};
    save('viewer-read', state.read);
  }
  function markVisited(id: string) {
    mergeTimestamps('viewer-visited', state.visited);
    const now = Date.now() / 1000;
    const maxEntity = Object.values(state.entities).reduce((m, t) => Math.max(m, t.updatedAt || 0), 0);
    const maxVisited = Object.values(state.visited).reduce((m, v) => Math.max(m, Number.isFinite(v) ? v : 0), 0);
    const floor = Math.max(maxEntity > now ? maxEntity : 0, maxVisited >= now ? maxVisited : 0);
    state.visited[id] = floor > 0 ? floor + 0.001 : now;
    state.visited = compactTimestamps(state.visited);
    save('viewer-visited', state.visited);
  }
  function activityAt(t: DeepReadonly<Pick<Thread, 'id' | 'updatedAt'>>): number {
    return Math.max(state.visited[t.id] || 0, t.updatedAt || 0);
  }
  function syncStorage(e: StorageEvent) {
    if (e.key === null || e.key === prefix + 'viewer-read-baseline') {
      state.readBaseline = Math.max(state.readBaseline, read<number>('viewer-read-baseline', 0));
      state.read = compactTimestamps(state.read, Math.max(state.readBaseline, 0));
    }
    if (e.key === null || e.key === prefix + 'viewer-read') {
      mergeTimestamps('viewer-read', state.read);
      state.read = compactTimestamps(state.read, Math.max(state.readBaseline, 0));
    }
    if (e.key === null || e.key === prefix + 'viewer-visited') {
      mergeTimestamps('viewer-visited', state.visited);
      state.visited = compactTimestamps(state.visited);
    }
  }
  function notify(text: string, id: string) {
    if (notified.has(id)) return; notified.add(id);
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted' && viewerDocument().hidden) new Notification(text, { icon: new URL('./assets/icon.png', import.meta.url).href });
  }
  function status(t: DeepReadonly<Pick<Thread, 'id' | 'status' | 'turns' | 'updatedAt' | 'autoReviewFailure'>>): [string, string] {
    if(t.autoReviewFailure)return ['attention','自动审批待处理'];
    if (t.status?.activeFlags?.some(f => /waiting/.test(f)) || Object.values(state.requests).some(r => (r.params.threadId === t.id || r.rootThreadId === t.id))) return ['attention', '等待输入'];
    if (t.status?.type === 'active') return ['running', '进行中'];
    if (t.status?.type === 'systemError' || t.turns?.at(-1)?.status === 'failed') return ['failed', '失败'];
    return (t.updatedAt || 0) > readAt(t.id) && t.id !== state.currentId ? ['unread', '未读'] : ['idle', '空闲'];
  }
  async function loadThreads(more = false, changed = false) {
    if (!alive || state.authExpired || (more && !state.cursor)) return;
    return refresh(more ? 'more' : 'list', async () => {
      const job = begin(more ? 'more' : 'list'), previousNames = new Map(Object.values(state.entities).map(t => [t.id, t.name]));
      const revisions = { ...state.revisions };
      const loading = more ? 'moreLoading' : 'listLoading';
      state[loading] = true;
      const previous = threadRead;
      let release!: () => void;
      const current = threadRead = new Promise<void>(resolve => { release = resolve; });
      try {
        // Refresh and pagination share one HTTP reader; read the cursor after earlier pages settle.
        if (previous) await previous;
        if (!job.valid()) return;
        state.listError = '';
        const result = await client.request<{ data: Thread[]; nextCursor: string | null; runtimes?: RuntimeState[]; runtimeErrors?: Record<string,string> }>('/threads' + (more && state.cursor ? '?cursor=' + encodeURIComponent(state.cursor) : ''), undefined, job.signal);
        if (!job.valid()) return;
        if(result.runtimes)state.runtimes=result.runtimes;
        for (const t of result.data) {
          if(archived.has(t.id))continue;
          const live = state.entities[t.id];
          if (live) {
            if (live.name !== previousNames.get(t.id)) t.name = live.name;
            if(live.hybrid && state.revisions[t.id]!==revisions[t.id]){t.runtimeId=live.runtimeId;t.hybrid=live.hybrid;t.capabilities=live.capabilities;}
            resetRuntimeDraft(t.id,t);
            mergeThreadMetadata(live, t);
            // Accept list status only if no live event or snapshot arrived during the read.
            if (t.status && state.revisions[t.id] === revisions[t.id]) live.status = t.status;
          }
          else state.entities[t.id] = t;
        }
        if (!more && !state.readBaseline) {
          const maxUpdated = result.data.reduce((m, t) => Math.max(m, t.updatedAt || 0),
            Object.values(state.entities).reduce((m, t) => Math.max(m, t.updatedAt || 0), 0));
          const maxSeen = Math.max(maxUpdated > 0 ? maxUpdated : Date.now() / 1000, read<number>('viewer-read-baseline', 0));
          state.readBaseline = maxSeen;
          save('viewer-read-baseline', maxSeen);
          mergeTimestamps('viewer-read', state.read);
          state.read = compactTimestamps(state.read, maxSeen);
          save('viewer-read', state.read);
        }
        const viewed = state.entities[state.currentId];
        if (viewed && (viewed.updatedAt || 0) > readAt(viewed.id)) markRead(viewed.id, viewed.updatedAt);
        state.ids = [...new Set([...state.ids, ...result.data.filter(t=>!archived.has(t.id)&&!agentParent(t)).map(t => t.id), ...(state.currentId ? [state.currentId] : [])])];
        const failures=Object.entries(result.runtimeErrors||{});
        if(failures.length){state.listError=failures.map(([id,error])=>(id==='antigravity'?'Antigravity':'Codex')+' 列表暂不可用：'+error).join('；')+'。其他后端结果已保留，可重试加载。';if(more && /invalid cursor/i.test(state.listError))staleCursor=true;}
        if (!failures.length && more && result.nextCursor && result.nextCursor === state.cursor) throw new Error('历史分页未前进，请刷新后重试');
        if (more) {
          state.cursor = result.nextCursor;
          if (!failures.length) { paginated = true; staleCursor = false; }
        } else if (!paginated || staleCursor) {
          state.cursor = result.nextCursor;
          paginated = false;
          staleCursor = false;
        }
      } catch (e) {
        if (job.valid()) {
          state.listError = message(e);
          if (more && /invalid cursor/i.test(state.listError)) staleCursor = true;
        }
      }
      finally { if (job.valid()) state[loading] = false; release(); if (threadRead === current) threadRead = undefined; }
    }, changed);
  }
  async function loadUsage(changed = false) {
    if (!alive) return;
    return refresh('usage', async () => {
      const job = begin('usage'), revision = usageRevision, googleRevision = googleUsageRevision;
      try {
        const usage = await client.request<Usage>('/usage', undefined, job.signal);
        if (job.valid()) {
          if (revision !== usageRevision) { usage.weekly = state.usage.weekly; delete usage.errors?.codex; }
          if (googleRevision !== googleUsageRevision) {
            usage.antigravity = state.usage.antigravity;
            usage.bankedResets = state.usage.bankedResets;
            delete usage.errors?.antigravity;
          }
          state.usage = usage; state.usageError = '';
        }
      } catch (e) { if (job.valid()) { state.usage = { weekly: null, resetCount: null }; state.usageError = '额度暂不可用：' + message(e); } }
    }, changed);
  }

  async function resetUsage() {
    if (!alive || state.usageResetPending || state.restarting || state.restartPending || state.connection !== '已连接') return;
    state.usageResetPending = true;
    state.usageResetKey ||= read<string>('viewer-usage-reset-key', '') || crypto.randomUUID();
    try {
      // Persist before spending a credit; uncertain requests retain the same native idempotency key.
      try { storage.setItem('viewer-usage-reset-key', JSON.stringify(state.usageResetKey)); }
      catch { throw new Error('无法保存重置请求，请允许浏览器存储后重试；尚未使用重置卡'); }
      const result = await client.request<{ outcome: UsageResetOutcome }>('/usage/reset', { confirm: true, idempotencyKey: state.usageResetKey });
      state.usageResetKey = ''; save('viewer-usage-reset-key', undefined);
      return result.outcome;
    } finally {
      if (alive) await loadUsage(true);
      state.usageResetPending = false;
    }
  }
  async function claimBankedReset(resetId: string) {
    if (!alive || state.bankedResetPending || state.restarting || state.restartPending || state.connection !== '已连接') return false;
    const previous = state.bankedResetRequest ?? read<BankedResetRequest | null>(bankedResetKey, null);
    if (previous && previous.resetId !== resetId) {
      state.bankedResetRequest = previous;
      throw new Error('请先重试尚未确认的重置请求');
    }
    state.bankedResetPending = true;
    try {
      const request = previous ?? { resetId, requestId: crypto.randomUUID() };
      try { storage.setItem(bankedResetKey, JSON.stringify(request)); }
      catch { throw new Error('无法保存重置请求，请允许浏览器存储后重试'); }
      state.bankedResetRequest = request;
      await client.request<Usage>('/usage/claim-banked-reset', { confirm: true, ...request });
      state.bankedResetRequest = null;
      save(bankedResetKey, undefined);
      return true;
    } finally {
      if (alive) await loadUsage(true);
      state.bankedResetPending = false;
    }
  }
  async function loadSubagents(changed = false) {
    const rootId = state.currentId;
    if(current.value?.capabilities?.subagents===false)return;
    if (!alive || !rootId || state.restarting) return;
    return refresh('agents:' + rootId, async () => {
      const job = begin('agents'), revisions = { ...state.revisions };
      state.agentsLoading = true;
      try {
        const result = await client.request<{ data: Thread[] }>(`/threads/${encodeURIComponent(rootId)}/subagents`, undefined, job.signal);
        if (!job.valid() || state.currentId !== rootId) return;
        for (const t of result.data) {
          if (archived.has(t.id)) continue;
          const live = state.entities[t.id];
          if (!live) state.entities[t.id] = t;
          else { mergeThreadMetadata(live, t); if (revisions[t.id] === state.revisions[t.id]) live.status = t.status; }
        }
        state.agentsError = '';
      } catch (e) { if (job.valid() && state.currentId === rootId) state.agentsError = message(e); }
      finally { if (job.valid() && state.currentId === rootId) state.agentsLoading = false; }
    }, changed);
  }
  async function loadAgent(id = state.selectedAgentId, changed = false) {
    if (!alive || !id || archived.has(id) || state.restarting) return;
    return refresh('agent:' + id, async () => {
      const job = begin('agent'), rootId = state.currentId, revision = state.revisions[id];
      state.agentLoading = true;
      try {
        const result = await client.request<Snapshot>(`/threads/${encodeURIComponent(id)}?refresh=1`, undefined, job.signal);
        if (!job.valid() || state.currentId !== rootId || state.selectedAgentId !== id) return;
        const live = state.entities[id];
        state.entities[id] = live ? mergeAgentHistory(result.thread, live, revision !== state.revisions[id]) : result.thread;
        if (revision === state.revisions[id]) {
          for (const [key,r] of Object.entries(state.requests)) if(r.params.threadId===id||r.rootThreadId===id) delete state.requests[key];
          for (const r of result.requests) state.requests[r.id]=r;
        }
        snapshots.set(id, result.seq);
        agentHydrated.add(id);
        state.revisions[id] = (state.revisions[id] || 0) + 1;
        state.agentError = '';
      } catch (e) { if (job.valid() && state.selectedAgentId === id) state.agentError = message(e); }
      finally { if (job.valid()) state.agentLoading = false; }
    }, changed);
  }
  function pruneIdleSubagentHistory(keepId = state.selectedAgentId) {
    for (const t of Object.values(state.entities)) {
      if (t.id === keepId || !agentParent(t) || !t.turns?.length || t.status?.type === 'active' || t.turns.at(-1)?.status === 'inProgress') continue;
      if (!t.preview) t.preview = latestAgentAnswer(t.turns) || t.preview;
      t.turns = undefined;
      snapshots.delete(t.id);
      agentHydrated.delete(t.id);
      liveStreamAt.delete(t.id);
    }
  }
  function selectAgent(id: string) {
    if (!alive || (id && (archived.has(id) || !agents.value.some(a => a.id === id)))) return;
    refreshes.delete('agent:' + state.selectedAgentId);
    reads.get('agent')?.abort(); state.selectedAgentId = id; state.agentError = ''; state.agentLoading = false;
    pruneIdleSubagentHistory();
    if (id) void loadAgent(id);
  }
  function setAgentsVisible(visible: boolean) {
    state.agentsVisible = visible;
    if (visible) { void loadSubagents(); void loadAgent(); }
    else { reads.get('agents')?.abort(); reads.get('agent')?.abort(); refreshes.delete('agents:' + state.currentId); refreshes.delete('agent:' + state.selectedAgentId); state.agentsLoading = false; state.agentLoading = false; pruneIdleSubagentHistory(); }
  }
  async function stopSubagents() {
    const id = state.currentId;
    if (!alive || !id || state.agentsStopping || state.restarting || state.connection !== '已连接') return;
    state.agentsStopping = true;
    try {
      const result = await client.request<{ ok?: boolean; stopped?: number }>(`/threads/${encodeURIComponent(id)}/subagents/stop`, {});
      if (!alive || state.currentId !== id) return;
      await loadSubagents(true);
      if (state.selectedAgentId) void loadAgent();
      toast(result.stopped ? `已停止 ${result.stopped} 个子代理` : '已停止全部子代理');
    } catch (e) { report(e, id); }
    finally { if (alive) state.agentsStopping = false; }
  }
  function refreshAgents() {
    if (!state.agentsVisible || state.restarting || state.connection !== '已连接' || (typeof document !== 'undefined' && viewerDocument().hidden)) return;
    const agent = selectedAgent.value;
    const turnRunning = agent?.turns?.at(-1)?.status === 'inProgress';
    if (current.value?.status?.type === 'active' || turnRunning || agents.value.some(a => ['running', 'pendingInit', 'waiting'].includes(a.state))) {
      void loadSubagents();
    }
    if (!state.selectedAgentId) return;
    const lastStream = liveStreamAt.get(state.selectedAgentId);
    const needsInitialRead = !agent?.turns?.length && !agentHydrated.has(state.selectedAgentId);
    if (needsInitialRead || ((turnRunning || agent?.status?.type === 'active') && (lastStream === undefined || Date.now() - lastStream >= 6000))) void loadAgent();
  }
  function refreshUsage() {
    if (options.remote && state.connection !== '已连接') return;
    if (typeof document === 'undefined' || !viewerDocument().hidden) void loadUsage();
  }
  async function loadWatchdogs(changed = false) {
    if (!alive) return;
    return refresh('watchdogs', async () => {
      const job = begin('watchdogs');
      try {
        const result = await client.request<{ data: Watchdog[]; timeZone: string }>('/watchdogs', undefined, job.signal);
        if (job.valid()) { state.watchdogs = result.data; state.watchdogTimeZone = result.timeZone; state.watchdogError = ''; }
      } catch (e) { if (job.valid()) state.watchdogError = message(e); }
    }, changed);
  }
  async function saveWatchdog(threadId: string, config: WatchdogConfig, id?: string, revision?: number) {
    const path = id ? '/watchdogs/' + encodeURIComponent(id) : '/watchdogs';
    const result = await client.request<{ watchdog: Watchdog }>(path, { threadId, ...config, revision });
    await loadWatchdogs(true);
    return result.watchdog;
  }
  async function controlWatchdog(id: string, revision: number, action: string) {
    await client.request('/watchdogs/' + encodeURIComponent(id), { revision, action });
    await loadWatchdogs(true);
    if (draft.value?.uncertain) await openThread(state.currentId);
  }
  async function jumpToRun(run: Pick<WatchdogRun,'threadId'|'turnId'>) {await selectThread(run.threadId);if(state.currentId===run.threadId)state.targetTurn=run.turnId || '';}
  async function loadControls(id = state.currentId, forceReload = true) {
    if (!id || !alive || state.entities[id]?.readOnly) return;
    const job = begin('controls:' + id), d = draftFor(id);
    d.loading = !d.catalog.models.length || !d.catalog.modes.length;
    d.extrasLoading = true;
    const path = '/controls?threadId=' + encodeURIComponent(id);
    const refresh = forceReload ? '&refresh=true' : '';
    await Promise.all([
      (async () => {
        try {
          const catalog = await client.request<Catalog>(path + '&section=settings' + refresh, undefined, job.signal);
          if (job.valid()) {
            const errors = Object.fromEntries(Object.entries(d.catalog.errors).filter(([key]) => !['load','models','modes'].includes(key) && !key.startsWith('models:')));
            const retained = d.catalog.models.filter(m => (catalog.errors.models || catalog.errors['models:'+runtimeForModel(m.model)]) && !catalog.models.some(next => next.model===m.model));
            d.catalog = { ...d.catalog, models: [...catalog.models,...retained], modes: catalog.errors.modes ? d.catalog.modes : catalog.modes, errors: { ...errors, ...catalog.errors } };
          }
        } catch (e) { if (job.valid()) d.catalog.errors = { ...d.catalog.errors, load: message(e) }; }
        finally { if (job.valid()) d.loading = false; }
      })(),
      (async () => {
        try {
          const catalog = await client.request<Catalog>(path + '&section=extras' + refresh, undefined, job.signal);
          if (job.valid()) {
            const { skills, ...errors } = d.catalog.errors;
            d.catalog = { ...d.catalog, skills: catalog.skills, skillErrors: catalog.skillErrors, capabilities: catalog.capabilities, errors: { ...errors, ...catalog.errors } };
          }
        } catch (e) { if (job.valid()) d.catalog.errors = { ...d.catalog.errors, skills: message(e) }; }
        finally { if (job.valid()) d.extrasLoading = false; }
      })(),
    ]);
  }
  function apply(n: Update, scope?: string) {
    const id = scope || (typeof n.params.threadId === 'string' ? n.params.threadId : undefined);
    if (id && (archived.has(id) || (n.seq !== undefined && n.seq <= (snapshots.get(id) ?? -1)))) return;
    if (n.method === 'viewer/referencesChanged') {
      if (id && state.entities[id] && Array.isArray(n.params.turnReferences)) {
        state.entities[id].turnReferences = n.params.turnReferences as TurnReferences[];
        state.revisions[id] = (state.revisions[id] || 0) + 1;
      }
      return;
    }
    if (id && n.method === 'turn/started') agentHydrated.delete(id);
    if ((n.method === 'viewer/hybridChanged'||n.method==='viewer/hybridMetadata') && id && n.params.thread) {
      const thread=n.params.thread as Thread;
      resetRuntimeDraft(id,thread);
      const oldChoice=state.entities[id]?.nextSettings;
      const previous=state.entities[id];
      state.entities[id]=n.method==='viewer/hybridMetadata'&&previous
        ? {...thread,turns:previous.turns,turnReferences:previous.turnReferences,autoReviewFailure:previous.autoReviewFailure}
        : thread;
      if(JSON.stringify(thread.nextSettings)!==JSON.stringify(oldChoice)){
        const d=draftFor(id);d.desired=thread.nextSettings||thread.settings;d.dirty=false;save('viewer-settings:'+id,undefined);
      }
      if(n.method!=='viewer/hybridMetadata')state.revisions[id]=(state.revisions[id]||0)+1;
      draftFor(id).uncertain=!!thread.executionUncertain;
      if (state.currentId === id) markRead(id, thread.updatedAt);
      if(state.agentsVisible)void loadSubagents(true);
      return;
    }
    if(n.method==='viewer/permissionsChanged'||n.method==='viewer/defaultPermissionsChanged'){state.permissionRevision++;return;}
    if(n.method==='viewer/defaultModelPolicyChanged'){state.modelPolicyRevision++;return;}
    if(n.method==='viewer/autoReviewFailure'&&id&&state.entities[id]){state.entities[id].autoReviewFailure=n.params.failure as Thread['autoReviewFailure'];if(state.entities[id].autoReviewFailure)notify('自动审批失败，请选择审批方式','auto-review:'+id+state.entities[id].autoReviewFailure!.id);state.revisions[id]=(state.revisions[id]||0)+1;return;}
    if (n.method === 'viewer/request') {
      const r = n.params as unknown as PendingRequest; state.requests[r.id] = r;
      const threadId = String(r.params.threadId || '');
      const actor = runtimeName({ runtimeId: state.entities[threadId]?.runtimeId
        ?? state.entities[String(r.rootThreadId || '')]?.runtimeId ?? runtimeForThread(threadId) });
      notify(r.subagent ? `子代理 ${r.subagent.role || r.subagent.threadId} 请求授权` : `${actor} 需要你的输入`, r.id); return;
    }
    if (n.method === 'viewer/requestResolved') { delete state.requests[String(n.params.id)]; return; }
    if (n.method === 'viewer/nameError') { if(!id||id===state.currentId)toast(String(n.params.message)); return; }
    if (id && state.entities[id]) {
      const previousGoal = state.entities[id].goal;
      reduceNotice(state.entities[id], n);
      if (streamingMethods.has(n.method)) liveStreamAt.set(id, Date.now());
      if (n.method === 'thread/disconnected') liveStreamAt.delete(id);
      if(n.method==='viewer/executionState')draftFor(id).uncertain=n.params.uncertain===true;
      const goal = state.entities[id].goal;
      if (n.method === 'thread/goal/updated' && goal && goal.status !== previousGoal?.status && ['complete', 'blocked', 'usageLimited', 'budgetLimited'].includes(goal.status)) {
        notify('Goal ' + goalLabels[goal.status], `goal:${id}:${goal.createdAt}:${goal.status}:${goal.updatedAt}`);
        if (typeof n.params.turnId === 'string') notified.add(n.params.turnId);
      }
      if (n.method === 'turn/started' || n.method === 'turn/completed' || (n.params.item as { type?: string } | undefined)?.type === 'userMessage') reconcileQueued(id);
      state.revisions[id] = (state.revisions[id] || 0) + 1;
      if (n.method === 'thread/settings/updated' && !n.params.watchdogRunId && !draftFor(id).dirty) draftFor(id).desired = state.entities[id].nextSettings || state.entities[id].settings;
    }
    if (n.method === 'turn/completed' && id) {
      liveStreamAt.delete(id);
      if (id === state.selectedAgentId) void loadAgent(id, true);
      for (const [key, r] of Object.entries(state.requests)) if (r.params.threadId === id && (r.method !== 'mcpServer/elicitation/request' || r.params.turnId === (n.params.turn as Turn).id)) delete state.requests[key];
      draftFor(id).uncertain = false; if (state.currentId === id) markRead(id);
      const turn = n.params.turn as { id: string; status: string };
      if (state.entities[id]?.goal?.status !== 'active') notify(runtimeName(state.entities[id] || {})+(turn.status === 'completed' ? ' 本轮已完成' : ' 本轮已结束：' + turn.status), turn.id);
      if (!agentParent(state.entities[id] || { id, cwd: '' }) || state.ids.includes(id)) void loadThreads(false, true);
    }
  }
  function resetRuntimeDraft(id:string,thread:Thread) {
    const previous=state.entities[id];
    if(!previous || runtimeOf(previous)===runtimeOf(thread))return;
    const d=draftFor(id);d.desired=thread.settings;d.dirty=false;d.catalog=emptyCatalog();
    save('viewer-settings:'+id,undefined);
    void loadControls(id, false);
  }
  async function openThread(id: string, initial?: Snapshot): Promise<boolean> {
    if (!alive || archived.has(id)) return false;
    const scope = 'open:' + id, job = begin(scope);
    // Preserve already-buffered events when a newer read supersedes an older read.
    const queue = syncing.get(id) || []; syncing.set(id, queue);
    try {
      // Reuse creation's snapshot unless newer events already arrived; ordinary opens still resync.
      const result = initial && initial.seq >= lastSeq ? initial : await client.request<Snapshot>(`/threads/${encodeURIComponent(id)}/open`, {}, job.signal);
      if (!job.valid() || archived.has(id)) return false;
      resetRuntimeDraft(id,result.thread);
      state.entities[id] = result.thread; if (!state.ids.includes(id)) state.ids.push(id);
      state.revisions[id] = (state.revisions[id] || 0) + 1;
      for (const [key, r] of Object.entries(state.requests)) if (r.params.threadId === id || r.rootThreadId === id) delete state.requests[key];
      for (const r of result.requests) state.requests[r.id] = r;
      snapshots.set(id, result.seq);
      const d = draftFor(id); d.uncertain = !!result.uncertain || !!result.thread.executionUncertain; d.readError = '';
      reconcileQueued(id);
      if (!d.dirty) d.desired = result.thread.nextSettings || result.thread.settings;
      if (state.currentId === id) markRead(id, result.thread.updatedAt);
      return true;
    } catch (e) { if (job.valid()) draftFor(id).readError = message(e); return false; }
    finally {
      if (reads.get(scope)?.signal === job.signal) {
        const replay = job.valid() && !archived.has(id);
        reads.delete(scope);
        syncing.delete(id);
        if (replay) for (const n of queue) apply(n, id);
      }
    }
  }
  async function selectThread(id: string, initial?: Snapshot) {
    if (!alive || archived.has(id)) return;
    if (draft.value?.sending || draft.value?.uploading) { toast('请等待当前提交或上传完成'); return; }
    markRead(id);
    markVisited(id);
    const generation = ++selectionGeneration; targetId = id; state.targetTurn=''; state.targetItem=''; state.hydrating = true; state.error = ''; draftFor(id).error = '';
    if (state.currentId !== id) { reads.get('agent')?.abort(); reads.get('agents')?.abort(); refreshes.delete('agents:' + state.currentId); refreshes.delete('agent:' + state.selectedAgentId); state.selectedAgentId = ''; state.agentError = ''; state.agentsError = ''; state.agentLoading = false; }
    // Show the cached transcript immediately; hydration still gates submissions.
    state.currentId = id;
    pruneIdleSubagentHistory();
    const opened = await openThread(id, initial);
    if (!alive || generation !== selectionGeneration) return;
    state.hydrating = false;
    if (opened) {
      state.currentId = id; void loadControls(id, false); void loadSubagents();
    }
    else { state.error = draftFor(id).readError; targetId = state.currentId; }
  }
  async function resync(fresh = true) {
    if (!alive || state.restarting || state.authExpired) return;
    void loadUsage(fresh);
    void loadWatchdogs(fresh);
    const id = targetId || state.currentId;
    if (id) {
      if (id !== state.currentId || state.hydrating) await selectThread(id);
      else { await openThread(id); if (alive) void loadControls(id, false); }
    }
    if (alive) await loadThreads(false, fresh);
    if (alive) { void loadSubagents(fresh); if (state.agentsVisible) void loadAgent(); }
  }
  function reconnect() {
    if (!alive || state.authExpired || state.restarting) return;
    if (state.connection === '已连接' || !client.reconnect) { void resync(); return; }
    state.connection = '连接中';
    client.reconnect();
  }
  function invalidate() {
    ++connectionGeneration; ++selectionGeneration;
    paginated = false; staleCursor = false;
    for (const controller of reads.values()) controller.abort(); reads.clear();
    refreshes.clear();
    state.listLoading = false; state.moreLoading = false;
    syncing.clear(); snapshots.clear(); agentHydrated.clear();
    liveStreamAt.clear();
    state.hydrating = false;
    for (const d of Object.values(state.drafts)) { d.retracting.clear(); d.loading = false; d.extrasLoading = false; if (d.sending) d.uncertain = true; d.sending = false; d.stopping = false; d.goalSaving = false; }
    state.replying = {};
    state.agentsLoading = false; state.agentLoading = false;
    state.usage = { weekly: null, resetCount: null };
    for (const t of Object.values(state.entities)) { delete t.tokenUsage; t.goalError = 'Goal 状态待同步'; }
  }
  function receive(n: Update, eventId = '') {
    if (!alive) return;
    const nextEpoch = eventId.includes(':') ? eventId.slice(0, eventId.lastIndexOf(':')) : '';
    if (nextEpoch && epoch && nextEpoch !== epoch) { invalidate(); lastSeq = -1; }
    if (nextEpoch) epoch = nextEpoch;
    if (n.seq !== undefined) { if (n.seq <= lastSeq) return; lastSeq = n.seq; }
    if(Array.isArray(n.params.runtimes))state.runtimes=n.params.runtimes as RuntimeState[];
    if(n.method==='viewer/offline' && n.params.runtimeId) {
      for(const t of Object.values(state.entities))if(runtimeOf(t)===n.params.runtimeId){liveStreamAt.delete(t.id);t.status={type:'systemError'};state.revisions[t.id]=(state.revisions[t.id]||0)+1;}
      for(const [id,r] of Object.entries(state.requests))if((r.subagent?.runtimeId||runtimeOf(state.entities[String(r.params.threadId)] || {}))===n.params.runtimeId)delete state.requests[id];
      return;
    }
    if (n.method === 'viewer/restarting') { beginRestart(); return; }
    if (n.method === 'viewer/restartFailed') { finishRestart('后端重启失败，请重试；未发送的草稿仍保留'); return; }
    if (n.method === 'viewer/offline') { state.restarting = !!restartEpoch || n.params.restarting === true; invalidate(); state.connection = state.restarting ? '整个后端正在重启…' : 'Codex 已离线 · 正在恢复'; state.requests = {}; for (const t of Object.values(state.entities)) t.status = { type: 'systemError' }; return; }
    if (n.method === 'viewer/online' || n.method === 'viewer/resync') {
      if (n.method === 'viewer/resync') { liveStreamAt.clear(); agentHydrated.clear(); }
      const restored = restartEpoch && epoch !== restartEpoch && n.params.online !== false ? restartEpoch : '';
      state.restarting = n.params.restarting === true || !!restartEpoch && !restored;
      state.connection = state.restarting ? '整个后端正在重启…' : n.params.online === false && !n.params.runtimes ? 'Codex 已离线 · 正在恢复' : '已连接';
      void resync(false).then(() => {
        if (!alive) return;
        if (restored && restartEpoch === restored) finishRestart();
        else if (pageRestored && state.connection === '已连接' && !state.hydrating && !draft.value?.readError) {
          pageRestored = false; toast('整个后端已重启，页面已更新');
        }
      });
      return;
    }
    if(n.method==='viewer/catalogUpdated'){
      if(n.params.method==='model/list')void loadControls(state.currentId,false);
      if(n.params.method==='account/rateLimits/read')void loadUsage(true);
      return;
    }
    if (n.method === 'skills/changed') { void loadControls(); return; }
    if (n.method === 'viewer/usageChanged') { void loadUsage(true); return; }
    if (n.method === 'viewer/watchdogsChanged') {void loadWatchdogs(true);return;}
    if (n.method === 'viewer/subagentsChanged') {
      if (!n.params.threadId || n.params.threadId === state.currentId) {
        void loadSubagents(true);
        if (state.agentsVisible && state.selectedAgentId) void loadAgent();
      }
      return;
    }
    if (n.method === 'account/rateLimits/updated') {
      const usage = usageFrom(n.params);
      if (usage.weekly) { state.usage.weekly = usage.weekly; delete state.usage.errors?.codex; ++usageRevision; }
      if (usage.antigravity || n.params.runtimeId === 'antigravity' || usage.bankedResets) {
        if (usage.antigravity) state.usage.antigravity = usage.antigravity;
        state.usage.bankedResets = usage.bankedResets;
        delete state.usage.errors?.antigravity;
        ++googleUsageRevision;
      }
      return;
    }
    if(n.method==='viewer/threadArchived' || n.method==='thread/archived'){if(typeof n.params.threadId==='string')removeThread(n.params.threadId);return;}
    if (n.method === 'viewer/thread') { void loadThreads(false, true); return; }
    if (n.method === 'thread/started') {
      const t = n.params.thread as Thread | undefined;
      if (t?.id && t.cwd && !archived.has(t.id)) {
        const live = state.entities[t.id];
        if (live) { mergeThreadMetadata(live, t); } else state.entities[t.id] = t;
        state.revisions[t.id] = (state.revisions[t.id] || 0) + 1;
        void loadSubagents(true);
      }
      return;
    }
    if (n.method === 'serverRequest/resolved') { void resync(); return; }
    let id = typeof n.params.threadId === 'string' ? n.params.threadId : undefined;
    if (n.method === 'viewer/request') { const r = n.params as unknown as PendingRequest; id = String(r.rootThreadId || r.params.threadId); }
    if (n.method === 'viewer/requestResolved') {const req=state.requests[String(n.params.id)];id=(req?.rootThreadId||req?.params.threadId||(typeof n.params.threadId==='string'?n.params.threadId:undefined)) as string|undefined;}
    if (id && syncing.has(id)) { syncing.get(id)!.push(n); return; }
    // A resolved request may first appear in a snapshot which is still in flight.
    if (!id && n.method === 'viewer/requestResolved') for (const queue of syncing.values()) queue.push(n);
    apply(n, id);
    const item = n.params.item as Item | undefined;
    if (item && (['collabAgentToolCall', 'subAgentActivity'].includes(item.type) || item.type === 'dynamicToolCall' && ['invoke_subagent', 'spawn_agent', 'run_agent', 'run_workflow', 'manage_subagents', 'close_agent'].includes(String(item.tool || '')))) void loadSubagents(true);
  }
  function setText(text: string) { if (!alive || !state.currentId) return; draftFor(state.currentId).text = text; try { storage.setItem('viewer-draft:' + state.currentId, text); } catch {} }
  function setAnswer(itemId: string, index: number, text: string) {
    if (!alive || !current.value || !Number.isInteger(index) || index < 0) return;
    const item = current.value.turns?.flatMap(t => t.items).find(i => i.id === itemId);
    if (item?.delivery !== 'async' || !item.questions?.[index] || text.length > 10_000) return;
    const d = draftFor(current.value.id); (d.answers[itemId] ??= item.questions.map(() => ''))[index] = text;
    save('viewer-answers:' + current.value.id, d.answers);
  }
  function questionResponse(item: DeepReadonly<Pick<Item, 'id' | 'questions'>>): { status: 'received' | 'queued' | 'history' | ''; text: string } {
    const items = current.value?.turns?.flatMap(t => t.items) || [], position = items.findIndex(i => i.id === item.id);
    if (position < 0) return { status: '', text: '' };
    // ponytail: correlate quoted replies within history; use native question receipt IDs if the protocol adds them.
    const prefix = questionPrefix(item);
    const later = items.slice(position + 1).filter(i => i.type === 'userMessage');
    const received = later.flatMap(i => i.content || []).find(p => p.type === 'text' && typeof p.text === 'string' && p.text.startsWith(prefix));
    if (received) return { status: 'received', text: (received.text as string).slice(prefix.length) };
    const queued = draft.value?.queued.find(q => q.text.startsWith(prefix));
    if (queued) return { status: 'queued', text: queued.text.slice(prefix.length) };
    return { status: later.length ? 'history' : '', text: '' };
  }
  function reconcileQueued(id: string) {
    const d = draftFor(id); if (!d.queued.length) return;
    const received = new Set(state.entities[id]?.turns?.flatMap(t => t.items.filter(i => i.type === 'userMessage').map(i => i.clientId)));
    d.queued = d.queued.filter(q => !messageReceived(q, received)); save('viewer-queued:' + id, d.queued);
  }
  function removeQueued(id: string, d: Draft, messageId: string, restoreDraft = false) {
    const index = d.queued.findIndex(q => q.id === messageId);
    if (index < 0) return;
    const [q] = d.queued.splice(index, 1);
    try { storage.setItem('viewer-queued:' + id, JSON.stringify(d.queued)); }
    catch (error) { report('队列变更未保存，刷新后可能再次显示此消息。' + message(error), id); }
    if (!restoreDraft) return;
    // Preserve submission order and any edits made while the request was in flight.
    if (!d.text.trim()) d.text = q.text;
    else if (q.text) d.text = q.text + '\n' + d.text;
    try { storage.setItem('viewer-draft:' + id, d.text); }
    catch (error) { report(error, id); }
    function merge<T>(current: T[], restored: T[], key: (item: T) => string) {
      const items = new Map(current.map(item => [key(item), item]));
      for (const item of restored) if (!items.has(key(item))) items.set(key(item), item);
      return [...items.values()];
    }
    d.attachments = merge(d.attachments, q.attachments, a => a.id);
    d.skills = merge(d.skills, q.skills, s => s.path);
    d.references = merge(d.references, q.references || [], r => r.kind + ':' + r.sourceThreadId + ':' + JSON.stringify(r.selected || []));
    saveReferences(id, d.references);
  }
  function dismissQueued(messageId: string, options?: { restoreDraft?: boolean }) {
    const t = current.value, d = draft.value;
    if (!alive || !t || !d || t.capabilities?.retractSteer || d.sending || d.stopping || d.uncertain) return;
    const q = d.queued.find(q => q.id === messageId);
    if (!q || t.turns?.some(turn => turn.id === q.turnId && turn.status === 'inProgress')) return;
    removeQueued(t.id, d, messageId, options?.restoreDraft);
  }
  function isRetracting(messageId: string) { return draft.value?.retracting.has(messageId) ?? false; }
  async function retractQueued(messageId: string, options?: { restoreDraft?: boolean }): Promise<boolean> {
    const id = state.currentId, d = draft.value, generation = connectionGeneration;
    if (!alive || current.value?.capabilities?.retractSteer !== true || !d || d.retracting.size > 0 || d.goalSaving || d.switching ||
        d.sending || d.stopping || d.uncertain || state.connection !== '已连接' || !d.queued.some(q => q.id === messageId)) return false;
    d.retracting.add(messageId);
    d.error = '';
    try {
      await client.request(`/threads/${encodeURIComponent(id)}/retract`, { messageId });
      if (!alive || generation !== connectionGeneration || archived.has(id)) return false;
      removeQueued(id, d, messageId, options?.restoreDraft);
      toast(options?.restoreDraft ? '已撤回并放回输入框' : '已撤回，未发送给模型');
      return true;
    } catch (error) {
      if (alive && generation === connectionGeneration && !archived.has(id)) {
        report(error, id);
        if (error instanceof Error && 'status' in error && error.status === 409) await openThread(id);
      }
      return false;
    } finally {
      if (generation === connectionGeneration) d.retracting.delete(messageId);
    }
  }
  function modelPreset(id:string,model:string){
    return read<Settings|undefined>('viewer-model-preset:'+id+':'+model,undefined);
  }
  function rememberModel(id:string,settings:Settings){
    save('viewer-model-preset:'+id+':'+settings.model,settings);
  }
  async function selectModel(settings:Settings){
    const t=current.value,id=t?.id;
    if(!id||!t||!alive)return;
    const d=draftFor(id);
    if(d.switching)return;
    const previous=d.desired||t.settings;if(previous)rememberModel(id,previous);
    if((runtimeForModel(settings.model)===runtimeOf(t)&&!t.nextSettings)||active.value||t.goal?.status==='active'||d.queued.length){
      setSettings(settings);return;
    }
    d.switching=settings;d.error='';
    try{
      const result=await client.request<Snapshot & {selectionOnly?:boolean}>('/threads/'+encodeURIComponent(id)+'/model',{settings,deferIdle:true,selectionOnly:true});
      if(!alive||archived.has(id))return;
      if(result.selectionOnly){
        if(result.seq>=lastSeq)apply({method:'viewer/hybridMetadata',params:{threadId:id,thread:result.thread},seq:result.seq});
      }else await openThread(id,result);
      rememberModel(id,settings);d.desired=settings;d.dirty=!result.thread.nextSettings;save('viewer-settings:'+id,d.dirty?settings:undefined);
    }catch(e){report(e,id);await openThread(id);}
    finally{d.switching=undefined;}
  }
  function setSettings(settings: Settings) { if (!alive || !state.currentId) return; const d = draftFor(state.currentId); rememberModel(state.currentId,settings); d.desired = settings; d.dirty = true; save('viewer-settings:' + state.currentId, settings); }
  async function saveGoal(update: GoalUpdate | null): Promise<boolean> {
    const id = state.currentId, d = draft.value, generation = connectionGeneration;
    if (!alive || !id || !d || d.goalSaving || d.retracting.size > 0 || d.sending || d.switching || d.stopping || state.hydrating || state.restarting || state.connection !== '已连接') return false;
    const desired = d.desired || current.value?.settings;
    d.goalSaving = true; d.error = '';
    try {
      await client.request(`/threads/${encodeURIComponent(id)}/goal${update === null ? '/clear' : ''}`, { ...(update || {}), settings: desired });
      if (!alive || generation !== connectionGeneration) return false;
      if ((update?.status === 'active' || update?.objective !== undefined && update.status !== 'paused') && d.desired === desired) { d.dirty = false; save('viewer-settings:' + id, undefined); }
      return await openThread(id);
    } catch (e) {
      if (alive && generation === connectionGeneration) { report(e, id); await openThread(id); }
      return false;
    } finally { if (alive && generation === connectionGeneration) d.goalSaving = false; }
  }
  function toggleSkill(skill: Skill, selected = true) { if (!alive || !draft.value) return; const list = draft.value.skills.filter(s => s.path !== skill.path); if (selected) list.push({ ...skill }); draft.value.skills = list; }
  function removeAttachment(id: string) { if (alive && draft.value) draft.value.attachments = draft.value.attachments.filter(a => a.id !== id); }
  async function addFiles(files: File[]) {
    if (!alive) return;
    const id = state.currentId, d = draft.value;
    if (!id || !d || state.restarting || state.restartPending) { toast('请先选择任务，并等待重启完成'); return; }
    await Promise.all(files.map(file => {
      const task = reactive<UploadTask>({ id: crypto.randomUUID(), file, status: 'pending', error: '' });
      d.uploads.push(task); return queueUpload(id, task);
    }));
  }
  function queueUpload(threadId: string, task: UploadTask) {
    const d = draftFor(threadId); task.status = 'pending'; task.error = ''; d.uploading = true;
    const finished = new Promise<void>(resolve => uploadQueue.push({ threadId, task, resolve }));
    void uploadFiles(); return finished;
  }
  async function uploadFiles() {
    if (uploading || !alive) return;
    uploading = true;
    try {
      while (alive && uploadQueue.length) {
        const { threadId, task, resolve } = uploadQueue.shift()!, d = draftFor(threadId);
        task.status = 'uploading';
        try {
          const attachment = await client.upload(task.file);
          if (alive) { d.attachments.push(attachment); d.uploads = d.uploads.filter(item => item.id !== task.id); }
        } catch (e) {
          if (alive) {
            task.status = uncertainOutcome(e) || !e || typeof e !== 'object' || !('status' in e) ? 'unknown' : 'failed';
            task.error = message(e); report(e, threadId);
          }
        } finally {
          d.uploading = d.uploads.some(item => item.status === 'pending' || item.status === 'uploading'); resolve();
        }
      }
    } finally { uploading = false; }
  }
  function retryUpload(id: string) {
    const d = draft.value, task = d?.uploads.find(item => item.id === id);
    if (!alive || !d || !task || !['failed', 'unknown'].includes(task.status)) return Promise.resolve();
    if (d.error === task.error) d.error = '';
    return queueUpload(state.currentId, task);
  }
  function removeUpload(id: string) {
    const d = draft.value, task = d?.uploads.find(item => item.id === id);
    if (!alive || !d || !task || task.status === 'uploading') return;
    if (d.error === task.error) d.error = '';
    const index = uploadQueue.findIndex(item => item.task.id === id);
    if (index >= 0) uploadQueue.splice(index, 1)[0]!.resolve();
    d.uploads = d.uploads.filter(item => item.id !== id);
    d.uploading = d.uploads.some(item => item.status === 'pending' || item.status === 'uploading');
  }
  const referenceInputs = (refs: DraftReference[] = []): ReferenceInput[] => refs.map(({ kind, sourceThreadId, selected }) =>
    ({ kind, sourceThreadId, ...(selected?.length ? { selected } : {}) }));
  async function send(action: 'steer' | 'interrupt' = 'steer', questionId?: string): Promise<boolean> {
    if (!alive || !canSend.value) return false;
    const id = state.currentId, d = draftFor(id), generation = connectionGeneration;
    const question = questionId === undefined ? undefined : current.value?.turns?.flatMap(t => t.items).find(i => i.id === questionId && i.type === 'agentMessage' && i.delivery === 'async' && i.questions?.length);
    if (questionId !== undefined) {
      if (!question || ['received', 'queued'].includes(questionResponse(question).status)) return false;
      if (question.questions!.some((_, i) => !d.answers[questionId]?.[i]?.trim())) return false;
    }
    const flushQueued = !question && (!active.value || action === 'interrupt');
    const queued = flushQueued ? d.queued.map(({ references, ...q }) => ({
      ...q, attachments: q.attachments.map(a => a.id), skills: q.skills.map(s => s.path),
      ...(references?.length ? { references: referenceInputs(references) } : {}),
    })) : [];
    const delivery = queued.length ? 'flush' : active.value ? action : 'start', expectedTurnId = activeTurn.value?.id;
    const text = question ? questionPrefix(question) + question.questions!.map((_, i) => `${i + 1}. ${d.answers[question.id]![i]!.trim()}`).join('\n') : d.text;
    const desired = d.desired, attachments = question ? [] : d.attachments.map(a => a.id), skills = question ? [] : d.skills.map(s => s.path);
    const queuedAttachments = question ? [] : d.attachments.slice(), queuedSkills = question ? [] : d.skills.slice();
    const sentReferences = question ? [] : d.references.slice();
    const hasReferences = sentReferences.length > 0 || queued.some(q => q.references?.length);
    if (!text.trim() && !attachments.length && !queued.length && !sentReferences.length) return false;
    markVisited(id);
    markRead(id);
    const batchId = queued.length ? crypto.randomUUID() : undefined;
    d.sending = true; d.error = ''; state.error = '';
    try {
      const settings = delivery !== 'steer' && d.catalog.models.length && d.catalog.modes.length ? desired : undefined;
      if(batchId){for(const q of d.queued)q.forwardedAs=[...new Set([...q.forwardedAs || [],batchId])];save('viewer-queued:'+id,d.queued);}
      const result = await client.request<{ turn?: Turn; messageId?: string; turnId?: string; handledQueuedIds?: string[]; goalWarning?: string; referenceWarning?: string; operation?: {state:string} }>(
        `/threads/${encodeURIComponent(id)}/turns`,
        { text, attachments, delivery, expectedTurnId, settings, skills, ...(sentReferences.length ? { references: referenceInputs(sentReferences) } : {}),
          ...(hasReferences ? { clientMessageId: batchId ?? crypto.randomUUID() } : {}), ...(queued.length ? { queued, batchId } : {}) },
      );
      if (!alive || generation !== connectionGeneration) return false;
      if(result.operation?.state==='unknown'){await openThread(id);throw new Error('上次提交结果未知，未重发；请核对记录');}
      if (delivery === 'steer' && result.messageId && result.turnId) {
        d.queued.push({ id: result.messageId, turnId: result.turnId, text, attachments: queuedAttachments, skills: queuedSkills, ...(sentReferences.length?{references:sentReferences}:{}) });
        reconcileQueued(id);
      }
      if (result.handledQueuedIds) {
        d.queued = d.queued.filter(q => !result.handledQueuedIds!.includes(q.id)); save('viewer-queued:' + id, d.queued);
      }
      if (question && result.turn) {
        reduceNotice(state.entities[id]!, { method: 'turn/started', params: { threadId: id, turn: result.turn } });
        state.revisions[id] = (state.revisions[id] || 0) + 1;
      }
      if (delivery !== 'steer' && (delivery !== 'flush' || result.turn) && d.desired === desired) { d.dirty = false; save('viewer-settings:' + id, undefined); }
      if (!question && d.text === text) { d.text = ''; try { storage.setItem('viewer-draft:' + id, ''); } catch {} }
      d.attachments = d.attachments.filter(a => !attachments.includes(a.id)); d.skills = d.skills.filter(s => !skills.includes(s.path));
      if (sentReferences.length) {
        const sentIds = new Set(sentReferences.map(r => r.id));
        d.references = d.references.filter(r => !sentIds.has(r.id));
        saveReferences(id, d.references);
      }
      if (delivery === 'steer') toast('已排队追加，当前后端将在下次接收输入时处理');
      await openThread(id);
      const warnings = [result.goalWarning, result.referenceWarning].filter(Boolean);
      if (warnings.length) report(warnings.join(' · '), id);
      return true;
    } catch (e) { if (generation === connectionGeneration) { if (uncertainOutcome(e)) d.uncertain = true; report(e, id); } }
    finally { if (alive && generation === connectionGeneration) d.sending = false; }
    return false;
  }
  async function reply(id: string, decision: string, answers: Record<string, unknown>) {
    const request = state.requests[id], generation = connectionGeneration;
    if(!request)return;
    const ownerId=String(request.rootThreadId||request.params.threadId);
    if (!alive || state.replying[id] || draftFor(ownerId).uncertain) return;
    state.replying[id] = true;
    try { await client.request('/requests/' + encodeURIComponent(id), { decision, answers }); if (alive && generation === connectionGeneration) delete state.requests[id]; }
    catch (e) {
      if (generation === connectionGeneration) {
        const threadId = ownerId;
        report(e, threadId);
        if (uncertainOutcome(e)) {
          delete state.requests[id]; draftFor(threadId).uncertain = true;
          if (!await openThread(threadId) && generation === connectionGeneration) delete state.requests[id];
        }
      }
    }
    finally { if (alive && generation === connectionGeneration) delete state.replying[id]; }
  }
  async function interrupt() {
    const id = state.currentId, d = draft.value, generation = connectionGeneration;
    if (!alive || !id || !d || d.retracting.size || d.sending || d.switching || d.stopping || d.goalSaving || d.uncertain || state.connection !== '已连接') return;
    d.stopping = true; d.error = '';
    try { await client.request(`/threads/${encodeURIComponent(id)}/interrupt`, {}); if (alive && generation === connectionGeneration) await openThread(id); }
    catch (e) { if (generation === connectionGeneration) { if (uncertainOutcome(e)) d.uncertain = true; report(e, id); } }
    finally { if (alive && generation === connectionGeneration) d.stopping = false; }
  }
  async function restartBackend() {
    if (!alive || state.restarting || state.restartPending) return;
    if (Object.values(state.drafts).some(d => d.sending || d.switching || d.stopping || d.uploads.length || d.goalSaving || d.retracting.size > 0 || d.uncertain)) { toast('请先完成或移除待处理附件，并确认任务状态后再重启'); return; }
    state.restartPending = true; state.error = '';
    try {
      const result = await client.request<{ epoch?: string }>('/restart', {});
      if (!alive) return;
      if (!result.epoch) { finishRestart('当前 Viewer 尚未加载完整重启功能，请先重启 Viewer 服务'); return; }
      if (result.epoch === epoch || (options.remote && !epoch)) beginRestart(result.epoch);
    } catch (e) { if (alive && !restartEpoch) finishRestart(message(e)); }
  }
  function beginRestart(previousEpoch = epoch) {
    if (restartEpoch) return;
    restartEpoch = previousEpoch; state.restarting = true; state.restartPending = true; state.connection = '整个后端正在重启…';
    restartTimer = setTimeout(() => finishRestart('重启后未能在 60 秒内重新连接，草稿仍保留；请检查服务后重试'), 60_000);
    if (options.remote && !streamOnline) client.reconnect?.();
  }
  function finishRestart(error = '') {
    if (error && restartEpoch) state.connection = options.remote ? streamOnline ? '已连接' : '已离线' : '重连未完成 · 请检查服务';
    clearTimeout(restartTimer); restartEpoch = ''; state.restarting = false; state.restartPending = false;
    if (error) { report(new Error(error)); return; }
    if (options.reloadOnRestart === false || typeof window === 'undefined') { toast('整个后端已重启并重新连接'); return; }
    try {
      // One-shot, per-tab handoff: localStorage alone mixes drafts from different tabs.
      stashDrafts();
      options.beforeReload?.();
      state.restartPending = true;
      viewerWindow().location.reload();
    } catch {
      state.restartPending = false;
      report(new Error('后端已重启，但无法暂存草稿以刷新页面；请先保存草稿和附件，再手动刷新'));
    }
  }
  function stashDrafts() {
    if (Object.values(state.drafts).some(d => d.uploads.length)) throw new Error('请先完成或移除待处理附件，再刷新页面');
    const drafts = Object.fromEntries(Object.entries(state.drafts).map(([id, { text, attachments, skills, references, queued, answers, desired, dirty, uncertain }]) =>
      [id, { text, attachments, skills, references, queued, answers, desired, dirty, uncertain } satisfies ReloadDraft]));
    viewerWindow().sessionStorage.setItem(restartDraftKey, JSON.stringify(drafts));
  }
  async function setSkillEnabled(id: string, skill: Skill, enabled: boolean) {
    if (!alive) return;
    const generation = connectionGeneration;
    try {
      const result = await client.request<{ effectiveEnabled: boolean }>('/skills/config', { threadId: id, path: skill.path, enabled });
      if (!alive || generation !== connectionGeneration) return;
      if (result.effectiveEnabled !== enabled) throw new Error('配置未生效：可能受上层策略限制');
      if (!enabled) for (const d of Object.values(state.drafts)) d.skills = d.skills.filter(s => s.path !== skill.path);
      await loadControls(id);
    } catch (e) { if (alive && generation === connectionGeneration) throw e; }
  }
  async function createThread(cwd: string, options?: { model?: string; contextManagement?: boolean; runtimeId?: RuntimeId }) {
    if (!alive) return;
    const generation = connectionGeneration, selection = selectionGeneration;
    try {
      const result = await client.request<Snapshot & { models?: Catalog['models'] }>('/threads', { cwd, ...options });
      if (!alive || generation !== connectionGeneration) return;
      if (selection === selectionGeneration) {
        if (result.models) draftFor(result.thread.id).catalog.models = result.models;
        await selectThread(result.thread.id, result);
      }
      if (alive && generation === connectionGeneration) void loadThreads();
      return alive && state.currentId === result.thread.id ? result.thread.id : undefined;
    } catch (e) { if (alive && generation === connectionGeneration) throw e; }
  }
  async function rename(id: string, name: string) {
    if (!alive) return;
    if (!name.trim() || Array.from(name.trim()).length > 120 || /[\x00-\x1f\x7f]/.test(name)) throw new Error('标题须为 1–120 个字符的单行文字');
    const generation = connectionGeneration;
    try {
      await client.request(`/threads/${encodeURIComponent(id)}/name`, { name: name.trim() });
      if (!alive || generation !== connectionGeneration) return;
      await openThread(id);
      if (!alive || generation !== connectionGeneration) return;
      await loadThreads(); if (generation === connectionGeneration) toast('标题已保存');
    } catch (e) { if (alive && generation === connectionGeneration) throw e; }
  }
  function start(id = '') {
    if (started || !alive) return false;
    started = true;
    targetId = id;
    if (typeof document !== 'undefined' && (viewerDocument().defaultView || typeof window !== 'undefined')) {
      storageWindow = viewerWindow();
      storageWindow.addEventListener('storage', syncStorage);
    }
    // The server sends an initial resync; it owns bootstrap and reconnect reads.
    client.subscribe(receive, online => {
      streamOnline = online;
      if (!online) liveStreamAt.clear();
      state.connection = state.restarting ? '整个后端正在重启…' : online ? '已连接' : options.remote ? '已离线' : '连接断开 · 重连中';
    }, report, () => !!restartEpoch && state.restarting);
    usageTimer = setInterval(refreshUsage, 60_000);
    agentTimer = setInterval(refreshAgents, 2000);
    if (typeof document !== 'undefined') viewerDocument().addEventListener('visibilitychange', refreshUsage);
    return true;
  }
  function dispose() { if (!alive) return; invalidate(); alive = false; client.dispose(); for (const item of uploadQueue.splice(0)) item.resolve(); clearTimeout(toastTimer); clearTimeout(restartTimer); clearInterval(usageTimer); clearInterval(agentTimer); if (typeof document !== 'undefined') viewerDocument().removeEventListener('visibilitychange', refreshUsage); storageWindow?.removeEventListener('storage', syncStorage); storageWindow = undefined; }
  async function searchThreads(query: string, cwd?: string, limit = 20) {
    const params = new URLSearchParams({ q: query, limit: String(limit) });
    if (cwd) params.set('cwd', cwd);
    return client.request<{ data: ThreadSearchHit[]; partial?: boolean; warning?: string }>('/threads/search?' + params);
  }
  function attachSessionReference(targetId: string, source: Pick<ThreadSearchHit, 'id' | 'title' | 'cwd' | 'runtimeId'>) {
    if (!alive || !targetId || targetId === source.id || archived.has(targetId)) return false;
    const d = draftFor(targetId);
    if (d.references.some(r => r.kind === 'session' && r.sourceThreadId === source.id)) return false;
    d.references.push({ id: crypto.randomUUID(), kind: 'session', sourceThreadId: source.id, title: source.title, cwd: source.cwd, runtimeId: source.runtimeId });
    saveReferences(targetId, d.references);
    return true;
  }
  function attachExcerptReference(targetId: string, reference: Omit<DraftReference, 'id'>) {
    if (!alive || !targetId || targetId === reference.sourceThreadId || archived.has(targetId) || reference.kind !== 'excerpt' || !reference.selected?.length) return false;
    const d = draftFor(targetId);
    const positionKeys = (positions: ReferencePosition[]) => new Set(positions.map(({turnId, itemId}) => JSON.stringify([turnId, itemId])));
    const keys = positionKeys(reference.selected);
    if (d.references.some(r => {
      if (r.kind !== 'excerpt' || r.sourceThreadId !== reference.sourceThreadId || !r.selected) return false;
      const existing = positionKeys(r.selected);
      return existing.size === keys.size && [...existing].every(key => keys.has(key));
    })) return false;
    const entries = reference.entries?.map(entry => ({...entry, text: referencePreview(entry.text)}));
    d.references.push({ ...reference, entries, id: crypto.randomUUID() });
    saveReferences(targetId, d.references);
    return true;
  }
  function removeReference(refId: string) {
    const d = draft.value;
    if (!d?.references.some(r => r.id === refId)) return;
    d.references = d.references.filter(r => r.id !== refId);
    saveReferences(state.currentId, d.references);
  }
  function removeReferenceEntry(refId: string, position: ReferencePosition) {
    const reference = draft.value?.references.find(r => r.id === refId);
    if (reference?.kind !== 'excerpt') return;
    const selected = reference.selected?.filter(p => !sameReferencePosition(p, position));
    if (selected?.length === reference.selected?.length) return;
    if (!selected?.length) return removeReference(refId);
    reference.selected = selected;
    reference.entries = reference.entries?.filter(p => !sameReferencePosition(p, position));
    saveReferences(state.currentId, draft.value!.references);
  }
  async function referenceTarget(cwd:string) {
    const {thread}=await client.request<Snapshot>('/threads',{cwd});state.entities[thread.id]=thread;if(!state.ids.includes(thread.id))state.ids.unshift(thread.id);return thread.id;
  }
  async function jumpToReference(sourceThreadId:string,position?:ReferencePosition) {
    await selectThread(sourceThreadId);if(state.currentId===sourceThreadId){state.targetTurn=position?.turnId || '';state.targetItem=position?.itemId || '';}
  }
  return {
    activityAt, markAllRead,
    crossOrigin: isAbsoluteApiBase(client.url?.('') || '/api'),
    async downloadTicket(payload: TicketTarget) {
      if (!client.downloadTicket) throw Error('当前电脑不支持下载凭证。');
      return client.downloadTicket(payload);
    },
    apiUrl: (path: string) => client.url?.(path) || '/api' + path, hostName: options.hostName || '', remote: !!options.remote, stashDrafts,
    readDefaultPermissions:()=>client.request<{mode:'auto'|'manual';networkAccess:boolean}>('/permissions/default'),
    saveDefaultPermissions:(patch:'auto'|'manual'|{mode?:'auto'|'manual';networkAccess?:boolean})=>client.request<{mode:'auto'|'manual';networkAccess:boolean}>('/permissions/default',typeof patch==='string'?{mode:patch}:patch,undefined,'PUT'),
    readDefaultModelPolicy:()=>client.request<{followOfficialDefault:boolean}>('/model/default-policy'),
    saveDefaultModelPolicy:(followOfficialDefault:boolean)=>client.request<{followOfficialDefault:boolean}>('/model/default-policy',{followOfficialDefault},undefined,'PUT'),
    async resolveAutoReview(id:string,failureId:string,mode:'manual'|'bypass'|'dismiss'){
      if(state.permissionSaving)throw new Error('正在保存审批设置');
      state.permissionSaving=id;
      try {await client.request('/threads/'+encodeURIComponent(id)+'/permissions/fallback',{failureId,mode});await openThread(id);state.permissionRevision++;}
      finally {state.permissionSaving='';}
    },
    readPermissions: (id:string)=>client.request<PermissionSettings>(`/threads/${encodeURIComponent(id)}/permissions`),
    async savePermissions(id:string,patch:PermissionSettings['mode']|{mode?:PermissionSettings['mode'];networkAccess?:boolean|null}) {
      if(state.permissionSaving)throw new Error('正在保存审批设置');
      state.permissionSaving=id;
      try {return await client.request<PermissionSettings>(`/threads/${encodeURIComponent(id)}/permissions`,typeof patch==='string'||patch===null?{mode:patch}:patch,undefined,'PUT');}
      finally {state.permissionSaving='';}
    },
    async recoverExecution(evidence?:string,outcome?:'completed'|'cancelled'|'failed',goalDelivery?:'received'|'missing'){const id=state.currentId;await client.request(`/threads/${encodeURIComponent(id)}/recover`,{acknowledge:true,evidence,outcome,goalDelivery});await openThread(id);},
    async reloadSession(){await openThread(state.currentId);await loadControls();},
    async loadRuntimes(){try{const result=await client.request<{data:RuntimeState[]}>('/runtimes');if(alive)state.runtimes=result.data;}catch{/* Old backends retain Codex creation. */}},
    searchThreads, attachSessionReference, attachExcerptReference, removeReference, removeReferenceEntry, referenceTarget, jumpToReference,
    isSending: (id: string) => !!state.drafts[id]?.sending,
    state: readonly(state), current: computed(() => current.value && readonly(current.value)), draft: computed(() => draft.value && readonly(draft.value)),
    threads: computed(() => readonly(threads.value)), approvals: computed(() => readonly(approvals.value)), active, canSend, contextBlocked,
    start, dispose, receive, archiveThread, selectThread, loadThreads, loadControls, loadUsage, resetUsage, claimBankedReset, resync, report, toast, setText, setAnswer, questionResponse, setSettings, selectModel, modelPreset, saveGoal, refreshGoal: () => openThread(state.currentId), toggleSkill, removeAttachment, addFiles, retryUpload, removeUpload, send, dismissQueued, retractQueued, isRetracting, reply, setSkillEnabled, createThread, rename,
    status,
    agents, runningSubagents, selectedAgent: computed(() => selectedAgent.value && readonly(selectedAgent.value)), loadSubagents, loadAgent, selectAgent, setAgentsVisible, stopSubagents,
    loadWatchdogs, saveWatchdog, controlWatchdog, jumpToRun,
    watchdogRuns: (id:string,offset=0)=>client.request<{data:WatchdogRun[]}>('/watchdogs/'+encodeURIComponent(id)+'/runs?offset='+offset),
    watchdogCatalog: (threadId:string)=>client.request<Catalog>('/controls?threadId='+encodeURIComponent(threadId)),
    toggleProject(root: string) { if (!alive) return; state.collapsed[root] = !state.collapsed[root]; save('viewer-projects', state.collapsed); },
    interrupt, restartBackend, reconnect,
    directProbeStatus(error: string) {
      if (!alive) return;
      state.connection = error ? '已离线' : '连接中';
      state.error = error;
    },
    directories: (path?: string, signal?: AbortSignal) => client.request<Directories>('/directories' + (path ? '?path=' + encodeURIComponent(path) : ''), undefined, signal),
    newThreadOptions: (cwd: string, signal?: AbortSignal, runtimeId: RuntimeId = 'codex') => client.request<NewThreadOptions>('/thread-options?cwd=' + encodeURIComponent(cwd)+(runtimeId==='codex'?'':'&runtimeId='+runtimeId), undefined, signal),
    pickDirectory: (path?: string, signal?: AbortSignal) => client.request<{ path: string | null }>('/directories/pick', { path }, signal),
    preview: (threadId: string, target: string, signal?: AbortSignal) => client.request<Preview>('/files/preview?' + new URLSearchParams({ threadId, target }), undefined, signal),
    resolveFile: (threadId: string, target: string) => client.request<{ path: string; line: number; column: number; kind: 'file' | 'directory' }>('/files/open', { threadId, target, resolveOnly: true }),
    sendFile: (threadId: string, target: string, destinationHostId: string, operationId: string, directory?: string) => client.request<FileTransfer>('/files/send', { threadId, target, destinationHostId, operationId, ...(directory ? { directory } : {}) }),
    fileTransfer: (id: string) => client.request<FileTransfer>('/files/transfers/' + encodeURIComponent(id)),
    openFile: (threadId: string, target: string) => { if (!alive) return Promise.resolve(); state.error = ''; return client.request('/files/open', { threadId, target }); },
    revealFile: (threadId: string, target: string) => { if (!alive) return Promise.resolve(); state.error = ''; return client.request('/files/reveal', { threadId, target }); },
  };
}

export type ViewerStore = ReturnType<typeof createViewerStore>;
export const viewerKey: InjectionKey<ViewerStore> = Symbol('viewer');
export function useViewer() { const store = inject(viewerKey); if (!store) throw new Error('Viewer store is missing'); return store; }
export { threadTitle };
