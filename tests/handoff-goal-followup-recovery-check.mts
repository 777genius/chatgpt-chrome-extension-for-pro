import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
type V=Record<string,any>;
const url='https://chatgpt.com/c/transferred-followup',source='https://chatgpt.com/c/old-followup',prefix='/c/transferred-followup|';
const worker=readFileSync('extension/service-worker.js','utf8');
const begin=worker.indexOf('async function reconcileHandoffManuals('),end=worker.indexOf('async function reconcileAcceptedHandoffGoal(',begin);
async function fixture() {
 const goal:V={schema:1,id:'same-goal',url,goal:'Original objective',rules:'Original criteria',phase:'waiting',startedAt:100,manualStartedAt:100,
  deadlineAt:100000,maxMinutes:1440,maxContinuations:30,continuations:3,handoffPending:true,handoffId:'transfer',handoffTabId:7,
  handoffAcceptedUserId:'accepted-user',expectedPromptKey:null,supplements:[{userId:'old-user',requestId:'old-request',userText:'Keep old clarification',startedAt:100}]};
 const handoff:V={id:'transfer',goalId:goal.id,stage:'sent',sourceUrl:source,targetUrl:url,prompt:'Exact transferred history',
  acceptance:{messageId:'accepted-user'},sendReceipt:{operationId:'transfer',submittedText:'Exact transferred history',clickedAt:500}};
 const first={userId:'accepted-user',userText:handoff.prompt,userSentAtMs:500,promptKey:prefix+'first'};
 const manual={userId:'manual-user',userText:'Keep new clarification',userSentAtMs:1000,promptKey:prefix+'manual'};
 const baseline:V={ok:true,url,isReadOnly:false,historicalUserBound:true,...first,firstTurnMessageIds:['accepted-user'],recoveryTimeline:[first,manual]};
 const native:V={ok:true,url,isReadOnly:false,isLatest:true,...manual,turnStatus:'in_progress',generating:true,hasError:false};
 const receipt:V={tabId:7,requestId:'manual-request',startedAt:1000,submittedUserId:'manual-user',url};
 const journal:V[]=[{kind:'handoff.navigating',operationId:'transfer',goalId:goal.id,sourceUrl:source,tabId:7},
  {kind:'handoff.sending',operationId:'transfer',sourceUrl:source,targetUrl:'https://chatgpt.com/',tabId:7},
  {kind:'send.authorized',operationId:'transfer',sourceUrl:'https://chatgpt.com/',tabId:7,text:handoff.prompt,recordedAt:490},
  {kind:'request.started',operationId:'transfer',sourceUrl:'https://chatgpt.com/',tabId:7,requestId:'first-request',eventAt:500},
  {kind:'send.dispatched',operationId:'transfer',sourceUrl:'https://chatgpt.com/',tabId:7,text:handoff.prompt},
  {kind:'handoff.sent',operationId:'transfer',sourceUrl:source,targetUrl:url,tabId:7},
  {kind:'request.started',sourceUrl:url,tabId:7,requestId:'manual-request',eventAt:1000}].map((e,i)=>({...e,sequence:i+1}));
 const data:V={['chatgpt-goal:'+url]:goal,'handoff:7':handoff},sends:V[]=[],events:V[]=[];
 let currentReceipt:V=receipt,route=url,valid=true,probes=0,onProbe:((n:number)=>void)|null=null;
 const storage={get:async(input:string|string[])=>structuredClone(Object.fromEntries((Array.isArray(input)?input:[input]).map(key=>[key,
  key==='chatgpt-journal:meta'?{sequence:journal.length,startedAt:1,active:{}}:
  key.startsWith('chatgpt-journal:event:')?journal.find(e=>e.sequence===Number(key.slice('chatgpt-journal:event:'.length))):data[key]]))),
  set:async(changes:V)=>Object.assign(data,structuredClone(changes))};
 const ctx=createContext({URL,Date:class extends Date{static now(){return 2000;}},console,
  handoffKey:(id:number)=>'handoff:'+id,journalIngressSnapshot:()=>({}),goalRecoveryProof:()=>()=>valid,
  inspectCompletedTurn:function(){},readRequestReceipt:async()=>structuredClone(receipt),latestRequestReceipt:async()=>structuredClone(currentReceipt),
  reconcileWaitingGoalAnswer:async()=>({ok:true,pending:true,canRetry:true}),
  chrome:{storage:{local:storage},tabs:{get:async()=>({url:route})},scripting:{executeScript:async({args}:V)=>{
   onProbe?.(++probes);return [{result:structuredClone(args[3]?baseline:native)}];}}}});
 for(const name of ['goal-policy','goal-store','handoff-acceptance-proof'])runInContext(readFileSync('extension/'+name+'.js','utf8'),ctx);
 const store=ctx.ChatGPTGoalStore.create({storage,now:()=>2000,uuid:()=> 'next-op',appendJournal:async(e:V,_sender:V,options?:V)=>{
  events.push(e);const cas=options?.goalCAS;if(cas){assert.deepEqual(data['chatgpt-goal:'+cas.url],cas.expected);await storage.set({['chatgpt-goal:'+cas.url]:cas.next});}return {ok:true};},
  tabs:{get:async()=>({url:route}),sendMessage:async(_tab:number,message:V)=>{sends.push(message);return {ok:true};}}});
 ctx.goalController=store;runInContext(worker.slice(begin,end),ctx);ctx.goal=goal;ctx.handoff=handoff;
 return {goal,handoff,baseline,native,receipt,journal,data,sends,events,store,
  run:()=>runInContext(`reconcileHandoffManuals(7,'${url}',goal,handoff)`,ctx),
  onProbe:(fn:(n:number)=>void)=>{onProbe=fn;},route:(value:string)=>{route=value;},invalidate:()=>{valid=false;},
  latestReceipt:(value:V)=>{currentReceipt=value;}};
}
for(const observed of [false,true]) {
 const h=await fixture();if(observed){h.handoff.observedAcceptance={kind:'request-native',operationId:'transfer',requestId:'first-request',startedAt:500,
  submittedUserId:'accepted-user',submittedText:h.handoff.prompt};delete h.handoff.sendReceipt;}
 const old=structuredClone(h.goal);assert.equal((await h.run())?.ok,true);
 const g=h.data['chatgpt-goal:'+url];assert.equal(g.handoffPending,false);assert.equal(g.expectedPromptKey,prefix+'manual');
 assert.deepEqual(g.supplements.map((s:V)=>s.userText),['Keep old clarification','Keep new clarification']);
 for(const key of ['id','goal','rules','startedAt','deadlineAt','maxMinutes','maxContinuations','continuations'])assert.equal(g[key],old[key]);
 assert.equal(h.sends.length,0,'an already running manual response is never repeated');
 await h.store.completion({url,tabId:7,promptKey:prefix+'manual',completionKey:prefix+'manual|answer',userId:'manual-user',
  response:'GOAL_COMPLETE',nativeVerified:true,rawExact:true,verifiedQueuedResumeFence:g.queuedResumeFence});
 assert.equal(h.data['chatgpt-goal:'+url].phase,'completed','the later verified answer completes the original Goal');
 assert.equal(h.sends.length,0,'a completed Goal does not send a continuation');
}
for(const failure of ['Stop','Pause','pending','wrong-user','wrong-history','duplicate-user','automatic','receipt','newer-request','route','proof','state-race','journal-race']) {
 const h=await fixture();
 if(failure==='Stop')h.goal.stopRequested=true;if(failure==='Pause')h.goal.pauseRequested=true;
 if(failure==='pending')h.goal.manualPending={text:'Unsent work'};
 if(failure==='wrong-user')h.baseline.userId='wrong';if(failure==='wrong-history')h.baseline.userText='Different history';
 if(failure==='duplicate-user')h.baseline.recoveryTimeline.push({...h.baseline.recoveryTimeline.at(-1)});
 if(failure==='automatic')h.journal.at(-1)!.operationId='retry';
 if(failure==='receipt')h.receipt.submittedUserId='wrong';if(failure==='newer-request')h.latestReceipt({...h.receipt,requestId:'newer'});
 if(failure==='route')h.route('https://chatgpt.com/c/other');if(failure==='proof')h.invalidate();
 if(failure==='state-race')h.onProbe(n=>{if(n===3)h.data['chatgpt-goal:'+url]={...h.goal,stopRequested:true};});
 if(failure==='journal-race')h.onProbe(n=>{if(n===3)h.journal.push({kind:'request.started',tabId:7,sourceUrl:url,requestId:'later',eventAt:2000,sequence:h.journal.length+1});});
 await h.run();assert.equal(h.data['chatgpt-goal:'+url].handoffPending,true,failure);assert.equal(h.sends.length,0,failure);
 assert.equal(h.events.some(e=>e.kind==='goal.manual_timeline_observed'),false,failure);
}
console.log('Accepted handoff: late Goal binding preserves original limits and both clarifications, observes ongoing manual work and accepts its verified completion; unknown/Stop/Pause/identity/race fences hold.');
