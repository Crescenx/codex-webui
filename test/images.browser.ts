import { test, expect } from '@playwright/test';
import { mkdtemp, mkdir, writeFile, symlink, truncate, rm } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { serve } from '../server/main.ts';
import { AppServer } from '../server/adapter.ts';

test('local Markdown images load, fit widescreen and copy source within file permissions', async ({ page, context }) => {
  const dir = await mkdtemp('/tmp/viewer-images-'), root = path.join(dir, 'project'); await mkdir(root);
  const file = '中文 plot.png';
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  await writeFile(path.join(root, file), png); await writeFile(path.join(root, '.hidden.png'), png);
  await writeFile(path.join(dir, 'outside.png'), png); await symlink(path.join(dir, 'outside.png'), path.join(root, 'escape.png'));
  await writeFile(path.join(root, 'fake.png'), '<html>not an image</html>');
  await writeFile(path.join(root, 'large.png'), png); await truncate(path.join(root, 'large.png'), 25 * 1024 * 1024 + 1);
  const app = await serve({ roots: [root], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0,
    adapter: new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] }) });
  try {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: app.origin });
    await page.goto(app.launchUrl);
    const created = await (await page.request.post(app.origin + '/api/threads', { headers: { origin: app.origin }, data: { cwd: root } })).json();
    const id = created.thread.id; await page.goto(app.origin + '/#' + id);
    const imageUrl = (target: string) => app.origin + '/api/files/image?' + new URLSearchParams({ threadId: id, target });
    expect((await fetch(imageUrl(file))).status).toBe(401);
    const good = await page.request.get(imageUrl(file)); expect(good.status()).toBe(200);
    expect(good.headers()['content-type']).toBe('image/png'); expect(await good.body()).toEqual(png);
    for (const [target, status] of [['.hidden.png', 403], ['../outside.png', 403], ['escape.png', 403], ['fake.png', 415], ['large.png', 413], ['missing.png', 404]] as const) {
      expect((await page.request.get(imageUrl(target))).status(), target).toBe(status);
    }
    const source = `曲线如下。\n\n![绝对路径](${pathToFileURL(path.join(root, file))})\n\n![相对路径](<${file}>)\n\n![缺失图片](missing.png)\n\n![远程图片](https://example.com/tracker.png)`;
    let remoteRequests = 0; page.on('request', r => { if (r.url().startsWith('https://example.com/')) remoteRequests++; });
    await expect(page.locator('#send')).toBeEnabled(); await page.locator('#prompt').fill('render-markdown\n' + source); await page.locator('#send').click();
    await expect(page.locator('#stop')).toBeHidden();
    const images = page.locator('.assistant .markdown img'); await expect(images).toHaveCount(2);
    await expect.poll(() => images.evaluateAll(nodes => nodes.every(n => (n as HTMLImageElement).naturalWidth > 0))).toBe(true);
    await expect(page.locator('.assistant .markdown')).toContainText('图片无法读取：缺失图片');
    expect(remoteRequests).toBe(0);
    await page.getByRole('button', { name: '复制 Markdown', exact: true }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(source);
    await images.first().focus(); await page.keyboard.press('Enter');
    const lightbox = page.getByRole('dialog', { name: '大图预览' });
    await expect(lightbox).toBeVisible();
    await expect(lightbox.getByRole('link', { name: '下载原图' })).toBeVisible();
    await page.keyboard.press('Escape'); await expect(lightbox).toBeHidden();
    await expect(images.first()).toBeFocused();
    const copied = await page.locator('.assistant .markdown').evaluate(el => {
      const range = document.createRange(); range.selectNodeContents(el); const selection = getSelection()!; selection.removeAllRanges(); selection.addRange(range);
      const data = new DataTransfer(); el.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, clipboardData: data })); selection.removeAllRanges(); return data.getData('text/plain');
    });
    expect(copied).toContain(`![绝对路径](${pathToFileURL(path.join(root, file))})`); expect(copied).toContain('![缺失图片](missing.png)');
    // Force a wide intrinsic layout without relying on a new image fixture or dependency.
    await images.first().evaluate(el => el.setAttribute('width', '1600'));
    await page.setViewportSize({ width: 1920, height: 844 });
    expect(await images.first().evaluate(el => el.getBoundingClientRect().width <= el.parentElement!.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.reload(); await expect(page.locator('.assistant .markdown img')).toHaveCount(2);
    await expect.poll(() => page.locator('.assistant .markdown img').evaluateAll(nodes => nodes.every(n => (n as HTMLImageElement).naturalWidth > 0))).toBe(true);
    // Overwriting a referenced file must reach a new reply even while its old image is mounted.
    const replacement = await page.evaluate(() => {
      const canvas = document.createElement('canvas'); canvas.width = 2; canvas.height = 1;
      const ctx = canvas.getContext('2d')!; ctx.fillStyle = 'blue'; ctx.fillRect(0, 0, 2, 1);
      return canvas.toDataURL('image/png').split(',')[1]!;
    });
    await writeFile(path.join(root, file), Buffer.from(replacement, 'base64'));
    const latestSource = `![最新图片](<${root}/${file}>)`;
    await page.locator('#prompt').fill('render-markdown\n' + latestSource); await page.locator('#send').click();
    await expect(page.locator('#stop')).toBeHidden();
    const latest = page.locator('.assistant .markdown img[alt="最新图片"]');
    await expect(latest).toHaveCount(1);
    await expect.poll(() => latest.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(2);
    await page.reload();
    await expect.poll(() => page.locator('.assistant .markdown img').evaluateAll(nodes => nodes.length === 3 && nodes.every(n => (n as HTMLImageElement).naturalWidth === 2))).toBe(true);
  } finally { await app.stop(); await rm(dir, { recursive: true, force: true }); }
});

