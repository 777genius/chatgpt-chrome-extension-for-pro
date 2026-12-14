import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {parseHTML} from 'linkedom';
type V=Record<string,any>;
const content=readFileSync('extension/content-script.js','utf8');
const probe=readFileSync('extension/page-probe.js','utf8');
const url='https://chatgpt.com/c/late-native-error',path='/c/late-native-error',prompt=path+'|latest:user';
const section=(from:string,to:string)=>content.slice(content.indexOf(from),content.indexOf(to,content.indexOf(from)));
async function fixture() {
 const {document,window}=parseHTML('<main data-app-shell-active-page="true"><div data-message-author-role="user" data-chatgpt-search-unit-key="latest:user">Synthetic request</div><div data-content-search-turn-key="failed-turn"><aside role="alert" class="text-danger"><div>Uncatalogued synthetic error</div><button>Any translation</button></aside></div></main>');
 Object.defineProperty(window.Element.prototype,'getClientRects',{configurable:true,value(){return this.isConnected?[{}]:[];}});
 const alert=document.querySelector('aside')!,button=document.querySelector('button')! as unknown as V;
 let now=100000,banner=false;
 const state:V={failures:[],blocked:false,lastAttempt:'',remainingRetries:2};
 const delegated:V[]=[],handoffs:V[]=[],audits:V[]=[],scheduled:number[]=[],notices:V[]=[];
 const page=createContext({document,URL,location:{origin:'https://chatgpt.com',pathname:path,href:url}});
 runInContext(probe,page);
 const ctx=createContext({document,URL,Date:class extends Date{static now(){return now;}},Number,Map,Set,
  location:{href:url,pathname:path},ChatGPTHandoffTitle:{chatUrl:(s:string)=>s},
  __chatgptNotifierAttemptId:'100000',__chatgptNotifierRequestId:'failed-request',__chatgptNotifierRequestStartedAt:100000,
  retryStateReady:()=>true,runtimeAvailable:()=>true,stopContext:()=>{},recoverGoalState:async()=>{},renameHandoff:async()=>{},replacingDraft:false,pendingDrafts:new Map(),
  errorScanTimer:null,currentErrors:()=>banner?[alert]:[],errorTextForAlert:()=>alert.textContent!.replace(button.textContent,'').trim(),
  latestPromptSnapshot:()=>({promptKey:prompt}),recoveryFirstSeen:new Map(),visibleErrors:new Set(),retryReadNotices:new Map(),
  retryState:()=>state,watchToken:0,answerWaitSlot:{cancel(){}},RECOVERY_GRACE_MS:3000,RETRY_WINDOW_MS:120000,
  ERROR_SELECTOR:'aside[role="alert"].text-danger',normalize:(s:string)=>s.replace(/\s+/g,' ').trim(),
  consumeDuration:()=>null,audit:async(kind:string,event:V)=>{audits.push({kind,...event});},
  notifyError:(e:V,reason:string)=>notices.push({e,reason}),notifySuppressedError:()=>{},
  retryTask:Promise.resolve(),retryAfterError:async(e:V)=>{delegated.push(e);},manuallyStoppedRequest:null,
  beginHandoff:async(e:V)=>{handoffs.push(e);},
  runtimeMessage:async(m:V)=>m.type==='CHATGPT_INSPECT_ERROR'?{ok:true,...runInContext('inspectChatError(0,false)',page)}:
    m.type==='CHATGPT_WAIT'?new Promise(()=>{}):{ok:true}});
 runInContext(section('  async function routeError(','\n  function scheduleHandoffReadiness()')+
  section('  function handleError(','  function rememberCompletionSendIntent(')+
  section('  function checkErrors() {','  errorObserver = new MutationObserver('),ctx);
 const a=content.indexOf("    if(message?.type==='CHATGPT_ERROR_RECHECK')"),b=content.indexOf("    if(message?.type==='CHATGPT_HANDOFF_NAVIGATION_READY')",a);
 runInContext('function tick(message,sendResponse){'+content.slice(a,b)+'}',ctx);
 const tick=()=>ctx.tick({type:'CHATGPT_ERROR_RECHECK',url},()=>{});
 const flush=async()=>{for(let i=0;i<5;i++)await nextTurn();};
 return {ctx,state,delegated,handoffs,audits,notices,scheduled,alert,button,tick,flush,
  reveal:()=>{banner=true;now+=8*60*60*1000;},advance:()=>{now+=300000;},
  bind:()=>{button.__reactFiber$fixture={memoizedProps:{entry:{id:'failed-turn',isMostRecentTurn:true,isReadOnly:false,
    turn:{status:'in_progress',items:[{type:'user-message',messageId:'native-user',message:'Synthetic request'}]},
    timestampTurns:[{role:'user',sentAtMs:100000}]}},return:null};}};
}
{
 const f=await fixture();f.tick();await f.flush();assert.equal(f.delegated.length,0);
 f.reveal();f.tick();await f.flush();
 assert.equal(f.state.blocked,false,'unknown native readiness must not become a terminal send failure');
 assert.equal(f.audits.some(e=>e.kind==='retry.blocked'),false);
 assert.equal(f.delegated.length,0);
 assert.ok(f.ctx.errorScanTimer,'simulate a worker WAIT whose response was lost');
 f.bind();f.advance();f.tick();await f.flush();
 assert.equal(f.delegated.length,1,'browser tick bypasses a lost scan wait and reclassifies the retained red banner');
 assert.equal(f.delegated[0].recovery,true,'red failures use the existing protected recovery readiness path');
 assert.equal(f.delegated[0].recoverySurface,'native-error');
 assert.equal(f.delegated[0].recoveryBinding.userId,'native-user');
 assert.equal(f.state.remainingRetries,1);
 for(let i=0;i<4;i++){f.advance();f.tick();await f.flush();}
 assert.equal(f.delegated.length,1,'elapsed hours/ticks never grant a second send for the same failed request');
 assert.equal(f.state.remainingRetries,1);
}
{
 const f=await fixture();f.reveal();f.bind();f.ctx.latestPromptSnapshot=()=>null;
 f.ctx.document.querySelector('[data-message-author-role="user"]').remove();
 f.tick();await f.flush();assert.equal(f.delegated.length,0,'a virtualized missing rendered prompt waits for its exact binding');
 assert.equal(f.state.failures.length,0,'waiting for a rendered prompt does not consume an attempt');
 assert.equal(f.state.remainingRetries,2);assert.equal(f.state.blocked,false);
}
{
 const f=await fixture();f.reveal();f.bind();
 f.alert.querySelector('div')!.textContent='Вы достигли максимальной длины этого обсуждения, но можете продолжить обсуждение, начав новый чат.';
 f.tick();await f.flush();assert.equal(f.delegated.length,0,'a conversation limit never becomes a generic retry');
 assert.equal(f.handoffs.length,1,'the terminal container retains the existing handoff path');
}
console.log('Late native errors: real MAIN probe + scanner + router + periodic tick, unknown-to-ready transition, lost wait, protected recovery and one-attempt/budget/terminal routing passed.');

