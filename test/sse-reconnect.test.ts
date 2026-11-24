import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '../web/api.ts';

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
class Events {
  static CLOSED = 2;
  static CONNECTING = 0;
  static instances: Events[] = [];
  readyState = 1;
  onopen?: () => void;
  onerror?: () => void;
  update?: (event: { data: string; lastEventId: string }) => void;
  readonly url: string;
  constructor(url: string) { this.url = url; Events.instances.push(this); }
  addEventListener(_type: string, callback: Events['update']) { this.update = callback; }
  close() { this.readyState = Events.CLOSED; }
  fail(state = Events.CLOSED) { this.readyState = state; this.onerror?.(); }
}
function install() {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'EventSource');
  Events.instances = []; Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: Events });
  return () => { if (original) Object.defineProperty(globalThis, 'EventSource', original); else Reflect.deleteProperty(globalThis, 'EventSource'); };
}

test('terminal SSE failures reopen only after an authenticated read, while CONNECTING remains native', async t => {
  const restore = install(), calls: { url: string; method: string }[] = [];
  let finish!: (value: Response) => void;
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method || 'GET' });
    if (calls.length === 1) return new Promise<Response>(resolve => { finish = resolve; });
    return Response.json({ error: 'remote unavailable' }, { status: 503 });
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = createClient('/api/hosts/b');
  try {
    client.subscribe(() => {}, () => {}, () => {}); Events.instances[0]!.fail();
    t.mock.timers.tick(4000); assert.equal(Events.instances.length, 1, 'no reconnect before authentication probe finishes');
    finish(Response.json({ error: 'remote unavailable' }, { status: 503 })); await tick();
    t.mock.timers.tick(1999); assert.equal(Events.instances.length, 1);
    t.mock.timers.tick(1); assert.equal(Events.instances.length, 2);
    assert.equal(Events.instances[1]!.url, '/api/hosts/b/events');
    Events.instances[1]!.fail(Events.CONNECTING); await tick(); t.mock.timers.tick(5000);
    assert.equal(Events.instances.length, 2, 'native CONNECTING retries are not duplicated');
    assert.deepEqual(calls, [{ url: '/api/hosts/b/watchdogs', method: 'GET' }, { url: '/api/hosts/b/watchdogs', method: 'GET' }]);
  } finally { client.dispose(); restore(); }
});

test('an expired browser session stops terminal SSE recovery without minting or retrying authentication', async t => {
  const restore = install(); let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return Response.json({ error: 'expired' }, { status: 401 }); });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = createClient(), errors: unknown[] = [];
  try {
    client.subscribe(() => {}, () => {}, error => errors.push(error)); Events.instances[0]!.fail(); await tick();
    t.mock.timers.tick(10_000); assert.equal(Events.instances.length, 1); assert.equal(calls, 1); assert.equal(errors.length, 1);
    client.subscribe(() => {}, () => {}, () => {}); await assert.rejects(client.request('/threads', {}));
    assert.equal(Events.instances.length, 1); assert.equal(calls, 1);
  } finally { client.dispose(); restore(); }
});

test('replacement subscriptions and disposal cancel retries and ignore callbacks from stale SSE streams', async t => {
  const restore = install(); let calls = 0, updates = 0; const connections: boolean[] = [];
  t.mock.method(globalThis, 'fetch', async () => { calls++; return Response.json({ error: 'offline' }, { status: 503 }); });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = createClient();
  try {
    client.subscribe(() => updates++, online => connections.push(online), () => {});
    const old = Events.instances[0]!; old.fail(); await tick();
    client.subscribe(() => updates++, online => connections.push(online), () => {});
    old.onopen?.(); old.fail(); old.update?.({ data: '{}', lastEventId: 'old:1' });
    await tick(); t.mock.timers.tick(5000);
    assert.equal(Events.instances.length, 2); assert.equal(calls, 1); assert.equal(updates, 0); assert.deepEqual(connections, [false]);
    Events.instances[1]!.fail(); await tick(); client.dispose(); t.mock.timers.tick(5000);
    assert.equal(Events.instances.length, 2, 'disposed client never opens another stream');
  } finally { client.dispose(); restore(); }
});
