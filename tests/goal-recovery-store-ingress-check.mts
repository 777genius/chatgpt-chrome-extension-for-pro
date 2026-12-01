import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
type V=Record<string,any>;
const url='https://chatgpt.com/c/recovery-store-ingress',key='chatgpt-goal:'+url,prefix='/c/recovery-store-ingress|';
const policy=readFileSync('extension/goal-policy.js','utf8'),source=readFileSync('extension/goal-store.js','utf8');
function gate(){let enter!:()=>void,release!:()=>void;const entered=new Promise<void>(resolve=>{enter=resolve;});
  const waiting=new Promise<void>(resolve=>{release=resolve;});return {entered,release,wait:async()=>{enter();await waiting;}};}
function fixture(){
  const initial:V={schema:1,id:'fixture-goal',url,goal:'Preserve objective',rules:'Preserve criteria',phase:'blocked',reason:'Preparation unavailable',
    startedAt:100,manualStartedAt:100,deadlineAt:100000,maxContinuations:9,maxMinutes:1440,continuations:2,expectedPromptKey:prefix+'baseline',
    supplements:[],lastConfirmedOperation:{id:'baseline-op',tabId:7},pauseRequested:false,stopRequested:false,manualOverride:false,manualPending:null,
    operation:{id:'old-operation',kind:'continuation',status:'reserved',tabId:7,text:'Exact authorized continuation',createdAt:200,baselineKey:prefix+'baseline'}};
  const data:V={[key]:structuredClone(initial)},events:V[]=[],messages:V[]=[];
  let valid=true,sequence=0,reads=0,writes=0,before:()=>Promise<void>=async()=>{},getHook:((count:number)=>Promise<void>)|null=null,
    setHook:((record:V)=>Promise<void>)|null=null,eventHook:((event:V)=>Promise<void>)|null=null,tabHook:(()=>Promise<void>)|null=null,
    messageHook:((message:V)=>Promise<void>)|null=null;
  const storage={get:async(name:string)=>{const value=structuredClone(data[name]);await getHook?.(++reads);return {[name]:value};},
    set:async(value:V)=>{writes++;Object.assign(data,structuredClone(value));await setHook?.(value[key]);}};
  const tabs={get:async()=>{await tabHook?.();return {id:7,url};},query:async()=>[{id:7,url}],
    sendMessage:async(_id:number,message:V)=>{messages.push(structuredClone(message));await messageHook?.(message);return {ok:true};}};
  const appendJournal=async(event:V)=>{events.push(structuredClone(event));await eventHook?.(event);return {ok:true,sequence:++sequence};};
  const makeStore=()=>{const ctx=createContext({URL});runInContext(policy,ctx);runInContext(source,ctx);
    return ctx.ChatGPTGoalStore.create({storage,tabs,appendJournal,uuid:()=>`new-operation-${++sequence}`,now:()=>1000,beforeDispatch:()=>before()});};
  const store=makeStore(),proof=()=>valid;
  return {data,events,messages,store,makeStore,initial,proof,invalidate:()=>{valid=false;},validate:()=>{valid=true;},
    get reads(){return reads;},get writes(){return writes;},onGet:(hook:typeof getHook)=>{getHook=hook;},onSet:(hook:typeof setHook)=>{setHook=hook;},
    onEvent:(hook:typeof eventHook)=>{eventHook=hook;},onTab:(hook:typeof tabHook)=>{tabHook=hook;},onMessage:(hook:typeof messageHook)=>{messageHook=hook;},
    before:(hook:()=>Promise<void>)=>{before=hook;},retry:()=>store.retryPreparation({url,tabId:7,id:initial.id,operationId:'old-operation',proofStillCurrent:proof}),
    intent:(record:V=data[key],coordinator:V=store)=>coordinator.intent({url,tabId:7,id:record.id,operationId:record.operation.id,text:record.operation.text,baselineKey:prefix+'baseline'})};
}
function unchangedLimits(actual:V,original:V){for(const name of ['id','goal','rules','startedAt','deadlineAt','maxMinutes','maxContinuations','continuations'])assert.equal(actual[name],original[name],name);}

