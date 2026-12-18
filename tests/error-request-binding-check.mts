import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';

type Value=Record<string,any>;
const worker=readFileSync('extension/service-worker.js','utf8'),start=worker.indexOf("  if (message?.type === 'CHATGPT_INSPECT_ERROR') {");
const end=worker.indexOf("  if (['CHATGPT_HANDOFF_GET'",start);
assert.ok(start>0&&end>start);
const url='https://chatgpt.com/c/error-request-binding-fixture';
function fixture() {
 const receipt:Value={requestId:'synthetic-request',startedAt:50000.75,submittedUserId:'synthetic-user',url:''};
 const native:Value={ok:true,url,isLatest:true,isReadOnly:false,userId:'synthetic-user',userSentAtMs:50000.5,
  hasError:true,generating:false,turnStatus:'complete'};
 const error:Value={action:'retry',messages:[],deliveryUserSentAtMs:50000.5};
 let current:Value|null=receipt,route=url,receiptReads=0,tabReads=0,errorProbes=0,nativeProbes=0,afterNative:(()=>void)|null=null,captureHistory=false;
 const ctx=createContext({URL,console,inspectChatError:function(){},inspectCompletedTurn:function(){},
  ChatGPTHandoffTitle:{chatUrl:(value:string)=>{try{const parsed=new URL(value);return parsed.origin==='https://chatgpt.com'&&/^\/c\/[a-z0-9-]+$/.test(parsed.pathname)?parsed.origin+parsed.pathname:null;}catch{return null;}}},
  latestRequestReceipt:async(tabId:number)=>{assert.equal(tabId,7);receiptReads++;return structuredClone(current);},
  readJournal:async()=>{throw Error('Error metadata binding must not load the journal');},
  chrome:{tabs:{get:async(tabId:number)=>{assert.equal(tabId,7);tabReads++;return {url:route};}},scripting:{executeScript:async(input:Value)=>{
   assert.equal(input.target.tabId,7);assert.equal(input.world,'MAIN');
   if(input.func===ctx.inspectChatError){errorProbes++;assert.deepEqual(Array.from(input.args),[0,captureHistory,null,'','',null,false]);return [{result:structuredClone(error)}];}
   assert.equal(input.func,ctx.inspectCompletedTurn);assert.deepEqual(Array.from(input.args),[url,true]);nativeProbes++;
   const snapshot=structuredClone(native);afterNative?.();return [{result:snapshot}];
  }}}});
 runInContext('function handle(message,sender,sendResponse){'+worker.slice(start,end)+'}',ctx);
 const call=(fields:Value={expectedRequestId:'synthetic-request',expectedStartedAt:50000.75})=>new Promise<Value>(resolve=>{
  captureHistory=Boolean(fields.captureHistory);
  ctx.handle({type:'CHATGPT_INSPECT_ERROR',alertIndex:0,...fields},{tab:{id:7,url},frameId:0},(value:Value)=>resolve(JSON.parse(JSON.stringify(value))));
 });
 return {receipt,native,error,call,route:(value:string)=>{route=value;},current:(value:Value|null)=>{current=value;},afterNative:(fn:()=>void)=>{afterNative=fn;},
  reads:()=>({receiptReads,tabReads,errorProbes,nativeProbes})};
}

