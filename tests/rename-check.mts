import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { parseHTML } from 'linkedom';

type Request = { tabId: number; method: string; url: string; requestId: string; requestBody: {raw: {bytes: ArrayBuffer}[]} };
type Completion = { tabId: number; url: string; requestId: string; statusCode: number };
type ProbeOptions = { action: string; url: string; operationId: string; title: string; previousTitle?: string };
type Result = {ok: boolean; reason?: string; clicked?: boolean; ready?: boolean; waiting?:boolean;retryable?:boolean; streaming?:boolean; title?: string; conversationId?: string};
type Stored = {id: string; stage: string; sourceUrl: string; targetUrl: string; sentAt: number; naming: unknown; titleStatus?: string; titleReason?: string; previousTitle?: string; titleSaveStartedAt?: number; titlePreviousTargetUrl?: string; titleTargetAlias?: string; titleRetryable?:boolean;titleRetryAfter?:number;titlePrepareAttempts?:number;titlePreparationVersion?:number;titlePreparationTitle?:string;titleRefusalRetries?:number;titleNativeReadinessUnavailable?:boolean};
type Mode = 'readiness-race' | 'late-ack' | 'success' | 'no-ack' | 'failed-ack' | 'wrong-request' | 'wrong-path' | 'split-utf8' | 'wrong-cache' | 'missing-cache' | 'error-cache' | 'unsaved' | 'navigate' | 'deadline' | 'optimistic' | 'temporary-to-server' | 'wrong-alias' | 'query-normalization' | 'plural' | 'plural-post' | 'plural-wrong-id' | 'plural-wrong-title' | 'plural-failed-ack' | 'plural-get' | 'plural-wrong-tab' | 'native' | 'native-wrong-id' | 'native-wrong-title' | 'native-patch' | 'native-failed-ack' | 'native-wrong-tab' | 'streaming' | 'late-menu' | 'no-header' | 'sidebar-no-header' | 'sidebar-hidden-no-header' | 'sidebar-outside-header' | 'sidebar-menu' | 'sidebar-svg' | 'sidebar-inline' | 'sidebar-inline-blur' | 'sidebar-inline-blur-delayed' | 'sidebar-inline-blur-late-request' | 'sidebar-inline-no-ack' | 'sidebar-inline-owner-edit' | 'sidebar-hidden' | 'sidebar-wrong-chat' | 'sidebar-hidden-delayed-cancel' | 'sidebar-modal' | 'sidebar-native-title' | 'sidebar-stale-visible' | 'sidebar-stale-title' | 'sidebar-stale-no-ack' | 'sidebar-stale-failed-ack';
const sourceUrl = 'https://chatgpt.com/c/source';
const targetUrl = 'https://chatgpt.com/c/target';
const temporaryUrl='https://chatgpt.com/c/local-chatgpt%3Alocal-target-id';
const expectedTitle = 'Original (1)';
const evidence = JSON.parse(readFileSync('tests/fixtures/title-header.json','utf8')) as {title:string;header:string};
const menuEvidence = JSON.parse(readFileSync('tests/fixtures/title-menu.json','utf8')) as {html:string}[];
const dialogEvidence = JSON.parse(readFileSync('tests/fixtures/title-dialog.json','utf8')) as {html:string};
const scripts = ['handoff-title.js','chat-title-probe.js','handoff-renamer.js'].map(name => readFileSync(`extension/${name}`,'utf8'));

