import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
import {parseHTML} from 'linkedom';
const url='https://chatgpt.com/c/12345678-1234-1234-1234-123456789abc',tab={id:7,url},uid='synthetic-goal-user-001',promptKey=new URL(url).pathname+'|'+uid;
const worker=readFileSync('extension/service-worker.js','utf8');
const start=worker.indexOf('    const prepareEvent=async()=>{',worker.indexOf("message?.type === 'CHATGPT_LOG_EVENT'")),end=worker.indexOf('    prepareEvent().catch(',start);
{
 const strip=worker.indexOf('    const {retryUserId:untrustedRetryUserId',worker.indexOf("message?.type === 'CHATGPT_LOG_EVENT'")),
  through=worker.indexOf('\n',strip);
 for(const kind of ['retry.planned','retry.send_intent']) {
  const ctx=createContext({message:{event:{kind,retryUserId:uid,legacyRetryProof:{kind:'confirmed-goal',userId:uid},wireSourceUrl:url,wireUserId:uid,wireSourceProof:'captured-conversation-id'}}});
  const sanitized=runInContext(worker.slice(strip,through)+'\nevent',ctx);
  for(const key of ['retryUserId','legacyRetryProof','wireSourceUrl','wireUserId','wireSourceProof'])assert.equal(sanitized[key],undefined,kind+' cannot forge worker proof');
 }
}
async function fixture() {
 const data:Record<string,any>={};let now=100000,receipt:any=null,hook:(()=>void)|null=null;
 const storage={get:async(keys:any)=>structuredClone(Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(k=>[k,data[k]]))),set:async(v:any)=>Object.assign(data,structuredClone(v))};
 const native={ok:true,url,isLatest:true,isReadOnly:false,nativeUserRequestIdentity:true,hasError:true,userId:uid,promptKey,
  userText:'Synthetic authorized Goal continuation',userSentAtMs:101000,lastUserSentAtMs:101000,nativeConversationId:new URL(url).pathname.split('/').at(-1)};
 const surface={action:'retry',deliveryUserSentAtMs:101000};
 const chrome={runtime:{getManifest:()=>({version:'fixture'})},storage:{local:storage},tabs:{get:async()=>tab},scripting:{executeScript:async(input:any)=>{
  hook?.();return [{result:structuredClone(input.func===context.inspectChatError?surface:native)}];}}};
 const context:any=createContext({chrome,URL,console,Date:class extends Date{static now(){return now;}},
  sender:{tab},inspectCompletedTurn:()=>{},inspectChatError:()=>{},ChatGPTHandoffTitle:{chatUrl:(v:string)=>v},
  latestRequestReceipt:async()=>receipt,completionCheckpointRead:async()=>structuredClone(data['chatgpt-completion-checkpoint:7']),
  goalController:{get:async()=>structuredClone(data['chatgpt-goal:'+url])}});
 for(const name of ['journal-store','goal-recovery-journal'])runInContext(readFileSync('extension/'+name+'.js','utf8'),context);
 runInContext('function goalRecoveryProof(rows,url){return ()=>rows.every(r=>!journalIngressChanged(r,7,url));}',context);
 runInContext(worker.slice(worker.indexOf('async function prepareConfirmedGoalRetryEvent('),worker.indexOf('async function recoverCancelledReasoningRetry(')),context);
 runInContext(worker.slice(worker.indexOf('async function recoverCancelledReasoningRetry('),worker.indexOf('async function recoverNoClickRetry(')),context);
 const call=(code:string,args:Record<string,any>={})=>{Object.assign(context,args);return runInContext(code,context);};
 const append=(event:any,target=tab)=>call('appendJournal(event,target)',{event,target});
 await call("initializeJournal('fixture')");
 const prior={sourceUrl:url,operationId:'legacy-retry',promptKey:'/c/retry-goal-successor|old',attemptId:'90000',requestId:'old'};
 await append({...prior,kind:'retry.planned'});await append({...prior,kind:'retry.send_intent',text:'Old retry'});
 await append({...prior,kind:'send.authorized',text:'Old retry'});await append({...prior,kind:'send.dispatched',text:'Old retry'});
 await append({...prior,kind:'retry.clicked'});await append({...prior,kind:'retry.confirmed'});await append({...prior,kind:'retry.finished',clicked:true,confirmed:true});
 now=101000;
 const auto={sourceUrl:url,operationId:'goal-send',goalId:'goal',phase:'preparing'};
 await append({...auto,kind:'goal.answer_continue'});await append({...auto,kind:'goal.send_intent',text:native.userText});
 await append({...auto,kind:'send.authorized',text:native.userText});
 const request=await append({...auto,kind:'request.started',requestId:'goal-request',eventAt:now});
 await append({...auto,kind:'send.dispatched',text:native.userText});await append({...auto,kind:'goal.clicked'});
 await append({...auto,kind:'goal.confirmed',phase:'waiting',promptKey});
 data['chatgpt-goal:'+url]={id:'goal',phase:'waiting',expectedPromptKey:promptKey,lastConfirmedOperation:{id:'goal-send',tabId:7},operation:null};
 data['chatgpt-completion-checkpoint:7']={schema:1,state:'active',url,promptKey,requestId:'goal-request',startedAt:now,
  requestSequence:request.sequence,nativeUserId:uid,submittedUserId:uid,nativeUserSentAtMs:now};
 const event={kind:'retry.planned',sourceUrl:url,operationId:'new-retry',promptKey,requestId:'goal-request',attemptId:String(now)};
 runInContext(worker.slice(start,end),context);
 const prepare=()=>call('prepareEvent()',{event});
 return {data,native,surface,prepare,append,event,call,receipt:(value:any)=>receipt=value,hook:(value:()=>void)=>hook=value,clock:(value:number)=>now=value};
}
{
 const f=await fixture(),verified=await f.prepare();
 assert.equal(verified.retryUserId,uid);assert.equal(verified.legacyRetryProof.kind,'confirmed-goal');
 assert.equal((await f.append(verified)).ok,true);
 await f.append({...f.event,kind:'retry.send_intent',text:'Retry current error'});
 assert.equal((await f.append({kind:'send.authorized',sourceUrl:url,operationId:'new-retry',text:'Retry current error'})).ok,true);
 await assert.rejects(()=>f.append({kind:'send.authorized',sourceUrl:url,operationId:'new-retry',text:'Retry current error'}));
 const claims=Object.values(f.data['chatgpt-journal:meta'].retrySendClaims) as any[];
 assert.ok(claims.some(c=>c.operationId==='legacy-retry'&&c.phase==='consumed'&&!c.retryUserId),'old ambiguous claim is retained');
 assert.ok(claims.some(c=>c.operationId==='new-retry'&&c.phase==='consumed'&&c.retryUserId===uid));
}
{
 const f=await fixture();f.call('proveConfirmedGoalRetry=undefined');
 const unverified=await f.prepare();assert.equal(unverified.retryUserId,undefined,'before the durable producer, a missing receipt loses identity');
 await assert.rejects(()=>f.append(unverified),/уже запускался/,'the old consumed legacy claim reproduces the false duplicate');
}
for(const variant of ['wire-alias','typed-alias','foreign-root']) {
 const f=await fixture(),request=Object.values(f.data).find((r:any)=>r?.kind==='request.started'&&r.requestId==='goal-request') as any;
 if(variant.endsWith('alias')) {
  f.native.nativeConversationId='local-chatgpt:observed-alias';
  Object.assign(request,{wireSourceProof:'captured-conversation-id',wireSourceUrl:url,wireUserId:uid});
  if(variant==='typed-alias') {
   const cp=f.data['chatgpt-completion-checkpoint:7'];cp.requestSourceUrl='https://chatgpt.com/';
   await f.call('recordCanonicalRequestSource(input)',{input:{tabId:7,url,expectedCheckpoint:structuredClone(cp),nextCheckpoint:structuredClone(cp),submittedUserId:uid,proofStillCurrent:()=>true}});
   // The immutable typed witness is independently sufficient when the older
   // retained request has no additive wire metadata.
   delete request.wireSourceProof;delete request.wireSourceUrl;delete request.wireUserId;
  }
 }
 if(variant==='foreign-root')await f.append({kind:'request.started',sourceUrl:'https://chatgpt.com/',requestId:'foreign',eventAt:101001,
  wireSourceProof:'captured-conversation-id',wireSourceUrl:'https://chatgpt.com/c/abcdef01-2345-6789-abcd-ef0123456789',wireUserId:'different-captured-user-001'},
 {id:8,url:'https://chatgpt.com/'});
 const verified=await f.prepare();assert.equal(verified.retryUserId,uid,variant);assert.equal((await f.append(verified)).ok,true,variant);
}
for(const variant of ['missing-ack','payload','cp','raw','error','surface','clock','alias','receipt','new-request','unknown-root','root-current-wire','foreign-current-wire','race','expired','paused','stopped']) {
 const f=await fixture();
 const own=(kind:string)=>Object.values(f.data).find((r:any)=>r?.operationId==='goal-send'&&r.kind===kind) as any;
 if(variant==='missing-ack')own('goal.confirmed').kind='watcher.started';
 if(variant==='payload')own('send.authorized').text='Other authorized payload';
 if(variant==='cp')f.data['chatgpt-completion-checkpoint:7'].submittedUserId='other';
 if(variant==='raw')f.native.nativeUserRequestIdentity=false;
 if(variant==='error')f.native.hasError=false;
 if(variant==='surface')f.surface.action='new-chat';
 if(variant==='clock')f.native.userSentAtMs++;
 if(variant==='alias')f.native.nativeConversationId='local-chatgpt:unproven';
 if(variant==='receipt')f.receipt({requestId:'conflict'});
 if(variant==='new-request')await f.append({kind:'request.started',sourceUrl:url,requestId:'later',eventAt:101001},{id:8,url});
 if(variant==='unknown-root'||variant==='root-current-wire')await f.append({kind:'request.started',sourceUrl:'https://chatgpt.com/',requestId:'unknown',eventAt:101001,
  ...(variant==='root-current-wire'?{wireSourceProof:'captured-conversation-id',wireSourceUrl:url,wireUserId:'different-captured-user-001'}:{})},{id:8,url:'https://chatgpt.com/'});
 if(variant==='foreign-current-wire')await f.append({kind:'request.started',sourceUrl:'https://chatgpt.com/c/foreign',requestId:'wire-conflict',eventAt:101001,
  wireSourceProof:'captured-conversation-id',wireSourceUrl:url,wireUserId:'different-captured-user-001'},{id:8,url:'https://chatgpt.com/c/foreign'});
 if(variant==='race')f.hook(()=>{f.data['chatgpt-completion-checkpoint:7'].requestId='newer';});
 if(variant==='expired')f.hook(()=>f.clock(105000));
 if(variant==='paused'||variant==='stopped')f.data['chatgpt-goal:'+url].phase=variant;
 const verified=await f.prepare();assert.equal(verified.retryUserId,undefined,variant);
 await assert.rejects(()=>f.append(verified),/уже запускался/,variant+' cannot weaken the consumed claim');
}
for(const race of ['request','cp','payload','foreign-current-wire']) {
 const f=await fixture(),verified=await f.prepare();await f.append(verified);
 await f.append({...f.event,kind:'retry.send_intent',text:'Retry current error'});
 if(race==='request')await f.append({kind:'request.started',sourceUrl:url,requestId:'later',eventAt:101001},{id:8,url});
 if(race==='cp')f.data['chatgpt-completion-checkpoint:7'].requestId='later';
 if(race==='payload')(Object.values(f.data).find((r:any)=>r?.operationId==='goal-send'&&r.kind==='send.dispatched') as any).text='Other';
 if(race==='foreign-current-wire')await f.append({kind:'request.started',sourceUrl:'https://chatgpt.com/c/foreign',requestId:'wire-race',eventAt:101001,
  wireSourceProof:'captured-conversation-id',wireSourceUrl:url,wireUserId:'different-captured-user-001'},{id:8,url:'https://chatgpt.com/c/foreign'});
 await assert.rejects(()=>f.append({kind:'send.authorized',sourceUrl:url,operationId:'new-retry',text:'Retry current error'}),race+' invalidates send grant');
}
{
 const f=await fixture(),verified=await f.prepare();let fired=false;
 const storage=(f.call('chrome') as any).storage.local,original=storage.get;
 storage.get=async(keys:any)=>{
  const result=await original(keys);
  if(!fired&&Array.isArray(keys)&&keys.includes('chatgpt-completion-checkpoint:7')) {
   fired=true;f.call("recordJournalIngress({kind:'request.started',sourceUrl:url},{id:8,url})",{url});
  }
  return result;
 };
 await assert.rejects(()=>f.append(verified),'ingress during authoritative plan validation cannot commit a reservation');
}
console.log('Confirmed Goal successor retry: missing receipt + exact native error/CP/durable send admits one protected retry; old claims, unknown outcomes and races remain fenced.');

