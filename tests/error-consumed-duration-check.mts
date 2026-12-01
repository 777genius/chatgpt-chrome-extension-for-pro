import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
const source=readFileSync('extension/content-script.js','utf8');
const section=(a:string,b:string)=>source.slice(source.indexOf(a),source.indexOf(b,source.indexOf(a)));
const duration=section('  function consumeDuration()','  let activeStatusRequest=');
const checking=section('  function checkErrors() {','  function scheduleErrorCheck(');
const prompt='/c/synthetic-late-error|turn:2:user',text='Synthetic delivery error';
async function scenario(kind='valid') {
 const alert={isConnected:true,querySelector:()=>null},calls:any[]=[],scheduled:number[]=[],routed:any[]=[];
 const ctx=createContext({Date,Number,Map,Set,location:{pathname:'/c/synthetic-late-error'},document:{title:'Synthetic',querySelectorAll:()=>[alert]},
  __chatgptNotifierAttemptId:'200000',__chatgptNotifierRequestId:'current-request',__chatgptNotifierRequestStartedAt:200000,
  retryStateReady:()=>true,runtimeAvailable:()=>true,stopContext:()=>{},replacingDraft:false,pendingDrafts:new Map(),
  errorScanTimer:null,currentErrors:()=>[alert],errorTextForAlert:()=>text,latestPromptSnapshot:()=>({promptKey:prompt}),
  recoveryFirstSeen:new Map([[alert,{identity:'100000|previous',text}]]),visibleErrors:new Set(),
  retryState:()=>({}),watchToken:1,answerWaitSlot:{cancel(){}},RECOVERY_GRACE_MS:3000,ERROR_SELECTOR:'synthetic-alert',
  scheduleErrorCheck:(delay:number)=>scheduled.push(delay),routeError:(e:any)=>routed.push(e),
  runtimeMessage:async(m:any)=>{calls.push(m);if(kind==='request-race')ctx.__chatgptNotifierRequestId='newer-request';if(kind==='stop-race')ctx.watchToken++;return {
   ok:kind!=='transient-proof'||calls.length>1,action:'retry',deliveryUserSentAtMs:kind==='wrong-time'?1:200000,deliveryRequestVerified:kind!=='unverified'};}
 });
 runInContext(duration+checking,ctx);
 ctx.consumeDuration();assert.equal(ctx.__chatgptNotifierRequestStartedAt,null,'the duration clock is consumed before the late banner');
 if(kind==='bad-attempt')ctx.__chatgptNotifierAttemptId='not-a-timestamp';
 if(kind==='missing-request')ctx.__chatgptNotifierRequestId=null;
 if(kind==='stopped')ctx.manuallyStoppedRequest={url:'https://chatgpt.com/c/synthetic-late-error',requestId:'current-request',startedAt:200000};
 ctx.checkErrors();for(let i=0;i<3;i++)await new Promise(r=>setImmediate(r));
 if(kind==='transient-proof') {
  assert.equal(scheduled.length,0,'an active or unverified native turn does not release the inherited error');
  ctx.checkErrors();for(let i=0;i<3;i++)await new Promise(r=>setImmediate(r));
  assert.equal(calls.length,2,'a later periodic scan rechecks the same unchanged error after a transient refusal');
  assert.deepEqual(scheduled,[0]);ctx.checkErrors();assert.equal(routed.length,1);
 }else if(kind==='valid'){
  assert.equal(calls[0].expectedRequestId,'current-request');assert.equal(calls[0].expectedStartedAt,200000);
  assert.deepEqual(scheduled,[0]);ctx.checkErrors();assert.equal(routed.length,1,'the verified late error reaches the existing protected retry router once');
  ctx.checkErrors();assert.equal(routed.length,1,'the same banner is still deduplicated');
 }else {assert.equal(scheduled.length,0,kind+' cannot release the inherited banner');assert.equal(routed.length,0);}
}
for(const kind of ['valid','transient-proof','bad-attempt','missing-request','unverified','wrong-time','request-race','stopped','stop-race'])await scenario(kind);
{
 const start=source.indexOf("  document.addEventListener('click', (event) => {\n    if (!isStopButton");
 const stop=source.slice(start,source.indexOf('\n  function onRuntimeMessage',start));
 let click:((e:any)=>void)|undefined;const messages:any[]=[];
 const ctx=createContext({location:{href:'https://chatgpt.com/c/stop-fixture',origin:'https://chatgpt.com',pathname:'/c/stop-fixture'},
  document:{addEventListener:(_t:string,fn:(e:any)=>void)=>{click=fn;}},isStopButton:()=>true,stoppingRecovery:false,
  ChatGPTHandoffTitle:{chatUrl:(s:string)=>s},__chatgptNotifierRequestStartedAt:null,__chatgptNotifierAttemptId:'200000',
  __chatgptNotifierRequestId:'stopped-request',__chatgptNotifierRequestReceipt:{epoch:'known',order:1},
  statusIndicator:{loadingGeneration:()=>({startedAt:200000,startReceipt:{epoch:'known',order:1}})},
  manuallyStoppedRequest:null,runtimeMessage:async(m:any)=>{messages.push(m);return {ok:true};},
  watchToken:1,answerWaitSlot:{cancel(){}},suppressUntilEpoch:0,deferredObservedStart:0,listeners:{signal:undefined}});
 runInContext(stop,ctx);click!({isTrusted:true,target:{}});
 assert.equal(ctx.manuallyStoppedRequest.startedAt,200000,'Stop survives a consumed duration clock');
 assert.equal(messages.find(m=>m.type==='CHATGPT_GENERATION_STOPPED').requestId,'stopped-request');
}
console.log('Consumed duration: exact receipt-bound late error routes once; missing identity, unverified native state and races remain fenced.');
