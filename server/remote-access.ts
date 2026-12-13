import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { normalizeNodeOrigin } from '../shared/hosts.ts';

export type RemoteAccessConfig = { allowedTailscaleUsers: string[]; allowedOrigins: string[] };

export function normalizeRemoteAccess(value: unknown): RemoteAccessConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid remote-access.json');
  for (const [key, entries] of Object.entries(value)) {
    if (!['allowedTailscaleUsers', 'allowedOrigins'].includes(key) || !Array.isArray(entries)) {
      throw Error('Invalid remote-access.json: ' + key);
    }
  }
  const { allowedTailscaleUsers = [], allowedOrigins = [] } = value as Partial<RemoteAccessConfig>;
  const users = Array.from(allowedTailscaleUsers, user => {
    if (typeof user !== 'string' || !user || user !== user.trim() || /[\x00-\x1f\x7f]/.test(user)) {
      throw Error('Invalid Tailscale user');
    }
    return user;
  });
  const origins = Array.from(allowedOrigins, entry => {
    const origin = normalizeNodeOrigin(entry);
    // URL parsing can erase an empty query, fragment, or dot-segment path.
    const address = entry.trim();
    if (origin.includes('*') || !/^https:\/\/[^/\\?#@*\s]+\/?$/i.test(address) && !/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/?$/i.test(address)) {
      throw Error('Invalid remote access origin');
    }
    return origin;
  });
  return { allowedTailscaleUsers: [...new Set(users)], allowedOrigins: [...new Set(origins)] };
}

export async function loadRemoteAccess(dataDir: string, override?: RemoteAccessConfig): Promise<RemoteAccessConfig> {
  if (override !== undefined) return normalizeRemoteAccess(override);
  try {
    return normalizeRemoteAccess(JSON.parse(await readFile(path.join(dataDir, 'remote-access.json'), 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { allowedTailscaleUsers: [], allowedOrigins: [] };
  }
}

export type DownloadTicketPayload = { kind: 'file'; threadId: string; target: string; imageOnly?: boolean } | { kind: 'attachment'; attachmentId: string };

export class DownloadTickets {
  private entries = new Map<string, { payload: DownloadTicketPayload; expiresAt: number }>();
  private maxEntries: number;
  private ttlMs: number;

  constructor(maxEntries = 256, ttlMs = 60_000) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new RangeError('Invalid download ticket capacity');
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
  }

  issue(payload: DownloadTicketPayload, now = Date.now()): { ticket: string; expiresAt: number } {
    for (const [ticket, entry] of this.entries) if (entry.expiresAt <= now) this.entries.delete(ticket);
    while (this.entries.size >= this.maxEntries) this.entries.delete(this.entries.keys().next().value!);
    const ticket = randomBytes(32).toString('base64url'), expiresAt = now + this.ttlMs;
    this.entries.set(ticket, { payload, expiresAt });
    return { ticket, expiresAt };
  }

  consume(ticket: string, now = Date.now()): DownloadTicketPayload | undefined {
    if (!/^[A-Za-z0-9_-]{43}$/.test(ticket)) return;
    const entry = this.entries.get(ticket);
    if (!entry) return;
    this.entries.delete(ticket);
    if (entry.expiresAt > now) return entry.payload;
  }

  clear(): void {
    this.entries.clear();
  }
}
