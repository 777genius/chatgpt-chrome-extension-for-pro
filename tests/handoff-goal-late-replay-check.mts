import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';

// Real journal reducer/ingress, cached receipts, Goal coordinator and worker
// reconciliation. Only Chrome transport and native page snapshots are fixtures.
type V=Record<string,any>;
const source='https://chatgpt.com/c/late-handoff-source',target='https://chatgpt.com/c/late-handoff-target';
const sourceKey='chatgpt-goal:'+source,targetKey='chatgpt-goal:'+target;
const worker=readFileSync('extension/service-worker.js','utf8');
const proofSource=worker.slice(worker.indexOf('function goalRecoveryProof('),worker.indexOf('async function reconcileStoppedGoalPreparation('));
const recoverySource=worker.slice(worker.indexOf('async function reconcileHandoffManuals('),worker.indexOf('// Recover only the old pre-navigation false block',worker.indexOf('async function reconcileHandoffManuals(')));
assert.ok(recoverySource.includes('async function reconcileAcceptedHandoffGoal('));
assert.ok(recoverySource.includes('async function reconcileWaitingGoalAnswer('));

async function fixture(cachedMarker:boolean) {
 const original:V={schema:1,id:'original-goal',url:source,originUrl:source,goal:'Complete the original synthetic objective',
  rules:'Preserve all verification criteria',phase:'waiting',startedAt:100,manualStartedAt:150,deadlineAt:100000,
  maxMinutes:60,maxContinuations:9,continuations:3,operation:null,expectedPromptKey:'/c/late-handoff-source|old',
  supplements:[{requestId:'old-clarification',userId:'old-user',userText:'Keep the earlier clarification',startedAt:150}],
  pauseRequested:false,stopRequested:false};
 const handoff:V={id:'late-transfer',goalId:original.id,sourceUrl:source,targetUrl:'https://chatgpt.com/',
  stage:'sending',prompt:'Exact transferred history',asFile:false};
 const first={userId:'accepted-first-user',userText:handoff.prompt,userSentAtMs:500,promptKey:'/c/late-handoff-target|first'};
 const manual={userId:'latest-manual-user',userText:'Preserve the newly sent clarification',userSentAtMs:800,promptKey:'/c/late-handoff-target|manual'};
 const baseline:V={ok:true,url:target,isReadOnly:false,historicalUserBound:true,...first,
  firstTurnMessageIds:[first.userId,'first-answer'],recoveryTimeline:[first,manual]};
 const native:V={ok:true,url:target,isLatest:true,isReadOnly:false,...manual,turnStatus:'in_progress',generating:true,
  hasError:false,assistantCompleted:false,assistantPhase:'final_answer',assistantKey:'latest-answer',goalResponse:'',goalRawExact:false,goalMarkerPending:false};
 const data:V={[sourceKey]:structuredClone(original),'chatgpt-handoff:7':handoff,
  'chatgpt-goal-composer:7':{id:original.id,phase:'bound',binding:{url:source}},
  ['chatgpt-goal-composer-binding:'+original.id]:{tabId:7,url:source}};
 const sends:V[]=[],storageCalls:(string|string[])[]=[];
 let time=300,route=source,operations=0,probes=0,onProbe:((n:number)=>void)|null=null;
 const storage={get:async(keys:string|string[])=>{
  assert.notEqual(keys,null,'recovery does not export all extension storage');storageCalls.push(typeof keys==='string'?keys:[...keys]);
  return structuredClone(Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(key=>[key,data[key]])));
 },set:async(values:V)=>Object.assign(data,structuredClone(values)),remove:async(key:string)=>{delete data[key];}};
 const tabs={get:async()=>({id:7,url:route}),query:async()=>[{id:7,url:route}],
  sendMessage:async(tabId:number,message:V)=>{sends.push({tabId,message:structuredClone(message)});return {ok:true};}};
 const chrome={runtime:{getManifest:()=>({version:'synthetic'})},storage:{local:storage,session:storage},tabs,
  scripting:{executeScript:async({args}:V)=>{onProbe?.(++probes);return [{result:structuredClone(args[3]?baseline:native)}];}}};
 const ctx=createContext({URL,console,chrome,Date:class extends Date{static now(){return time;}},
  handoffKey:(id:number)=>'chatgpt-handoff:'+id,inspectCompletedTurn:function(){}});
 for(const file of ['goal-policy','journal-store','request-receipts','goal-store','handoff-acceptance-proof'])
  runInContext(readFileSync('extension/'+file+'.js','utf8'),ctx);
 ctx.dependencies={storage,tabs,appendJournal:runInContext('appendJournal',ctx),now:()=>time,uuid:()=>`next-operation-${++operations}`};
 const store=runInContext('ChatGPTGoalStore.create(dependencies)',ctx);ctx.goalController=store;
 runInContext('async function latestRequestReceipt(tabId){return readRequestReceipt(tabId);}',ctx);
 runInContext(proofSource+recoverySource,ctx);
 const append=(event:V)=>{ctx.event=event;ctx.sender={id:7,url:route};return runInContext('appendJournal(event,sender)',ctx) as Promise<V>;};
 const request=async(requestId:string,startedAt:number,url:string,userId:string)=>{
  ctx.details={tabId:7,requestId,timeStamp:startedAt,documentUrl:url};
  const observed=await runInContext("journalRequest('request.started',details)",ctx);
  ctx.receipt={requestId,startedAt,url,submittedUserId:userId};
  await runInContext('rememberRequestReceipt(7,receipt)',ctx);
  if(observed.operationId){ctx.operationId=observed.operationId;await runInContext('bindRequestOperationReceipt(7,receipt.requestId,receipt.startedAt,operationId)',ctx);}
  return observed;
 };
 await append({kind:'handoff.navigating',operationId:handoff.id,goalId:original.id,sourceUrl:source,text:handoff.prompt});
 await store.handoffBegin({sourceUrl:source,handoffId:handoff.id,tabId:7});
 route='https://chatgpt.com/';time=490;
 await append({kind:'handoff.sending',operationId:handoff.id,sourceUrl:source,targetUrl:route});
 await append({kind:'send.authorized',operationId:handoff.id,sourceUrl:route,text:handoff.prompt});
 time=500;const firstRequest=await request('first-post',500,route,first.userId);
 assert.equal(firstRequest.operationId,handoff.id,'the consumed handoff grant owns its first POST');
 time=510;await append({kind:'send.dispatched',operationId:handoff.id,sourceUrl:route,text:handoff.prompt});
 time=600;
 const cached={url:target,tabId:7,completionKey:first.promptKey+'|cached-answer',promptKey:first.promptKey,
  userId:first.userId,response:cachedMarker?'GOAL_COMPLETE':'Earlier answer is complete',nativeVerified:true,rawExact:cachedMarker};
 assert.equal((await store.stageHandoffCompletion({sourceUrl:source,targetUrl:target,handoffId:handoff.id,...cached})).ok,true);
 route=target;time=800;
 const laterRequest=await request('manual-post',800,target,manual.userId);
 assert.equal(laterRequest.operationId,null,'a manual POST within 120 seconds cannot inherit the already consumed handoff grant');
 time=900;Object.assign(handoff,{stage:'sent',targetUrl:target,acceptance:{messageId:first.userId,targetUrl:target},
  sendReceipt:{operationId:handoff.id,submittedText:handoff.prompt,clickedAt:495}});
 data['chatgpt-handoff:7']=structuredClone(handoff);
 await append({kind:'handoff.sent',operationId:handoff.id,sourceUrl:source,targetUrl:target});
 time=1000;
 const confirm=()=>store.handoffConfirm({sourceUrl:source,targetUrl:target,handoffId:handoff.id,tabId:7,
  acceptedUserId:first.userId,deferEarlyCompletion:true});
 const run=()=>runInContext(`reconcileAcceptedHandoffGoal(7,'${target}')`,ctx) as Promise<V|undefined>;
 const waiting=()=>runInContext(`reconcileWaitingGoalAnswer(7,'${target}')`,ctx) as Promise<V|undefined>;
 const events=()=>Object.entries(data).filter(([name])=>name.startsWith('chatgpt-journal:event:')).map(([,event])=>event as V).sort((a,b)=>a.sequence-b.sequence);
 return {data,original,handoff,first,manual,native,sends,store,cached,confirm,run,waiting,append,request,events,storageCalls,
  onProbe:(hook:(n:number)=>void)=>{onProbe=hook;},setTime:(value:number)=>{time=value;},
  route:(value:string)=>{route=value;},ingress:()=>{ctx.ingressEvent={kind:'request.started',tabId:7,sourceUrl:target};runInContext('recordJournalIngress(ingressEvent,{id:7,url:ingressEvent.sourceUrl})',ctx);}};
}

