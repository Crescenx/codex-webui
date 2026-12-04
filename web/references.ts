import { computed, ref, shallowRef, watch } from 'vue';
import { threadTitle, type Thread } from '../shared/protocol.ts';
import type { DraftReference, ReferencePosition, ThreadSearchHit } from '../shared/references.ts';
import { runtimeOf } from '../shared/runtime.ts';
import type { ViewerStore } from './store.ts';
import { workspacePath } from './workspace-path.ts';

export function sessionTrigger(text: string, caret: number) {
  const match = /(?:^|\s)@([^\s@]*)$/.exec(text.slice(0, caret));
  if (!match || (text[caret] && !/\s/.test(text[caret]))) return null;
  return { start: caret - match[1]!.length - 1, end: caret, query: match[1]! };
}

type LocalSession = Pick<Thread, 'id' | 'name' | 'cwd' | 'projectRoot' | 'preview' | 'updatedAt' | 'runtimeId' | 'goal'>;

export function filterLocalThreads(threads: readonly LocalSession[], query: string, currentId: string, currentCwd?: string) {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const preferred = currentCwd && workspacePath(currentCwd);
  return threads.flatMap(t => {
    if (t.id === currentId) return [];
    const title = threadTitle(t), fields = [title, t.cwd, t.preview || ''].map(text => text.toLocaleLowerCase());
    const weights = terms.map(term => Number(fields[0]!.includes(term)) * 4 + Number(fields[1]!.includes(term)) * 2 + Number(fields[2]!.includes(term)));
    if (weights.includes(0)) return [];
    const boost = preferred === workspacePath(t.cwd) ? terms.length * 7 + 1 : 0;
    const hit: ThreadSearchHit = { id: t.id, title, cwd: t.cwd, projectRoot: t.projectRoot, preview: t.preview, updatedAt: t.updatedAt, runtimeId: runtimeOf(t) };
    return [{ hit, score: weights.reduce((a, b) => a + b, boost) }];
  }).sort((a, b) => b.score - a.score || (b.hit.updatedAt ?? 0) - (a.hit.updatedAt ?? 0) || a.hit.id.localeCompare(b.hit.id))
    .map(({ hit }) => hit);
}

export function useSessionSearch(store: ViewerStore, query: () => string | null, excludedId: () => string, cwd: () => string | undefined, limit = 20) {
  const remote = shallowRef<ThreadSearchHit[]>([]), pending = ref(false), error = ref(''), warning = ref('');
  let generation = 0;
  watch([query, excludedId, cwd], ([q, , dir], _, onCleanup) => {
    const request = ++generation;
    remote.value = [];
    error.value = '';
    warning.value = '';
    pending.value = q !== null;
    if (q === null) return;
    const timer = setTimeout(async () => {
      try {
        const result = await store.searchThreads(q, dir, limit);
        if (generation === request) {
          remote.value = result.data;
          warning.value = result.warning || (result.partial ? '搜索结果可能不完整' : '');
        }
      } catch (cause) {
        if (generation === request) error.value = cause instanceof Error ? cause.message : String(cause);
      } finally {
        if (generation === request) pending.value = false;
      }
    }, 180);
    onCleanup(() => { generation++; clearTimeout(timer); });
  }, { immediate: true, flush: 'sync' });
  const hits = computed(() => {
    const q = query();
    if (q === null) return [];
    const id = excludedId(), seen = new Set([id]);
    const local = filterLocalThreads(store.threads.value, q, id, cwd());
    return [...remote.value, ...local].filter(hit => {
      if (seen.has(hit.id)) return false;
      seen.add(hit.id);
      return true;
    }).slice(0, limit);
  });
  return { hits, pending, error, warning };
}

export function shortDirectory(cwd?: string) {
  return cwd?.split(/[\\/]/).filter(Boolean).at(-1) || cwd || '';
}

const relative = new Intl.RelativeTimeFormat('zh-CN', { numeric: 'auto' });
export function relativeSessionTime(updatedAt?: number, now = Date.now()) {
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt <= 0) return '';
  const elapsed = Math.max(0, (now - (updatedAt < 1e12 ? updatedAt * 1000 : updatedAt)) / 1000);
  if (elapsed < 60) return '刚刚';
  if (elapsed < 3600) return relative.format(-Math.floor(elapsed / 60), 'minute');
  if (elapsed < 86400) return relative.format(-Math.floor(elapsed / 3600), 'hour');
  return relative.format(-Math.floor(elapsed / 86400), 'day');
}

export function sessionRuntimeLabel(runtimeId?: string) {
  return runtimeId === 'antigravity' ? 'Antigravity' : 'Codex';
}

export function sameReferencePosition(a: ReferencePosition, b: ReferencePosition) {
  return a.turnId === b.turnId && a.itemId === b.itemId;
}

function isPosition(value: unknown): value is ReferencePosition {
  if (!value || typeof value !== 'object') return false;
  const row = value as Partial<ReferencePosition>;
  return typeof row.turnId === 'string' && !!row.turnId && typeof row.itemId === 'string' && !!row.itemId;
}

export function referencePreview(text: string) {
  if (text.length <= 1200) return text;
  return text.slice(0, 1200).replace(/[\ud800-\udbff]$/u, '') + '…';
}

export function readDraftReferences(data: unknown, targetThreadId: string): DraftReference[] {
  if (!Array.isArray(data)) return [];
  return data.filter((row): row is DraftReference => {
    if (!row || typeof row !== 'object' || 'version' in row || 'targetThreadId' in row) return false;
    if (typeof row.id !== 'string' || !row.id || typeof row.sourceThreadId !== 'string' || !row.sourceThreadId || row.sourceThreadId === targetThreadId || typeof row.title !== 'string') return false;
    if ((row.cwd !== undefined && typeof row.cwd !== 'string') || (row.runtimeId !== undefined && typeof row.runtimeId !== 'string')) return false;
    if (row.entries !== undefined && (!Array.isArray(row.entries) || row.entries.some((entry: unknown) => {
      if (!isPosition(entry)) return true;
      const e = entry as Partial<NonNullable<DraftReference['entries']>[number]>;
      return typeof e.text !== 'string' || typeof e.type !== 'string' || !['user', 'assistant', 'tool', 'reasoning'].includes(e.role || '') || (e.status !== undefined && typeof e.status !== 'string');
    }))) return false;
    return row.kind === 'session' ? row.selected === undefined
      : row.kind === 'excerpt' && Array.isArray(row.selected) && row.selected.length > 0 && row.selected.every(isPosition);
  }).map(row => ({...row, entries: row.entries?.map(entry => ({...entry, text: referencePreview(entry.text)}))}));
}
