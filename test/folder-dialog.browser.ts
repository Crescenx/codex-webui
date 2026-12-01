import { test, expect } from '@playwright/test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { serve } from '../server/main.ts';
import { AppServer } from '../server/adapter.ts';

test('desktop folder navigation, completion and creation', async ({page}) => {
  const fixture = await mkdtemp('/tmp/viewer-folders-'), root = fixture + '/projects';
  for (const name of ['alpha', 'alpine', 'reports']) await mkdir(root + '/' + name, {recursive:true});
  const app = await serve({roots:[root],dataDir:fixture+'/data',runtimeDir:fixture+'/run',port:0,
    adapter:new AppServer({command:process.execPath,args:[path.resolve('test/fake-codex.ts')]})});
  const reads: string[] = [];
  page.on('request', req => {
    const url = new URL(req.url());
    if (url.pathname === '/api/directories' && url.searchParams.has('path')) reads.push(url.searchParams.get('path')!);
  });
  const input = page.locator('#folder-location'), select = page.locator('#folder-select');
  const row = (dir: string) => page.locator('.folder[data-path="' + dir + '"]');
  const tab = (name: string) => page.getByRole('tab',{name, exact:true});
  try {
    await page.setViewportSize({width:1440,height:900});
    await page.goto(app.launchUrl); await page.locator('#welcome-new').click();
    await expect(input).toBeFocused(); await expect(row(root)).toBeVisible();
    await expect(page.locator('#folder-dialog :is(#new-model,#new-context,#new-context-help)')).toHaveCount(0);
    await tab('Windows').click(); await expect(page.locator('#folders')).toContainText('暂无已授权的 Windows 目录');
    for (const raw of ['/mnt/d/docs','D:\\docs']) {
      await tab('WSL').click(); await input.fill(raw);
      await expect(tab('Windows')).toHaveAttribute('aria-selected','true');
    }
    await input.fill('/tmp/'); await expect(tab('WSL')).toHaveAttribute('aria-selected','true');
    await expect(row(fixture)).toContainText('上级路径'); await expect(select).toBeDisabled();
    await input.press('Tab'); await expect(input).toHaveValue(fixture+'/');
    await expect(row(root)).toBeVisible(); await expect(select).toBeDisabled();
    expect(reads).toEqual([]);
    await input.press('Tab'); await expect(input).toHaveValue(root+'/');
    await expect(row(root+'/alpha')).toBeVisible(); await expect(select).toBeEnabled();
    expect(reads).toEqual([root]);
    await input.fill(root+'/a'); await expect(page.locator('.folder-entry')).toHaveCount(2);
    await expect(row(root+'/alpha')).not.toContainText(root); await expect(row(root+'/alpha')).not.toContainText('▱');
    await input.press('Tab'); await expect(input).toHaveValue(root+'/alp');
    await input.press('Tab'); await expect(input).toHaveValue(root+'/alpha/');
    await expect(page.locator('.folder-empty')).toContainText('此目录没有子文件夹');
    await page.locator('.folder-breadcrumbs').getByRole('button',{name:'projects',exact:true}).click();
    await expect(input).toHaveValue(root); await expect(page.locator('.folder-entry')).toHaveCount(3);
    await page.screenshot({path:'test-results/folder-dialog-desktop.png'});
    await input.press('ArrowUp'); await expect(row(root+'/reports')).toHaveClass(/highlighted/);
    await input.press('ArrowDown'); await expect(row(root+'/alpha')).toHaveClass(/highlighted/);
    await input.press('ArrowDown'); await input.press('Enter'); await expect(input).toHaveValue(root+'/alpine');
    await input.press('Enter'); await expect(page.locator('#folder-dialog')).toBeHidden();
    await expect(page.locator('#cwd')).toHaveText(root+'/alpine');
    await page.locator('#new').click(); await expect(page.getByRole('heading',{name:'最近使用'})).toBeVisible();
    await expect(row(root+'/alpine')).toBeVisible();
    await row(root).dblclick(); await expect(page.locator('#folder-dialog')).toBeHidden();
    await expect(page.locator('#cwd')).toHaveText(root);
  } finally { await app.stop(); await rm(fixture,{recursive:true,force:true}); }
});