function harness(mode: Mode = 'success') {
  const {document,window} = parseHTML(`<html><head><title>${evidence.title}</title></head><body>${evidence.header}<main><form data-composer-body><div contenteditable="true">Owner draft\nKeep this exact</div><button type="submit">Send</button></form></main></body></html>`);
  Object.defineProperty(window.HTMLElement.prototype,'getClientRects',{value(){return this.hidden ? [] : [{width:240,height:32}];},configurable:true});
  let time = 100, inspections = 0, readinessRaced = false;
  const location = {href:mode==='temporary-to-server'?temporaryUrl:mode==='query-normalization'?`${targetUrl}/?model=pro#latest`:targetUrl};
  const events: Record<string,unknown>[] = [];
  const storage: Record<string,unknown> = {};
  const storageWrites: Record<string,unknown>[] = [];
  let opened = 0, selected = 0, saved = 0, sent = 0, cancels = 0;
  let clickAt = 0;
  let delayedCompletion:(()=>void)|null=null;
  let journalHook:((event:Record<string,unknown>)=>void|Promise<void>)|null=null,inspectHook:(()=>void)|null=null,fillRefused=false;
  const handoffWrites=new Map<number,Promise<unknown>>();let transientFill=false;
  let menuReady=mode!=='late-menu'&&!mode.startsWith('sidebar-');
  const sourceTitle=mode==='split-utf8'?'Задача 🦊':'Original';
  const before: ((value: Request)=>void)[] = [], complete: ((value: Completion)=>void)[] = [];
  const failure: ((value: unknown)=>void)[] = [];
  const share = Array.from(document.querySelectorAll('header button')).find(n=>n.textContent?.includes('Поделиться')) as unknown as Record<string,unknown>;
  const readiness = {conversationId:mode==='wrong-alias'?'local-chatgpt:other-local-id':'local-chatgpt:local-target-id',isReady:mode!=='unsaved',isStreaming:mode==='streaming'};
  if(mode==='streaming')(share as unknown as HTMLButtonElement).disabled=true;
  share.__reactFiber$test = {memoizedProps:readiness,return:null};
  const cachedQuery={queryKey:['chatgpt-conversation','target'],state:{status:mode==='error-cache'?'error':'success',data:mode==='error-cache'?undefined:{conversation_id:mode==='wrong-cache'?'other-chat':'target'}}};
  (document.querySelector('[data-composer-body]')! as unknown as Record<string,unknown>).__reactFiber$test={
    memoizedProps:{queryClient:{getQueryCache:()=>({getAll:()=>mode==='missing-cache'?[]:[cachedQuery]})}},return:null
  };
  const actions = Array.from(document.querySelectorAll('header button[aria-haspopup="menu"]')).find(n=>n.querySelector('use[href*="ellipsis-horizontal"]'))!;
  function openMenu(trigger=actions,withRename=menuReady){
    opened++;
    trigger.setAttribute('data-state','open');
    if (mode==='navigate') location.href='https://chatgpt.com/c/other';
    const menu=document.createElement('div');menu.setAttribute('role','menu');menu.setAttribute('aria-labelledby',trigger.id);
    menu.innerHTML=withRename?menuEvidence[0].html:'<div role="menuitem">Unrelated action</div>';
    menu.addEventListener('keydown',event=>{if((event as KeyboardEvent).key==='Escape'){menu.remove();trigger.setAttribute('data-state','closed');}});
    // Linkedom splits semicolons inside a quoted SVG data URL; browsers expose
    // the complete maskImage string from this captured style attribute.
    for(const icon of menu.querySelectorAll('[style]')) {
      const mask=icon.getAttribute('style')!.match(/mask-image:\s*(.*?);\s*mask-position/s)?.[1]||'';
      Object.defineProperty(icon,'style',{value:{maskImage:mask},configurable:true});
    }
    if(withRename&&(mode==='sidebar-svg'||mode.startsWith('sidebar-inline')))menu.querySelector('[role="menuitem"]')!.innerHTML='<svg><use href="/assets/icons.svg#codex-icon-pencil-light-16" /></svg>Rename';
    menu.querySelector('[role="menuitem"]')!.addEventListener('click',()=>{
      selected++;
      if(mode.startsWith('sidebar-inline')) {
        const row=trigger.closest('[data-sidebar-cycle-item]')!,link=row.querySelector('a')!,input=document.createElement('input');
        input.setAttribute('data-inline-rename-input','true');input.value=link.textContent!;
        (input as any).__reactProps$test={value:input.value};
        input.addEventListener('input',()=>{
          assert.equal((storage['handoff:7'] as Stored).titleStatus,'saving','blur-capable input requires intent before edit');
          assert.ok((storage['handoff:7'] as Stored).titleSaveStartedAt);
          (input as any).__reactProps$test={value:input.value};
          if(mode.startsWith('sidebar-inline-blur'))input.dispatchEvent(new window.Event('blur'));
        });
        const commitInline=()=>{
          saved++;clickAt=time;
          const request:Request={tabId:7,method:'POST',url:'https://chatgpt.com/backend-api/conversation/id/target/rename',requestId:'inline-title',requestBody:{raw:[{bytes:new TextEncoder().encode(JSON.stringify({title:input.value})).buffer as ArrayBuffer}]}};
          const observe=()=>before.forEach(fn=>fn(request));
          const acknowledge=()=>complete.forEach(fn=>fn({tabId:7,url:request.url,requestId:request.requestId,statusCode:200}));
          if(mode==='sidebar-inline-blur-delayed'||mode==='sidebar-inline-blur-late-request') {
            // Retain the editor and old browser title until the delayed native
            // result. A second Enter here would execute commitInline again.
            if(mode==='sidebar-inline-blur-delayed')observe();
            delayedCompletion=()=>{
              if(mode==='sidebar-inline-blur-late-request')observe();
              link.textContent=input.value;input.replaceWith(link);acknowledge();
            };
            return;
          }
          document.title=input.value;link.textContent=input.value;input.replaceWith(link);
          if(mode==='sidebar-inline-no-ack')return;
          observe();acknowledge();
        };
        input.addEventListener('blur',commitInline);
        input.addEventListener('keydown',event=>{
          if((event as KeyboardEvent).key==='Escape'){input.replaceWith(link);return;}
          if((event as KeyboardEvent).key==='Enter')commitInline();
        });
        link.replaceWith(input);menu.remove();
        if(mode==='sidebar-inline-owner-edit'){input.value='Owner edited title';(input as any).__reactProps$test={value:input.value};}
        return;
      }
      const dialog=document.createElement('section');dialog.setAttribute('role','dialog');dialog.setAttribute('aria-modal','true');dialog.innerHTML=dialogEvidence.html;document.body.append(dialog);
      // Native modal temporarily makes the header inert; the stored operation
      // must still permit fill/save without reauthorizing through that header.
      document.querySelector('header')!.setAttribute('inert','');
      const input=dialog.querySelector('input')!;
      input.value=trigger.closest('[data-sidebar-cycle-item]')?.querySelector('a')?.textContent||document.title;
      (input as unknown as Record<string,unknown>).__reactProps$test={value:input.value};
      input.addEventListener('input',()=>{(input as unknown as Record<string,unknown>).__reactProps$test={value:input.value};});
      dialog.querySelector('button[type="button"]')!.addEventListener('click',()=>{cancels++;if(mode==='sidebar-hidden-delayed-cancel'&&cancels===1)return;dialog.remove();document.querySelector('header')!.removeAttribute('inert');});
      dialog.querySelector('button[type="submit"]')!.addEventListener('click',()=>{
        saved++;clickAt=time;
        if(mode!=='optimistic'&&!mode.startsWith('sidebar-stale')) document.title=input.value;
        const savedLink=trigger.closest('[data-sidebar-cycle-item]')?.querySelector('a');if(savedLink)savedLink.textContent=input.value;
        document.querySelector('header')!.removeAttribute('inert');
        if(mode==='no-ack'||mode==='sidebar-stale-no-ack')return;
        const payload=new TextEncoder().encode(JSON.stringify({title:mode==='wrong-request'||mode.endsWith('-wrong-title')?'Other':input.value}));
        const split=mode==='split-utf8'?payload.findIndex(byte=>byte>=128)+1:0;
        const raw=split?[{bytes:payload.slice(0,split).buffer as ArrayBuffer},{bytes:payload.slice(split).buffer as ArrayBuffer}]:[{bytes:payload.buffer as ArrayBuffer}];
        const path=mode==='wrong-path'?'share':mode.startsWith('plural')?'conversations':'conversation';
        const id=mode.endsWith('-wrong-id')?'unrelated':'target';
        const pathname=mode.startsWith('native')?`conversation/id/${id}/rename`:`${path}/${id}`;
        const request:Request={tabId:mode.endsWith('-wrong-tab')?8:7,method:mode==='native-patch'?'PATCH':mode.startsWith('native')||mode==='plural-post'?'POST':mode==='plural-get'?'GET':'PATCH',url:`https://chatgpt.com/backend-api/${pathname}`,requestId:'rename-1',requestBody:{raw}};
        before.forEach(fn=>fn(request));
        const acknowledge=()=>complete.forEach(fn=>fn({tabId:7,url:request.url,requestId:request.requestId,statusCode:mode==='failed-ack'||mode.endsWith('-failed-ack')?503:200}));
        if(mode==='late-ack')delayedCompletion=acknowledge;else acknowledge();
      });
    });
    document.body.append(menu);
  }
  actions.addEventListener('click',()=>openMenu());
  if(mode==='no-header'||mode==='sidebar-no-header'||mode==='sidebar-hidden-no-header'||mode==='sidebar-outside-header')actions.remove();
  if(mode.startsWith('sidebar-')) {
    const row=document.createElement('div');row.setAttribute('data-sidebar-cycle-item','');
    row.setAttribute('data-sidebar-archive-chatgpt-id','target');row.setAttribute('aria-current','page');
    row.innerHTML=`<a aria-current="page" href="${mode==='sidebar-wrong-chat'?'https://chatgpt.com/c/other':targetUrl}">Native saved chat</a><button id="saved-chat-menu" aria-haspopup="menu"><svg><use href="#ellipsis-horizontal" /></svg></button>`;
    const link=row.querySelector('a')!,trigger=row.querySelector('button')!;
    link.textContent=mode==='sidebar-native-title'||mode.startsWith('sidebar-stale')?'Server stored title':document.title;
    trigger.addEventListener('click',()=>openMenu(trigger,true));document.body.append(row);
    if(mode==='sidebar-hidden'||mode==='sidebar-hidden-no-header'||mode==='sidebar-outside-header'||mode==='sidebar-hidden-delayed-cancel'||mode==='sidebar-modal'||mode==='sidebar-native-title'||mode.startsWith('sidebar-stale')&&mode!=='sidebar-stale-visible') {
      link.hidden=true;trigger.hidden=true;
      const toggle=document.createElement('button');toggle.setAttribute('aria-expanded','false');toggle.innerHTML='<svg><use href="#codex-icon-sidebar-hidden-light-16" /></svg>';
      if(mode==='sidebar-modal'||mode==='sidebar-hidden-no-header'||mode==='sidebar-outside-header'||mode==='sidebar-native-title'||mode.startsWith('sidebar-stale')) {
        const panel=document.createElement('aside');panel.id=mode==='sidebar-outside-header'?'browser-sidebar-popover':'native-sidebar-panel';panel.setAttribute('role','dialog');panel.setAttribute('aria-modal','true');panel.hidden=true;
        panel.append(row);document.body.append(panel);toggle.setAttribute('aria-controls',panel.id);
        const close=document.createElement('button');close.setAttribute('aria-controls',panel.id);close.hidden=true;panel.append(close);
        const setOpen=(open:boolean)=>{toggle.setAttribute('aria-expanded',String(open));close.setAttribute('aria-expanded',String(open));link.hidden=!open;trigger.hidden=!open;close.hidden=!open;panel.hidden=!open;
          if(open)document.querySelector('header')!.setAttribute('inert','');else document.querySelector('header')!.removeAttribute('inert');};
        toggle.addEventListener('click',()=>setOpen(toggle.getAttribute('aria-expanded')!=='true'));close.addEventListener('click',()=>setOpen(false));
      }else toggle.addEventListener('click',()=>{const open=toggle.getAttribute('aria-expanded')!=='true';toggle.setAttribute('aria-expanded',String(open));link.hidden=!open;trigger.hidden=!open;});
      (mode==='sidebar-outside-header'?document.body:document.querySelector('header')!).append(toggle);
    }
  }
  document.querySelector('main button')!.addEventListener('click',()=>sent++);
  const ctx=createContext({URL,TextDecoder,document,location,PointerEvent:window.Event,Event:window.Event,KeyboardEvent:class extends window.Event{constructor(type:string,options:{key:string}){super(type);Object.defineProperty(this,'key',{value:options.key});}},HTMLInputElement:window.HTMLInputElement,
    Date:class extends Date{static now(){return time;}},setTimeout:(fn:()=>void,ms:number)=>{time+=ms;if(delayedCompletion&&time>=clickAt+59000){delayedCompletion();delayedCompletion=null;}if(mode==='temporary-to-server'&&time>=10100)location.href=targetUrl;queueMicrotask(fn);},
    handoffKey:(id:number)=>`handoff:${id}`,
    journalChatId:(url:string)=>new URL(url).pathname.split('/').at(-1),
    handoffWrites,
    appendJournal:async(event:Record<string,unknown>)=>{events.push(structuredClone(event));await journalHook?.(event);},
    journalInBackground:(event:Record<string,unknown>)=>events.push(structuredClone(event)),
    chrome:{
      storage:{local:{get:async(key:string|string[])=>structuredClone(Object.fromEntries((Array.isArray(key)?key:[key]).map(k=>[k,storage[k]]))),set:async(value:Record<string,unknown>)=>{storageWrites.push(structuredClone(value));Object.assign(storage,structuredClone(value));}}},
      tabs:{get:async()=>({id:7,url:location.href})},
      webRequest:{onBeforeRequest:{addListener:(fn:(r:Request)=>void)=>before.push(fn)},onCompleted:{addListener:(fn:(r:Completion)=>void)=>complete.push(fn)},onErrorOccurred:{addListener:(fn:(r:unknown)=>void)=>failure.push(fn)}},
      scripting:{executeScript:async({func,args}:{func:(o:ProbeOptions)=>Result;args:[ProbeOptions]})=>{
        if(mode==='deadline') {
          readiness.isReady=time>=69100;
          if(args[0].action!=='inspect')time+=250;
        }
        if(args[0].action==='inspect'){inspections++;if(saved)inspectHook?.();}
        if(mode==='sidebar-inline'&&transientFill&&args[0].action==='fill'&&(args[0] as any).saveIntent===true&&!fillRefused){fillRefused=true;return [{result:{ok:false,retryable:true,reason:'title-model-not-ready'}}];}
        if(mode==='readiness-race'&&args[0].action==='open'&&!readinessRaced){readinessRaced=true;readiness.isReady=false;}
        return [{result:func(args[0])}];
      }}
    }});
  scripts.forEach(source=>runInContext(source,ctx));
  ctx.sourceTitle=sourceTitle;
  const naming=runInContext('ChatGPTHandoffTitle.planNext({sourceUrl:"https://chatgpt.com/c/source",sourceTitle})',ctx) as unknown;
  storage['handoff:7']={id:'handoff',stage:'sent',sourceUrl,targetUrl:mode==='temporary-to-server'?temporaryUrl:targetUrl,sentAt:100,naming} satisfies Stored;
  const rename = (options?:{recoverTemporaryTarget?:boolean;goalOperationId?:string;recoverNativeTitle?:string})=>{ctx.renameOptions=options;return runInContext('renameSavedHandoff(7,"handoff",renameOptions)',ctx) as Promise<Result>;};
  const probe = (options:ProbeOptions)=>{ctx.options=options;return runInContext('controlChatTitle(options)',ctx) as Result;};
  return {rename,probe,events,storage,storageWrites,document,location,handoffWrites,
    onJournal:(hook:typeof journalHook)=>{journalHook=hook;},onSavedInspect:(hook:typeof inspectHook)=>{inspectHook=hook;},refuseFillOnce:()=>{transientFill=true;},get fillRefused(){return fillRefused;},
    duplicateRequest:()=>before.forEach(fn=>fn({tabId:7,method:'POST',url:'https://chatgpt.com/backend-api/conversation/id/target/rename',requestId:'different-native-request',requestBody:{raw:[{bytes:new TextEncoder().encode(JSON.stringify({title:expectedTitle})).buffer as ArrayBuffer}]}})),
    advance(ms:number){time+=ms;},allowReady(){readiness.isReady=true;readiness.isStreaming=false;(share as unknown as HTMLButtonElement).disabled=false;},allowMenu(){menuReady=true;},
    setNativeReady(value:boolean){readiness.isReady=value;},get inspections(){return inspections;},get record(){return storage['handoff:7'] as Stored;},get time(){return time;},get opened(){return opened;},get selected(){return selected;},get saved(){return saved;},get sent(){return sent;},get clickAt(){return clickAt;}};
}

