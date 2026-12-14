import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
import {webcrypto} from 'node:crypto';
type V=Record<string,any>;
const worker=readFileSync('extension/service-worker.js','utf8');
const url='https://chatgpt.com/c/12345678-1234-1234-1234-123456789abc',root='https://chatgpt.com/';
const uid='synthetic-saved-user-001',promptKey=new URL(url).pathname+'|'+uid,baselineKey=new URL(url).pathname+'|older-user';
const goalKey='chatgpt-goal:'+url,cpKey='chatgpt-completion-checkpoint:7';
const tick=()=>new Promise<void>(resolve=>setImmediate(resolve));
async function fixture(missingClock=false) {
 const data:V={},sent:V[]=[],writes:V[]=[],receipts=new Map<number,V>();let clock=1000000,serial=0;
 let requestListener!:(details:V)=>void,messageListener!:(message:V,sender:V,reply:(value:V)=>void)=>unknown;
 const native:V={ok:true,url,isLatest:true,isReadOnly:false,firstTurn:false,generating:false,hasError:false,
  turnStatus:'complete',assistantCompleted:true,assistantPhase:'final_answer',assistantKey:'synthetic-answer',
  userId:uid,userText:'Synthetic saved-chat objective',promptKey,userSentAtMs:clock,lastUserSentAtMs:clock,
  nativeUserRequestIdentity:true,nativeConversationId:new URL(url).pathname.split('/').at(-1),goalResponse:'Useful progress. TASK_WAIT 2',goalRawExact:false};
 if(missingClock){native.userSentAtMs=null;native.lastUserSentAtMs=null;}
 const storage={get:async(keys:string|string[])=>structuredClone(Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(k=>[k,data[k]]))),
  set:async(values:V)=>{writes.push(structuredClone(values));Object.assign(data,structuredClone(values));}};
 const chrome={storage:{local:storage},runtime:{getManifest:()=>({version:'synthetic'}),onMessage:{addListener:(fn:typeof messageListener)=>{messageListener=fn;}}},
  tabs:{get:async(id:number)=>({id,url}),query:async()=>[{id:7,url,status:'complete'}],sendMessage:async(_id:number,message:V)=>{sent.push(message);return {ok:true};}},
  scripting:{executeScript:async()=>[{result:structuredClone(native)}]},webRequest:{onBeforeRequest:{addListener:(fn:typeof requestListener)=>{requestListener=fn;}}},
  alarms:{create:async()=>{},clear:async()=>true}};
 const context=createContext({URL,console,chrome,TextEncoder,TextDecoder,Uint8Array,setTimeout,clearTimeout,
  Date:class extends Date{static now(){return clock;}},crypto:{subtle:webcrypto.subtle,randomUUID:()=>`saved-intent-${++serial}`},
  CHATGPT_REQUEST_FILTER:{urls:[]},isAnswerStreamRequest:()=>true,statusReceipt:()=>({epoch:'synthetic',order:1}),
  manualRequestReceiptsByTab:receipts,rememberRequestReceipt:async()=>{},latestRequestReceipt:async()=>receipts.get(7)||null,
  readChatStatus:async()=>({revision:1,status:{kind:'loading',eventAt:1000000}}),markChatLoading:async()=>({}),broadcastChatStatus:async()=>{},
  bindRequestOperationReceipt:async(tabId:number,requestId:string,startedAt:number,operationId:string)=>{const receipt=receipts.get(tabId);if(receipt?.requestId===requestId&&receipt.startedAt===startedAt)receipt.operationId=operationId;},handoffKey:(id:number)=>'chatgpt-handoff:'+id,
  signalConversationRequestEvent:async()=>{},stageObservedGoalFollowup:async()=>{},inspectCompletedTurn:()=>{},
  ensureGoalCoordinatorRecovery:async()=>{},ensureJournalStartupRecovery:async()=>{},goalRecoveryProof:()=>()=>true,
  reconcileDetachedReply:async()=>({changed:false}),reconcileFailedCompletionLoading:async()=>({changed:false})});
 for(const name of ['handoff-title','goal-policy','goal-store','goal-request-proof','completion-checkpoint','goal-recovery-journal','journal-store'])
  runInContext(readFileSync('extension/'+name+'.js','utf8'),context);
 runInContext(worker.slice(worker.indexOf('// A wait carries'),worker.indexOf('const ERROR_RECHECK_ALARM=')),context);
 runInContext(worker.slice(worker.indexOf('async function reconcileWaitingGoalAnswer('),worker.indexOf('// Recover only the old pre-navigation false block')),context);
 runInContext('let goalController=withTaskWaitCompletion(ChatGPTGoalStore.create({storage:chrome.storage.local,tabs:chrome.tabs,appendJournal}));',context);
 runInContext(worker.slice(worker.indexOf('const goalRequestObservations=new Map();'),worker.indexOf('// Submitted-body evidence survives')),context);
 runInContext(worker.slice(worker.indexOf('async function verifySteeringGoalRequest('),worker.indexOf('// An initial native conversation')),context);
 runInContext(worker.slice(worker.indexOf('async function bindCompletionNativeIdentity('),worker.indexOf('// Legacy checkpoints')),context);
 runInContext(worker.slice(worker.indexOf('chrome.webRequest.onBeforeRequest.addListener'),worker.indexOf('chrome.webRequest.onCompleted.addListener')),context);
 runInContext(worker.slice(worker.indexOf('chrome.runtime.onMessage.addListener'),worker.indexOf('chrome.tabs.onRemoved.addListener')),context);
 const call=(code:string,values:V={})=>{Object.assign(context,values);return runInContext(code,context);};
 const message=(input:V)=>new Promise<V>(resolve=>messageListener(input,{tab:{id:7,url},frameId:0},resolve));
 await call("appendJournal({kind:'watcher.started',sourceUrl:url},{id:7,url})",{url});
 const arm=(await call('goalController.composerArm({tabId:7,url})',{url})).record;
 await call('goalController.composerIntent(input)',{input:{tabId:7,url,armId:arm.id,eventAt:clock,text:native.userText,baselineKey}});
 assert.equal((await message({type:'CHATGPT_COMPLETION_CHECKPOINT',action:'intent',url,baselineKey,at:clock-1})).ok,true);
 const body={action:'next',conversation_id:new URL(url).pathname.split('/').at(-1),messages:[{id:uid,author:{role:'user'},content:{content_type:'text',parts:[native.userText]}}]};
 requestListener({tabId:7,requestId:'saved-request',timeStamp:clock,...(missingClock?{documentUrl:url}:{initiator:'https://chatgpt.com'}),requestBody:{raw:[{bytes:new TextEncoder().encode(JSON.stringify(body)).buffer}]}});
 await tick();await call('journalQueue');await tick();
 assert.equal(data[cpKey].url,url,'actual missing-document request retains the exact saved intent route');
 assert.equal(data[cpKey].baselineKey,baselineKey,'the saved-chat baseline is never replaced with a first-turn empty baseline');
 assert.equal(data[cpKey].requestSourceUrl,missingClock?url:root);assert.equal(receipts.get(7)?.url,missingClock?url:'');
 const request=Object.values(data).find(v=>v?.kind==='request.started')!;
 assert.equal(request.sourceUrl,url,'actual writer retains its immutable observed saved-chat source');
 assert.equal(request.wireSourceUrl,url);assert.equal(request.wireUserId,uid);
 const requestBefore=structuredClone(request);
 assert.equal((await message({type:'CHATGPT_COMPLETION_CHECKPOINT',action:'update',url,startedAt:clock,requestId:'saved-request',baselineKey,promptKey,httpCompleted:true})).ok,true);
 if(missingClock){assert.equal(data[cpKey].nativeUserId,undefined);assert.equal(data[cpKey].submittedUserId,uid);}
 else {assert.equal(data[cpKey].nativeUserId,uid);assert.ok(data[cpKey].sourceBindingSequence);}
 assert.deepEqual(request,requestBefore);assert.equal(data[cpKey].requestSourceUrl,missingClock?url:root);assert.equal(receipts.get(7)?.url,missingClock?url:'');
 const sourceWrites=writes.filter(batch=>Object.values(batch).some(v=>v?.kind==='request.source_bound'));
 assert.equal(sourceWrites.length,missingClock?0:1);
 if(!missingClock)assert.ok(sourceWrites[0][cpKey],'source event and checkpoint commit in the same writer batch');
 assert.equal((await call('bindNativeComposerGoal(7,url,armId)',{url,armId:arm.id})).ok,true);
 await tick();
 const complete=()=>call('goalController.completion(input)',{input:{url,tabId:7,promptKey,userId:uid,completionKey:promptKey+'|synthetic-answer',response:native.goalResponse,nativeVerified:true,rawExact:false}});
 return {data,sent,call,complete,message,clock:(value:number)=>clock=value,native:(value:V)=>Object.assign(native,value),loseReceipt:()=>receipts.clear(),
  submit:(body:V,requestId:string)=>requestListener({tabId:7,requestId,timeStamp:clock,documentUrl:url,requestBody:{raw:[{bytes:new TextEncoder().encode(JSON.stringify(body)).buffer}]}})};
}
{
 const f=await fixture(),wait=structuredClone(f.data[goalKey].taskWait);
 assert.equal(wait.minutes,2,'verified saved-chat Goal completion accepts TASK_WAIT through the real coordinator/writer');
 assert.equal(f.sent.length,0);assert.equal(f.data[goalKey].continuations,0);
 await f.complete();assert.deepEqual(f.data[goalKey].taskWait,wait,'duplicate completion cannot restart the wait');
 await f.call('pumpTaskWaits()');assert.equal(f.sent.length,0);
 f.clock(wait.dueAt);await f.call('pumpTaskWaits()');assert.equal(f.sent.length,1);
 const op=f.data[goalKey].operation;
 const input={url,tabId:7,id:f.data[goalKey].id,operationId:op.id,text:op.text,baselineKey:promptKey};
 assert.equal((await f.call('goalController.intent(input)',{input})).ok,true);
 assert.equal((await f.call('goalController.authorize(input)',{input})).ok,true);
 assert.equal((await f.call("appendJournal({kind:'send.authorized',sourceUrl:url,operationId:input.operationId,text:input.text},{id:7,url})",{url,input})).ok,true);
 await assert.rejects(f.call("appendJournal({kind:'send.authorized',sourceUrl:url,operationId:input.operationId,text:input.text},{id:7,url})",{url,input}));
}
for(const action of ['pause','stop']) {
 const f=await fixture(),due=f.data[goalKey].taskWait.dueAt;
 await f.call('goalController.control(input)',{input:{action,url,tabId:7,id:f.data[goalKey].id}});
 f.clock(due);await f.call('pumpTaskWaits()');assert.equal(f.sent.length,0,action+' wins over the recovered wait');
}
console.log('Saved intent → actual request/checkpoint/native source writer → manual Goal/TASK_WAIT → due-time protected authorization: exact source retention, duplicate/pause/stop/one-click fences passed.');

