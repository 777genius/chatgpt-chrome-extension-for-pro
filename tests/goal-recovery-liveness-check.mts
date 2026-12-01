import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';

// Exercise the real recovery broker, accepted-handoff verifier, manual binding
// and Goal transitions together. No page, send click or draft is accessed.
const source=readFileSync('extension/service-worker.js','utf8');
const journalSource=readFileSync('extension/journal-store.js','utf8');
const ingressSource=journalSource.slice(journalSource.indexOf('const journalIngressByTab ='),journalSource.indexOf('async function hasProvisionalGoalCAS('));
const proofSource=source.slice(source.indexOf('function goalRecoveryProof('),source.indexOf('async function reconcileStoppedGoalPreparation('));
const listenerSource=source.slice(source.indexOf('chrome.runtime.onMessage.addListener'),source.indexOf('chrome.tabs.onRemoved.addListener'));
const handoffSource=source.slice(source.indexOf('async function reconcileAcceptedHandoffGoal('),source.indexOf('async function reconcileCompletedSourceHandoff('));
const manualSource=source.slice(source.indexOf('async function bindNativeManualSupplement('),source.indexOf('chrome.runtime.onMessage.addListener'));
const url='https://chatgpt.com/c/recovery-liveness',key='chatgpt-goal:'+url;
type Value=Record<string,any>;

function fixture(kind:'handoff'|'manual') {
 const clock=100000,events:Value[]=[],dispatches:Value[]=[],data:Value={};
 const goal:Value={schema:1,id:'saved-goal',url,originUrl:url,goal:'Keep the original objective',rules:'Original criteria',phase:'waiting',operation:null,
  expectedPromptKey:kind==='manual'?'/c/recovery-liveness|previous':null,lastCompletionKey:'',continuations:2,maxContinuations:30,maxMinutes:1440,
  startedAt:90000,deadlineAt:200000,pauseRequested:false,stopRequested:false};
 if(kind==='handoff')Object.assign(goal,{handoffId:'accepted-transfer',handoffTabId:7,handoffPending:true,handoffAcceptedUserId:'accepted-user'});
 else Object.assign(goal,{manualStartedAt:95000,manualPending:{tabId:7,requestId:'manual-request',startedAt:95000,eventAt:95000,text:'Sent clarification',baselineKey:goal.expectedPromptKey}});
 data[key]=goal;
 data['chatgpt-handoff:7']={id:'accepted-transfer',stage:'sent',targetUrl:url,acceptance:{messageId:'accepted-user'},sendReceipt:{submittedText:'Accepted history'}};
 const native:Value={ok:true,url,isLatest:true,isReadOnly:false,generating:true,hasError:false,turnStatus:'in_progress',assistantCompleted:false,assistantPhase:'final_answer',
  userId:kind==='handoff'?'accepted-user':'manual-user',userText:kind==='handoff'?'Accepted history':'Sent clarification',userSentAtMs:95000,
  promptKey:'/c/recovery-liveness|latest',assistantKey:'final-answer',goalResponse:'More authorized work remains',goalRawExact:false};
 let listener!:(message:Value,sender:Value,respond:(result:Value)=>void)=>unknown,store:any,sequence=0,live=url;
 const storage={get:async(keys:string|string[])=>structuredClone(Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(k=>[k,data[k]]))),
  set:async(values:Value)=>Object.assign(data,structuredClone(values))};
 const tabs={get:async()=>({id:7,url:live}),sendMessage:async(_id:number,message:Value)=>{
  assert.equal(message.type,'CHATGPT_GOAL_DISPATCH');dispatches.push(message);
  // Persist the ordinary operation intent, without authorizing or clicking.
  await store.intent({url,tabId:7,id:message.goalId,operationId:message.operationId,text:message.text,baselineKey:native.promptKey});
  return {ok:true};
 }};
 const context=createContext({URL,console,journalFailure:'',retryDraftUrl:(u:string)=>u,Date:class extends Date{static now(){return clock;}},
  chrome:{runtime:{onMessage:{addListener:(fn:typeof listener)=>{listener=fn;}}},storage:{local:storage},tabs,
   scripting:{executeScript:async()=>[{result:structuredClone(native)}]}},
  handoffKey:(id:number)=>'chatgpt-handoff:'+id,inspectCompletedTurn:function(){},
  latestRequestReceipt:async()=>({requestId:'manual-request',startedAt:95000,url}),
  reconcileGoalMarker:async()=>null,reconcileGoalPromptBinding:async()=>({ok:false}),
  readJournal:async()=>({ok:true,events:[],meta:{sequence:0}})});
 for(const file of ['goal-policy.js','goal-store.js'])runInContext(readFileSync('extension/'+file,'utf8'),context);
 store=context.ChatGPTGoalStore.create({storage,tabs,appendJournal:async(event:Value)=>{events.push(event);return {ok:true};},now:()=>clock,uuid:()=>`reserved-${++sequence}`});
 context.goalController=store;
 runInContext(ingressSource+proofSource+handoffSource+manualSource+listenerSource,context);
 return {data,native,events,dispatches,store,goal:()=>data[key],route:(value:string)=>{live=value;},
  final:()=>Object.assign(native,{generating:false,turnStatus:'complete',assistantCompleted:true}),
  recover:()=>new Promise<Value>(resolve=>listener({type:'CHATGPT_GOAL_RECOVER',url},{tab:{id:7,url},frameId:0},resolve))};
}

