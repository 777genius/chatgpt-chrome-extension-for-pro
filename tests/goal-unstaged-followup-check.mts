import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';

type Value=Record<string,any>;
const url='https://chatgpt.com/c/unstaged-followup-fixture',prefix='/c/unstaged-followup-fixture|',goalKey='chatgpt-goal:'+url;
const worker=readFileSync('extension/service-worker.js','utf8');
const proofFactory=worker.slice(worker.indexOf('function goalRecoveryProof('),worker.indexOf('async function reconcileStoppedGoalPreparation('));
const start=worker.indexOf('async function reconcileUnstagedGoalFollowups('),end=worker.indexOf('async function stageObservedGoalFollowup(',start);
assert.ok(start>0&&end>start,'the periodic native follow-up observer is present');
const helper=worker.slice(start,end);
const binding=worker.slice(worker.indexOf('async function bindNativeManualSupplement('),worker.indexOf('chrome.runtime.onMessage.addListener'));
const broker=worker.slice(worker.indexOf('chrome.runtime.onMessage.addListener'),worker.indexOf('chrome.tabs.onRemoved.addListener'));
const journalSource=readFileSync('extension/journal-store.js','utf8');
const ingressSource=journalSource.slice(journalSource.indexOf('const journalIngressByTab ='),journalSource.indexOf('async function hasProvisionalGoalCAS('));