// These pauses model real asynchronous Chrome storage/journal/dispatcher waits,
// not a mutation before the public method starts.
for(const phase of ['read','event','save','before-dispatch','check-read','tab']) {
  const h=fixture(),pause=gate();let used=false;
  const stopOnce=async()=>{if(!used){used=true;await pause.wait();}};
  if(phase==='read')h.onGet(async count=>{if(count===1)await stopOnce();});
  if(phase==='event')h.onEvent(async event=>{if(event.kind==='goal.preparation_retried')await stopOnce();});
  if(phase==='save')h.onSet(async record=>{if(record.phase==='preparing')await stopOnce();});
  if(phase==='before-dispatch')h.before(stopOnce);
  if(phase==='check-read')h.onGet(async count=>{if(count===2)await stopOnce();});
  if(phase==='tab')h.onTab(stopOnce);
  const pending=h.retry();await pause.entered;h.invalidate();pause.release();
  assert.equal((await pending).ok,false,phase);assert.equal(h.messages.length,0,phase+' cannot dispatch');
  assert.equal(h.data[key].phase,'blocked',phase);unchangedLimits(h.data[key],h.initial);
  if(['read','event'].includes(phase))assert.equal(h.data[key].operation.id,'old-operation');
  else assert.equal(h.data[key].operation.recoveryProofRequired,true,'durable refusal remains after a failed post-save proof');
}
for(const proof of [()=>false,()=>{throw Error('Synthetic stale proof');},()=>Promise.resolve(true)]) {
  const h=fixture();assert.equal((await h.store.retryPreparation({url,tabId:7,id:h.initial.id,operationId:'old-operation',proofStillCurrent:proof})).ok,false);
  assert.equal(h.writes,0);assert.equal(h.messages.length,0,'only a synchronous true proof may create an operation');
}
{
  const h=fixture();assert.equal((await h.retry()).ok,true);assert.equal(h.messages.length,1);
  assert.equal(h.data[key].operation.recoveryProofRequired,true);unchangedLimits(h.data[key],h.initial);
  h.invalidate();assert.equal((await h.store.check({url,tabId:7,id:h.initial.id,operationId:h.data[key].operation.id})).ok,false);
  await assert.rejects(()=>h.intent(),/Нет разрешённой подготовки/);assert.equal(h.events.some(event=>event.kind==='goal.send_intent'),false);
}
{
  const h=fixture();let clicks=0;
  h.onMessage(async()=>{h.invalidate();try{await h.intent();clicks++;}catch{}});
  await h.retry();assert.equal(h.messages.length,1,'dispatch already delivered before later ingress may be observed');
  assert.equal(clicks,0,'the real store intent gate rejects stale recovery before any automatic click');
}
{
  const h=fixture();await h.retry();const pause=gate();
  h.onSet(async record=>{if(record.phase==='sending')await pause.wait();});
  const pending=h.intent();await pause.entered;h.invalidate();pause.release();
  await assert.rejects(()=>pending,/Изменилось подтверждение/);
  assert.equal(h.events.some(event=>event.kind==='goal.send_intent'),false,'ingress during intent save cannot obtain its journal grant');
  await assert.rejects(()=>h.store.authorize({url,tabId:7,id:h.initial.id,operationId:h.data[key].operation.id,text:h.data[key].operation.text}));
}
{
  const h=fixture();await h.retry();const pause=gate();
  h.onEvent(async event=>{if(event.kind==='goal.send_intent')await pause.wait();});
  const pending=h.intent();await pause.entered;h.invalidate();pause.release();
  await assert.rejects(()=>pending,/Изменилось подтверждение/);
  assert.equal(h.data[key].operation.status,'intent','an already journaled grant remains an unresolved intent');
  await assert.rejects(()=>h.store.authorize({url,tabId:7,id:h.initial.id,operationId:h.data[key].operation.id,text:h.data[key].operation.text}));
}
{
  const h=fixture();await h.retry();await h.intent();const pause=gate();h.onGet(()=>pause.wait());
  const pending=h.store.authorize({url,tabId:7,id:h.initial.id,operationId:h.data[key].operation.id,text:h.data[key].operation.text});
  await pause.entered;h.invalidate();pause.release();await assert.rejects(()=>pending);
}