{
  const h=harness();
  const first=h.rename(), duplicate=h.rename();
  assert.equal(first,duplicate,'concurrent calls share one exact rename operation');
  const result=await first;
  assert.equal(result.ok,true,result.reason||'rename must succeed');
  assert.equal(h.record.titleStatus,'confirmed');
  assert.equal(h.document.title,expectedTitle);
  assert.equal(h.opened,1);assert.equal(h.selected,1);assert.equal(h.saved,1);
  assert.ok(h.clickAt>=10100,'native save waits at least ten seconds from confirmed handoff send');
  assert.equal(h.document.querySelector('[contenteditable]')!.textContent,'Owner draft\nKeep this exact');
  assert.equal(h.sent,0,'rename must never submit the composer');
  assert.equal((h.storage[`chatgpt-handoff-title:${targetUrl}`] as {title:string}).title,expectedTitle);
  assert.equal((await h.rename()).ok,true);assert.equal(h.saved,1,'confirmed intent is not replayed');
}
{
  const h=harness('sidebar-no-header');const result=await h.rename();
  assert.equal(result.ok,true);assert.equal(h.record.titleStatus,'confirmed');
  assert.equal(h.saved,1,'exact sidebar menu renames even when the header has no ellipsis');
  assert.equal(h.sent,0,'rename never submits the message composer');
}
{
  const h=harness('sidebar-svg');
  const share=h.document.querySelector('header button[aria-label="Поделиться"]')||
    Array.from(h.document.querySelectorAll('header button')).find(n=>n.textContent?.includes('Поделиться'))!;
  share.setAttribute('aria-disabled','true');
  const result=await h.rename();
  assert.equal(result.ok,true,result.reason||'disabled Share does not disable native sidebar Rename');
  assert.equal(h.record.titleStatus,'confirmed');
  assert.equal(h.document.title,expectedTitle);
  assert.equal(h.saved,1);assert.equal(h.sent,0);
}
for(const mode of ['sidebar-inline','sidebar-inline-blur','sidebar-inline-blur-delayed','sidebar-inline-blur-late-request'] as const) {
  const h=harness(mode);
  const result=await h.rename();assert.equal(result.ok,true,result.reason||'inline rename');assert.equal(h.record.titleStatus,'confirmed');
  assert.equal(h.document.title,expectedTitle);assert.equal(h.saved,1);assert.equal(h.sent,0);
  assert.equal(h.events.filter(event=>event.kind==='handoff.title_request').length,1,'blur and Enter never create two matching requests');
  await h.rename();assert.equal(h.saved,1,'confirmed inline Enter is never repeated');
}
{
  const h=harness('sidebar-inline'),options={url:targetUrl,operationId:'handoff',title:expectedTitle,previousTitle:evidence.title};
  assert.equal(h.probe({...options,action:'open'}).ok,true);
  for(let i=0;i<4&&!h.document.querySelector('input[data-inline-rename-input]');i++)h.probe({...options,action:'select'});
  const input=h.document.querySelector('input[data-inline-rename-input]')!;
  assert.ok(input);
  h.location.href='https://chatgpt.com/c/another-chat';
  h.probe({...options,action:'cancel'});
  assert.equal(input.isConnected,true,'old inline editor cannot be cancelled from a different live route');
  assert.equal(h.saved,0);
}
{
  const h=harness('sidebar-svg');
  const share=Array.from(h.document.querySelectorAll('header button')).find(n=>n.textContent?.includes('Поделиться'))!;
  const props=(share as any).__reactFiber$test.memoizedProps;props.isStreaming=true;
  share.setAttribute('aria-disabled','true');
  await h.rename();assert.equal(h.opened,0,'sidebar fallback never opens during native streaming');
  assert.equal(h.saved,0);assert.equal(h.record.titlePrepareAttempts,0);
}
{
  const h=harness('sidebar-inline-no-ack');
  assert.equal((await h.rename()).ok,false);assert.equal(h.saved,1);
  await h.rename();assert.equal(h.saved,1,'unknown inline save is never repeated');
}
{
  const h=harness('sidebar-inline-owner-edit');
  assert.equal((await h.rename()).ok,false);assert.equal(h.saved,0);
  assert.equal(h.record.titleSaveStartedAt,undefined,'owner edit is refused before save intent');
  assert.equal(h.document.querySelector('input[data-inline-rename-input]')?.getAttribute('value'),'Owner edited title');
}
{
  const h=harness(),options={url:targetUrl,operationId:'handoff',title:expectedTitle,previousTitle:evidence.title};
  for(const action of ['open','select'])assert.equal(h.probe({...options,action}).ok,true);
  h.document.querySelector('[role="dialog"]')!.remove();
  const result=h.probe({...options,action:'fill'});
  assert.equal(result.ok,false);assert.equal(result.reason,'rename-form-not-ready');
  assert.equal(h.saved,0,'a remounted/missing native input is a no-save wait, not a TypeError');
}
{
  const h=harness('sidebar-hidden-no-header');const result=await h.rename();
  assert.equal(result.ok,true);assert.equal(h.record.titleStatus,'confirmed');
  assert.equal(h.saved,1,'the exact owned sidebar may be opened without a header menu');
  assert.equal(h.sent,0);
}
{
  const h=harness('sidebar-outside-header');const result=await h.rename();
  assert.equal(result.ok,true);assert.equal(h.record.titleStatus,'confirmed');
  assert.equal(h.saved,1,'the browser sidebar control outside the header allows the exact title save');
  assert.equal(h.sent,0);
}
{
  const h=harness('no-header');await h.rename();
  assert.equal(h.saved,0,'missing header and sidebar controls never authorize a save');
}
for(const mode of ['no-ack','wrong-request','wrong-path','failed-ack','optimistic','plural-wrong-id','plural-wrong-title','plural-failed-ack','plural-get','plural-wrong-tab','native-wrong-id','native-wrong-title','native-patch','native-failed-ack','native-wrong-tab'] as const){
  const h=harness(mode);
  const result=await h.rename();
  assert.equal(result.ok,false,`${mode} cannot confirm title persistence`);
  assert.equal(h.record.titleStatus,'failed');
  assert.equal(h.storage[`chatgpt-handoff-title:${targetUrl}`],undefined);
  assert.equal(h.saved,1,'uncertain save is not clicked again');
  if(mode.endsWith('-wrong-id')||mode.endsWith('-wrong-title')||mode.endsWith('-wrong-tab')||mode==='plural-get'||mode==='native-patch') {
    assert.equal(h.events.filter(event=>event.kind==='handoff.title_request').length,0,'unrelated requests never become title acknowledgement evidence');
    assert.equal(h.events.filter(event=>event.kind==='handoff.title_response').length,0);
  }
  await h.rename();assert.equal(h.saved,1,'failure record prevents repeat mutation');
}
for(const mode of ['plural','plural-post','native'] as const) {
  const h=harness(mode);
  const result=await h.rename();
  assert.equal(result.ok,true,result.reason||'exact conversation rename endpoint must confirm the saved title');
  assert.equal(h.record.titleStatus,'confirmed');
  assert.equal(h.saved,1);
  assert.equal(h.events.filter(event=>event.kind==='handoff.title_request').length,1);
  assert.equal(h.events.filter(event=>event.kind==='handoff.title_response').length,1);
  await h.rename();assert.equal(h.saved,1,'confirmed rename request must never authorize a second save');
}
{
  const h=harness('unsaved');
  const result=await h.rename();assert.equal(result.ok,true);assert.equal(h.record.titleStatus,'waiting');assert.equal(h.record.titleRetryable,true);assert.equal(h.saved,0);assert.equal(h.opened,0);
  assert.ok(h.time<=71100,'readiness timeout has a bounded total duration');
}
{
  const h=harness('wrong-cache');
  assert.equal((await h.rename()).ok,true);assert.equal(h.record.titleStatus,'waiting');
  assert.equal(h.opened,0,'local header identity cannot authorize a different canonical server chat');
  assert.equal(h.saved,0);
}
for(const mode of ['missing-cache','error-cache'] as const) {
  const h=harness(mode);
  const result=await h.rename();
  assert.equal(result.ok,true,result.reason||'native ready chat may have an unfetched or failed GET cache');
  assert.equal(h.record.titleStatus,'confirmed');
  assert.equal(h.saved,1);
}
{
  const h=harness('split-utf8');
  const result=await h.rename();
  assert.equal(result.ok,true,result.reason||'split UTF8 title request must be decoded once');
  assert.equal(h.document.title,'Задача 🦊 (1)');
  assert.equal(h.record.titleStatus,'confirmed');
  assert.equal(h.saved,1);
}
{
  const h=harness('navigate');
  assert.equal((await h.rename()).ok,false);assert.equal(h.selected,0);assert.equal(h.saved,0);
}
{
  const h=harness('temporary-to-server');
  const result=await h.rename();
  assert.equal(result.ok,true,result.reason||'temporary alias must bind to its canonical destination');
  assert.equal(h.record.targetUrl,targetUrl,'legacy temporary destination binds only to the server route');
  assert.equal(h.record.titlePreviousTargetUrl,temporaryUrl,'the original temporary destination remains in durable evidence');
  assert.equal(h.record.titleTargetAlias,'local-chatgpt:local-target-id');
  assert.equal(h.saved,1);
  assert.ok(h.events.some(event=>event.kind==='handoff.title_waiting'&&event.titlePreviousTargetUrl===temporaryUrl&&event.targetUrl===targetUrl));
  assert.equal((h.storage[`chatgpt-handoff-title:${targetUrl}`] as {targetUrl:string}).targetUrl,targetUrl);
}
{
  const h=harness('wrong-alias');
  h.record.targetUrl=temporaryUrl;
  const snapshot=h.probe({action:'inspect',url:targetUrl,operationId:'handoff',title:expectedTitle});
  assert.equal(snapshot.conversationId,'local-chatgpt:other-local-id','inspect exposes the exact native alias');
  assert.equal((await h.rename()).ok,false);
  assert.equal(h.record.targetUrl,temporaryUrl);assert.equal(h.opened,0);assert.equal(h.saved,0);
}
{
  const h=harness('navigate');h.record.targetUrl=temporaryUrl;
  const oldLineage={baseTitle:'Original',part:1,targetUrl:temporaryUrl,transferred:true,confirmed:false};
  h.storage[`chatgpt-handoff-title:${temporaryUrl}`]=oldLineage;
  assert.equal((await h.rename()).ok,false);
  assert.equal(h.saved,0);assert.equal(h.record.targetUrl,targetUrl);
  const lineage=h.storage[`chatgpt-handoff-title:${targetUrl}`] as {part:number;title:string;targetUrl:string;transferred:boolean;confirmed:boolean};
  assert.equal(lineage.part,1);assert.equal(lineage.title,expectedTitle);
  assert.equal(lineage.targetUrl,targetUrl);assert.equal(lineage.transferred,true);assert.equal(lineage.confirmed,false);
  assert.deepEqual(h.storage[`chatgpt-handoff-title:${temporaryUrl}`],oldLineage,'rebinding retains the old lineage recovery copy');
  assert.ok(h.storageWrites.some(write=>(write['handoff:7'] as Stored)?.targetUrl===targetUrl&&
    (write[`chatgpt-handoff-title:${targetUrl}`] as {transferred?:boolean})?.transferred===true),
    'canonical handoff and transfer lineage must persist in one storage write before rename effects');
}
{
  const h=harness();h.location.href='https://chatgpt.com/c/unrelated';
  assert.equal((await h.rename()).ok,false);
  assert.equal(h.opened,0);assert.equal(h.saved,0,'a genuinely different chat is never renamed');
}
{
  const h=harness('query-normalization');
  h.record.targetUrl=`${targetUrl}/?model=pro#earlier`;
  const result=await h.rename();
  assert.equal(result.ok,true,result.reason||'normalized destination must keep the same chat binding');
  assert.equal(h.saved,1,'query, trailing slash and hash changes preserve the exact chat binding');
}
{
  const h=harness();
  h.record.targetUrl=temporaryUrl;h.record.titleStatus='failed';
  h.record.titleReason='Открыт другой чат; переименование отменено';
  h.document.title='Owner renamed this chat';
  assert.equal((await h.rename()).ok,true);
  assert.equal(h.record.titleStatus,'failed');assert.equal(h.saved,0,'historical failed jobs require explicitly selected recovery');
}
{
  const h=harness();
  h.record.targetUrl=temporaryUrl;h.record.titleStatus='failed';
  h.record.titleReason='Открыт другой чат; переименование отменено';
  assert.equal((await h.rename({recoverTemporaryTarget:true})).ok,true);
  assert.equal(h.record.titleStatus,'confirmed');assert.equal(h.record.targetUrl,targetUrl);assert.equal(h.saved,1);
}
for(const status of ['saving','failed']) {
  const h=harness();
  h.record.targetUrl=temporaryUrl;h.record.titleStatus=status;
  h.record.titleReason='Открыт другой чат; переименование отменено';
  h.record.previousTitle=evidence.title;
  const original=JSON.stringify(h.record);
  await h.rename({recoverTemporaryTarget:true});
  assert.equal(JSON.stringify(h.record),original,'a prior durable save intent preserves its unknown outcome');
  assert.equal(h.opened,0);assert.equal(h.saved,0);
}
{
  const h=harness();h.record.targetUrl=temporaryUrl;h.document.title=expectedTitle;
  assert.equal((await h.rename()).ok,false);
  assert.equal(h.saved,0,'an already assigned title without a server acknowledgement is never saved again');
}
{
  const h=harness();
  h.location.href='https://chatgpt.com/c/unrelated';
  const result=h.probe({action:'save',url:targetUrl,operationId:'handoff',title:expectedTitle,previousTitle:evidence.title});
  assert.equal(result.ok,false);assert.equal(result.reason,'chat-changed');assert.equal(h.saved,0);
}
{
  const h=harness();h.location.href=temporaryUrl;
  const result=h.probe({action:'open',url:temporaryUrl,operationId:'handoff',title:expectedTitle,previousTitle:evidence.title});
  assert.equal(result.ok,false);assert.equal(result.reason,'chat-changed');assert.equal(h.opened,0,'MAIN cannot authorize rename on a temporary route');
}
{
  const h=harness();h.record.titleStatus='saving';
  assert.equal((await h.rename()).ok,false);assert.equal(h.opened,0);assert.equal(h.saved,0);
}
{
  const h=harness('deadline');
  assert.equal((await h.rename()).ok,true);assert.equal(h.record.titleStatus,'waiting');
  assert.equal(h.saved,0,'late readiness must not allow save after the operation deadline');
}
for(const mode of ['streaming','late-menu'] as const) {
  const h=harness(mode);
  const result=await h.rename();
  assert.equal(result.ok,true);assert.equal(h.record.titleStatus,'waiting');assert.equal(h.record.titleRetryable,true);
  assert.equal(h.saved,0);assert.equal(h.record.titlePrepareAttempts,mode==='streaming'?0:1);assert.equal(h.record.titlePreparationTitle,mode==='streaming'?undefined:evidence.title);
  if(mode==='streaming')assert.equal(h.opened,0,'isReady alone cannot open the disabled streaming control');
  const actionsBefore=h.opened;
  await h.rename();assert.equal(h.opened,actionsBefore,'a repeated event before the retry fence does no page effects');
  if(mode==='streaming')for(let i=0;i<4;i++)await h.rename();
  if(mode==='streaming')h.document.title='Generated title after the first response';
  h.allowReady();h.allowMenu();if(mode!=='streaming')h.advance(10000);
  assert.equal((await h.rename()).ok,true);assert.equal(h.record.titleStatus,'confirmed');
  assert.equal(h.document.title,expectedTitle);assert.equal(h.saved,1,'later native readiness authorizes exactly one title save');
  assert.equal(h.record.titlePrepareAttempts,mode==='streaming'?1:2);
  await h.rename();assert.equal(h.saved,1);
}
{
  const h=harness('late-menu');await h.rename();
  const opened=h.opened;
  h.document.title='Owner changed this title';h.allowReady();h.advance(10000);
  assert.equal((await h.rename()).ok,false);assert.equal(h.saved,0);assert.equal(h.opened,opened,'a later manual or server title change cannot be silently overwritten');
  assert.equal(h.record.titleStatus,'failed');
}
{
  const h=harness('unsaved');
  h.record.naming={version:1,sourceUrl,baseTitle:'Original chain',part:3,title:'Original chain (3)'};
  await h.rename();assert.equal(h.record.titlePreparationTitle,undefined,'a not-ready server title is not a valid preparation snapshot');
  h.document.title='Generated while server was unavailable';h.allowReady();h.advance(10000);await h.rename();
  assert.equal(h.document.title,'Original chain (3)','deferred readiness preserves the persisted original base and continuation number');
  assert.equal(h.saved,1);
}
{
  const h=harness('unsaved');
  for(let i=0;i<3;i++){await h.rename();h.advance(10000);}
  assert.equal(h.record.titlePrepareAttempts,3);assert.equal(h.record.titleRetryable,true);
  h.advance(300000);const before=h.time,inspections=h.inspections;
  await h.rename();assert.equal(h.time,before);assert.equal(h.inspections,inspections+1,'exhausted preparation makes only one passive readiness observation');
  assert.equal(h.opened,0);assert.equal(h.saved,0);assert.equal(h.record.titlePrepareAttempts,3);
  await h.rename();assert.equal(h.inspections,inspections+1,'duplicate events obey the passive cooldown');
  h.allowReady();h.advance(300000);await h.rename();
  assert.equal(h.record.titleStatus,'confirmed');assert.equal(h.saved,1,'late concrete native readiness can prepare exactly one save');
  await h.rename();assert.equal(h.saved,1);
}
{
  const h=harness('unsaved');
  for(let i=0;i<3;i++){await h.rename();h.advance(10000);}
  h.allowReady();h.storage['chatgpt-goal:'+targetUrl]={phase:'preparing',operation:{status:'reserved',id:'fresh-goal-operation'}};
  await h.rename({goalOperationId:'fresh-goal-operation'});
  assert.equal(h.record.titleStatus,'confirmed');assert.equal(h.saved,1,'a fresh reserved continuation permits one safe readiness retry');
  await h.rename({goalOperationId:'fresh-goal-operation'});assert.equal(h.saved,1);
}
{
  const h=harness('unsaved');
  for(let i=0;i<3;i++){await h.rename();h.advance(10000);}
  h.allowReady();h.storage['chatgpt-goal:'+targetUrl]={phase:'completed',lastCompletionKey:'/c/target|user|answer'};
  await h.rename();assert.equal(h.record.titleStatus,'confirmed');assert.equal(h.saved,1,'a completed Goal also permits title recovery');
  await h.rename();assert.equal(h.saved,1);
}
{
  const h=harness('unsaved');
  for(let i=0;i<3;i++){await h.rename();h.advance(10000);}
  h.storage['chatgpt-goal:'+targetUrl]={phase:'preparing',operation:{status:'reserved',id:'one-operation'}};
  for(let i=0;i<3;i++){await h.rename({goalOperationId:'one-operation'});h.advance(10000);}
  h.allowReady();await h.rename({goalOperationId:'one-operation'});
  assert.equal(h.saved,0,'the same operation cannot reopen an exhausted readiness budget');
  h.storage['chatgpt-goal:'+targetUrl]={phase:'stopped'};
  await h.rename({goalOperationId:'one-operation'});assert.equal(h.saved,0,'stopped Goal cannot authorize title recovery');
}
{
  const h=harness('unsaved');h.storage['chatgpt-goal:'+targetUrl]={phase:'preparing',operation:{status:'reserved',id:'goal-fast'}};
  const start=h.time;await h.rename({goalOperationId:'goal-fast'});
  assert.ok(h.time-start<5000,'a newly sent chat cannot delay Goal delivery during title warmup');
  h.advance(11000);h.storage['chatgpt-goal:'+targetUrl]={phase:'preparing',operation:{status:'reserved',id:'goal-next'}};
  const before=h.time;await h.rename({goalOperationId:'goal-next'});
  assert.ok(h.time-before<5000,'an unavailable title menu does not delay the Goal');
  assert.equal(h.record.titlePrepareAttempts,0);assert.equal(h.saved,0);
}
// A ready saved chat with an unavailable Rename item must exercise the
// post-readiness menu deadline, not just the native readiness probe.
{
  const h=harness('late-menu');
  h.storage['chatgpt-goal:'+targetUrl]={phase:'preparing',operation:{status:'reserved',id:'goal-menu'}};
  h.advance(11000);
  const before=h.time;
  const result=await h.rename({goalOperationId:'goal-menu'});
  assert.equal(result.waiting,true,'an unavailable Rename item remains a no-click wait');
  assert.ok(h.time-before<5000,'menu selection cannot delay a reserved Goal continuation for a minute');
  assert.equal(h.opened,1,'ready chat must actually open the native menu');
  assert.equal(h.selected,0);
  assert.equal(h.saved,0);
  assert.equal(h.sent,0);
}
{
  const h=harness('no-ack');await h.rename();
  assert.ok(h.record.titleSaveStartedAt);assert.equal(h.saved,1);
  h.record.titleStatus='waiting';h.record.titleRetryable=true;
  await h.rename();assert.equal(h.saved,1,'a prior durable save intent still blocks every waiting-state retry');
}
{
  const h=harness();
  const foreign=h.document.createElement('section');foreign.setAttribute('role','dialog');foreign.setAttribute('aria-modal','true');
  foreign.innerHTML='<form><input value="Owner text"><button type="submit">Submit</button></form>';h.document.body.append(foreign);
  const result=h.probe({action:'open',url:targetUrl,operationId:'handoff',title:expectedTitle,previousTitle:evidence.title});
  assert.equal(result.ok,false);assert.equal(h.opened,0,'existing owner modal must not be opened over');
  assert.equal(foreign.querySelector('input')!.value,'Owner text');
}
{
  const h=harness();
  const options={url:targetUrl,operationId:'handoff',title:expectedTitle,previousTitle:evidence.title};
  for(const action of ['open','select','fill'])assert.equal(h.probe({...options,action}).ok,true);
  const input=h.document.querySelector('[role="dialog"] input')! as HTMLInputElement;
  input.value='Owner edited title';
  assert.equal(h.probe({...options,action:'save'}).ok,false);
  assert.equal(h.saved,0,'a title manually edited after fill must never be submitted');
  h.probe({...options,action:'cancel'});
  assert.equal(input.value,'Owner edited title','cleanup must preserve owner changes');
  assert.equal(input.isConnected,true,'cleanup must keep an owner-edited dialog open');
}
for(const mode of ['sidebar-menu','sidebar-hidden','sidebar-hidden-delayed-cancel'] as const) {
  const h=harness(mode);assert.equal((await h.rename()).ok,true);assert.equal(h.record.titleStatus,'confirmed');
  assert.equal(h.saved,1,'native saved-row fallback saves the target title once');assert.equal(h.sent,0);
  if(mode.startsWith('sidebar-hidden'))assert.equal(h.document.querySelector('header button[aria-expanded]')?.getAttribute('aria-expanded'),'false','restore the sidebar opened by automation');
}
{
  const h=harness('sidebar-wrong-chat');await h.rename();assert.equal(h.saved,0,'never use a different sidebar chat');assert.equal(h.sent,0);
}
{
  const h=harness('sidebar-menu');const options={url:targetUrl,operationId:'handoff',title:expectedTitle,previousTitle:evidence.title};
  assert.equal(h.probe({...options,action:'open'}).ok,true);
  assert.equal(h.probe({...options,action:'select'}).ok,false,'switch to exact sidebar trigger first');
  h.document.querySelectorAll('[role="menu"]').forEach(n=>n.remove());
  const foreign=h.document.createElement('div');foreign.setAttribute('role','menu');foreign.innerHTML=menuEvidence[0].html;
  let foreignClicks=0,foreignEscapes=0;
  foreign.addEventListener('click',()=>foreignClicks++);foreign.addEventListener('keydown',()=>foreignEscapes++);h.document.body.append(foreign);
  assert.equal(h.probe({...options,action:'select'}).ok,false);
  h.probe({...options,action:'cancel'});
  assert.equal(foreignClicks,0,'an unlabelled foreign menu cannot be the sidebar rename menu');assert.equal(foreignEscapes,0,'cleanup must not close a foreign menu');
}
console.log('PASS: observed native rename DOM, local/canonical chat binding, inert modal, split UTF8/exact endpoint ack, no draft send, one save, bounded timeout');

