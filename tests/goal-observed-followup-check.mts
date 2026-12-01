import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
const url='https://chatgpt.com/c/observed-followup',key='chatgpt-goal:'+url;
const worker=readFileSync('extension/service-worker.js','utf8');
const journal=readFileSync('extension/journal-store.js','utf8');
const journalRequest=journal.slice(journal.indexOf('function journalRequest('),journal.indexOf('let journalReadInFlight='));
const helper=worker.slice(worker.indexOf('const goalRequestObservations='),worker.indexOf('chrome.runtime.onMessage.addListener',worker.indexOf('const goalRequestObservations=')));
async function fixture(phase='waiting') {
 const now=Date.now(),data:any={},events:any[]=[],messages:any[]=[];
 const receipt:any={requestId:'manual-request',startedAt:now,url,submittedUserId:'submitted-user'};
 const native:any={ok:true,url,isLatest:true,isReadOnly:false,userId:'submitted-user',userText:'User follow-up',userSentAtMs:now,
  promptKey:'/c/observed-followup|new',turnStatus:'in_progress',generating:true,hasError:false,assistantCompleted:false};
 let changed=false;
 const context=createContext({URL,Date,console,inspectCompletedTurn(){},latestRequestReceipt:async()=>structuredClone(receipt),
  chrome:{tabs:{get:async()=>{if(changed)data[key].id='replacement';return {id:7,url};}},scripting:{executeScript:async()=>[{result:structuredClone(native)}]}}});
 for(const file of ['goal-policy.js','goal-store.js'])runInContext(readFileSync('extension/'+file,'utf8'),context);
 const storage={get:async(k:string)=>{const value=structuredClone(data[k]);if(changed&&data[key])data[key].id='replacement';return {[k]:value};},set:async(v:any)=>Object.assign(data,structuredClone(v))};
 const store=context.ChatGPTGoalStore.create({storage,uuid:()=> 'continuation-op',tabs:{get:async()=>({id:7,url}),sendMessage:async(_id:number,m:any)=>{messages.push(m);return {ok:true};}},appendJournal:async(e:any)=>{events.push(e);return {ok:true};}});context.goalController=store;
 data[key]={schema:1,id:'original',url,originUrl:url,goal:'Immutable objective',rules:'',phase,continuations:2,maxContinuations:30,maxMinutes:1440,startedAt:now-10000,manualStartedAt:now-10000,deadlineAt:now+3600000,expectedPromptKey:'/c/observed-followup|old',operation:null};
 runInContext(helper,context);
 context.appendJournal=async(event:any)=>({ok:true,sequence:1,sourceUrl:event.sourceUrl});
 runInContext(journalRequest,context);
 const event:any={sourceUrl:url,kind:'request.started',tabId:7,sequence:1,requestId:receipt.requestId,eventAt:receipt.startedAt},submission:any={userId:'submitted-user',userText:'User follow-up'};
 return {data,events,messages,native,receipt,event,submission,store,observe:(event:any,request:any,submission:any)=>context.observeSubmittedGoalRequest(7,event,request,submission),journalRequest:()=>context.journalRequest('request.started',{tabId:7,requestId:receipt.requestId,timeStamp:receipt.startedAt,documentUrl:url}),changed:()=>{changed=true;},stage:()=>context.stageObservedGoalFollowup(7,event,receipt,submission),bind:()=>context.bindNativeManualSupplement(7,url)};
}
for(const phase of ['waiting','paused']) {
 const f=await fixture(phase),old=structuredClone(f.data[key]);await f.stage();await f.bind();
 assert.equal(f.data[key].supplements.length,1);assert.equal(f.messages.length,0);
 assert.equal(f.data[key].phase,phase);
 for(const k of ['id','goal','deadlineAt','continuations','maxContinuations'])assert.equal(f.data[key][k],old[k]);
 await f.stage();await f.bind();assert.equal(f.data[key].supplements.length,1);
 Object.assign(f.native,{turnStatus:'complete',generating:false,assistantCompleted:true,assistantPhase:'final_answer',assistantKey:'answer',goalResponse:'Still working',goalRawExact:false});
 await f.store.completion({url,tabId:7,completionKey:f.native.promptKey+'|answer',promptKey:f.native.promptKey,userId:f.native.userId,response:'Still working',rawExact:false,nativeVerified:true});
 assert.equal(f.messages.length,phase==='waiting'?1:0);
 if(phase==='waiting')assert.match(f.messages[0].text,/User follow-up/);
}
for(const mode of ['no-goal','stopped','blocked','operation','request-operation','event-operation','wrong-request','replacement','wrong-user','wrong-text']) {
 const f=await fixture();
 if(mode==='no-goal')delete f.data[key];
 if(['stopped','blocked'].includes(mode))f.data[key].phase=mode;
 if(mode==='operation')f.data[key].operation={id:'unknown',status:'clicked'};
 if(mode==='request-operation')f.receipt.submittedUserId='other';
 if(mode==='event-operation')f.event.operationId='automatic';
 if(mode==='wrong-request')f.receipt.startedAt=NaN;
 if(mode==='replacement')f.changed();
 if(mode==='wrong-user')f.native.userId='other-user';
 if(mode==='wrong-text')f.native.userText='other text';
 await f.stage();await f.bind();assert.equal(f.data[key]?.supplements,undefined,mode);assert.equal(f.messages.length,0,mode);
}
console.log('Observed Goal follow-up: missed UI send, native identity/text binding, immutable limits, paused/stop/unknown/Goal-replacement fences and one continuation passed.');

{
 const f=await fixture();
 let release!:(value:any)=>void;
 const first=new Promise(resolve=>{release=resolve;});
 const nextRequest={...f.receipt,requestId:'second-request',startedAt:f.receipt.startedAt+100,submittedUserId:'second-user'};
 const nextEvent={...f.event,sequence:2,requestId:nextRequest.requestId,eventAt:nextRequest.startedAt};
 const one=f.observe(first,structuredClone(f.receipt),structuredClone(f.submission));
 const two=f.observe(Promise.resolve(nextEvent),nextRequest,{userId:'second-user',userText:'Second clarification'});
 release(f.event);await one;await two;
 const queued=f.data[key].manualPendingQueue||[];
 const captured=[...(f.data[key].supplements||[]),...queued];
 assert.deepEqual(captured.map((x:any)=>x.requestId),['manual-request','second-request'],'both quick clarifications survive newer request receipts in ingress order');
 assert.equal(f.data[key].goal,'Immutable objective');assert.equal(f.messages.length,0);
}

// Use the real journalRequest adapter, rather than a fabricated enriched event.
{
 const f=await fixture();const event=await f.journalRequest();
 assert.equal(event.kind,'request.started');assert.equal(event.tabId,7);
 await f.observe(Promise.resolve(event),f.receipt,f.submission);await f.bind();
 assert.equal(f.data[key].supplements?.length,1);assert.equal(f.data[key].supplements[0].requestId,f.receipt.requestId);
 assert.equal(f.messages.length,0);
}