async function fixture(source:'canonical'|'observed'|'root-observed'='canonical') {
 const data:Value={},journal:Value[]=[],dispatches:Value[]=[];
 const meta:Value={sequence:0,startedAt:1,active:{}};
 let time=1000,ids=0,live=url,probes=0,readinessIdle=true,onProbe:((count:number)=>void)|null=null;
 let listener!:(message:Value,sender:Value,respond:(result:Value)=>void)=>unknown;
 const key=(sequence:number)=>'chatgpt-journal:event:'+String(sequence).padStart(12,'0');
 const storage={get:async(keys:string|string[])=>structuredClone(Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(name=>[name,
  name==='chatgpt-journal:meta'?{...meta,sequence:journal.length}:
  name.startsWith('chatgpt-journal:event:')?journal.find(event=>key(event.sequence)===name):data[name]]))),
  set:async(values:Value)=>Object.assign(data,structuredClone(values))};
 const append=async(event:Value,tab:Value={id:7,url})=>{
  const row={...event,tabId:tab.id,sourceUrl:event.sourceUrl??tab.url,schema:1,recordedAt:time,sequence:journal.length+1};
  journal.push(row);meta.sequence=journal.length;
  if(event.kind==='goal.send_intent')meta.active[tab.id]={kind:event.kind,operationId:event.operationId,goalId:event.goalId,chatUrl:url,consumed:false};
  if(event.kind==='send.authorized'&&meta.active[tab.id])meta.active[tab.id].consumed=true;
  if(event.kind==='goal.confirmed')delete meta.active[tab.id];
  return {ok:true,record:row};
 };
 const tabs={get:async(id:number)=>({id,url:live}),sendMessage:async(_id:number,message:Value)=>{
  if(message.type==='CHATGPT_GOAL_READINESS')return {ok:true,idle:readinessIdle};
  dispatches.push(structuredClone(message));return {ok:true};
 }};
 function inspectCompletedTurn(){}
 const ctx=createContext({URL,console,Date:class extends Date {static now(){return time;}},
  journalFailure:'',journalQueue:Promise.resolve(),JOURNAL_META:'chatgpt-journal:meta',appendJournal:append,inspectCompletedTurn,
  readJournal:async()=>{throw Error('Periodic catch-up must not read the full journal');},
  chrome:{storage:{local:storage},tabs,runtime:{onMessage:{addListener:(callback:typeof listener)=>{listener=callback;}}}},
  reconcileGoalMarker:async()=>null,reconcileWaitingGoalAnswer:async()=>null,reconcileGoalPromptBinding:async()=>({ok:false})});
 for(const name of ['goal-policy','goal-store','goal-recovery-journal'])runInContext(readFileSync('extension/'+name+'.js','utf8'),ctx);
 ctx.retryDraftUrl=(value:string)=>ctx.ChatGPTGoalPolicy.canonical(value);runInContext(ingressSource,ctx);runInContext(proofFactory,ctx);
 const store=ctx.ChatGPTGoalStore.create({storage,tabs,appendJournal:append,now:()=>time,uuid:()=>`goal-fixture-${++ids}`});
 ctx.goalController=store;
 await store.start({url,tabId:7,goal:'Keep the objective exactly',rules:'Keep original criteria',maxContinuations:9,maxMinutes:1440});
 const record=data[goalKey],op=structuredClone(record.operation);
 await store.intent({url,tabId:7,id:record.id,operationId:op.id,text:op.text,baselineKey:prefix+'previous'});
 time=1900;await append({kind:'send.authorized',operationId:op.id,text:op.text,sourceUrl:url});
 time=2000;await append({kind:'request.started',operationId:op.id,requestId:'baseline-request',eventAt:2000,sourceUrl:url});
 time=2100;await append({kind:'send.dispatched',operationId:op.id,requestedText:op.text,text:op.text,sourceUrl:url});
 await store.report({url,tabId:7,id:record.id,operationId:op.id,status:'clicked'});
 time=2200;await store.report({url,tabId:7,id:record.id,operationId:op.id,status:'confirmed',newPromptKey:prefix+'baseline'});
 const timeline:Value[]=[{userId:'baseline-user',userText:op.text,userSentAtMs:2000,promptKey:prefix+'baseline'},
  {userId:'manual-one-user',userText:'First exact sent clarification',userSentAtMs:50000.5,promptKey:prefix+'manual-one'},
  {userId:'manual-two-user',userText:'Second exact sent clarification',userSentAtMs:80000.75,promptKey:prefix+'manual-two'}];
 const sourceFields=source==='canonical'?{sourceUrl:url}:{sourceUrl:source==='root-observed'?'https://chatgpt.com/':'',observedTabUrl:url};
 time=50000.25;await append({kind:'request.started',requestId:'manual-one-request',eventAt:time,...sourceFields});
 time=80000.5;await append({kind:'request.started',requestId:'manual-two-request',eventAt:time,...sourceFields});
 let receipt:Value={requestId:'manual-two-request',startedAt:80000.5,submittedUserId:'manual-two-user',url:''};
 const latest:Value={ok:true,url,nativeConversationId:'unstaged-followup-fixture',isLatest:true,isReadOnly:false,
  ...timeline.at(-1),hasError:false,generating:true,turnStatus:'in_progress',assistantCompleted:false};
 const historical:Value={ok:true,url,nativeConversationId:'unstaged-followup-fixture',isReadOnly:false,historicalUserBound:true,
  ...timeline[0],recoveryTimeline:timeline};
 ctx.latestRequestReceipt=async()=>structuredClone(receipt);
 ctx.readRequestReceipt=async(_tabId:number,input:Value)=>input.requestId==='baseline-request'
  ?{requestId:'baseline-request',startedAt:2000,submittedUserId:'baseline-user',operationId:op.id,url}:null;
 ctx.chrome.scripting={executeScript:async({func,args}:Value)=>{
  assert.equal(func,inspectCompletedTurn,'there is no synthetic composer or native send path');
  probes++;onProbe?.(probes);
  if(typeof args[3]==='number') {
   const selected=timeline.find(item=>Math.abs(item.userSentAtMs-args[3])<1);
   return [{result:selected?structuredClone({...historical,...selected}):{ok:false}}];
  }
  return [{result:structuredClone(args[3]?historical:latest)}];
 }};
 time=100000;runInContext(helper,ctx);runInContext(binding,ctx);runInContext(broker,ctx);
 return {data,journal,meta,dispatches,store,latest,historical,timeline,op,
  receipt:()=>receipt,setReceipt:(value:Value)=>{receipt=value;},route:(value:string)=>{live=value;},onProbe:(callback:(count:number)=>void)=>{onProbe=callback;},
  readiness:(value:boolean)=>{readinessIdle=value;},
  reserve:()=>{
   const record=data[goalKey];record.phase='blocked';record.reason='Goal dispatch: transient receiver unavailable';
   record.operation={id:'unspent-current-reservation',status:'reserved',kind:'continuation',tabId:7,text:'Previously authorized continuation',createdAt:3000};
   const at=journal.findIndex(event=>event.requestId==='manual-one-request');
   journal.splice(at,0,{schema:1,kind:'goal.answer_continue',phase:'preparing',goalId:record.id,tabId:7,sourceUrl:url,operationId:record.operation.id,recordedAt:3000},
    {schema:1,kind:'goal.blocked',phase:'blocked',goalId:record.id,tabId:7,sourceUrl:url,operationId:record.operation.id,recordedAt:3100});
   journal.forEach((event,index)=>event.sequence=index+1);
   Object.assign(latest,{generating:false,turnStatus:'complete',assistantCompleted:true,assistantPhase:'final_answer',assistantKey:'synthetic-final-answer'});
  },
  failJournal:()=>{ctx.journalFailure='Synthetic unpersisted request failure';},
  ingress:(tabId=7,sourceUrl=url)=>ctx.recordJournalIngress({kind:'request.started',sourceUrl},{id:tabId,url:sourceUrl}),
  queueRequest:()=>{
   ctx.recordJournalIngress({kind:'request.started',sourceUrl:url},{id:7,url});
   let settle!:()=>void;ctx.journalQueue=new Promise<void>(resolve=>{settle=resolve;});
   return ()=>{journal.push({schema:1,sequence:journal.length+1,kind:'request.started',requestId:'pending-before-proof',tabId:7,sourceUrl:url,eventAt:90000});settle();};
  },
  run:()=>runInContext(`reconcileUnstagedGoalFollowups(7,'${url}')`,ctx),
  recover:()=>new Promise<Value>(resolve=>listener({type:'CHATGPT_GOAL_RECOVER',url},{tab:{id:7,url},frameId:0},resolve))};
}

