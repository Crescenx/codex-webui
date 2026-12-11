import type { Item } from './protocol.ts';

export function imageInputs(item: Item): string[] {
  return Array.isArray(item.inputImages) ? item.inputImages.flatMap(input =>
    typeof input?.path === 'string' && input.path ? [input.path] : []) : [];
}

export function imageTitle(item: Item): string {
  return item.type === 'imageView' ? '查看图片' : imageInputs(item).length ? '编辑图片' : '生成图片';
}

export function imageError(item: Item): string {
  for (const value of [item.error, item.failure, item.result]) {
    if (typeof value === 'string' && value.trim()) return value;
    if (value && typeof value === 'object') {
      for (const key of ['message', 'error', 'reason'] as const) {
        const detail = (value as Record<string, unknown>)[key];
        if (typeof detail === 'string' && detail.trim()) return detail;
      }
    }
  }
  return '';
}

export function imageItemDetail(item: Item): string {
  const fields = item.type === 'imageView' ? [item.path] : [
    item.imageName, item.savedPath, item.model, item.aspectRatio, item.prompt, item.revisedPrompt,
    ...imageInputs(item), ...(item.status === 'failed' || item.status === 'cancelled' ? [imageError(item)] : []),
  ];
  return [...new Set(fields.filter((value): value is string => typeof value === 'string' && !!value))].join('\n');
}
