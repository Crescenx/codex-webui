import { test, expect } from '@playwright/test';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { serve } from '../server/main.ts';
import { AppServer } from '../server/adapter.ts';

test('clipboard files queue on their owning remote host, preserve failures and leave plain text native', async ({ page }, info) => {
  const dir = await mkdtemp('/tmp/viewer-paste-queue-');
  await Promise.all([mkdir(dir + '/a'), mkdir(dir + '/b'), mkdir(dir + '/project')]);
  const makeAdapter = () => new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] });
  const staticDir = process.env.VIEWER_TEST_STATIC_DIR ? path.resolve(process.env.VIEWER_TEST_STATIC_DIR) : undefined;
  await writeFile(dir + '/b/hosts.json', JSON.stringify({ id: 'b', name: '远端 B', peers: [] }));
  const remote = await serve({ roots: [dir + '/project'], dataDir: dir + '/b', runtimeDir: dir + '/run-b', port: 0, adapter: makeAdapter(), staticDir });
  await writeFile(dir + '/a/hosts.json', JSON.stringify({ id: 'a', name: '本机 A', peers: [{ id: 'b', name: '远端 B', ssh: 'test-b', port: Number(new URL(remote.origin).port), runtimeDir: dir + '/run-b' }] }));
  const local = await serve({ roots: [dir + '/project'], dataDir: dir + '/a', runtimeDir: dir + '/run-a', port: 0, adapter: makeAdapter(), staticDir,
    hostTransport: async () => ({ origin: remote.origin, credentials: async () => JSON.parse(await readFile(dir + '/run-b/peer.json', 'utf8')), close() {} }),
  });
  const seen: string[] = [], uploaded: { id: string; name: string }[] = [];
  let release = () => {}, failMiddle = true;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const create = async (app: typeof local) => {
    const cookie = (await fetch(app.launchUrl, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0];
    const response = await fetch(app.origin + '/api/threads', { method: 'POST', headers: { cookie, origin: app.origin, 'content-type': 'application/json' }, body: JSON.stringify({ cwd: dir + '/project' }) });
    return (await response.json()).thread.id as string;
  };
  const paste = (names: string[], mode: 'files' | 'items' | 'both' = 'both') => page.locator('#prompt').evaluate((el, { names, mode }) => {
    const data = new DataTransfer();
    for (const name of names) data.items.add(new File(['contents:' + name], name, { type: 'text/plain' }));
    if (mode === 'files') Object.defineProperty(data, 'items', { value: [] });
    if (mode === 'items') Object.defineProperty(data, 'files', { value: [] });
    const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }); el.dispatchEvent(event); return event.defaultPrevented;
  }, { names, mode });
  try {
    await page.setViewportSize({ width: 1440, height: 1000 });
    const a = await create(local), b = await create(remote);
    await page.goto(local.launchUrl); await page.goto(local.origin + '/#b/' + b); await expect(page.locator('#send')).toBeEnabled();
    await page.route('**/api/hosts/b/attachments?name=*', async route => {
      const name = new URL(route.request().url()).searchParams.get('name')!; seen.push(name);
      if (name === 'first.txt') await gate;
      if (name === 'bad.txt' && failMiddle) { failMiddle = false; await route.fulfill({ status: 413, json: { error: 'controlled upload rejection' } }); return; }
      if (name === 'unknown.txt') { await route.fulfill({ status: 502, json: { error: '提交结果未知，请核对；旧消息未重发' } }); return; }
      const response = await route.fetch(); if (response.ok()) uploaded.push(await response.json()); await route.fulfill({ response });
    });
    expect(await paste(['first.txt'], 'files')).toBe(true);
    await expect.poll(() => seen).toEqual(['first.txt']);
    expect(await paste(['second.txt'], 'items')).toBe(true);
    await expect(page.locator('#attachments')).toContainText('second.txt'); await expect(page.locator('#attachments')).toContainText('等待上传');
    expect(seen).toEqual(['first.txt']);
    await page.locator('.project[data-host-id="a"] .thread').click(); await expect(page.locator('#attachments')).not.toContainText('first.txt');
    release(); await expect.poll(() => uploaded.length).toBe(2);
    await page.locator('.project[data-host-id="b"] .thread').click();
    await expect(page.locator('#attachments')).toContainText('附件发送到：远端 B'); await expect(page.locator('#attachments')).toContainText('first.txt'); await expect(page.locator('#attachments')).toContainText('second.txt');
    for (const entry of uploaded) expect(await (await page.request.get(local.origin + '/api/hosts/b/attachments/' + entry.id)).text()).toBe('contents:' + entry.name);
    expect(await paste(['both.txt'])).toBe(true); await expect.poll(() => uploaded.length).toBe(3);
    expect(seen.filter(name => name === 'both.txt')).toHaveLength(1);
    await page.locator('#prompt').fill('existing draft');
    const text = await page.locator('#prompt').evaluate(el => {
      const data = new DataTransfer(); data.setData('text/plain', '\\\\other-pc\\projects\\note.txt');
      const paste = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }); el.dispatchEvent(paste);
      const drop = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }); el.dispatchEvent(drop);
      return { paste: paste.defaultPrevented, drop: drop.defaultPrevented };
    });
    expect(text).toEqual({ paste: false, drop: false }); await expect(page.locator('#prompt')).toHaveValue('existing draft');
    expect(await paste(['before.txt', 'bad.txt', 'after.txt'])).toBe(true); await expect.poll(() => uploaded.length).toBe(5);
    await expect(page.locator('#attachments')).toContainText('bad.txt'); await expect(page.locator('#attachments')).toContainText('上传失败');
    await expect(page.locator('#attachments')).toContainText('after.txt'); await expect(page.locator('#send')).toBeDisabled();
    await page.screenshot({ path: info.outputPath('remote-paste-failure.png'), fullPage: true });
    await page.getByRole('button', { name: '重新上传 bad.txt', exact: true }).click(); await expect.poll(() => uploaded.length).toBe(6);
    await expect(page.locator('#attachments [data-upload-id]')).toHaveCount(0); await expect(page.locator('#send')).toBeEnabled();
    expect(seen.filter(name => name === 'bad.txt')).toHaveLength(2);
    expect(await paste(['unknown.txt'])).toBe(true); await expect(page.locator('#attachments')).toContainText('上传结果未知');
    expect(seen.filter(name => name === 'unknown.txt')).toHaveLength(1);
    await page.getByRole('button', { name: '移除待上传附件 unknown.txt', exact: true }).click(); await expect(page.locator('#send')).toBeEnabled();
    expect(a).toBe(b);
  } finally {
    release(); await page.unrouteAll({ behavior: 'wait' }); await local.stop(); await remote.stop(); await rm(dir, { recursive: true, force: true });
  }
});
