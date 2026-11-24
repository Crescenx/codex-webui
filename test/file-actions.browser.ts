import { test, expect } from '@playwright/test';
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { serve } from '../server/main.ts';
import { AppServer } from '../server/adapter.ts';
import { transferReceiver } from '../server/file-transfer.ts';
const staticDir = process.env.VIEWER_TEST_STATIC_DIR ? path.resolve(process.env.VIEWER_TEST_STATIC_DIR) : undefined;

test('file actions open on this computer and send complete files to the selected computer without duplicate copies', async ({ page, context }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'viewer-file-actions-'));
  const aRoot = root + '/project-a', bRoot = root + '/project-b';
  await Promise.all([mkdir(aRoot), mkdir(bRoot), mkdir(root + '/a'), mkdir(root + '/b')]);
  await Promise.all([writeFile(aRoot + '/report.txt', 'from computer A\n'), writeFile(bRoot + '/remote.txt', 'from computer B\n')]);
  await writeFile(root + '/b/hosts.json', JSON.stringify({ id: 'host-b', name: 'Computer B', peers: [] }));
  const bOpened: string[] = [];
  const remote = await serve({ staticDir, roots: [bRoot], dataDir: root + '/b', runtimeDir: root + '/run-b', port: 0,
    adapter: new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] }), opener: async file => { bOpened.push(file.path); } });
  await writeFile(root + '/a/hosts.json', JSON.stringify({ id: 'host-a', name: 'Computer A', peers: [{ id: 'host-b', name: 'Computer B', ssh: 'test-b', port: Number(new URL(remote.origin).port), runtimeDir: root + '/run-b' }] }));
  const local = await serve({ staticDir, roots: [aRoot], dataDir: root + '/a', runtimeDir: root + '/run-a', port: 0,
    adapter: new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] }),
    hostTransport: async () => ({ origin: remote.origin, credentials: async () => JSON.parse(await readFile(root + '/run-b/peer.json', 'utf8')), close() {} }),
    fileTransferLauncher: (_peer, metadata) => spawn(process.execPath, ['--input-type=module', '-e', transferReceiver, '--', Buffer.from(JSON.stringify(metadata)).toString('base64url')], { env: { ...process.env, XDG_STATE_HOME: root + '/receipts' }, stdio: ['pipe', 'pipe', 'pipe'] }),
  });
  try {
    await page.setViewportSize({ width: 1920, height: 1080 }); await page.goto(local.launchUrl);
    const create = await page.request.post(local.origin + '/api/threads', { headers: { origin: local.origin }, data: { cwd: aRoot } });
    const { thread } = await create.json(); await page.goto(local.origin + '/#host-a/' + thread.id);
    await expect(page.locator('#send')).toBeEnabled();
    await page.locator('#prompt').fill('render-markdown\n[report](report.txt)'); await page.locator('#send').click();
    const reference = page.locator('.assistant a[data-file="report.txt"]'); await reference.click();
    await page.getByRole('button', { name: '发送至另一台机器', exact: true }).click();
    const dialog = page.locator('#file-transfer-dialog'); await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('Computer A → Computer B');
    await expect(dialog).toContainText(bRoot + '/Inbox');
    await page.screenshot({ path: 'test-results/file-transfer-desktop.png' });
    await dialog.locator('#transfer-send').click(); await expect(dialog).toContainText('已送达');
    expect(await readFile(bRoot + '/Inbox/report.txt', 'utf8')).toBe('from computer A\n');
    expect(await readFile(aRoot + '/report.txt', 'utf8')).toBe('from computer A\n');
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    await reference.click(); await page.getByRole('button', { name: '发送至另一台机器', exact: true }).click();
    await expect(dialog).toContainText('已送达'); await expect(dialog.locator('#transfer-send')).toHaveCount(0);
    expect(await readdir(bRoot + '/Inbox')).toEqual(['report.txt']);
    await dialog.getByRole('button', { name: '另发一份', exact: true }).click();
    await dialog.getByLabel('指定项目目录', { exact: true }).check(); await dialog.locator('#transfer-directory').fill(bRoot);
    await dialog.locator('#transfer-send').click(); await expect(dialog).toContainText('已送达');
    expect(await readFile(bRoot + '/report.txt', 'utf8')).toBe('from computer A\n');
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();

    // Keep the operation identity even when browser storage rejects its receipt.
    await writeFile(aRoot + '/storage-full.txt', 'one copy despite unavailable browser storage\n');
    const originalStorageSet = await page.evaluateHandle(() => {
      const set = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key === 'viewer-file-transfers') throw new DOMException('storage full', 'QuotaExceededError');
        return set.call(this, key, value);
      };
      return set;
    });
    const storageBlockedSends: string[] = [];
    page.on('request', request => {
      if (request.method() === 'POST' && request.url().endsWith('/api/files/send') && request.postDataJSON()?.target === 'storage-full.txt') storageBlockedSends.push(request.postDataJSON().operationId);
    });
    await expect(page.locator('#send')).toBeEnabled();
    await page.locator('#prompt').fill('render-markdown\n[storage receipt](storage-full.txt)'); await page.locator('#send').click();
    const storageReference = page.locator('.assistant a[data-file="storage-full.txt"]');
    await storageReference.click(); await page.getByRole('button', { name: '发送至另一台机器', exact: true }).click();
    await dialog.locator('#transfer-send').click(); await expect(dialog).toContainText('已送达');
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    await storageReference.click(); await page.getByRole('button', { name: '发送至另一台机器', exact: true }).click();
    await expect(dialog).toContainText('已送达'); await expect(dialog).toContainText(bRoot + '/Inbox/storage-full.txt');
    await expect(dialog.locator('#transfer-send')).toHaveCount(0); expect(storageBlockedSends).toHaveLength(1);
    expect((await readdir(bRoot + '/Inbox')).sort()).toEqual(['report.txt', 'storage-full.txt']);
    expect(await readFile(bRoot + '/Inbox/storage-full.txt', 'utf8')).toBe('one copy despite unavailable browser storage\n');
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    await page.evaluate(set => { Storage.prototype.setItem = set; }, originalStorageSet); await originalStorageSet.dispose();

    await writeFile(aRoot + '/rejected.txt', 'accepted only after retry\n');
    await expect(page.locator('#send')).toBeEnabled();
    await page.locator('#prompt').fill('render-markdown\n[delayed rejection](rejected.txt)'); await page.locator('#send').click();
    let releaseRejection!: () => void, requestStarted!: () => void;
    const rejectionGate = new Promise<void>(resolve => { releaseRejection = resolve; });
    const requestPending = new Promise<void>(resolve => { requestStarted = resolve; });
    await page.route('**/api/files/send', async route => {
      requestStarted(); await rejectionGate;
      await route.fulfill({ status: 403, json: { error: 'Source authorization rejected' } });
    });
    const rejectedReference = page.locator('.assistant a[data-file="rejected.txt"]');
    await rejectedReference.click(); await page.getByRole('button', { name: '发送至另一台机器', exact: true }).click();
    await dialog.locator('#transfer-send').click(); await requestPending;
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    const rejectedResponse = page.waitForResponse(response => response.url().endsWith('/api/files/send') && response.status() === 403);
    releaseRejection(); await rejectedResponse;
    await page.unroute('**/api/files/send');
    await rejectedReference.click(); await page.getByRole('button', { name: '发送至另一台机器', exact: true }).click();
    await expect(dialog.locator('#transfer-send')).toBeEnabled();
    await dialog.locator('#transfer-send').click(); await expect(dialog).toContainText('已送达');
    expect(await readFile(bRoot + '/Inbox/rejected.txt', 'utf8')).toBe('accepted only after retry\n');
    expect((await readdir(bRoot + '/Inbox')).sort()).toEqual(['rejected.txt', 'report.txt', 'storage-full.txt']);
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();

    const credentials = JSON.parse(await readFile(root + '/run-b/peer.json', 'utf8'));
    const createdRemote = await fetch(remote.origin + '/api/threads', { method: 'POST', headers: { authorization: 'Bearer ' + credentials.token, origin: remote.origin, 'content-type': 'application/json' }, body: JSON.stringify({ cwd: bRoot }) });
    const remoteThread = (await createdRemote.json()).thread;
    await page.goto(local.origin + '/#host-b/' + remoteThread.id); await expect(page.locator('#send')).toBeEnabled();
    await page.locator('#prompt').fill('render-markdown\n[remote file](remote.txt)'); await page.locator('#send').click();
    const mounted: unknown[] = [];
    await page.route('**/api/files/open-mounted', route => { mounted.push(route.request().postDataJSON()); return route.fulfill({ json: { path: '\\\\wsl.localhost\\Ubuntu\\Workstations\\B\\remote.txt' } }); });
    await page.locator('.assistant a[data-file="remote.txt"]').click();
    await page.getByRole('button', { name: '在本机打开', exact: true }).click();
    await expect.poll(() => mounted.length).toBe(1);
    expect(mounted[0]).toEqual({ hostId: 'host-b', path: bRoot + '/remote.txt', reveal: false, resolveOnly: false });
    expect(bOpened).toEqual([]);
    await page.getByRole('button', { name: '在本机文件夹中显示', exact: true }).click();
    await expect.poll(() => mounted.length).toBe(2);
    expect(mounted[1]).toEqual({ hostId: 'host-b', path: bRoot + '/remote.txt', reveal: true, resolveOnly: false });
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.getByRole('button', { name: '复制 Windows 路径', exact: true }).click();
    await expect.poll(() => mounted.length).toBe(3);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('\\\\wsl.localhost\\Ubuntu\\Workstations\\B\\remote.txt');
    await page.getByRole('button', { name: '在 Computer B 上打开', exact: true }).click();
    await expect.poll(() => bOpened).toEqual([bRoot + '/remote.txt']);
  } finally { await local.stop(); await remote.stop(); await rm(root, { recursive: true, force: true }); }
});