{
 const h=harness();h.storage['chatgpt-goal:'+targetUrl]={phase:'preparing',operation:{id:'goal-send',status:'reserved'}};
 await h.rename();assert.equal(h.opened,0,'background events must not open a modal over Goal preparation');
 await h.rename({goalOperationId:'wrong'});assert.equal(h.opened,0,'only the matching delivery barrier may prepare the title');
 h.advance(11000);
 assert.equal((await h.rename({goalOperationId:'goal-send'})).ok,true);assert.equal(h.saved,1);assert.equal(h.sent,0);
}
{
 const h=harness();h.storage['chatgpt-goal:'+targetUrl]={phase:'sending',operation:{id:'goal-send',status:'intent'}};
 await h.rename({goalOperationId:'goal-send'});assert.equal(h.opened,0,'an already sending operation cannot authorize title UI');
}

// A modal can block native menu preparation before any title save intent.
{
 const h=harness();Object.assign(h.record,{titleStatus:'failed',titleReason:'title-or-form-changed',titlePreparationTitle:h.document.title});
 const modal=h.document.createElement('section');modal.setAttribute('role','dialog');modal.setAttribute('aria-modal','true');h.document.body.append(modal);
 assert.equal((await h.rename()).waiting,true);assert.equal(h.saved,0);assert.equal(h.record.titleRefusalRetries,undefined);
 modal.remove();assert.equal((await h.rename()).ok,true);assert.equal(h.saved,1);assert.equal(h.record.titleRefusalRetries,1);
 await h.rename();assert.equal(h.saved,1,'safe preparation recovery never repeats a confirmed save');
}
for(const scenario of ['owner-title','save-intent','exhausted']){
 const h=harness();Object.assign(h.record,{titleStatus:'failed',titleReason:'title-or-form-changed',titlePreparationTitle:h.document.title});
 if(scenario==='owner-title')h.document.title='Owner renamed this chat';
 if(scenario==='save-intent')h.record.titleSaveStartedAt=100;
 if(scenario==='exhausted')h.record.titleRefusalRetries=2;
 await h.rename();assert.equal(h.saved,0,scenario);assert.equal(h.opened,0,scenario);
}

