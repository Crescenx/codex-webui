import { test, expect } from '@playwright/test';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { serve } from '../server/main.ts';
import { AppServer } from '../server/adapter.ts';

const adapter = () => new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] });
const staticDir = process.env.VIEWER_TEST_STATIC_DIR ? path.resolve(process.env.VIEWER_TEST_STATIC_DIR) : undefined;

async function createThread(app: Awaited<ReturnType<typeof serve>>, cwd: string, name: string) {
  const cookie = (await fetch(app.launchUrl, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0];
  const post = async (route: string, data: unknown) => {
    const response = await fetch(app.origin + '/api' + route, { method: 'POST', headers: { cookie, origin: app.origin, 'content-type': 'application/json' }, body: JSON.stringify(data) });
    expect(response.ok).toBe(true);
    return response.json();
  };
  const { thread } = await post('/threads', { cwd });
  await post('/threads/' + thread.id + '/name', { name });
  return thread.id as string;
}

test('mobile starts a task, keeps Enter as newline and puts settings behind a dialog', async ({ page, browser }, info) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'viewer-mobile-ui-')), project = dir + '/project';
  await mkdir(project);
  const backend = adapter();
  const app = await serve({ roots: [project], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0, adapter: backend, staticDir });
  const desktopContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.stack || error.message));
  try {
    await page.setViewportSize({ width: 412, height: 915 }); await page.goto(app.launchUrl);
    await expect(page.locator('.mobile-workspace')).toBeVisible();
    await expect(page.locator('.mobile-sessions')).toBeVisible();
    await page.screenshot({ path: info.outputPath('mobile-sessions.png') });
    await page.locator('.mobile-home-bar').getByRole('button', { name: '新建任务', exact: true }).click();
    const folder = page.locator('#folder-dialog'); await expect(folder).toBeVisible();
    await expect(folder.locator('#folder-native')).toHaveCount(0);
    await folder.getByRole('button', { name: '▱ ' + project, exact: true }).click();
    await folder.locator('#folder-select').click();
    await expect(folder).toBeHidden(); await expect(page.locator('#send')).toBeEnabled();
    await page.locator('#prompt').fill('第一行'); await page.locator('#prompt').press('Enter');
    await expect(page.locator('#prompt')).toHaveValue('第一行\n');
    await expect(page.locator('.message.user')).toHaveCount(0);
    await expect(page.locator('#model')).toBeHidden();
    await page.getByRole('button', { name: '会话设置', exact: true }).click();
    const settings = page.getByRole('dialog', { name: '会话设置', exact: true });
    await expect(settings).toBeVisible(); await settings.locator('#model').selectOption('mock-fast');
    await settings.locator('#effort').selectOption('high');
    await page.screenshot({ path: info.outputPath('mobile-settings.png') });
    await page.goBack(); await expect(settings).toBeHidden();
    await expect(page.locator('#prompt')).toBeVisible();
    await expect(page.locator('#prompt')).toHaveValue('第一行\n');
    await page.locator('#send').click();
    await expect(page.locator('.message.assistant')).toContainText('你好');
    await expect(page.locator('#stop')).toBeHidden();
    await page.screenshot({ path: info.outputPath('mobile-conversation.png') });
    const threadId = decodeURIComponent(new URL(page.url()).hash.slice(1));
    await backend.call('mock/question', { threadId, questions: [{ title: '先检查哪项？', options: ['先跑测试', '先查日志'] }] });
    const question = page.locator('.question-card');
    await question.getByRole('button', { name: '先跑测试', exact: true }).click();
    await question.getByRole('button', { name: '发送回答', exact: true }).click();
    await expect(question).toContainText('回答已被 Codex 接收');
    await expect(page.locator('#stop')).toBeHidden();
    await page.locator('#prompt').fill('切换和旋转后保留的草稿');
    await page.getByRole('button', { name: '返回会话列表', exact: true }).click();
    await expect(page.locator('.mobile-sessions')).toBeVisible();
    await page.locator('.mobile-sessions [data-thread-id]').first().click();
    await expect(page.locator('#prompt')).toHaveValue('切换和旋转后保留的草稿');
    await page.setViewportSize({ width: 915, height: 412 });
    await expect(page.locator('.mobile-workspace')).toBeVisible();
    await expect(page.locator('#prompt')).toHaveValue('切换和旋转后保留的草稿');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect(page.locator('#send')).toBeInViewport();
    const desktop = await desktopContext.newPage(); await desktop.goto(app.launchUrl);
    await desktop.setViewportSize({ width: 412, height: 915 });
    await desktop.goto(app.origin + '/?ui=desktop' + new URL(page.url()).hash);
    await expect(desktop.locator('.viewer-layout')).toBeVisible();
    await expect(desktop.locator('.mobile-workspace')).toHaveCount(0);
    await expect(desktop.locator('#prompt')).toHaveValue('');
    await desktop.setViewportSize({ width: 1440, height: 900 });
    await desktop.goto(app.origin + '/?ui=mobile' + new URL(page.url()).hash);
    await expect(desktop.locator('.mobile-workspace')).toBeVisible();
    expect(errors).toEqual([]);
  } finally { await desktopContext.close(); await app.stop(); await rm(dir, { recursive: true, force: true }); }
});

