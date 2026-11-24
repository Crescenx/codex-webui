import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMANDER_MARKER } from '../shared/protocol.ts';
import { HttpError } from './security.ts';

export const DEFAULT_COMMANDER_PROMPT_FILE = fileURLToPath(new URL('./commander.md', import.meta.url));

async function readPromptFile(dataDir: string): Promise<string> {
  const envFile = process.env.VIEWER_COMMANDER_PROMPT_FILE?.trim();
  if (envFile) return readFile(envFile, 'utf8');
  try {
    return await readFile(path.join(dataDir, 'commander.md'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return readFile(DEFAULT_COMMANDER_PROMPT_FILE, 'utf8');
  }
}

export async function readCommanderInstructions(dataDir: string): Promise<string> {
  const body = (await readPromptFile(dataDir)).trim();
  if (!body) throw new HttpError(500, 'Commander 提示词文件为空');
  return body.startsWith(COMMANDER_MARKER) ? body : `${COMMANDER_MARKER}\n${body}`;
}
