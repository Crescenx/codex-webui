import { test, expect } from '@playwright/test';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { serve } from '../server/main.ts';
import { AppServer } from '../server/adapter.ts';

const mimeTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.webmanifest': 'application/manifest+json',
};

async function startStaticShell(distDir: string) {
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    // Simulate Cloudflare Pages SPA fallback: unknown routes (including /api/hosts) return index.html.
    const target = pathname === '/' || pathname.startsWith('/api/') ? 'index.html' : pathname.slice(1);
    const file = path.join(distDir, target);
    try {
      const content = await readFile(file);
      res.writeHead(200, { 'Content-Type': mimeTypes[path.extname(file)] || 'application/octet-stream' });
      res.end(content);
    } catch {
      res.writeHead(404); res.end('Not found');
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

// Simulates a Tailscale Serve reverse proxy injecting Host=publicOrigin and Tailscale-User-Login.
async function startTailscaleProxy(backendOrigin: string, publicOrigin: string, tsUser: string) {
  const publicHost = new URL(publicOrigin).host;
  const server = createServer((req, res) => {
    const headers: Record<string, string | string[] | undefined> = {
      ...req.headers,
      host: publicHost,
      'tailscale-user-login': tsUser,
    };
    delete headers.cookie;
    const upstream = httpRequest(new URL(req.url || '/', backendOrigin), { method: req.method, headers }, incoming => {
      res.writeHead(incoming.statusCode || 502, incoming.headers);
      incoming.pipe(res);
    });
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(upstream);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

test('pure static shell connects cross-origin to two independent nodes without gateway proxy or cookies', async ({ page }) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'viewer-standalone-e2e-'));
  const project = path.join(dir, 'project');
  await Promise.all([mkdir(project), mkdir(dir + '/a'), mkdir(dir + '/b')]);
  const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0N8AAAAASUVORK5CYII=', 'base64');
  const reportBytes = Buffer.from('%PDF-1.7\ndirect standalone download\n%%EOF\n');
  await writeFile(path.join(project, 'pixel.png'), pixel);
  await writeFile(path.join(project, 'report.pdf'), reportBytes);
  await writeFile(path.join(dir, 'a/hosts.json'), JSON.stringify({ id: 'node-a', name: 'Workstation A', peers: [] }));
  await writeFile(path.join(dir, 'b/hosts.json'), JSON.stringify({ id: 'node-b', name: 'Workstation B', peers: [] }));

  const distDir = process.env.VIEWER_TEST_STATIC_DIR ? path.resolve(process.env.VIEWER_TEST_STATIC_DIR) : path.resolve('dist');
  const shell = await startStaticShell(distDir);
  const remoteAccess = { allowedTailscaleUsers: ['alice@example.com'], allowedOrigins: [shell.origin] };
  const backendA = await serve({
    roots: [project], dataDir: dir + '/a', runtimeDir: dir + '/run-a', port: 0,
    publicOrigin: 'https://node-a.tail.test', remoteAccess,
    adapter: new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] }),
  });
  const backendB = await serve({
    roots: [project], dataDir: dir + '/b', runtimeDir: dir + '/run-b', port: 0,
    publicOrigin: 'https://node-b.tail.test', remoteAccess,
    adapter: new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] }),
  });
  const proxyA = await startTailscaleProxy(backendA.origin, 'https://node-a.tail.test', 'alice@example.com');
  const proxyB = await startTailscaleProxy(backendB.origin, 'https://node-b.tail.test', 'alice@example.com');

  const errors: string[] = [];
  page.on('pageerror', err => errors.push(err.message));

  try {
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(shell.origin + '/');

    // 1. Standalone onboarding appears with zero nodes and zero cookies.
    await expect(page.locator('.standalone-onboarding')).toBeVisible();
    await page.locator('.standalone-onboarding').getByRole('button', { name: '管理电脑', exact: true }).click();
    const dialog = page.locator('#nodes-dialog');
    await expect(dialog).toBeVisible();

    // 2. Add two independent execution nodes by direct URL.
    await dialog.locator('input[type="url"]').fill(proxyA.origin);
    await dialog.getByRole('button', { name: '连接并添加', exact: true }).click();
    await expect(dialog.locator('.nodes-list')).toContainText('Workstation A');

    await dialog.locator('input[type="url"]').fill(proxyB.origin);
    await dialog.getByRole('button', { name: '连接并添加', exact: true }).click();
    await expect(dialog.locator('.nodes-list')).toContainText('Workstation B');
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();

    // 3. Create tasks on both A and B directly from the standalone shell.
    await page.locator('#host-select').selectOption('node-a');
    await page.locator('#new').click();
    await page.locator('#folder-dialog').getByRole('button', { name: '▱ ' + project, exact: true }).click();
    await page.locator('#folder-select').click();
    await expect(page.locator('#send')).toBeEnabled();
    await page.locator('#prompt').fill('render-markdown\n![pixel](pixel.png)\n\n[report](report.pdf)');
    await page.locator('#send').click();

    // 4. Cross-origin Markdown image loads with anonymous CORS and naturalWidth === 1.
    const img = page.locator('.assistant img');
    await expect(img).toHaveAttribute('crossorigin', 'anonymous');
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBe(1);

    // 5. Cross-origin file download uses one-time download ticket and returns exact bytes.
    await page.locator('.assistant a[data-file="report.pdf"]').click();
    const card = page.locator('.reference-card');
    const downloadPromise = page.waitForEvent('download');
    await card.getByRole('button', { name: '下载文件', exact: true }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('report.pdf');
    const downloadedPath = await download.path();
    expect(await readFile(downloadedPath!)).toEqual(reportBytes);

    // 6. Cross-origin attachment upload works directly against node B.
    await page.locator('#host-select').selectOption('node-b');
    await page.locator('#new').click();
    await page.locator('#folder-dialog').getByRole('button', { name: '▱ ' + project, exact: true }).click();
    await page.locator('#folder-select').click();
    await expect(page.locator('#send')).toBeEnabled();
    await page.locator('#files').setInputFiles({ name: 'direct.png', mimeType: 'image/png', buffer: pixel });
    const attachmentImg = page.locator('#attachments img');
    await expect(attachmentImg).toHaveAttribute('crossorigin', 'anonymous');
    await expect.poll(() => attachmentImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBe(1);

    // 7. Reloading the static shell persists both nodes and stays connected without any cookies.
    await page.reload();
    await expect(page.locator('.project[data-host-id="node-a"]')).toHaveCount(1);
    await expect(page.locator('.project[data-host-id="node-b"]')).toHaveCount(1);
    expect(await page.evaluate(() => document.cookie)).toBe('');
    expect(errors).toEqual([]);
  } finally {
    await Promise.allSettled([proxyA.close(), proxyB.close(), shell.close(), backendA.stop(), backendB.stop()]);
    await rm(dir, { recursive: true, force: true });
  }
});