{
 const h=harness('sidebar-modal');const result=await h.rename();
 assert.equal(result.ok,true,result.reason||'modal sidebar rename');assert.equal(h.record.titleStatus,'confirmed');assert.equal(h.saved,1);
 assert.equal(h.document.querySelector('#native-sidebar-panel')?.hasAttribute('hidden'),true,'close the native modal sidebar opened by this operation');
 assert.equal(h.document.querySelector('header')?.hasAttribute('inert'),false);assert.equal(h.sent,0);
}
{
 const h=harness('sidebar-modal'),options={url:targetUrl,operationId:'handoff',title:expectedTitle,previousTitle:evidence.title};
 assert.equal(h.probe({...options,action:'open'}).ok,true);
 assert.equal(h.probe({...options,action:'select'}).reason,'sidebar-opening');
 const foreign=h.document.createElement('section');foreign.setAttribute('role','dialog');foreign.setAttribute('aria-modal','true');
 foreign.innerHTML='<form><input value="Owner input"><button type="submit">Submit</button></form>';h.document.body.append(foreign);
 assert.equal(h.probe({...options,action:'select'}).ok,false,'the owned sidebar does not authorize a foreign modal');
 h.probe({...options,action:'cancel'});
 assert.equal(foreign.isConnected,true);assert.equal(foreign.querySelector('input')?.value,'Owner input');assert.equal(h.saved,0);
}

