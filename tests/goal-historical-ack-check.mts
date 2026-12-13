import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
import {parseHTML} from 'linkedom';
type V=Record<string,any>;
const url='https://chatgpt.com/c/historical-ack-fixture',prefix='/c/historical-ack-fixture|';
async function fixture(){
 const data:V={},events:V[]=[],sends:V[]=[];let time=1000;
 const ctx=createContext({URL,console});
 for(const name of ['goal-policy.js','goal-store.js'])runInContext(readFileSync('extension/'+name,'utf8'),ctx);
 ctx.deps={storage:{get:async(k:string)=>({[k]:structuredClone(data[k])}),set:async(v:V)=>Object.assign(data,structuredClone(v))},
 tabs:{get:async()=>({id:7,url}),sendMessage:async(id:number,m:V)=>{sends.push(m);return {ok:true};}},
 appendJournal:async(e:V)=>{events.push(e);return {ok:true};},uuid:()=> 'fixture-id',now:()=>time};
 const store=runInContext('ChatGPTGoalStore.create(deps)',ctx);
 await store.start({url,tabId:7,goal:'Keep this exact objective',rules:'Keep criteria',maxContinuations:10,maxMinutes:1440});
 let record=data['chatgpt-goal:'+url];
 await store.intent({url,tabId:7,id:record.id,operationId:record.operation.id,text:record.operation.text,baselineKey:prefix+'baseline'});
 await store.report({url,tabId:7,id:record.id,operationId:record.operation.id,status:'clicked'});
 await store.report({url,tabId:7,id:record.id,operationId:record.operation.id,status:'blocked',reason:'Unknown click'});
 record=data['chatgpt-goal:'+url];
 const args={url,tabId:8,expectedRecord:structuredClone(record),operationId:record.operation.id,
  promptKey:prefix+'accepted',userId:'accepted-id',nativeVerified:true,
  supplements:[{userId:'manual-id',userText:'Sent clarification',text:'Sent clarification',requestId:'manual-request',
   startedAt:3000,userSentAtMs:2990,promptKey:prefix+'manual',tabId:7}]};
 return {data,store,record,args,events,sends,time:(v:number)=>{time=v;}};
}
{
 const h=await fixture(),before=h.sends.length,deadline=h.record.deadlineAt;
 assert.equal((await h.store.recoverAcknowledgement(h.args)).ok,true);
 const g=h.data['chatgpt-goal:'+url];assert.equal(g.phase,'waiting');assert.equal(g.operation,null);
 assert.equal(g.goal,'Keep this exact objective');assert.equal(g.rules,'Keep criteria');assert.equal(g.deadlineAt,deadline);
 assert.equal(g.maxContinuations,10);assert.equal(g.maxMinutes,1440);assert.equal(g.expectedPromptKey,prefix+'manual');
 assert.equal(g.supplements[0].text,'Sent clarification');assert.equal(g.manualStartedAt,3000);
 assert.equal(h.events.filter(e=>e.kind==='goal.confirmed'&&e.operationId===h.args.operationId).length,1);
 assert.equal(h.sends.length,before,'reconciling a consumed click never sends a message');
 assert.equal((await h.store.recoverAcknowledgement(h.args)).ok,false,'duplicate observers cannot consume the operation twice');
}
for(const scenario of ['stop','pause','manual-pending','new-operation','no-native','old-prompt','duplicate-manual','wrong-chat','unproven-time']) {
 const h=await fixture();
 if(scenario==='stop')h.record.stopRequested=true;
 if(scenario==='pause')h.record.pauseRequested=true;
 if(scenario==='manual-pending')h.record.manualPending={text:'Do not overwrite'};
 if(scenario==='new-operation')h.record.operation.id='different';
 if(scenario==='no-native')h.args.nativeVerified=false;
 if(scenario==='old-prompt')h.args.promptKey=prefix+'baseline';
 if(scenario==='duplicate-manual')h.args.supplements.push({...h.args.supplements[0]});
 if(scenario==='wrong-chat')h.args.supplements[0].promptKey='/c/other|manual';
 if(scenario==='unproven-time')h.args.supplements[0].startedAt=50000;
 const before=h.sends.length;assert.equal((await h.store.recoverAcknowledgement(h.args)).ok,false,scenario);
 assert.equal(h.sends.length,before);assert.equal(h.record.phase,'blocked');
}
{
 const h=await fixture();h.time(h.record.deadlineAt+1);
 assert.equal((await h.store.recoverAcknowledgement(h.args)).ok,true);
 assert.equal(h.data['chatgpt-goal:'+url].phase,'stopped','an expired goal acknowledges history without resuming');
}
for(const newer of [false,true]){
 const h=await fixture();
 const spent={requestId:'previous-request',startedAt:500,requestSequence:1,userId:'previous-user'};
 const current=newer?{requestId:'manual-request',startedAt:3000,requestSequence:3,userId:'manual-id'}:spent;
 h.record.operation.kind='continuation';h.record.operation.waitId='elapsed-wait';
 h.record.operation.queuedResumeFence=spent;h.record.queuedResumeFence=current;
 h.record.taskWait={id:'elapsed-wait'};h.record.taskWaitResumeAt=1000;
 h.args.expectedRecord=structuredClone(h.record);
 const before=h.sends.length;assert.equal((await h.store.recoverAcknowledgement(h.args)).ok,true);
 const g=h.data['chatgpt-goal:'+url];
 assert.equal(g.taskWait,null);assert.equal(g.taskWaitResumeAt,null);
 assert.deepEqual(g.queuedResumeFence,newer?current:null,'historical confirmation clears only the spent wait fence');
 assert.equal(g.continuations,1);assert.equal(g.operation,null);assert.equal(h.sends.length,before);
}
console.log('Historical Goal ACK: atomic observation-only recovery, sent clarifications, original limits, duplicate/Stop/Pause/race/deadline fences passed.');
const worker=readFileSync('extension/service-worker.js','utf8');
const proofFactory=worker.slice(worker.indexOf('function goalRecoveryProof('),worker.indexOf('async function reconcileStoppedGoalPreparation('));
const journalSource=readFileSync('extension/journal-store.js','utf8');
const ingressSource=journalSource.slice(journalSource.indexOf('const journalIngressByTab ='),journalSource.indexOf('async function hasProvisionalGoalCAS('));
const reconciliation=worker.slice(worker.indexOf('const goalAckProofs='),worker.indexOf('async function reconcileAcceptedHandoffGoal('));
function nativeHistoryProbe(text:string,extra:V={}) {
 const {document,window}=parseHTML('<html><body><main data-app-shell-active-page="true"></main></body></html>');
 Object.defineProperty(window.HTMLElement.prototype,'getClientRects',{configurable:true,value(){return [{width:200,height:30}];}});
 const entries:V[]=[{id:'accepted',userId:'accepted-id',text:extra.wrongText?'Different accepted text':text,at:extra.at??2700},
  ...(extra.duplicate?[{id:'duplicate',userId:'duplicate-id',text,at:2800}]:[]),
  {id:'manual',userId:'manual-id',text:'Sent clarification',at:29900}].map((item,index,array)=>({
   id:item.id,conversationId:'historical-ack-fixture',isMostRecentTurn:index===array.length-1,isReadOnly:false,
   timestampTurns:[{role:'user',sentAtMs:item.at}],turn:{status:'in_progress',items:[{type:'user-message',messageId:item.userId,message:item.text}]}}));
 for(const entry of entries) {
  const row=document.createElement('article');row.setAttribute('data-content-search-turn-key',entry.id);
  const user=document.createElement('div');user.setAttribute('data-chatgpt-search-unit-key',entry.id+':0:user');
  user.setAttribute('data-chatgpt-search-message-ids',entry.turn.items[0].messageId);user.textContent=entry.turn.items[0].message;
  row.append(user);document.querySelector('main')!.append(row);
  (row as any).__reactFiber$fixture={memoizedProps:{entries},return:null};
 }
 if(Number.isFinite(extra.itemAt))entries[0].turn.items[0].sentAtMs=extra.itemAt;
 if(extra.duplicateHistorical){
  const first=document.querySelector('article')!;
  first.after(first.cloneNode(true));
 }
 const ctx=createContext({document,URL,location:{origin:'https://chatgpt.com',href:url,pathname:'/c/historical-ack-fixture'}});
 runInContext(readFileSync('extension/completion-probe.js','utf8'),ctx);
 return (args:unknown[])=>{ctx.probeArgs=args;return runInContext('inspectCompletedTurn(...probeArgs)',ctx);};
}
async function workerFixture(extra:V={}){
 const h=await fixture(),op=h.record.operation;
 const historical:V={ok:true,url,nativeConversationId:'historical-ack-fixture',isReadOnly:false,userId:'accepted-id',userText:op.text,userSentAtMs:20000,promptKey:prefix+'accepted',
  recoveryTimeline:[{userId:'accepted-id',userText:op.text,userSentAtMs:20000,promptKey:prefix+'accepted'},
   {userId:'manual-id',userText:'Sent clarification',userSentAtMs:29900,promptKey:prefix+'manual'}]};
 const latest:V={ok:true,url,nativeConversationId:'historical-ack-fixture',isLatest:true,isReadOnly:false,userId:'manual-id',userText:'Sent clarification',
  userSentAtMs:29900,promptKey:prefix+'manual',generating:true,turnStatus:'in_progress'};
 const submittedText=extra.realProbe?op.text.replace('Keep this exact objective','Keep this exact [objective](https://example.test/objective)'):op.text;
 const realProbe=extra.realProbe?nativeHistoryProbe(submittedText,extra):null;
 const events:V[]=[{kind:'goal.started',goalId:h.record.id,phase:'preparing',operationId:op.id,tabId:7,sourceUrl:url,recordedAt:1000},
  {kind:'send.authorized',operationId:op.id,tabId:7,sourceUrl:url,recordedAt:1900},
  {kind:'send.dispatched',operationId:op.id,tabId:7,sourceUrl:url,requestedText:op.text,text:submittedText,recordedAt:2100},
  {kind:'request.started',operationId:op.id,tabId:7,sourceUrl:url,requestId:'own-request',eventAt:extra.realProbe?2700:20000},
  {kind:'request.started',operationId:null,tabId:7,sourceUrl:url,requestId:'manual-request',eventAt:30000}]
  .map((event,index)=>({...event,schema:1,sequence:index+1}));
 let live=url,probes=0,onLast:(()=>void)|null=null,ackCalls=0,ackOk=true,journalReads=0,journalError=false;
 let request:V|null={operationId:op.id,requestId:'own-request',startedAt:20000,url};
 const meta:V={sequence:events.length,startedAt:1,active:{7:{kind:'goal.send_intent',operationId:op.id,goalId:h.record.id,chatUrl:url,consumed:true}}};
 const storage={get:async(keys:string|string[])=>structuredClone(Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(key=>[key,
  key==='chatgpt-journal:meta'?{...meta,sequence:events.length}:
  key.startsWith('chatgpt-journal:event:')?events.find(event=>event.sequence===Number(key.slice('chatgpt-journal:event:'.length))):h.data[key]])))};
 const ctx=createContext({URL,console,journalFailure:'',journalQueue:Promise.resolve(),goalController:h.store,readJournal:async()=>{
   journalReads++;
   if(h.data['chatgpt-goal:'+url]?.phase==='stopped')throw Error('Full journal forbidden for stopped recovery');
   if(journalError)throw Error('Full journal unavailable');return {events:structuredClone(events)};
  },
  latestRequestReceipt:async()=>structuredClone(request),
  confirmNativeGoalSend:async()=>{ackCalls++;return {ok:ackOk};},
  inspectCompletedTurn:function(){},ChatGPTGoalPolicy:{canonical:(u:string)=>u},
  chrome:{storage:{local:storage},tabs:{get:async()=>({url:live})},
   scripting:{executeScript:async({args}:V)=>{probes++;if(probes===3)onLast?.();return [{result:structuredClone(realProbe?realProbe(args):args[3]?historical:latest)}];}}}});
 for(const name of ['goal-policy.js','goal-recovery-journal.js'])runInContext(readFileSync('extension/'+name,'utf8'),ctx);
 ctx.retryDraftUrl=(value:string)=>ctx.ChatGPTGoalPolicy.canonical(value);
 runInContext(ingressSource,ctx);runInContext(proofFactory,ctx);runInContext(reconciliation,ctx);
 return {...h,events,historical,latest,route:(v:string)=>{live=v;},onLast:(fn:()=>void)=>{onLast=fn;},
  run:()=>runInContext(`reconcileNativeGoalAcknowledgement(8,'${url}')`,ctx),
  runOwner:()=>runInContext(`reconcileNativeGoalAcknowledgement(7,'${url}')`,ctx),
  runStopped:()=>runInContext(`reconcileNativeGoalAcknowledgement(8,'${url}',true)`,ctx),
  ackCalls:()=>ackCalls,ackOk:(v:boolean)=>{ackOk=v;},journalReads:()=>journalReads,failJournal:()=>{journalError=true;},setRequest:(value:V|null)=>{request=value;},
  ingress:(tabId=7,sourceUrl=url)=>ctx.recordJournalIngress({kind:'request.started',sourceUrl},{id:tabId,url:sourceUrl}),
  failPendingWrite:()=>{ctx.journalFailure='Synthetic unpersisted request failure';},
  queueRequest:()=>{
   ctx.recordJournalIngress({kind:'request.started',sourceUrl:url},{id:7,url});
   let settle!:()=>void;ctx.journalQueue=new Promise<void>(resolve=>{settle=resolve;});
   return ()=>{events.push({schema:1,sequence:events.length+1,kind:'request.started',requestId:'pending-before-proof',tabId:7,sourceUrl:url,eventAt:40000});settle();};
  }};
}
for(const phase of ['sending','clicked']) {
 const h=await workerFixture();h.record.phase=phase;h.failJournal();
 assert.equal((await h.runOwner()).ok,true,phase+' should reconcile without waiting for a timeout');
 assert.equal(h.journalReads(),0,'background Goal ACK with its exact live receipt bypasses full journal loading');
 assert.equal(h.ackCalls(),1);assert.equal(h.sends.length,1,'observation never dispatches');
 const pending=await workerFixture();pending.record.phase=phase;pending.ackOk(false);
 assert.equal(await pending.runOwner(),undefined,'unconfirmed in-flight sends stay in flight');
 assert.equal(pending.data['chatgpt-goal:'+url].phase,phase);
 assert.equal(pending.sends.length,1,'an uncertain send is never repeated');
}
{
 const h=await workerFixture();h.record.phase='clicked';h.setRequest(null);
 assert.equal((await h.runOwner()).ok,true,'lost receipt still uses immutable journal proof');
 assert.equal(h.journalReads(),1);assert.equal(h.ackCalls(),1);
}
for(const flag of ['stopRequested','pauseRequested','manualOverride','manualPending']) {
 const h=await workerFixture();h.record[flag]=true;h.failJournal();
 assert.equal(await h.runOwner(),undefined,flag);
 assert.equal(h.ackCalls(),0);assert.equal(h.journalReads(),0,'background observation preserves '+flag+' before either ACK path');
 assert.equal(h.data['chatgpt-goal:'+url].phase,'blocked');
}
{
 const h=await workerFixture(),before=h.sends.length;assert.equal((await h.run()).ok,true);
 const goal=h.data['chatgpt-goal:'+url];assert.equal(goal.phase,'waiting');assert.equal(goal.expectedPromptKey,prefix+'manual');
 assert.equal(goal.supplements[0].text,'Sent clarification');assert.equal(h.sends.length,before);
 assert.equal(await h.run(),undefined,'a second observer sees the consumed operation, never another recovery');
}
for(const scenario of ['duplicate-request','unknown-later-send','missing-manual','unrendered-history','wrong-native-text','wrong-native-time','route-race','goal-race','native-race']) {
 const h=await workerFixture();
 if(scenario==='duplicate-request')h.events.push({...h.events.find(event=>event.requestId==='own-request'),requestId:'second-owned'});
 if(scenario==='unknown-later-send')h.events.find(event=>event.requestId==='manual-request')!.operationId='another-automation';
 if(scenario==='missing-manual')h.events.pop();
 if(scenario==='unrendered-history')h.historical.recoveryTimeline=null;
 if(scenario==='wrong-native-text')h.historical.userText='Other text';
 if(scenario==='wrong-native-time')h.historical.userSentAtMs=40001;
 if(scenario==='route-race')h.onLast(()=>h.route('https://chatgpt.com/c/other'));
 if(scenario==='goal-race')h.onLast(()=>{h.record.stopRequested=true;});
 if(scenario==='native-race')h.onLast(()=>{h.latest.userId='new-user';});
 const before=h.sends.length;await h.run();assert.equal(h.data['chatgpt-goal:'+url].phase,'blocked',scenario);
 assert.equal(h.sends.length,before,scenario);
}
console.log('Historical ACK worker: exact grant/click/native text, all later manual requests, reopened tab, route/state/new-message races and no replay passed.');

