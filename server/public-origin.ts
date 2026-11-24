import { readFile } from 'node:fs/promises';
import path from 'node:path';

export function normalizePublicOrigin(value: unknown): string {
  const invalid = () => Error('Invalid --public-origin: expected an HTTPS origin');
  if (typeof value !== 'string') throw invalid();
  let url: URL;
  try { url = new URL(value); } catch { throw invalid(); }
  if (url.protocol !== 'https:' || url.username || url.password || url.href !== url.origin + '/') throw invalid();
  return url.origin;
}

export async function loadPublicOrigin(dataDir: string, override?: string): Promise<string | undefined> {
  if (override !== undefined) return normalizePublicOrigin(override);
  let value: unknown;
  try { value = JSON.parse(await readFile(path.join(dataDir, 'public-origin.json'), 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => key !== 'publicOrigin')) throw Error('Invalid public-origin.json');
  return normalizePublicOrigin((value as { publicOrigin?: unknown }).publicOrigin);
}
