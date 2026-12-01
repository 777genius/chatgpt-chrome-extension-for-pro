import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';

type Value=Record<string,any>;
const url='https://chatgpt.com/c/reserved-observation';
const goalKey='chatgpt-goal:'+url,metaKey='chatgpt-journal:meta';
const worker=readFileSync('extension/service-worker.js','utf8');
const proofFactory=worker.slice(worker.indexOf('function goalRecoveryProof('),worker.indexOf('async function reconcileStoppedGoalPreparation('));
const listenerSource=worker.slice(worker.indexOf('chrome.runtime.onMessage.addListener'),worker.indexOf('chrome.tabs.onRemoved.addListener'));
const helperSource=worker.slice(worker.indexOf('async function reconcileGoalPreparation('),worker.indexOf('async function confirmNativeGoalSend('));
const journalSource=readFileSync('extension/journal-store.js','utf8');
const ingressSource=journalSource.slice(journalSource.indexOf('const journalIngressByTab ='),journalSource.indexOf('async function hasProvisionalGoalCAS('));

function fixture() {
 const goal:Value={schema:1,id:'saved-objective',url,goal:'Complete the original objective',rules:'Keep the original conditions',
  startedAt:100,deadlineAt:600000,maxMinutes:30,maxContinuations:9,continuations:2,phase:'blocked',
  reason:'Goal dispatch: Receiving end does not exist',pauseRequested:false,stopRequested:false,manualOverride:false,
  expectedPromptKey:'/c/reserved-observation|baseline',operation:{id:'unspent-reservation',tabId:7,status:'reserved',
   kind:'continuation',text:'Previously authorized continuation',createdAt:200}};
 const data:Value={[goalKey]:goal},dispatches:Value[]=[],written:Value[]=[];
 const journal:Value[]=[
  {kind:'goal.answer_continue',operationId:'unspent-reservation',goalId:goal.id,phase:'preparing',tabId:7,sourceUrl:url,eventAt:200,recordedAt:200},
  {kind:'goal.blocked',operationId:'unspent-reservation',goalId:goal.id,phase:'blocked',tabId:7,sourceUrl:url,eventAt:201,recordedAt:201}
 ].map((event,index)=>({...event,schema:1,sequence:index+1}));
 const meta:Value={sequence:journal.length,active:{}};
 data[metaKey]=meta;
 let idle=false,live=url,ids=0,onReadiness:(()=>void)|null=null,listener!:(message:Value,sender:Value,respond:(result:Value)=>void)=>unknown;
 const syncJournal=()=>{
  meta.sequence=journal.length;
  for(const event of journal)data['chatgpt-journal:event:'+String(event.sequence).padStart(12,'0')]=event;
 };
 const storage={
  get:async(keys:string|string[])=>{syncJournal();return structuredClone(Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(key=>[key,data[key]])));},
  set:async(values:Value)=>Object.assign(data,structuredClone(values))
 };
 const append=async(event:Value,tab:Value={})=>{
  const entry={...event,schema:1,tabId:tab.id,sourceUrl:event.sourceUrl||tab.url,sequence:journal.length+1,recordedAt:1000};
  journal.push(entry);written.push(entry);
  if(event.kind==='goal.send_intent')meta.active[tab.id]={kind:event.kind,operationId:event.operationId,goalId:event.goalId,chatUrl:url,consumed:false};
  if(event.kind==='goal.unsent_release')delete meta.active[tab.id];
  syncJournal();return {ok:true,record:entry};
 };
 const tabs={get:async(id:number)=>({id,url:live}),sendMessage:async(tabId:number,message:Value)=>{
  if(message.type==='CHATGPT_GOAL_READINESS'){onReadiness?.();return {ok:true,idle};}
  assert.equal(message.type,'CHATGPT_GOAL_DISPATCH');dispatches.push(structuredClone(message));
  // The synthetic receiver claims the exact persisted intent through the real
  // store. It never touches an editor or performs a native click.
  await store.intent({url,tabId,id:message.goalId,operationId:message.operationId,text:message.text,baselineKey:'/c/reserved-observation|baseline'});
  return {ok:true};
 }};
 const context=createContext({URL,console,Date:class extends Date {static now(){return 1000;}},
  JOURNAL_META:metaKey,journalFailure:'',journalQueue:Promise.resolve(),appendJournal:append,
  readJournal:async()=>{syncJournal();return {ok:true,meta:structuredClone(meta),events:structuredClone(journal)};},
  chrome:{storage:{local:storage},tabs,runtime:{onMessage:{addListener:(fn:typeof listener)=>{listener=fn;}}}},
  reconcileGoalMarker:async()=>null,reconcileWaitingGoalAnswer:async()=>null,
  bindNativeManualSupplement:async()=>({ok:false}),reconcileGoalPromptBinding:async()=>({ok:false})});
 for(const name of ['goal-policy','goal-store','goal-recovery-journal'])runInContext(readFileSync('extension/'+name+'.js','utf8'),context);
 context.retryDraftUrl=(value:string)=>context.ChatGPTGoalPolicy.canonical(value);
 runInContext(ingressSource,context);runInContext(proofFactory,context);
 const store=context.ChatGPTGoalStore.create({storage,tabs,appendJournal:append,now:()=>1000,uuid:()=>`fresh-reservation-${++ids}`});
 context.goalController=store;runInContext(helperSource,context);runInContext(listenerSource,context);
 return {data,goal,journal,meta,dispatches,written,idle:(value:boolean)=>{idle=value;},route:(value:string)=>{live=value;},
  onReadiness:(callback:()=>void)=>{onReadiness=callback;},
  failJournal:()=>{context.journalFailure='Synthetic unpersisted request failure';},
  queueRequest:()=>{
   context.recordJournalIngress({kind:'request.started',sourceUrl:url},{id:7,url});
   let settle!:()=>void;context.journalQueue=new Promise<void>(resolve=>{settle=resolve;});
   return ()=>{journal.push({schema:1,sequence:journal.length+1,kind:'request.started',requestId:'pending-before-proof',tabId:7,sourceUrl:url,eventAt:300,recordedAt:300});settle();};
  },
  ingress:(tabId:number|undefined=7,sourceUrl=url)=>context.recordJournalIngress({kind:'request.started',sourceUrl},{id:tabId,url:sourceUrl}),
  recover:()=>new Promise<Value>(resolve=>listener({type:'CHATGPT_GOAL_RECOVER',url},{tab:{id:7,url},frameId:0},resolve))};
}

