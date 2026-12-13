import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
const url='https://chatgpt.com/c/notify',other='https://chatgpt.com/c/other';
function boot({failStatus=false,moved=false,legacy=false,fastAudioTimeout=false,savedStorage=null as Record<string,any>|null}={}){
  const events:Record<string,Function>={},notices:any[]=[],cleared:string[]=[];
  let focuses=0,sounds=0,noticeAttempts=0;
  const delivery={failSound:false,failNotice:false,failReceipt:false,audioAcknowledged:true,unknownSoundAck:false,pendingSound:false,
    beforeNotice:null as (()=>void)|null};
  const native={ok:true,url,promptKey:'prompt',userId:'user',assistantKey:'answer',assistantId:'assistant',
    isLatest:true,isReadOnly:false,generating:false,hasError:false,turnStatus:'complete',assistantCompleted:true,assistantPhase:'final_answer'};
  const event=(name:string)=>({addListener:(fn:Function)=>{events[name]=fn;}});
  const noticeId='chatgpt-prompt-bound:7:10';
  const storage:Record<string,any>=savedStorage||{'chatgpt-status:migration':{schema:1},'chatgpt-journal:meta':{sequence:0,active:{},requests:{},tabs:{}}};
  if(moved)storage['chatgpt-handoff:7']={id:'handoff-op',targetUrl:url};
  if(legacy){
    delete storage['chatgpt-status:migration'];storage['chatgpt-journal:meta'].sequence=2;
    storage['chatgpt-journal:event:000000000001']={kind:'response.complete',sourceUrl:url,tabId:7,title:'Chat',response:'Done',recordedAt:1};
    storage['chatgpt-journal:event:000000000002']={kind:'notification.result',sourceUrl:url,tabId:7,title:'Chat',message:'Done',notificationId:noticeId,notification:'fulfilled',isError:false,recordedAt:2};
  }
  const tab={id:7,url:moved?other:url,windowId:1,active:false};
  const chrome={runtime:{id:'test',getManifest:()=>({version:'test'}),getURL:(p:string)=>'chrome-extension://test/'+p,
    getContexts:async()=>[{}],sendMessage:async()=>{sounds++;if(delivery.pendingSound)return new Promise(()=>{});if(delivery.unknownSoundAck)return;return {ok:!delivery.failSound&&delivery.audioAcknowledged};},onMessage:event('message'),onInstalled:event('installed'),onStartup:event('startup')},
    storage:{local:{get:async(keys:string|string[]|null)=>Object.fromEntries((keys===null?Object.keys(storage):Array.isArray(keys)?keys:[keys]).map(key=>[key,structuredClone(storage[key])])),
      set:async(value:Record<string,any>)=>{if(failStatus&&Object.keys(value).some(key=>key.startsWith('chatgpt-status:'))||delivery.failReceipt&&Object.values(value).some(record=>record?.notifications?.some((item:any)=>item.state==='created')))throw Error('Synthetic status storage failure');Object.assign(storage,structuredClone(value));}}},
    tabs:{get:async()=>({...tab}),query:async()=>[],sendMessage:async()=>({ok:true}),update:async()=>{focuses++;tab.active=true;return tab;},onRemoved:event('removed')},
    windows:{get:async()=>({focused:true}),getLastFocused:async()=>({focused:false}),update:async()=>{focuses++;}},
    webRequest:{onBeforeRequest:event('before'),onCompleted:event('completed'),onErrorOccurred:event('failed')},
    notifications:{create:async(id:string,options:any)=>{noticeAttempts++;delivery.beforeNotice?.();if(delivery.failNotice)throw Error('Synthetic notification failure');notices.push({id,...options});return id;},clear:async(id:string)=>{cleared.push(id);return true;},
      getAll:async()=>legacy?{[noticeId]:{}}:{},onClicked:event('click')},
    scripting:{executeScript:async({world}:{world:string})=>[{result:world==='ISOLATED'?{attempt:'111',startedAt:111}:structuredClone(native)}]}};
  const context=createContext({chrome,URL,setTimeout:(fn:()=>void,delay:number)=>setTimeout(fn,fastAudioTimeout&&delay===5000?0:delay),clearTimeout,console:{log(){},warn(){},error(){}}});
  context.importScripts=(file:string)=>runInContext(readFileSync('extension/'+file,'utf8'),context);
  runInContext(readFileSync('extension/service-worker.js','utf8'),context);
  return {events,context,storage,tab,native,notices,cleared,delivery,get sounds(){return sounds;},get noticeAttempts(){return noticeAttempts;},get focuses(){return focuses;},
    send(message:any){return new Promise<any>(resolve=>{events.message(message,{frameId:0,tab:{...tab}},resolve);});}};
}
const completion={type:'CHATGPT_RESPONSE_COMPLETE',url,attemptId:'111',completionStartedAt:111,
  completionKey:'prompt|answer',goalPromptKey:'prompt',response:'Done',sessionTitle:'Chat'};
