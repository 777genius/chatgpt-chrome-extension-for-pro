import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';

const source=readFileSync('extension/content-script.js','utf8');
const section=(first:string,last:string)=>source.slice(source.indexOf(first),source.indexOf(last,source.indexOf(first)));
const checking=section('  function checkErrors() {','  function scheduleErrorCheck(');
const routing=section('  async function routeError(','  function scheduleHandoffReadiness()');
const beginning=section('  async function beginHandoff(','  function notifySuppressedError(');
const flush=()=>new Promise<void>(resolve=>setImmediate(resolve));
const url='https://chatgpt.com/c/terminal-goal-fixture',prompt='/c/terminal-goal-fixture|current-user';
type Value=Record<string,any>;

// An old retained banner is not a new failure until the native latest turn
// positively binds its exact visible error and delivery timestamp.
for(const scenario of ['terminal','retry','wrong-time','unknown','failed-probe','changed-request','unverified']) {
 const alert={isConnected:true,querySelector:()=>null},scans:number[]=[],routed:Value[]=[];
 const seen=new Map([[alert,{at:1,identity:'old-request|old-prompt',text:'Discussion length limit'}]]);
 const context=createContext({location:{pathname:'/c/terminal-goal-fixture'},document:{title:'Fixture',querySelectorAll:()=>[alert]},
  retryStateReady:()=>true,runtimeAvailable:()=>true,pendingDrafts:new Map(),replacingDraft:false,
  errorScanTimer:null,recoveryFirstSeen:seen,visibleErrors:new Set(),currentErrors:()=>[alert],
  errorTextForAlert:()=> 'Discussion length limit',latestPromptSnapshot:()=>({promptKey:prompt}),
  runtimeMessage:async(message:Value)=>{
   assert.equal(message.expectedRequestId,'current-request');assert.equal(message.expectedStartedAt,100000);
   if(scenario==='changed-request')context.__chatgptNotifierAttemptId='another-request';
   return {ok:scenario!=='failed-probe',action:scenario==='unknown'?'unknown':scenario==='retry'?'retry':'new-chat',
    deliveryUserSentAtMs:scenario==='wrong-time'?200000:100000,deliveryRequestVerified:scenario!=='unverified'};
  },scheduleErrorCheck:(delay:number)=>scans.push(delay),watchToken:1,answerWaitSlot:{cancel(){}},
  retryState:()=>({}),consumeDuration:()=>null,routeError:(error:Value)=>routed.push(error),ERROR_SELECTOR:'aside',RECOVERY_GRACE_MS:1000});
 Object.assign(context,{__chatgptNotifierAttemptId:'current-request',__chatgptNotifierRequestId:'current-request',__chatgptNotifierRequestStartedAt:100000});
 runInContext(checking,context);context.checkErrors();await flush();
 assert.equal(scans.length,['terminal','retry'].includes(scenario)?1:0,scenario+' must prove the current native failure');
 if(scans.length){context.checkErrors();await flush();assert.equal(routed.length,1,scenario+' becomes eligible exactly once');}
 else assert.equal(routed.length,0,scenario+' cannot trigger handoff or retry');
}

