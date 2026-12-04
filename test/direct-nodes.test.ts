import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeNodeOrigin } from '../shared/hosts.ts';
import { createClient } from '../web/api.ts';
import { createFleet } from '../web/fleet.ts';
import { renderMarkdown } from '../web/markdown.ts';
import { defaultDirectNodes, exportNodesConfig, importNodesConfig, loadBoundLocalHost, loadDirectNodes, probeNode, saveBoundLocalHost, saveDirectNodes } from '../web/nodes.ts';

const origin = 'https://node-b.tail.test';
const host = { id: 'host-b', name: 'Computer B', protocolVersion: 1, origin, capabilities: { directAuth: true, downloadTickets: true } };
const storageKey = 'viewer-direct-nodes-v1';
function memoryStorage() {
  const values = new Map<string, string>();
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
}
class Events {
  static streams: Events[] = [];
  closed = false;
  constructor(readonlyUrl: string) { this.url = readonlyUrl; Events.streams.push(this); }
  readonly url: string;
  close() { this.closed = true; }
  addEventListener() {}
}
function installEvents(t: TestContext) {
  Events.streams = [];
  const original = Object.getOwnPropertyDescriptor(globalThis, 'EventSource');
  Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: Events });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'EventSource', original);
    else Reflect.deleteProperty(globalThis, 'EventSource');
  });
}

test('normalizes HTTPS origins and loopback HTTP, rejects URLs with secrets or paths', () => {
  assert.equal(normalizeNodeOrigin(' HTTPS://NODE-B.TAIL.TEST:443/ '), origin);
  assert.equal(normalizeNodeOrigin('http://127.0.0.1:8788'), 'http://127.0.0.1:8788');
  assert.equal(normalizeNodeOrigin('http://[::1]:8788'), 'http://[::1]:8788');
  for (const input of [null, 42, '', 'http://node-b.tail.test', origin + '/api', origin + '?token=value', origin + '#hash', 'https://user:password@node-b.tail.test', 'file:///tmp/node']) {
    assert.throws(() => normalizeNodeOrigin(input), /无效节点地址/);
  }
});

test('node storage ignores corruption and config round-trips as JSON, arrays or URLs', () => {
  const storage = memoryStorage();
  const entries = [{ id: host.id, name: host.name, origin }, { name: 'second', origin: 'https://second.tail.test' }];
  assert.deepEqual(loadDirectNodes(storage), []);
  storage.setItem(storageKey, '[broken');
  assert.deepEqual(loadDirectNodes(storage), []);
  storage.setItem(storageKey, JSON.stringify([...entries, { ...entries[0], origin: origin.toUpperCase() + '/' }, { origin: 'bad' }]));
  assert.deepEqual(loadDirectNodes(storage), entries);
  saveDirectNodes(storage, entries);
  assert.deepEqual(JSON.parse(storage.getItem(storageKey)!), entries);
  const exported = exportNodesConfig(entries);
  assert.equal(JSON.parse(exported).version, 1);
  assert.deepEqual(importNodesConfig(exported), entries);
  assert.deepEqual(importNodesConfig(JSON.stringify([{ ...entries[0] }, { origin: origin + '/' }, { origin: entries[1]!.origin }])), entries);
  assert.deepEqual(importNodesConfig(origin + '\n ' + entries[1]!.origin + '\t' + origin + '/'), [{ name: 'node-b', origin }, entries[1]]);
  for (const invalid of ['', '{}', '[broken', '[]', JSON.stringify({ nodes: [null] }), 'https://good.test bad']) {
    assert.throws(() => importNodesConfig(invalid), /节点/);
  }
  assert.equal(loadBoundLocalHost(storage), '');
  saveBoundLocalHost(storage, host.id);
  assert.equal(loadBoundLocalHost(storage), host.id);
  saveBoundLocalHost(storage, '');
  assert.equal(loadBoundLocalHost(storage), '');
});