for(const mode of ['sidebar-native-title','sidebar-stale-title'] as const){
 const h=harness(mode);const result=await h.rename();
 assert.equal(result.ok,true,result.reason||mode);assert.equal(h.record.titleStatus,'confirmed');
 assert.equal(h.saved,1);assert.equal(h.document.title,expectedTitle);assert.equal(h.sent,0);
 assert.equal(h.document.querySelector('#native-sidebar-panel')?.hasAttribute('hidden'),true);
}

{
 const h=harness('sidebar-stale-title');Object.assign(h.record,{titleStatus:'failed',titleReason:'title-edited-by-user',titlePreparationTitle:h.document.title,titlePrepareAttempts:3});
 assert.equal((await h.rename({recoverNativeTitle:'Server stored title'})).ok,true);assert.equal(h.record.titleStatus,'confirmed');
 assert.equal(h.document.title,expectedTitle);assert.equal(h.saved,1);
 await h.rename({recoverNativeTitle:'Server stored title'});assert.equal(h.saved,1);
}
for(const scenario of ['wrong-native-title','save-intent','changed-browser-title']){
 const h=harness('sidebar-stale-title');Object.assign(h.record,{titleStatus:'failed',titleReason:'title-edited-by-user',titlePreparationTitle:h.document.title});
 if(scenario==='save-intent')h.record.titleSaveStartedAt=100;
 if(scenario==='changed-browser-title')h.document.title='Owner changed browser title';
 await h.rename({recoverNativeTitle:scenario==='wrong-native-title'?'Another native title':'Server stored title'});
 assert.equal(h.saved,0,scenario);assert.equal(h.sent,0,scenario);
}