// The next automatic continuation carries its own captured wire identity.
// After its positive ACK and checkpoint completion, reload can lose only the
// session receipt while native retains a local alias for this saved chat.
{
 const f=await fixture(),due=f.data[goalKey].taskWait.dueAt;f.clock(due);await f.call('pumpTaskWaits()');
 const goal=f.data[goalKey],op=goal.operation,input={url,tabId:7,id:goal.id,operationId:op.id,text:op.text,baselineKey:promptKey};
 await f.call('goalController.intent(input)',{input});assert.equal((await f.call('goalController.authorize(input)',{input})).ok,true);
 await f.call("appendJournal({kind:'send.authorized',sourceUrl:url,operationId:input.operationId,text:input.text},{id:7,url})",{input,url});
 await f.call("appendJournal({kind:'send.dispatched',sourceUrl:url,operationId:input.operationId,text:input.text},{id:7,url})",{input,url});
 const autoUser='synthetic-automatic-user-001',autoPrompt=new URL(url).pathname+'|'+autoUser;
 f.native({userId:autoUser,promptKey:autoPrompt,userText:op.text,userSentAtMs:due,lastUserSentAtMs:due,
  nativeConversationId:'local-chatgpt:automatic-alias',goalResponse:'Automatic progress. TASK_WAIT 10'});
 f.submit({action:'next',conversation_id:new URL(url).pathname.split('/').at(-1),messages:[{id:autoUser,author:{role:'user'},content:{content_type:'text',parts:[op.text]}}]},'automatic-wire-request');
 await tick();await f.call('journalQueue');await tick();
 assert.equal((await f.message({type:'CHATGPT_COMPLETION_CHECKPOINT',action:'update',url,startedAt:due,requestId:'automatic-wire-request',baselineKey:promptKey,promptKey:autoPrompt,httpCompleted:true})).ok,true);
 await f.call('goalController.report(input)',{input:{...input,status:'confirmed',newPromptKey:autoPrompt}});
 await f.call("completionCheckpointFinish(7,input.startedAt,'complete',input.requestId)",{input:{startedAt:due,requestId:'automatic-wire-request'}});
 const row=Object.values(f.data).find(v=>v?.kind==='request.started'&&v.requestId==='automatic-wire-request')!;
 assert.equal(row.operationId,op.id);assert.equal(row.wireSourceUrl,url);assert.equal(row.wireUserId,autoUser);
 f.loseReceipt();f.sent.length=0;f.clock(due+5000);
 const complete=()=>f.call('goalController.completion(input)',{input:{url,tabId:7,promptKey:autoPrompt,userId:autoUser,
  completionKey:autoPrompt+'|synthetic-answer',response:'Automatic progress. TASK_WAIT 10',nativeVerified:true,rawExact:false}});
 assert.equal((await f.call('reconcileWaitingGoalAnswer(7,url)',{url})).ok,true,'actual background reconciliation recovers the captured wire/confirmed automatic local-alias answer after session receipt loss');
 const wait=structuredClone(f.data[goalKey].taskWait);assert.equal(wait.minutes,10);assert.equal(wait.startedAt,due+5000);assert.equal(wait.dueAt,due+605000);
 assert.equal(f.sent.length,0);await complete();assert.deepEqual(f.data[goalKey].taskWait,wait);
}
console.log('Actual automatic wire/request/send/ACK/complete checkpoint → lost cache + native local alias → fresh TASK_WAIT 10, without replay or backdating passed.');