test('host probe validates the response and distinguishes authentication and local network access', async () => {
  const result = await probeNode(origin + '/', { fetcher: async (url, init) => {
    assert.equal(url, origin + '/api/host');
    assert.ok(init?.signal);
    return Response.json(host);
  } });
  assert.deepEqual(result, { ok: true, host });
  for (const status of [401, 403]) {
    const failure = await probeNode(origin, { fetcher: async () => new Response('', { status }) });
    assert.equal(failure.ok, false);
    if (!failure.ok) assert.match(failure.error, /Tailscale.*remote-access\.json.*allowedOrigins/);
  }
  assert.equal((await probeNode(origin, { fetcher: async () => Response.json({ id: host.id }) })).ok, false);
  const fetcher = async () => { throw new TypeError('Failed to fetch'); };
  const lna = await probeNode('https://pc.tailname.ts.net', { fetcher, pageOrigin: 'https://viewer.pages.dev' });
  assert.equal(lna.ok, false);
  if (!lna.ok) {
    assert.equal(lna.likelyLna, true);
    assert.match(lna.error, /Tailscale.*允许访问本地网络设备/);
  }
  for (const pageOrigin of ['https://frontend.tailname.ts.net', 'https://localhost', 'https://127.0.0.2', 'http://viewer.example']) {
    const failure = await probeNode('https://pc.tailname.ts.net', { fetcher, pageOrigin });
    assert.ok(!failure.ok && !failure.likelyLna);
  }
  const offline = await probeNode(origin, { timeoutMs: 0, fetcher: async (_url, init) => {
    await new Promise<void>(resolve => setTimeout(resolve, 1));
    init?.signal?.throwIfAborted();
    return Response.json(host);
  } });
  assert.ok(!offline.ok);
  assert.match(offline.error, /超时/);
});

test('client marks writes and resolves absolute and routed ticket URLs', async t => {
  const calls: { url: string; method: string; marker: string | null; body?: BodyInit | null }[] = [];
  const ticket = { ticket: 'once', expiresAt: 123, url: '/api/files/download?ticket=once' };
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, method: init.method || 'GET', marker: new Headers(init.headers).get('X-Viewer-Client'), body: init.body });
    return Response.json(ticket);
  });
  const client = createClient(origin + '/api'), gateway = createClient('/api/hosts/host-b');
  t.after(() => { client.dispose(); gateway.dispose(); });
  await client.request('/threads');
  await client.request('/create', {});
  await client.request('/settings', {}, undefined, 'PUT');
  await client.upload(new File(['image'], 'a.png'));
  assert.deepEqual(await client.downloadTicket?.({ attachmentId: 'image' }), { ...ticket, url: origin + ticket.url });
  assert.deepEqual(await gateway.downloadTicket?.({ threadId: 'thread', target: 'a.md' }), { ...ticket, url: '/api/hosts/host-b/files/download?ticket=once' });
  assert.deepEqual(calls.map(({ method, marker }) => [method, marker]), [['GET', null], ['POST', '1'], ['PUT', '1'], ['POST', '1'], ['POST', '1'], ['POST', '1']]);
  assert.deepEqual(calls.map(({ url }) => url), ['/threads', '/create', '/settings', '/attachments?name=a.png', '/files/download-ticket'].map(path => origin + '/api' + path).concat('/api/hosts/host-b/files/download-ticket'));
  assert.deepEqual(JSON.parse(String(calls[4]!.body)), { attachmentId: 'image' });
  assert.deepEqual(JSON.parse(String(calls[5]!.body)), { threadId: 'thread', target: 'a.md' });
});