for(const source of ['canonical','observed','root-observed'] as const) {
 const h=await fixture(source),before=structuredClone(h.data[goalKey]),sends=h.dispatches.length;
 assert.equal(Object.hasOwn(h.receipt(),'userText'),false,'the real receipt shape has no cached user body');
 const result=await h.recover();assert.equal(result.ok,true,result.error);
 const record=h.data[goalKey];
 assert.deepEqual(record.supplements.map((item:Value)=>item.userText),['First exact sent clarification','Second exact sent clarification'],source+' requests retain full native chronology');
 assert.equal(record.expectedPromptKey,prefix+'manual-two');assert.equal(record.manualPending,null);
 for(const name of ['id','goal','rules','startedAt','deadlineAt','maxContinuations','maxMinutes','continuations'])assert.equal(record[name],before[name],name);
 assert.equal(h.dispatches.length,sends,'binding an already-sent clarification does not send');
 await h.recover();assert.equal(h.data[goalKey].supplements.length,2,'periodic catch-up is idempotent');
 assert.equal(h.dispatches.length,sends);
}

for(const scenario of ['wrong-receipt-id','wrong-native-id','wrong-time','wrong-receipt-url','missing-manual','duplicate-manual','automatic-manual',
 'foreign-source','ambiguous-source','history-gap','sequence-gap','write-failure','foreign-active','owner-active','Stop','Pause','expired','manual-override','unknown-send','blocked-reservation','route-race','native-race']) {
 const h=await fixture(),record=h.data[goalKey],before=h.dispatches.length;
 if(scenario==='wrong-receipt-id')h.setReceipt({...h.receipt(),requestId:'unrelated-request'});
 if(scenario==='wrong-native-id')h.setReceipt({...h.receipt(),submittedUserId:'another-native-user'});
 if(scenario==='wrong-time')h.setReceipt({...h.receipt(),startedAt:900000});
 if(scenario==='wrong-receipt-url')h.setReceipt({...h.receipt(),url:'https://chatgpt.com/c/another-fixture'});
 if(scenario==='missing-manual'){h.journal.splice(h.journal.findIndex(event=>event.requestId==='manual-one-request'),1);h.journal.forEach((event,index)=>event.sequence=index+1);}
 if(scenario==='duplicate-manual')h.journal.push({...h.journal.find(event=>event.requestId==='manual-one-request'),sequence:h.journal.length+1});
 if(scenario==='automatic-manual')h.journal.find(event=>event.requestId==='manual-one-request')!.operationId='another-automatic-send';
 if(scenario==='foreign-source')h.journal.find(event=>event.requestId==='manual-one-request')!.sourceUrl='https://chatgpt.com/c/another-fixture';
 if(scenario==='ambiguous-source')Object.assign(h.journal.find(event=>event.requestId==='manual-one-request')!,{sourceUrl:'',observedTabUrl:''});
 if(scenario==='history-gap')h.historical.recoveryTimeline=h.timeline.filter(item=>item.userId!=='manual-one-user');
 if(scenario==='sequence-gap')h.journal[0].sequence=0;
 if(scenario==='write-failure')h.failJournal();
 if(scenario==='foreign-active')h.meta.active[8]={kind:'retry.send_intent',operationId:'another-send',chatUrl:url};
 if(scenario==='owner-active')h.meta.active[7]={kind:'retry.send_intent',operationId:'another-send',chatUrl:'https://chatgpt.com/c/another-fixture'};
 if(scenario==='Stop')record.phase='stopped';
 if(scenario==='Pause')record.phase='paused';
 if(scenario==='expired')record.deadlineAt=1;
 if(scenario==='manual-override')record.manualOverride=true;
 if(scenario==='unknown-send')record.operation={id:'unconfirmed-click',status:'clicked',tabId:7};
 if(scenario==='blocked-reservation'){record.phase='blocked';record.operation={id:'never-proven-reservation',status:'reserved',tabId:7};}
 if(scenario==='route-race')h.onProbe(count=>{if(count===2)h.route('https://chatgpt.com/c/another-fixture');});
 if(scenario==='native-race')h.onProbe(count=>{if(count===2)h.latest.userId='a-new-native-user';});
 await h.run();
 assert.equal((h.data[goalKey].supplements||[]).length,0,scenario+' cannot stage unverifiable follow-ups');
 assert.equal(h.data[goalKey].manualPending??null,null,scenario+' cannot create a pending clarification');
 assert.equal(h.dispatches.length,before,scenario+' cannot send');
}

