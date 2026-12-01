import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
type V=Record<string,any>;
const url='https://chatgpt.com/c/queued-unknown-goal',key='chatgpt-goal:'+url,prefix='/c/queued-unknown-goal|',metaKey='chatgpt-journal:meta';
const policy=readFileSync('extension/goal-policy.js','utf8'),source=readFileSync('extension/goal-store.js','utf8');
function gate(){let enter!:()=>void,release!:()=>void;const entered=new Promise<void>(resolve=>{enter=resolve;});
  const waiting=new Promise<void>(resolve=>{release=resolve;});return {entered,release,wait:async()=>{enter();await waiting;}};}
function fixture(status='intent') {
  const original:V={schema:1,id:'original-goal',url,goal:'Preserve exact original objective',rules:'Preserve criteria',phase:'blocked',
    reason:'Previous send is unconfirmed after restart',startedAt:100,manualStartedAt:200,deadlineAt:100000,maxContinuations:9,maxMinutes:1440,
    continuations:2,expectedPromptKey:prefix+'baseline',lastCompletionKey:prefix+'baseline|answer',resumeRequested:false,
    stopRequested:false,pauseRequested:false,manualPending:null,manualOverride:false,
    supplements:[{userId:'prior-user',requestId:'prior-request',userText:'Keep earlier clarification',startedAt:200}],
    lastConfirmedOperation:{id:'baseline-operation',tabId:7},
    operation:{id:'unknown-operation',tabId:7,status,kind:'continuation',text:'Exact authorized text',createdAt:300,baselineKey:prefix+'baseline'}};
  const grant={kind:'goal.send_intent',goalId:original.id,operationId:original.operation.id,chatUrl:url,consumed:true};
  const data:V={[key]:structuredClone(original),[metaKey]:{active:{7:structuredClone(grant)}}},events:V[]=[],messages:V[]=[];
  let writes=0,ids=0,time=1000,valid=true,readHook:(()=>Promise<void>)|null=null,eventHook:((event:V)=>Promise<void>)|null=null;
  const storage={get:async(name:string)=>{const value=structuredClone(data[name]);await readHook?.();return {[name]:value};},
    set:async(value:V)=>{writes++;Object.assign(data,structuredClone(value));}};
  const tabs={get:async()=>({id:7,url}),query:async()=>[{id:7,url}],sendMessage:async(_id:number,message:V)=>{messages.push(message);return {ok:true,idle:true};}};
  const appendJournal=async(event:V)=>{events.push(structuredClone(event));await eventHook?.(event);return {ok:true};};
  const ctx=createContext({URL});runInContext(policy,ctx);runInContext(source,ctx);
  const fresh=()=>ctx.ChatGPTGoalStore.create({storage,tabs,appendJournal,now:()=>time,uuid:()=>`unexpected-new-operation-${++ids}`});
  const store=fresh();
  const resume=(coordinator=store,id=original.id)=>coordinator.control({action:'resume',url,tabId:7,id});
  const clearArgs=():V=>({url,tabId:7,expectedRecord:structuredClone(data[key]),operationId:data[key].operation.id,
    nativeVerified:true,noGrantVerified:true,proofStillCurrent:()=>valid,supplements:[],
    latest:{userId:'baseline-user',promptKey:prefix+'baseline',userText:'Previously accepted baseline',userSentAtMs:250}});
  return {data,events,messages,original,grant,store,fresh,resume,clearArgs,get writes(){return writes;},get ids(){return ids;},
    clock:(value:number)=>{time=value;},invalidate:()=>{valid=false;},onRead:(hook:typeof readHook)=>{readHook=hook;},onEvent:(hook:typeof eventHook)=>{eventHook=hook;}};
}
function limitsPreserved(actual:V,original:V){for(const name of ['id','goal','rules','startedAt','deadlineAt','maxMinutes','maxContinuations','continuations'])assert.equal(actual[name],original[name],name);}

