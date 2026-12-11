import type { AutoReviewFailure } from './auto-review.ts';
import type { ReferenceData } from "./references.ts";
import type { RuntimeCapabilities, RuntimeId } from './runtime.ts';
import type { HybridInfo } from './hybrid.ts';
export type Obj = Record<string, unknown>;
export function object(value: unknown): Obj {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected object');
  return value as Obj;
}
export function string(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Expected string');
  return value;
}
export type AsyncQuestion = { title: string; options?: string[] | null };
export type FileUpdateChange = { path: string; kind: { type: 'add' | 'delete' } | { type: 'update'; move_path?: string | null }; diff: string };
export type Item = { id: string; type: string; text?: string; content?: Obj[]; summary?: string[]; delivery?: 'async' | null; questions?: AsyncQuestion[] | null; command?: string; aggregatedOutput?: string; changes?: FileUpdateChange[]; status?: string; viewerState?: string; startedAt?: number; [key: string]: unknown };
export type BuiltinMode = 'default' | 'plan' | 'commander' | 'judge';
export type Mode = BuiltinMode | (string & {});
export type ModeOption = { mode: string; name: string; label?: string; hub?: boolean };
export const COMMANDER_MARKER = '<!-- viewer-mode:commander -->';
const HUB_MODE_ID = /^[a-z][a-z0-9_-]{0,31}$/;
const MODE_MARKER_RE = /^<!-- viewer-mode:([a-z][a-z0-9_-]{0,31}) -->/;
export function viewerModeMarker(mode: string): string { return `<!-- viewer-mode:${mode} -->`; }
export function isValidMode(mode: unknown): mode is Mode {
  return typeof mode === 'string' && (mode === 'default' || mode === 'plan' || HUB_MODE_ID.test(mode));
}
export function isHubMode(mode: string | undefined | null): boolean {
  return typeof mode === 'string' && mode !== 'default' && mode !== 'plan' && HUB_MODE_ID.test(mode);
}
export function modelSupportsMode(model: Pick<Model, 'supportedModes'> | undefined, mode: string): boolean {
  if (!model?.supportedModes) return true;
  return model.supportedModes.includes(mode) || (isHubMode(mode) && model.supportedModes.includes('default'));
}
export function modeLabel(mode: Mode | string | undefined, full = false, catalog?: readonly ModeOption[]): string {
  if (mode === 'plan') return full ? 'Plan · 规划' : 'Plan';
  if (mode === 'commander') return full ? 'Commander · 指挥' : 'Commander';
  if (mode === 'judge') return full ? 'Judge · 评委' : 'Judge';
  if (mode === undefined || mode === 'default') return full ? '普通 · 执行' : '普通';
  const entry = catalog?.find(m => m.mode === mode);
  return (full ? (entry?.label || entry?.name) : entry?.name) || mode;
}
export function modeFromCollaboration(value: unknown, fallback: Mode = 'default'): Mode {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fallback;
  const cm = value as Obj;
  if (cm.mode === 'plan') return 'plan';
  if (cm.settings && typeof cm.settings === 'object' && !Array.isArray(cm.settings)) {
    const instructions = (cm.settings as Obj).developer_instructions;
    if (typeof instructions === 'string') {
      const match = MODE_MARKER_RE.exec(instructions);
      if (match && isHubMode(match[1])) return match[1];
    }
    return 'default';
  }
  return cm.mode === 'default' ? 'default' : fallback;
}
export type Settings = { model: string; effort: string | null; mode: Mode; serviceTier?: string | null };
export const goalLabels = { active: '进行中', paused: '已暂停', blocked: '受阻', usageLimited: '用量受限', budgetLimited: '预算耗尽', complete: '已完成', waiting_user: '等待用户', usage_limited: '用量受限', budget_limited: '预算耗尽' };
export type ThreadGoal = { threadId: string; objective: string; status: keyof typeof goalLabels; tokenBudget: number | null; tokensUsed: number | null; timeUsedSeconds: number; createdAt: number; updatedAt: number };
export type GoalUpdate = { objective?: string; status?: 'active' | 'paused'; tokenBudget?: number | null };
export function goalFrom(value: unknown, threadId: string): ThreadGoal | null {
  if (value === null) return null;
  const g = object(value);
  if (g.threadId !== threadId || typeof g.objective !== 'string' || !Object.hasOwn(goalLabels, String(g.status)) ||
      !(g.tokenBudget === null || Number.isSafeInteger(g.tokenBudget) && Number(g.tokenBudget) > 0) ||
      ['tokensUsed', 'timeUsedSeconds', 'createdAt', 'updatedAt'].some(k => !(k === 'tokensUsed' && g[k] === null) && (typeof g[k] !== 'number' || !Number.isFinite(g[k]) || Number(g[k]) < 0))) throw new Error('无效 Goal 数据');
  return g as ThreadGoal;
}
export type Model = { goalsInPlan?:boolean; runtimeId?:RuntimeId; supportedModes?:readonly string[]; model:string; displayName:string; supportedReasoningEfforts:{reasoningEffort:string}[]; defaultReasoningEffort:string; supportsServiceTier?:boolean; serviceTiers?:{id:string;name:string;description:string}[]; defaultServiceTier?:string | null; isDefault?:boolean; supportsExperimentalContext?:boolean | null };
export type NewThreadOptions = { models: Model[]; defaultModel: string; contextReason: string };
export type Skill = { name:string; path:string; description:string; enabled:boolean; scope?:string };
export type Turn = { id: string; status: string; items: Item[]; retryMessage?: string; error?: unknown; operationId?: string };
export type TokenCounts = { totalTokens:number; inputTokens?:number; cachedInputTokens?:number; outputTokens?:number; reasoningOutputTokens?:number };
export type TokenUsage = { last:TokenCounts; total?:TokenCounts; lastScope?:string; modelContextWindow?: number | null };
export type RateWindow = { usedPercent: number; windowDurationMins?: number | null; resetsAt?: number | null };
export type QuotaGroup = { primary: RateWindow | null; secondary: RateWindow | null };
export type BankedQuotaReset = { resetId: string; displayLabel?: string; expireTime?: string; claimable?: boolean; ineligibleReason?: string; remainingCount?: number; bucketIds?: string[] };
export type Usage = { weekly: RateWindow | null; resetCount: number | null; antigravity?: Record<'google' | 'external', QuotaGroup>; errors?: Record<string, string>; bankedResets?: BankedQuotaReset[] };
export type UsageResetOutcome = 'reset' | 'nothingToReset' | 'noCredit' | 'alreadyRedeemed';
export function usageFrom(result: Obj): Usage {
  const buckets = result.rateLimitsByLimitId as Record<string, Obj> | null | undefined;
  const bucket = buckets?.codex || result.rateLimits as Obj | undefined;
  const weekly = !bucket?.limitId || bucket.limitId === 'codex'
    ? [bucket?.primary, bucket?.secondary].find(w => w && (w as RateWindow).windowDurationMins === 10080 && Number.isFinite((w as RateWindow).usedPercent)) as RateWindow | undefined : undefined;
  const count = (result.rateLimitResetCredits as Obj | null)?.availableCount;
  const window = (value: unknown, minutes: number): RateWindow | null => {
    const w = value as RateWindow | null;
    return w && w.windowDurationMins === minutes && Number.isFinite(w.usedPercent) && w.usedPercent >= 0 && w.usedPercent <= 100 ? w : null;
  };
  const group = (id: string): QuotaGroup => ({ primary: window(buckets?.[id]?.primary, 300), secondary: window(buckets?.[id]?.secondary, 10080) });
  const bankedResets: BankedQuotaReset[] = [];
  if (Array.isArray(result.bankedResets)) {
    for (const raw of result.bankedResets) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const { resetId, displayLabel, expireTime, claimable, ineligibleReason, remainingCount, bucketIds } = object(raw);
      if (typeof resetId !== 'string' || !resetId.trim()) continue;
      const reset: BankedQuotaReset = { resetId };
      if (typeof displayLabel === 'string') reset.displayLabel = displayLabel;
      if (typeof expireTime === 'string') reset.expireTime = expireTime;
      if (typeof claimable === 'boolean') reset.claimable = claimable;
      if (typeof ineligibleReason === 'string') reset.ineligibleReason = ineligibleReason;
      if (typeof remainingCount === 'number' && Number.isInteger(remainingCount) && remainingCount >= 0) reset.remainingCount = remainingCount;
      if (Array.isArray(bucketIds)) reset.bucketIds = bucketIds.filter((id): id is string => typeof id === 'string');
      bankedResets.push(reset);
    }
  }
  return { weekly: weekly || null, resetCount: typeof count === 'number' && Number.isInteger(count) && count >= 0 ? count : null,
    ...(buckets && ('antigravity-google' in buckets || 'antigravity-external' in buckets) ? { antigravity: { google: group('antigravity-google'), external: group('antigravity-external') } } : {}),
    ...(bankedResets.length ? { bankedResets } : {}),
    ...(result.runtimeErrors ? { errors: result.runtimeErrors as Record<string, string> } : {}) };
}
export type Thread = ReferenceData & { nextSettings?:Settings; id: string; cwd: string; readOnly?: boolean; autoReviewFailure?: AutoReviewFailure | null; nativeRuntime?: string; hybrid?: HybridInfo; agentState?: string; model?: string; agentTask?: string; agentWorkflow?: boolean; runtimeId?: RuntimeId; nativeSessionId?: string; capabilities?: RuntimeCapabilities; runtimeError?: string; executionUncertain?: boolean; parentThreadId?: string | null; source?: string | Obj; agentNickname?: string | null; agentRole?: string | null; projectRoot?:string; settings?:Settings; contextManagement?:boolean; approvalsReviewer?:'user'|'auto_review'; name?: string | null; preview?: string; updatedAt?: number; status?: { type: string; activeFlags?: string[] }; turns?: Turn[]; tokenUsage?: TokenUsage; goal?: ThreadGoal | null; goalError?: string };
export type Notice = { method: string; params: Obj };
export type PendingRequestSubagent = { threadId: string; role?: string | null; model?: string | null; runtimeId?: RuntimeId; workflow?: boolean };
export type PendingRequest = { id: string; method: string; params: Obj; windows: boolean; windowsEvidence?:string[]; rootThreadId?: string; subagent?: PendingRequestSubagent };
export function shortTitle(text: string): string {
  const line = text.trim().split(/\r?\n/).find(line => line.trim()) || '';
  const chars = Array.from(line.replace(/^\s{0,3}#{1,6}\s+/, '').replace(/\s+/g, ' ').trim());
  return chars.length > 60 ? chars.slice(0,59).join('') + '…' : chars.join('');
}
export const threadTitle = (t: Pick<Thread, 'name' | 'preview' | 'goal'>) => t.name || shortTitle(t.preview || t.goal?.objective || '') || '新任务';
// Metadata refreshes must not replace live turns, status, or effective settings.
export function mergeThreadMetadata(target: Thread, source: Thread): void {
  if (source.name !== undefined) target.name = source.name;
  if (source.preview || !target.preview) target.preview = source.preview;
  if (source.projectRoot !== undefined) target.projectRoot = source.projectRoot;
  for (const key of ['parentThreadId', 'source', 'agentNickname', 'agentRole', 'runtimeId', 'nativeSessionId', 'capabilities', 'hybrid', 'agentState', 'model', 'agentTask', 'agentWorkflow', 'readOnly', 'nativeRuntime', 'autoReviewFailure'] as const) if (source[key] !== undefined) Object.assign(target, { [key]: source[key] });
  target.updatedAt = Math.max(target.updatedAt || 0, source.updatedAt || 0);
}
export function threadFrom(value: unknown): Thread {
  const t = object(value);
  string(t.id); string(t.cwd);
  if (t.turns !== undefined && !Array.isArray(t.turns)) throw new Error('Invalid thread turns');
  return t as Thread;
}
export function windowsEvidence(value: unknown): string[] {
  const texts:string[]=[];
  const walk=(v:unknown) => { if(!v || typeof v!=='object') return;
    for(const [key,part] of Object.entries(v)) {
      if(['command','cwd','path','read','write','readableRoots','writableRoots'].includes(key)) {
        if(typeof part==='string') texts.push(part);
        if(Array.isArray(part)) texts.push(...part.filter((x):x is string=>typeof x==='string'));
      }
      if(typeof part==='object') walk(part);
    }
  }; walk(value);
  // Inspect raw values: JSON escaping turns Python `as z:` + newline into a fake Z: drive.
  const pattern=/(?:\/mnt\/[a-z](?:\/[^\s'"<>]*)?|(?<![\w])[a-z]:[\\/][^\s'"<>]+|\b[\w.-]+\.exe\b|\b(?:powershell|pwsh)\b)/gi;
  return [...new Set(texts.flatMap(t=>t.match(pattern)||[]))].slice(0,6);
}
export function messageReceived(message: { id: unknown; forwardedAs?: readonly string[] }, received: ReadonlySet<unknown>): boolean {
  return received.has(message.id) || !!message.forwardedAs?.some(id => received.has(id));
}
function normalizeTextList(list: readonly unknown[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < list.length; i++) if (typeof list[i] === 'string') out[i] = list[i] as string;
  return out;
}
export function mergeTextList(saved: unknown, live: unknown, preferSaved = false): string[] | undefined {
  const a = Array.isArray(saved) ? saved : undefined;
  const b = Array.isArray(live) ? live : undefined;
  if (!a) return b ? normalizeTextList(b) : undefined;
  if (!b) return normalizeTextList(a);
  const length = Math.max(a.length, b.length);
  const out: string[] = [];
  for (let i = 0; i < length; i++) {
    const s = typeof a[i] === 'string' ? a[i] : undefined;
    const l = typeof b[i] === 'string' ? b[i] : undefined;
    if (s !== undefined && ((preferSaved && s.length > 0) || l === undefined || s.startsWith(l))) out[i] = s;
    else if (l !== undefined) out[i] = l;
    else if (s !== undefined) out[i] = s;
  }
  return out;
}
function parseSummaryIndex(value: unknown): number | undefined {
  if (value === undefined) return 0;
  if (typeof value === 'boolean' || value === null || value === '' || typeof value === 'object') return undefined;
  const index = Number(value);
  return Number.isInteger(index) && index >= 0 && index < 1000 ? index : undefined;
}
function mergeItems(previous:Item[],incoming:Item[],mode:'running'|'completed'|'ended'='ended'):Item[] {
  const items=previous.slice();
  for(const item of incoming) {
    const index=items.findIndex(i=>i.id===item.id);
    if(index>=0) {
      const existing=items[index]!;
      if(mode==='running' && existing.viewerState==='completed')continue;
      const merged:Item={...existing,...item};
      if(mode==='completed') {
        if(!item.text && existing.text)merged.text=existing.text;
        if(!item.aggregatedOutput && existing.aggregatedOutput)merged.aggregatedOutput=existing.aggregatedOutput;
        if(merged.type==='reasoning') {
          const summary=mergeTextList(item.summary,existing.summary,true);
          if(summary)merged.summary=summary;
          const content=mergeTextList(item.content,existing.content,true);
          if(content)(merged as Obj).content=content;
        }
        if(merged.viewerState==='running')merged.viewerState='completed';
      } else {
        if(existing.text && (!item.text || existing.text.startsWith(item.text)))merged.text=existing.text;
        if(existing.aggregatedOutput && (!item.aggregatedOutput || existing.aggregatedOutput.startsWith(item.aggregatedOutput)))merged.aggregatedOutput=existing.aggregatedOutput;
        if(merged.type==='reasoning') {
          const summary=mergeTextList(existing.summary,item.summary);
          if(summary)merged.summary=summary;
          const content=mergeTextList(existing.content,item.content);
          if(content)(merged as Obj).content=content;
        }
      }
      items[index]=merged;
    }
    // The first user item is the turn's input, even if its notification arrives late.
    else if(item.type==='userMessage' && !items.some(i=>i.type==='userMessage'))items.unshift(item);
    else items.push(item);
  }
  return items;
}
// One reducer is shared by live state and reconnect snapshots.
export function reduceNotice(thread: Thread, n: Notice): void {
  const p = n.params;
  if (p.threadId !== thread.id) return;
  if (n.method === 'viewer/executionState') {
    thread.executionUncertain = p.uncertain === true;
    thread.runtimeError = typeof p.error === 'string' ? p.error : undefined;
    if (thread.executionUncertain) {
      thread.status = { type: 'systemError' };
      for (const turn of thread.turns || []) if (turn.status === 'inProgress') {
        turn.status = 'failed';
        turn.error = { message: thread.runtimeError || '执行连接已断开，结果未知' };
      }
    }
  }
  if (n.method === 'thread/goal/updated' || n.method === 'thread/goal/cleared') {
    try {
      let goal = n.method === 'thread/goal/cleared' || p.goal === null ? null : object(p.goal);
      if (goal && thread.hybrid && goal.threadId === thread.hybrid.activeSessionId) goal = { ...goal, threadId: thread.id };
      thread.goal = goalFrom(goal, thread.id);
      delete thread.goalError;
    } catch (error) {
      thread.goalError = 'Goal 状态待同步：' + (error instanceof Error ? error.message : String(error));
    }
  }
  if (n.method === 'thread/tokenUsage/updated') thread.tokenUsage = object(p.tokenUsage) as TokenUsage;
  if (n.method === 'thread/status/changed') thread.status = object(p.status) as Thread['status'];
  if(n.method==='thread/settings/updated') {
    const s=object(p.threadSettings);
    thread.settings={...thread.settings,model:string(s.model),effort:typeof s.effort==='string'?s.effort:null,mode:modeFromCollaboration(s.collaborationMode,thread.settings?.mode),...(s.serviceTier===null || typeof s.serviceTier==='string'?{serviceTier:s.serviceTier}:{})};
    if(s.approvalsReviewer==='user' || s.approvalsReviewer==='auto_review')thread.approvalsReviewer=s.approvalsReviewer;
  }
  if (n.method === 'thread/name/updated' && (typeof p.threadName === 'string' || p.threadName === null)) thread.name = p.threadName;
  if (n.method === 'viewer/threadPreview' && typeof p.preview === 'string' && !thread.preview) thread.preview = p.preview;
  if (n.method === 'error' && p.willRetry === true) {
    const turn=thread.turns?.find(t=>t.id===p.turnId && t.status==='inProgress');
    if(turn)turn.retryMessage=String(object(p.error||{}).message||'正在重试');
  }
  if (n.method === 'turn/started' || n.method === 'turn/completed') {
    const incoming = object(p.turn) as Turn;
    const mode = n.method === 'turn/started' ? 'running' : incoming.status === 'completed' ? 'completed' : 'ended';
    thread.turns ??= [];
    const previous = thread.turns.find(t => t.id === incoming.id);
    if (previous && previous.status !== 'inProgress' && n.method === 'turn/started') {
      previous.items=mergeItems(previous.items,incoming.items||[],'running');return;
    }
    if (previous) Object.assign(previous, incoming, { items:mergeItems(previous.items,incoming.items||[],mode) });
    else thread.turns.push({ ...incoming, items: incoming.items || [] });
    if(previous && n.method==='turn/completed')delete previous.retryMessage;
    thread.status = { type: n.method === 'turn/started' ? 'active' : 'idle' };
    thread.updatedAt = Date.now() / 1000;
  }
  if (!n.method.startsWith('item/')) return;
  let turn = thread.turns?.find(t => t.id === p.turnId);
  if (!turn) {
    if(typeof p.turnId!=='string')return;
    // Item notifications can precede turn/started or its RPC response.
    turn={id:p.turnId,status:'inProgress',items:[]};(thread.turns??=[]).push(turn);
  }
  if (n.method === 'item/started' || n.method === 'item/completed') {
    const mode = n.method === 'item/started' ? 'running' : 'completed';
    const item = { ...object(p.item), viewerState: mode } as Item;
    if(item.type!=='userMessage')delete turn.retryMessage;
    if(n.method==='item/started') item.startedAt=Date.now();
    turn.items=mergeItems(turn.items,[item],mode);
  } else if (n.method === 'item/reasoning/summaryPartAdded') {
    const index = parseSummaryIndex(p.summaryIndex);
    if (index === undefined) return;
    let item = turn.items.find(i => i.id === p.itemId);
    if (!item && typeof p.itemId === 'string') {
      item = { id: p.itemId, type: 'reasoning', summary: [], viewerState: 'running' };
      turn.items.push(item);
    }
    if (!item || item.viewerState === 'completed') return;
    delete turn.retryMessage;
    const summary = item.summary ? item.summary.slice() : [];
    if (typeof summary[index] !== 'string') summary[index] = '';
    turn.items[turn.items.findIndex(i => i.id === item!.id)] = { ...item, summary };
  } else if (typeof p.delta === 'string') {
    const summaryIdx = n.method === 'item/reasoning/summaryTextDelta' ? parseSummaryIndex(p.summaryIndex) : undefined;
    if (n.method === 'item/reasoning/summaryTextDelta' && summaryIdx === undefined) return;
    let item = turn.items.find(i => i.id === p.itemId);
    if (!item && ['item/agentMessage/delta','item/plan/delta'].includes(n.method)) {
      item = { id: string(p.itemId), type: n.method==='item/plan/delta'?'plan':'agentMessage', text: '' };
      turn.items.push(item);
    } else if (!item && n.method === 'item/reasoning/summaryTextDelta' && typeof p.itemId === 'string') {
      item = { id: p.itemId, type: 'reasoning', summary: [], viewerState: 'running' };
      turn.items.push(item);
    }
    if (!item || item.viewerState === 'completed') return;
    delete turn.retryMessage;
    // Stable identities let displays reuse unchanged history without serializing it.
    item = { ...item, ...(item.summary ? { summary: item.summary.slice() } : {}) };
    turn.items[turn.items.findIndex(i => i.id === item!.id)] = item;
    if (['item/agentMessage/delta','item/plan/delta'].includes(n.method)) item.text = (item.text || '') + p.delta;
    if (summaryIdx !== undefined) {
      item.summary ??= [];
      item.summary[summaryIdx] = (typeof item.summary[summaryIdx] === 'string' ? item.summary[summaryIdx] : '') + p.delta;
    }
    if (n.method === 'item/commandExecution/outputDelta') {
      // ponytail: bound display output; full command logs remain in Codex history.
      item.aggregatedOutput = ((item.aggregatedOutput || '') + p.delta).slice(-100_000);
    }
  }
}
