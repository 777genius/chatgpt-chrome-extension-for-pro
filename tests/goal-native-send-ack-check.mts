import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
const url='https://chatgpt.com/c/native-ack-fixture',baseline='/c/native-ack-fixture|before',prompt='/c/native-ack-fixture|native-user';
const source=readFileSync('extension/service-worker.js','utf8');
const helper=source.slice(source.indexOf('async function confirmNativeGoalSend('),source.indexOf('async function bindNativeManualSupplement('));
type Value=Record<string,any>;
function fixture() {
 const text='Long goal with paragraphs\n\nOriginal objective, full link https://example.test/task\nAdditional user instructions';
 const data:Value={['chatgpt-goal:'+url]:{id:'goal',url,phase:'clicked',operation:{id:'operation',tabId:7,kind:'continuation',createdAt:1000,status:'clicked',baselineKey:baseline,text}}};
 let request:Value|null={requestId:'actual-request',startedAt:1100,url,operationId:'operation'},live=url,afterProbe:(()=>void)|null=null;
 let native:Value={ok:true,url,isLatest:true,isReadOnly:false,userId:'native-id',userSentAtMs:1100,userText:text,
  userVisibleText:'Long goal… Show more',promptKey:prompt};
 let proof:Value|null=null,proofReads=0,proofError:Error|null=null,onProof:(()=>void)|null=null;
 const reports:Value[]=[],probes:Value[]=[],completions:Value[]=[];
 const context=createContext({URL,readGoalAckProof:async()=>{proofReads++;if(proofError)throw proofError;onProof?.();return proof;},goalController:{report:async(value:Value)=>{reports.push(value);return {ok:true};},completion:async(value:Value)=>{completions.push(value);return {ok:true};}},
  latestRequestReceipt:async()=>structuredClone(request),inspectCompletedTurn:function(){},ChatGPTGoalPolicy:{canonical:(v:string)=>v===url?url:''},
  chrome:{storage:{local:{get:async(key:string)=>({[key]:structuredClone(data[key])})}},tabs:{get:async()=>({id:7,url:live})},
   scripting:{executeScript:async(options:Value)=>{probes.push(options);const result=structuredClone(native);afterProbe?.();return [{result}];}}}});
 runInContext(readFileSync('extension/goal-policy.js','utf8'),context);runInContext(helper,context);
 const args={url,tabId:7,id:'goal',operationId:'operation',requestId:'actual-request',startedAt:1100};
 return {data,reports,probes,args,completions,proofReads:()=>proofReads,failProof:()=>{proofError=new Error('Full journal unavailable');},onProof:(fn:()=>void)=>{onProof=fn;},setProof:(value:Value)=>{proof=value;},record:()=>data['chatgpt-goal:'+url],native,setRequest:(v:Value|null)=>{request=v;},route:(v:string)=>{live=v;},onProbe:(fn:()=>void)=>{afterProbe=fn;},run:(patch:Value={})=>{context.args={...args,...patch};return runInContext('confirmNativeGoalSend(args)',context) as Promise<Value>;}};
}
{
 const h=fixture();h.failProof();assert.equal((await h.run()).ok,true);assert.equal(h.reports.length,1);
 assert.equal(h.reports[0].newPromptKey,prompt);assert.equal(h.reports[0].status,'confirmed');
 assert.equal(h.proofReads(),0,'exact live receipt/native text/time ACK does not wait for the full journal');
 assert.deepEqual(JSON.parse(JSON.stringify(h.probes[0].args)),[url,true]);
}
{
 const h=fixture();h.record().phase='waiting';h.record().operation=null;
 h.record().lastConfirmedOperation={id:'operation',tabId:7};
 assert.equal((await h.run()).alreadyConfirmed,true,'a separately committed ACK is idempotent');
 assert.equal(h.reports.length,0);assert.equal(h.probes.length,0);assert.equal(h.completions.length,0);
 for(const patch of [{id:'other'},{operationId:'other'},{tabId:8}])assert.equal((await h.run(patch)).ok,false);
}
for(const patch of [{userText:'Wrong native text'},{userSentAtMs:-10000},{userId:''},{promptKey:baseline},{isLatest:false},{isReadOnly:true},{url:'https://chatgpt.com/c/other'}]) {
 const h=fixture();Object.assign(h.native,patch);assert.equal((await h.run()).ok,false);assert.equal(h.reports.length,0);
}
for(const request of [null,{requestId:'actual-request',startedAt:1100,url},{operationId:'new-manual-operation',requestId:'actual-request',startedAt:1100,url},
 {operationId:'operation',requestId:'other',startedAt:1100,url},{operationId:'operation',requestId:'actual-request',startedAt:900,url}]) {
 const h=fixture();h.setRequest(request);assert.equal((await h.run()).ok,false);assert.equal(h.reports.length,0);assert.equal(h.probes.length,0);
}
{
 const h=fixture();h.onProbe(()=>h.setRequest({requestId:'new-manual',startedAt:1200,url}));assert.equal((await h.run()).ok,false);assert.equal(h.reports.length,0,'a newer manual request with identical text cannot acknowledge the older consumed Goal operation');
}
for(const mutate of [(h:ReturnType<typeof fixture>)=>{h.record().operation.id='replaced';},(h:ReturnType<typeof fixture>)=>{h.record().operation.text='replaced';},
 (h:ReturnType<typeof fixture>)=>{h.record().phase='blocked';},(h:ReturnType<typeof fixture>)=>h.route('https://chatgpt.com/c/other')]) {
 const h=fixture();h.onProbe(()=>mutate(h));assert.equal((await h.run()).ok,false);assert.equal(h.reports.length,0);
}
{
 const h=fixture();h.native.userText='Long goal [link](https://example.test/task)';h.native.userVisibleText=h.record().operation.text;
 h.failProof();
 assert.equal((await h.run()).ok,true,'bound native visible text can prove a known rich serialization without consulting collapsed DOM');
 assert.equal(h.proofReads(),0);
}
{
 const h=fixture();h.failProof();h.setRequest({...h.args,url:'',operationId:'operation'});
 assert.equal((await h.run()).ok,true,'exact operation/request/time still permits the existing empty receipt URL case');
 assert.equal(h.proofReads(),0);
}
{
 const h=fixture();h.native.userText='Native rich serialization';h.native.userVisibleText='Collapsed';
 h.setProof({submittedText:h.native.userText});
 assert.equal((await h.run()).ok,true,'known receipt retains the immutable rich serialization fallback');
 assert.equal(h.proofReads(),1);assert.equal(h.probes.length,2,'native state is refreshed after awaiting historical proof');
}
// Correlation derives only from the worker's committed request-start event.
{
 const data:Value={};const ctx=createContext({chrome:{storage:{local:{get:async(k:string)=>({[k]:structuredClone(data[k])}),set:async(v:Value)=>Object.assign(data,structuredClone(v))}}}});
 runInContext(readFileSync('extension/request-receipts.js','utf8'),ctx);
 await runInContext(`rememberRequestReceipt(7,{requestId:'actual-request',startedAt:1100,receipt:{epoch:'fixture',order:1},url:${JSON.stringify(url)}})`,ctx);
 assert.equal(await runInContext("bindRequestOperationReceipt(7,'wrong',1100,'operation')",ctx),false);
 assert.equal(await runInContext("bindRequestOperationReceipt(7,'actual-request',1000,'operation')",ctx),false);
 assert.equal(await runInContext("bindRequestOperationReceipt(7,'actual-request',1100,'operation')",ctx),true);
 assert.equal(await runInContext("bindRequestOperationReceipt(7,'actual-request',1100,'other')",ctx),false);
 assert.equal((await runInContext("readRequestReceipt(7,{requestId:'actual-request'})",ctx)).operationId,'operation');
}
console.log('Native Goal send ACK: collapsed DOM independent, exact worker operation/request/time/user proof, late races and durable correlation passed.');

