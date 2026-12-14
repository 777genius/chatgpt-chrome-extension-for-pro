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
async function fixture(missingClock=false,offscreen=false) {
 const data:V={},sent:V[]=[],writes:V[]=[],receipts=new Map<number,V>();let clock=1000000,serial=0;
 let requestListener!:(details:V)=>void,messageListener!:(message:V,sender:V,reply:(value:V)=>void)=>unknown,unmounted=false,strictChange:V={},nativeProbes=0,hook:((n:number)=>void)|null=null,writeHook:((value:V)=>void)|null=null;
 const native:V={ok:true,url,isLatest:true,isReadOnly:false,firstTurn:false,generating:false,hasError:false,
  turnStatus:'complete',assistantCompleted:true,assistantPhase:'final_answer',assistantKey:'synthetic-answer',
  userId:uid,userText:'Synthetic saved-chat objective',promptKey,userSentAtMs:clock,lastUserSentAtMs:clock,
  nativeUserRequestIdentity:true,nativeConversationId:new URL(url).pathname.split('/').at(-1),goalResponse:'Useful progress. TASK_WAIT 2',goalRawExact:false};
 if(missingClock){native.userSentAtMs=null;native.lastUserSentAtMs=null;}
 const storage={get:async(keys:string|string[])=>structuredClone(Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(k=>[k,data[k]]))),
  set:async(values:V)=>{writes.push(structuredClone(values));Object.assign(data,structuredClone(values));writeHook?.(values);}};
 const chrome={storage:{local:storage},runtime:{getManifest:()=>({version:'synthetic'}),onMessage:{addListener:(fn:typeof messageListener)=>{messageListener=fn;}}},
  tabs:{get:async(id:number)=>({id,url}),query:async()=>[{id:7,url,status:'complete'}],sendMessage:async(_id:number,message:V)=>{sent.push(message);return {ok:true};}},
  scripting:{executeScript:async(input:V)=>{
   if(input.func===context.inspectNativeTaskWait) {
    nativeProbes++;hook?.(nativeProbes);
    const expected=input.args[1];
    if(expected.userId!==native.userId||!expected.userTexts.includes(native.userText))return [{result:{ok:false}}];
    if(/^local-chatgpt:/.test(native.nativeConversationId)&&(!expected.sourceProof||expected.sourceProof.url!==url||expected.sourceProof.userId!==native.userId))return [{result:{ok:false}}];
    if(expected.conversationAlias&&expected.conversationAlias!==native.nativeConversationId)return [{result:{ok:false}}];
    if(expected.userSentAtMs!==undefined&&expected.userSentAtMs!==native.userSentAtMs&&
        !(expected.mode!=='user-identity'&&expected.allowClockHydration===true&&expected.sourceProof&&
          Number.isFinite(expected.userSentAtMs)&&Number.isFinite(native.userSentAtMs)&&
          Math.abs(expected.userSentAtMs-expected.startedAt)<=10000&&Math.abs(native.userSentAtMs-expected.startedAt)<=10000&&
          Math.abs(expected.userSentAtMs-native.userSentAtMs)<=10000))return [{result:{ok:false}}];
    if(expected.mode==='user-identity')return [{result:{ok:true,nativeRequestIdentityOnly:true,url,nativeConversationId:native.nativeConversationId,
     userId:native.userId,userText:native.userText,userSentAtMs:native.userSentAtMs,lastUserSentAtMs:native.lastUserSentAtMs,promptKey:native.promptKey,
     isLatest:true,isReadOnly:false,nativeUserRequestIdentity:true,...strictChange}}];
    if(native.generating||native.hasError)return [{result:{ok:false}}];
    return [{result:{ok:true,taskWaitNativeOnly:true,url,nativeConversationId:native.nativeConversationId,userId:native.userId,userText:native.userText,
     userSentAtMs:native.userSentAtMs,lastUserSentAtMs:native.lastUserSentAtMs,promptKey:native.promptKey,
     assistantKey:native.assistantKey,assistantId:'synthetic-final-id',minutes:2,taskWaitResponse:native.goalResponse,...strictChange}}];
   }
   return [{result:unmounted?{ok:false,reason:'native-turn-missing'}:structuredClone(native)}];
  }},webRequest:{onBeforeRequest:{addListener:(fn:typeof requestListener)=>{requestListener=fn;}}},
  alarms:{create:async()=>{},clear:async()=>true}};
 const context=createContext({URL,console,chrome,TextEncoder,TextDecoder,Uint8Array,setTimeout,clearTimeout,
  Date:class extends Date{static now(){return clock;}},crypto:{subtle:webcrypto.subtle,randomUUID:()=>`saved-intent-${++serial}`},
  CHATGPT_REQUEST_FILTER:{urls:[]},isAnswerStreamRequest:()=>true,statusReceipt:()=>({epoch:'synthetic',order:1}),
  manualRequestReceiptsByTab:receipts,rememberRequestReceipt:async()=>{},latestRequestReceipt:async()=>receipts.get(7)||null,
  readChatStatus:async()=>({revision:1,status:{kind:'loading',eventAt:1000000}}),markChatLoading:async()=>({}),broadcastChatStatus:async()=>{},
  bindRequestOperationReceipt:async(tabId:number,requestId:string,startedAt:number,operationId:string)=>{const receipt=receipts.get(tabId);if(receipt?.requestId===requestId&&receipt.startedAt===startedAt)receipt.operationId=operationId;},handoffKey:(id:number)=>'chatgpt-handoff:'+id,
  signalConversationRequestEvent:async()=>{},stageObservedGoalFollowup:async()=>{},inspectCompletedTurn:()=>{},inspectNativeTaskWait:()=>{},
  reconcileGoalMarker:async()=>null,bindNativeManualSupplement:async()=>({ok:true,pending:false}),reconcileGoalPromptBinding:async()=>({ok:false}),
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
 runInContext(worker.slice(worker.indexOf('async function nativeTaskWaitSendAck('),worker.indexOf('const goalRequestObservations=new Map();')),context);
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
 if(offscreen)Object.assign(native,{generating:true,turnStatus:'in_progress',assistantCompleted:false});
 assert.equal((await call('bindNativeComposerGoal(7,url,armId)',{url,armId:arm.id})).ok,true);
 await tick();
 if(offscreen)unmounted=true;
 const complete=()=>call('goalController.completion(input)',{input:{url,tabId:7,promptKey,userId:uid,completionKey:promptKey+'|synthetic-answer',response:native.goalResponse,nativeVerified:true,rawExact:false}});
 return {data,sent,call,complete,message,clock:(value:number)=>clock=value,native:(value:V)=>Object.assign(native,value),loseReceipt:()=>receipts.clear(),
  strict:(value:V)=>Object.assign(strictChange,value),onStrict:(value:(n:number)=>void)=>hook=value,
  onWrite:(value:(values:V)=>void)=>writeHook=value,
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

for(const mode of ['server','alias','captured-null-clock','hydrated']) {
 const f=await fixture(mode==='captured-null-clock',true),cp=structuredClone(f.data[cpKey]);
 const pending=await f.message({type:'CHATGPT_GOAL_RECOVER',url});
 assert.equal(pending.pending,true);assert.equal(pending.canRetry,true,'waiting without a mounted final answer retains the existing hidden recovery loop');
 assert.equal(Boolean(f.data[goalKey].taskWait),false);assert.deepEqual(f.data[cpKey],cp);
 f.native({generating:false,turnStatus:'complete',assistantCompleted:true,...(mode==='alias'?{nativeConversationId:'local-chatgpt:unmounted-saved'}:{}),
  ...(mode==='hydrated'?{userSentAtMs:1000838.301,lastUserSentAtMs:1000838.301}:{})});
 const before=new Set(Object.values(f.data).filter(v=>v?.kind).map(v=>v.sequence));
 assert.equal((await f.message({type:'CHATGPT_GOAL_RECOVER',url})).ok,true);
 const wait=structuredClone(f.data[goalKey].taskWait);assert.equal(wait.minutes,2);assert.equal(wait.nativeOnly,true);assert.equal(wait.nativeAssistantId,'synthetic-final-id');
 if(mode==='hydrated'){assert.equal(wait.nativeUserSentAtMs,1000838.301);assert.equal(f.data[goalKey].manualStart.userSentAtMs,1000000);}
 assert.equal(wait.startedAt,1000000);assert.equal(wait.dueAt,1120000);assert.deepEqual(f.data[cpKey],cp,'WAIT-only observation never completes or promotes the checkpoint');
 assert.equal(f.sent.length,0);
 const added=Object.values(f.data).filter(v=>v?.kind&&!before.has(v.sequence));
 assert.equal(added.some(v=>['completion.confirmed','response.complete','notification.result','goal.answer_complete'].includes(v.kind)),false,'no ordinary completion or notification claim');
 await f.message({type:'CHATGPT_GOAL_RECOVER',url});assert.deepEqual(f.data[goalKey].taskWait,wait,'observation does not restart or backdate the wait');
 if(mode==='hydrated')f.native({userSentAtMs:1000900,lastUserSentAtMs:1000900});
 await f.call('pumpTaskWaits()');
 f.clock(wait.dueAt);await f.call('pumpTaskWaits()');assert.equal(f.sent.length,1,'the same strict proof matures while the latest native row is still absent');
 const op=f.data[goalKey].operation,input={url,tabId:7,id:f.data[goalKey].id,operationId:op.id,text:op.text,baselineKey};
 assert.equal((await f.call('goalController.intent(input)',{input})).ok,true);
 assert.equal((await f.call('goalController.authorize(input)',{input})).ok,true);
 assert.equal((await f.call("appendJournal({kind:'send.authorized',sourceUrl:url,operationId:input.operationId,text:input.text},{id:7,url})",{url,input})).ok,true);
 await assert.rejects(f.call("appendJournal({kind:'send.authorized',sourceUrl:url,operationId:input.operationId,text:input.text},{id:7,url})",{url,input}));
}
for(const mismatch of ['cp','receipt','assistant','body','terminal','pause','stop','manual-pending','grant']) {
 const f=await fixture(false,true);f.native({generating:false,turnStatus:'complete',assistantCompleted:true});
 if(mismatch==='cp')f.data[cpKey].submittedUserId='different-captured-user-001';
 if(mismatch==='receipt')f.call("manualRequestReceiptsByTab.set(7,{requestId:'different',startedAt:1000000})");
 if(mismatch==='assistant')f.onStrict(n=>{if(n===2)f.strict({assistantId:'changed-final-id'});});
 if(mismatch==='body')f.onStrict(n=>{if(n===2)f.strict({taskWaitResponse:'Changed content TASK_WAIT 2'});});
 if(mismatch==='terminal')f.strict({taskWaitResponse:'GOAL_COMPLETE',minutes:2});
 if(mismatch==='pause'||mismatch==='stop')await f.call('goalController.control(input)',{input:{action:mismatch,url,tabId:7,id:f.data[goalKey].id}});
 if(mismatch==='manual-pending')f.onStrict(n=>{if(n===2)f.data[goalKey].manualPending={tabId:7,requestId:'new-manual'};});
 if(mismatch==='grant')await f.call("appendJournal({kind:'goal.send_intent',sourceUrl:url,operationId:'competing'},{id:99,url})",{url});
 await f.call('reconcileWaitingGoalAnswer(7,url)',{url});assert.equal(Boolean(f.data[goalKey].taskWait),false,mismatch);assert.equal(f.sent.length,0,mismatch);
}
{
 const f=await fixture(false,true);f.native({generating:false,turnStatus:'complete',assistantCompleted:true});
 await f.call('reconcileWaitingGoalAnswer(7,url)',{url});const wait=f.data[goalKey].taskWait;
 f.strict({assistantId:'replaced-assistant'});f.clock(wait.dueAt);await f.call('pumpTaskWaits()');assert.equal(f.sent.length,0,'same index/body with a different raw assistant identity cannot mature the wait');
}
console.log('Unmounted WAIT-only worker integration: active CP stays active, existing hidden recovery discovery, server/independent alias proof, exact final identity/body, protected due-time sender and race/Stop/unknown fences passed.');

async function offscreenConsumedSend(longPayload=false) {
 const f=await fixture(false,true);f.native({generating:false,turnStatus:'complete',assistantCompleted:true});
 if(longPayload)f.data[goalKey].sourceContexts=[{url:'https://chatgpt.com/c/foreign-history',text:'Verified saved context '.repeat(1000)}];
 await f.call('reconcileWaitingGoalAnswer(7,url)',{url});await f.call('pumpTaskWaits()');
 const wait=f.data[goalKey].taskWait;f.clock(wait.dueAt);await f.call('pumpTaskWaits()');
 const op=f.data[goalKey].operation,input={url,tabId:7,id:f.data[goalKey].id,operationId:op.id,text:op.text,baselineKey};
 if(longPayload)assert.ok(op.text.length>10000,'accumulated Goal context can exceed a manual prompt limit');
 await f.call('goalController.intent(input)',{input});await f.call('goalController.authorize(input)',{input});
 await f.call("appendJournal({kind:'send.authorized',sourceUrl:url,operationId:input.operationId,text:input.text},{id:7,url})",{input,url});
 const autoUser='synthetic-offscreen-auto-001',autoPrompt=new URL(url).pathname+'|'+autoUser+':0:user';
 f.native({userId:autoUser,promptKey:autoPrompt,userText:op.text,userSentAtMs:wait.dueAt,lastUserSentAtMs:wait.dueAt,
  nativeConversationId:'local-chatgpt:offscreen-next',generating:true,turnStatus:'in_progress',assistantCompleted:false});
 f.submit({action:'next',conversation_id:new URL(url).pathname.split('/').at(-1),messages:[{id:autoUser,author:{role:'user'},content:{content_type:'text',parts:[op.text]}}]},'offscreen-next-request');
 await tick();await f.call('journalQueue');await tick();
 await f.call("appendJournal({kind:'send.dispatched',sourceUrl:url,operationId:input.operationId,text:input.text,requestedText:input.text},{id:7,url})",{input,url});
 await f.call('goalController.report(input)',{input:{...input,status:'clicked'}});
 return {...f,input,autoPrompt,wait};
}
for(const mode of ['ordinary','long','root-observed']) {
 const f=await offscreenConsumedSend(mode==='long'),before=structuredClone(f.data[cpKey]),count=f.data[goalKey].continuations;
 if(mode==='root-observed')Object.values(f.data).find(v=>v?.kind==='request.started'&&v.requestId==='offscreen-next-request')!.sourceUrl=root;
 const result=await f.message({type:'CHATGPT_GOAL_STATUS',url,goalId:f.input.id,operationId:f.input.operationId,
  status:'confirmed',requestId:'offscreen-next-request',startedAt:f.wait.dueAt});
 assert.equal(result.ok,true,'the unmounted new user acknowledges only the already consumed wait operation: '+JSON.stringify(result));
 assert.equal(f.data[goalKey].continuations,count+1);assert.equal(f.data[goalKey].phase,'waiting');assert.equal(f.data[goalKey].expectedPromptKey,f.autoPrompt);
 assert.equal(f.data[goalKey].taskWait,null);assert.deepEqual(f.data[cpKey],before,'user-only ACK does not complete or bind the response checkpoint');
 f.native({generating:false,turnStatus:'complete',assistantCompleted:true,goalResponse:'Next completed native reply TASK_WAIT 15'});f.strict({minutes:15});
 await f.call('reconcileWaitingGoalAnswer(7,url)',{url});const next=f.data[goalKey].taskWait;
 assert.equal(next.minutes,15,'the next confirmed automatic active-CP/local-alias reply starts its own wait offscreen');
 assert.equal(next.startedAt,f.wait.dueAt);assert.equal(next.dueAt,f.wait.dueAt+15*60000);assert.equal(f.sent.length,1,'observing either answer/ACK does not resend');
}
for(const mismatch of ['uid','clock','payload','cp','later-request','not-wait','both-root','wire-conflict']) {
 const f=await offscreenConsumedSend();
 if(mismatch==='uid')f.strict({userId:'different-captured-user-001'});
 if(mismatch==='clock')f.strict({userSentAtMs:null,lastUserSentAtMs:null});
 if(mismatch==='payload')f.strict({userText:'Other payload'});
 if(mismatch==='cp')f.data[cpKey].submittedUserId='different-captured-user-001';
 if(mismatch==='later-request')await f.call("appendJournal({kind:'request.started',sourceUrl:url,requestId:'later',eventAt:1200000},{id:8,url})",{url});
 if(mismatch==='not-wait')delete f.data[goalKey].taskWait.nativeOnly;
 if(mismatch==='both-root')Object.assign(Object.values(f.data).find(v=>v?.kind==='request.started'&&v.requestId==='offscreen-next-request')!,{sourceUrl:root,observedTabUrl:root});
 if(mismatch==='wire-conflict')Object.values(f.data).find(v=>v?.kind==='request.started'&&v.requestId==='offscreen-next-request')!.wireSourceUrl='https://chatgpt.com/c/abcdef01-2345-6789-abcd-ef0123456789';
 const old=structuredClone(f.data[goalKey]);
 const result=await f.message({type:'CHATGPT_GOAL_STATUS',url,goalId:f.input.id,operationId:f.input.operationId,status:'confirmed',requestId:'offscreen-next-request',startedAt:f.wait.dueAt});
 assert.equal(result.ok,false,mismatch);assert.deepEqual(f.data[goalKey],old,mismatch+' cannot acknowledge an unrelated or unknown send');
}
console.log('Unmounted wait → consumed protected send → finite user-only ACK → next active-CP alias wait: long payloads, exact identity/suffix, no general checkpoint/completion claims passed.');
{
 const f=await offscreenConsumedSend(),count=f.data[goalKey].continuations;
 f.onWrite(values=>{if(Object.values(values).some(v=>v?.kind==='goal.confirmed'))f.clock(f.wait.dueAt+5000);});
 assert.equal((await f.message({type:'CHATGPT_GOAL_STATUS',url,goalId:f.input.id,operationId:f.input.operationId,status:'confirmed',requestId:'offscreen-next-request',startedAt:f.wait.dueAt})).ok,true);
 assert.equal(f.data[goalKey].continuations,count+1,'IO after the positive ACK linearization cannot turn it into an unknown send');
 assert.equal(f.data[goalKey].operation,null);assert.equal(f.sent.length,1);
}
{
 const f=await fixture(false,true);f.native({generating:false,turnStatus:'complete',assistantCompleted:true});
 const prepared=await f.call('prepareTaskWait(goalController,url,7,null,null,promptKey)',{url,promptKey});
 const evidence=prepared.evidence;
 f.data[goalKey].manualPending={tabId:7,requestId:'new-intent'};
 const result=await f.call('goalController.acceptNativeTaskWait(input)',{input:{url,tabId:7,completionKey:evidence.completionKey,promptKey:evidence.promptKey,
  userId:evidence.userId,response:'TASK_WAIT '+evidence.minutes,rawExact:false,nativeMarkerPending:false,taskWaitEvidence:evidence,
  nativeTaskWaitRecord:prepared.goal,proofStillCurrent:prepared.proof}});
 assert.equal(result.ok,false,'serialized wait-only entry refuses a newer manual intent before generic staging');
 assert.equal(Boolean(f.data[goalKey].taskWait),false);assert.equal(Boolean(f.data[goalKey].manualEarlyCompletions?.length),false);
}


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

for(const mismatch of ['source','checkpoint-clock','typed-clock','observed-clock','delta','finite-to-null','null-to-finite','changed-second']) {
 const f=await fixture(mismatch==='null-to-finite',true);
 f.native({generating:false,turnStatus:'complete',assistantCompleted:true,userSentAtMs:1000838.301,lastUserSentAtMs:1000838.301});
 const request=Object.values(f.data).find(v=>v?.kind==='request.started'&&v.requestId==='saved-request')!;
 if(mismatch==='source'){delete request.wireSourceProof;delete request.wireSourceUrl;delete request.wireUserId;delete f.data[cpKey].sourceBindingSequence;}
 if(mismatch==='checkpoint-clock')f.data[cpKey].nativeUserSentAtMs=1100000;
 if(mismatch==='typed-clock')Object.values(f.data).find(v=>v?.kind==='request.source_bound')!.nativeUserSentAtMs=1100000;
 if(mismatch==='observed-clock')f.native({userSentAtMs:1020000,lastUserSentAtMs:1020000});
 if(mismatch==='delta') {
  f.data[goalKey].manualStart.userSentAtMs=990001;f.data[cpKey].nativeUserSentAtMs=990001;
  Object.values(f.data).find(v=>v?.kind==='request.source_bound')!.nativeUserSentAtMs=990001;
  f.native({userSentAtMs:1009999,lastUserSentAtMs:1009999});
 }
 if(mismatch==='finite-to-null')f.native({userSentAtMs:null,lastUserSentAtMs:null});
 if(mismatch==='changed-second')f.onStrict(n=>{if(n===2)f.native({userSentAtMs:1000900,lastUserSentAtMs:1000900});});
 const cp=structuredClone(f.data[cpKey]),binding=structuredClone(f.data[goalKey].manualStart);
 await f.call('reconcileWaitingGoalAnswer(7,url)',{url});
 assert.equal(Boolean(f.data[goalKey].taskWait),false,mismatch+' cannot replace durable request-clock authority');
 assert.deepEqual(f.data[cpKey],cp);assert.deepEqual(f.data[goalKey].manualStart,binding);assert.equal(f.sent.length,0);
}
{
 const f=await offscreenConsumedSend(),cp=f.data[cpKey];cp.nativeUserId=cp.submittedUserId;cp.nativeUserSentAtMs=f.wait.dueAt;
 assert.equal((await f.message({type:'CHATGPT_GOAL_STATUS',url,goalId:f.input.id,operationId:f.input.operationId,status:'confirmed',requestId:'offscreen-next-request',startedAt:f.wait.dueAt})).ok,true);
 const captured=structuredClone(f.data[cpKey]);
 f.native({generating:false,turnStatus:'complete',assistantCompleted:true,userSentAtMs:f.wait.dueAt+838.301,lastUserSentAtMs:f.wait.dueAt+838.301,
  goalResponse:'Hydrated automatic native reply TASK_WAIT 15'});f.strict({minutes:15});f.clock(f.wait.dueAt+5000);
 await f.call('reconcileWaitingGoalAnswer(7,url)',{url});const wait=f.data[goalKey].taskWait;
 assert.equal(wait.minutes,15);assert.equal(wait.nativeUserSentAtMs,f.wait.dueAt+838.301);
 assert.equal(wait.startedAt,f.wait.dueAt+5000);assert.deepEqual(f.data[cpKey],captured,'automatic WAIT hydration retains the captured CP clock');
}
console.log('Private WAIT finite-clock hydration: same captured request/source/payload, manual and automatic current timestamps, unchanged CP/consent, exact fresh-double clocks; null transitions, missing proof and out-of-window/delta clocks refused.');