test('markdown uses anonymous image requests only for absolute node API bases', () => {
  const cache = new Map<string, string>();
  const absolute = renderMarkdown('![output](plot.png)', 't', cache, { apiBase: origin + '/api' });
  assert.match(absolute.html, /src="https:\/\/node-b\.tail\.test\/api\/files\/image\?/);
  assert.match(absolute.html, /crossorigin="anonymous"/);
  for (const apiBase of ['/api', '/api/hosts/b']) {
    const relative = renderMarkdown('![output](plot.png)', 't', cache, { apiBase });
    assert.ok(relative.html.includes('src="' + apiBase + '/files/image?'));
    assert.doesNotMatch(relative.html, /crossorigin/i);
  }
});

test('static fleet boots empty, persists a node, restores binding, removes and imports without leaks', async t => {
  installEvents(t);
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === '/api/hosts') return Response.json({}, { status: 404 });
    assert.equal(url, origin + '/api/host');
    return Response.json(host);
  });
  const storage = memoryStorage();
  const fleet = createFleet(storage);
  t.after(() => fleet.dispose());
  await fleet.start();
  assert.equal(fleet.standalone.value, true);
  assert.equal(fleet.loading.value, false);
  assert.deepEqual([...fleet.nodes], []);
  assert.equal(Events.streams.length, 0);
  const added = await fleet.addNode(origin);
  assert.equal(added.id, host.id);
  assert.equal(added.name, host.name);
  assert.deepEqual(added.capabilities, host.capabilities);
  assert.equal(fleet.activeId.value, host.id);
  assert.equal(fleet.active.value?.store.crossOrigin, true);
  assert.equal(Events.streams[0]?.url, origin + '/api/events');
  assert.deepEqual(loadDirectNodes(storage), [{ id: host.id, name: host.name, origin }]);
  fleet.setBoundLocalHost(host.id);
  const restored = createFleet(storage);
  t.after(() => restored.dispose());
  await restored.start();
  assert.equal(restored.boundLocalId.value, host.id);
  restored.dispose();
  const exported = fleet.exportNodes();
  assert.deepEqual(await fleet.importNodes(exported), { added: 0, skipped: 1, failed: [] });
  const clear = t.mock.method(fleet.active.value!.memory, 'clear');
  fleet.removeNode(host.id);
  assert.equal(Events.streams[0]?.closed, true);
  assert.equal(clear.mock.callCount(), 1);
  assert.deepEqual(loadDirectNodes(storage), []);
  assert.equal(loadBoundLocalHost(storage), '');
  assert.equal(fleet.activeId.value, '');
  assert.deepEqual(await fleet.importNodes(exported), { added: 1, skipped: 0, failed: [] });
  assert.equal(fleet.exportNodes(), exported);
});

test('HTML fallback restores an offline node without opening SSE until selected', async t => {
  installEvents(t);
  let online = false;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === '/api/hosts') return new Response('<html>Static Viewer</html>', { headers: { 'Content-Type': 'text/html' } });
    assert.equal(url, origin + '/api/host');
    if (!online) throw TypeError('Network unreachable');
    return Response.json(host);
  });
  const storage = memoryStorage();
  saveDirectNodes(storage, [{ id: host.id, name: 'Custom name', origin }]);
  const fleet = createFleet(storage);
  t.after(() => fleet.dispose());
  await fleet.start();
  assert.equal(fleet.standalone.value, true);
  assert.equal(fleet.activeId.value, host.id);
  assert.equal(fleet.active.value?.info.online, false);
  assert.equal(fleet.active.value?.store.state.connection, '已离线');
  assert.equal(Events.streams.length, 0);
  online = true;
  await fleet.select(host.id);
  assert.equal(fleet.active.value?.info.name, 'Custom name');
  assert.equal(fleet.active.value?.info.online, true);
  assert.equal(Events.streams.length, 1);
  assert.equal(Events.streams[0]?.url, origin + '/api/events');
});

test('VITE_DEFAULT_NODES seeds fresh browsers, respects explicit removal, and can be restored on demand', async t => {
  installEvents(t);
  const parsed = defaultDirectNodes(JSON.stringify([{ name: '河套电脑', origin }]));
  assert.deepEqual(parsed, [{ name: '河套电脑', origin }]);
  assert.deepEqual(defaultDirectNodes('invalid-not-url'), []);
  assert.deepEqual(defaultDirectNodes(''), []);

  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === '/api/hosts') return new Response('Not found', { status: 404 });
    assert.equal(url, origin + '/api/host');
    return Response.json(host);
  });

  const storage = memoryStorage();
  const first = createFleet(storage, parsed);
  t.after(() => first.dispose());
  await first.start();
  assert.equal(first.standalone.value, true);
  assert.equal(first.hasDefaultNodes, true);
  assert.equal(first.nodes.length, 1);
  assert.equal(first.nodes[0]?.info.id, host.id);
  assert.equal(first.nodes[0]?.info.name, '河套电脑');
  assert.equal(Events.streams.length, 1);

  // Removing all nodes persists an explicit empty list so reload does not resurrect them.
  first.removeNode(host.id);
  assert.deepEqual(loadDirectNodes(storage, parsed), []);
  const reloaded = createFleet(storage, parsed);
  t.after(() => reloaded.dispose());
  await reloaded.start();
  assert.equal(reloaded.nodes.length, 0);

  // Explicitly restoring defaults brings missing default nodes back without duplicating existing ones.
  assert.deepEqual(await reloaded.restoreDefaultNodes(), { added: 1, skipped: 0 });
  assert.deepEqual(await reloaded.restoreDefaultNodes(), { added: 0, skipped: 1 });
  assert.equal(reloaded.nodes.length, 1);
});
