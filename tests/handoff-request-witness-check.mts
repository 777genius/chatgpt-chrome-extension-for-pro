import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';

// The actual journal promise feeds the actual observer and witness handler.
// No fabricated postEvent may hide a missing request-ID acknowledgement.
type V=Record<string,any>;
const source='https://chatgpt.com/c/witness-source',target='https://chatgpt.com/c/witness-target';
const worker=readFileSync('extension/service-worker.js','utf8');
const from=worker.indexOf('function handoffKey(tabId)'),until=worker.indexOf('chrome.runtime.onMessage.addListener',from);
assert.ok(from>0&&until>from);
const requestedText='_'.repeat(12000),submittedText='\\_'.repeat(12000),userId='pipeline-first-user-001';
const sourceKey='chatgpt-goal:'+source,targetKey='chatgpt-goal:'+target,handoffKey='chatgpt-handoff:7';
const data:V={[sourceKey]:{id:'existing-goal',schema:1,url:source,originUrl:source,goal:'Keep the original objective',
 rules:'Keep the original criteria',phase:'waiting',startedAt:500,deadlineAt:100000,maxMinutes:60,maxContinuations:9,
 continuations:3,operation:null,expectedPromptKey:'/c/witness-source|old',manualStartedAt:500,
 pauseRequested:false,stopRequested:false}};
const sends:V[]=[],probeArguments:V[]=[];
let time=1000,route=source;
const storage={get:async(keys:string|string[])=>{
 assert.notEqual(keys,null,'the pipeline never exports all extension storage');
 return structuredClone(Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(key=>[key,data[key]])));
},set:async(values:V)=>Object.assign(data,structuredClone(values)),remove:async(key:string)=>{delete data[key];}};
const native:V={ok:true,url:target,isReadOnly:false,isLatest:true,historicalUserBound:true,userId,userText:submittedText,
 userSentAtMs:1450,promptKey:'/c/witness-target|first',firstTurnMessageIds:[userId,'pipeline-first-answer'],
 firstTurnResponseConfirmed:true,turnStatus:'complete',generating:false,hasError:false,assistantKey:'first-answer',
 assistantCompleted:true,assistantPhase:'final_answer',goalResponse:'The transferred task is running',goalRawExact:false};
const tabs={get:async()=>({id:7,url:route}),query:async()=>[{id:7,url:route}],
 sendMessage:async(tabId:number,message:V)=>{sends.push({tabId,message:structuredClone(message)});return {ok:true};}};
const chrome={runtime:{getManifest:()=>({version:'synthetic'})},storage:{local:storage,session:storage},tabs,
 scripting:{executeScript:async({args}:V)=>{probeArguments.push(structuredClone(args));return [{result:structuredClone(native)}];}}};
const context=createContext({URL,TextDecoder,Uint8Array,console,chrome,handoffWrites:new Map(),
 Date:class extends Date{static now(){return time;}},inspectCompletedTurn:function inspectCompletedTurn(){}});
for(const file of ['goal-policy','journal-store','request-receipts','goal-request-proof','goal-store','handoff-title','handoff-acceptance-proof'])
 runInContext(readFileSync('extension/'+file+'.js','utf8'),context);
context.dependencies={storage,tabs,appendJournal:runInContext('appendJournal',context),now:()=>time,uuid:()=> 'unused-operation'};
const goals=runInContext('ChatGPTGoalStore.create(dependencies)',context);context.goalController=goals;
runInContext(worker.slice(from,until),context);
const handle=(message:V)=>{context.message=message;return runInContext('handleHandoffMessage(message,7)',context) as Promise<V>;};
const append=(event:V)=>{context.event=event;context.sender={id:7,url:route};return runInContext('appendJournal(event,sender)',context) as Promise<V>;};
time=1100;
const begun=await handle({type:'CHATGPT_HANDOFF_BEGIN',record:{id:'pipeline-transfer',sourceUrl:source,sourceTitle:'Witness fixture',
 createdAt:1100,text:requestedText,prompt:requestedText,asFile:false,reasoningEffort:'max',reasoningModel:'gpt-fixture'}});
assert.equal(begun.ok,true);assert.equal(data[sourceKey].phase,'handoff');
route='https://chatgpt.com/';time=1200;
await handle({type:'CHATGPT_HANDOFF_UPDATE',id:'pipeline-transfer',stage:'preparing',targetUrl:route});
time=1300;await handle({type:'CHATGPT_HANDOFF_UPDATE',id:'pipeline-transfer',stage:'sending',targetUrl:route});
time=1350;
const seed={operationId:'pipeline-transfer',requestedText,submittedText,sendUrl:route,preparedAt:time};
await handle({type:'HANDOFF_NATIVE_SEED',id:'pipeline-transfer',seed});
time=1400;await append({kind:'send.authorized',operationId:'pipeline-transfer',sourceUrl:route,text:requestedText,nativeText:submittedText});
time=1450;
const body={action:'next',messages:[{id:userId,author:{role:'user'},content:{content_type:'text',parts:[submittedText]}}]};
context.details={tabId:7,requestId:'actual-pipeline-post',timeStamp:1450,documentUrl:route,
 requestBody:{raw:[{bytes:new TextEncoder().encode(JSON.stringify(body)).buffer}]}};