for(const cachedMarker of [true,false]) {
 const h=await fixture(cachedMarker);await h.confirm();
 let goal=h.data[targetKey];
 assert.equal(h.data[sourceKey].phase,'moved');assert.equal(goal.phase,'waiting');
 assert.equal(goal.handoffEarlyCompletionDeferred,true);assert.equal(goal.earlyCompletion.completionKey,h.cached.completionKey);
 assert.equal(h.sends.length,0,'late transfer never dispatches from the stale cached first answer');
 await h.store.recoverTab({id:7,url:target});
 assert.equal(h.sends.length,0,'worker restart cannot replay a deferred old first answer');assert.equal(h.data[targetKey].phase,'waiting');
 assert.equal((await h.store.completion(h.cached)).ok,false,'cached native proof alone cannot consume deferred handoff completion');
 await h.run();goal=h.data[targetKey];
 assert.equal(goal.phase,'waiting');assert.equal(goal.handoffPending,false);assert.equal(goal.expectedPromptKey,h.manual.promptKey);
 assert.deepEqual(goal.supplements.map((s:V)=>s.userText),['Keep the earlier clarification',h.manual.userText]);
 for(const field of ['id','goal','rules','startedAt','deadlineAt','maxMinutes','maxContinuations','continuations'])
  assert.equal(goal[field],h.original[field],field+' survives late accepted transfer and manual adoption');
 assert.equal(goal.lastCompletionKey||'','');assert.equal(goal.earlyCompletion,null);assert.equal(h.sends.length,0,'Thinking manual response is never repeated or superseded');
 await h.confirm();await h.run();assert.equal(h.sends.length,0,'duplicate late confirmation does not resurrect cached completion');
 Object.assign(h.native,{turnStatus:'complete',generating:false,assistantCompleted:true,goalResponse:'Continue the original objective',goalRawExact:false});
 await h.waiting();goal=h.data[targetKey];assert.equal(goal.phase,'preparing');assert.equal(h.sends.length,1);
 assert.equal(h.sends[0].message.type,'CHATGPT_GOAL_DISPATCH');assert.ok(h.sends[0].message.text.includes(h.original.goal));
 assert.ok(h.sends[0].message.text.includes(h.manual.userText),'the one continuation contains the accepted latest clarification');
 assert.equal(h.events().filter(e=>e.kind==='goal.answer_continue').length,1);
 assert.equal(h.events().some(e=>e.kind==='goal.answer_complete'),false,'the stale cached marker never completed the Goal');
 await h.waiting();await h.run();assert.equal(h.sends.length,1,'the latest completed answer triggers exactly one continuation');
}
for(const failure of ['Stop','request-ingress']) {
 const h=await fixture(true);await h.confirm();
 if(failure==='Stop')await h.store.control({action:'stop',url:target,tabId:7,id:h.original.id});
 else h.onProbe(n=>{if(n===2)h.ingress();});
 await h.run();assert.equal(h.sends.length,0);
 assert.equal(h.data[targetKey].phase,failure==='Stop'?'stopped':'waiting');
 assert.equal(h.data[targetKey].handoffPending,true,'Stop or newer ingress cannot be replaced by cached handoff completion');
 assert.equal(h.events().some(e=>e.kind==='goal.answer_complete'||e.kind==='goal.answer_continue'),false);
}
console.log('Late handoff Goal replay: actual journal one-POST ownership, deferred cached marker/non-marker, real native/manual adoption, preserved objective/budget, Stop/ingress and exactly one latest-answer continuation passed.');
