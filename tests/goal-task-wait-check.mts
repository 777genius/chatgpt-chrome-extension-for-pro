import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
import {webcrypto} from 'node:crypto';
const url='https://chatgpt.com/c/task-wait',key='chatgpt-goal:'+url;
const source=readFileSync('extension/service-worker.js','utf8');
const helpers=source.slice(source.indexOf('// A wait carries'),source.indexOf('const ERROR_RECHECK_ALARM='));
type V=Record<string,any>;
function fixture() {
 const data:V={},sent:V[]=[],alarms:V[]=[],routes=new Map<number,string>();let clock=1000000,seq=0,native:V,checkpoint:V,receipt:V,ingress=true,unavailable=false,hung=false,probeCount=0,appendOnProbe=0,grantOnProbe=false;
 let delayedIntent:Promise<void>|null=null,afterDelayedIntent:()=>void=()=>{};
 let probeHook:((count:number)=>void)|null=null;
 const storage={get:async(keys:string|string[])=>structuredClone(Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(k=>[k,data[k]]))),set:async(values:V)=>Object.assign(data,structuredClone(values))};
 let onClear:(()=>Promise<void>)|null=null;
 const chrome={storage:{local:storage},runtime:{getManifest:()=>({version:'fixture'})},
 tabs:{get:async(id:number)=>({id,url:routes.get(id)||url}),query:async()=>[{id:8,url,status:'complete'},{id:7,url,status:'complete'}],sendMessage:async(_id:number,m:V)=>{if(unavailable)throw Error('renderer unavailable');if(hung)return new Promise(()=>{});if(delayedIntent){await delayedIntent;await call('goalController.intent(input)',{input:{url,tabId:7,id:m.goalId,operationId:m.operationId,text:m.text,baselineKey:native.promptKey}});}sent.push(m);afterDelayedIntent();return {ok:true};}},
 scripting:{executeScript:async()=>{probeCount++;probeHook?.(probeCount);if(probeCount===appendOnProbe)await call(grantOnProbe?"appendJournal({kind:'goal.send_intent',operationId:'unknown-grant',sourceUrl:'https://chatgpt.com/'},{id:99,url:'https://chatgpt.com/'})":"appendJournal({kind:'watcher.started',sourceUrl:'https://chatgpt.com/c/unrelated'},{id:99,url:'https://chatgpt.com/c/unrelated'})");return [{result:structuredClone(native)}];}},alarms:{create:async(name:string,options:V)=>alarms.push({name,...options}),clear:async()=>{const hook=onClear;onClear=null;if(hook)await hook();return true;}}};
 const context=createContext({chrome,URL,console,TextEncoder,Uint8Array,setTimeout,clearTimeout,crypto:{subtle:webcrypto.subtle,randomUUID:()=>`wait-${++seq}`},Date:class extends Date{static now(){return clock;}},
 ensureGoalCoordinatorRecovery:async()=>{},ensureJournalStartupRecovery:async()=>{},goalRecoveryProof:()=>()=>ingress,journalIngressSnapshot:()=>({}),goalRequestObservations:new Map(),
 latestRequestReceipt:async()=>receipt,completionCheckpointRead:async()=>checkpoint?structuredClone(checkpoint):checkpoint,inspectCompletedTurn:()=>{}});
 for(const name of ['journal-store','goal-policy','goal-store','goal-recovery-journal'])runInContext(readFileSync('extension/'+name+'.js','utf8'),context);
 runInContext(helpers,context);
 runInContext(source.slice(source.indexOf('async function reconcileWaitingGoalAnswer('),source.indexOf('// Recover only the old pre-navigation false block')),context);
 runInContext('let goalController=withTaskWaitCompletion(ChatGPTGoalStore.create({storage:chrome.storage.local,tabs:chrome.tabs,appendJournal}));',context);
 const call=(code:string,args:V={})=>{Object.assign(context,args);return runInContext(code,context);};
 const setup=async()=>{
  await call('goalController.start(input)',{input:{url,tabId:7,goal:'Synthetic wait',rules:'',maxContinuations:3,maxMinutes:60}});
  const goal=data[key],op=goal.operation;
  await call('goalController.intent(input)',{input:{url,tabId:7,id:goal.id,operationId:op.id,text:op.text}});
  await call('goalController.report(input)',{input:{url,tabId:7,id:goal.id,operationId:op.id,status:'confirmed',newPromptKey:'/c/task-wait|u'}});
  const row=await call('appendJournal(input,{id:7,url:input.sourceUrl})',{input:{kind:'request.started',sourceUrl:url,requestId:'r',eventAt:clock}});
  native={ok:true,url,isLatest:true,isReadOnly:false,generating:false,hasError:false,turnStatus:'complete',assistantCompleted:true,assistantPhase:'final_answer',userId:'u',assistantKey:'a',promptKey:'/c/task-wait|u',userSentAtMs:clock,goalResponse:'Useful progress. TASK_WAIT 2 then TASK_WAIT 1.',goalRawExact:false};
  checkpoint={requestId:'r',startedAt:clock,requestSequence:row.sequence,promptKey:native.promptKey,nativeUserId:'u'};receipt={requestId:'r',startedAt:clock,url,submittedUserId:'u'};sent.length=0;
 };
 const complete=()=>call('goalController.completion(input)',{input:{url,tabId:7,completionKey:native.promptKey+'|a',promptKey:native.promptKey,response:native.goalResponse,nativeVerified:true,userId:native.userId,rawExact:false}});
 return {data,sent,alarms,call,setup,complete,route:(id:number,value:string)=>routes.set(id,value),onProbe:(hook:(count:number)=>void)=>{probeHook=hook;},onAlarmClear:(hook:()=>Promise<void>)=>{onClear=hook;},restart:()=>call('goalController=withTaskWaitCompletion(ChatGPTGoalStore.create({storage:chrome.storage.local,tabs:chrome.tabs,appendJournal}));'),clock:(v:number)=>clock=v,native:(v:V)=>Object.assign(native,v),checkpoint:()=>checkpoint,ingress:(v:boolean)=>ingress=v,grantBetweenProbes:()=>{grantOnProbe=true;appendOnProbe=probeCount+2;},unrelatedBetweenProbes:()=>appendOnProbe=probeCount+2,holdIntent:()=>{let release!:()=>void,finish!:()=>void;delayedIntent=new Promise<void>(resolve=>{release=resolve;});const finished=new Promise<void>(resolve=>{finish=resolve;});afterDelayedIntent=finish;return {release,finished};},receipt:(v:V|null)=>receipt=v as V,hung:(v:boolean)=>hung=v,unavailable:(v:boolean)=>unavailable=v};
}
const f=fixture();await f.setup();
for(const text of ['TASK_WAIT 5.5','TASK_WAIT 5,5','TASK_WAIT 5/2','TASK_WAIT 01','TASK_WAIT -1','XTASK_WAIT 2','TASK_WAIT 2e3','TASK_WAIT 1441'])assert.equal(f.call('ChatGPTGoalPolicy.taskWaitMinutes(text)',{text}),null,text);
assert.equal(f.call('ChatGPTGoalPolicy.taskWaitMinutes(text)',{text:'inline TASK_WAIT 5, then continue; TASK_WAIT 2'}),5);
assert.equal((await f.complete()).ok,true);const wait=structuredClone(f.data[key].taskWait);
assert.equal(wait.minutes,2);assert.equal(f.data[key].phase,'waiting');assert.equal(f.sent.length,0);assert.equal(f.data[key].continuations,0);
await f.complete();assert.deepEqual(f.data[key].taskWait,wait);
await f.call('pumpTaskWaits()');assert.equal(f.sent.length,0);
f.clock(wait.dueAt);await f.call('pumpTaskWaits()');assert.equal(f.sent.length,1);assert.match(f.sent[0].text,/At least 2 minutes have elapsed/);
const reserved=f.data[key].operation;assert.equal(reserved.waitId,wait.id);assert.equal(reserved.recoveryProofRequired,true);
f.restart();f.receipt(null);f.unavailable(true);await f.call('pumpTaskWaits()');assert.equal(f.data[key].operation.id,reserved.id);assert.equal(f.data[key].phase,'blocked');f.unavailable(false);
await f.call('pumpTaskWaits()');assert.equal(f.data[key].operation.id,reserved.id);
const input={url,tabId:7,id:f.data[key].id,operationId:reserved.id,text:reserved.text};
assert.equal((await f.call('goalController.intent(input)',{input})).ok,true);
assert.equal((await f.call('goalController.authorize(input)',{input})).ok,true);
assert.equal((await f.call("appendJournal({kind:'send.authorized',sourceUrl:url,operationId:input.operationId,text:input.text},{id:7,url})",{input,url})).ok,true);
await assert.rejects(f.call("appendJournal({kind:'send.authorized',sourceUrl:url,operationId:input.operationId,text:input.text},{id:7,url})",{input,url}));
assert.equal(f.data[key].continuations,0);
assert.equal((await f.call('goalController.report(input)',{input:{...input,status:'confirmed',newPromptKey:'/c/task-wait|u2'}})).ok,true);
assert.equal(f.data[key].taskWait,null);assert.equal(f.data[key].taskWaitResumeAt,null);
assert.equal(f.data[key].queuedResumeFence,null,'confirmed wait consumes only its previous-answer fence');
assert.equal(f.data[key].continuations,1);
const ordinary=await f.call('goalController.completion(input)',{input:{url,tabId:7,completionKey:'/c/task-wait|u2|a2',promptKey:'/c/task-wait|u2',
  response:'Further useful work',nativeVerified:true,userId:'u2',rawExact:false}});
