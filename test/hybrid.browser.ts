import {test,expect} from '@playwright/test';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import {serve} from '../server/main.ts';
import {AppServer} from '../server/adapter.ts';

test('native children and legacy managed history share the read-only subagent panel',async({page})=>{
  const dir=await mkdtemp('/tmp/viewer-hybrid-browser-');
  await mkdir(dir+'/project',{recursive:true});
  await mkdir(dir+'/data',{recursive:true});
  const parentId='thread-1',legacyId='legacy-child';
  const db=new DatabaseSync(dir+'/data/hybrid.sqlite');
  db.exec('CREATE TABLE conversations(id TEXT PRIMARY KEY,data TEXT NOT NULL)');
  db.prepare('INSERT INTO conversations VALUES (?,?)').run(parentId,JSON.stringify({
    id:parentId,active:parentId,bindings:[{runtimeId:'codex',sessionId:parentId,cursor:0}],
    snapshot:{id:parentId,cwd:dir+'/project',status:{type:'idle'},turns:[]},handoffs:[],inherited:[],
  }));
  db.prepare('INSERT INTO conversations VALUES (?,?)').run(legacyId,JSON.stringify({
    id:legacyId,active:legacyId,bindings:[{runtimeId:'codex',sessionId:legacyId,cursor:0}],
    snapshot:{id:legacyId,cwd:dir+'/data/agent-workspaces/removed/work',status:{type:'idle'},turns:[{id:'t1',status:'completed',items:[{id:'a1',type:'agentMessage',text:'历史只读结果'}]}]},
    handoffs:[],inherited:[],
    agent:{parentId,task:'Legacy inspection',workspace:{root:dir+'/data/agent-workspaces/removed',cwd:dir+'/data/agent-workspaces/removed/work',source:dir+'/project',excluded:[]},state:'completed',resultRevision:1,deliveredRevision:1},
  }));
  db.close();
  const adapter=new AppServer({command:process.execPath,args:[path.resolve('test/fake-codex.ts')]});
  const app=await serve({roots:[dir+'/project'],dataDir:dir+'/data',runtimeDir:dir+'/run',port:0,adapter});
  try{
    await page.setViewportSize({width:1920,height:1080});await page.goto(app.launchUrl);
    const post=async(route:string,data:unknown)=>{const r=await page.request.post(app.origin+'/api'+route,{headers:{origin:app.origin},data});expect(r.ok()).toBeTruthy();return r.json();};
    const {thread}=await post('/threads',{cwd:dir+'/project'});
    expect(thread.id).toBe(parentId);
    await page.goto(app.origin+'/#'+thread.id);await expect(page.locator('#send')).toBeEnabled();
    await page.locator('#prompt').fill('preserved draft');
    await expect(page.locator('#handoff-toggle')).toHaveCount(0);
    await adapter.call('mock/agent',{threadId:thread.id,id:'native-child'});
    await page.locator('#agents-toggle').click();
    await expect(page.locator('[data-agent-id="native-child"]')).toBeVisible();
    await page.locator(`[data-agent-id="${legacyId}"]`).click();
    await expect(page.locator('.agent-detail')).toContainText('历史只读');
    await expect(page.locator('.agent-detail')).toContainText('历史只读结果');
    await expect(page.locator('.agent-controls')).toHaveCount(0);
    await page.locator('#agents-toggle').click();
    await expect(page.locator('#prompt')).toHaveValue('preserved draft');
    await page.screenshot({path:'test-results/hybrid-desktop.png'});
  }finally{await app.stop();await rm(dir,{recursive:true,force:true});}
});
