import { test, expect } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { AppServer } from '../server/adapter.ts';
import { serve } from '../server/main.ts';
const staticDir = process.env.VIEWER_TEST_STATIC_DIR ? path.resolve(process.env.VIEWER_TEST_STATIC_DIR) : undefined;

test('approval selector works on a blank Codex session switched from Google', async ({ page }, testInfo) => {
  const dir = await mkdtemp('/tmp/viewer-permissions-live-ui-');
  const codex = new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')], env: { ...process.env, VIEWER_FAKE_UNMATERIALIZED_READ: '1' } });
  const google = new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] });
  const app = await serve({ staticDir, roots: [dir], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0, adapter: codex, antigravity: google });
  try {
    await page.setViewportSize({ width: 1440, height: 900 }); await page.goto(app.launchUrl);
    const created = await page.request.post(app.origin + '/api/threads', { headers: { origin: app.origin }, data: { cwd: dir, runtimeId: 'antigravity', model: 'antigravity/mock' } });
    expect(created.ok()).toBe(true);
    const { thread } = await created.json();
    const selected = await app.hybrid.selectModel(thread.id, { model: 'mock', effort: 'medium', mode: 'default' });
    await expect(codex.call('thread/read', { threadId: selected.id, includeTurns: false })).rejects.toThrow(/rollout at .+ is empty$/);
    await page.goto(app.origin + '/#' + thread.id);
    const approval = page.getByRole('combobox', { name: '审批方式' });
    await expect(page.locator('#model')).toHaveValue('mock');
    await expect(approval).toBeEnabled(); await expect(page.locator('.permission-feedback')).toHaveCount(0);
    await approval.selectOption('bypass'); await expect(approval).toBeEnabled(); await expect(approval).toHaveValue('bypass');
    const saved = await (await page.request.get(app.origin + '/api/threads/' + thread.id + '/permissions')).json();
    expect(saved.threadId).toBe(selected.id); expect(saved.mode).toBe('bypass');
    await page.screenshot({ path: testInfo.outputPath('blank-codex-approval.png') });
  } finally { await app.stop(); await rm(dir, { recursive: true, force: true }); }
});