assert.equal(ordinary.ok,true,'the next ordinary response can reserve a new continuation');
assert.equal(f.data[key].lastCompletionKey,'/c/task-wait|u2|a2');assert.equal(f.data[key].operation?.kind,'continuation');
const duringScan=fixture();await duringScan.setup();
duringScan.onAlarmClear(async()=>{assert.equal((await duringScan.complete()).ok,true);});
await duringScan.call('pumpTaskWaits()');
assert.equal(duringScan.alarms.at(-1)?.when,duringScan.data[key].taskWait.dueAt,'a wait committed during a scan receives its own due-time alarm');
const missing=fixture();await missing.setup();delete missing.checkpoint().requestSequence;assert.equal((await missing.complete()).pendingWait,true);assert.equal(missing.sent.length,0);assert.equal(missing.data[key].taskWait,undefined);
// Reload clears the session cache. Only an exact durable saved-chat manual
// binding can observe this completed answer again without inventing a receipt.
for(const mismatch of ['', 'request','time','user','prompt','owner','source','root','checkpoint','checkpoint-url','checkpoint-user','checkpoint-id','checkpoint-schema','native-identity','conversation','receipt','anchor-operation','changed-checkpoint','changed-native-time','changed-conversation']) {
 const recovered=fixture();await recovered.setup();recovered.receipt(null);
 Object.assign(recovered.checkpoint(),{schema:1,state:'complete',url});recovered.native({nativeUserRequestIdentity:true,nativeConversationId:'task-wait'});
 recovered.data[key].manualStart={tabId:7,requestId:'r',startedAt:1000000,promptKey:'/c/task-wait|u',userId:'u',sourceUrl:url};
 if(mismatch==='request')recovered.data[key].manualStart.requestId='other';
 if(mismatch==='time')recovered.data[key].manualStart.startedAt--;
 if(mismatch==='user')recovered.data[key].manualStart.userId='other';
 if(mismatch==='prompt')recovered.data[key].manualStart.promptKey='/c/task-wait|other';
 if(mismatch==='owner')recovered.data[key].manualStart.tabId=8;
 if(mismatch==='source')recovered.data[key].manualStart.sourceUrl='https://chatgpt.com/c/foreign';
 if(mismatch==='root')recovered.data[key].manualStart.sourceUrl='https://chatgpt.com/';
 if(mismatch==='checkpoint')recovered.checkpoint().state='active';
 if(mismatch==='checkpoint-schema')recovered.checkpoint().schema=2;
 if(mismatch==='checkpoint-url')recovered.checkpoint().url='https://chatgpt.com/c/foreign';
 if(mismatch==='checkpoint-user')recovered.checkpoint().nativeUserId='other';
 if(mismatch==='checkpoint-id'){delete recovered.checkpoint().requestId;delete recovered.data[key].manualStart.requestId;}
 if(mismatch==='native-identity')recovered.native({nativeUserRequestIdentity:false});
 if(mismatch==='conversation')recovered.native({nativeConversationId:'foreign'});
 if(mismatch==='receipt')recovered.receipt({requestId:'conflict',startedAt:1000000});
 if(mismatch==='anchor-operation')recovered.data['chatgpt-journal:event:'+String(recovered.checkpoint().requestSequence).padStart(12,'0')].operationId='automatic';
 if(mismatch.startsWith('changed-'))recovered.onProbe(count=>{if(count!==2)return;
  if(mismatch==='changed-checkpoint')recovered.checkpoint().requestId='later-request';
  if(mismatch==='changed-native-time')recovered.native({userSentAtMs:2000000});
  if(mismatch==='changed-conversation')recovered.native({nativeConversationId:'foreign'});
 });
 const original=structuredClone(recovered.data[key]),result=await recovered.complete();
 assert.equal(result.ok,!mismatch,mismatch||'durable manual binding survives loss of the session cache');
 assert.equal(recovered.sent.length,0,'accepting a wait never sends early');
 for(const field of ['id','goal','rules','deadlineAt','maxMinutes','maxContinuations'])assert.deepEqual(recovered.data[key][field],original[field]);
 if(mismatch)assert.equal(recovered.data[key].taskWait,undefined);
 else {assert.equal(recovered.data[key].taskWait.minutes,2);assert.equal(recovered.data[key].queuedResumeFence.requestId,'r');}
}
const exhausted=fixture();await exhausted.setup();exhausted.data[key].continuations=exhausted.data[key].maxContinuations;
delete exhausted.checkpoint().requestSequence;
const staleBudget=await exhausted.call('goalController.completion(input)',{input:{url,tabId:7,completionKey:'/c/task-wait|other|a',promptKey:'/c/task-wait|other',response:'TASK_WAIT 2',nativeVerified:true,userId:'other',rawExact:false}});
assert.equal(staleBudget.ok,false,'an unrelated completion cannot stop the current Goal');
assert.equal(exhausted.data[key].phase,'waiting');
assert.equal((await exhausted.complete()).ok,true,'exhausted budget takes precedence over missing wait evidence');
assert.equal(exhausted.data[key].phase,'stopped');assert.equal(exhausted.data[key].taskWait,null);
assert.equal(exhausted.data[key].operation,null);assert.equal(exhausted.sent.length,0);
const handoffBudget=fixture();await handoffBudget.setup();
Object.assign(handoffBudget.data[key],{continuations:3,maxContinuations:3,handoffPending:true,handoffEarlyCompletionDeferred:true,
  handoffId:'accepted-handoff',handoffAcceptedUserId:'u',handoffTabId:7});
