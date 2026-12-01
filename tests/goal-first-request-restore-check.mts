import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';

// Production coordinator and explicit Restore broker. Browser/network evidence
// is synthetic; no page sends, reloads, storage migrations or live journal reads.
type Value=Record<string,any>;
const root='https://chatgpt.com/',chat=root+'c/first-request-restore',other=root+'c/other';
const worker=readFileSync('extension/service-worker.js','utf8');
const from=worker.indexOf('async function restoreArmedComposerGoal('),until=worker.indexOf('async function bindNativeComposerGoal(',from);
assert.ok(from>0&&until>from);
async function fixture(delayedArm=false) {
  const data:Value={},events:Value[]=[],messages:Value[]=[];
  let time=100000,release:(()=>void)|null=null,live=chat,afterProbe:(()=>Promise<void>|void)|null=null;
  let receipt:Value|null={requestId:'first-request',startedAt:100100,url:root};
  const text='[Synthetic task](https://example.test/task)\n\nKeep the original objective and clarifications.';
  const native:Value={ok:true,url:chat,isLatest:true,isReadOnly:false,firstTurn:true,userId:'first-user',userText:text,
    userVisibleText:'Synthetic task\n\nKeep the original objective and clarifications.',userSentAtMs:100101,
    promptKey:'/c/first-request-restore|first-user',turnStatus:'in_progress',generating:true,hasError:false,
    assistantCompleted:false,assistantPhase:'final_answer',assistantKey:'first-answer',goalResponse:'GOAL_COMPLETE',goalRawExact:true};
  const context=createContext({URL,Date,console,latestRequestReceipt:async()=>structuredClone(receipt),
    inspectCompletedTurn:function inspectCompletedTurn(){},
    chrome:{tabs:{get:async()=>({id:7,url:live})},scripting:{executeScript:async()=>{
      const result=structuredClone(native);await afterProbe?.();return [{result}];
    }}}});
  for(const name of ['goal-policy','goal-store'])runInContext(readFileSync('extension/'+name+'.js','utf8'),context);
  const options={storage:{get:async(k:string)=>({[k]:structuredClone(data[k])}),set:async(v:Value)=>Object.assign(data,structuredClone(v))},
    tabs:{sendMessage:async(...args:unknown[])=>{messages.push({args});throw Error('Restoring a first turn cannot send');}},
    appendJournal:async(e:Value)=>{events.push(structuredClone(e));return {ok:true};},now:()=>time,uuid:()=> 'original-arm',
    ready:async()=>{if(release)await new Promise<void>(done=>{release=done;});}};
  const store=context.ChatGPTGoalStore.create(options);
  if(delayedArm)time=100200;
  const armed=await store.composerArm({tabId:7,url:root,...(delayedArm?{armActionAt:100000}:{}),rules:'Keep the saved criteria',maxContinuations:9,maxMinutes:70});
  await store.composerRequest({tabId:7,armId:armed.record.id,requestId:receipt!.requestId,startedAt:receipt!.startedAt,url:root,
    submission:{userId:native.userId,userText:text}});
  context.goalController=store;runInContext(worker.slice(from,until),context);
  return {data,events,messages,store,native,options,context,armed,
    restore:()=>runInContext('restoreArmedComposerGoal(7,"'+chat+'","original-arm")',context) as Promise<Value>,
    receipt:(v:Value|null)=>{receipt=v;},route:(v:string)=>{live=v;},afterProbe:(fn:()=>Promise<void>|void)=>{afterProbe=async()=>{afterProbe=null;await fn();};},
    clock:(n:number)=>{time=n;},delayReady:()=>{release=()=>{};},
    release:()=>{const done=release;release=null;done?.();}};
}
{
  const h=await fixture();h.clock(500000);
  const restored=await h.restore();
  assert.equal(restored.ok,true);assert.equal(restored.record.phase,'waiting');
  assert.equal(restored.record.id,'original-arm');assert.equal(restored.record.goal,h.native.userText);
  assert.equal(restored.record.rules,'Keep the saved criteria');assert.equal(restored.record.maxContinuations,9);
  assert.equal(restored.record.startedAt,100100);assert.equal(restored.record.deadlineAt,100100+70*60000);
  assert.equal(restored.record.continuations,0);assert.equal(restored.composer.intent.origin,'explicit-restore');
  assert.equal(restored.composer.intent.confirmedAt,500000,'new confirmation is recorded honestly');
  assert.equal(h.events.filter(e=>e.kind==='goal.manual_started').length,1);
  await h.restore();assert.equal(h.events.length,1,'repeat Restore never adopts or sends twice');assert.equal(h.messages.length,0);
}
for(const patch of [{firstTurn:false},{isLatest:false},{isReadOnly:true},{url:other},{userId:'other-user'},
  {userText:'Changed task'},{userSentAtMs:120101},{promptKey:'/c/other|first-user'}]) {
  const h=await fixture(),before=structuredClone(h.data);Object.assign(h.native,patch);
  assert.equal((await h.restore()).pending,true);assert.deepEqual(h.data,before);assert.equal(h.events.length,0);
}
for(const failure of ['ambiguous','no-candidate','different-request','route','stop','replace','native-changed','existing-stopped-goal']) {
  const h=await fixture(),composer=h.data['chatgpt-goal-composer:7'];
  if(failure==='ambiguous')composer.requestCandidateAmbiguous=true;
  if(failure==='no-candidate')delete composer.requestCandidate;
  if(failure==='different-request')h.receipt({requestId:'new-request',startedAt:100200});
  if(failure==='route')h.afterProbe(()=>h.route(other));
  if(failure==='stop')h.afterProbe(async()=>{await h.store.composerDisarm({tabId:7,armId:'original-arm'});});
  if(failure==='replace')h.afterProbe(()=>{h.data['chatgpt-goal-composer:7']={...composer,id:'new-arm'};});
  if(failure==='native-changed')h.afterProbe(()=>{h.native.userId='later-user';});
  if(failure==='existing-stopped-goal')h.data['chatgpt-goal:'+chat]={id:'newer-goal',phase:'stopped',supplements:[{userText:'Keep clarification'}]};
  try {assert.notEqual((await h.restore()).record?.id,'original-arm',failure);}catch(error) {
    assert.match(String(error),/Восстановление|намерения ручной отправки/,failure);
  }
  assert.equal(h.events.filter(e=>e.kind==='goal.manual_started').length,0,failure);assert.equal(h.messages.length,0);
  if(failure==='existing-stopped-goal')assert.equal(h.data['chatgpt-goal:'+chat].supplements[0].userText,'Keep clarification');
}
{
  const h=await fixture(),pending=structuredClone(h.data['chatgpt-goal-composer:7']);
  await assert.rejects(()=>h.store.composerBind({tabId:7,armId:'original-arm',url:chat,requestId:'first-request',startedAt:100100,
    promptKey:h.native.promptKey,userId:'first-user',userText:h.native.userText,userSentAtMs:100101,firstTurn:true,nativeVerified:true,
    restoreArmed:true,userConfirmed:false,expectedComposer:pending}),/Восстановление/);
  assert.equal(h.data['chatgpt-goal:'+chat],undefined,'a candidate alone never grants automatic adoption');
}
{
  const h=await fixture();Object.assign(h.native,{turnStatus:'complete',generating:false,assistantCompleted:true});
  assert.equal((await h.restore()).record.phase,'completed');assert.equal(h.messages.length,0,'a completed Goal is not continued');
}
// Arm click preceded durable write; the actual request is still within its trusted window.
{
  const h=await fixture(true);h.clock(500000);
  assert.equal(h.armed.record.armedAt,100200);assert.equal(h.armed.record.armActionAt,100000);
  const restored=await h.restore();assert.equal(restored.ok,true);
  assert.equal(restored.record.startedAt,100100);assert.equal(restored.record.id,'original-arm');assert.equal(h.messages.length,0);
}
// Timeliness is measured at worker receipt, before a slow coordinator awaits.
{
  const h=await fixture();delete h.data['chatgpt-goal-composer:7'].requestCandidate;
  h.delayReady();
  const intent=h.store.composerIntent({tabId:7,url:root,armId:'original-arm',eventAt:100010,receivedAt:100011,
    text:'Original exact objective',baselineKey:''});
  await new Promise(resolve=>setImmediate(resolve));h.clock(500000);h.release();
  assert.equal((await intent).record.phase,'intent','queue delay cannot reject a timely event');
}
for(const receivedAt of [100009,110011,600000,NaN]) {
  const h=await fixture();delete h.data['chatgpt-goal-composer:7'].requestCandidate;h.clock(500000);
  await assert.rejects(()=>h.store.composerIntent({tabId:7,url:root,armId:'original-arm',eventAt:100010,receivedAt,
    text:'Exact objective',baselineKey:''}),/свежему включению/);
  assert.equal(h.data['chatgpt-goal-composer:7'].phase,'armed');
}
{
  const h=await fixture();h.clock(500000);
  const result=await h.store.composerIntent({tabId:7,url:root,armId:'original-arm',eventAt:100010,
    text:h.native.userVisibleText,linkTargets:['https://example.test/task'],baselineKey:''});
  assert.equal(result.record.request.requestId,'first-request','exact rich request can bridge a delayed Arm acknowledgement');
  assert.equal(h.data['chatgpt-goal:'+chat],undefined,'native binding remains mandatory');
  const bound=await h.store.composerBind({tabId:7,armId:'original-arm',url:chat,requestId:'first-request',startedAt:100100,
    promptKey:h.native.promptKey,userId:'first-user',userText:h.native.userText,userVisibleText:h.native.userVisibleText,userSentAtMs:100101,firstTurn:true,nativeVerified:true});
  assert.equal(bound.goal.id,'original-arm');assert.equal(bound.goal.goal,h.native.userText);assert.equal(h.messages.length,0);
}
console.log('First-request Goal recovery: receipt freshness survives queue delay; explicit native restoration keeps identity, budget and criteria, rejects Stop/races, never resends.');