{
 const h=fixture('handoff'),original=structuredClone(h.goal());
 assert.equal((await h.recover()).pending,true,'accepted in-progress handoff stays observed');assert.equal(h.dispatches.length,0);
 h.final();await h.recover();
 assert.equal(h.dispatches.length,1,'periodic recovery consumes the accepted handoff answer without another INLINE get or focus');
 assert.equal(h.events.filter(e=>e.kind==='goal.answer_continue').length,1);
 assert.equal(h.goal().handoffPending,false);assert.equal(h.goal().phase,'sending');
 for(const name of ['id','goal','rules','deadlineAt','continuations'])assert.equal(h.goal()[name],original[name],name+' is preserved until send confirmation');
 await h.recover();assert.equal(h.dispatches.length,1,'an outstanding one-use intent cannot be dispatched again');
}
for(const scenario of ['unknown-transfer','wrong-user','stopped']) {
 const h=fixture('handoff');await h.recover();h.final();
 if(scenario==='unknown-transfer')h.data['chatgpt-handoff:7'].stage='awaiting-confirmation';
 if(scenario==='wrong-user')h.native.userId='unrelated-user';
 if(scenario==='stopped')await h.store.control({action:'stop',url,tabId:7});
 await h.recover();assert.equal(h.dispatches.length,0,scenario+' never authorizes a continuation');
 if(scenario==='stopped')assert.equal(h.goal().phase,'stopped');
}

{
 const h=fixture('manual'),original=structuredClone(h.goal());
 h.native.ok=false;
 const result=await h.recover();
 assert.equal(result.pending,true,'a delayed native clarification binding stays observed');assert.equal(result.canRetry,true);
 assert.equal(h.dispatches.length,0,'pending observation grants no send');assert.deepEqual(h.goal(),original);
 h.native.ok=true;h.final();await h.recover();
 assert.equal(h.dispatches.length,1,'the exact completed manual follow-up binds and continues on a later poll');
 assert.equal(h.goal().manualPending,null);assert.equal(h.goal().supplements[0].text,'Sent clarification');
 assert.equal(h.goal().goal,original.goal);assert.equal(h.goal().deadlineAt,original.deadlineAt);assert.equal(h.goal().continuations,2);
 await h.recover();assert.equal(h.dispatches.length,1);
}
for(const scenario of ['paused','stopped','expired','unknown-send','other-owner','changed-route']) {
 const h=fixture('manual');h.native.ok=false;
 if(scenario==='paused'||scenario==='stopped')await h.store.control({action:scenario==='paused'?'pause':'stop',url,tabId:7});
 if(scenario==='expired')h.goal().deadlineAt=99999;
 if(scenario==='unknown-send')Object.assign(h.goal(),{phase:'blocked',operation:{id:'unknown-operation',status:'clicked',tabId:7,createdAt:99000}});
 if(scenario==='other-owner')h.goal().manualPending.tabId=8;
 if(scenario==='changed-route')h.route('https://chatgpt.com/c/other');
 const result=await h.recover();assert.notEqual(result.canRetry,true,scenario+' retires this observation');assert.equal(h.dispatches.length,0);
}
console.log('Goal recovery wiring: accepted handoff and delayed sent follow-up resume on periodic observation; unknown sends, Stop, Pause, owner, deadline and route remain fenced.');