// Acknowledgement of a stopped operation is bookkeeping, never permission to resume.
{
 const h=await fixture();h.record.phase='stopped';h.args.expectedRecord=structuredClone(h.record);
 const proof={...h.args,latest:{userId:'manual-id',promptKey:prefix+'manual',userText:'Sent clarification',userSentAtMs:2990}};
 const before=h.sends.length;assert.equal((await h.store.recoverAcknowledgement(proof)).ok,true);
 assert.equal(h.data['chatgpt-goal:'+url].phase,'stopped');assert.equal(h.data['chatgpt-goal:'+url].operation,null);
 assert.equal(h.data['chatgpt-goal:'+url].stoppedReconciliation.userId,'manual-id');assert.equal(h.sends.length,before);
}
{
 const h=await workerFixture();h.record.phase='stopped';h.historical.nativeConversationId='local-chatgpt:fixture';
 h.historical.historicalUserBound=true;h.latest.nativeConversationId=h.historical.nativeConversationId;
 assert.equal(await h.run(),undefined,'ordinary observations never scan a stopped operation');assert.equal(h.journalReads(),0);
 assert.equal((await h.runStopped()).ok,true);assert.equal(h.data['chatgpt-goal:'+url].phase,'stopped');assert.equal(h.sends.length,1);
 assert.equal(h.journalReads(),0,'explicit stopped acknowledgement uses only bounded scoped evidence');
}
// Exercise the real serialized page probe: native acceptance can follow the
// post-click dispatch receipt, while still matching the exact owned request.
{
 const probe=nativeHistoryProbe('Submitted representation'),window={notBefore:1900,notAfter:2100,
  userText:'Authorized representation',submittedText:'Submitted representation'};
 assert.equal(probe([url,true,null,window]).reason,'historical-user-ambiguous','the dispatch endpoint excludes the accepted native timestamp');
 const native=probe([url,true,null,{...window,notAfter:12700}]);
 assert.equal(native.ok,true);assert.equal(native.userSentAtMs,2700);assert.equal(native.userId,'accepted-id');
 assert.equal(native.recoveryTimeline.at(-1).userId,'manual-id');
}
{
 const probe=nativeHistoryProbe('Submitted representation',{itemAt:2000});
 const n=probe([url,true,null,{notBefore:2000,notAfter:2000,userText:'Submitted representation'}]);
 assert.equal(n.ok,true);assert.equal(n.userSentAtMs,2000);
 assert.equal(n.recoveryTimeline[0].userSentAtMs,2000,'historical selection and timeline use the same per-user timestamp');
 const ambiguous=nativeHistoryProbe('Submitted representation',{duplicateHistorical:true});
 assert.equal(ambiguous([url,true,null,2700]).reason,'historical-row-ambiguous');
 const latest=ambiguous([url,true,null,29900]);
 assert.equal(latest.ok,true);assert.equal(latest.recoveryTimeline,null,'a duplicate mounted historical row cannot masquerade as virtualization');
}
{
 const h=await workerFixture({realProbe:true});h.record.phase='stopped';
 const before=structuredClone(h.record),sends=h.sends.length;
 assert.notEqual(h.events.find(event=>event.kind==='send.dispatched')!.text,before.operation.text,
  'the native representation differs from the authorized literal text');
 assert.equal((await h.runStopped())?.ok,true,'a native timestamp 600 ms after dispatch acknowledges the owned request');
 const goal=h.data['chatgpt-goal:'+url];
 assert.equal(goal.phase,'stopped');assert.equal(goal.operation,null);assert.equal(goal.id,before.id);
 for(const field of ['goal','rules','deadlineAt','maxContinuations','maxMinutes','continuations'])
  assert.equal(goal[field],before[field],field+' survives historical acknowledgement');
 assert.equal(goal.supplements.length,1);assert.equal(goal.supplements[0].text,'Sent clarification');
 assert.equal(goal.stoppedReconciliation.userId,'manual-id');assert.equal(goal.stoppedReconciliation.promptKey,prefix+'manual:0:user');
 assert.equal(h.sends.length,sends,'historical acknowledgement keeps Stop and never sends');assert.equal(h.journalReads(),0);
}
for(const extra of [{at:12701},{at:1800},{wrongText:true},{duplicate:true}]) {
 const h=await workerFixture({realProbe:true,...extra});h.record.phase='stopped';
 const before=structuredClone(h.record),sends=h.sends.length;
 const refused=await h.runStopped();assert.equal(refused?.errorCode,'GOAL_ACK_HISTORY_UNAVAILABLE','Resume reports the exact refused proof stage');
 assert.equal(refused.detailCode,'historical-user-ambiguous');assert.deepEqual(h.data['chatgpt-goal:'+url],before,JSON.stringify(extra));
 assert.equal(h.sends.length,sends,'invalid historical candidates never send');
}
{
 const h=await workerFixture();h.historical.nativeConversationId='local-chatgpt:unproven';h.latest.nativeConversationId=h.historical.nativeConversationId;
 await h.run();assert.ok(h.data['chatgpt-goal:'+url].operation,'an alias without the mounted historical user proof remains fenced');
}

