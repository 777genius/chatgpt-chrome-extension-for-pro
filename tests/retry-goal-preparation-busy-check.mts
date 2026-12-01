import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
type V=Record<string,any>;
const url='https://chatgpt.com/c/retry-goal-busy',metaKey='chatgpt-journal:meta',goalKey='chatgpt-goal:'+url;
const tab={id:7,url},promptKey='/c/retry-goal-busy|failed-user';
const journal=readFileSync('extension/journal-store.js','utf8'),worker=readFileSync('extension/service-worker.js','utf8');
const listenerSource=worker.slice(worker.indexOf('chrome.runtime.onMessage.addListener'),worker.indexOf('chrome.tabs.onRemoved.addListener'));
async function fixture(){
  const data:V={},writes:V[]=[];let listener!:(message:V,sender:V,respond:(value:V)=>void)=>unknown,retryNotifications=0;
  const chrome={runtime:{getManifest:()=>({version:'fixture'}),onMessage:{addListener:(fn:typeof listener)=>{listener=fn;}}},
    storage:{local:{get:async(keys:string|string[])=>structuredClone(Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(key=>[key,data[key]]))),
      set:async(values:V)=>{writes.push(structuredClone(values));Object.assign(data,structuredClone(values));}}}};
  const ctx=createContext({URL,console,chrome,Date:class extends Date {static now(){return 10000;}},
    goalController:{retry:async()=>{retryNotifications++;}}});
  runInContext(journal,ctx);runInContext(listenerSource,ctx);
  const append=(event:V,owner=tab)=>{ctx.event=event;ctx.owner=owner;return runInContext('appendJournal(event,owner)',ctx) as Promise<V>;};
  await append({kind:'fixture.started',sourceUrl:url});
  data[metaKey].retryByChat['retry-goal-busy']={failures:[9000],recentErrors:[{at:9000,promptKey,attemptId:'9000'}],remainingRetries:2};
  const goal=(phase='preparing',status='reserved')=>{data[goalKey]={id:'stored-goal',url,goal:'Preserve private objective',phase,
    deadlineAt:100000,continuations:3,maxContinuations:9,pauseRequested:false,stopRequested:false,manualOverride:false,
    operation:{id:'stored-goal-operation',status,tabId:7}};};
  const event=(patch:V={}):V=>({kind:'retry.planned',sourceUrl:url,operationId:'new-retry',promptKey,attemptId:'9000',retryUserId:'failed-user',...patch});
  const log=(value:V)=>new Promise<V>(resolve=>listener({type:'CHATGPT_LOG_EVENT',event:value},{tab,frameId:0},resolve));
  return {data,writes,append,goal,event,log,get retryNotifications(){return retryNotifications;}};
}
async function refusal(h:Awaited<ReturnType<typeof fixture>>,event:V,code:string) {
  const before=JSON.stringify(h.data),writes=h.writes.length;
  await assert.rejects(()=>h.append(event),(error:V)=>{
    assert.equal(error.code,code);assert.equal(error.journalPolicy,true);
    if(code==='GOAL_PREPARATION_BUSY') {
      assert.equal(error.goalId,'stored-goal');assert.equal(error.goalOperationId,'stored-goal-operation');
      assert.equal(error.goalDeadlineAt,100000);
    } else {assert.equal(error.goalId,undefined);assert.equal(error.goalOperationId,undefined);}
    return true;
  });
  assert.equal(h.writes.length,writes,'a refused plan must perform no storage writes');
  assert.equal(JSON.stringify(h.data),before,'journal, retry budget, active claims and Goal remain unchanged');
}
for(const phase of ['preparing','blocked']) {
  const h=await fixture();h.goal(phase);
  await refusal(h,h.event(),'GOAL_PREPARATION_BUSY');
  assert.equal(h.data[metaKey].retryPreparingByChat[url],undefined);
  assert.equal(h.data[metaKey].active[7],undefined);
  await assert.rejects(()=>h.append(h.event({kind:'send.authorized'})),'the refusal never authorizes a click');
  delete h.data[goalKey];assert.equal((await h.append(h.event())).ok,true,'the same unadmitted operation may use the ordinary planner after Goal retirement');
  const preparations:V=h.data[metaKey].retryPreparingByChat;
  assert.equal(preparations[url].operationId,'new-retry');
  assert.equal(h.data[metaKey].active[7],undefined,'planning alone still creates no click grant');
}
for(const scenario of ['intent','clicked','sending','stopped','pause-requested','stop-requested','manual-override','manual-pending','handoff','expired','missing-deadline','send-intent']) {
  const h=await fixture();h.goal();const event=h.event();
  if(scenario==='intent'||scenario==='clicked')h.data[goalKey].operation.status=scenario;
  if(scenario==='sending'||scenario==='stopped')h.data[goalKey].phase=scenario;
  if(scenario==='pause-requested')h.data[goalKey].pauseRequested=true;
  if(scenario==='stop-requested')h.data[goalKey].stopRequested=true;
  if(scenario==='manual-override')h.data[goalKey].manualOverride=true;
  if(scenario==='manual-pending')h.data[goalKey].manualPending={requestId:'later-request'};
  if(scenario==='handoff')h.data[goalKey].handoffPending=true;
  if(scenario==='expired')h.data[goalKey].deadlineAt=9999;
  if(scenario==='missing-deadline')delete h.data[goalKey].deadlineAt;
  if(scenario==='send-intent')event.kind='retry.send_intent';
  await refusal(h,event,'RETRY_DUPLICATE');
}
for(const scenario of ['planned','own-consumed','own-released','draft-claim','orphan-claim','active-same-tab','active-peer','legacy-active-peer','consumed-turn','unknown-turn']) {
  const h=await fixture(),event=h.event();
  if(scenario==='planned')await h.append(event);
  if(scenario==='own-consumed')h.data[metaKey].retryConsumedOperations[event.operationId]=1;
  if(scenario==='own-released')h.data[metaKey].retryReleasedOperations[event.operationId]=1;
  if(scenario==='draft-claim')h.data[metaKey].retryDraftClaims[event.operationId]=1;
  if(scenario==='orphan-claim')h.data[metaKey].retrySendClaims.orphan={operationId:event.operationId,sourceUrl:url,phase:'reserved'};
  if(scenario==='active-same-tab')h.data[metaKey].active[7]={operationId:'active-other',chatUrl:'https://chatgpt.com/c/other'};
  if(scenario==='active-peer')h.data[metaKey].active[8]={operationId:'active-other',chatUrl:url,consumed:true};
  if(scenario==='legacy-active-peer'){h.data[metaKey].active[8]={operationId:'active-other',consumed:true};h.data[metaKey].tabs[8]={id:8,url};}
  if(scenario==='consumed-turn'||scenario==='unknown-turn') {
    const prior=h.event({operationId:'prior-retry'});
    await h.append(prior);await h.append({...prior,kind:'retry.send_intent'});await h.append({...prior,kind:'send.authorized'});
    await h.append({...prior,kind:scenario==='consumed-turn'?'retry.confirmed':'retry.failed',clicked:true});
  }
  h.goal('blocked');await refusal(h,event,'RETRY_DUPLICATE');
}
{
  const h=await fixture(),prior=h.event({operationId:'prior-retry',retryUserId:'earlier-user'});
  await h.append(prior);await h.append({...prior,kind:'retry.send_intent'});await h.append({...prior,kind:'send.authorized'});
  await h.append({...prior,kind:'retry.confirmed'});h.goal();
  await refusal(h,h.event(),'GOAL_PREPARATION_BUSY');
}
{
  const h=await fixture();h.goal();const before=JSON.stringify(h.data),writes=h.writes.length;
  const result=await h.log(h.event({goalId:'forged-goal',goalOperationId:'forged-operation'}));
  assert.equal(result.ok,false);assert.equal(result.errorCode,'GOAL_PREPARATION_BUSY');
  assert.equal(result.goalId,'stored-goal');assert.equal(result.goalOperationId,'stored-goal-operation');
  assert.equal(result.goalDeadlineAt,100000);
  assert.equal(result.duplicate,undefined);assert.equal(h.retryNotifications,0,'a refused plan cannot mutate Goal retry state');
  assert.equal(JSON.stringify(result).includes('Preserve private objective'),false,'only allowlisted refusal identities leave the worker');
  assert.equal(h.writes.length,writes);assert.equal(JSON.stringify(h.data),before);
  h.data[goalKey].operation.status='intent';const generic=await h.log(h.event());
  assert.equal(generic.duplicate,true);assert.equal(generic.errorCode,undefined);assert.equal(generic.goalId,undefined);assert.equal(generic.goalOperationId,undefined);
}
console.log('Retry/Goal busy: only a positively unadmitted plan gets stable Goal identities; claimed, consumed and unknown outcomes remain duplicate-fenced with zero refusal writes or grants.');