for(const variant of ['valid','clicked','planned','grant','budget','cap','newer','null-op','missing-op','missing-cancel','missing-finished']) {
 const f=await fixture(),cancelled={...f.event,operationId:'old-duplicate'};
 if(variant==='null-op')cancelled.operationId=null as any;
 if(variant==='missing-op')delete (cancelled as any).operationId;
 await f.append({...cancelled,operationId:null,kind:'error.detected',action:'retry',error:'Synthetic late delivery error'});
 await f.append({...cancelled,kind:'retry.duplicate_suppressed'});
 if(variant!=='missing-cancel')await f.append({...cancelled,kind:'retry.cancelled'});
 if(variant!=='missing-finished')await f.append({...cancelled,kind:'retry.finished',clicked:variant==='clicked',confirmed:false});
 const before=await f.call('readRetryState(url)',{url});
 if(variant==='planned'||variant==='grant') {
  const meta=f.data['chatgpt-journal:meta'],seq=++meta.sequence;
  f.data['chatgpt-journal:event:'+String(seq).padStart(12,'0')]={...cancelled,schema:1,sequence:seq,tabId:7,
   kind:variant==='planned'?'retry.planned':'send.authorized',recordedAt:101000};
 }
 const summary=f.data['chatgpt-journal:meta'].retryByChat[new URL(url).pathname.split('/').at(-1)!];
 if(variant==='budget')summary.remainingRetries=0;
 if(variant==='cap')summary.cancelledRecoveries=2;
 if(variant==='newer')await f.append({kind:'request.started',sourceUrl:url,requestId:'newer',eventAt:101001},{id:8,url});
 const state=await f.call('recoverCancelledReasoningRetry(7,url)',{url});
 assert.equal(Boolean(state.preparationRecovered),variant==='valid',variant+' recovery admission');
 if(variant==='valid') {
  assert.equal(state.lastPromptKey,'');assert.equal(state.lastAttemptId,'');assert.equal(state.cancelledRecoveries,1);
  for(const field of ['remainingRetries','failures','recentErrors','sameErrorCount'])assert.deepEqual(state[field],before[field],field+' budget/history is preserved');
  const content=readFileSync('extension/content-script.js','utf8'),path=new URL(url).pathname;
  const restored=new Map(),ctx:any=createContext({location:{href:url,pathname:path},Date,Map,Set,globalThis:{},
   retryStates:restored,replacingDraft:false,stoppingRecovery:false,draftRestoreBusy:false,pendingDrafts:new Map(),handoffBusy:false,handoffReconcileBusy:false,handoffRecord:null,
   retryRestoreTask:null,retryRestoreUrl:'',retryRestoreStartedAt:0,retryRestoreGeneration:0,retryRestoredPath:'',retryRestoreNextAt:0,watchToken:0,
   RETRY_WINDOW_MS:120000,runtimeAvailable:()=>true,scheduleErrorCheck:()=>{},visibleErrors:new Set(),
   runtimeMessage:async()=>({ok:true,state})});
  runInContext(content.slice(content.indexOf('  function retryStateReady('),content.indexOf('  function notifyError(')),ctx);
  assert.equal(ctx.retryStateReady(),false);await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(restored.get(path).lastAttempt,'','actual reload-state adapter releases only the proven no-click suppression');
  assert.equal(restored.get(path).restoredPromptKey,'','missing runtime attempt no longer suppresses the native scanner');
  const {document,window}=parseHTML('<main><div data-chatgpt-search-unit-key="current:user" data-message-author-role="user">Synthetic request</div><aside role="alert" class="text-danger">Synthetic native delivery error<button>Retry</button></aside></main>');
  Object.defineProperty(window.Element.prototype,'getClientRects',{value(){return this.isConnected?[{}]:[];}});
  const alert=document.querySelector('aside')!,delegated:any[]=[];let authoritative=state;
  Object.assign(ctx,{document,Number,normalize:(s:string)=>s.replace(/\s+/g,' ').trim(),
   retryState:()=>restored.get(path),stopContext:()=>{},renameHandoff:async()=>{},errorScanTimer:null,
   currentErrors:()=>[alert],errorTextForAlert:()=> 'Synthetic native delivery error',latestPromptSnapshot:()=>({promptKey}),
   recoveryFirstSeen:new Map(),visibleErrors:new Set(),retryReadNotices:new Set(),answerWaitSlot:{cancel(){}},
   RECOVERY_GRACE_MS:0,ERROR_SELECTOR:'aside[role="alert"].text-danger',consumeDuration:()=>null,
   audit:async()=>{},notifyError:()=>{},notifySuppressedError:()=>{},retryTask:Promise.resolve(),
   retryAfterError:async(error:any)=>delegated.push(error),manuallyStoppedRequest:null,beginHandoff:async()=>{},
   runtimeMessage:async(message:any)=>message.type==='CHATGPT_RETRY_STATE'?{ok:true,state:authoritative}:message.type==='CHATGPT_INSPECT_ERROR'?{ok:true,action:'retry',deliveryUserSentAtMs:101000}:
    message.type==='CHATGPT_WAIT'?new Promise(()=>{}):{ok:true}});
  const slice=(a:string,b:string)=>content.slice(content.indexOf(a),content.indexOf(b,content.indexOf(a)));
  runInContext(slice('  async function routeError(','\n  function scheduleHandoffReadiness()')+
   slice('  function handleError(','  function rememberCompletionSendIntent(')+
   slice('  function checkErrors() {','  errorObserver = new MutationObserver('),ctx);
  restored.set(path,{...restored.get(path),lastAttempt:promptKey+'|101000',restoredPromptKey:promptKey});
  ctx.checkErrors();for(let i=0;i<5;i++)await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(delegated.length,0,'persisted duplicate state suppresses the ordinary native-error scanner before recovery');
  const pollStart=content.indexOf("          const result=await runtimeMessage({type:'CHATGPT_RETRY_STATE',url:sourceUrl});"),
   pollEnd=content.indexOf('          scheduleActiveCompletionRecovery();',pollStart)+'          scheduleActiveCompletionRecovery();'.length;
  Object.assign(ctx,{path,sourceUrl:url,state:restored.get(path),scheduleActiveCompletionRecovery:()=>{}});
  runInContext('async function retryReadinessPoll(){'+content.slice(pollStart,pollEnd)+'}',ctx);
  const fingerprintCount=ctx.visibleErrors.size;assert.ok(fingerprintCount>0);
  authoritative={...state,preparationRecovered:false};await ctx.retryReadinessPoll();
  assert.equal(ctx.visibleErrors.size,fingerprintCount,'unproven recovery cannot clear the suppressed native banner');
  authoritative=state;await ctx.retryReadinessPoll();await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(ctx.visibleErrors.size,0,'the actual guarded no-click poll permits only fresh re-observation');
  ctx.checkErrors();for(let i=0;i<5;i++)await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(delegated.length,1,'actual native-error scanner reaches the ordinary retry coordinator after exact recovery');
  const prepared=await f.prepare();assert.equal((await f.append(prepared)).ok,true,'re-observation reaches the protected producer/writer');
  await f.append({...f.event,kind:'retry.send_intent',text:'Retry current error'});
  assert.equal((await f.append({kind:'send.authorized',sourceUrl:url,operationId:'new-retry',text:'Retry current error'})).ok,true);
 }
}
console.log('Persisted duplicate cancellation → bounded exact no-click recovery → actual reload state → protected retry: budgets/caps, unknown clicks, intervening requests and grants remain fenced.');