for(const phase of ['complete','in_progress']) {
 const h=fixture();h.native.turnStatus=phase;
 const result=await h.call();assert.equal(result.ok,true);assert.equal(result.action,'retry');assert.equal(result.deliveryRequestVerified,true);
 assert.equal(result.deliveryUserSentAtMs,50000.5);assert.equal(h.reads().nativeProbes,1);
}
{
 const h=fixture();Object.assign(h.receipt,{url,tabId:7});h.error.action='new-chat';
 assert.equal((await h.call()).deliveryRequestVerified,true,'the exact current request also binds a native terminal delivery error');
}
for(const change of [
 (h:ReturnType<typeof fixture>)=>h.current(null),
 (h:ReturnType<typeof fixture>)=>h.receipt.requestId='another-request',
 (h:ReturnType<typeof fixture>)=>h.receipt.startedAt=50000.76,
 (h:ReturnType<typeof fixture>)=>h.receipt.submittedUserId='',
 (h:ReturnType<typeof fixture>)=>h.receipt.tabId=8,
 (h:ReturnType<typeof fixture>)=>h.receipt.url='https://chatgpt.com/c/another-fixture',
 (h:ReturnType<typeof fixture>)=>h.native.ok=false,
 (h:ReturnType<typeof fixture>)=>h.native.url='https://chatgpt.com/c/another-fixture',
 (h:ReturnType<typeof fixture>)=>h.native.isLatest=false,
 (h:ReturnType<typeof fixture>)=>h.native.isReadOnly=true,
 (h:ReturnType<typeof fixture>)=>h.native.userId='another-user',
 (h:ReturnType<typeof fixture>)=>{h.native.userSentAtMs=70000;h.error.deliveryUserSentAtMs=70000;},
 (h:ReturnType<typeof fixture>)=>h.native.userSentAtMs=null,
 (h:ReturnType<typeof fixture>)=>h.native.hasError=false,
 (h:ReturnType<typeof fixture>)=>h.native.generating=true,
 (h:ReturnType<typeof fixture>)=>h.error.deliveryUserSentAtMs=50000.6,
 (h:ReturnType<typeof fixture>)=>h.error.deliveryUserSentAtMs=null,
 (h:ReturnType<typeof fixture>)=>h.error.action='unknown',
 (h:ReturnType<typeof fixture>)=>h.route('https://chatgpt.com/c/another-fixture'),
 (h:ReturnType<typeof fixture>)=>h.afterNative(()=>{h.receipt.requestId='newer-request';}),
 (h:ReturnType<typeof fixture>)=>h.afterNative(()=>{h.receipt.startedAt=50001;}),
 (h:ReturnType<typeof fixture>)=>h.afterNative(()=>{h.receipt.operationId='new-binding';}),
 (h:ReturnType<typeof fixture>)=>h.afterNative(()=>h.route('https://chatgpt.com/c/another-fixture'))
]) {
 const h=fixture();change(h);assert.deepEqual(await h.call(),{ok:false,action:'unknown'},'unbound or changed request cannot confirm a banner');
}
for(const fields of [{expectedRequestId:'synthetic-request'},{expectedStartedAt:50000.75},
 {expectedRequestId:'',expectedStartedAt:50000.75},{expectedRequestId:'synthetic-request',expectedStartedAt:'50000.75'},
 {expectedRequestId:'synthetic-request',expectedStartedAt:NaN},{expectedRequestId:null,expectedStartedAt:50000.75}]) {
 const h=fixture();assert.deepEqual(await h.call(fields),{ok:false,action:'unknown'});assert.equal(h.reads().errorProbes,0,'partial expected bindings cannot fall back to legacy inspection');
}
{
 const h=fixture();h.current(null);h.native.generating=true;h.route('https://chatgpt.com/c/another-fixture');
 const result=await h.call({});assert.equal(result.ok,true);assert.equal(result.action,'retry');assert.equal(result.deliveryRequestVerified,undefined);
 assert.deepEqual(h.reads(),{receiptReads:0,tabReads:0,errorProbes:1,nativeProbes:0},'unbound legacy inspection retains its existing behavior');
}
console.log('Error request binding: exact expected receipt, native latest writable error/user/time, unchanged receipt/route, partial-input refusal and legacy behavior passed without journal reads or sends.');


// A null clock is never a generic retry witness. The deferred terminal
// history probe may instead require both the exact captured server user and
// the independently bound visible error row.
for(const variant of ['valid','alias','no-route-alias','wrong-user','wrong-entry','wrong-error-url','wrong-clock','unbound','retry','unrequested-history','newer-request']) {
 const h=fixture(),fields:Value={expectedRequestId:h.receipt.requestId,expectedStartedAt:h.receipt.startedAt,captureHistory:true};
 Object.assign(h.native,{userSentAtMs:null,lastUserSentAtMs:null,nativeUserRequestIdentity:true,nativeConversationId:new URL(url).pathname.split('/').at(-1)});
 Object.assign(h.error,{action:'new-chat',deliveryUserSentAtMs:null,recoveryBinding:{kind:'user',url,entryId:'bound-entry',userId:h.receipt.submittedUserId}});
 if(variant==='alias'||variant==='no-route-alias'){h.native.nativeConversationId='local-chatgpt:synthetic';if(variant==='alias')h.receipt.url=url;}
 if(variant==='wrong-user')h.error.recoveryBinding.userId='different';
 if(variant==='wrong-entry')h.error.recoveryBinding.entryId='';
 if(variant==='wrong-error-url')h.error.recoveryBinding.url='https://chatgpt.com/c/another';
 if(variant==='wrong-clock')h.native.lastUserSentAtMs=50000;
 if(variant==='unbound')h.native.nativeUserRequestIdentity=false;
 if(variant==='retry')h.error.action='retry';
 if(variant==='unrequested-history')fields.captureHistory=false;
 if(variant==='newer-request')h.afterNative(()=>{h.receipt.requestId='changed';});
 const result=await h.call(fields),accepted=variant==='valid'||variant==='alias';
 assert.equal(result.ok,accepted,variant);
 assert.equal(result.deliveryRequestProof,accepted?'request-user-id':undefined,variant);
 if(accepted){assert.equal(result.deliveryRequestVerified,true);assert.equal(result.deliveryUserSentAtMs,null);}
}
