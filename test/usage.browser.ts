import { test, expect } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { serve } from '../server/main.ts';
import { AppServer } from '../server/adapter.ts';

test('quota reset requires confirmation and preserves one attempt through a lost response and reload', async ({ page, context }) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'viewer-usage-reset-'));
  const adapter = new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] });
  const call = adapter.call.bind(adapter), keys: string[] = [];
  let count = 2, used = 100, release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  adapter.call = async (method, params = {}) => {
    if (method === 'account/rateLimits/read') return { rateLimits: { limitId: 'codex', secondary: { usedPercent: used, windowDurationMins: 10080 } }, rateLimitResetCredits: { availableCount: count } };
    if (method === 'account/rateLimitResetCredit/consume') {
      keys.push(String(params.idempotencyKey));
      if (keys.length === 1) { await held; count--; used = 0; throw new Error('reset response lost'); }
      return { outcome: 'alreadyRedeemed' };
    }
    return call(method, params);
  };
  const app = await serve({ roots: [dir], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0, adapter });
  try {
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.goto(app.launchUrl);
    await page.locator('#welcome-new').click(); await page.locator('.folder[data-path="' + dir + '"]').last().click(); await page.locator('#folder-select').click();
    await expect(page.locator('#send')).toBeEnabled(); await page.locator('#prompt').fill('keep draft');
    const other = await context.newPage(); await other.goto(page.url());
    await expect(other.locator('.usage-bar')).toContainText('Resets 2');
    const dialog = page.getByRole('dialog', { name: '使用重置卡' });
    await page.locator('#reset-usage').click();
    await expect(dialog).toContainText('确认使用 1 张重置卡');
    await expect(page.locator('#usage-reset-cancel')).toBeFocused();
    await expect(page.locator('#usage-reset-confirm')).toBeEnabled();
    await page.screenshot({ path: 'test-results/usage-reset-confirmation.png' });
    await page.locator('#usage-reset-cancel').click(); expect(keys).toEqual([]);
    await page.locator('#reset-usage').click(); await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden(); expect(keys).toEqual([]);
    await page.locator('#reset-usage').click(); await page.locator('#usage-reset-confirm').click();
    await expect.poll(() => keys.length).toBe(1);
    await expect(page.locator('#usage-reset-confirm')).toBeDisabled();
    await page.keyboard.press('Escape'); await expect(dialog).toBeVisible();
    release(); await expect(dialog.getByRole('alert')).toContainText('reset response lost');
    await expect(other.locator('.usage-bar')).toContainText('Resets 1');
    await expect(other.locator('.usage-bar')).toContainText('Weekly left 100%');
    const key = keys[0]; expect(key).toMatch(/^[a-f0-9-]{36}$/);
    await page.reload(); await expect(page.locator('#prompt')).toHaveValue('keep draft');
    await page.locator('#reset-usage').click();
    await expect(page.locator('#usage-reset-confirm')).toHaveText('重试本次重置');
    await page.locator('#usage-reset-confirm').click();
    await expect(dialog).toContainText('本次请求对应的重置卡已使用');
    expect(keys).toEqual([key, key]); expect(count).toBe(1);
    expect(await page.evaluate(() => localStorage.getItem('viewer-usage-reset-key'))).toBeNull();
    await page.locator('#usage-reset-cancel').click();
    count = 0;
    await page.locator('#reset-usage').click(); await expect(dialog).toContainText('剩余重置卡：0');
    await expect(page.locator('#usage-reset-confirm')).toBeDisabled();
    await page.locator('#usage-reset-cancel').click();
    await page.route('**/api/usage', route => route.fulfill({ status: 502, json: { error: 'quota unavailable' } }));
    await page.locator('#reset-usage').click(); await expect(dialog).toContainText('未知');
    await expect(page.locator('#usage-reset-confirm')).toBeDisabled();
    expect(keys).toHaveLength(2);
    await other.close();
  } finally { release(); await app.stop(); await rm(dir, { recursive: true, force: true }); }
});

test('unobtrusive usage restores context, streams account quota and fits widescreen', async ({ page }) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'viewer-usage-'));
  const adapter = new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] });
  const app = await serve({ roots: [dir], dataDir: path.join(dir, 'data'), runtimeDir: path.join(dir, 'run'), port: 0, adapter });
  try {
    // A persisted session not yet opened by the viewer restores usage before resume returns.
    const { thread } = await adapter.call('thread/start', { cwd: dir });
    const id = (thread as { id: string }).id;
    await adapter.call('turn/start', { threadId: id, input: [{ type: 'text', text: 'usage check' }] });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(app.launchUrl + '#' + id);
    const bar = page.locator('.usage-bar');
    await expect(bar).toContainText('Context left 75%');
    await expect(bar).toContainText('Weekly left 73%');
    await expect(bar).toContainText('Resets 2');
    await expect(bar.locator('span').nth(1)).toHaveAttribute('title', /恢复时间/);
    adapter.emit('notice', { method: 'account/rateLimits/updated', params: { rateLimits: { limitId: 'codex', primary: { usedPercent: 40, windowDurationMins: 10080 } } } });
    await expect(bar).toContainText('Weekly left 60%');
    await expect(bar).toContainText('Resets 2');
    await page.screenshot({ path: 'test-results/usage-desktop.png' });
    await page.reload();
    await expect(bar).toContainText('Context left 75%');
    await page.setViewportSize({ width: 1920, height: 844 });
    await expect(bar).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: 'test-results/usage-widescreen.png' });
    await page.locator('.project-new').click();
    await expect(page.locator('#folder-dialog')).toBeHidden();
    await expect(bar).toContainText('Context left —');
    await expect(bar).toContainText('Resets 2');
  } finally { await app.stop(); await rm(dir, { recursive: true, force: true }); }
});