delete handoffBudget.checkpoint().requestSequence;
const handoffInput={url,tabId:7,completionKey:'/c/task-wait|u|a',promptKey:'/c/task-wait|u',response:'TASK_WAIT 2',nativeVerified:true,userId:'u',rawExact:false};
assert.equal((await handoffBudget.call('goalController.completion(input)',{input:{...handoffInput,handoffBinding:{id:'wrong',acceptedUserId:'u'},proofStillCurrent:()=>true}})).ok,false);
assert.equal(handoffBudget.data[key].phase,'waiting');
assert.equal((await handoffBudget.call('goalController.completion(input)',{input:{...handoffInput,handoffBinding:{id:'accepted-handoff',acceptedUserId:'u'},proofStillCurrent:()=>true}})).ok,true);
assert.equal(handoffBudget.data[key].phase,'stopped');assert.equal(handoffBudget.sent.length,0);
const forged=fixture();await forged.setup();const old=structuredClone(forged.data[key]);
await assert.rejects(forged.call('appendJournal(event,{id:7,url},options)',{url,event:{kind:'goal.answer_wait',sourceUrl:url,goalId:old.id},options:{goalCAS:{url,expected:old,next:{...old,taskWait:{minutes:2}},waitAcceptance:true}}}),{code:'GOAL_FENCE_CHANGED'});
const paused=fixture();await paused.setup();await paused.complete();await paused.call('goalController.control(input)',{input:{action:'pause',url,tabId:7,id:paused.data[key].id}});paused.clock(paused.data[key].taskWait.dueAt);await paused.call('pumpTaskWaits()');assert.equal(paused.sent.length,0);
await paused.call('goalController.control(input)',{input:{action:'resume',url,tabId:7,id:paused.data[key].id}});await paused.call('pumpTaskWaits()');assert.equal(paused.data[key].operation?.waitId,paused.data[key].taskWait.id);
const expired=fixture();await expired.setup();await expired.complete();expired.data[key].phase='blocked';expired.data[key].operation={id:'unknown',waitId:expired.data[key].taskWait.id,status:'intent'};expired.clock(expired.data[key].deadlineAt+1);expired.alarms.length=0;await expired.call('pumpTaskWaits()');assert.equal(expired.alarms.length,0);assert.equal(expired.sent.length,0);assert.equal(expired.data[key].operation.status,'intent');
const changed=fixture();await changed.setup();await changed.complete();changed.clock(changed.data[key].taskWait.dueAt);changed.native({goalResponse:'changed same assistant TASK_WAIT 2'});await changed.call('pumpTaskWaits()');assert.equal(changed.sent.length,0);assert.equal(changed.data[key].operation,null);
const newer=fixture();await newer.setup();await newer.complete();newer.clock(newer.data[key].taskWait.dueAt);await newer.call("appendJournal({kind:'request.started',sourceUrl:url,requestId:'new',eventAt:2000000},{id:7,url})",{url});await newer.call('pumpTaskWaits()');assert.equal(newer.sent.length,0);
const stopped=fixture();await stopped.setup();await stopped.complete();await stopped.call('goalController.control(input)',{input:{action:'stop',url,tabId:7,id:stopped.data[key].id}});assert.equal(stopped.data[key].taskWait,null);await stopped.call('pumpTaskWaits()');assert.equal(stopped.sent.length,0);
const root=fixture();await root.setup();const rootAnchor=root.data['chatgpt-journal:event:'+String(root.checkpoint().requestSequence).padStart(12,'0')];rootAnchor.sourceUrl='https://chatgpt.com/';rootAnchor.observedTabUrl='https://chatgpt.com/';root.data[key].manualStart={sourceUrl:'https://chatgpt.com/'};assert.equal((await root.complete()).errorCode,'TASK_WAIT_REQUEST_UNPROVEN');assert.equal(root.sent.length,0);
for(const suffixError of [false,true]){
 const restored=fixture();await restored.setup();const cp=restored.checkpoint();
 const anchor=restored.data['chatgpt-journal:event:'+String(cp.requestSequence).padStart(12,'0')];
 anchor.sourceUrl='https://chatgpt.com/';anchor.observedTabUrl='https://chatgpt.com/';
 anchor.previousWriteError='Failure before exact restored anchor';
 const allocation=await restored.call("appendJournal({kind:'tab.updated',sourceUrl:url,changes:{url}},{id:7,url})",{url});
 const goal=restored.data[key];goal.originUrl=url;
 goal.restoredIntent={confirmation:'explicit-root-user',requestId:cp.requestId,startedAt:cp.startedAt};
 goal.restoredOriginal={sourceUrl:'https://chatgpt.com/',allocationUrl:url,tabId:7,requestId:cp.requestId,
  startedAt:cp.startedAt,submittedUserId:'u',submittedText:'Synthetic wait',requestSequence:cp.requestSequence,allocationSequence:allocation.sequence};
 goal.queuedResumeFence={requestId:cp.requestId,startedAt:cp.startedAt,requestSequence:cp.requestSequence,userId:'u'};
 if(suffixError)restored.data['chatgpt-journal:event:'+String(allocation.sequence).padStart(12,'0')].previousWriteError='Failure inside suffix';
 assert.equal((await restored.complete()).ok,!suffixError,'only a verified restored anchor may precede a write error');
 assert.equal(restored.sent.length,0);
 assert.equal(Boolean(restored.data[key].taskWait),!suffixError);
}
const early=fixture();await early.setup();early.data[key].phase='sending';early.data[key].operation={id:'early-op',kind:'continuation',status:'intent',createdAt:1000000,tabId:7,text:'payload',baselineKey:'/c/task-wait|u'};
early.native({promptKey:'/c/task-wait|u2',userId:'u2'});Object.assign(early.checkpoint(),{promptKey:'/c/task-wait|u2',nativeUserId:'u2'});early.receipt({requestId:'r',startedAt:1000000,url,submittedUserId:'u2'});
assert.equal((await early.complete()).ok,true);assert.equal(early.data[key].earlyCompletions[0].response,'TASK_WAIT 2');await early.call('goalController.control(input)',{input:{action:'pause',url,tabId:7,id:early.data[key].id}});
await early.call('goalController.report(input)',{input:{url,tabId:7,id:early.data[key].id,operationId:'early-op',status:'confirmed',newPromptKey:'/c/task-wait|u2'}});
await early.call('reconcileStagedTaskWait(goalController,url,7)',{url});assert.equal(early.data[key].phase,'paused');assert.ok(early.data[key].taskWait,JSON.stringify(early.data[key]));assert.equal(early.data[key].taskWait.minutes,2);assert.equal(early.sent.length,0);
const grant=fixture();await grant.setup();grant.data['chatgpt-journal:meta'].active[99]={kind:'goal.send_intent',operationId:'unknown'};assert.equal((await grant.complete()).pendingWait,true);assert.equal(grant.sent.length,0);
// A missed close leaves an unrelated unused ROOT handoff token. The real
// maintenance/writer path revokes only that capability, allowing this same
// Goal to persist its wait and later reserve exactly one continuation.
{
 const closed=fixture();await closed.setup();
 const meta=closed.data['chatgpt-journal:meta'],foreign='https://chatgpt.com/c/closed-wait-fixture',op='closed-wait-transfer';
 meta.active[99]={kind:'handoff.sending',operationId:op,at:900000,requestBindingSchema:1,requestBinding:null};
 delete meta.tabs[99];
 meta.handoffSourceClaims[foreign]={operationId:op,tabId:99,at:899999};
 meta.handoffNavigationClaims[op]={sourceUrl:foreign,tabId:99,at:899999};
 const savedHandoff={id:op,sourceUrl:foreign,stage:'sending',prompt:'Exact saved transfer context\n  kept intact'};
 closed.data['chatgpt-handoff:99']=structuredClone(savedHandoff);
 const original=structuredClone(closed.data[key]),claims=structuredClone(meta.handoffSourceClaims);
 assert.equal((await closed.complete()).pendingWait,true,'unknown token reproduces the absent countdown');
 assert.equal(closed.data[key].taskWait,undefined);assert.equal(closed.sent.length,0);
 await closed.call('revokeClosedHandoffTokens()');
 assert.deepEqual(closed.data[key],original,'revocation cannot rewrite the Goal or its settings');
 assert.deepEqual(closed.data['chatgpt-handoff:99'],savedHandoff);assert.deepEqual(closed.data['chatgpt-journal:meta'].handoffSourceClaims,claims);
 assert.equal(closed.data['chatgpt-journal:meta'].active[99],undefined);
 assert.equal((await closed.complete()).ok,true);
 const savedWait=structuredClone(closed.data[key].taskWait);assert.equal(savedWait.minutes,2);
 await closed.complete();await closed.call('revokeClosedHandoffTokens()');
 assert.deepEqual(closed.data[key].taskWait,savedWait,'repeated observations cannot restart the countdown');
 closed.restart();closed.clock(savedWait.dueAt);await closed.call('pumpTaskWaits()');
 assert.ok(closed.sent.length>0);assert.equal(new Set(closed.sent.map(message=>message.operationId)).size,1);
 assert.match(closed.sent[0].text,/At least 2 minutes have elapsed/);
 const reserved=closed.data[key].operation,input={url,tabId:7,id:original.id,operationId:reserved.id,text:reserved.text};
 assert.equal((await closed.call('goalController.intent(input)',{input})).ok,true);
 assert.equal((await closed.call('goalController.authorize(input)',{input})).ok,true);
 await closed.call("appendJournal({kind:'send.authorized',sourceUrl:url,operationId:input.operationId,text:input.text},{id:7,url})",{input,url});
 await assert.rejects(closed.call("appendJournal({kind:'send.authorized',sourceUrl:url,operationId:input.operationId,text:input.text},{id:7,url})",{input,url}));
 assert.equal((await closed.call('goalController.report(input)',{input:{...input,status:'confirmed',newPromptKey:'/c/task-wait|next'}})).ok,true);
 assert.equal(closed.data[key].continuations,1);assert.equal(closed.data[key].taskWait,null);
 const delivered=closed.sent.length;await closed.call('pumpTaskWaits()');assert.equal(closed.sent.length,delivered);
 await assert.rejects(closed.call("appendJournal({kind:'send.authorized',operationId:op},{id:99})",{op}));
}
// Foreign ROOT ingress must have exact immutable native-source evidence.
// A legacy/unscoped failure remains a veto; carrier ownership is not evidence.
for(const conflict of ['', 'missing-proof','current-route','wrong-user-time','legacy-error','current-error']) {
 const other=fixture();await other.setup();
 const row=await other.call("appendJournal({kind:'request.started',sourceUrl:'https://chatgpt.com/',requestId:'foreign-r',eventAt:1000000},{id:99,url:'https://chatgpt.com/'})");
 const meta=other.data['chatgpt-journal:meta'],foreign='https://chatgpt.com/c/foreign-wait';
 const sequence=++meta.sequence;
 other.data['chatgpt-journal:event:'+String(sequence).padStart(12,'0')]={schema:1,sequence,kind:'request.source_bound',tabId:99,
  operationId:null,requestSequence:row.sequence,requestId:'foreign-r',startedAt:1000000,userId:'foreign-u',
  promptKey:'/c/foreign-wait|foreign-u',sourceUrl:foreign,nativeUserSentAtMs:1000000,proof:'captured-native-user'};
 if(conflict==='missing-proof')other.data['chatgpt-journal:event:'+String(sequence).padStart(12,'0')].proof='unproven';
 if(conflict==='current-route')other.data['chatgpt-journal:event:'+String(sequence).padStart(12,'0')].sourceUrl=url;
 if(conflict==='wrong-user-time')other.data['chatgpt-journal:event:'+String(sequence).padStart(12,'0')].nativeUserSentAtMs=1;
 const flag=++meta.sequence;
 other.data['chatgpt-journal:event:'+String(flag).padStart(12,'0')]={schema:1,sequence:flag,kind:'watcher.started',tabId:99,sourceUrl:foreign,
  previousWriteError:'Synthetic foreign IO',previousWriteContexts:[{schema:1,tabId:99,kind:'watcher.started',routes:[foreign],unknown:false}]};
 if(conflict==='legacy-error')delete other.data['chatgpt-journal:event:'+String(flag).padStart(12,'0')].previousWriteContexts;
 if(conflict==='current-error')other.data['chatgpt-journal:event:'+String(flag).padStart(12,'0')].previousWriteContexts[0].routes=[url];
 const result=await other.complete();assert.equal(result.ok,!conflict,conflict||'foreign proven suffix');
 assert.equal(Boolean(other.data[key].taskWait),!conflict);assert.equal(other.sent.length,0);
}
// Captured wire routing is additive: other-tab ROOT send pages stay ROOT,
// while exact foreign conversation IDs do not strand this wait.
for(const invalid of [false,true]) {
 const wire=fixture();await wire.setup();wire.data['chatgpt-journal:meta'].tabs[99]={id:99,url:'https://chatgpt.com/'};
 await wire.call("journalRequest('request.started',details,captured)",{details:{tabId:99,requestId:'wire-foreign',timeStamp:1000000,documentUrl:'https://chatgpt.com/'},
  captured:{url:'https://chatgpt.com/c/11111111-1111-1111-1111-111111111111',userId:invalid?'short':'wire-foreign-user-0001'}});
 const result=await wire.complete();assert.equal(result.ok,!invalid);assert.equal(Boolean(wire.data[key].taskWait),!invalid);assert.equal(wire.sent.length,0);
}
{
 const wire=fixture();await wire.setup();const sequence=wire.checkpoint().requestSequence;
 Object.assign(wire.data['chatgpt-journal:event:'+String(sequence).padStart(12,'0')],{wireSourceProof:'captured-conversation-id',wireSourceUrl:'https://chatgpt.com/c/11111111-1111-1111-1111-111111111111',wireUserId:'wire-foreign-user-0001'});
 assert.equal((await wire.complete()).pendingWait,true,'a conflicting wire destination cannot validate the current anchor');assert.equal(wire.sent.length,0);
}
const hanging=fixture();await hanging.setup();await hanging.complete();hanging.hung(true);hanging.clock(hanging.data[key].taskWait.dueAt);await hanging.call('pumpTaskWaits()');const hangingOp=hanging.data[key].operation;
assert.equal((await hanging.call('goalController.check(input)',{input:{url,tabId:7,id:hanging.data[key].id,operationId:hangingOp.id}})).ok,true);assert.equal(hanging.data[key].operation.status,'reserved');assert.ok(hanging.alarms.length>0);
hanging.hung(false);await hanging.call('pumpTaskWaits()');assert.equal(hanging.data[key].operation.id,hangingOp.id);assert.equal(hanging.sent.length,1);
for(const marker of ['GOAL_COMPLETE','GOAL_BLOCKED']) {
 const terminal=fixture();await terminal.setup();await terminal.complete();const fence=terminal.data[key].queuedResumeFence;
 const result=await terminal.call('goalController.completion(input)',{input:{url,tabId:7,completionKey:'/c/task-wait|u|terminal',promptKey:'/c/task-wait|u',response:marker,nativeVerified:true,rawExact:true,userId:'u',verifiedQueuedResumeFence:fence}});
 assert.equal(result.ok,true);assert.equal(terminal.data[key].phase,marker==='GOAL_COMPLETE'?'completed':'blocked');assert.equal(terminal.data[key].taskWait,null);assert.equal(terminal.sent.length,0);
}
const unrelated=fixture();await unrelated.setup();unrelated.unrelatedBetweenProbes();assert.equal((await unrelated.complete()).ok,true);assert.equal(unrelated.data[key].taskWait.minutes,2);
const grantRace=fixture();await grantRace.setup();grantRace.grantBetweenProbes();assert.equal((await grantRace.complete()).ok,false);assert.equal(grantRace.data[key].taskWait,undefined);assert.equal(grantRace.sent.length,0);
const observed=fixture();await observed.setup();await observed.complete();observed.clock(observed.data[key].taskWait.dueAt);observed.native({goalResponse:'GOAL_COMPLETE',goalRawExact:true,assistantKey:'terminal'});await observed.call('pumpTaskWaits()');assert.equal(observed.data[key].phase,'completed');assert.equal(observed.data[key].taskWait,null);assert.equal(observed.sent.length,0);
// Drain the initial future-wait scan before advancing the synthetic clock.
// A concurrent wake now intentionally waits for all coalesced scan passes.
const slow=fixture();await slow.setup();await slow.complete();await slow.call('pumpTaskWaits()');slow.clock(slow.data[key].taskWait.dueAt);const held=slow.holdIntent();await slow.call('pumpTaskWaits()');assert.equal(slow.sent.length,0);held.release();await held.finished;assert.equal(slow.sent.length,1);assert.equal(slow.data[key].operation.status,'intent');await slow.call('pumpTaskWaits()');assert.equal(slow.sent.length,1);
console.log('TASK_WAIT actual writer/controller/owner-alarm checks passed');