// A retained message-keyed banner can first appear hours after the request.
{
 const f=await fixture();f.bind();
 const doc=f.ctx.document,user=doc.querySelector('[data-message-author-role="user"]'),row=f.alert.parentElement!;
 row.insertBefore(user,f.alert);row.setAttribute('data-content-search-turn-key','native-user');
 user.setAttribute('data-chatgpt-search-unit-key','native-user:0:user');user.setAttribute('data-chatgpt-search-message-ids','native-user');
 f.ctx.latestPromptSnapshot=()=>({promptKey:path+'|native-user:0:user'});
 (f.alert as any).compareDocumentPosition=(node:any)=>user===node?2:0;
 f.tick();await f.flush();assert.equal(f.delegated.length,0);
 f.reveal();f.tick();await f.flush();assert.equal(f.delegated.length,1,'late aliased native error enters the existing protected router');
 assert.equal(f.delegated[0].recoveryBinding.entryId,'failed-turn');
 for(let i=0;i<3;i++){f.advance();f.tick();await f.flush();}
 assert.equal(f.delegated.length,1,'the timer never authorizes duplicate retries');
}


// Unknown retry-state observation is a notification-only lane. It does not
// consume duration, cancel an attempt, spend a retry or mark an error routed.
{
 const f=await fixture();f.bind();f.reveal();f.ctx.retryStateReady=()=>false;
 f.ctx.retryRestoreNextAt=0;f.ctx.retryRestoreTask={};f.ctx.retryRestoreStartedAt=runInContext('Date.now()',f.ctx);
 f.tick();await f.flush();assert.equal(f.notices.length,0,'a healthy in-flight initial read is not an error notification');
 f.ctx.retryStateReady=(force:boolean,onUnavailable?:()=>void)=>{onUnavailable?.();return false;};
 f.ctx.retryRestoreNextAt=Infinity;f.ctx.retryRestoreTask=null;
 const before=structuredClone(f.state),token=f.ctx.watchToken;
 let durationReads=0,draftRestores=0,cancels=0;
 f.ctx.consumeDuration=()=>{durationReads++;return 5;};
 f.ctx.restoreDraft=async()=>{draftRestores++;};
 f.ctx.answerWaitSlot={cancel(){cancels++;}};
 for(let i=0;i<4;i++){f.tick();await f.flush();}
 assert.equal(f.notices.length,1,'one visible error notice while retry state is unknown');
 assert.equal(f.notices[0].e.requestId,'failed-request');
 assert.equal(f.notices[0].e.attemptId,'100000');
 assert.match(f.notices[0].reason,/не подтверждено/);
 assert.deepEqual(f.state,before);assert.equal(f.ctx.watchToken,token);
 assert.equal(durationReads,0);assert.equal(draftRestores,0);assert.equal(cancels,0);
 assert.equal(f.ctx.visibleErrors.size,0);assert.equal(f.delegated.length,0);assert.equal(f.handoffs.length,0);
 assert.equal(f.audits.length,0,'notification-only path never journals a retry authorization');
 f.ctx.pendingDrafts.clear();f.ctx.retryStateReady=()=>true;
 f.tick();await f.flush();
 assert.equal(f.delegated.length,1,'successful state read still admits the banner through normal proof');
 assert.equal(f.state.remainingRetries,1);assert.equal(durationReads,1);assert.equal(cancels,1);
 for(let i=0;i<4;i++){f.tick();await f.flush();}
 assert.equal(f.delegated.length,1);
}
{
 const f=await fixture();f.reveal();f.ctx.retryStateReady=(force:boolean,onUnavailable?:()=>void)=>{onUnavailable?.();return false;};f.ctx.retryRestoreNextAt=Infinity;f.ctx.retryRestoreTask=null;
 f.ctx.manuallyStoppedRequest={url,requestId:'failed-request',startedAt:100000};
 f.tick();await f.flush();assert.equal(f.notices.length,0,'manual Stop suppresses unknown-state error notices too');
 f.ctx.manuallyStoppedRequest=null;f.tick();await f.flush();assert.equal(f.notices.length,1);
 const duplicate=f.alert.cloneNode(true) as HTMLElement;f.alert.replaceWith(duplicate);
 f.ctx.currentErrors=()=>[duplicate];
 f.tick();await f.flush();assert.equal(f.notices.length,1,'remount cannot repeat the same notification-only witness');
 assert.equal(f.delegated.length,0);assert.equal(f.handoffs.length,0);
}

