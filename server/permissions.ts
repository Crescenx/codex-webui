import { readFile, mkdir, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { HttpError } from './security.ts';

export type PermissionMode = 'auto' | 'manual' | 'bypass';
export type NetworkAccessMode = boolean | null;
export type ThreadPermissionsRecord = { mode: PermissionMode | null; networkAccess: NetworkAccessMode };
export type DefaultPermissionsRecord = { mode: 'auto' | 'manual'; networkAccess: boolean };

export function permissionMode(value: unknown): PermissionMode | null {
  if (value === null || value === 'auto' || value === 'manual' || value === 'bypass') return value;
  throw new HttpError(400, '审批模式须为 auto、manual、bypass 或 null（跟随配置）');
}
export function networkAccessMode(value: unknown): NetworkAccessMode {
  if (value === null || typeof value === 'boolean') return value;
  throw new HttpError(400, '沙盒联网须为 true、false 或 null（跟随默认）');
}
export function defaultNetworkAccessMode(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  throw new HttpError(400, '默认沙盒联网须为布尔值');
}
export async function readThreadPermissions(dataDir: string, id: string, legacyId?: string): Promise<ThreadPermissionsRecord> {
  try {
    const parsed = JSON.parse(await readFile(path.join(dataDir, 'thread-permissions', encodeURIComponent(id) + '.json'), 'utf8'));
    return { mode: 'mode' in parsed ? permissionMode(parsed.mode) : null, networkAccess: 'networkAccess' in parsed ? networkAccessMode(parsed.networkAccess) : null };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return legacyId && legacyId !== id ? readThreadPermissions(dataDir, legacyId) : { mode: null, networkAccess: null };
    throw error;
  }
}
export async function saveThreadPermissions(dataDir: string, id: string, patch: { mode?: PermissionMode | null; networkAccess?: NetworkAccessMode }): Promise<ThreadPermissionsRecord> {
  const saved = await readThreadPermissions(dataDir, id);
  if ('mode' in patch) saved.mode = permissionMode(patch.mode);
  if ('networkAccess' in patch) saved.networkAccess = networkAccessMode(patch.networkAccess);
  const dir = path.join(dataDir, 'thread-permissions');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, encodeURIComponent(id) + '.json'), tmp = file + '.' + crypto.randomUUID() + '.tmp';
  await writeFile(tmp, JSON.stringify(saved) + '\n', { mode: 0o600 });
  await rename(tmp, file);
  return saved;
}
export async function savePermissionMode(dataDir: string, id: string, mode: PermissionMode | null) {
  await saveThreadPermissions(dataDir, id, { mode });
}
export function permissionPolicy(mode: PermissionMode | null, cwd: string, networkAccess = true) {
  return mode === 'bypass'
    ? { approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } }
    : { approvalPolicy: 'on-request', sandboxPolicy: { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: Boolean(networkAccess), excludeTmpdirEnvVar: true, excludeSlashTmp: true } };
}
export async function readDefaultPermissions(dataDir: string): Promise<DefaultPermissionsRecord> {
  try {
    const parsed = JSON.parse(await readFile(path.join(dataDir, 'default-permissions.json'), 'utf8'));
    if (parsed.mode !== 'auto' && parsed.mode !== 'manual') throw new Error('无效默认审批配置');
    return { mode: parsed.mode, networkAccess: 'networkAccess' in parsed ? defaultNetworkAccessMode(parsed.networkAccess) : true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { mode: 'auto', networkAccess: true };
    throw error;
  }
}
export async function saveDefaultPermissions(dataDir: string, patch: { mode?: unknown; networkAccess?: unknown }): Promise<DefaultPermissionsRecord> {
  if (!('mode' in patch) && !('networkAccess' in patch)) throw new HttpError(400, '须提供 mode 或 networkAccess');
  const saved = await readDefaultPermissions(dataDir);
  if ('mode' in patch) {
    if (patch.mode !== 'auto' && patch.mode !== 'manual') throw new HttpError(400, '默认审批须为 auto 或 manual');
    saved.mode = patch.mode;
  }
  if ('networkAccess' in patch) saved.networkAccess = defaultNetworkAccessMode(patch.networkAccess);
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const file = path.join(dataDir, 'default-permissions.json'), tmp = file + '.' + crypto.randomUUID() + '.tmp';
  await writeFile(tmp, JSON.stringify(saved) + '\n', { mode: 0o600 });
  await rename(tmp, file);
  return saved;
}
export async function effectivePermissions(dataDir: string, id: string, legacyId?: string): Promise<{ mode: PermissionMode; networkAccess: boolean }> {
  const thread = await readThreadPermissions(dataDir, id, legacyId), defaults = await readDefaultPermissions(dataDir);
  const mode = thread.mode ?? defaults.mode;
  return { mode, networkAccess: mode === 'bypass' ? true : (thread.networkAccess ?? defaults.networkAccess) };
}
export async function effectivePermissionMode(dataDir: string, id: string, legacyId?: string) {
  return (await effectivePermissions(dataDir, id, legacyId)).mode;
}
