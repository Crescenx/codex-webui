import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { loadPublicOrigin, normalizePublicOrigin } from '../server/public-origin.ts';

test('public origins accept only HTTPS origins and normalize their hostname and trailing slash', () => {
  assert.equal(normalizePublicOrigin('https://Phone.Test/'), 'https://phone.test');
  assert.equal(normalizePublicOrigin('https://phone.test:8443'), 'https://phone.test:8443');
  for (const value of [undefined, null, 42, {}, '', 'bad', 'http://phone.test', 'https://user:secret@phone.test', 'https://phone.test/path', 'https://phone.test/?x=1', 'https://phone.test/#x', 'https://phone.test/?', 'https://phone.test/#']) {
    assert.throws(() => normalizePublicOrigin(value), /expected an HTTPS origin/);
  }
});

test('public origin configuration is read again on startup, with explicit CLI precedence and no default exposure', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'viewer-public-origin-'));
  const file = path.join(dir, 'public-origin.json');
  try {
    assert.equal(await loadPublicOrigin(dir), undefined);
    await writeFile(file, JSON.stringify({ publicOrigin: 'https://first.test/' }));
    assert.equal(await loadPublicOrigin(dir), 'https://first.test');
    await writeFile(file, JSON.stringify({ publicOrigin: 'https://second.test' }));
    assert.equal(await loadPublicOrigin(dir), 'https://second.test');
    assert.equal(await loadPublicOrigin(dir, 'https://explicit.test/'), 'https://explicit.test');
    await assert.rejects(loadPublicOrigin(dir, 'http://explicit.test'), /expected an HTTPS origin/);
    for (const invalid of [null, [], {}, 'https://phone.test', { publicOrigin: 42 }, { publicOrigin: 'http://phone.test' }, { publicOrigin: 'https://phone.test', extra: true }]) {
      await writeFile(file, JSON.stringify(invalid));
      await assert.rejects(loadPublicOrigin(dir), /Invalid/);
    }
    await writeFile(file, '{');
    await assert.rejects(loadPublicOrigin(dir), SyntaxError);
    assert.equal(await loadPublicOrigin(dir, 'https://explicit.test'), 'https://explicit.test');
    await rm(file);
    assert.equal(await loadPublicOrigin(dir), undefined);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