// Run the real failed observation and its scheduled scanner, not a synthetic
// future backoff witness: reporting must not starve at the backoff boundary.
{
 const f=await fixture();f.bind();f.reveal();
 Object.assign(f.ctx,{retryStates:new Map(),retryRestoredPath:'',retryRestoreTask:null,retryRestoreGeneration:0,
  retryRestoreStartedAt:0,retryRestoreUrl:'',retryRestoreNextAt:0,stoppingRecovery:false,draftRestoreBusy:false,
  handoffBusy:false,handoffReconcileBusy:false,handoffRecord:null});
 let reads=0,wake:(value:V)=>void=()=>{};const waits:number[]=[],previous=f.ctx.runtimeMessage;
 f.ctx.runtimeMessage=async(m:V)=>{if(m.type==='CHATGPT_RETRY_STATE'){reads++;return {ok:false};}
  if(m.type==='CHATGPT_WAIT'){waits.push(m.delayMs);if(m.delayMs===0)return new Promise<V>(resolve=>{wake=resolve;});}return previous(m);};
 runInContext(section('  function retryState() {','  function notifyError('),f.ctx);
 f.tick();await f.flush();assert.equal(f.notices.length,0,'pending initial read stays quiet');
 assert.equal(waits.at(-1),0);
 wake({ok:true});await f.flush();assert.equal(f.notices.length,1,'the scheduled wake reports failed read during its backoff');
 assert.equal(reads,1,'notification observation cannot bypass storage backoff');
 f.advance();f.tick();await f.flush();f.tick();await f.flush();
 assert.equal(reads,2);assert.equal(f.notices.length,1,'repeated failed reads cannot repeat the same notice');
 assert.equal(f.delegated.length,0);
}

{
 const f=await fixture();f.reveal();
 let restored=0;f.ctx.pendingDrafts.set(path,'owner draft');
 f.ctx.restoreDraft=async()=>{restored++;f.ctx.pendingDrafts.delete(path);};
 f.ctx.retryStateReady=()=>false;
 f.tick();await f.flush();
 assert.equal(restored,1,'returning to a pending draft invokes its guarded restoration even before retry state is ready');
 assert.equal(f.ctx.pendingDrafts.size,0);
 assert.equal(f.delegated.length,0);assert.equal(f.handoffs.length,0);assert.equal(f.notices.length,0);
}

// Unknown and successful deliveries remain fenced, but two positively failed
// channels allow at most three delayed reports, without authorizing a send.
for(const outcome of ['failed','unknown','success']) {
 const f=await fixture();f.reveal();f.ctx.retryStateReady=(force:boolean,unavailable:()=>void)=>{unavailable?.();return false;};
 let reports=0;f.ctx.notifyError=async()=>{reports++;return outcome==='failed'?{ok:false,retryable:true}:outcome==='unknown'?null:{ok:true};};
 f.tick();await f.flush();f.tick();await f.flush();assert.equal(reports,1,'in-flight/cooldown fence');
 for(let i=0;i<5;i++){f.advance();f.tick();await f.flush();}
 assert.equal(reports,outcome==='failed'?3:1);assert.equal(f.delegated.length,0);assert.equal(f.handoffs.length,0);
}