{
 const h=fixture(),before=structuredClone(h.goal);
 const first=await h.recover();
 assert.equal(first.pending,true,'an unavailable receiver remains observable while native readiness is false');
 assert.equal(first.canRetry,true);assert.equal(h.dispatches.length,0);
 assert.equal(h.data[goalKey].operation.id,'unspent-reservation');
 h.idle(true);assert.equal((await h.recover()).ok,true);
 assert.equal(h.dispatches.length,1,'the same saved Goal reaches the guarded sender once after readiness returns');
 assert.equal(h.dispatches[0].text,before.operation.text);
 assert.notEqual(h.dispatches[0].operationId,before.operation.id);
 for(const key of ['id','goal','rules','startedAt','deadlineAt','maxMinutes','maxContinuations','continuations'])
  assert.equal(h.data[goalKey][key],before[key],key+' remains unchanged');
 assert.equal(h.journal.some(event=>event.kind==='goal.dispatch_failed'),false,'a best-effort dispatch audit may be missing');
 await h.recover();assert.equal(h.dispatches.length,1,'a claimed intent is never redelivered as a reservation');
}

for(const scenario of ['stopped','paused','stop-requested','pause-requested','expired','manual-pending','manual-override','clicked','unknown-intent','consumed-grant','foreign-grant','later-manual','native-error','route-changed','journal-gap','journal-failure']) {
 const h=fixture();h.idle(true);
 if(scenario==='stopped'||scenario==='paused')h.goal.phase=scenario;
 if(scenario==='stop-requested')h.goal.stopRequested=true;
 if(scenario==='pause-requested')h.goal.pauseRequested=true;
 if(scenario==='expired')h.goal.deadlineAt=999;
 if(scenario==='manual-pending')h.goal.manualPending={requestId:'sent-clarification',tabId:7};
 if(scenario==='manual-override')h.goal.manualOverride=true;
 if(scenario==='clicked'||scenario==='unknown-intent')h.goal.operation.status=scenario==='clicked'?'clicked':'intent';
 if(scenario==='consumed-grant')h.meta.active[7]={kind:'goal.send_intent',operationId:h.goal.operation.id,goalId:h.goal.id,chatUrl:url,consumed:true};
 if(scenario==='foreign-grant')h.meta.active[8]={kind:'retry.send_intent',operationId:'other-send',chatUrl:url};
 if(scenario==='later-manual')h.journal.push({schema:1,sequence:3,kind:'request.started',requestId:'later-manual',tabId:8,sourceUrl:url,eventAt:300,recordedAt:300});
 if(scenario==='native-error')h.idle(false);
 if(scenario==='route-changed')h.route('https://chatgpt.com/c/different-fixture');
 if(scenario==='journal-gap')h.journal[0].sequence=0;
 if(scenario==='journal-failure')h.failJournal();
 await h.recover();
 assert.equal(h.dispatches.length,0,scenario+' never dispatches');
 assert.equal(h.written.some(event=>event.kind==='goal.preparation_retried'),false,scenario+' never creates a retry operation');
 assert.equal(h.data[goalKey].operation.id,'unspent-reservation',scenario+' retains the prior operation');
}
for(const scenario of ['owner','same-chat-peer','unknown-source']) {
 const h=fixture();h.idle(true);
 h.onReadiness(()=>h.ingress(scenario==='owner'?7:8,scenario==='unknown-source'?'':scenario==='owner'?'https://chatgpt.com/c/other-ingress-fixture':url));
 await h.recover();
 assert.equal(h.dispatches.length,0,'already-enqueued '+scenario+' request cannot be hidden by a fixed persisted journal head');
 assert.equal(h.written.some(event=>event.kind==='goal.preparation_retried'),false,'pending ingress never releases the operation');
}
{
 const h=fixture();h.idle(true);h.onReadiness(()=>h.failJournal());
 await h.recover();
 assert.equal(h.dispatches.length,0,'an unpersisted journal failure during readiness invalidates the old proof');
 assert.equal(h.written.some(event=>event.kind==='goal.preparation_retried'),false);
}
{
 const h=fixture();h.idle(true);const commit=h.queueRequest();let settled=false;
 const recovery=h.recover().then(result=>{settled=true;return result;});
 await new Promise<void>(resolve=>setImmediate(resolve));
 assert.equal(settled,false,'a request already enqueued before the proof must reach the captured writer barrier');
 assert.equal(h.dispatches.length,0);commit();await recovery;
 assert.equal(h.dispatches.length,0,'the committed earlier request invalidates preparation recovery');
 assert.equal(h.written.some(event=>event.kind==='goal.preparation_retried'),false);
}
console.log('Reserved Goal observation: transient dispatch refusal stays pending until native readiness; one guarded retry preserves the Goal and limits, while Stop/manual/unknown/grant/route/journal fences remain.');
