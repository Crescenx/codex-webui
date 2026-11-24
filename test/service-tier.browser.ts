import { test, expect } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { AppServer } from '../server/adapter.ts';
import { serve } from '../server/main.ts';
import type { Obj } from '../shared/protocol.ts';
const staticDir = process.env.VIEWER_TEST_STATIC_DIR ? path.resolve(process.env.VIEWER_TEST_STATIC_DIR) : undefined;

test('speed control persists Fast, defers running changes, follows external settings and resets unsupported models', async ({ page }, testInfo) => {
  const dir = await mkdtemp('/tmp/viewer-tier-ui-');
  const adapter = new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] });
  const native = adapter.call.bind(adapter), calls: { method: string; params: Obj }[] = [];
  adapter.call = async (method, params = {}) => { calls.push({ method, params }); return native(method, params); };
  const app = await serve({ staticDir, roots: [dir], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0, adapter });
  try {
    await page.setViewportSize({ width: 1280, height: 900 }); await page.goto(app.launchUrl);
    const { thread } = await (await page.request.post(app.origin + '/api/threads', { headers: { origin: app.origin }, data: { cwd: dir } })).json();
    await page.goto(app.origin + '/#' + thread.id);
    const speed = page.locator('#service-tier');
    await expect(speed).toBeEnabled(); await expect(speed).toHaveValue('default');
    await speed.selectOption('priority');
    await page.locator('#settings-toggle').click();
    await expect(page.locator('#settings-state')).toContainText('下一轮：');
    await expect(page.locator('#settings-state')).toContainText('Fast');
    await page.keyboard.press('Escape');
    await page.screenshot({ path: testInfo.outputPath('fast-control-desktop.png') });
    await page.locator('#prompt').fill('hold-tool'); await page.locator('#send').click();
    await expect(page.locator('#stop')).toBeVisible();
    expect(calls.findLast(c => c.method === 'turn/start')!.params.serviceTier).toBe('priority');
    await speed.selectOption('default');
    await page.locator('#prompt').fill('queued with current speed'); await page.locator('#send').click();
    await expect(page.locator('#prompt')).toHaveValue('');
    expect(calls.filter(c => c.method === 'turn/start')).toHaveLength(1);
    expect(calls.findLast(c => c.method === 'turn/steer')!.params.serviceTier).toBeUndefined();
    await page.reload(); await expect(speed).toHaveValue('default');
    expect((await (await page.request.get(app.origin + '/api/threads/' + thread.id)).json()).thread.settings.serviceTier).toBe('priority');
    await native('mock/goalTurnEnd', { threadId: thread.id });
    await expect(page.locator('#stop')).toBeHidden();
    await page.locator('#prompt').fill('hold-tool'); await page.locator('#send').click();
    await expect(page.locator('#stop')).toBeVisible();
    expect(calls.findLast(c => c.method === 'turn/start')!.params.serviceTier).toBe('default');
    await native('mock/goalTurnEnd', { threadId: thread.id }); await expect(page.locator('#stop')).toBeHidden();
    await native('thread/settings/update', { threadId: thread.id, serviceTier: 'priority' });
    await expect(speed).toHaveValue('priority');
    await page.reload(); await expect(speed).toHaveValue('priority');
    await page.locator('#model').selectOption('mock-fast');
    await expect(speed).toHaveValue('default');
    await expect(speed.locator('option[value="priority"]')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally { await app.stop(); await rm(dir, { recursive: true, force: true }); }
});

test('configured Fast is visible on initial open and mobile settings can switch speed', async ({ page }, testInfo) => {
  const dir = await mkdtemp('/tmp/viewer-tier-default-');
  const adapter = new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')], env: { ...process.env, VIEWER_FAKE_SERVICE_TIER: 'fast' } });
  const app = await serve({ staticDir, roots: [dir], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0, adapter });
  try {
    await page.goto(app.launchUrl);
    const { thread } = await (await page.request.post(app.origin + '/api/threads', { headers: { origin: app.origin }, data: { cwd: dir } })).json();
    await page.goto(app.origin + '/#' + thread.id);
    await expect(page.locator('#service-tier')).toHaveValue('priority');
    await expect(page.locator('#service-tier option:checked')).toHaveText('Fast');
    await page.locator('#settings-toggle').click(); await expect(page.locator('#settings-state')).toContainText('Fast');
    expect((await (await page.request.get(app.origin + '/api/threads/' + thread.id)).json()).thread.turns).toHaveLength(0);
    await page.setViewportSize({ width: 412, height: 915 }); await page.reload();
    await expect(page.locator('#service-tier')).toBeHidden();
    await page.getByRole('button', { name: '会话设置', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '会话设置', exact: true });
    await expect(dialog.locator('#service-tier')).toHaveValue('priority');
    await dialog.locator('#service-tier').selectOption('default');
    await page.screenshot({ path: testInfo.outputPath('fast-control-mobile.png') });
    await dialog.getByRole('button', { name: '关闭会话设置', exact: true }).click();
    await page.locator('#prompt').fill('hold-tool'); await page.locator('#send').click();
    await expect(page.locator('#stop')).toBeVisible();
    expect((await (await page.request.get(app.origin + '/api/threads/' + thread.id)).json()).thread.settings.serviceTier).toBe('default');
  } finally { await app.stop(); await rm(dir, { recursive: true, force: true }); }
});