test('mobile keeps host ownership and interoperates with an independent desktop browser', async ({ page, browser }, info) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'viewer-mobile-hosts-')), project = dir + '/project';
  await Promise.all([mkdir(project), mkdir(dir + '/a'), mkdir(dir + '/b')]);
  const filename = '报告 空格.pdf', bytes = Buffer.from('%PDF-1.7\nmobile remote report\n%%EOF\n');
  await writeFile(project + '/' + filename, bytes);
  await writeFile(dir + '/b/hosts.json', JSON.stringify({ id: 'host-b', name: 'Computer B', peers: [] }));
  const remoteAdapter = adapter();
  const opened: string[] = [];
  const remote = await serve({ roots: [project], dataDir: dir + '/b', runtimeDir: dir + '/run-b', port: 0, adapter: remoteAdapter, staticDir, opener: async file => { opened.push(file.path); } });
  await writeFile(dir + '/a/hosts.json', JSON.stringify({ id: 'host-a', name: 'Computer A', peers: [{ id: 'host-b', name: 'Computer B', ssh: 'test-host-b', port: Number(new URL(remote.origin).port), runtimeDir: dir + '/run-b' }] }));
  const local = await serve({ roots: [project], dataDir: dir + '/a', runtimeDir: dir + '/run-a', port: 0, adapter: adapter(), staticDir,
    hostTransport: async () => ({ origin: remote.origin, credentials: async () => JSON.parse(await readFile(dir + '/run-b/peer.json', 'utf8')), close() {} }),
  });
  const desktopContext = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.stack || error.message));
  try {
    const a = await createThread(local, project, 'A 上的任务'), b = await createThread(remote, project, 'B 上的任务');
    expect(a).toBe(b);
    await page.setViewportSize({ width: 412, height: 915 }); await page.goto(local.launchUrl);
    const row = (hostId: string) => page.locator('.mobile-sessions [data-host-id="' + hostId + '"][data-thread-id="' + a + '"]');
    await expect(row('host-a')).toBeVisible(); await expect(row('host-b')).toBeVisible();
    await page.getByRole('combobox', { name: '筛选电脑', exact: true }).selectOption('host-b');
    await expect(row('host-a')).toHaveCount(0); await expect(row('host-b')).toBeVisible();
    await page.getByRole('combobox', { name: '筛选电脑', exact: true }).selectOption('');
    await row('host-a').click(); await expect(page.locator('#send')).toBeEnabled(); await page.locator('#prompt').fill('A 的手机草稿');
    await page.getByRole('button', { name: '返回会话列表', exact: true }).click(); await row('host-b').click();
    await expect(page.locator('#send')).toBeEnabled(); await page.locator('#prompt').fill('B 的手机草稿');
    await page.getByRole('button', { name: '返回会话列表', exact: true }).click(); await row('host-a').click();
    await expect(page.locator('#prompt')).toHaveValue('A 的手机草稿');
    await page.getByRole('button', { name: '返回会话列表', exact: true }).click(); await row('host-b').click();
    await expect(page.locator('#prompt')).toHaveValue('B 的手机草稿');
    await expect(page).toHaveURL(new RegExp('#host-b/' + b + '$'));
    const upload = page.waitForResponse(response => response.request().method() === 'POST' && response.url().includes('/api/hosts/host-b/attachments?'));
    await page.locator('#files').setInputFiles({ name: '手机附件.txt', mimeType: 'text/plain', buffer: Buffer.from('from mobile to B') });
    expect((await upload).ok()).toBe(true); await expect(page.locator('#attachments')).toContainText('手机附件.txt');
    const desktop = await desktopContext.newPage(); await desktop.goto(local.launchUrl);
    await desktop.goto(local.origin + '/?ui=desktop#host-b/' + b);
    await expect(desktop.locator('#send')).toBeEnabled(); await desktop.locator('#prompt').fill('桌面自己的草稿');
    await page.locator('#prompt').fill('hold-tool'); await page.locator('#send').click();
    await expect(page.locator('#stop')).toBeVisible(); await expect(desktop.locator('#stop')).toBeVisible();
    await expect(desktop.locator('.message.user')).toContainText('hold-tool');
    await expect(desktop.locator('#prompt')).toHaveValue('桌面自己的草稿');
    await desktop.locator('#stop').click();
    await expect(page.locator('#stop')).toBeHidden(); await expect(desktop.locator('#stop')).toBeHidden();
    remoteAdapter.emit('request', { id: 'mobile-review', method: 'item/commandExecution/requestApproval', params: { threadId: b, turnId: null, itemId: 'mobile-review-tool', command: 'pwd', reason: '核对手机与电脑审批同步', availableDecisions: ['accept', 'decline', 'cancel'] } });
    const approval = page.locator('#approvals .approval');
    await expect(approval).toContainText('核对手机与电脑审批同步'); await expect(desktop.locator('#approvals .approval')).toContainText('核对手机与电脑审批同步');
    const pending = await (await page.request.get(local.origin + '/api/hosts/host-b/threads/' + b)).json();
    const approvalId = pending.requests.find((request: { params: { reason?: string } }) => request.params.reason === '核对手机与电脑审批同步').id;
    await page.screenshot({ path: info.outputPath('mobile-approval.png') });
    await approval.getByRole('button', { name: '单次允许', exact: true }).click();
    await expect(approval).toHaveCount(0); await expect(desktop.locator('#approvals .approval')).toHaveCount(0);
    const duplicate = await page.request.post(local.origin + '/api/hosts/host-b/requests/' + approvalId, { headers: { origin: local.origin }, data: { decision: 'accept', answers: {} } });
    expect(duplicate.status()).toBe(409);
    await page.locator('#prompt').fill('render-markdown\n[下载报告](<' + filename + '>)'); await page.locator('#send').click();
    await page.locator('.assistant a[data-file="' + filename + '"]').click({ modifiers: ['Control'] });
    const downloadLink = page.getByRole('link', { name: '下载到手机', exact: true });
    await expect(downloadLink).toHaveAttribute('href', /^\/api\/hosts\/host-b\/files\/download\?/);
    const downloading = page.waitForEvent('download'); await downloadLink.click(); const download = await downloading;
    expect(download.suggestedFilename()).toBe(filename);
    expect(await readFile((await download.path())!)).toEqual(bytes);
    expect(opened).toEqual([]);
    await page.keyboard.press('Escape');
    remoteAdapter.emit('notice', { method: 'turn/completed', params: { threadId: b, turn: { id: 'failed-mobile', status: 'failed', items: [], error: { message: '模拟失败：手机应显示任务原因' } } } });
    await expect(page.locator('#error')).toContainText('模拟失败：手机应显示任务原因');
    await page.getByRole('button', { name: '返回会话列表', exact: true }).click();
    await page.screenshot({ path: info.outputPath('mobile-two-hosts.png') });
    await row('host-b').click(); await remote.stop(); await expect(page.locator('#send')).toBeDisabled();
    await page.getByRole('button', { name: '返回会话列表', exact: true }).click(); await row('host-a').click();
    await expect(page.locator('#send')).toBeEnabled(); await expect(page.locator('#prompt')).toHaveValue('A 的手机草稿');
    expect(errors).toEqual([]);
  } finally { await desktopContext.close(); await local.stop(); await remote.stop(); await rm(dir, { recursive: true, force: true }); }
});
