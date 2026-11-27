import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isHubMode, viewerModeMarker, type ModeOption } from '../shared/protocol.ts';
import { HttpError } from './security.ts';

export const DEFAULT_COMMANDER_PROMPT_FILE = fileURLToPath(new URL('./commander.md', import.meta.url));
export const DEFAULT_JUDGE_PROMPT_FILE = fileURLToPath(new URL('./judge.md', import.meta.url));

const builtins = [
  { mode: 'commander', name: 'Commander', label: 'Commander · 指挥', hub: true, envVar: 'VIEWER_COMMANDER_PROMPT_FILE', legacyFile: 'commander.md', defaultFile: DEFAULT_COMMANDER_PROMPT_FILE },
  { mode: 'judge', name: 'Judge', label: 'Judge · 评委', hub: true, envVar: 'VIEWER_JUDGE_PROMPT_FILE', legacyFile: 'judge.md', defaultFile: DEFAULT_JUDGE_PROMPT_FILE },
];

function onMissing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== 'ENOENT') throw error;
}

function customModeTitle(mode: string, content: string): { name: string; label: string } {
  const lines = content.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const heading = lines[0]?.startsWith('<!-- viewer-mode:') && lines[0].endsWith(' -->') ? lines[1] : lines[0];
  const title = /^#\s+(.+)$/.exec(heading || '')?.[1].replace(/^Collaboration Mode:\s*/i, '').trim()
    || mode.charAt(0).toUpperCase() + mode.slice(1);
  return { name: title, label: title };
}

export async function listHubModes(dataDir: string): Promise<ModeOption[]> {
  const modes: ModeOption[] = builtins.map(({ mode, name, label, hub }) => ({ mode, name, label, hub }));
  const dir = path.join(dataDir, 'modes');
  const files = await readdir(dir).catch(onMissing);
  for (const file of (files ?? []).sort()) {
    if (!file.endsWith('.md')) continue;
    const mode = file.slice(0, -3);
    if (!isHubMode(mode) || builtins.some(builtin => builtin.mode === mode)) continue;
    const candidate = path.join(dir, file);
    if (!(await stat(candidate).catch(onMissing))?.isFile()) continue;
    const body = await readFile(candidate, 'utf8').catch(onMissing);
    if (body?.trim()) modes.push({ mode, ...customModeTitle(mode, body), hub: true });
  }
  return modes;
}

export async function readHubModeInstructions(dataDir: string, mode: string): Promise<string> {
  if (!isHubMode(mode)) throw new HttpError(400, '无效协作模式');
  const builtin = builtins.find(entry => entry.mode === mode);
  const override = builtin && process.env[builtin.envVar]?.trim();
  let content = override
    ? await readFile(override, 'utf8')
    : await readFile(path.join(dataDir, 'modes', `${mode}.md`), 'utf8').catch(onMissing);
  if (content === undefined) {
    if (!builtin) throw new HttpError(400, '所选协作模式不存在');
    content = await readFile(path.join(dataDir, builtin.legacyFile), 'utf8').catch(onMissing)
      ?? await readFile(builtin.defaultFile, 'utf8');
  }
  const body = content.trim();
  if (!body) throw new HttpError(500, `${mode} 模式提示词文件为空`);
  const marker = viewerModeMarker(mode);
  return body.startsWith(marker) ? body : `${marker}\n${body}`;
}
