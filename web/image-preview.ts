export type ImageAsset = { threadId: string; path: string; src: string; name: string; crossOrigin?: 'anonymous' };

export function imageFilename(path: string): string {
  return path.split(/[\\/]/).at(-1) || '图片';
}
