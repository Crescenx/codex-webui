import { viewerDocument, viewerWindow, viewerRoot, isElement, materialOpener } from './environment.ts';
import type { Preview } from './api.ts';
// One popover per mounted transcript, outside source copying. The application owns I/O.
export function installLinks(scope:HTMLElement,threadId:()=>string|undefined,report:(e:unknown)=>void, io: {
  preview: (id:string,target:string,signal?:AbortSignal)=>Promise<Preview>;
  openFile: (id:string,target:string)=>Promise<unknown>;
  revealFile: (id:string,target:string)=>Promise<unknown>;
  openLocalFile?: (id:string,target:string,reveal?:boolean)=>Promise<unknown>;
  copyWindowsPath?: (id:string,target:string)=>Promise<void>;
  sendFile?: (id:string,target:string)=>Promise<void>;
  remote?: boolean;
  hostName?: string;
  mobile?: boolean;
  downloadUrl?: (id:string,target:string)=>string;
  downloadFile?: (id:string,target:string)=>Promise<void>;
}) {
  const doc=scope.ownerDocument, win=doc.defaultView! as Window & typeof globalThis;
  const listeners = new AbortController(); let preview:AbortController|undefined;
  const card=doc.createElement('div');card.className='reference-card'+(io.mobile?' mobile-file-card':'');card.setAttribute('popover','auto');(scope.closest('.vault-assistant') || doc.body).append(card);
  let active:HTMLElement|undefined;let generation=0;let timer:ReturnType<typeof setTimeout>;let showing=false;
  const act=(name:string,fn:()=>void)=>{const b=doc.createElement('button');b.type='button';b.textContent=name;b.onclick=fn;return b;};
  async function open(target:string,id:string) {
    await (io.openLocalFile ? io.openLocalFile(id,target) : io.openFile(id,target));
  }
  async function show(el:HTMLElement) {
    if(showing)return;
    if(active===el && card.matches(':popover-open'))return;
    const id=threadId();if(!id)return; const gen=++generation;active=el;
    preview?.abort();preview=new AbortController();const signal=preview.signal;
    const target=el.dataset.file||el.dataset.external!;
    card.replaceChildren();const title=doc.createElement('code');title.textContent=target;card.append(title);
    card.append(act('复制路径 / URL',()=>{void win.navigator.clipboard.writeText(target).catch(report);}));
    if(el.dataset.file && !io.mobile)card.append(act(io.openLocalFile ? '在本机打开' : io.remote ? '在 ' + io.hostName + ' 上打开' : '使用系统默认应用打开',()=>{void open(target,id).catch(report);}));
    if(el.dataset.file && !io.mobile)card.append(act(io.openLocalFile ? '在本机文件夹中显示' : io.remote ? '在 ' + io.hostName + ' 的文件夹中显示' : '在文件夹中显示',()=>{void (io.openLocalFile ? io.openLocalFile(id,target,true) : io.revealFile(id,target)).catch(report);}));
    if(el.dataset.file && !io.mobile && io.openLocalFile && io.remote && !io.downloadFile)card.append(act('在 ' + io.hostName + ' 上打开',()=>{void io.openFile(id,target).catch(report);}));
    if(el.dataset.file && !io.mobile && io.copyWindowsPath)card.append(act('复制 Windows 路径',()=>{void io.copyWindowsPath!(id,target).catch(report);}));
    let download: HTMLAnchorElement | HTMLButtonElement | undefined;
    if (el.dataset.file && io.downloadUrl) {
      const anchor = doc.createElement('a');
      anchor.href = io.downloadUrl(id,target); anchor.download = ''; anchor.textContent = '下载到手机';
      download = anchor;
    } else if (el.dataset.file && io.downloadFile) {
      download = act(io.mobile ? '下载到手机' : '下载文件', () => { void io.downloadFile!(id,target).catch(report); });
    }
    if (download) card.append(download);
    const send = el.dataset.file && io.sendFile ? act('发送至另一台机器',()=>{void io.sendFile!(id,target).catch(report);}) : undefined;
    if(send)card.append(send);
    showing=true;
    try{if(!card.matches(':popover-open'))card.showPopover();}finally{showing=false;}
    const rect=el.getBoundingClientRect();
    card.style.left=Math.max(8,Math.min(rect.left,win.innerWidth-560))+'px';card.style.top=Math.max(8,Math.min(rect.bottom+8,win.innerHeight-330))+'px';
    if(el.dataset.file) {
      const pre=doc.createElement('pre');pre.textContent='读取预览…';card.append(pre);
      try {const result=await io.preview(id,target,signal);if(gen!==generation || signal.aborted)return;
        if(result.kind==='directory'){if(send)send.hidden=true;if(download)download.hidden=true;title.textContent=result.path;pre.textContent=io.mobile?'这是文件夹，请选择其中的文件。':'文件夹，可使用系统默认应用打开。';return;}
        pre.replaceChildren();result.lines.forEach((line:string,i:number)=>{const span=doc.createElement('span');const n=result.start+i;span.textContent=`${n}  ${line}\n`;if(n===result.line)span.className='target-line';pre.append(span);});
        title.textContent=`${result.path}:${result.line}`;
      }catch(e){if(gen===generation && !signal.aborted)pre.textContent=e instanceof Error?e.message:String(e);}
    }
  }
  const link=(target:EventTarget|null)=>isElement(target)?target.closest<HTMLElement>('a[data-file],a[data-external]'):null;
  const options={signal:listeners.signal};
  scope.addEventListener('pointerover',e=>{const el=link(e.target);if(!io.mobile && el && el!==active){clearTimeout(timer);timer=setTimeout(()=>void show(el),350);}},options);
  scope.addEventListener('pointerout',e=>{if(link(e.target)!==link(e.relatedTarget))clearTimeout(timer);},options);
  // Pointer focus is followed by click; opening here would be light-dismissed on pointerup.
  scope.addEventListener('focusin',e=>{const el=link(e.target);if(!io.mobile && el?.matches(':focus-visible'))void show(el);},options);
  scope.addEventListener('click',e=>{const el=link(e.target);if(!el?.dataset.file)return;e.preventDefault();clearTimeout(timer);const id=threadId();if(!id)return;
    if(materialOpener())void materialOpener()!(el.dataset.file).catch(report);else if(!io.mobile && (e.ctrlKey||e.metaKey))void open(el.dataset.file,id).catch(report);else void show(el);
  },options);
  scope.addEventListener('keydown',e=>{const el=link(e.target);if(el?.dataset.file && ['Enter',' '].includes(e.key)){e.preventDefault();const id=threadId();if(materialOpener())void materialOpener()!(el.dataset.file).catch(report);else if(!io.mobile && (e.ctrlKey||e.metaKey)&&id)void open(el.dataset.file,id).catch(report);else void show(el);}},options);
  card.addEventListener('toggle',()=>{if(!card.matches(':popover-open')){active=undefined;++generation;preview?.abort();}},options);
  return () => { ++generation;listeners.abort();preview?.abort();clearTimeout(timer);card.remove(); };
}