// A failed suffix proof is visible after restart, cannot change the saved
// operation or grant, and cannot overwrite a later explicit control action.
{
  const h=fixture();await h.resume();const before=structuredClone(h.data[key]),events=h.events.length;
  assert.equal((await h.store.recordJournalRecoveryFailure({url,tabId:7,expectedRecord:before,errorCode:'GOAL_JOURNAL_EVENT'})).ok,true);
  const {recoveryJournalFailure,...unchanged}=h.data[key];
  assert.equal(recoveryJournalFailure.code,'GOAL_JOURNAL_EVENT');assert.deepEqual(unchanged,before);
  assert.equal((await h.fresh().get(url)).recoveryJournalFailure.code,'GOAL_JOURNAL_EVENT');
  assert.deepEqual(h.data[metaKey].active[7],h.grant);assert.equal(h.events.length,events);assert.equal(h.messages.length,0);
  const current=structuredClone(h.data[key]),writes=h.writes;
  assert.equal((await h.store.recordJournalRecoveryFailure({url,tabId:7,expectedRecord:current,errorCode:'GOAL_JOURNAL_EVENT'})).ok,true);
  assert.equal(h.writes,writes,'repeated failure does not rewrite the diagnostic');
  await h.store.control({action:'stop',url,tabId:7,id:h.original.id});
  const stopped=structuredClone(h.data[key]);
  assert.equal((await h.store.recordJournalRecoveryFailure({url,tabId:7,expectedRecord:current,errorCode:'GOAL_JOURNAL_EVENT'})).ok,false);
  assert.deepEqual(h.data[key],stopped,'stale diagnostic cannot overwrite explicit Stop');
  assert.equal((await h.store.get(url)).recoveryJournalFailure,undefined);
  assert.equal(h.messages.length,0);
}

// Queueing is only a persisted request for observation. Even a consumed
// journal grant remains exactly consumed; it cannot be released by Resume.
for(const status of ['intent','reserved','clicked']) {
  const h=fixture(status),before=structuredClone(h.data[key]);
  assert.equal((await h.resume()).ok,true);
  assert.deepEqual(h.data[key],{...before,resumeRequested:true});assert.equal(h.messages.length,0);assert.equal(h.ids,0);
  assert.deepEqual(h.data[metaKey].active[7],h.grant);
  assert.deepEqual(h.events.map(event=>event.kind),['goal.resume_queued']);
  assert.equal(h.events[0].operationId,before.operation.id);
  const queued=structuredClone(h.data[key]),writes=h.writes;
  await h.resume(h.fresh());
  assert.deepEqual(h.data[key],queued,'a queued Resume survives coordinator restart without altering its unknown operation');
  assert.equal(h.writes,writes);assert.equal(h.events.length,1,'repeated Resume does not append another queue event');
  assert.equal(h.messages.length,0);assert.equal(h.ids,0);
  const noGrantMissing=h.clearArgs();noGrantMissing.noGrantVerified=false;
  assert.equal((await h.store.clearStoppedPreparation(noGrantMissing)).ok,false);
  assert.deepEqual(h.data[key],queued);assert.deepEqual(h.data[metaKey].active[7],h.grant);
  if(status==='clicked') {
    assert.equal((await h.store.clearStoppedPreparation(h.clearArgs())).ok,false,'clicked is observation-only even when no-grant is asserted');
    assert.deepEqual(h.data[key],queued);assert.deepEqual(h.data[metaKey].active[7],h.grant);
  }
}
for(const scenario of ['Stop','Pause','manual-pending','manual-queue','manual-override','expired','budget','wrong-id','other-status','stopped']) {
  const h=fixture();
  if(scenario==='Stop')h.data[key].stopRequested=true;
  if(scenario==='Pause')h.data[key].pauseRequested=true;
  if(scenario==='manual-pending')h.data[key].manualPending={requestId:'new-manual'};
  if(scenario==='manual-queue')h.data[key].manualPendingQueue=[{requestId:'queued-manual'}];
  if(scenario==='manual-override')h.data[key].manualOverride=true;
  if(scenario==='expired')h.clock(h.original.deadlineAt);
  if(scenario==='budget')h.data[key].continuations=h.data[key].maxContinuations;
  if(scenario==='other-status')h.data[key].operation.status='unknown';
  if(scenario==='stopped')h.data[key].phase='stopped';
  const before=structuredClone(h.data);
  await assert.rejects(()=>h.resume(h.store,scenario==='wrong-id'?'different-goal':h.original.id),scenario);
  assert.deepEqual(h.data,before);assert.equal(h.events.length,0);assert.equal(h.messages.length,0);assert.equal(h.ids,0);
}
{
  const h=fixture();await h.resume();const operation=structuredClone(h.data[key].operation);
  await h.store.control({action:'stop',url,tabId:7,id:h.original.id});
  assert.equal(h.data[key].phase,'stopped');assert.equal(h.data[key].resumeRequested,false);
  assert.deepEqual(h.data[key].operation,operation,'explicit Stop retains the unknown intent');
  assert.deepEqual(h.data[metaKey].active[7],h.grant);assert.equal(h.messages.length,0);
}