// Actual captured saved-chat steering (null native clock) -> durable wait ->
// existing alarm and protected sender. The exact manual journal witness,
// checkpoint and native raw ID are required again at maturity.
for(const variant of ['valid','lost-receipt','changed-user','changed-text','changed-proof','changed-checkpoint','changed-witness','new-request','terminal']) {
 const f=await fixture(true),goal=f.data[goalKey],wait=structuredClone(goal.taskWait);
 assert.equal(goal.manualStart.bindingProof,'request-user-id');
 assert.equal(goal.manualStart.userSentAtMs,null);
 assert.equal(wait.minutes,2,variant+' initial captured steering wait');
 assert.equal(f.sent.length,0);
 if(variant==='lost-receipt'||variant==='terminal') {
  await f.call("completionCheckpointFinish(7,1000000,'complete','saved-request')");f.loseReceipt();
 }
 if(variant==='changed-user')f.native({userId:'different-user'});
 if(variant==='changed-text')f.native({userText:'Changed native text'});
 if(variant==='changed-proof')f.native({nativeUserRequestIdentity:false});
 if(variant==='changed-checkpoint')f.data[cpKey].submittedUserId='different-user';
 if(variant==='changed-witness') {
  const witness=Object.values(f.data).find(v=>v?.kind==='goal.manual_started'&&v.goalId===goal.id)!;
  witness.bindingProof='unverified';
 }
 if(variant==='new-request')await f.call("appendJournal({kind:'request.started',sourceUrl:url,requestId:'newer-request',eventAt:1000001},{id:7,url})",{url});
 if(variant==='terminal')f.native({goalResponse:'GOAL_COMPLETE',goalRawExact:true,assistantKey:'later-terminal'});
 f.clock(wait.dueAt);await f.call('pumpTaskWaits()');
 const accepted=variant==='valid'||variant==='lost-receipt';
 assert.equal(f.sent.length,accepted?1:0,variant);
 if(accepted)assert.equal(f.data[goalKey].operation.waitId,wait.id);
 else if(variant==='terminal')assert.equal(f.data[goalKey].phase,'completed');
 else assert.equal(f.data[goalKey].operation,null,variant+' cannot grant a continuation');
}
console.log('Captured null-clock steering wait: real manual binding, checkpoint and journal, lost receipt, terminal priority and changed-evidence refusals.');