// A later unclassified ROOT request starves an already-mature wait until
// the internal source-only writer proves its foreign destination. This
// observation never adopts that ROOT checkpoint's answer or a send outcome.
for(const control of ['', 'pause','stop']) {
 const observed=fixture();await observed.setup();await observed.complete();
 const wait=structuredClone(observed.data[key].taskWait),foreign='https://chatgpt.com/c/12345678-1234-1234-1234-123456789abc',uid='foreign-captured-user-001';
 observed.clock(wait.dueAt);
 const row=await observed.call("appendJournal({kind:'request.started',sourceUrl:'https://chatgpt.com/',requestId:'foreign-source-only',eventAt:1000000},{id:99,url:'https://chatgpt.com/'})");
 await observed.call('pumpTaskWaits()');assert.equal(observed.sent.length,0,'unclassified ROOT ingress keeps the mature wait fenced');
 const cpKey='chatgpt-completion-checkpoint:99',cp={schema:1,state:'active',url:'https://chatgpt.com/',requestSourceUrl:'https://chatgpt.com/',
  requestId:'foreign-source-only',startedAt:1000000,requestSequence:row.sequence,submittedUserId:uid,baselineKey:null,promptKey:'',httpCompleted:true};
 observed.data[cpKey]=structuredClone(cp);observed.route(99,foreign);
 if(control)await observed.call('goalController.control(input)',{input:{action:control,url,tabId:7,id:observed.data[key].id}});
 const result=await observed.call('recordCanonicalRequestSource(input)',{input:{tabId:99,url:foreign,expectedCheckpoint:cp,nextCheckpoint:cp,
  submittedUserId:uid,proofStillCurrent:()=>true,sourceObservation:{userId:uid,promptKey:'/c/12345678-1234-1234-1234-123456789abc|'+uid,
    nativeUserSentAtMs:1000000,nativeUserRequestIdentity:true,nativeConversationId:'12345678-1234-1234-1234-123456789abc'}}});
 assert.equal(result.ok,true);assert.deepEqual(observed.data[cpKey],{...cp,sourceBindingSequence:result.sequence});
 await observed.call('pumpTaskWaits()');assert.equal(observed.sent.length,control?0:1,control||'typed immutable source clears only the foreign request fence');
 if(!control)assert.deepEqual(observed.data[key].taskWait,wait,'classification preserves the mature wait and original due time');
}
console.log('Actual source-only writer → foreign-suffix classifier → mature TASK_WAIT coordinator/writer: ROOT checkpoint untouched, timer retained and Pause/Stop still win.');

