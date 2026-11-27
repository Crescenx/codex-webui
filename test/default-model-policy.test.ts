import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { AppServer } from '../server/adapter.ts';
import { serve } from '../server/main.ts';
import { readDefaultModelPolicy, saveDefaultModelPolicy } from '../server/model-policy.ts';

test('default model policy follows official isDefault by default and can switch back to config.toml', async () => {
  const dir = await mkdtemp('/tmp/viewer-default-model-policy-');
  await mkdir(dir + '/workspace');
  const codex = new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] });
  const call = codex.call.bind(codex);
  codex.call = async (method, params = {}) => {
    if (method === 'config/read') {
      return { config: { model: 'gpt-6.1-sol', model_provider: 'openai', approvals_reviewer: 'user' } };
    }
    if (method === 'model/list') {
      return {
        data: [
          { model: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', isDefault: true, defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }] },
          { model: 'gpt-6.1-sol', displayName: 'GPT-6.1-Sol', isDefault: false, defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }] },
        ],
        nextCursor: null,
      };
    }
    return call(method, params);
  };
  const app = await serve({ roots: [dir + '/workspace'], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0, adapter: codex, antigravity: false });
  try {
    const cookie = (await fetch(app.launchUrl, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0];
    const req = async (route: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => {
      const response = await fetch(app.origin + '/api' + route, {
        method,
        headers: { cookie, origin: app.origin, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    };

    assert.deepEqual(await readDefaultModelPolicy(dir + '/data'), { followOfficialDefault: true });
    assert.deepEqual((await req('/model/default-policy')).body, { followOfficialDefault: true });
    const officialOptions = await req('/thread-options?cwd=' + encodeURIComponent(dir + '/workspace'));
    assert.equal(officialOptions.status, 200);
    assert.equal(officialOptions.body.defaultModel, 'gpt-6.2-sol');

    const saved = await req('/model/default-policy', { followOfficialDefault: false }, 'PUT');
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body, { followOfficialDefault: false });
    assert.deepEqual(await readDefaultModelPolicy(dir + '/data'), { followOfficialDefault: false });

    const configOptions = await req('/thread-options?cwd=' + encodeURIComponent(dir + '/workspace'));
    assert.equal(configOptions.status, 200);
    assert.equal(configOptions.body.defaultModel, 'gpt-6.1-sol');

    await saveDefaultModelPolicy(dir + '/data', { followOfficialDefault: true });
    const restored = await req('/thread-options?cwd=' + encodeURIComponent(dir + '/workspace'));
    assert.equal(restored.body.defaultModel, 'gpt-6.2-sol');
  } finally {
    await app.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
