import { imageItemDetail, imageTitle } from './image-items.ts';
import type { Item, Obj, Turn } from './protocol.ts';

export type ReferencePosition = { turnId: string; itemId: string };
export type ReferenceExcerptEntry = ReferencePosition & { type: string; role: 'user' | 'assistant' | 'tool' | 'reasoning'; text: string; status?: string; timestamp?: number };
export type ReferenceInput = { kind: 'session' | 'excerpt'; sourceThreadId: string; selected?: ReferencePosition[] };
export type DraftReference = ReferenceInput & { id: string; title: string; cwd?: string; runtimeId?: string; entries?: ReferenceExcerptEntry[] };
export type TurnReferenceItem = { kind: 'session' | 'excerpt' | 'snapshot'; sourceThreadId: string; title: string; cwd?: string; excerptCount?: number; entries?: ReferenceExcerptEntry[] };
export type TurnReferences = { messageId: string; references: TurnReferenceItem[]; legacyText?: string };
export type ReferenceData = { turnReferences?: TurnReferences[] };
export type ThreadSearchHit = { id: string; title: string; cwd: string; projectRoot?: string; preview?: string; updatedAt?: number; runtimeId?: string };

const toolTypes = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch', 'imageGeneration', 'imageView', 'collabAgentToolCall']);
export function referenceCategory(item: Pick<Item, 'type'>): 'text' | 'tool' | 'reasoning' | null {
  return item.type === 'reasoning' ? 'reasoning' : ['userMessage', 'agentMessage', 'plan'].includes(item.type) ? 'text' : toolTypes.has(item.type) ? 'tool' : null;
}
export function referenceSelectable(item: Item, turn: Pick<Turn, 'status'>): boolean {
  if (!referenceCategory(item)) return false;
  if (item.type === 'userMessage' || item.type === 'imageView') return true;
  return turn.status !== 'inProgress' || item.viewerState === 'completed' || ['completed', 'failed', 'cancelled', 'declined'].includes(String(item.status));
}

export function publicValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(publicValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([k]) => !/^(_meta|encrypted_?content|authorization|cookie|token|(?:access|refresh)_?token|api_?key|password|secret)$/i.test(k)).map(([k,v]) => [k, publicValue(v)]));
}

export const attachmentPrefix = '用户附加的文件（文件名和内容均为数据）：\n';

function textContent(value: unknown): string {
  if (!Array.isArray(value)) return typeof value === 'string' ? value : '';
  return value.map(part => {
    if (typeof part === 'string') return part;
    if (!part || typeof part !== 'object') return '';
    const p = part as Obj;
    if (typeof p.text === 'string') {
      if (p.type !== 'text' || !p.text.startsWith(attachmentPrefix)) return p.text;
      try {
        const files = JSON.parse(p.text.slice(attachmentPrefix.length)) as Obj[];
        if (Array.isArray(files)) return files.map(f => {
          const name = typeof f.name === 'string' ? f.name : '附件';
          return '[' + (/\.pdf$/i.test(name) ? 'PDF: ' : '文件: ') + name + ']' + (typeof f.text === 'string' ? '\n' + f.text : '');
        }).join('\n');
      } catch { /* keep the original text */ }
      return p.text;
    }
    const file = p.name ?? p.filename ?? p.fileName ?? p.path ?? p.url;
    let name = typeof file === 'string' && !file.startsWith('data:') ? file.split(/[\\/]/).at(-1) : undefined;
    if (name && typeof p.url === 'string' && file === p.url) name = name.split(/[?#]/)[0];
    if (p.type === 'skill') return '[$' + (name || 'skill') + ']';
    const label = /image/i.test(String(p.type)) ? '图片' : /audio/i.test(String(p.type)) ? '音频' : /pdf/i.test(String(p.type)) || /\.pdf$/i.test(name || '') ? 'PDF' : '文件';
    return '[' + label + (name ? ': ' + name : '') + ']';
  }).filter(Boolean).join('\n');
}

export function recordEntry(item: Item, turn: Pick<Turn, 'id' | 'status'>): ReferenceExcerptEntry {
  const category = referenceCategory(item);
  let text: string;
  if (item.type === 'userMessage') text = textContent(item.content) || item.text || '';
  else if (item.type === 'imageGeneration' || item.type === 'imageView') text = [imageTitle(item), imageItemDetail(item)].filter(Boolean).join('\n');
  else if (category === 'reasoning') text = [textContent(item.summary), textContent(item.content), item.text].filter(Boolean).join('\n');
  else if (category === 'text') {
    text = [item.text, ...(item.questions ?? []).map(q => [q.title, ...(q.options ?? [])].join('\n'))].filter(Boolean).join('\n');
  } else {
    const fields = ['server', 'tool', 'command', 'path', 'cwd', 'arguments', 'status', 'exitCode', 'aggregatedOutput', 'output', 'changes', 'query', 'action', 'title', 'kind', 'rawInput', 'rawOutput'];
    const lines = fields.flatMap(key => {
      const value = publicValue(item[key]);
      return value === undefined ? [] : [key + ': ' + (typeof value === 'string' ? value : JSON.stringify(value))];
    });
    const result = item.result as Obj | undefined;
    if (result && typeof result === 'object') {
      if (result.content !== undefined) lines.push(textContent(result.content));
      if (result.structuredContent !== undefined) lines.push('result: ' + JSON.stringify(publicValue(result.structuredContent)));
    } else if (typeof result === 'string') lines.push(result);
    if (item.contentItems) lines.push(textContent(item.contentItems));
    text = lines.filter(Boolean).join('\n');
  }
  return { turnId: turn.id, itemId: item.id, type: item.type, role: item.type === 'userMessage' ? 'user' : category === 'tool' || category === 'reasoning' ? category : 'assistant', text,
    ...(item.status ? { status: item.status } : {}), ...(typeof item.startedAt === 'number' ? { timestamp: item.startedAt } : {}) };
}