for(const mode of ['sidebar-stale-no-ack','sidebar-stale-failed-ack'] as const){
 const h=harness(mode),original=h.document.title;await h.rename();
 assert.equal(h.saved,1);assert.equal(h.record.titleStatus,'failed');
 assert.equal(h.document.title,original,'optimistic native sidebar text cannot synchronize the browser title without server ACK');
 await h.rename();assert.equal(h.saved,1,'a missing or failed save ACK never authorizes another save');
}

{
 const h=harness('sidebar-stale-visible');
 const result=await h.rename();
 assert.equal(result.ok,true,result.reason||'visible sidebar must retain title operation through server ACK');
 assert.equal(h.record.titleStatus,'confirmed');assert.equal(h.document.title,expectedTitle);
 assert.equal(h.saved,1);assert.equal(h.sent,0);
 await h.rename();assert.equal(h.saved,1,'confirmed title sync never repeats the native save');
}

{
 const h=harness();Object.assign(h.record,{titleStatus:'failed',titleReason:'title-form-changed',titlePreparationTitle:h.document.title,previousTitle:h.document.title,titleSaveStartedAt:100});
 h.document.title='Owner manually renamed';await h.rename();
 assert.equal(h.saved,0,'refused-save recovery must preserve original title baseline');
 assert.equal(h.document.title,'Owner manually renamed');
}

{
 const h=harness(),options={url:targetUrl,operationId:'handoff',title:expectedTitle,previousTitle:evidence.title};
 for(const action of ['open','select'])assert.equal(h.probe({...options,action}).ok,true);
 const old=h.document.querySelector('[role="dialog"] form')!,foreign=old.cloneNode(true) as HTMLFormElement;
 const input=foreign.querySelector('input')!;input.value=evidence.title;(input as any).__reactProps$foreign={value:input.value};
 let cancelled=0;foreign.querySelector('button[type="button"]')!.addEventListener('click',()=>cancelled++);old.replaceWith(foreign);
 h.probe({...options,action:'cancel'});assert.equal(cancelled,0,'cleanup cannot cancel an unowned replacement form');
}
{
 const h=harness(),options={url:targetUrl,operationId:'handoff',title:expectedTitle,previousTitle:evidence.title};
 for(const action of ['open','select','fill'])assert.equal(h.probe({...options,action}).ok,true);
 const input=h.document.querySelector('[role="dialog"] input')!;
 (input as any).__reactProps$test={value:evidence.title};
 h.probe({...options,action:'cancel'});assert.equal(input.isConnected,false,'owned unchanged form cleanup tolerates lagging native props');
}

{
 const h=harness('late-menu');h.advance(11000);
 h.storage['chatgpt-goal:'+targetUrl]={phase:'preparing',operation:{status:'reserved',id:'goal-menu-probe'}};
 const before=h.time,result=await h.rename({goalOperationId:'goal-menu-probe'});
 assert.equal(result.waiting,true);assert.equal(result.retryable,true);
 assert.ok(h.time-before<5000,'ready chat with unavailable rename menu cannot hold the Goal delivery barrier for a minute');
 assert.equal(h.saved,0);assert.equal(h.record.titleStatus,'waiting');assert.equal(h.record.titlePrepareAttempts,0);
 assert.equal(h.record.titleSaveStartedAt,undefined,'expired preparation never persists a save intent');
 assert.equal(h.document.querySelector('[role="menu"]'),null,'owned preparation menu is closed before Goal delivery');
 await h.rename({goalOperationId:'goal-menu-probe'});assert.equal(h.saved,0,'same Goal operation cannot restart menu preparation');
}
{
 const h=harness('late-ack');h.advance(11000);
 h.storage['chatgpt-goal:'+targetUrl]={phase:'preparing',operation:{status:'reserved',id:'goal-slow-ack'}};
 const result=await h.rename({goalOperationId:'goal-slow-ack'});
 assert.equal(result.ok,true,result.reason||'slow native save acknowledgement retains the complete save window');
 assert.equal(h.record.titleStatus,'confirmed');assert.equal(h.saved,1);assert.ok(h.time-h.clickAt>=59000);
 await h.rename({goalOperationId:'goal-slow-ack'});assert.equal(h.saved,1,'late accepted save is never replayed');
}


// The rename job shares the handoff writer without holding it during native
// ACK waits. A replaced handoff can never be restored by an older title write.
for(const phase of ['waiting','saving','confirmed']) {
 const h=harness();const replacement=structuredClone({...h.record,id:'newer-handoff',stage:'navigating',targetUrl:'https://chatgpt.com/c/next'});
 let raced=false;
 h.onJournal(event=>{if(!raced&&event.kind===(phase==='confirmed'?'handoff.title_confirmation_attempted':'handoff.title_'+phase)){raced=true;h.storage['handoff:7']=structuredClone(replacement);}});
 const result=await h.rename();
 assert.equal(raced,true,phase);
 assert.equal(result.ok,false,phase+' refuses the replaced record');
 assert.deepEqual(h.record,replacement,phase+' cannot overwrite the newer handoff');
 assert.equal(h.handoffWrites.size,0,'title commit releases the shared writer');
 if(phase!=='confirmed')assert.equal(h.saved,0,'a refused title intent never submits');
 assert.equal(h.sent,0);
}
{
 const h=harness();let release!:()=>void;
 const pending=new Promise<void>(resolve=>{release=resolve;});
 h.handoffWrites.set(7,pending);
 const rename=h.rename();
 for(let i=0;i<8;i++)await Promise.resolve();
 assert.equal(h.events.length,0,'title write waits for the earlier handoff writer');
 release();assert.equal((await rename).ok,true);
 assert.equal(h.handoffWrites.size,0);
 const confirmed=h.storageWrites.find(write=>(write['handoff:7'] as Stored)?.titleStatus==='confirmed');
 assert.ok(confirmed?.['chatgpt-handoff-title:'+targetUrl],'title lineage and confirmed handoff status commit together');
}
{
 const h=harness('sidebar-inline');
 Object.assign(h.record,{titleStatus:'failed',titleReason:'title-form-changed',titleSaveStartedAt:100,titleInlineSaveIntent:true,previousTitle:h.document.title});
 await h.rename();
 assert.equal(h.saved,0);assert.equal(h.opened,0);
 assert.equal(h.record.titleSaveStartedAt,100,'uncertain inline blur/save intent cannot be erased by preparation recovery');
}

