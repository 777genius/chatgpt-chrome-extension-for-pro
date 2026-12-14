import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {parseHTML} from 'linkedom';

const source=readFileSync('extension/content-script.js','utf8');
const section=(first:string,last:string)=>source.slice(source.indexOf(first),source.indexOf(last,source.indexOf(first)));
const route=section('  async function routeError(','  function scheduleHandoffReadiness()');
const begin=section('  async function beginHandoff(','  function notifySuppressedError(');
const navigation=section('  function handoffNavigationButton(','  async function resumeHandoffSourceNavigation(');
const checking=section('  function checkErrors() {','  function scheduleErrorCheck(');
const errors=section('  function errorTextForAlert(','  function checkErrors() {');
const url='https://chatgpt.com/c/history-preclaim-fixture',prompt='/c/history-preclaim-fixture|user';
const draft='  Preserve owner draft\n\nexactly  ';
type Value=Record<string,any>;
async function fixture(initial:'remount'|'reword'|'exhaust'|'Stop'|'probe-unavailable'='exhaust') {
 const {document,window}=parseHTML('<html><body><main><article data-turn="user">Synthetic objective</article><aside role="alert" class="text-danger">Discussion length limit</aside></main><form><textarea id="prompt-textarea"></textarea></form><a href="/">New chat</a></body></html>');
 Object.defineProperty(window.Node,'DOCUMENT_POSITION_FOLLOWING',{value:4,configurable:true});
 const location={href:url,pathname:new URL(url).pathname},editor=document.querySelector('textarea')!;
 editor.value=draft;
 let alert=document.querySelector('aside')!,time=100000,sequence=0,waits=0,ready=false,navigations=0,submitted=0;
 let inspectionAction='new-chat',verified=true,lostBegin=false,inspections=0,missingClock=false,identityProof=false,afterInspect:(()=>void)|null=null,afterReasoning:(()=>void)|null=null;
 const state:Value={failures:[1,2],remainingRetries:1,lastAttempt:'same-request',terminalHandled:false,blocked:false};
 const timers=new Map<number,()=>void>(),messages:Value[]=[],records:Value[]=[],audits:Value[]=[],warnings:string[]=[];
 const context=createContext({URL,Number,Date:class extends Date{static now(){return time;}},Object,Array,Map,Set,
  document,location,Node:window.Node,ERROR_SELECTOR:'aside[role="alert"].text-danger',RECOVERY_GRACE_MS:3000,RETRY_WINDOW_MS:120000,
  historyRetryTimer:null,handoffBusy:false,handoffRecord:null,watchToken:1,manuallyStoppedRequest:null,
  __chatgptNotifierAttemptId:'100000',__chatgptNotifierRequestId:'failed-request',
  __chatgptNotifierRequestStartedAt:100000,recoveryFirstSeen:new Map(),visibleErrors:new Set(['error|'+prompt+'|Discussion length limit']),
  retryStateReady:()=>true,retryState:()=>state,runtimeAvailable:()=>true,stopContext:()=>{},
  pendingDrafts:new Map(),replacingDraft:false,errorScanTimer:null,answerWaitSlot:{cancel(){}},consumeDuration:()=>null,
  latestPromptSnapshot:()=>({promptKey:prompt}),normalize:(value:unknown)=>String(value||'').replace(/\s+/g,' ').trim(),
  turnNodes:()=>[document.querySelector('article')!],roleOf:(node:Element)=>node.getAttribute('data-turn'),
  isElementVisible:(node:Element)=>node.isConnected&&!node.closest('[hidden]'),pageRoot:()=>document,
  isGenerating:()=>false,composerActivity:()=> 'idle',composer:()=>editor,rawEditorText:()=>editor.value,
  composerHasAttachments:()=>Boolean(document.querySelector('[data-composer-attachments]')),
  resolveHandoffSuccessor:async(_url:string,current:()=>boolean)=>{assert.equal(current(),true);},
  handoffText:(messages:Value[])=>messages.map(m=>m.text).join('\n'),reasoningMode:async()=>{const hook=afterReasoning;afterReasoning=null;hook?.();return {value:'max',model:'fixture-model'};},
  crypto:{randomUUID:()=> 'synthetic-handoff-'+records.length},
  notifyError:()=>{},notifyOperationWarning:(_error:Value,reason:string)=>warnings.push(reason),scheduleErrorCheck:()=>{},
  audit:async(kind:string,details:Value={})=>{audits.push({kind,...details});return {ok:true};},
  setTimeout:(callback:()=>void)=>{const id=++sequence;timers.set(id,callback);return id;},
  waitHandoff:async(check:()=>boolean)=>{assert.equal(check(),true);},submitHandoff:async()=>{submitted++;},
  scheduleHandoffReadiness:()=>{},updateHandoff:async(stage:string)=>{context.handoffRecord={...context.handoffRecord,stage};},
  sleepUntilNextCheck:async()=>{
   time+=250;
   if(++waits===1){
    if(initial==='remount'||initial==='reword'){remount(initial==='reword'?'Native capacity reached':'Discussion length limit');ready=true;context.checkErrors();await nextTurn();}
    if(initial==='Stop'){context.watchToken++;context.manuallyStoppedRequest={url,startedAt:100000,requestId:'failed-request'};ready=true;}
   }
  },
  runtimeMessage:async(message:Value)=>{
   messages.push(message);
   if(message.type==='CHATGPT_GOAL_INLINE')return {ok:true,record:null};
   if(message.type==='CHATGPT_GOAL_CONTEXT')return {ok:true,text:'',goalId:null,goalRequired:false};
   if(message.type==='CHATGPT_INSPECT_ERROR'){
    if(++inspections===2&&initial==='probe-unavailable')return {ok:false,action:'unknown'};
    if(message.expectedRequestId){assert.equal(message.expectedRequestId,'failed-request');assert.equal(message.expectedStartedAt,100000);}
    const result={ok:true,action:inspectionAction,incomplete:!ready,messages:ready?[{role:'user',text:'Synthetic objective'},{role:'assistant',text:'Synthetic answer'}]:[],
     deliveryUserSentAtMs:missingClock?null:100000,deliveryRequestVerified:verified,
     ...(identityProof?{deliveryRequestProof:'request-user-id'}:{})};
    afterInspect?.();return result;
   }
   if(message.type==='CHATGPT_HANDOFF_BEGIN'){
    assert.equal(location.href,url,'durable intent precedes navigation');assert.equal(message.record.draft,draft);
    records.push(structuredClone(message.record));return lostBegin?null:{ok:true,record:{...message.record,stage:'navigating'}};
   }
   return {ok:true};
  }});
 function remount(text='Discussion length limit') {
  const replacement=document.createElement('aside');replacement.setAttribute('role','alert');replacement.className='text-danger';replacement.textContent=text;
  alert.replaceWith(replacement);alert=replacement;
 }
 document.querySelector('a')!.addEventListener('click',()=>{navigations++;location.href='https://chatgpt.com/';location.pathname='/';});
 runInContext(errors+'\n'+checking+'\n'+navigation+'\n'+begin+'\n'+route,context);
 const fire=async()=>{assert.equal(timers.size,1);const[id,callback]=[...timers][0];timers.delete(id);time+=30000;callback();await nextTurn();await nextTurn();};
 return {context,state,editor,records,messages,audits,warnings,timers,remount,fire,document,
  route:()=>context.routeError({fingerprint:'error|'+prompt+'|Discussion length limit',response:'Discussion length limit'},prompt,alert),
  ready:()=>{ready=true;},action:(value:string)=>{inspectionAction=value;},verified:(value:boolean)=>{verified=value;},
  missingClock:(proven:boolean)=>{missingClock=true;identityProof=proven;},lostBegin:()=>{lostBegin=true;},
  inspectRace:(hook:()=>void)=>{afterInspect=hook;},reasoningRace:(hook:()=>void)=>{afterReasoning=hook;},counts:()=>({navigations,submitted}),scan:async()=>{context.checkErrors();await nextTurn();await nextTurn();}};
}
for(const when of ['remount','reword','exhaust','probe-unavailable'] as const) {
 const f=await fixture(when),budget={failures:structuredClone(f.state.failures),remainingRetries:f.state.remainingRetries,lastAttempt:f.state.lastAttempt};
 await f.route();assert.equal(f.records.length,0);assert.equal(f.counts().navigations,0);assert.equal(f.timers.size,1,'initial preclaim history failure remains observed');
 if(when==='exhaust'||when==='probe-unavailable'){f.ready();f.remount();await f.scan();}
 await f.fire();assert.equal(f.records.length,1,JSON.stringify({when,warnings:f.warnings,messages:f.messages.map(m=>m.type),state:f.state}));assert.equal(f.counts().navigations,1);assert.equal(f.counts().submitted,1);
 assert.equal(f.records[0].draft,draft);assert.equal(f.records[0].reasoningEffort,'max');assert.equal(f.records[0].reasoningModel,'fixture-model');
 assert.equal(f.timers.size,0);assert.equal(f.state.terminalHandled,true);assert.equal(f.state.handoffRecheckStarted,true,'eligibility is not reset');
 assert.deepEqual({failures:f.state.failures,remainingRetries:f.state.remainingRetries,lastAttempt:f.state.lastAttempt},budget,'observation cannot reset retry budgets');
 assert.equal(f.messages.filter(m=>m.expectedRequestId==='failed-request').length,1,'remounted banner receives exact fresh native request proof');
 assert.equal(f.audits.filter(e=>e.kind==='handoff.navigation_intent').length,1);
 assert.equal(f.editor.value,draft,'source observation never changes the owner editor');
}
for(const change of ['Stop','token','request','prompt','URL','context'] as const) {
 const f=await fixture();await f.route();f.ready();
 if(change==='Stop')f.context.manuallyStoppedRequest={url,startedAt:100000,requestId:'failed-request'};
 if(change==='token')f.context.watchToken++;
 if(change==='request')f.context.__chatgptNotifierRequestId='different-request';
 if(change==='prompt')f.context.latestPromptSnapshot=()=>({promptKey:'/c/history-preclaim-fixture|different-user'});
 if(change==='URL')f.context.location.href=url+'?different-route';
 if(change==='context')f.context.runtimeAvailable=()=>false;
 await f.fire();assert.equal(f.records.length,0,change+' must stop before durable creation');assert.equal(f.counts().navigations,0);assert.equal(f.timers.size,0);assert.equal(f.editor.value,draft);
}
{
 const f=await fixture('Stop');await f.route();assert.equal(f.timers.size,0);assert.equal(f.records.length,0,'Stop during the initial 80 checks cannot become a deferred retry');
}
for(const change of ['Stop','token','request','remount'] as const) {
 const f=await fixture();await f.route();f.ready();
 f.inspectRace(()=>{
  if(change==='Stop')f.context.manuallyStoppedRequest={url,startedAt:100000,requestId:'failed-request'};
  if(change==='token')f.context.watchToken++;
  if(change==='request')f.context.__chatgptNotifierRequestId='different-request';
  if(change==='remount')f.remount();
 });
 await f.fire();assert.equal(f.records.length,0,change+' during native proof cannot reuse the old alert');assert.equal(f.counts().navigations,0);
}
{
 const f=await fixture();await f.route();f.ready();f.verified(false);await f.fire();assert.equal(f.records.length,0);assert.equal(f.timers.size,1);
 f.verified(true);await f.fire();assert.equal(f.records.length,1,'unverified native proof remains read-only until exact proof succeeds');
}
{
 const f=await fixture();await f.route();f.ready();f.action('retry');await f.fire();assert.equal(f.records.length,0);assert.equal(f.timers.size,0,'changed native action cancels terminal recovery');
}
{
 const f=await fixture();await f.route();f.ready();f.lostBegin();await f.fire();assert.equal(f.records.length,1);assert.equal(f.counts().navigations,0);assert.equal(f.timers.size,0,'lost durable-BEGIN reply cannot schedule a blind replay');
 await f.scan();assert.equal(f.records.length,1,'terminal handling and durable intent are never reset after an unknown create result');
}
for(const change of ['Stop','token','request','remount'] as const) {
 const f=await fixture();await f.route();f.ready();
 f.reasoningRace(()=>{
  if(change==='Stop')f.context.manuallyStoppedRequest={url,startedAt:100000,requestId:'failed-request'};
  if(change==='token')f.context.watchToken++;
  if(change==='request')f.context.__chatgptNotifierRequestId='different-request';
  if(change==='remount')f.remount();
 });
 await f.fire();assert.equal(f.records.length,0,change+' after late preclaim reasoning await must precede durable creation');
 assert.equal(f.counts().navigations,0);assert.equal(f.editor.value,draft);
 if(change==='remount'){
  assert.equal(f.timers.size,1,'a positively preclaim late remount remains observable');
  await f.fire();assert.equal(f.records.length,1);assert.equal(f.counts().navigations,1,'fresh native proof may recover the unchanged late remount once');
 } else assert.equal(f.timers.size,0,'late Stop/token/request cancellation cannot be retried');
}
// A terminal red surface can precede removal of the native stop control.
// Remounts during that settling branch are preclaim observations too.
for(const stage of ['before-goal','wait','after-goal','fresh-error'] as const) {
 for(const activeGoal of [false,true]) {
  const f=await fixture();let generating=true,goalReads=0,errorReads=0,remounted=false;
  const goal:Value|null=activeGoal?{id:'original-goal',phase:'waiting',deadlineAt:900000,continuations:3,maxContinuations:7}:null;
  const original=f.context.runtimeMessage;
  f.context.isGenerating=()=>generating;
  f.context.composerActivity=()=>stage==='wait'&&generating?'generating':'idle';
  f.context.runtimeMessage=async(message:Value)=>{
   const result=await original(message);
   if(message.type==='CHATGPT_GOAL_INLINE') {
    goalReads++;
    if(!remounted&&(stage==='before-goal'&&goalReads===1||stage==='after-goal'&&goalReads===2)){f.remount();remounted=true;}
    return {ok:true,record:structuredClone(goal)};
   }
   if(message.type==='CHATGPT_WAIT'&&stage==='wait'&&!remounted){f.remount();remounted=true;generating=false;}
   if(message.type==='CHATGPT_INSPECT_ERROR'&&++errorReads===2&&stage==='fresh-error'&&!remounted){f.remount();remounted=true;}
   if(message.type==='CHATGPT_GOAL_CONTEXT')return {ok:true,text:goal?'Original immutable objective':'',goalId:goal?.id||null,goalRequired:!!goal};
   return result;
  };
  await f.route();assert.equal(f.records.length,0);assert.equal(f.timers.size,1,stage+' settling remount must stay observable');
  generating=false;f.ready();await f.fire();assert.equal(f.records.length,1);assert.equal(f.counts().navigations,1);
  assert.equal(f.records[0].contextGoalId,goal?.id||null,'Goal snapshot remains exact through generation-settle recovery');
  if(goal){assert.equal(goal.continuations,3);assert.equal(goal.maxContinuations,7);assert.equal(goal.phase,'waiting');}
 }
}
for(const change of ['Stop','Pause','Goal-replaced','Goal-created','request','token','late-Goal-stop'] as const) {
 const f=await fixture();let generating=true,remounted=false;
 let goal:Value|null=change==='Goal-created'?null:{id:'original-goal',phase:'waiting',deadlineAt:900000};
 const original=f.context.runtimeMessage;
 f.context.isGenerating=()=>generating;
 f.context.runtimeMessage=async(message:Value)=>{
  const result=await original(message);
  if(message.type==='CHATGPT_GOAL_INLINE'){
   if(!remounted){f.remount();remounted=true;}
   return {ok:true,record:structuredClone(goal)};
  }
  if(message.type==='CHATGPT_GOAL_CONTEXT')return {ok:true,text:'Saved objective',goalId:goal?.id||null,goalRequired:!!goal};
  return result;
 };
 await f.route();assert.equal(f.timers.size,1);generating=false;f.ready();
 if(change==='Stop')goal!.phase='stopped';
 if(change==='Pause')goal!.phase='paused';
 if(change==='Goal-replaced')goal!.id='replacement-goal';
 if(change==='Goal-created')goal={id:'new-goal',phase:'waiting'};
 if(change==='request')f.context.__chatgptNotifierRequestId='replacement-request';
 if(change==='token')f.context.watchToken++;
 if(change==='late-Goal-stop')f.reasoningRace(()=>{goal!.phase='stopped';});
 await f.fire();assert.equal(f.records.length,0,change+' during generation settling cannot create a handoff');
 assert.equal(f.counts().navigations,0);assert.equal(f.timers.size,0);assert.equal(f.editor.value,draft);
}
console.log('History preclaim: initial/later native banner remounts recover once; exact request/Stop/token/URL/draft/mode/budget and unknown-BEGIN fences remain intact.');

{
 const f=await fixture();f.missingClock(false);await f.route();f.ready();await f.fire();
 assert.equal(f.records.length,0,'a missing clock without a request-to-row witness cannot create a handoff');
 assert.equal(f.timers.size,1);
 f.missingClock(true);await f.fire();
 assert.equal(f.records.length,1,'exact captured-user proof recovers late terminal history without inventing a clock');
 assert.equal(f.counts().navigations,1);assert.equal(f.editor.value,draft);
}