test('Antigravity shows workflow approvals and retries an unconfirmed banked reset after reload', async ({ page }) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'viewer-banked-reset-'));
  const make = () => new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] });
  const google = make(), call = google.call.bind(google);
  const requests: unknown[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let spent = false;
  const quota = () => ({
    rateLimitsByLimitId: { 'antigravity-google': { primary: { usedPercent: spent ? 0 : 99, windowDurationMins: 300 } } },
    ...(spent ? {} : { bankedResets: [
      { resetId: 'weekly', displayLabel: '周额度', remainingCount: 1, expireTime: '2026-12-31T00:00:00Z', bucketIds: ['google-weekly'], claimable: true },
      { resetId: 'manager', ineligibleReason: 'PLAN_MANAGER_ONLY', claimable: false },
      { resetId: 'threshold', ineligibleReason: 'USAGE_BELOW_THRESHOLD', claimable: false, expireTime: 'invalid' },
    ] }),
  });
  google.call = async (method, params = {}) => {
    if (method === 'account/rateLimits/read') return quota();
    if (method !== 'account/rateLimits/claimBankedReset') return call(method, params);
    requests.push(params);
    if (!spent) {
      await held;
      spent = true;
      google.emit('notice', { method: 'account/rateLimits/updated', params: quota() });
      throw new Error('领取响应丢失');
    }
    return quota();
  };
  const app = await serve({ roots: [dir], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0, adapter: make(), antigravity: google });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(app.launchUrl);
    await expect(page.locator('#claim-banked-reset')).toHaveCount(0);
    const response = await page.request.post(app.origin + '/api/threads', {
      headers: { origin: app.origin }, data: { cwd: dir, model: 'antigravity/mock' },
    });
    expect(response.ok()).toBe(true);
    const { thread } = await response.json();
    await page.goto(app.origin + '/#' + thread.id);
    await expect(page.locator('#send')).toBeEnabled();
    google.emit('request', { id: 'workflow-approval', method: 'item/commandExecution/requestApproval', params: {
      threadId: thread.nativeSessionId, command: 'git status', reason: '检查工作区', availableDecisions: ['accept', 'decline'],
      native: { workflowCall: { toolName: 'run_workflow', workflowDescription: 'Review workflow', callIndex: 0 }, toolArgs: { invokedBy: 'workflow' } },
    } });
    await expect(page.locator('.approval')).toContainText('run_workflow · 调用 #0 · Review workflow · 发起者：workflow');

    const action = page.locator('#claim-banked-reset'), dialog = page.getByRole('dialog', { name: '使用重置券' });
    await action.click();
    await expect(dialog.getByRole('button', { name: '取消' })).toBeFocused();
    await expect(dialog).toContainText('剩余 1 张');
    await expect(dialog).toContainText('到期时间');
    await expect(dialog).toContainText('google-weekly');
    await expect(dialog).toContainText('仅限方案管理员领取');
    await expect(dialog).toContainText('当前用量尚未达到重置阈值');
    await expect(dialog).not.toContainText('Invalid Date');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    expect(requests).toEqual([]);

    await action.click();
    await dialog.getByRole('button', { name: '确认使用 周额度' }).click();
    await expect(dialog.getByRole('status')).toContainText('正在提交');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeVisible();
    const key = 'viewer-banked-reset-request';
    const stored = await page.evaluate(key => JSON.parse(localStorage.getItem(key)!), key);
    expect(stored).toEqual({ resetId: 'weekly', requestId: expect.stringMatching(/^[a-f0-9-]{36}$/) });
    release();
    await expect(dialog.getByRole('alert')).toContainText('领取响应丢失');
    await page.reload();
    await action.click();
    await dialog.getByRole('button', { name: '重试本次重置' }).click();
    await expect(dialog.getByRole('status')).toContainText('重置请求已确认');
    expect(requests).toEqual([stored, stored]);
    expect(await page.evaluate(key => localStorage.getItem(key), key)).toBeNull();
    await dialog.getByRole('button', { name: '关闭' }).click();
    await expect(action).toHaveCount(0);
  } finally { release(); await app.stop(); await rm(dir, { recursive: true, force: true }); }
});