for(const scenario of ['gap','previous-write-error','pending-owner','pending-peer','pending-unknown','pending-write-failure']) {
 const h=await workerFixture();h.record.phase='stopped';
 if(scenario==='gap')h.events[0].sequence=0;
 if(scenario==='previous-write-error')h.events[1].previousWriteError='Synthetic missing request';
 if(scenario==='pending-owner')h.onLast(()=>h.ingress(7,'https://chatgpt.com/c/other-ingress-fixture'));
 if(scenario==='pending-peer')h.onLast(()=>h.ingress(9,url));
 if(scenario==='pending-unknown')h.onLast(()=>h.ingress(9,''));
 if(scenario==='pending-write-failure')h.onLast(()=>h.failPendingWrite());
 await h.runStopped();
 assert.ok(h.data['chatgpt-goal:'+url].operation,scenario+' retains the stopped operation');
 assert.equal(h.journalReads(),0,scenario+' never falls back to a full journal read');assert.equal(h.sends.length,1);
}
{
 const h=await workerFixture();h.record.phase='stopped';const commit=h.queueRequest();let settled=false;
 const recovery=h.runStopped().then((result:V|undefined)=>{settled=true;return result;});
 await new Promise<void>(resolve=>setImmediate(resolve));
 assert.equal(settled,false,'stopped acknowledgement waits for requests already queued before its proof');
 assert.ok(h.data['chatgpt-goal:'+url].operation);commit();await recovery;
 assert.ok(h.data['chatgpt-goal:'+url].operation);assert.equal(h.journalReads(),0);assert.equal(h.sends.length,1);
}