for(const change of [{manualStartedAt:1200},{manualPending:{requestId:'manual-newer'}}]) {
 const h=fixture();Object.assign(h.record(),change);assert.equal((await h.run()).ok,false);assert.equal(h.reports.length,0);
}
{
 const h=fixture();h.record().phase='blocked';h.native.userText='Native escaped [literal](https://example.test/task)';
 h.setProof({submittedText:h.native.userText,request:{requestId:'actual-request',startedAt:1100,url,operationId:'operation'}});
 h.setRequest(null);
 Object.assign(h.native,{turnStatus:'complete',generating:false,hasError:false,assistantCompleted:true,
  assistantPhase:'final_answer',assistantKey:'done',goalResponse:'GOAL_COMPLETE',goalRawExact:true});
 assert.equal((await h.run()).ok,true,'a durable actual serialization confirms the old click after its cache disappears');
 assert.equal(h.proofReads(),1);assert.equal(h.probes.length,1,'missing-receipt history is loaded before its native probe');
 assert.equal(h.proofReads(),1);assert.equal(h.probes.length,1,'missing receipt proof precedes the native inspection');
 assert.equal(h.reports[0].nativeConfirmed,true);assert.equal(h.completions.length,1,'a completion that preceded ACK recovery is processed once by the coordinator');
}
{
 const h=fixture();h.record().phase='blocked';h.record().operation.status='reserved';
 assert.equal((await h.run()).ok,false);assert.equal(h.reports.length,0,'a blocked preparation has no proven click to acknowledge');
}
{
 const h=fixture();h.record().phase='blocked';h.native.userText='Changed URL https://example.test/wrong';
 h.setProof({submittedText:'Original URL https://example.test/task'});
 assert.equal((await h.run()).ok,false);assert.equal(h.reports.length,0,'receipt comparison is exact and does not discard link targets');
}
// A throttled renderer may timestamp its accepted message long before the
// browser starts its request. The durable one-click interval replaces guessing.
for(const at of [2000,2500,3000]) {
 const h=fixture();h.setRequest({requestId:'actual-request',startedAt:20000,url,operationId:'operation'});
 h.native.userSentAtMs=at;
 h.setProof({submittedText:h.record().operation.text,sendWindow:{notBefore:2000,notAfter:3000},
  request:{requestId:'actual-request',startedAt:20000,url,operationId:'operation'}});
 assert.equal((await h.run({startedAt:20000})).ok,true,'accepted within the exact committed authorization/click window');
 assert.equal(h.proofReads(),1);assert.equal(h.probes.length,2,'historical fallback refreshes native evidence after the journal read');
}
for(const at of [1999,3001]) {
 const h=fixture();h.setRequest({requestId:'actual-request',startedAt:20000,url,operationId:'operation'});
 h.native.userSentAtMs=at;
 h.setProof({submittedText:h.record().operation.text,sendWindow:{notBefore:2000,notAfter:3000},
  request:{requestId:'actual-request',startedAt:20000,url,operationId:'operation'}});
 assert.equal((await h.run({startedAt:20000})).ok,false,'an earlier repeated payload or a later send cannot borrow this click');
 assert.equal(h.reports.length,0);
}

