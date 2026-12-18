import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {parseHTML} from 'linkedom';
const worker=readFileSync('extension/service-worker.js','utf8'),content=readFileSync('extension/content-script.js','utf8');
const start=worker.indexOf('const ERROR_RECHECK_ALARM='),end=worker.indexOf('chrome.webRequest.onBeforeRequest.addListener',start);
assert.ok(start>=0&&end>start,'browser-owned periodic scanner must be installed');
const url='https://chatgpt.com/c/late-fixture';
for(const existing of [null,{periodInMinutes:5}]) {
 let alarmListener:((alarm:any)=>void)|undefined,release!:()=>void,waitPumps=0,tokenChecks=0;
 const gate=new Promise<void>(resolve=>{release=resolve;}),sent:any[]=[],created:any[]=[];
 const tabs=[{id:1,url,status:'complete'},{id:2,url:'https://chatgpt.com/c/another',status:'complete'},
  {id:3,url,status:'complete',discarded:true},{id:4,url,status:'complete',frozen:true},
  {id:5,url,status:'loading'},{id:6,url:'https://example.test/c/foreign',status:'complete'},
  {id:7,url:'https://chatgpt.com/',status:'complete'}];
 const ctx=createContext({URL,Promise,console,setTimeout,clearTimeout,
  TASK_WAIT_ALARM:'chatgpt-goal-task-wait',pumpTaskWaits:async()=>{waitPumps++;},revokeClosedHandoffTokens:async()=>{tokenChecks++;},
  chrome:{alarms:{get:async()=>existing,create:(...args:any[])=>{created.push(args);},
  onAlarm:{addListener:(fn:(a:any)=>void)=>{alarmListener=fn;}}},tabs:{query:async()=>tabs,
  sendMessage:async(id:number,message:any)=>{sent.push({id,message});if(id===2)throw Error('Content context unavailable');await gate;return {ok:true};}}}});
 runInContext(readFileSync('extension/goal-policy.js','utf8'),ctx);
 runInContext(worker.slice(start,end),ctx);await nextTurn();
 assert.equal(created.length,existing?0:1,'worker restart preserves an existing five-minute alarm');
 if(!existing)assert.deepEqual(structuredClone(created[0][1]),{delayInMinutes:5,periodInMinutes:5});
 assert.ok(alarmListener);
 alarmListener!({name:'unrelated'});await nextTurn();assert.equal(sent.length,0);
 alarmListener!({name:'chatgpt-periodic-error-recheck'});await nextTurn();
 assert.deepEqual(sent.map(x=>x.id),[1,2],'only loaded unfrozen saved chats receive an observation tick');
 assert.deepEqual(structuredClone(sent[0].message),{type:'CHATGPT_ERROR_RECHECK',url});
 assert.equal(waitPumps,1,'the existing periodic alarm also backs up Goal waits');
 assert.equal(tokenChecks,1,'the periodic wake checks orphaned unused tokens before pumping waits');
 alarmListener!({name:'chatgpt-goal-task-wait'});await nextTurn();
 assert.equal(waitPumps,2,'the dedicated wait alarm wakes the Goal coordinator');
 assert.equal(tokenChecks,1,'a dedicated wait wake does not add a separate maintenance cycle');
 assert.equal(sent.length,2,'a wait alarm does not start another error scan');
 alarmListener!({name:'chatgpt-periodic-error-recheck'});await nextTurn();assert.equal(sent.length,2,'overlapping ticks share one observation pass');
 release();await nextTurn();await nextTurn();
 alarmListener!({name:'chatgpt-periodic-error-recheck'});await nextTurn();
 assert.equal(sent.length,4,'a lost receiver cannot permanently stop future scans');
}
// A permanently unresponsive renderer cannot stop every later browser tick.
{
 let alarm!:(a:any)=>void,nextTimer=0;const timers=new Map<number,()=>void>(),sent:number[]=[];
 const ctx=createContext({URL,Promise,console,TASK_WAIT_ALARM:'chatgpt-goal-task-wait',pumpTaskWaits:async()=>{},revokeClosedHandoffTokens:async()=>{},
  setTimeout:(fn:()=>void,delay:number)=>{assert.equal(delay,3000);timers.set(++nextTimer,fn);return nextTimer;},
  clearTimeout:(id:number)=>timers.delete(id),
  chrome:{alarms:{get:async()=>({periodInMinutes:5}),create:()=>{},onAlarm:{addListener:(fn:typeof alarm)=>{alarm=fn;}}},
   tabs:{query:async()=>[{id:1,url,status:'complete'},{id:2,url,status:'complete'}],
    sendMessage:async(id:number)=>{sent.push(id);if(id===2)await new Promise(()=>{});return {ok:true};}}}});
 runInContext(readFileSync('extension/goal-policy.js','utf8'),ctx);runInContext(worker.slice(start,end),ctx);
 alarm({name:'chatgpt-periodic-error-recheck'});await nextTurn();
 assert.deepEqual(sent,[1,2]);assert.equal(timers.size,1,'healthy acknowledgements dispose their timeout');
 for(const callback of [...timers.values()])callback();await nextTurn();
 alarm({name:'chatgpt-periodic-error-recheck'});await nextTurn();
 assert.deepEqual(sent,[1,2,1,2],'a later scan still reaches healthy tabs after a receiver never answers');
 for(const callback of [...timers.values()])callback();await nextTurn();
 assert.equal(timers.size,0,'observation deadlines are disposed without releasing any send fence');
}
// Revealing a retained alert through an ancestor is not an insertion.
{
 const {document,window}=parseHTML('<section hidden><aside role="alert" class="text-danger">Late error</aside></section><div id="other"></div>');
 let observer!:Function;const scheduled:number[]=[];
 const ctx=createContext({document,Node:window.Node,location:{pathname:'/c/late-fixture'},
  MutationObserver:class{constructor(fn:Function){observer=fn;}observe(){}},
  ERROR_SELECTOR:'aside[role="alert"].text-danger',visibleErrors:new Set(),pendingDrafts:new Map(),
  handoffRecord:null,replacingDraft:false,draftRestorePath:'/c/late-fixture',wakePendingCompletionRecovery:()=>{},
  scheduleErrorCheck:(delay=150)=>scheduled.push(delay),errorObserver:null});
 const a=content.indexOf('  errorObserver = new MutationObserver('),b=content.indexOf('  deferredTaskObserver=',a);
 runInContext(content.slice(a,b),ctx);
 const parent=document.querySelector('section')!;parent.removeAttribute('hidden');
 observer([{type:'attributes',target:parent,addedNodes:[]}]);
 assert.equal(scheduled.length,1,'ancestor visibility change rechecks a retained late banner immediately');
 observer([{type:'attributes',target:document.querySelector('#other'),addedNodes:[]}]);
 assert.equal(scheduled.length,1,'unrelated attribute updates do not trigger scans');
}
// Execute the actual scanner and retry dedupe/budget guards under ticks.
{
 const prompt='/c/late-fixture|turn:0:user',alert={isConnected:true,querySelector:()=>null};
 const state:any={failures:[],blocked:false,lastAttempt:'',remainingRetries:1},sent:any[]=[],replies:any[]=[];
 let now=100000,banner=false,titleChecks=0,goalChecks=0;
 class ClockDate extends Date {static override now(){return now;}}
 const ctx=createContext({Date:ClockDate,Number,Map,Set,location:{href:url,pathname:'/c/late-fixture'},document:{title:'Fixture',querySelectorAll:()=>[alert]},
  ChatGPTHandoffTitle:{chatUrl:(s:string)=>s},runtimeAvailable:()=>true,retryStateReady:()=>true,
  stopContext:()=>{},recoverGoalState:async()=>{goalChecks++;},renameHandoff:async()=>{titleChecks++;},replacingDraft:false,pendingDrafts:new Map(),errorScanTimer:null,
  currentErrors:()=>banner?[alert]:[],errorTextForAlert:()=> 'Delivery failed',latestPromptSnapshot:()=>({promptKey:prompt}),
  recoveryFirstSeen:new Map(),visibleErrors:new Set(),retryState:()=>state,watchToken:0,answerWaitSlot:{cancel(){}},
  RECOVERY_GRACE_MS:3000,RETRY_WINDOW_MS:120000,ERROR_SELECTOR:'aside',normalize:(x:string)=>x,
  __chatgptNotifierAttemptId:'100000',__chatgptNotifierRequestId:'failed-request',
  consumeDuration:()=>null,audit:async()=>{},notifyError:()=>{},retryTask:Promise.resolve(),
  retryAfterError:async(...args:any[])=>{sent.push(args);},manuallyStoppedRequest:null});
 const checking=content.slice(content.indexOf('  function checkErrors() {'),content.indexOf('  function scheduleErrorCheck('));
 const handling=content.slice(content.indexOf('  function handleError('),content.indexOf('  function rememberCompletionSendIntent('));
 runInContext(checking+handling+'\nfunction routeError(e,p){handleError(e,p);}\nfunction scheduleErrorCheck(){checkErrors();}',ctx);
 const a=content.indexOf("    if(message?.type==='CHATGPT_ERROR_RECHECK')"),b=content.indexOf("    if(message?.type==='CHATGPT_HANDOFF_NAVIGATION_READY')",a);
 runInContext('function tick(message,sendResponse){'+content.slice(a,b)+'}',ctx);
 const tick=(target=url)=>ctx.tick({type:'CHATGPT_ERROR_RECHECK',url:target},(r:any)=>replies.push(r));
 tick();assert.equal(sent.length,0);assert.equal(goalChecks,1,'background tick rediscovers pending Goal replies');assert.equal(titleChecks,1,'background tick also checks deferred title readiness');
 now+=8*60*60*1000;banner=true;tick();await nextTurn();
 assert.equal(sent.length,1,'an error appearing hours later reaches the existing guarded retry once');
 for(let i=0;i<5;i++){now+=300000;tick();}await nextTurn();
 assert.equal(sent.length,1,'periodic observation never resets same-request dedupe');
 assert.equal(state.remainingRetries,0,'ticks do not renew the retry budget');
 const beforeForeignTitleCheck=titleChecks,beforeForeignGoalCheck=goalChecks;
 tick('https://chatgpt.com/c/foreign');assert.equal(replies.at(-1).ok,false,'foreign-route ticks cannot scan this page');
 assert.equal(titleChecks,beforeForeignTitleCheck,'foreign-route tick cannot rename this page');assert.equal(goalChecks,beforeForeignGoalCheck,'foreign-route tick cannot recover another Goal');
 ctx.manuallyStoppedRequest={url,requestId:'failed-request',startedAt:100000};
 ctx.visibleErrors.clear();tick();await nextTurn();assert.equal(sent.length,1,'a trusted manual Stop remains fenced');
 ctx.manuallyStoppedRequest=null;ctx.visibleErrors.clear();state.lastAttempt='';state.blocked=true;
 tick();await nextTurn();assert.equal(sent.length,1,'blocked state remains fenced');
}
console.log('Periodic errors: browser-owned five-minute ticks, late ancestor reveal, same-request dedupe, Stop, budget and route fences passed.');
