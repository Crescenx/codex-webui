export type FolderEnv = 'wsl' | 'windows';
export const isWindowsMountPath = (p: string) => /^\/mnt\/[a-z](?:\/|$)/i.test(p);
export const folderEnv = (p: string): FolderEnv => isWindowsMountPath(p) ? 'windows' : 'wsl';
const stripTrailing = (p: string) => p.replace(/\/+$/, '') || '/';
export function toWindowsDisplayPath(p: string): string {
  return isWindowsMountPath(p) ? p[5].toUpperCase() + ':\\' + p.slice(7).replaceAll('/', '\\') : p;
}
export function folderName(p: string): string {
  const clean = stripTrailing(p);
  return /^\/mnt\/[a-z]$/i.test(clean) ? toWindowsDisplayPath(clean) : clean.slice(clean.lastIndexOf('/') + 1) || '/';
}
export function shortenWslPath(p: string, home?: string | null): string {
  if (p === home) return '~';
  return home && p.startsWith(home + '/') ? '~' + p.slice(home.length) : p;
}
export function inferHomeDir(roots: readonly string[]): string | null {
  const homes = new Set(roots.map(r => r.match(/^\/home\/([^/]+)(?:\/|$)/)?.[1]).filter(Boolean));
  return homes.size === 1 ? '/home/' + [...homes][0] : null;
}
export function isInsideRoot(root: string, target: string): boolean {
  if (!root || !target) return false;
  root = stripTrailing(root); target = stripTrailing(target);
  return root === target || target.startsWith(root === '/' ? '/' : root + '/');
}
export const isAuthorizedPath = (target: string, roots: readonly string[]) => roots.some(root => isInsideRoot(root, target));
export function virtualChildrenForAncestor(dir: string, roots: readonly string[]): string[] {
  const parent = stripTrailing(dir), prefix = parent === '/' ? '/' : parent + '/';
  const children = new Set<string>();
  for (const root of roots) {
    if (!root.startsWith(prefix)) continue;
    const next = root.slice(prefix.length).split('/', 1)[0];
    if (next) children.add(prefix + next);
  }
  return [...children].sort();
}
export type NormalizedInput = { normalized: string; envHint: FolderEnv | null; trailingSlash: boolean; windowsSyntax: boolean; needsServerResolve: boolean; isAbsolute: boolean };
export function normalizeTypedPath(raw: string, home?: string | null): NormalizedInput {
  const value = raw.trimStart();
  const result: NormalizedInput = { normalized: value, envHint: null, trailingSlash: /[\\/]$/.test(value), windowsSyntax: false, needsServerResolve: false, isAbsolute: true };
  const unc = value.match(/^\\\\(?:wsl\.localhost|wsl\$)\\[^\\/]+(?:[\\/](.*))?$/i);
  if (unc) return { ...result, normalized: ('/' + (unc[1] || '').replaceAll('\\', '/')).replace(/\/+/g, '/'), envHint: 'wsl' };
  if (value.startsWith('\\\\')) return { ...result, normalized: value.trim(), envHint: 'windows', windowsSyntax: true, needsServerResolve: true };
  const drive = value.match(/^([a-z]):(?:[\\/](.*))?$/i);
  if (drive) {
    const rest = (drive[2] || '').replaceAll('\\', '/').replace(/\/+/g, '/').replace(/^\//, '');
    return { ...result, normalized: '/mnt/' + drive[1].toLowerCase() + (rest ? '/' + rest : ''), envHint: 'windows', windowsSyntax: true };
  }
  if (value === '~' || value.startsWith('~/')) return { ...result, normalized: home ? home + value.slice(1) : value, envHint: 'wsl', needsServerResolve: !home };
  if (value.startsWith('/')) {
    const normalized = value.replace(/\/+/g, '/');
    return { ...result, normalized, trailingSlash: normalized.endsWith('/'), envHint: /^\/mnt(?:\/|$)/i.test(normalized) ? 'windows' : 'wsl' };
  }
  return { ...result, isAbsolute: false };
}
export type ParsedCompletion = { mode: 'filter' | 'path'; baseDir: string | null; prefix: string; exactDir: string | null; envHint: FolderEnv | null; windowsSyntax: boolean; needsServerResolve: boolean };
export function parseInputForCompletion(raw: string, currentDir: string | null, home?: string | null): ParsedCompletion {
  const { normalized, envHint, windowsSyntax, needsServerResolve, isAbsolute, trailingSlash } = normalizeTypedPath(raw, home);
  const syntax = { envHint, windowsSyntax, needsServerResolve };
  if (!isAbsolute) return { ...syntax, mode: 'filter', baseDir: currentDir, prefix: raw.trim(), exactDir: currentDir };
  if (normalized === '/' || trailingSlash || normalized === currentDir) {
    const dir = stripTrailing(normalized);
    return { ...syntax, mode: 'path', baseDir: dir, prefix: '', exactDir: dir };
  }
  const idx = normalized.lastIndexOf('/');
  return { ...syntax, mode: 'path', baseDir: idx > 0 ? normalized.slice(0, idx) : '/', prefix: normalized.slice(idx + 1), exactDir: normalized };
}
export function filterCandidates(paths: readonly string[], prefix: string): string[] {
  const needle = prefix.toLowerCase();
  const items = paths.map(path => ({ path, name: folderName(path).toLowerCase() }));
  return items.filter(item => item.name.includes(needle))
    .sort((a, b) => Number(b.name.startsWith(needle)) - Number(a.name.startsWith(needle)) || a.name.localeCompare(b.name))
    .map(item => item.path);
}
export function computeTabCompletion({ candidates, highlightedIndex, highlightExplicit, prefix, windowsSyntax, env }: {
  candidates: readonly string[]; highlightedIndex: number; highlightExplicit: boolean; prefix: string; windowsSyntax: boolean; env: FolderEnv;
}): { nextInput: string; enteredDir: string | null } | null {
  if (!candidates.length) return null;
  const chosen = candidates[Math.max(0, Math.min(highlightedIndex, candidates.length - 1))];
  const format = (path: string) => windowsSyntax ? toWindowsDisplayPath(path) : path;
  if (!highlightExplicit && candidates.length > 1) {
    const first = folderName(candidates[0]);
    const fold = (s: string) => env === 'windows' ? s.toLowerCase() : s;
    let length = first.length;
    for (const path of candidates.slice(1)) {
      const name = fold(folderName(path)), initial = fold(first);
      let n = 0;
      while (n < length && n < name.length && name[n] === initial[n]) n++;
      length = n;
    }
    if (length > prefix.length) {
      const parent = candidates[0].slice(0, candidates[0].lastIndexOf('/') + 1);
      return { nextInput: format(parent + first.slice(0, length)), enteredDir: null };
    }
  }
  const sep = windowsSyntax && isWindowsMountPath(chosen) ? '\\' : '/';
  const display = format(chosen);
  return { nextInput: display.endsWith(sep) ? display : display + sep, enteredDir: chosen };
}
export type BreadcrumbItem = { label: string; path: string; title: string; authorized: boolean };
export function buildBreadcrumbs(dir: string | null, roots: readonly string[], home?: string | null): BreadcrumbItem[] {
  if (!dir) return [];
  const windows = isWindowsMountPath(dir);
  let path = windows ? dir.slice(0, 6) : dir === '/mnt' ? dir : home && isInsideRoot(home, dir) ? home : '/';
  const item = (label: string) => ({ label, path, title: windows ? toWindowsDisplayPath(path) : path, authorized: isAuthorizedPath(path, roots) });
  const items = [item(windows ? toWindowsDisplayPath(path) : path === '/mnt' ? 'Windows' : path === home ? '~' : '/')];
  for (const segment of dir.slice(path.length).split('/').filter(Boolean)) {
    path = (path === '/' ? '' : path) + '/' + segment;
    items.push(item(segment));
  }
  return items;
}
export function recentDirectories<T extends { cwd: string; projectRoot?: string; updatedAt?: number }>(threads: readonly T[], activityAt: (t: T) => number,
  roots: readonly string[], env: FolderEnv, limit = 6): string[] {
  if (limit <= 0) return [];
  const paths = new Set<string>();
  const time = (t: T) => activityAt(t) || t.updatedAt || 0;
  for (const t of [...threads].sort((a, b) => time(b) - time(a))) {
    for (const path of [t.projectRoot, t.cwd]) {
      if (path && folderEnv(path) === env && isAuthorizedPath(path, roots)) paths.add(path);
      if (paths.size >= limit) return [...paths];
    }
  }
  return [...paths];
}