async function confirmedAutomaticFixture() {
 const f=fixture();await f.setup();
 await f.call('goalController.completion(input)',{input:{url,tabId:7,promptKey:'/c/task-wait|u',completionKey:'/c/task-wait|u|ordinary',response:'Synthetic progress',nativeVerified:true,userId:'u'}});
 const goal=f.data[key],op=goal.operation,input={url,tabId:7,id:goal.id,operationId:op.id,text:op.text,baselineKey:'/c/task-wait|u'};
 await f.call('goalController.intent(input)',{input});assert.equal((await f.call('goalController.authorize(input)',{input})).ok,true);
 await f.call("appendJournal({kind:'send.authorized',sourceUrl:url,operationId:input.operationId,text:input.text},{id:7,url})",{input,url});
 await f.call("appendJournal({kind:'send.dispatched',sourceUrl:url,operationId:input.operationId,text:input.text},{id:7,url})",{input,url});
 const row=await f.call("appendJournal({kind:'request.started',sourceUrl:url,requestId:'automatic-lost-cache',eventAt:1000000,operationId:input.operationId},{id:7,url})",{input,url});
 const uid='automatic-captured-user-001',promptKey='/c/task-wait|'+uid;
 await f.call('goalController.report(input)',{input:{...input,status:'confirmed',newPromptKey:promptKey}});
 Object.assign(f.checkpoint(),{schema:1,state:'complete',url,requestSourceUrl:url,requestId:'automatic-lost-cache',startedAt:1000000,
  requestSequence:row.sequence,promptKey,nativeUserId:uid,nativeUserSentAtMs:1000000,submittedUserId:uid});
 f.native({userId:uid,promptKey,userText:op.text,userSentAtMs:1000000,lastUserSentAtMs:1000000,nativeUserRequestIdentity:true,nativeConversationId:'task-wait'});
 f.receipt(null);f.sent.length=0;
 return {...f,opId:op.id,promptKey,uid};
}
for(const mismatch of ['', 'alias', 'request','checkpoint-state','checkpoint-user','native-raw','native-clock','payload','operation','owner','expected','unconfirmed','missing-send','missing-grant','grant-payload','order','source','source-foreign','alias-unproven','alias-route-missing','alias-typed-user','alias-typed-time','alias-typed-request','receipt-conflict','gap','later-request','changed-native','changed-cp']) {
 const f=await confirmedAutomaticFixture(),rows=Object.values(f.data).filter(v=>v?.operationId===f.opId),cp=f.checkpoint();
 if(mismatch.startsWith('alias'))f.native({nativeConversationId:'local-chatgpt:synthetic-auto'});
 if(mismatch==='alias'||mismatch.startsWith('alias-typed-')) {
  const request=rows.find(v=>v.kind==='request.started')!;request.sourceUrl='https://chatgpt.com/';request.observedTabUrl=url;cp.requestSourceUrl='https://chatgpt.com/';
  f.data['chatgpt-completion-checkpoint:7']=structuredClone(cp);
  const proof=await f.call('recordCanonicalRequestSource(input)',{input:{tabId:7,url,expectedCheckpoint:cp,nextCheckpoint:cp,
   submittedUserId:f.uid,proofStillCurrent:()=>true}});
  cp.sourceBindingSequence=proof.sequence;
  const typed=f.data['chatgpt-journal:event:'+String(proof.sequence).padStart(12,'0')];
  if(mismatch==='alias-typed-user')typed.userId='different';
  if(mismatch==='alias-typed-time')typed.nativeUserSentAtMs++;
  if(mismatch==='alias-typed-request')typed.requestSequence--;
 }
 if(mismatch==='alias-unproven')delete cp.submittedUserId;
 if(mismatch==='request')cp.requestId='different';
 if(mismatch==='checkpoint-state')cp.state='active';
 if(mismatch==='checkpoint-user')cp.nativeUserId='different';
 if(mismatch==='native-raw')f.native({nativeUserRequestIdentity:false});
 if(mismatch==='native-clock')f.native({userSentAtMs:1001000});
 if(mismatch==='payload')f.native({userText:'different accepted send'});
 if(mismatch==='operation')f.data[key].lastConfirmedOperation.id='different';
 if(mismatch==='owner')f.data[key].lastConfirmedOperation.tabId=8;
 if(mismatch==='expected')f.data[key].expectedPromptKey='/c/task-wait|later-manual';
 if(mismatch==='unconfirmed')rows.find(v=>v.kind==='goal.confirmed')!.kind='goal.clicked';
 if(mismatch==='missing-send')rows.find(v=>v.kind==='send.dispatched')!.kind='watcher.started';
 if(mismatch==='missing-grant')rows.find(v=>v.kind==='send.authorized')!.kind='watcher.started';
 if(mismatch==='grant-payload')rows.find(v=>v.kind==='send.authorized')!.text='different authorized payload';
 if(mismatch==='order')rows.find(v=>v.kind==='send.dispatched')!.sequence=rows.find(v=>v.kind==='send.authorized')!.sequence;
 if(mismatch==='source')Object.assign(rows.find(v=>v.kind==='request.started')!,{sourceUrl:'https://chatgpt.com/',observedTabUrl:'https://chatgpt.com/'});
 if(mismatch==='source-foreign')rows.find(v=>v.kind==='request.started')!.sourceUrl='https://chatgpt.com/c/foreign';
 if(mismatch==='receipt-conflict')f.receipt({requestId:'conflict',startedAt:1000000});
 if(mismatch==='gap')delete f.data['chatgpt-journal:event:'+String(rows.find(v=>v.kind==='send.dispatched')!.sequence).padStart(12,'0')];
 if(mismatch==='later-request')await f.call("appendJournal({kind:'request.started',sourceUrl:url,requestId:'later-manual',eventAt:1000001},{id:7,url})",{url});
 if(mismatch==='changed-native')f.onProbe(count=>{if(count===2)f.native({userText:'changed'});});
 if(mismatch==='changed-cp')f.onProbe(count=>{if(count===2)cp.requestId='changed';});
 if(!mismatch)f.clock(1050000);
 const before=structuredClone(f.data[key]),result=await f.complete(),accepted=['','alias'].includes(mismatch);
 assert.equal(result.ok,accepted,mismatch||'completed confirmed automatic send survives a lost session receipt');
 assert.equal(f.sent.length,0,'recovering automatic observation never resends');
 for(const name of ['goal','deadlineAt','maxMinutes','maxContinuations','continuations'])assert.deepEqual(f.data[key][name],before[name]);
 if(accepted) {
  const wait=structuredClone(f.data[key].taskWait);assert.equal(wait.startedAt,mismatch?1000000:1050000,'a recovered wait starts at fresh observation, never the old request time');assert.equal(wait.dueAt,wait.startedAt+120000);
  await f.complete();assert.deepEqual(f.data[key].taskWait,wait);
 } else assert.equal(Boolean(f.data[key].taskWait),false,mismatch);
}
console.log('Lost-cache automatic TASK_WAIT: confirmed exact operation/payload/CP/native identity recovery, alias with independent raw proof, and conflicting/unknown/newer/racing evidence refusals passed.');

for(const action of ['pause','stop']) {
 const f=await confirmedAutomaticFixture();await f.call('goalController.control(input)',{input:{action,url,tabId:7,id:f.data[key].id}});
 await f.complete();assert.equal(f.sent.length,0);assert.equal(f.data[key].phase,action==='pause'?'paused':'stopped');
 if(action==='pause'){assert.ok(f.data[key].taskWait);f.clock(f.data[key].taskWait.dueAt);await f.call('pumpTaskWaits()');assert.equal(f.sent.length,0);}
 else assert.equal(Boolean(f.data[key].taskWait),false);
}