// Only the separate positive native/no-grant proof can retire the queued
// operation. The old observation request is consumed; a new explicit Resume is required.
for(const status of ['intent','reserved']) {
  const h=fixture(status);await h.resume();
  const args=h.clearArgs(),newPrompt=prefix+'new-manual';
  args.supplements=[{tabId:7,userId:'new-user',requestId:'new-request',userText:'Keep new sent clarification',
    startedAt:600,userSentAtMs:605,promptKey:newPrompt}];
  args.latest={userId:'new-user',promptKey:newPrompt,userText:'Keep new sent clarification',userSentAtMs:605};
  assert.equal((await h.store.clearStoppedPreparation(args)).ok,true);
  const stopped=h.data[key];assert.equal(stopped.phase,'stopped');assert.equal(stopped.resumeRequested,false,'the completed observation cannot disable the next explicit Resume');assert.equal(stopped.operation,null);
  assert.equal(stopped.stoppedReconciliation.operationId,'unknown-operation');assert.equal(stopped.expectedPromptKey,newPrompt);
  assert.deepEqual(stopped.supplements.map((item:V)=>item.userText),['Keep earlier clarification','Keep new sent clarification']);
  limitsPreserved(stopped,h.original);assert.equal(h.messages.length,0);assert.equal(h.ids,0);
  const snapshot=structuredClone(stopped);
  await h.store.recoverTab({id:7,url});
  assert.deepEqual(h.data[key],snapshot,'restart cannot implicitly resume a reconciled stopped Goal');
  assert.equal(h.messages.length,0);
  const verified=await h.store.get(url);
  assert.equal((await h.store.control({action:'resume',url,tabId:7,id:h.original.id,verifiedResumeRecord:verified})).ok,true);
  assert.equal(h.data[key].phase,'waiting');assert.equal(h.data[key].resumeRequested,false);assert.equal(h.data[key].operation,null);
  limitsPreserved(h.data[key],h.original);assert.equal(h.messages.length,0,'verified Resume observes the current answer without sending');
}
for(const scenario of ['not-queued','Stop','Pause','manual-pending','manual-queue','manual-override','wrong-operation','changed-id','changed-record','no-native','no-grant','stale-proof','clicked']) {
  const h=fixture();await h.resume();const args=h.clearArgs();
  if(scenario==='not-queued')h.data[key].resumeRequested=false;
  if(scenario==='Stop')h.data[key].stopRequested=true;
  if(scenario==='Pause')h.data[key].pauseRequested=true;
  if(scenario==='manual-pending')h.data[key].manualPending={requestId:'new-manual'};
  if(scenario==='manual-queue')h.data[key].manualPendingQueue=[{requestId:'queued-manual'}];
  if(scenario==='manual-override')h.data[key].manualOverride=true;
  if(scenario==='wrong-operation')args.operationId='different-operation';
  if(scenario==='changed-id')h.data[key].id='different-goal';
  if(scenario==='changed-record')h.data[key].reason='Changed after native proof';
  if(scenario==='no-native')args.nativeVerified=false;
  if(scenario==='no-grant')args.noGrantVerified=false;
  if(scenario==='stale-proof')h.invalidate();
  if(scenario==='clicked')h.data[key].operation.status='clicked';
  if(!['changed-id','changed-record'].includes(scenario))args.expectedRecord=structuredClone(h.data[key]);
  const before=structuredClone(h.data),writes=h.writes,events=h.events.length;
  assert.equal((await h.store.clearStoppedPreparation(args)).ok,false,scenario);
  assert.deepEqual(h.data,before);assert.equal(h.writes,writes);assert.equal(h.events.length,events);assert.equal(h.messages.length,0);
}
for(const phase of ['read','event']) {
  const h=fixture();await h.resume();const args=h.clearArgs(),before=structuredClone(h.data),pause=gate();let held=false;
  const hold=async()=>{if(!held){held=true;await pause.wait();}};
  if(phase==='read')h.onRead(hold);else h.onEvent(async event=>{if(event.kind==='goal.stopped_preparation_cleared')await hold();});
  const pending=h.store.clearStoppedPreparation(args);await pause.entered;h.invalidate();pause.release();
  assert.equal((await pending).ok,false);assert.deepEqual(h.data,before);assert.equal(h.messages.length,0);
}
{
  const h=fixture();h.data[key].phase='stopped';
  assert.equal((await h.store.clearStoppedPreparation(h.clearArgs())).ok,true);
  assert.equal(h.data[key].phase,'stopped');assert.equal(h.data[key].resumeRequested,false,'original stopped cleanup never creates a Resume request');
  assert.equal(h.data[key].operation,null);limitsPreserved(h.data[key],h.original);assert.equal(h.messages.length,0);
}
// A positive ACK consumes the old observation request. A different final
// GOAL_BLOCKED cannot inherit that request and resume without another click.
for(const method of ['normal','historical'])for(const status of ['intent','clicked']) {
  const h=fixture(status);await h.resume();const op=structuredClone(h.data[key].operation),accepted=prefix+'accepted';
  const result=method==='normal'
    ?await h.store.report({url,tabId:7,id:h.original.id,operationId:op.id,status:'confirmed',newPromptKey:accepted,nativeConfirmed:true})
    :await h.store.recoverAcknowledgement({url,tabId:7,expectedRecord:structuredClone(h.data[key]),operationId:op.id,
      promptKey:accepted,userId:'accepted-user',nativeVerified:true,proofStillCurrent:()=>true,supplements:[]});
  assert.equal(result.ok,true,method+' ACK');assert.equal(h.data[key].phase,'waiting');assert.equal(h.data[key].operation,null);
  assert.equal(h.data[key].resumeRequested,false,method+' ACK consumes the old queued Resume');
  assert.equal(h.data[key].continuations,h.original.continuations+1);assert.equal(h.messages.length,0);assert.equal(h.ids,0);
  assert.equal((await h.store.completion({url,tabId:7,promptKey:accepted,completionKey:accepted+'|new-blocked-answer',userId:'accepted-user',
    response:'GOAL_BLOCKED',rawExact:true,nativeVerified:true})).ok,true);
  const blocked=structuredClone(h.data[key]);assert.equal(blocked.phase,'blocked');assert.equal(blocked.resumeRequested,false);
  assert.equal((await h.store.resumeObserved({url,tabId:7,expectedRecord:await h.store.get(url),promptKey:accepted,nativeVerified:true})).ok,false,
    'the new block has no fresh queued Resume to observe');
  await h.store.recoverTab({id:7,url});assert.deepEqual(h.data[key],blocked);assert.equal(h.messages.length,0);assert.equal(h.ids,0);
}
for(const flag of ['stopRequested','pauseRequested']) {
  const h=fixture();h.data[key]={...h.data[key],phase:'sending',resumeRequested:true,[flag]:true};
  const op=h.data[key].operation;
  assert.equal((await h.store.report({url,tabId:7,id:h.original.id,operationId:op.id,status:'confirmed',newPromptKey:prefix+'accepted'})).ok,true);
  assert.equal(h.data[key].phase,flag==='stopRequested'?'stopped':'paused');assert.equal(h.data[key][flag],true);
  assert.equal(h.data[key].resumeRequested,false,'consuming an ACK never clears an explicit Stop/Pause fence');assert.equal(h.messages.length,0);
}
console.log('Queued unknown Goal: Resume persists observation only, exact unknown/grants and budgets survive; native no-grant cleanup consumes queued observation, preserves Stop and all proof/identity fences.');
