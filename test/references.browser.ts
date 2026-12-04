import { test, expect } from '@playwright/test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { serve } from '../server/main.ts';
import { AppServer } from '../server/adapter.ts';

test('reference drafts forward selected records, support inline search, and send without text', async ({ page }, info) => {
  const dir = await mkdtemp('/tmp/viewer-ref-browser-'), project = dir + '/other-project';
  await mkdir(project);
  const adapter = new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] });
  const app = await serve({ roots: [dir], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0, adapter });
  try {
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.goto(app.launchUrl);
    const headers = { origin: app.origin };
    const create = async (cwd: string, name: string) => {
      const response = await page.request.post(app.origin + '/api/threads', { headers, data: { cwd } });
      expect(response.ok()).toBe(true);
      const { thread } = await response.json();
      const renamed = await page.request.post(app.origin + '/api/threads/' + thread.id + '/name', { headers, data: { name } });
      expect(renamed.ok()).toBe(true);
      return thread.id as string;
    };
    const source = await create(dir, '来源讨论'), target = await create(project, '目标讨论');
    await adapter.call('mock/turn', { threadId: source, turnId: 'record-turn', items: [
      { id: 'u', type: 'userMessage', content: [{ type: 'text', text: '用户选中的问题' }] },
      { id: 'r', type: 'reasoning', summary: ['选中的推理'] },
      { id: 'tool', type: 'commandExecution', command: 'echo evidence', aggregatedOutput: '明确工具证据', status: 'completed' },
      { id: 'a', type: 'agentMessage', text: '助手选中的回答' },
    ] });
    await page.evaluate(id => localStorage.setItem('viewer-draft:' + id, '目标原有草稿'), target);
    await page.goto(app.origin + '/#' + source);
    await page.route('**/api/threads/search?*', async route => {
      const response = await route.fetch();
      await route.fulfill({response, json: {...await response.json(), partial: true, warning: '部分会话暂不可检索'}});
    });
    await page.getByRole('button', { name: '选择转发', exact: true }).click();
    await expect(page.getByLabel('选择此工具记录', { exact: true })).toHaveCount(0);
    await page.getByLabel('选择此消息', { exact: true }).first().check();
    await page.getByLabel('选择此消息', { exact: true }).last().check();
    await page.locator('.trace-toggle').click();
    await page.getByLabel('选择此推理记录', { exact: true }).check();
    await page.getByLabel('选择此工具记录', { exact: true }).check();
    await page.locator('.trace-toggle').click();
    await expect(page.locator('.trace-toggle')).toContainText('已选 2 条');
    await page.getByRole('button', { name: '清除所选工具' }).click();
    await expect(page.locator('.reference-selection-bar')).toContainText('已选 3 条');

    const writes: string[] = [];
    page.on('request', request => {
      if (request.method() === 'POST' && !request.url().endsWith('/open')) writes.push(new URL(request.url()).pathname);
    });
    await page.getByRole('button', { name: '转发到…', exact: true }).click();
    const picker = page.locator('.session-picker[open]');
    await picker.getByRole('searchbox').fill('目标');
    const targetSession = picker.getByRole('button', { name: /目标讨论/ });
    await expect(targetSession).toBeVisible();
    await expect(picker.getByRole('status')).toHaveText('部分会话暂不可检索');
    await page.screenshot({ path: info.outputPath('references-desktop.png') });
    await targetSession.click();
    await expect(page.locator('#prompt')).toHaveValue('目标原有草稿');
    await expect(page.locator('.reference-selection-bar')).toHaveCount(0);
    expect(writes).toEqual([]);

    const excerpt = page.locator('.draft-references .conversation-reference');
    await expect(excerpt).toContainText('片段 · 3 条');
    await page.reload();
    await excerpt.getByRole('button', { name: /片段 · 3 条/ }).click();
    await expect(excerpt).toContainText('用户选中的问题');
    await expect(excerpt).toContainText('助手选中的回答');
    await expect(excerpt).toContainText('选中的推理');
    await expect(excerpt).not.toContainText('明确工具证据');
    await excerpt.locator('.reference-entry').filter({ hasText: '选中的推理' }).getByRole('button', { name: '移除此条' }).click();
    await expect(excerpt).toContainText('片段 · 2 条');
    await page.locator('#send').click();
    await expect(page.locator('.turn-references .conversation-reference')).toContainText('片段 · 2 条');
    await expect(page.locator('.draft-references')).toHaveCount(0);
    await expect(page.locator('#stop')).toBeHidden();

    const prompt = page.locator('#prompt');
    await prompt.fill('foo@bar');
    await expect(page.locator('.session-suggestions')).toHaveCount(0);
    await prompt.fill('参考 @来源');
    await expect(page.getByRole('option', { name: /来源讨论/ })).toBeVisible();
    await expect(page.locator('.session-suggestions').getByRole('status')).toHaveText('部分会话暂不可检索');
    await prompt.press('ArrowDown');
    await prompt.press('Tab');
    await expect(prompt).toHaveValue('参考 ');
    await expect(page.locator('.draft-references')).toContainText('来源讨论');

    const sidebarSource = page.locator('.thread-row').filter({ has: page.locator(`[data-thread-id="${source}"]`) });
    await sidebarSource.hover();
    await sidebarSource.getByRole('button', { name: '引用到当前对话' }).click();
    await expect(page.locator('.draft-references .conversation-reference')).toHaveCount(1);
    await prompt.fill('');
    await page.locator('#send').click();
    await expect(page.locator('.turn-references .conversation-reference')).toHaveCount(2);
    await expect(page.locator('.draft-references')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally {
    await app.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('mobile reference sheet attaches a session and ignores stale stored drafts', async ({ browser }, info) => {
  const dir = await mkdtemp('/tmp/viewer-ref-mobile-');
  const adapter = new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] });
  const app = await serve({ roots: [dir], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0, adapter });
  const page = await browser.newPage({ viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true });
  try {
    await page.goto(app.launchUrl + '&ui=mobile');
    const create = async (name: string) => {
      const headers = { origin: app.origin };
      const { thread } = await (await page.request.post(app.origin + '/api/threads', { headers, data: { cwd: dir } })).json();
      await page.request.post(app.origin + '/api/threads/' + thread.id + '/name', { headers, data: { name } });
      return thread.id as string;
    };
    const current = await create('手机当前会话'), source = await create('手机来源会话');
    await page.evaluate(({ current, source }) => {
      localStorage.setItem('viewer-references:' + current, JSON.stringify([{ version: 1, id: 'stale', kind: 'session', targetThreadId: current, sourceThreadId: source, title: '旧引用' }]));
    }, { current, source });
    await page.goto(app.origin + '/?ui=mobile#' + current);
    await expect(page.locator('.draft-references')).toHaveCount(0);
    await page.getByRole('button', { name: '＋ 引用', exact: true }).tap();
    const sheet = page.locator('.session-picker.mobile-action-sheet[open]');
    await expect(sheet.getByRole('button', { name: /手机当前会话/ })).toHaveCount(0);
    const sourceSession = sheet.getByRole('button', { name: /手机来源会话/ });
    await expect(sourceSession).toBeVisible();
    await page.screenshot({ path: info.outputPath('references-mobile.png') });
    await sourceSession.tap();
    await expect(sheet).toHaveCount(0);
    await expect(page.locator('.draft-references')).toContainText('手机来源会话');
    expect(new URL(page.url()).hash).toBe('#' + current);

    await page.getByRole('button', { name: '引用此会话到…', exact: true }).tap();
    await sheet.getByRole('button', { name: /手机来源会话/ }).tap();
    await expect(page.locator('#title')).toHaveText('手机来源会话');
    await expect(page.locator('.draft-references')).toContainText('手机当前会话');
    await expect(page).toHaveURL(new RegExp('#' + source + '$'));
    await page.goBack();
    await expect(page.locator('#title')).toHaveText('手机当前会话');
    await expect(sheet).toHaveCount(0);
    expect(await page.evaluate(() => history.state?.viewerDialog)).toBeUndefined();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally {
    await page.close();
    await app.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