// An indeterminate committed preparing write models termination before the
// post-save callback/parking step. A fresh worker has no volatile callback.
{
  const h=fixture();let crash=true;
  h.onSet(async record=>{if(crash&&record.phase==='preparing'){crash=false;throw Error('Synthetic terminated worker after committed write');}});
  await assert.rejects(()=>h.retry(),/terminated worker/);
  assert.equal(h.data[key].phase,'preparing');assert.equal(h.data[key].operation.recoveryProofRequired,true);
  const restarted=h.makeStore();assert.equal((await restarted.recoverTab({id:7,url})).ok,false);
  assert.equal(h.messages.length,0);assert.equal(h.data[key].phase,'blocked');assert.equal(h.data[key].operation.status,'reserved');
  unchangedLimits(h.data[key],h.initial);
}
for(const status of ['intent','clicked']) {
  const h=fixture();await h.retry();await h.intent();
  if(status==='clicked')await h.store.report({url,tabId:7,id:h.initial.id,operationId:h.data[key].operation.id,status:'clicked'});
  const before=structuredClone(h.data[key]),count=h.messages.length,restarted=h.makeStore();
  assert.equal((await restarted.recoverTab({id:7,url})).ok,false);
  await assert.rejects(()=>restarted.authorize({url,tabId:7,id:h.initial.id,operationId:before.operation.id,text:before.operation.text}));
  assert.deepEqual(h.data[key],before,'restart does not release an uncertain '+status+' operation');assert.equal(h.messages.length,count);
}
for(const action of ['pause','stop']) {
  const h=fixture(),pause=gate();h.before(()=>pause.wait());const pending=h.retry();await pause.entered;
  await h.store.control({action,url,tabId:7});pause.release();await pending;
  assert.equal(h.data[key].phase,action==='pause'?'paused':'stopped');assert.equal(h.messages.length,0);unchangedLimits(h.data[key],h.initial);
}

// Observation-only mutations also reject ingress while serialized reads or
// audit writes are pending, preserving Stop and the original operation.
for(const method of ['clearStoppedPreparation','recoverAcknowledgement'])for(const phase of ['read','event']) {
  const h=fixture();h.data[key].phase='stopped';h.data[key].operation.status=method==='clearStoppedPreparation'?'reserved':'intent';
  const original=structuredClone(h.data[key]),pause=gate();
  if(phase==='read')h.onGet(async count=>{if(count===1)await pause.wait();});
  else h.onEvent(async()=>{await pause.wait();});
  const pending=h.store[method]({url,tabId:7,expectedRecord:original,operationId:original.operation.id,nativeVerified:true,noGrantVerified:true,
    promptKey:prefix+'accepted',userId:'accepted-user',proofStillCurrent:h.proof,supplements:[],
    latest:{userId:'baseline-user',promptKey:prefix+'baseline',userText:'Baseline text',userSentAtMs:100}});
  await pause.entered;h.invalidate();pause.release();assert.equal((await pending).ok,false);
  assert.deepEqual(h.data[key],original);assert.equal(h.messages.length,0);
}

const supplement={tabId:7,requestId:'manual-request',userId:'manual-user',userText:'Keep this clarification',
  promptKey:prefix+'manual',startedAt:500,userSentAtMs:500};