{
 const h=fixture();h.onProbe(()=>{h.record().phase='waiting';h.record().operation=null;h.record().lastConfirmedOperation={id:'operation',tabId:7};});
 assert.equal((await h.run()).alreadyConfirmed,true,'observer ACK committed during sender inspection remains successful');
 assert.equal(h.reports.length,0);assert.equal(h.completions.length,0,'duplicate sender does not process the answer again');
}
for(const scenario of ['native-user','native-text','new-request','route','operation']) {
 const h=fixture();h.native.userText='Native rich serialization';h.native.userVisibleText='Collapsed';
 h.setProof({submittedText:h.native.userText});
 h.onProof(()=>{
  if(scenario==='native-user')h.native.userId='';
  if(scenario==='native-text')h.native.userText='Newer message';
  if(scenario==='new-request')h.setRequest({operationId:'manual',requestId:'later',startedAt:1200,url});
  if(scenario==='route')h.route('https://chatgpt.com/c/other');
  if(scenario==='operation')h.record().operation.id='new-operation';
 });
 assert.equal((await h.run()).ok,false,scenario+' changed while historical proof was loading');
 assert.equal(h.proofReads(),1);assert.equal(h.probes.length,2);assert.equal(h.reports.length,0);
}

for(const [offset,accepted] of [[10000,true],[10001,false],[NaN,false]] as const) {
 const h=fixture();h.native.userSentAtMs=1100+offset;
 assert.equal((await h.run()).ok,accepted,'live ACK uses the shared finite native clock boundary');
 assert.equal(h.reports.length,accepted?1:0);
}
