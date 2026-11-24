import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '../web/api.ts';
import { hostRoute, hostStorage } from '../web/fleet.ts';
import { renderMarkdown } from '../web/markdown.ts';

test('host clients scope HTTP, attachments and SSE without changing native thread IDs', async t => {
  const requests: string[] = [], streams: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => { requests.push(String(url)); return Response.json({ ok: true }); });
  const original = Object.getOwnPropertyDescriptor(globalThis, 'EventSource');
  class Events { onopen = null; onerror = null; constructor(url: string) { streams.push(url); } addEventListener() {} close() {} }
  Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: Events });
  const a = createClient('/api'), b = createClient('/api/hosts/host-b');
  try {
    await a.request('/threads/same/open', {}); await b.request('/threads/same/open', {});
    await b.upload(new File(['text'], 'note.txt'));
    a.subscribe(() => {}, () => {}, () => {}); b.subscribe(() => {}, () => {}, () => {});
    assert.deepEqual(requests, ['/api/threads/same/open', '/api/hosts/host-b/threads/same/open', '/api/hosts/host-b/attachments?name=note.txt']);
    assert.deepEqual(streams, ['/api/events', '/api/hosts/host-b/events']);
    assert.equal(b.url?.('/attachments/id'), '/api/hosts/host-b/attachments/id');
  } finally { a.dispose(); b.dispose(); if (original) Object.defineProperty(globalThis, 'EventSource', original); else delete (globalThis as { EventSource?: unknown }).EventSource; }
});

test('host routes and storage distinguish identical projects, native IDs and drafts', () => {
  const saved = new Map<string, string>();
  const storage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => { saved.set(key, value); }, removeItem: (key: string) => { saved.delete(key); } };
  const a = hostStorage(storage, 'a'), b = hostStorage(storage, 'b');
  a.setItem('viewer-draft:same', 'A draft'); b.setItem('viewer-draft:same', 'B draft');
  assert.equal(a.getItem('viewer-draft:same'), 'A draft'); assert.equal(b.getItem('viewer-draft:same'), 'B draft');
  a.removeItem('viewer-draft:same'); assert.equal(b.getItem('viewer-draft:same'), 'B draft');
  assert.deepEqual(hostRoute('#same', 'a'), { hostId: 'a', threadId: 'same' });
  assert.deepEqual(hostRoute('#b/agy%3Asame', 'a'), { hostId: 'b', threadId: 'agy:same' });
  assert.deepEqual(hostRoute('#b/%invalid', 'a'), { hostId: 'a', threadId: '' });
});

test('Markdown image URLs and caches preserve the owning host', () => {
  const cache = new Map<string, string>(), source = '![figure](result.png)';
  const local = renderMarkdown(source, 'same', cache);
  const remote = renderMarkdown(source, 'same', cache, { apiBase: '/api/hosts/b' });
  assert.match(local.html, /src="\/api\/files\/image\?/);
  assert.match(remote.html, /src="\/api\/hosts\/b\/files\/image\?/);
  assert.equal(renderMarkdown(source, 'same', cache).html, local.html);
});