function pendingFixture(historyFirst=false) {
 let time=100000,sequence=0,attempts=0,navigations=0;
 const timers=new Map<number,{fn:()=>void,delay:number}>(),messages:Value[]=[];
 let activeAlert={isConnected:true,text:'Discussion length limit',querySelector:()=>null};
 const originalAlert=activeAlert,handoffs:Value[]=[];
 const goal:Value={id:'original-goal',phase:'blocked',operation:{id:'old-unspent',status:'reserved'},
  deadlineAt:500000,stopRequested:false,pauseRequested:false,manualOverride:false,manualPending:null,handoffPending:false};
 const state:Value={blocked:false,terminalHandled:false,failures:[1,2],remainingRetries:2,lastAttempt:'unchanged'};
 const context=createContext({Date:class extends Date{static now(){return time;}},
  location:{href:url,pathname:'/c/terminal-goal-fixture'},document:{title:'Fixture',querySelectorAll:()=>[activeAlert]},ERROR_SELECTOR:'aside',
  historyRetryTimer:null,visibleErrors:new Set([`error|${prompt}|Discussion length limit`]),
  recoveryFirstSeen:new Map([[activeAlert,{at:time,identity:`100000|${prompt}`,text:activeAlert.text}]]),latestPromptSnapshot:()=>({promptKey:prompt}),
  errorTextForAlert:(node:typeof activeAlert)=>node.text,retryState:()=>state,runtimeAvailable:()=>true,
  retryStateReady:()=>true,errorScanTimer:null,pendingDrafts:new Map(),replacingDraft:false,watchToken:1,answerWaitSlot:{cancel(){}},
  currentErrors:()=>[activeAlert],consumeDuration:()=>null,RECOVERY_GRACE_MS:3000,
  audit:async()=>{},notifyError:()=>{},notifyOperationWarning:()=>{},scheduleErrorCheck:()=>{},
  setTimeout:(fn:()=>void,delay:number)=>{const id=++sequence;timers.set(id,{fn,delay});return id;},
  runtimeMessage:async(message:Value)=>{
   messages.push(message);
   if(message.type==='CHATGPT_GOAL_RECOVER')return {ok:true,pending:true,canRetry:true};
   if(message.type==='CHATGPT_GOAL_INLINE')return {ok:true,record:structuredClone(goal)};
   return {ok:true,action:'new-chat',deliveryUserSentAtMs:100000,deliveryRequestVerified:true,messages:[{role:'user',text:'Sent objective'}],incomplete:false};
  },beginHandoff:async(error:Value,_info:Value,alert:typeof activeAlert)=>{
   attempts++;
   if(historyFirst&&attempts===1)throw Object.assign(Error('Не удалось получить полные последние сообщения; исходный чат сохранён'),{code:'HANDOFF_HISTORY_PENDING'});
   if(attempts===(historyFirst?2:1))throw Object.assign(Error('Goal preparation has not been reconciled'),
    {code:'HANDOFF_GOAL_PENDING',goalId:goal.id,goalDeadlineAt:goal.deadlineAt});
   navigations++;handoffs.push({error,alert});
  }});
 Object.assign(context,{__chatgptNotifierAttemptId:'100000',__chatgptNotifierRequestId:'current-request'});
 runInContext(routing+'\n'+checking,context);
 return {context,goal,state,timers,messages,handoffs,navigations:()=>navigations,attempts:()=>attempts,advance:(delta:number)=>{time+=delta;},
  route:()=>context.routeError({fingerprint:'terminal',response:'Discussion length limit'},prompt,originalAlert),
  scan:async()=>{context.checkErrors();await flush();await flush();},
  reword:()=>{activeAlert.text='Native discussion capacity reached';},
  remount:()=>{activeAlert.isConnected=false;activeAlert={isConnected:true,text:'Native discussion capacity reached',querySelector:()=>null};return activeAlert;},
  tick:async()=>{assert.equal(timers.size,1);const[id,timer]=[...timers][0];timers.delete(id);time+=timer.delay;timer.fn();await flush();await flush();}};
}
for(const scenario of ['wording','remount','remount-and-scan']) {
 const h=pendingFixture();await h.route();
 if(scenario==='wording')h.reword();else h.remount();
 if(scenario!=='remount')await h.scan();
 await h.tick();assert.equal(h.navigations(),0,'the same Goal reservation is still only observed');
 h.goal.phase='waiting';h.goal.operation=null;await h.tick();
 assert.equal(h.navigations(),1,scenario+' does not strand a positively pre-claim terminal wait');
 assert.equal(h.handoffs[0].alert.isConnected,true,'the protected handoff receives the current alert node');
 assert.equal(h.handoffs[0].error.response,'Native discussion capacity reached','the protected handoff receives fresh error text');
 assert.equal(h.handoffs[0].error.fingerprint,`error|${prompt}|Native discussion capacity reached`);
 assert.equal(h.state.handoffGoalRetry,null,'successful re-entry retires the read-only deferral');
}
{
 const h=pendingFixture();await h.route();h.context.watchToken++;h.reword();await h.scan();
 h.goal.phase='waiting';h.goal.operation=null;await h.tick();
 assert.equal(h.navigations(),0,'rewording cannot conceal an independent Stop/cancellation token');
 assert.equal(h.timers.size,0);assert.equal(h.state.handoffGoalRetry,null);
}
{
 const h=pendingFixture(),budget={failures:structuredClone(h.state.failures),remainingRetries:h.state.remainingRetries,lastAttempt:h.state.lastAttempt};
 await h.route();assert.equal(h.timers.size,1);assert.equal([...h.timers.values()][0].delay,5000);
 await h.tick();assert.equal(h.attempts(),1,'an unreconciled reservation is only observed');assert.equal(h.navigations(),0);
 h.goal.phase='waiting';h.goal.operation=null;
 await h.tick();assert.equal(h.attempts(),2,'the same recovered Goal re-enters all handoff guards');assert.equal(h.navigations(),1);
 assert.equal(h.timers.size,0);assert.equal(h.goal.id,'original-goal');
 assert.deepEqual({failures:h.state.failures,remainingRetries:h.state.remainingRetries,lastAttempt:h.state.lastAttempt},budget,'read-only waiting never renews retry limits');
 assert.equal(h.messages.some(message=>message.type==='CHATGPT_GOAL_RECOVER'),true);
}
for(const scenario of ['Stop','Pause','new-goal','unknown-send','manual-override','request-changed','deadline']) {
 const h=pendingFixture();await h.route();
 if(scenario==='Stop')h.goal.stopRequested=true;
 if(scenario==='Pause')h.goal.phase='paused';
 if(scenario==='new-goal')h.goal.id='different-goal';
 if(scenario==='unknown-send')h.goal.operation.status='intent';
 if(scenario==='manual-override')h.goal.manualOverride=true;
 if(scenario==='request-changed')h.context.__chatgptNotifierRequestId='another-request';
 if(scenario==='deadline')h.advance(500000);
 await h.tick();assert.equal(h.navigations(),0,scenario+' cannot navigate');assert.equal(h.timers.size,0,scenario+' retires observation');
}
{
 const h=pendingFixture();await h.route();h.advance(125000);await h.tick();
 assert.equal([...h.timers.values()][0].delay,30000,'long Goal preparation uses sparse observation within the original deadline');
}

