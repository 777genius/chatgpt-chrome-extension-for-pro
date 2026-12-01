import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';

type Value=Record<string,any>;
const source=readFileSync('extension/content-script.js','utf8');
const section=(from:string,to:string)=>source.slice(source.indexOf(from),source.indexOf(to,source.indexOf(from)));
const audit=section('  async function audit(','  void audit(\'watcher.started\');');
const retry=section(source.includes('  function scheduleGoalPreparationRetry(')?'  function scheduleGoalPreparationRetry(':'  async function retryAfterError(',
 '  function rememberCompletionSendIntent(');
const routing=section('  async function routeError(','  function scheduleHandoffReadiness(');
const checking=section('  function checkErrors() {','  errorObserver = new MutationObserver(');
const url='https://chatgpt.com/c/goal-busy-reobserve',path='/c/goal-busy-reobserve',promptKey=path+'|native-user';
const failure='Synthetic unchanged native error',fingerprint=`error|${promptKey}|${failure}`;

function fixture() {
 let inspectionFailures=0,cancelOnWait=false;
 let now=100000,sequence=0,reply:'busy'|'admit'|'duplicate'|'unknown'='busy',alive=true,errorVisible=true,visibleFailure=failure;
 const timers=new Map<number,{delay:number,callback:()=>void|Promise<void>}>(),events:Value[]=[],messages:Value[]=[],errors:string[]=[];
 const state:Value={failures:[],blocked:false,lastAttempt:'',reason:'',remainingRetries:3};
 const goal:Value={id:'same-goal',phase:'blocked',operation:{id:'old-unspent-goal',status:'reserved'},deadlineAt:999999,
  stopRequested:false,pauseRequested:false,manualPending:null,manualOverride:false,handoffPending:false};
 const alert={querySelector:()=>null,isConnected:true},states=new Map([[path,state]]);
 const context=createContext({URL,console,Map,Set,Date:class extends Date {static now(){return now;}},
  location:{href:url,pathname:path},document:{title:'Synthetic retry',querySelectorAll:()=>[alert]},
  __chatgptNotifierAttemptId:'100000',__chatgptNotifierRequestId:'failed-request',
  setTimeout:(callback:()=>void|Promise<void>,delay:number)=>{const id=++sequence;timers.set(id,{delay,callback});return id;},
  clearTimeout:(id:number)=>timers.delete(id),
  crypto:{randomUUID:()=>`retry-operation-${++sequence}`},
  chrome:{storage:{local:{get:async(key:string)=>({[key]:undefined})}}},
  runtimeAvailable:()=>alive,stopContext:()=>{alive=false;},
  runtimeMessage:async(message:Value)=>{
   messages.push(structuredClone(message));
   if(message.type==='CHATGPT_LOG_EVENT') {
    const event=message.event;events.push(structuredClone(event));
    if(event.kind==='retry.planned') {
     if(reply==='busy')return {ok:false,errorCode:'GOAL_PREPARATION_BUSY',goalId:goal.id,goalOperationId:'old-unspent-goal',goalDeadlineAt:goal.deadlineAt};
     if(reply==='duplicate')return {ok:false,duplicate:true,error:'A consumed claim remains fenced'};
     if(reply==='unknown')return {ok:false,unknown:true,error:'Admission outcome is unknown'};
    }
    return {ok:true};
   }
   if(message.type==='CHATGPT_GOAL_INLINE')return {ok:true,record:structuredClone(goal)};
   if(message.type==='CHATGPT_INSPECT_ERROR'){if(inspectionFailures>0){inspectionFailures--;return null;}return {ok:true,action:'retry'};}
   if(message.type==='CHATGPT_RETRY_STATE')return {ok:true,state:{preparationRecovered:false}};
   if(message.type==='CHATGPT_WAIT'){if(cancelOnWait){cancelOnWait=false;context.watchToken++;}now+=message.delayMs;return {ok:true};}
   if(message.type==='CHATGPT_COMPOSER_CONTROL')throw Error('A recheck must never bypass the guarded sender');
   return {ok:true};
  },
  normalize:(value:unknown)=>String(value??'').replace(/\s+/g,' ').trim(),
  retryStates:states,retryState:()=>state,retryStateReady:()=>true,
  retryReadinessTimer:null,retryTask:Promise.resolve(),retryRestoredPath:path,
  visibleErrors:new Set(),recoveryFirstSeen:new Map(),pendingDrafts:new Map(),replacingDraft:false,
  watchToken:0,answerWaitSlot:{cancel(){}},manualSendIntent:null,ERROR_SELECTOR:'synthetic-native-error',
  RETRY_WINDOW_MS:120000,RECOVERY_GRACE_MS:3000,ANSWER_CHECK_THROTTLE_MS:150,errorScanTimer:null,
  currentErrors:()=>errorVisible?[alert]:[],errorTextForAlert:()=>visibleFailure,
  latestPromptSnapshot:()=>({promptKey}),consumeDuration:()=>null,isGenerating:()=>false,composer:()=>null,
  isElementVisible:()=>true,restoreDraft:async()=>{},scheduleActiveCompletionRecovery:()=>{},
  notifyError:(_error:Value,reason:string)=>errors.push(reason),notifySuppressedError:()=>{},notifyOperationWarning:()=>{},
  beginHandoff:async()=>{throw Error('The native retry action must be reclassified before planning');}
 });
 runInContext(readFileSync('extension/goal-policy.js','utf8'),context);
 runInContext(audit+'\n'+retry+'\n'+routing+'\n'+checking,context);
 const settle=async()=>{
  for(let count=0;count<12;count++)await new Promise<void>(resolve=>setImmediate(resolve));
  await context.retryTask;
 };
 const check=async()=>{context.checkErrors();await settle();};
 const tick=async(delay=5000)=>{
  const entry=[...timers.entries()].find(([,timer])=>timer.delay===delay);
  assert.ok(entry,'one bounded no-admission observation is scheduled');
  timers.delete(entry[0]);now+=delay;await entry[1].callback();await settle();
 };
 return {goal,state,context,events,messages,timers,errors,check,tick,settle,
  planCount:()=>events.filter(event=>event.kind==='retry.planned').length,
  failInspection:()=>{inspectionFailures++;},cancelOnWait:()=>{cancelOnWait=true;},mode:(value:typeof reply)=>{reply=value;},hideError:()=>{errorVisible=false;},changeError:(value:string)=>{visibleFailure=value;},advance:(ms:number)=>{now+=ms;},
  retire:()=>{goal.phase='waiting';goal.operation=null;}};
}