context.submission=runInContext('ChatGPTGoalRequestProof.read(details)',context);
context.handoffSubmission=runInContext('ChatGPTGoalRequestProof.readHandoff(details)',context);
assert.equal(context.submission,null,'the 24000-character native body never broadens generic Goal/manual consent');
assert.equal(context.handoffSubmission.userText,submittedText);
context.request={requestId:'actual-pipeline-post',startedAt:1450,url:route};
await runInContext('rememberRequestReceipt(7,request)',context);
const observed=runInContext("journalRequest('request.started',details)",context) as Promise<V>;
context.observed=observed;
await runInContext('observeSubmittedGoalRequest(7,observed,request,submission,handoffSubmission)',context);
const ack=await observed;
assert.equal(ack.requestId,'actual-pipeline-post');assert.equal(ack.eventAt,1450);assert.equal(ack.operationId,'pipeline-transfer');
let saved=data[handoffKey];
assert.equal(saved.requestWitnesses?.length,1,'the real journal acknowledgment must reach the internal durable witness handler');
assert.deepEqual(saved.requestWitnesses[0],{tabId:7,operationId:'pipeline-transfer',requestId:'actual-pipeline-post',startedAt:1450,
 submittedUserId:userId,submittedText,url:'https://chatgpt.com/',exactPrompt:true});
assert.equal(saved.sendReceipt,undefined,'a request witness never invents a click acknowledgement');
const head=data['chatgpt-journal:meta'].sequence;
time=1490;
const duplicate=runInContext("journalRequest('request.started',details)",context) as Promise<V>;
context.observed=duplicate;
await runInContext('observeSubmittedGoalRequest(7,observed,request,submission,handoffSubmission)',context);
const duplicateAck=await duplicate;
assert.equal(duplicateAck.sequence,ack.sequence);assert.equal(duplicateAck.requestId,ack.requestId);assert.equal(duplicateAck.eventAt,ack.eventAt);
assert.equal(data['chatgpt-journal:meta'].sequence,head,'the repeated native request does not create another journal event');
assert.equal(data[handoffKey].requestWitnesses.length,1,'duplicate delivery cannot multiply durable witnesses');
await runInContext('forgetRequestReceipts(7)',context);
assert.equal(await runInContext("readRequestReceipt(7,{requestId:'actual-pipeline-post',startedAt:1450})",context),null);
route=target;time=2000;
// Simulate a worker interruption after the atomic acceptance write but
// before the Goal migration. The next reconciliation must finish the same
// operation without asking for native proof or appending a second sent event.
context.goalController={...goals,handoffConfirm:async()=>{throw Error('synthetic worker interruption');}};
await assert.rejects(handle({type:'CHATGPT_HANDOFF_RECONCILE',id:'pipeline-transfer'}),/synthetic worker interruption/);
assert.equal(data[handoffKey].stage,'sent');
assert.equal(data[sourceKey].phase,'handoff');
const sentEvents=()=>Object.values(data).filter((row:any)=>row?.kind==='handoff.sent'&&row.operationId==='pipeline-transfer');
assert.equal(sentEvents().length,1);
assert.equal(data['chatgpt-journal:meta'].active[7],undefined,'the consumed grant is released with the accepted record');
context.goalController=goals;
const result=await handle({type:'CHATGPT_HANDOFF_RECONCILE',id:'pipeline-transfer'});
assert.equal(sentEvents().length,1,'retry cannot duplicate the terminal event');
assert.equal(result.record.stage,'sent','durable POST/body witness survives cache eviction and proves native acceptance');
saved=data[handoffKey];
assert.equal(saved.sendReceipt,undefined);assert.equal(saved.observedAcceptance.kind,'request-native');
assert.equal(saved.observedAcceptance.submittedText,submittedText);assert.equal(saved.acceptance.messageId,userId);
assert.equal(data[sourceKey].phase,'moved');assert.equal(data[targetKey].id,'existing-goal');
assert.equal(data[targetKey].goal,'Keep the original objective');assert.equal(data[targetKey].continuations,3);
assert.equal(data[targetKey].deadlineAt,100000);assert.equal(data[targetKey].handoffEarlyCompletionDeferred,true);
assert.equal(probeArguments.length,2,'acceptance rechecks its historical native proof');
assert.ok(probeArguments.every(args=>args[3]===1450&&args[5]===submittedText));
assert.equal(sends.length,0,'persisting witnesses and accepted Goal transfer never resend history or continue a cached answer');
console.log('Handoff POST witness pipeline: actual journal ack and duplicate -> actual observer/handler -> exact seeded body -> durable witness -> cache eviction -> native acceptance and preserved Goal, without sends passed.');