// The actual pre-navigation function preserves only the worker's explicit
// recoverable refusal, and cannot click before that same Goal is claimed.
for(const metadata of [{goalId:'original-goal',goalRequired:true},{goalId:null,goalRequired:false},{}]) {
 let navigations=0;
 let submitted:Value|undefined;
 const alert={isConnected:true},editor={},context=createContext({location:{href:url,pathname:'/c/terminal-goal-fixture'},
  runtimeAvailable:()=>true,handoffBusy:false,handoffRecord:null,latestPromptSnapshot:()=>({promptKey:prompt}),errorTextForAlert:()=> 'Discussion length limit',
  isGenerating:()=>false,resolveHandoffSuccessor:async()=>{},handoffText:()=> 'Saved history',reasoningMode:async()=>({value:'max',model:'fixture-model'}),
  composer:()=>editor,rawEditorText:()=>'',composerHasAttachments:()=>false,document:{title:'Fixture'},crypto:{randomUUID:()=> 'handoff-fixture'},
  RETRY_WINDOW_MS:120000,runtimeMessage:async(message:Value)=>{
   if(message.type==='CHATGPT_GOAL_CONTEXT')return {ok:true,text:'Original immutable Goal',...metadata};
   submitted=message.record;
   return {ok:false,error:'Goal pending',errorCode:'HANDOFF_GOAL_PENDING',goalId:'original-goal',goalDeadlineAt:500000};
  },
  navigateHandoffSource:async()=>{navigations++;}});
 runInContext(beginning,context);
 await assert.rejects(()=>context.beginHandoff({response:'Discussion length limit'},{messages:[{role:'user',text:'Sent objective'}]},alert),
  (error:any)=>error.code==='HANDOFF_GOAL_PENDING'&&error.goalId==='original-goal'&&error.goalDeadlineAt===500000);
 assert.equal(navigations,0,'a refusal before Goal claim never navigates');
 assert.ok(submitted);
 if(Object.hasOwn(metadata,'goalId')) {
  assert.equal(submitted.contextGoalId,(metadata as Value).goalId,'the saved payload retains its atomic Goal identity, including explicit absence');
  assert.equal(submitted.contextGoalRequired,(metadata as Value).goalRequired);
 } else {
  assert.equal(Object.hasOwn(submitted,'contextGoalId'),false,'legacy worker replies omit additive identity metadata');
  assert.equal(Object.hasOwn(submitted,'contextGoalRequired'),false);
 }
}
console.log('Terminal handoff: positively bound inherited banners re-observe once; the same Goal must recover before navigation, with Stop/unknown/request/deadline and retry budgets preserved.');

// The history wait can turn into a Goal wait after its first successful capture.
for(const scenario of ['resume','Stop','request-changed','cancel-before-upgrade']) {
 const h=pendingFixture(true);await h.route();
 if(scenario==='cancel-before-upgrade')h.context.watchToken++;
 await h.tick();assert.equal(h.attempts(),scenario==='cancel-before-upgrade'?1:2);assert.equal(h.navigations(),0);
 if(scenario==='cancel-before-upgrade'){assert.equal(h.timers.size,0);continue;}
 assert.equal(h.state.handoffGoalRetry.goalId,h.goal.id);assert.equal(h.timers.size,1);
 if(scenario==='Stop')h.goal.stopRequested=true;
 if(scenario==='request-changed')h.context.__chatgptNotifierRequestId='new-request';
 h.goal.phase='waiting';h.goal.operation=null;await h.tick();
 assert.equal(h.navigations(),scenario==='resume'?1:0);assert.equal(h.timers.size,0);
}