function bindCompletion(h:ReturnType<typeof boot>) {
  h.storage['chatgpt-completion-checkpoint:7']={schema:1,state:'active',url,startedAt:111,attemptId:'111',requestId:null,baselineKey:'before',promptKey:'prompt'};
  const receipt=runInContext('statusReceipt()',h.context);
  h.storage['chatgpt-status:'+url]={url,revision:0,sequence:0,returnedThrough:0,notifications:[],status:{kind:'loading',eventAt:111,receipt}};
  runInContext(`manualRequestReceiptsByTab.set(7,{startedAt:111,requestId:null,url:${JSON.stringify(url)},receipt:${JSON.stringify(receipt)}})`,h.context);
}
{
  const h=boot();bindCompletion(h);h.storage['chatgpt-completion-checkpoint:7'].requestId='same-request';
  runInContext("manualRequestReceiptsByTab.get(7).requestId='same-request'",h.context);
  await h.send({type:'CHATGPT_RESPONSE_ERROR',url,requestId:'same-request',response:'Stream failed',sessionTitle:'Chat'});
  assert.equal(h.storage['chatgpt-status:'+url].status.kind,'error');
  const native=await h.send({type:'CHATGPT_COMPLETION_PROBE',url,startedAt:111,requestId:'same-request',boundPromptKey:'prompt'});
  assert.equal(native.ok,true);assert.equal(native.turnStatus,'complete','the same request has a positive native final answer');
  const result=await h.send({...completion,requestId:'same-request',goalNativeVerified:true,goalNativeUserId:'user'});
  assert.equal(result.ok,true,'a stream error status cannot suppress the first final notice for the exact active request');
  assert.equal(h.notices.length,2);assert.equal(h.notices[0].iconUrl,'icons/status-error.png');
  assert.equal(h.notices[1].iconUrl,'icons/status-success.png');
  assert.equal(h.storage['chatgpt-status:'+url].status.kind,'success');
  assert.equal(h.storage['chatgpt-completion-checkpoint:7'].state,'complete');
}
{
  const h=boot();bindCompletion(h);h.delivery.failSound=true;h.delivery.failNotice=true;
  const first=await Promise.all([h.send(completion),h.send(completion)]);
  assert.deepEqual(first.map(result=>({...result})),[{ok:false,retryable:true},{ok:false,retryable:true}],
    'concurrent observers share the failed delivery acknowledgement');
  assert.equal(h.sounds,1);assert.equal(h.noticeAttempts,1,'one in-flight completion has one delivery attempt');
  assert.equal(h.storage['chatgpt-completion-checkpoint:7'].state,'active','total delivery failure does not retire observation');
  assert.equal((await h.send({type:'CHATGPT_COMPLETION_CHECKPOINT',action:'restore',url})).ok,true,
    'a replacement content context can restore the exact positively failed notification');
  runInContext('manualRequestReceiptsByTab.clear()',h.context);
  assert.equal((await h.send({type:'CHATGPT_COMPLETION_PROBE',url,startedAt:111,boundPromptKey:'prompt'})).ok,true,
    'a lost worker request cache can recover only that exact failed native completion');
  h.delivery.failSound=false;h.delivery.failNotice=false;
  let consumedBeforeOutput=false;
  h.delivery.beforeNotice=()=>{const saved=h.storage['chatgpt-completion-checkpoint:7'].notificationDelivery;
    consumedBeforeOutput=saved.attempts===2&&saved.failed===false&&saved.failedStatus===null;};
  assert.equal((await h.send(completion)).ok,true,'the same exact completion can recover after both channels failed');
  assert.equal(consumedBeforeOutput,true,'the positive failure witness is durably consumed before any new desktop effect');
  assert.equal(h.notices.length,1);assert.equal(h.sounds,2);assert.equal(h.noticeAttempts,2);
  assert.equal(h.storage['chatgpt-completion-checkpoint:7'].state,'complete');
  await h.send(completion);assert.equal(h.sounds,2);assert.equal(h.noticeAttempts,2,'a delivered completion remains deduplicated');
  assert.equal((await h.send({type:'CHATGPT_COMPLETION_CHECKPOINT',action:'restore',url})).ok,false,'delivered outputs never reopen');
}
for(const changed of ['receipt','request','consumed','completion']) {
  const h=boot();bindCompletion(h);h.delivery.failSound=true;h.delivery.failNotice=true;await h.send(completion);
  const checkpoint=h.storage['chatgpt-completion-checkpoint:7'];
  if(changed==='receipt')h.storage['chatgpt-status:'+url].status.receipt.order++;
  if(changed==='request')checkpoint.requestId='other-request';
  if(changed==='consumed')checkpoint.notificationDelivery.failed=false;
  if(changed==='completion')checkpoint.notificationDelivery.completionKey='other-prompt|answer';
  assert.equal((await h.send({type:'CHATGPT_COMPLETION_CHECKPOINT',action:'restore',url})).ok,false,changed+' cannot reuse a failure witness');
}
{
  const first=boot();bindCompletion(first);first.delivery.failSound=true;first.delivery.failNotice=true;await first.send(completion);
  const replacement=boot({savedStorage:first.storage});
  assert.equal((await replacement.send({type:'CHATGPT_COMPLETION_CHECKPOINT',action:'restore',url})).ok,true,'a new worker restores the persisted positive failure');
  assert.equal((await replacement.send({type:'CHATGPT_COMPLETION_PROBE',url,startedAt:111,boundPromptKey:'prompt'})).ok,true);
  assert.equal((await replacement.send(completion)).ok,true);assert.equal(replacement.notices.length,1);
  assert.equal(replacement.storage['chatgpt-completion-checkpoint:7'].notificationDelivery.attempts,2);
}
{
  const h=boot();bindCompletion(h);h.delivery.failSound=true;h.delivery.failNotice=true;
  for(let attempt=1;attempt<=3;attempt++) {
    const result=await h.send(completion);assert.equal(result.ok,false);assert.equal(result.retryable,attempt<3);
    assert.equal(h.storage['chatgpt-completion-checkpoint:7'].notificationDelivery.attempts,attempt);
    // Simulate losing volatile delivery dedupe between contexts.
    runInContext('lastNotificationFingerprintByTab.clear()',h.context);
  }
  await h.send(completion);assert.equal(h.sounds,3);assert.equal(h.noticeAttempts,3,'the durable three-attempt budget survives volatile dedupe loss');
  assert.equal((await h.send({type:'CHATGPT_COMPLETION_CHECKPOINT',action:'restore',url})).ok,false,'an exhausted witness cannot restore another retry');
}
for(const failed of ['sound','notice','receipt']) {
  const h=boot();bindCompletion(h);h.delivery.failSound=failed!=='notice';h.delivery.failNotice=failed==='notice';h.delivery.failReceipt=failed==='receipt';
  assert.equal((await h.send(completion)).ok,true,failed+' failure cannot invalidate the other successful output');
  await h.send(completion);assert.equal(h.sounds,1);assert.equal(h.noticeAttempts,1,'partial delivery is never replayed');
  assert.equal(h.storage['chatgpt-completion-checkpoint:7'].state,'complete');
  assert.equal((await h.send({type:'CHATGPT_COMPLETION_CHECKPOINT',action:'restore',url})).ok,false);
}
{
  const h=boot({fastAudioTimeout:true});bindCompletion(h);h.delivery.pendingSound=true;
  assert.equal((await h.send(completion)).ok,true,'an unresolved audio ACK cannot hold a successful desktop delivery forever');
  await h.send(completion);assert.equal(h.sounds,1);assert.equal(h.noticeAttempts,1,'the successful output remains deduplicated after an unknown audio timeout');
}
{
  const h=boot();bindCompletion(h);h.delivery.audioAcknowledged=false;h.delivery.failNotice=true;
  assert.equal((await h.send(completion)).ok,false,'a negative audio ACK is a failed channel');
  assert.equal(h.storage['chatgpt-completion-checkpoint:7'].state,'active');
}
{
  const h=boot();bindCompletion(h);h.delivery.unknownSoundAck=true;h.delivery.failNotice=true;
  assert.deepEqual({...await h.send(completion)},{ok:false,retryable:false},'unknown audio delivery cannot authorize a repeat');
  assert.deepEqual({...await h.send(completion)},{ok:false,retryable:false},'settled duplicates preserve the original failed outcome');assert.equal(h.sounds,1);assert.equal(h.noticeAttempts,1,'unknown output stays fenced');
  assert.equal((await h.send({type:'CHATGPT_COMPLETION_CHECKPOINT',action:'restore',url})).ok,false,'unknown audio never creates a positive failure witness');
  const replacement=boot({savedStorage:h.storage});
  assert.equal((await replacement.send({type:'CHATGPT_COMPLETION_CHECKPOINT',action:'restore',url})).ok,false,'a new worker cannot reopen an unknown output');
}
{
  const h=boot();bindCompletion(h);
  h.storage['chatgpt-goal:'+url]={schema:1,id:'quiet-goal',url,phase:'waiting',goal:'Synthetic notification goal',
    rules:'',continuations:2,maxContinuations:2,deadlineAt:Date.now()+60000,expectedPromptKey:'prompt',operation:null};
  const answer={...completion,completionKey:'prompt|answer',goalPromptKey:'prompt',goalNativeVerified:true,goalNativeUserId:'quiet-user'};
  assert.equal((await h.send(answer)).ok,true);await h.send(answer);
  assert.equal(h.storage['chatgpt-goal:'+url].phase,'stopped');
  assert.equal(h.sounds,0);assert.equal(h.noticeAttempts,0,'intentional Goal suppression is accepted without output');
  assert.equal(h.storage['chatgpt-completion-checkpoint:7'].state,'complete');
}
{
  const h=boot({failStatus:true});
  runInContext(`manualRequestReceiptsByTab.set(7,{startedAt:111,url:${JSON.stringify(url)},receipt:statusReceipt()})`,h.context);
  const result=await h.send({type:'CHATGPT_RESPONSE_COMPLETE',url,attemptId:'111',completionStartedAt:111,completionKey:'bound-final',response:'Done',sessionTitle:'Chat'});
  assert.equal(result.ok,true);assert.equal(h.notices.length,1);assert.equal(h.sounds,1,'storage failure still emits sound and notification once');
  assert.equal(h.storage['chatgpt-status:'+url],undefined,'fallback does not invent durable status');
}
{
  const h=boot({failStatus:true});bindCompletion(h);h.delivery.failSound=true;h.delivery.failNotice=true;
  assert.deepEqual({...await h.send(completion)},{ok:false,retryable:false},'an unbound fallback cannot authorize another delivery');
  assert.equal(h.storage['chatgpt-completion-checkpoint:7'].notificationDelivery.failedStatus,null);
  assert.deepEqual({...await h.send(completion)},{ok:false,retryable:false});
  assert.equal(h.sounds,1);assert.equal(h.noticeAttempts,1);
}
{
  const h=boot();bindCompletion(h);
  const receipt=runInContext('statusReceipt()',h.context);
  h.storage['chatgpt-status:'+url].status={kind:'loading',eventAt:Date.now()+60000,receipt:{...receipt,order:receipt.order+1000}};
  const result=await h.send(completion);
  assert.equal(result.ok,false);assert.equal(result.retryable,false);assert.equal(result.stale,true);
  assert.equal(h.sounds,0);assert.equal(h.noticeAttempts,0);
  assert.deepEqual({...await h.send(completion)},{...result});
}
{
  const h=boot();bindCompletion(h);
  Object.assign(h.native,{goalResponse:'TASK_WAIT\n5',goalRawExact:false,goalMarkerPending:false});
  h.storage['chatgpt-goal:'+url]={schema:1,id:'paused-goal',url,phase:'paused',goal:'Synthetic goal',rules:'',
    continuations:0,maxContinuations:2,deadlineAt:Date.now()+60000,expectedPromptKey:'prompt',operation:null};
  const answer={...completion,response:'TASK_WAIT 5',goalNativeVerified:true,goalNativeUserId:'user',goalNativeResponse:'TASK_WAIT\n5'};
  assert.equal((await h.send(answer)).ok,true);
  const goal=h.storage['chatgpt-goal:'+url];
  assert.equal(goal.lastCompletionKey,'prompt|answer','literal newline is not a wait marker');
  assert.equal(goal.taskWait,null);assert.equal(goal.phase,'paused');assert.equal(goal.pendingCompletion.key,'prompt|answer');
}
{
  const h=boot({moved:true});
  await h.send({type:'CHATGPT_OPERATION_WARNING',url,operationId:'wrong',response:'Rename failed',sessionTitle:'Target'});
  assert.equal(h.notices.length,0,'an unproven cross-chat warning is rejected');
  await h.send({type:'CHATGPT_OPERATION_WARNING',url,operationId:'handoff-op',response:'Rename failed',sessionTitle:'Target'});
  assert.equal(h.notices.length,1,'exact saved handoff warning survives navigation away');
  assert.equal(h.storage['chatgpt-status:'+url],undefined);assert.equal(h.storage['chatgpt-status:'+other],undefined,'warning cannot change either chat status');
}
{
  const h=boot({legacy:true});
  await h.events.click('chatgpt-prompt-bound:7:10');
  assert.equal(h.focuses,2,'notification click waits for legacy migration before locating its source');
  assert.ok(h.cleared.includes('chatgpt-prompt-bound:7:10'));
}
console.log('Notification recovery: storage-failure delivery, operation-bound moved warnings and click-before-migration passed.');