for (const mobile of [false, true]) {
  test('generated and viewed images offer the same previews on ' + (mobile ? 'mobile' : 'desktop'), async ({ page, context }) => {
    await page.setViewportSize(mobile ? { width: 360, height: 800 } : { width: 1280, height: 720 });
    const dir = await mkdtemp('/tmp/viewer-generated-browser-'), root = dir + '/project';
    await mkdir(root);
    const adapter = new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] });
    const agyHome = dir + '/data/antigravity-app-server', priorHome = process.env.AGY_APP_SERVER_HOME;
    process.env.AGY_APP_SERVER_HOME = agyHome;
    const app = await serve({ roots: [root], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0, adapter }).finally(() => {
      if (priorHome === undefined) delete process.env.AGY_APP_SERVER_HOME;
      else process.env.AGY_APP_SERVER_HOME = priorHome;
    });
    try {
      await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: app.origin });
      await page.goto(app.launchUrl + (mobile ? '&ui=mobile' : ''));
      const created = await page.request.post(app.origin + '/api/threads', { headers: { origin: app.origin }, data: { cwd: root } });
      expect(created.ok()).toBe(true);
      const id = (await created.json()).thread.id;
      const images = path.join(agyHome, 'generated-images', id);
      const uploads = path.join(agyHome, 'app-core', id, '.gemini', 'antigravity-ide', 'brain', id, '.user_uploaded');
      await mkdir(images, { recursive: true });
      await mkdir(uploads, { recursive: true });
      const image = images + '/transparent.png', portrait = images + '/portrait.png', input = uploads + '/reference.png';
      async function writePng(file: string, width: number, height: number) {
        const encoded = await page.evaluate(({ width, height }) => {
          const canvas = document.createElement('canvas');
          canvas.width = width; canvas.height = height;
          const ctx = canvas.getContext('2d')!;
          ctx.fillStyle = '#9c754e';
          ctx.fillRect(0, 0, width / 2, height);
          return canvas.toDataURL('image/png').split(',')[1]!;
        }, { width, height });
        await writeFile(file, Buffer.from(encoded, 'base64'));
      }
      await writePng(image, 2048, 2048);
      await writePng(portrait, 1024, 2048);
      await writePng(input, 1, 1);
      const { turn } = await adapter.call('mock/turn', { threadId: id, items: [
        { id: 'inspect', type: 'imageView', path: portrait },
        { id: 'draw', type: 'imageGeneration', status: 'completed', savedPath: image, prompt: 'A transparent cutout', inputImages: [{ path: input }], model: 'gemini-nano-banana-3', aspectRatio: '1:1' },
        { id: 'missing', type: 'imageGeneration', status: 'completed', savedPath: images + '/missing.png' },
        { id: 'failed', type: 'imageGeneration', status: 'failed', failure: { message: '生成服务出错' } },
        { id: 'cancelled', type: 'imageGeneration', status: 'cancelled', result: '用户已中止' },
      ] });
      await page.goto(app.origin + '/' + (mobile ? '?ui=mobile' : '') + '#' + id);
      const imageCard = page.locator('.image-generation').filter({ hasText: 'Nano Banana 3' });
      await expect(imageCard).toBeVisible();
      await expect(imageCard).toContainText('编辑图片');
      await expect(imageCard.getByRole('button', { name: '大图预览：reference.png' })).toBeVisible();
      await expect.poll(() => imageCard.locator('img').evaluateAll(nodes => nodes.length === 2 && nodes.every(n => (n as HTMLImageElement).naturalWidth > 0))).toBe(true);
      await expect(page.getByText('图片无法读取：missing.png')).toBeVisible();
      await expect(page.getByText('生成服务出错')).toBeVisible();
      await expect(page.getByText('用户已中止')).toBeVisible();
      await imageCard.getByText('查看 Prompt').click();
      await expect(imageCard.getByText('A transparent cutout')).toBeVisible();
      await imageCard.getByRole('button', { name: '复制路径' }).click();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(image);
      await imageCard.getByRole('button', { name: '大图预览', exact: true }).click();
      const lightbox = page.getByRole('dialog', { name: '大图预览' });
      await expect(lightbox).toBeVisible();
      async function expectFits(width: number, height: number) {
        const stage = lightbox.locator('.image-lightbox-stage');
        const preview = stage.locator('img');
        await expect.poll(() => preview.evaluate(img => [(img as HTMLImageElement).naturalWidth, (img as HTMLImageElement).naturalHeight])).toEqual([width, height]);
        const bounds = await stage.evaluate(el => {
          const image = el.querySelector('img')!.getBoundingClientRect();
          const stage = el.getBoundingClientRect();
          return { width: image.width - stage.width, height: image.height - stage.height,
            bottom: image.bottom - stage.bottom, right: image.right - stage.right,
            top: stage.top - image.top, left: stage.left - image.left };
        });
        for (const [edge, overflow] of Object.entries(bounds)) {
          expect.soft(overflow, width + '×' + height + ' image overflow on ' + edge).toBeLessThanOrEqual(1);
        }
      }
      await expectFits(2048, 2048);
      const downloadEvent = page.waitForEvent('download');
      await lightbox.getByRole('link', { name: '下载原图' }).click();
      expect((await downloadEvent).suggestedFilename()).toBe('transparent.png');
      await lightbox.getByRole('button', { name: '关闭' }).click();
      await expect(lightbox).toBeHidden();
      await page.getByRole('button', { name: /思考与工具/ }).click();
      const imageView = page.locator('.image-view');
      const thumbnails = [imageCard.locator('img[alt="transparent.png"]'), imageView.locator('img')];
      for (const thumbnail of thumbnails) {
        await expect.poll(() => thumbnail.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
      }
      const sources = await Promise.all(thumbnails.map(thumbnail => thumbnail.evaluate(img => {
        img.dataset.originalThumbnail = 'true';
        return (img as HTMLImageElement).src;
      })));
      let imageRequests = 0;
      const trackImageRequest = (request: import('@playwright/test').Request) => {
        const url = new URL(request.url());
        if (url.pathname === '/api/files/image' && [image, portrait].includes(url.searchParams.get('target') || '')) imageRequests++;
      };
      page.on('request', trackImageRequest);
      const refresh = structuredClone(turn) as { id: string; status: string; items: { id: string; failure?: unknown }[] };
      refresh.items.find(item => item.id === 'failed')!.failure = { message: '图像记录已刷新' };
      adapter.emit('notice', { method: 'turn/completed', params: { threadId: id, turn: refresh } });
      await expect(page.getByText('图像记录已刷新', { exact: true })).toBeVisible();
      for (const [index, thumbnail] of thumbnails.entries()) {
        expect.soft(await thumbnail.getAttribute('data-original-thumbnail')).toBe('true');
        expect.soft(await thumbnail.evaluate(img => (img as HTMLImageElement).src)).toBe(sources[index]);
      }
      expect.soft(imageRequests).toBe(0);
      page.off('request', trackImageRequest);
      await imageView.getByRole('button', { name: '大图预览：portrait.png' }).click();
      await expect(lightbox).toBeVisible();
      await expectFits(1024, 2048);
      if (mobile) {
        expect(await lightbox.evaluate(el => el.getBoundingClientRect().width <= innerWidth && el.scrollWidth <= el.clientWidth)).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      }
      await lightbox.locator('.image-lightbox-stage').click({ position: { x: 2, y: 2 } });
      await expect(lightbox).toBeHidden();
      await imageView.getByRole('button', { name: '大图预览：portrait.png' }).click();
      await expect(lightbox).toBeVisible();
      await page.mouse.click(1, 1);
      await expect(lightbox).toBeHidden();
    } finally { await app.stop(); await rm(dir, { recursive: true, force: true }); }
  });
}
