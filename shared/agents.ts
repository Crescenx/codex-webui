import { mergeTextList, type Thread, type Item } from './protocol.ts';
import type { RuntimeId } from './runtime.ts';

export function agentParent(t: Thread): string | undefined {
  const source = t.source && typeof t.source === 'object' ? t.source.subAgent as { thread_spawn?: { parent_thread_id?: string } } | undefined : undefined;
  return t.parentThreadId || source?.thread_spawn?.parent_thread_id;
}

export function latestAgentAnswer(turns?: Thread['turns']): string {
  if (!turns) return '';
  let fallback = '';
  for (let index = turns.length - 1; index >= 0; index--) {
    const items = turns[index]!.items;
    const texts: string[] = [];
    for (const item of items) {
      if (item.type === 'agentMessage' && (!item.phase || item.phase === 'final_answer') &&
          typeof item.text === 'string' && item.text.trim()) texts.push(item.text);
    }
    if (texts.length === 1) return texts[0]!;
    if (texts.length > 1) return texts.map(text => text.trim()).join('\n\n');
    fallback ||= items.findLast(item => item.type === 'agentMessage' && item.text)?.text || '';
  }
  return fallback;
}

export type AgentNode = { id: string; parentId: string; depth: number; name: string; task: string; summary: string; error?: string; state: string; label: string; runtimeId?: RuntimeId; model?: string; workflow?: boolean };
const labels: Record<string, string> = { pendingInit: '准备中', running: '执行中', waiting: '等待输入', completed: '已完成', interrupted: '已中断', errored: '失败', shutdown: '已关闭', notFound: '不可用', idle: '空闲', unknown: '状态未知' };
export function agentTree(root: Thread, threads: Thread[], waiting: Set<string> = new Set()): AgentNode[] {
  const records = new Map(threads.map(t => [t.id, t])); records.set(root.id, root);
  const parents = new Map<string, string>(), tasks = new Map<string, string>(), states = new Map<string, { status: string; message?: string | null }>();
  for (const t of records.values()) { const parent = agentParent(t); if (parent) parents.set(t.id, parent); }
  for (const t of records.values()) for (const turn of t.turns || []) {
    for (const item of turn.items.filter(item => item.type === 'collabAgentToolCall')) {
      for (const id of Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : []) {
        if (typeof id !== 'string') continue;
        if (item.tool === 'spawnAgent') { if (!parents.has(id)) parents.set(id, t.id); if (typeof item.prompt === 'string') tasks.set(id, item.prompt); }
      }
      if (item.agentsStates && typeof item.agentsStates === 'object') for (const [id, state] of Object.entries(item.agentsStates)) {
        if (state && typeof state.status === 'string') states.set(id, state);
      }
    }
  }
  const childrenByParent = new Map<string, string[]>();
  for (const [id, parent] of parents) {
    const children = childrenByParent.get(parent);
    if (children) children.push(id);
    else childrenByParent.set(parent, [id]);
  }
  const result: AgentNode[] = [], visited = new Set([root.id]);
  function append(parentId: string, depth: number) {
    for (const id of childrenByParent.get(parentId) || []) {
      if (visited.has(id)) continue;
      visited.add(id);
      const t = records.get(id), reported = states.get(id), turn = t?.turns?.at(-1);
      let state = reported?.status || 'unknown';
      if (waiting.has(id) || t?.status?.activeFlags?.some(f => /waiting/.test(f))) state = 'waiting';
      else if (t?.status?.type === 'active') state = 'running';
      else if (t?.status?.type === 'systemError') state = 'errored';
      else if (!['shutdown', 'notFound'].includes(state)) {
        if (turn?.status === 'failed') state = 'errored';
        else if (turn?.status === 'interrupted') state = 'interrupted';
        else if (turn?.status === 'completed') state = 'completed';
        else if (t?.status?.type === 'idle' && (!reported || state === 'running' || state === 'pendingInit')) state = 'idle';
        else if (t?.status?.type === 'notLoaded' && state === 'running') state = 'unknown';
      }
      if (t?.agentState && state !== 'waiting' && (t.agentState === 'shutdown' || t?.status?.type !== 'active')) state = t.agentState;
      const answer = latestAgentAnswer(t?.turns);
      const turnMessage = (turn?.error as { message?: unknown } | undefined)?.message;
      const agentError = (t as (Thread & { agentError?: unknown }) | undefined)?.agentError;
      const error = ((typeof turnMessage === 'string' ? turnMessage : '') || (typeof agentError === 'string' ? agentError : '') || (state === 'errored' ? reported?.message || '' : '')).trim();
      result.push({ id, parentId, depth, name: t?.agentNickname || t?.name || t?.agentRole || id, task: t?.agentTask || t?.hybrid?.agent?.task || tasks.get(id) || t?.preview || '', summary: answer || reported?.message || '', error, state, label: labels[state] || labels.unknown!, runtimeId: t?.runtimeId, model: t?.settings?.model || t?.model, workflow: !!t?.agentWorkflow });
      append(id, depth + 1);
    }
  }
  append(root.id, 0); return result;
}

// Rollout reads can lag live deltas. Merge history without shortening live text or losing items.
export function mergeAgentHistory(fresh: Thread, live: Thread, changed: boolean): Thread {
  const turns = new Map((fresh.turns || []).map(t => [t.id, t]));
  for (const turn of live.turns || []) {
    const stored = turns.get(turn.id);
    if (!stored) { turns.set(turn.id, turn); continue; }
    const turnDone = !changed && stored.status !== 'inProgress';
    const items = new Map<string, Item>(stored.items.map(i => [i.id, i]));
    for (const item of turn.items) {
      const saved = items.get(item.id), merged = { ...saved, ...item };
      const itemDone = turnDone || (!changed && saved?.status === 'completed');
      for (const key of ['text', 'aggregatedOutput'] as const) if (saved?.[key] && (!item[key] || saved[key]!.startsWith(item[key]!))) merged[key] = saved[key];
      if (merged.type === 'reasoning') {
        for (const key of ['summary', 'content'] as const) {
          const next = mergeTextList(saved?.[key], item[key], itemDone);
          if (next) (merged as Record<string, unknown>)[key] = next;
        }
      }
      if (!changed && saved?.status === 'completed') merged.status = saved.status;
      if (itemDone && merged.viewerState === 'running') merged.viewerState = 'completed';
      items.set(item.id, merged);
    }
    turns.set(turn.id, { ...stored, ...turn, status: changed || turn.status !== 'inProgress' ? turn.status : stored.status, items: [...items.values()] });
  }
  return { ...live, ...fresh, ...(changed ? { status: live.status } : {}), turns: [...turns.values()] };
}