for(const failure of [false,true]) {
  let listener:Function=()=>{},reply:any=null,resume:()=>void=()=>{};
  const resumed=new Promise<void>(resolve=>{resume=resolve;});
  const context=createContext({chrome:{runtime:{onMessage:{addListener:(fn:Function)=>{listener=fn;}}}},
    console:{error(){}},AudioContext:class {
      state='suspended';currentTime=0;destination={};
      constructor(){if(failure)throw Error('Synthetic audio initialization failure');}
      resume(){return resumed;}
      createOscillator(){return {frequency:{value:0},connect(){},start(){},stop(){}};}
      createGain(){return {gain:{setValueAtTime(){},exponentialRampToValueAtTime(){}},connect(){}};}
    }});
  runInContext(readFileSync('extension/offscreen.js','utf8'),context);
  assert.equal(listener({type:'PLAY_COMPLETION_SOUND'},{},(value:any)=>{reply=value;}),true,'the asynchronous sound reply keeps its message channel open');
  await new Promise(setImmediate);
  if(!failure){assert.equal(reply,null,'audio success is not acknowledged before resume completes');resume();await new Promise(setImmediate);}
  assert.deepEqual({...reply},{ok:!failure},'the offscreen reply reports the actual audio result');
}
console.log('Notification delivery: total-failure retry, shared in-flight ACK, partial/unknown dedupe, Goal silence and real audio ACK passed.');