function adoptArgs(h:ReturnType<typeof fixture>):V{return {url,tabId:7,expectedRecord:structuredClone(h.data[key]),supplements:[supplement],
  latest:{userId:supplement.userId,promptKey:supplement.promptKey,userText:supplement.userText,userSentAtMs:supplement.userSentAtMs},
  nativeVerified:true,noGrantVerified:true,proofStillCurrent:h.proof,
  queuedResumeFence:{requestSequence:10,requestId:supplement.requestId,startedAt:supplement.startedAt,userId:supplement.userId}};}
for(const phase of ['waiting','blocked']) {
  const h=fixture();h.data[key].phase=phase;if(phase==='waiting')h.data[key].operation=null;
  const args=adoptArgs(h);assert.equal((await h.store.adoptObservedManuals(args)).ok,true);
  const current=h.data[key];assert.equal(current.phase,'waiting');assert.equal(current.operation,null);unchangedLimits(current,h.initial);
  assert.equal(current.expectedPromptKey,supplement.promptKey);assert.deepEqual(current.queuedResumeFence,args.queuedResumeFence);
  assert.equal(current.supplements.length,1);assert.equal(current.supplements[0].text,supplement.userText);assert.equal(h.messages.length,0);
  assert.equal((await h.store.adoptObservedManuals(args)).ok,false,'the exact same observation cannot append a duplicate');
}
{
  const h=fixture(),prior={...supplement,requestId:'prior-request',userId:'prior-user',userText:'Earlier saved clarification',text:'Earlier saved clarification',startedAt:300,userSentAtMs:300};
  h.data[key].supplements=[prior];h.data[key].manualStartedAt=300;
  const args=adoptArgs(h);assert.equal((await h.store.adoptObservedManuals(args)).ok,true);
  assert.deepEqual(h.data[key].supplements[0],prior);assert.equal(h.data[key].supplements.length,2);
}
for(const scenario of ['intent','clicked','stopped','paused','pause-requested','stop-requested','manual-pending','manual-override','expired','no-grant','stale','wrong-fence','wrong-latest','duplicate']) {
  const h=fixture(),args=adoptArgs(h);
  if(scenario==='intent'||scenario==='clicked')h.data[key].operation.status=scenario;
  if(scenario==='stopped'||scenario==='paused')h.data[key].phase=scenario;
  if(scenario==='pause-requested')h.data[key].pauseRequested=true;
  if(scenario==='stop-requested')h.data[key].stopRequested=true;
  if(scenario==='manual-pending')h.data[key].manualPending={requestId:'new-request'};
  if(scenario==='manual-override')h.data[key].manualOverride=true;
  if(scenario==='expired')h.data[key].deadlineAt=999;
  if(scenario==='no-grant')args.noGrantVerified=false;
  if(scenario==='stale')h.invalidate();
  if(scenario==='wrong-fence')args.queuedResumeFence.requestId='different-request';
  if(scenario==='wrong-latest')args.latest.userId='different-user';
  if(scenario==='duplicate')args.supplements.push({...supplement});
  args.expectedRecord=structuredClone(h.data[key]);const original=structuredClone(h.data[key]);
  assert.equal((await h.store.adoptObservedManuals(args)).ok,false,scenario);assert.deepEqual(h.data[key],original);assert.equal(h.messages.length,0);
}
for(const phase of ['read','event']) {
  const h=fixture(),args=adoptArgs(h),original=structuredClone(h.data[key]),pause=gate();
  if(phase==='read')h.onGet(async count=>{if(count===1)await pause.wait();});else h.onEvent(()=>pause.wait());
  const pending=h.store.adoptObservedManuals(args);await pause.entered;h.invalidate();pause.release();
  assert.equal((await pending).ok,false);assert.deepEqual(h.data[key],original);assert.equal(h.messages.length,0);
}
console.log('Goal recovery store: asynchronous ingress fences, guarded retry refusal after restart, preserved Stop/unknown sends, and exact no-send manual timeline adoption.');
