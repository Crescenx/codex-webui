import { readFile, mkdir, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { HttpError } from './security.ts';

export type DefaultModelPolicy = { followOfficialDefault: boolean };

export async function readDefaultModelPolicy(dataDir: string): Promise<DefaultModelPolicy> {
  try {
    const parsed = JSON.parse(await readFile(path.join(dataDir, 'default-model-policy.json'), 'utf8'));
    if (typeof parsed.followOfficialDefault !== 'boolean') throw new Error('无效默认模型策略');
    return { followOfficialDefault: parsed.followOfficialDefault };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { followOfficialDefault: true };
    throw error;
  }
}

export async function saveDefaultModelPolicy(dataDir: string, patch: { followOfficialDefault?: unknown }): Promise<DefaultModelPolicy> {
  if (typeof patch.followOfficialDefault !== 'boolean') throw new HttpError(400, 'followOfficialDefault 须为布尔值');
  const saved: DefaultModelPolicy = { followOfficialDefault: patch.followOfficialDefault };
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const file = path.join(dataDir, 'default-model-policy.json'), tmp = file + '.' + crypto.randomUUID() + '.tmp';
  await writeFile(tmp, JSON.stringify(saved) + '\n', { mode: 0o600 });
  await rename(tmp, file);
  return saved;
}
