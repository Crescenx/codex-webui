import { test, expect } from '@playwright/test';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { serve } from '../server/main.ts';
import { AppServer } from '../server/adapter.ts';

test('two hosts with identical paths and native IDs retain drafts, resources and live execution across switching', async ({ page, browser }) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'viewer-host-ui-')), project = dir + '/project';
  await Promise.all([mkdir(project), mkdir(dir + '/a'), mkdir(dir + '/b')]);
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0N8AAAAASUVORK5CYII=', 'base64');
  await writeFile(project + '/pixel.png', image); await writeFile(project + '/note.txt', 'remote first\nremote second');
  await writeFile(dir + '/b/hosts.json', JSON.stringify({ id: 'host-b', name: 'Computer B', peers: [] }));
  const staticDir = process.env.VIEWER_TEST_STATIC_DIR ? path.resolve(process.env.VIEWER_TEST_STATIC_DIR) : undefined;
  const remoteAdapter = new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] });
  const remote = await serve({ roots: [project], dataDir: dir + '/b', runtimeDir: dir + '/run-b', port: 0, adapter: remoteAdapter, staticDir });
  await writeFile(dir + '/a/hosts.json', JSON.stringify({ id: 'host-a', name: 'Computer A', peers: [{ id: 'host-b', name: 'Computer B', ssh: 'test-host-b', port: Number(new URL(remote.origin).port), runtimeDir: dir + '/run-b' }] }));
  const local = await serve({ roots: [project], dataDir: dir + '/a', runtimeDir: dir + '/run-a', port: 0,
    adapter: new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] }), staticDir,
    hostTransport: async () => ({ origin: remote.origin, credentials: async () => JSON.parse(await readFile(dir + '/run-b/peer.json', 'utf8')), close() {} }),
  });
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  const otherContext = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  try {
    await page.setViewportSize({ width: 1440, height: 1000 });
    const create = async (app: typeof local, name: string) => {
      const cookie = (await fetch(app.launchUrl, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0];
      const post = async (pathname: string, data: unknown) => {
        const res = await fetch(app.origin + '/api' + pathname, { method: 'POST', headers: { cookie, origin: app.origin, 'content-type': 'application/json' }, body: JSON.stringify(data) });
        expect(res.ok).toBe(true); return res.json();
      };
      const { thread } = await post('/threads', { cwd: project }); await post('/threads/' + thread.id + '/name', { name }); return thread.id as string;
    };
    const a = await create(local, 'Local task'), b = await create(remote, 'Remote task');
    expect(a).toBe(b);
    await page.goto(local.launchUrl);
    const localRow = page.locator('.project[data-host-id="host-a"] .thread');
    const remoteRow = page.locator('.project[data-host-id="host-b"] .thread');
    await expect(localRow).toHaveCount(1); await expect(remoteRow).toHaveCount(1);
    await expect(page.locator('.project')).toHaveCount(2);
    await localRow.click(); await expect(page.locator('#send')).toBeEnabled(); await page.locator('#prompt').fill('A unsent draft');
    await remoteRow.click(); await expect(page.locator('#send')).toBeEnabled(); await page.locator('#prompt').fill('B unsent draft');
    await expect(page).toHaveURL(new RegExp('#host-b/' + b + '$'));
    await localRow.click(); await expect(page.locator('#prompt')).toHaveValue('A unsent draft');
    await remoteRow.click(); await expect(page.locator('#prompt')).toHaveValue('B unsent draft');
    await page.keyboard.press('Control+f');
    await expect(page.getByRole('search', { name: '查找对话', exact: true })).toHaveCount(1);
    await expect(page.getByRole('searchbox', { name: '查找当前对话', exact: true })).toBeFocused();
    await page.keyboard.press('Escape');
    const routeBefore = page.url(); await page.locator('.skip-link').focus(); await page.keyboard.press('Enter');
    await expect(page).toHaveURL(routeBefore); await expect(page.locator('#conversation')).toBeFocused();
    await page.locator('#files').setInputFiles({ name: 'attachment.png', mimeType: 'image/png', buffer: image });
    await expect(page.locator('#attachments img')).toHaveAttribute('src', /^\/api\/hosts\/host-b\/attachments\//);
    await page.locator('#prompt').fill('hold-tool'); await page.locator('#send').click(); await expect(page.locator('#stop')).toBeVisible();
    await localRow.click(); await expect(page.locator('#prompt')).toHaveValue('A unsent draft');
    const nextComputer = await otherContext.newPage(); await nextComputer.goto(local.launchUrl);
    await nextComputer.goto(local.origin + '/#host-b/' + b);
    await expect(nextComputer.locator('#title')).toHaveText('Remote task'); await expect(nextComputer.locator('#stop')).toBeVisible();
    const snapshot = await remoteAdapter.call('thread/read', { threadId: b, includeTurns: true });
    const thread = snapshot.thread as { turns: { id: string }[] };
    expect(thread.turns).toHaveLength(1);
    await remoteAdapter.call('mock/release', { threadId: b, turnId: thread.turns[0]!.id });
    await expect(nextComputer.locator('#stop')).toBeHidden();
    await remoteRow.click(); await expect(page.locator('#stop')).toBeHidden();
    await expect(page.locator('.message.assistant')).toContainText('你好');
    await page.locator('#prompt').fill('render-markdown\n![remote image](pixel.png)\n\n[remote file](note.txt:2)'); await page.locator('#send').click();
    await expect(page.locator('.assistant img')).toHaveAttribute('src', /^\/api\/hosts\/host-b\/files\/image\?/);
    await expect.poll(() => page.locator('.assistant img').evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBe(1);
    await page.locator('.assistant a[data-file="note.txt:2"]').click();
    await expect(page.locator('.reference-card .target-line')).toHaveText('2  remote second');
    await expect(page.locator('.reference-card').getByRole('button', { name: '在 Computer B 上打开', exact: true })).toBeVisible();
    await page.locator('#new').click(); await expect(page.locator('#folder-dialog')).toBeVisible();
    await expect(page.locator('#folder-native')).toHaveCount(0); await expect(page.locator('#folder-dialog')).toContainText('Computer B');
    await page.locator('#folder-dialog').getByRole('button', { name: '关闭', exact: true }).click();
    await page.locator('#title').click();
    await page.screenshot({ path: 'test-results/viewer-two-hosts.png', fullPage: true });
    await remote.stop();
    await expect(page.locator('#connection')).not.toHaveText('已连接');
    await expect(page.locator('#send')).toBeDisabled();
    await localRow.click(); await expect(page.locator('#send')).toBeEnabled();
    await expect(page.locator('#prompt')).toHaveValue('A unsent draft');
    expect(errors).toEqual([]);
  } finally { await otherContext.close(); await local.stop(); await remote.stop(); await rm(dir, { recursive: true, force: true }); }
});
