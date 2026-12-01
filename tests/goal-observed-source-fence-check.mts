import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
type V=Record<string,any>;
const url='https://chatgpt.com/c/observed-source-fence',foreign='https://chatgpt.com/c/foreign-source';
const metaKey='chatgpt-journal:meta',goalKey='chatgpt-goal:'+url,eventKey='chatgpt-journal:event:000000000001';
const prompt='/c/observed-source-fence|manual',worker=readFileSync('extension/service-worker.js','utf8');
const start=worker.indexOf('async function reconcileWaitingGoalAnswer('),end=worker.indexOf('async function reconcileCompletedSourceHandoff(',start);
assert.ok(start>0&&end>start);
async function fixture(sourceUrl:string,observedTabUrl:string|undefined=url,anchorPatch:V={}){
  const anchor={schema:1,sequence:1,kind:'request.started',tabId:7,sourceUrl,observedTabUrl,requestId:'manual-request',eventAt:500,...anchorPatch};
  const fence={requestSequence:1,requestId:'manual-request',startedAt:500,userId:'manual-user'};
  const data:V={[eventKey]:anchor,[metaKey]:{sequence:1,startedAt:100,retrySchema:1,handoffSourceClaimSchema:1,retrySendClaimSchema:2,
    retryDraftSchema:1,active:{},tabs:{7:{id:7,url}},requests:{},retryByChat:{},retryDraftByChat:{},retryDraftClaims:{},
    retrySendClaims:{},retryConsumedOperations:{},retryReleasedOperations:{},retryPreparingByChat:{},handoffSourceClaims:{},handoffNavigationClaims:{}}};
  data[goalKey]={schema:1,id:'goal',url,goal:'Preserve original goal',rules:'Preserve criteria',phase:'waiting',reason:'',
    startedAt:100,manualStartedAt:100,deadlineAt:100000,maxContinuations:9,maxMinutes:1440,continuations:2,
    expectedPromptKey:'/c/observed-source-fence|baseline',lastCompletionKey:'',operation:null,supplements:[],
    pauseRequested:false,stopRequested:false,manualPending:null,manualOverride:false,handoffPending:false};
  const original=structuredClone(data[goalKey]),messages:V[]=[],writes:V[]=[];
  const native={ok:true,url,isLatest:true,isReadOnly:false,generating:false,hasError:false,turnStatus:'complete',assistantCompleted:true,
    assistantPhase:'final_answer',assistantKey:'assistant-answer',promptKey:prompt,userId:'manual-user',userText:'New sent clarification',
    userSentAtMs:500,goalResponse:'Work remains',goalRawExact:false};
  const storage={get:async(keys:string|string[])=>structuredClone(Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(key=>[key,data[key]]))),
    set:async(value:V)=>{writes.push(structuredClone(value));Object.assign(data,structuredClone(value));}};
  const tabs={get:async()=>({id:7,url}),sendMessage:async(_id:number,message:V)=>{messages.push(structuredClone(message));return {ok:true};}};
  const ctx=createContext({URL,console,Date:class extends Date{static now(){return 1000;}},
    inspectCompletedTurn:()=>{},latestRequestReceipt:async()=>({requestId:fence.requestId,startedAt:fence.startedAt,submittedUserId:fence.userId,url}),
    chrome:{runtime:{getManifest:()=>({version:'fixture'})},storage:{local:storage},tabs,
      scripting:{executeScript:async()=>[{result:structuredClone(native)}]}}});
  for(const name of ['goal-policy','goal-store','journal-store'])runInContext(readFileSync('extension/'+name+'.js','utf8'),ctx);
  const append=(event:V)=>{ctx.event=event;return runInContext('appendJournal(event,{id:7,url:event.sourceUrl})',ctx) as Promise<V>;};
  const store=runInContext('ChatGPTGoalStore.create({storage:chrome.storage.local,tabs:chrome.tabs,appendJournal,uuid:()=>"continuation-op",now:()=>1000})',ctx);
  ctx.goalController=store;runInContext(worker.slice(start,end),ctx);
  const supplement={userId:native.userId,userText:native.userText,userSentAtMs:500,promptKey:prompt,tabId:7,requestId:fence.requestId,startedAt:500};
  assert.equal((await store.adoptObservedManuals({url,tabId:7,expectedRecord:original,supplements:[supplement],latest:native,
    nativeVerified:true,proofStillCurrent:()=>true,queuedResumeFence:fence})).ok,true);
  return {data,original,fence,native,messages,writes,store,append,
    reconcile:()=>runInContext(`reconcileWaitingGoalAnswer(7,'${url}')`,ctx),
    completion:()=>store.completion({url,tabId:7,completionKey:prompt+'|assistant-answer',promptKey:prompt,userId:native.userId,
      response:native.goalResponse,rawExact:false,nativeVerified:true,verifiedQueuedResumeFence:fence})};
}
for(const source of [url,'','https://chatgpt.com/']) {
  const h=await fixture(source);
  assert.deepEqual(h.data[goalKey].queuedResumeFence,h.fence);
  assert.equal((await h.reconcile()).ok,true,'the actual waiting reader accepts the exact observed-source anchor');
  assert.equal(h.messages.length,1);assert.equal(h.messages[0].type,'CHATGPT_GOAL_DISPATCH');
  const record=h.data[goalKey],operation=record.operation;
  for(const name of ['goal','rules','startedAt','deadlineAt','maxContinuations','maxMinutes','continuations'])assert.equal(record[name],h.original[name]);
  assert.equal((await h.store.intent({url,tabId:7,id:record.id,operationId:operation.id,text:operation.text,baselineKey:prompt})).ok,true);
  assert.equal((await h.store.authorize({url,tabId:7,id:record.id,operationId:operation.id,text:operation.text})).ok,true);
  assert.equal((await h.append({kind:'send.authorized',sourceUrl:url,operationId:operation.id})).ok,true,
    'actual journal admission and authorization accept the same narrowly bound anchor');
  assert.equal(h.data[metaKey].active[7].consumed,true);
  await assert.rejects(()=>h.append({kind:'send.authorized',sourceUrl:url,operationId:operation.id}),'the protected grant remains one-use');
  await h.reconcile();assert.equal(h.messages.length,1,'reconciliation cannot dispatch the same completion twice');
}
for(const [source,observed,patch] of [
  [foreign,url,{}],['https://unrelated.invalid/',url,{}],['','',{}],['https://chatgpt.com/',foreign,{}],
  ['',url,{tabId:8}],['',url,{requestId:'different-request'}],['',url,{eventAt:501}]
] as [string,string,V][]) {
  const h=await fixture(source,observed,patch),before=JSON.stringify(h.data),writes=h.writes.length;
  await h.reconcile();assert.equal(h.messages.length,0,'unknown/foreign or mismatched anchors cannot release waiting recovery');
  assert.equal((await h.completion()).ok,false,'direct completion cannot bypass the actual journal CAS verifier');
  assert.equal(JSON.stringify(h.data),before);assert.equal(h.writes.length,writes);
  const old=h.data[goalKey];h.data[goalKey]={...old,phase:'sending',operation:{id:'refused-op',tabId:7,status:'intent',queuedResumeFence:h.fence}};
  // The actual completion CAS already rejected another owner above. A later
  // moved reservation may legitimately infer its original anchor tab.
  if(patch.tabId===undefined)await assert.rejects(()=>h.append({kind:'goal.send_intent',sourceUrl:url,goalId:'goal',operationId:'refused-op',queuedResumeFence:h.fence}),
    (error:V)=>error.code==='GOAL_FENCE_CHANGED');
  assert.equal(h.data[metaKey].active[7],undefined);
  h.data[metaKey].active[7]={kind:'goal.send_intent',goalId:'goal',operationId:'refused-op',chatUrl:url,queuedResumeFence:h.fence,anchorTabId:7};
  await assert.rejects(()=>h.append({kind:'send.authorized',sourceUrl:url,operationId:'refused-op'}),
    (error:V)=>error.code==='GOAL_FENCE_CHANGED');
  assert.notEqual(h.data[metaKey].active[7].consumed,true);
}
{
  const h=await fixture('');await h.reconcile();const record=h.data[goalKey],operation=record.operation;
  await h.store.intent({url,tabId:7,id:record.id,operationId:operation.id,text:operation.text,baselineKey:prompt});
  await h.append({kind:'request.started',sourceUrl:url,requestId:'later-request',eventAt:600});
  await assert.rejects(()=>h.append({kind:'send.authorized',sourceUrl:url,operationId:operation.id}),
    (error:V)=>error.code==='GOAL_FENCE_CHANGED','observed-source support never weakens the later-request fence');
  assert.notEqual(h.data[metaKey].active[7].consumed,true);
}
console.log('Observed request-source fence: exact blank/root source plus observed chat reaches actual completion CAS and one-use grant; foreign, unknown, mismatched and newer requests remain refused.');