{
 const h=fixture();await h.check();
 assert.equal(h.planCount(),1);assert.equal(h.state.blocked,false,'a positively unadmitted Goal-busy plan is deferred');
 assert.equal(h.state.failures.length,1);assert.equal(h.state.remainingRetries,2);
 await h.tick();assert.equal(h.planCount(),1,'an unchanged reservation cannot repeatedly enter the planner');
 h.retire();h.mode('admit');await h.tick();
 assert.equal(h.planCount(),2,'retiring the same Goal reservation reobserves the unchanged native error');
 assert.equal(h.messages.filter(message=>message.type==='CHATGPT_INSPECT_ERROR').length,2,'the native error action is inspected again');
 assert.equal(h.state.failures.length,1,'reobserving the same failed request does not spend another error count');
 assert.equal(h.state.remainingRetries,2,'reobserving an unadmitted preparation does not reset or spend the local budget again');
 assert.equal(h.messages.some(message=>message.type==='CHATGPT_COMPOSER_CONTROL'),false,'reobservation still respects the real editor gate');
}
for(const observed of [true,false]) {
 const h=fixture();await h.check();h.changeError('Synthetic delivery timeout');
 if(observed)await h.check();
 assert.equal(h.planCount(),1,'changed wording does not admit a retry while the Goal remains busy');
 h.retire();h.mode('admit');await h.tick();
 assert.equal(h.planCount(),2,'the same unadmitted request reclassifies its current structural error after Goal retirement');
 assert.equal(h.state.failures.length,1);assert.equal(h.state.remainingRetries,2);
 assert.equal(h.messages.some(message=>message.type==='CHATGPT_COMPOSER_CONTROL'),false);
}
{
 const h=fixture();await h.check();h.changeError('Synthetic delivery timeout');h.context.watchToken++;await h.check();
 h.retire();h.mode('admit');await h.tick();
 assert.equal(h.planCount(),1,'a changed banner cannot conceal an independent Stop/cancellation token');
}
for(const scenario of ['wrong-attempt','wrong-request','wrong-route','changed-token','Stop','Pause','new-goal','unknown-goal-operation','manual-override','hidden-error','expired-goal']) {
 const h=fixture();await h.check();h.retire();h.mode('admit');
 if(scenario==='wrong-attempt')h.context.__chatgptNotifierAttemptId='200000';
 if(scenario==='wrong-request')h.context.__chatgptNotifierRequestId='different-request';
 if(scenario==='wrong-route')h.context.location.pathname='/c/another-fixture';
 if(scenario==='changed-token')h.context.watchToken++;
 if(scenario==='Stop'){h.goal.phase='stopped';h.goal.stopRequested=true;}
 if(scenario==='Pause'){h.goal.phase='paused';h.goal.pauseRequested=true;}
 if(scenario==='new-goal')h.goal.id='replacement-goal';
 if(scenario==='unknown-goal-operation'){h.goal.phase='clicked';h.goal.operation={id:'uncertain-operation',status:'clicked'};}
 if(scenario==='manual-override')h.goal.manualOverride=true;
 if(scenario==='hidden-error')h.hideError();
 if(scenario==='expired-goal')h.advance(1000000);
 await h.tick();assert.equal(h.planCount(),1,scenario+' never rearms this old failure');
 assert.equal(h.messages.some(message=>message.type==='CHATGPT_COMPOSER_CONTROL'),false);
}
{
 const h=fixture();await h.check();h.advance(125000);await h.tick();
 assert.equal(h.planCount(),1,'long Goal preparation stays observation-only');
 assert.ok([...h.timers.values()].some(timer=>timer.delay===30000),'long observation uses a sparse thirty-second timer');
 h.retire();h.mode('admit');await h.tick(30000);
 assert.equal(h.planCount(),2,'retirement after two minutes still reobserves the same failed request');
 assert.equal(h.state.failures.length,1);assert.equal(h.state.remainingRetries,2);
}
for(const refusal of ['duplicate','unknown'] as const) {
 const h=fixture();await h.check();h.retire();h.mode(refusal);await h.tick();
 assert.equal(h.planCount(),2,'the exact local reobservation returns to protected planning');
 assert.equal(h.state.goalPreparationRetry,null,refusal+' cannot reuse the Goal-busy exception');
 await h.check();assert.equal(h.planCount(),2,refusal+' remains deduplicated');
 assert.equal(h.messages.some(message=>message.type==='CHATGPT_COMPOSER_CONTROL'),false);
}
{
 const h=fixture();h.mode('duplicate');await h.check();
 assert.equal(h.state.goalPreparationRetry??null,null,'a generic duplicate never becomes a Goal-busy defer');
 assert.equal(h.planCount(),1);assert.equal(h.messages.some(message=>message.type==='CHATGPT_GOAL_INLINE'),false);
}
console.log('Goal-busy error observation: exact unadmitted failure rechecks the same retired Goal through native routing and protected planning; budgets, Stop and unknown/consumed fences remain.');

// A different chat's pending cleanup timer must not occupy the Goal observation.
{
 const h=fixture();h.context.retryReadinessTimer=12345;await h.check();h.retire();h.mode('admit');await h.tick();
 assert.equal(h.planCount(),2);assert.equal(h.state.remainingRetries,2);
}
// Losing the first worker inspection reply does not spend or lose the ready deferral.
{
 const h=fixture();await h.check();h.retire();h.mode('admit');h.failInspection();await h.tick();
 assert.equal(h.planCount(),2);assert.equal(h.messages.filter(m=>m.type==='CHATGPT_INSPECT_ERROR').length,3);
 assert.equal(h.state.failures.length,1);assert.equal(h.state.remainingRetries,2);
 assert.equal(h.messages.some(m=>m.type==='CHATGPT_COMPOSER_CONTROL'),false);
}

{
 const h=fixture();await h.check();h.retire();h.mode('admit');h.cancelOnWait();await h.tick();
 assert.equal(h.planCount(),1,'a cancellation before the ready scan cannot masquerade as that scan');
 assert.equal(h.messages.some(m=>m.type==='CHATGPT_COMPOSER_CONTROL'),false);
}