// Losing native readiness after inspect is an explicit pre-open refusal.
{
 const h=harness('readiness-race');const first=await h.rename();
 assert.equal(first.waiting,true);assert.equal(first.retryable,true);assert.equal(h.opened,0);assert.equal(h.saved,0);
 assert.equal(h.record.titleSaveStartedAt,undefined);h.allowReady();h.advance(10000);
 await h.rename();assert.equal(h.record.titleStatus,'confirmed');assert.equal(h.saved,1);
}
// Legacy pre-open failures may resume only without any durable save intent.
for(const unsafe of [false,'previousTitle','titleSaveStartedAt','titleInlineSaveIntent'] as const){
 const h=harness();Object.assign(h.record,{titleStatus:'failed',titleReason:'chat-not-ready',titlePreparationTitle:h.document.title});
 if(unsafe)(h.record as any)[unsafe]=unsafe==='titleInlineSaveIntent'?true:100;
 await h.rename();assert.equal(h.saved,unsafe?0:1);assert.equal(h.opened,unsafe?0:1);
}
for(const change of ['owner-title','foreign-modal','new-handoff','route'] as const){
 const h=harness('unsaved');for(let i=0;i<3;i++){await h.rename();h.advance(10000);}
 h.allowReady();h.advance(300000);h.record.titlePreparationTitle=h.document.title;
 if(change==='owner-title')h.document.title='Owner changed title';
 if(change==='foreign-modal'){const modal=h.document.createElement('div');modal.setAttribute('role','dialog');modal.setAttribute('aria-modal','true');h.document.body.append(modal);}
 if(change==='new-handoff')h.record.id='replacement-handoff';
 if(change==='route')h.location.href='https://chatgpt.com/c/other';
 await h.rename();assert.equal(h.saved,0,change);assert.equal(h.opened,0,change);
}

// The real content trigger can run before the native first response settles,
// including when no legacy Stop test-id is mounted. Native streaming wins;
// a later completion/focus trigger observes readiness and saves only once.
{
 const h=harness('streaming'),content=readFileSync('extension/content-script.js','utf8');
 const first=content.indexOf('  async function renameHandoff() {'),last=content.indexOf('  function errorTextForAlert(',first);
 assert.ok(first>0&&last>first);let calls=0;
 const ctx=createContext({URL,location:h.location,document:h.document,handoffRecord:h.record,
  isGenerating:()=>false,notifyOperationWarning:()=>{},runtimeMessage:async(message:{type:string})=>{
   assert.equal(message.type,'CHATGPT_HANDOFF_RENAME');calls++;return h.rename();
  }});
 runInContext(readFileSync('extension/handoff-title.js','utf8'),ctx);runInContext(content.slice(first,last),ctx);
 await runInContext('renameHandoff()',ctx);assert.equal(h.saved,0);assert.equal(h.opened,0);
 assert.equal(h.record.titlePrepareAttempts,0,'native streaming does not consume preparation');
 h.allowReady();await runInContext('renameHandoff()',ctx);
 assert.equal(h.saved,1);assert.equal(h.record.titleStatus,'confirmed');
 await runInContext('renameHandoff()',ctx);assert.equal(h.saved,1);assert.equal(calls,2,'confirmed content trigger is idempotent');
}


// A permanently ready header is not new evidence that an unsupported menu
// gained Rename. Passive checks cannot renew intrusive preparation forever.
{
 const h=harness('late-menu');for(let i=0;i<3;i++){await h.rename();h.advance(10000);}
 const opened=h.opened;assert.equal(opened,3);
 const unchanged=structuredClone(h.record),writes=h.storageWrites.length,journal=h.events.length;
 for(let i=0;i<4;i++){
  h.advance(300000);const probes=h.inspections;await h.rename();
  assert.equal(h.inspections,probes+1);assert.equal(h.opened,opened);
  assert.deepEqual(h.record,unchanged,'unchanged passive observation does not rewrite handoff');
  assert.equal(h.storageWrites.length,writes);assert.equal(h.events.length,journal);assert.equal(h.handoffWrites.size,0);
  await h.rename();assert.equal(h.inspections,probes+1,'in-memory cooldown suppresses duplicate wake');
 }
 h.setNativeReady(false);h.advance(300000);await h.rename();assert.equal(h.opened,opened);
 assert.equal(h.record.titleNativeReadinessUnavailable,true,'new evidence is still durable');
 assert.equal(h.storageWrites.length,writes+1);assert.equal(h.events.length,journal+1);
 h.allowReady();h.allowMenu();h.advance(300000);await h.rename();
 assert.equal(h.saved,1,'a proven native not-ready to ready transition permits one bounded recovery window');
}
{
 const h=harness('late-menu');for(let i=0;i<3;i++){await h.rename();h.advance(10000);}
 h.setNativeReady(false);h.advance(300000);await h.rename();h.allowReady();h.advance(300000);
 for(let i=0;i<3;i++){await h.rename();h.advance(10000);}
 const opened=h.opened;assert.equal(opened,6,'one readiness recovery retains a bounded menu budget');
 h.setNativeReady(false);h.advance(300000);await h.rename();h.allowReady();h.advance(300000);await h.rename();
 assert.equal(h.opened,opened,'unsupported UI cannot recycle readiness recovery windows');assert.equal(h.saved,0);
}

for(const change of ['missing-baseline','owner-title'] as const){
 const h=harness();Object.assign(h.record,{titleStatus:'failed',titleReason:'chat-not-ready'});
 if(change==='owner-title'){h.record.titlePreparationTitle=h.document.title;h.document.title='Owner changed title';}
 await h.rename();assert.equal(h.opened,0,change);assert.equal(h.saved,0,change);
 assert.equal(h.record.titleStatus,'failed','legacy refusal cannot acquire a new owner-title baseline');
}


// The durable inline intent is an async boundary: neither a replacement
// inline editor nor a same-title dialog for another chat belongs to it.
for(const replacement of ['dialog','inline']) {
 const h=harness('sidebar-inline');
 let foreign:HTMLInputElement|null=null,edits=0,submits=0;
 h.onJournal(event=>{
  if(event.kind!=='handoff.title_saving'||foreign)return;
  const old=h.document.querySelector('input[data-inline-rename-input]')! as HTMLInputElement;
  assert.ok(old);const value=old.value;
  if(replacement==='dialog') {
   old.remove();const dialog=h.document.createElement('section');
   dialog.setAttribute('role','dialog');dialog.setAttribute('aria-modal','true');dialog.innerHTML=dialogEvidence.html;
   h.document.body.append(dialog);foreign=dialog.querySelector('input')!;
   dialog.querySelector('button[type="submit"]')!.addEventListener('click',()=>submits++);
  } else {
   foreign=old.cloneNode(true) as HTMLInputElement;old.replaceWith(foreign);
   foreign.addEventListener('keydown',()=>submits++);
  }
  foreign.value=value;(foreign as any).__reactProps$foreign={value};
  foreign.addEventListener('input',()=>edits++);
 });
 const result=await h.rename();
 assert.equal(result.ok,false,replacement+' cannot inherit the bound inline editor');
 assert.equal(result.reason,'title-form-changed');
 assert.equal(edits,0);assert.equal(submits,0);assert.equal(h.saved,0);
 assert.ok(foreign);assert.equal((foreign as HTMLInputElement).value,evidence.title);
 assert.equal(h.record.titleStatus,'failed');
 await h.rename();assert.equal(h.saved,0,'uncertain inline intent remains fenced');
}

// A second matching HTTP request invalidates the first ACK until the exact
// confirmation commit seals request observation.
for(const race of ['inspect','commit']) {
 const h=harness();let duplicated=false;const duplicate=()=>{if(!duplicated){duplicated=true;h.duplicateRequest();}};
 if(race==='inspect')h.onSavedInspect(duplicate);else h.onJournal(event=>{if(event.kind==='handoff.title_confirmation_attempted')duplicate();});
 const result=await h.rename();assert.equal(duplicated,true);assert.equal(result.ok,false,race);assert.equal(h.record.titleStatus,'failed');
 assert.equal(h.storage['chatgpt-handoff-title:'+targetUrl],undefined);assert.equal(h.events.some(event=>event.kind==='handoff.title_confirmed'),false);
 await h.rename();assert.equal(h.saved,1,'an ambiguous save is not retried');
}

{
 const h=harness('sidebar-inline');h.refuseFillOnce();const result=await h.rename();
 assert.equal(h.fillRefused,true,'explicit pre-mutation refusal exercised after intent');assert.equal(result.ok,true);assert.equal(h.saved,1);assert.equal(h.record.titleStatus,'confirmed');
 await h.rename();assert.equal(h.saved,1,'bounded preparation retry does not repeat the save');
}