{
 const h=await fixture(),before=h.dispatches.length;
 Object.assign(h.latest,{hasError:true,generating:false,turnStatus:'complete',assistantCompleted:true,assistantPhase:'final_answer',assistantKey:'error-final'});
 await h.recover();
 assert.equal(h.data[goalKey].supplements.length,2,'a failed native answer does not erase its already-sent clarifications');
 assert.equal(h.dispatches.length,before,'native error and absent editor never grant another send');
 Object.assign(h.latest,{hasError:false,generating:true,turnStatus:'in_progress',assistantCompleted:false});
 await h.recover();
 assert.equal(h.data[goalKey].supplements.length,2,'once native verification is ready the already-sent clarifications are recovered');
 assert.equal(h.dispatches.length,before);
}
{
 const h=await fixture('observed');h.reserve();const before=structuredClone(h.data[goalKey]),sends=h.dispatches.length;
 await h.recover();
 const record=h.data[goalKey];assert.equal(record.phase,'waiting');assert.equal(record.operation,null);
 assert.deepEqual(record.supplements.map((item:Value)=>item.userText),['First exact sent clarification','Second exact sent clarification']);
 assert.equal(record.expectedPromptKey,prefix+'manual-two');
 for(const name of ['id','goal','rules','startedAt','deadlineAt','maxContinuations','maxMinutes','continuations'])assert.equal(record[name],before[name],name);
 assert.equal(h.dispatches.length,sends,'retiring a positively unspent reservation does not replay it');
 assert.equal(record.queuedResumeFence.requestId,'manual-two-request','future continuation remains bound to the witnessed latest request');
}
for(const scenario of ['error','no-editor']) {
 const h=await fixture();h.reserve();const before=h.dispatches.length;
 if(scenario==='error')h.latest.hasError=true;else h.readiness(false);
 await h.recover();
 assert.equal(h.data[goalKey].phase,'waiting',scenario+' does not prevent observation-only adoption');
 assert.equal(h.data[goalKey].operation,null);assert.equal(h.data[goalKey].supplements.length,2);
 assert.equal(h.data[goalKey].queuedResumeFence.requestId,'manual-two-request');
 assert.equal(h.dispatches.length,before,scenario+' never authorizes or replays a send');
}
for(const scenario of ['authorized','foreign-grant','intent','manual-pending']) {
 const h=await fixture();h.reserve();const before=h.dispatches.length;
 if(scenario==='authorized')h.journal.push({schema:1,sequence:h.journal.length+1,kind:'send.authorized',operationId:'unspent-current-reservation',tabId:7,sourceUrl:url,recordedAt:9000});
 if(scenario==='foreign-grant')h.meta.active[8]={kind:'retry.send_intent',operationId:'foreign-send',chatUrl:url};
 if(scenario==='intent')h.data[goalKey].operation.status='intent';
 if(scenario==='manual-pending')h.data[goalKey].manualPending={tabId:7,requestId:'another-pending-manual'};
 await h.run();
 assert.ok(h.data[goalKey].operation,scenario+' cannot retire a reserved operation');
 assert.equal((h.data[goalKey].supplements||[]).length,0,scenario+' cannot adopt an unproved reserved timeline');
 assert.equal(h.dispatches.length,before,scenario+' cannot send');
}
{
 const h=await fixture(),request=h.journal.find(event=>event.requestId==='manual-two-request')!;
 request.eventAt=50001.5;h.timeline[2].userSentAtMs=50001.75;h.latest.userSentAtMs=50001.75;
 h.setReceipt({...h.receipt(),startedAt:50001.5});const before=h.dispatches.length;
 await h.recover();
 assert.equal(h.data[goalKey].supplements.length,2,'the complete chronological proof preserves two rapid sent clarifications');
 assert.equal(h.dispatches.length,before);
}
for(const scenario of ['owner','same-chat-peer','unknown-source','write-failure']) {
 const h=await fixture(),before=h.dispatches.length;
 h.onProbe(count=>{if(count===2){if(scenario==='write-failure')h.failJournal();else h.ingress(scenario==='owner'?7:9,
  scenario==='unknown-source'?'':scenario==='owner'?'https://chatgpt.com/c/another-fixture':url);}});
 await h.run();assert.equal((h.data[goalKey].supplements||[]).length,0,scenario+' during proof invalidates catch-up');
 assert.equal(h.dispatches.length,before);
}
{
 const h=await fixture(),commit=h.queueRequest();let settled=false;
 const recovery=h.run().then((result:Value|undefined)=>{settled=true;return result;});
 await new Promise<void>(resolve=>setImmediate(resolve));
 assert.equal(settled,false,'catch-up observes requests queued before its fixed-head scan');
 commit();await recovery;assert.equal((h.data[goalKey].supplements||[]).length,0);
}
console.log('Unstaged Goal follow-ups: native ID/time and durable chronology recover exact already-sent text without cached body; Stop, unknown sends, native errors, foreign history and queued ingress remain fenced.');
