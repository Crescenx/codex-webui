import { test, expect } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { AppServer } from '../server/adapter.ts';
import { serve } from '../server/main.ts';
import type { Obj } from '../shared/protocol.ts';
const staticDir=process.env.VIEWER_TEST_STATIC_DIR?path.resolve(process.env.VIEWER_TEST_STATIC_DIR):undefined;

test('an ongoing hybrid Goal in another session cannot leave a global error banner', async ({page},testInfo) => {
  const dir=await mkdtemp('/tmp/viewer-hybrid-goal-ui-');
  const adapter=new AppServer({command:process.execPath,args:[path.resolve('test/fake-codex.ts')]}),google=new AppServer({command:process.execPath,args:[path.resolve('test/fake-codex.ts')]});
  const app=await serve({staticDir,roots:[dir],dataDir:dir+'/data',runtimeDir:dir+'/run',port:0,adapter,antigravity:google});
  const mapEvent=app.hybrid.event.bind(app.hybrid);let legacyGoalIds=false;
  app.hybrid.event=notice=>{const event=mapEvent(notice);return event && legacyGoalIds && notice.method==='thread/goal/updated'?{...event,params:{...event.params,goal:notice.params.goal}}:event;};
  try {
    await page.setViewportSize({width:1440,height:900});await page.goto(app.launchUrl);
    const post=async(route:string,data:Obj)=>{const response=await page.request.post(app.origin+'/api'+route,{headers:{origin:app.origin},data});expect(response.ok()).toBe(true);return response.json();};
    const {thread:background}=await post('/threads',{cwd:dir,runtimeId:'antigravity'});
    const native=await app.hybrid.selectModel(background.id,{model:'mock',effort:'medium',mode:'default'});
    await post('/threads/'+background.id+'/goal',{objective:'keep the background Goal running'});
    const {thread:foreground}=await post('/threads',{cwd:dir});
    await page.goto(app.origin+'/#'+foreground.id);
    await expect(page.locator('#model')).toBeEnabled();
    const turn={id:'waiting',status:'inProgress',items:[]};
    const notice=(method:string,params:Obj)=>adapter.emit('notice',{method,params:{threadId:foreground.id,...params}});
    notice('turn/started',{turn});await expect(page.getByText('Codex 已接收，正在等待首次输出…')).toBeVisible();
    notice('error',{turnId:turn.id,willRetry:true,error:{message:'Broken pipe'}});
    await expect(page.getByText('Codex 正在重试连接 · Broken pipe')).toBeVisible();
    notice('turn/completed',{turn:{...turn,status:'completed'}});await expect(page.getByText(/正在重试连接/)).toHaveCount(0);
    await page.goto(app.origin+'/#'+background.id);await expect(page.locator('#goal-state')).toContainText('Goal · 进行中');
    legacyGoalIds=true;
    await adapter.call('mock/goal',{threadId:native.id,tokensUsed:150});
    await expect(page.locator('#goal-state')).toContainText('150 / 无上限');await expect(page.locator('#goal-state')).not.toContainText('待同步');
    await expect(page.locator('#error')).toBeHidden();
    await page.locator(`[data-thread-id="${foreground.id}"]`).click();await expect(page.locator('#model')).toBeEnabled();
    await adapter.call('mock/goal',{threadId:native.id,tokensUsed:200});
    const {goal}=await adapter.call('thread/goal/get',{threadId:native.id});
    adapter.emit('notice',{method:'thread/goal/updated',params:{threadId:native.id,goal:{...goal as Obj,threadId:'foreign-native'}}});
    await adapter.call('thread/name/set',{threadId:foreground.id,name:'foreground after background update'});
    await expect(page.locator('#title')).toHaveText('foreground after background update');
    await expect(page.locator('#error')).toBeHidden();await expect(page.locator('#goal-state')).toHaveCount(0);
    await adapter.call('mock/goal',{threadId:native.id,tokensUsed:300});
    await adapter.call('thread/name/set',{threadId:foreground.id,name:'foreground after Goal recovery'});
    await expect(page.locator('#title')).toHaveText('foreground after Goal recovery');await expect(page.locator('#error')).toBeHidden();
    await page.locator(`[data-thread-id="${background.id}"]`).click();
    await expect(page.locator('#goal-state')).toContainText('Goal · 进行中');await expect(page.locator('#goal-state')).toContainText('300 / 无上限');
    await expect(page.locator('#goal-state')).not.toContainText('待同步');await expect(page.locator('#error')).toBeHidden();
    await page.locator(`[data-thread-id="${foreground.id}"]`).click();
    await expect(page.locator('#title')).toHaveText('foreground after Goal recovery');await expect(page.locator('#error')).toBeHidden();
    const status=await (await page.request.get(app.origin+'/api/threads/'+background.id+'/goal')).json();
    expect(status.goal.status).toBe('active');
    await page.screenshot({path:testInfo.outputPath('hybrid-goal-background-no-banner.png')});
  } finally {await app.stop();await rm(dir,{recursive:true,force:true});}
});

test('idle model round trip restores effort and speed after reloading',async({page})=>{
  const dir=await mkdtemp('/tmp/viewer-picker-presets-');
  const make=()=>new AppServer({command:process.execPath,args:[path.resolve('test/fake-codex.ts')]});
  const app=await serve({staticDir,roots:[dir],dataDir:dir+'/data',runtimeDir:dir+'/run',port:0,adapter:make(),antigravity:make()});
  try{
    await page.goto(app.launchUrl);
    const r=await page.request.post(app.origin+'/api/threads',{headers:{origin:app.origin},data:{cwd:dir,model:'mock'}});
    expect(r.ok()).toBeTruthy();const {thread}=await r.json();
    await page.goto(app.origin+'/#'+thread.id);await expect(page.locator('#model')).toBeEnabled();
    await page.locator('#effort').selectOption('high');await page.locator('#service-tier').selectOption('priority');
    async function select(model:string){
      const response=page.waitForResponse(r=>r.url().endsWith('/'+thread.id+'/model')&&r.request().method()==='POST');
      await page.locator('#model').selectOption(model);
      expect((await response).ok()).toBeTruthy();await expect(page.locator('#model')).toHaveValue(model);
    }
    await expect(page.getByRole('button',{name:/切到 Antigravity|切到 Codex|换端接手/})).toHaveCount(0);
    await select('antigravity/mock');await expect(page.locator('#effort')).toHaveValue('high');
    await expect(page.locator('#service-tier')).toHaveCount(0);
    await expect(page.locator('#error')).toBeHidden();await page.reload();
    await expect(page.locator('#model')).toHaveValue('antigravity/mock');await expect(page.locator('#model')).toBeEnabled();
    await select('mock');await expect(page.locator('#effort')).toHaveValue('high');await expect(page.locator('#service-tier')).toHaveValue('priority');
  }finally{await app.stop();await rm(dir,{recursive:true,force:true});}
});
