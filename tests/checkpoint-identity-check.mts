import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
const source=readFileSync('extension/service-worker.js','utf8');
const code=source.slice(source.indexOf('async function recoverCompletionSenderIdentity('),source.indexOf('// Notification-only recovery.'));
const url='https://chatgpt.com/c/identity-fixture';
async function fixture(extra:any={}){
 const record={state:'active',url,startedAt:1000,requestId:'request',promptKey:'/c/identity-fixture|fallback-turn-3:0:user',baselineKey:'/c/identity-fixture|fallback-turn-2:0:user'};
 const native={ok:true,isLatest:true,isReadOnly:false,userId:'stable-user',promptKey:record.baselineKey,lastUserSentAtMs:1001};
 const events=[{kind:'request.started',operationId:'op',tabId:7,sourceUrl:url,requestId:'request',eventAt:1000,sequence:1},
  {kind:'send.dispatched',operationId:'op',tabId:7,sourceUrl:url,text:'retry-text',sequence:2},...(extra.events||[])];
 function inspectCompletedTurn(){}
 const fn=new Function('readJournal','chrome','inspectCompletedTurn','completionCheckpointRead',code+';return recoverCompletionSenderIdentity;')(
  async()=>({ok:true,events:extra.noSend?events.filter(e=>e.kind!=='send.dispatched'):events}),
  {tabs:{get:async()=>({url:extra.url||url})},scripting:{executeScript:async(o:any)=>{
    assert.equal(o.args[3],record.startedAt,'use unique native historical-user selection for this request');
    return [{result:{...native,userText:'retry-text',userSentAtMs:1001,...extra.native}}];}}},inspectCompletedTurn,
  async()=>extra.race?{...record,requestId:'new'}:record);
 return fn(7,url,record,native);
}
assert.equal((await fixture()).nativeUserId,'stable-user');
for(const extra of [{noSend:true},{native:{userText:'different'}},{native:{ok:false}},
 {native:{userId:'old-user'}},{native:{isLatest:false}},{native:{userSentAtMs:1002}},{race:true},
 {url:'https://chatgpt.com/c/other'},{events:[{kind:'request.started',operationId:'new',tabId:7,sourceUrl:url,requestId:'new',eventAt:1100,sequence:3}]}])
 assert.equal(await fixture(extra),null,JSON.stringify(extra));
console.log('Checkpoint identity: unique native request user plus exact accepted sender payload; missing sends, stale users, races and newer requests fail closed.');

// The actual producer holds the actual per-tab checkpoint queue while the
// writer commits its source event + checkpoint in one batch. No second CP set.
const canonicalIdentitySource=source.slice(source.indexOf('async function bindCompletionNativeIdentity('),source.indexOf('// Legacy checkpoints'));
type SourceValue=Record<string,any>;
function sourceFixture(realWriter=false) {
 const canonical='https://chatgpt.com/c/root-source-proof',id='synthetic-source-user-001',key='chatgpt-completion-checkpoint:7';
 const data:SourceValue={},sets:SourceValue[]=[],cache=new Map<number,SourceValue>();
 let native:SourceValue,tabUrl=canonical,live=true,probes=0,writes=0,wakes=0,listener:(message:SourceValue,sender:SourceValue,reply:(result:SourceValue)=>void)=>unknown;
 let beforeNative:(()=>Promise<void>)|null=null,writerEntered:()=>void=()=>{},writerRelease:Promise<void>|null=null;
 const storage={get:async(k:string|string[])=>structuredClone(Object.fromEntries((Array.isArray(k)?k:[k]).map(name=>[name,data[name]]))),set:async(v:SourceValue)=>{sets.push(structuredClone(v));Object.assign(data,structuredClone(v));}};
 const context=createContext({URL,chrome:{runtime:{getManifest:()=>({version:'fixture'}),onMessage:{addListener:(fn:typeof listener)=>{listener=fn;}}},storage:{local:storage},tabs:{get:async()=>({url:tabUrl})},
  scripting:{executeScript:async(options:SourceValue)=>{probes++;if(beforeNative){const f=beforeNative;beforeNative=null;await f();}return [{result:structuredClone(native)}];}}},
  manualRequestReceiptsByTab:cache,latestRequestReceipt:async()=>cache.get(7)||null,goalRecoveryProof:()=>()=>live,
  journalIngressSnapshot:()=>({}),inspectCompletedTurn:()=>{},pumpTaskWaits:async()=>{wakes++;},console,reconcileDetachedReply:async()=>({changed:false}),
  reconcileFailedCompletionLoading:async()=>({changed:false}),readChatStatus:async()=>({revision:1,status:{kind:'loading',eventAt:1000,receipt:{epoch:'fixture',order:1}}}),
  appendJournal:async()=>({ok:true}),resumePendingRequestStarts:()=>{},
  recordCanonicalRequestSource:async(args:SourceValue)=>{
   writes++;writerEntered();if(writerRelease)await writerRelease;
   if(!args.proofStillCurrent()||JSON.stringify(data[key])!==JSON.stringify(args.expectedCheckpoint))return {ok:false};
   assert.equal(args.submittedUserId,id);assert.equal(args.nextCheckpoint.nativeUserSentAtMs,1001);
   const sequence=22;await storage.set({[key]:{...args.nextCheckpoint,sourceBindingSequence:sequence},
    ['synthetic-source-event:'+sequence]:{kind:'request.source_bound',sourceUrl:canonical,userId:id}});
   return {ok:true,sequence};
  }});
 for(const file of ['goal-policy','completion-checkpoint'])runInContext(readFileSync('extension/'+file+'.js','utf8'),context);
 if(realWriter)runInContext(readFileSync('extension/journal-store.js','utf8'),context);
 runInContext(canonicalIdentitySource,context);
 const run=(text:string,values:SourceValue={})=>{Object.assign(context,values);return runInContext(text,context);};
 const setup=async()=>{
  await run('completionCheckpointStart(7,input)',{input:{url:'https://chatgpt.com/',requestSourceUrl:'https://chatgpt.com/',submittedUserId:id,requestId:'root-request',startedAt:1000}});
  await run('completionCheckpointUpdate(7,input)',{input:{url:canonical,requestId:'root-request',startedAt:1000,baselineKey:'',promptKey:'/c/root-source-proof|native-user'}});
  const sequence=realWriter?(await run("appendJournal({kind:'request.started',sourceUrl:'https://chatgpt.com/',requestId:'root-request',eventAt:1000},{id:7,url:'https://chatgpt.com/'})")).sequence:11;
  await run('completionCheckpointJournalAnchor(7,input)',{input:{requestId:'root-request',startedAt:1000,sequence}});
  cache.set(7,{requestId:'root-request',startedAt:1000,url:'',submittedUserId:id});
  native={ok:true,url:canonical,isLatest:true,isReadOnly:false,promptKey:'/c/root-source-proof|native-user',userId:id,
   lastUserSentAtMs:1001,userSentAtMs:1001,nativeUserRequestIdentity:true,nativeConversationId:'root-source-proof'};
  sets.length=0;
 };
 const bind=()=>run('bindCompletionNativeIdentity(7,canonical,record)',{canonical,record:structuredClone(data[key])});
 return {data,sets,key,cache,run,setup,bind,message:(message:SourceValue)=>{run(source.slice(source.indexOf('chrome.runtime.onMessage.addListener'),source.indexOf('chrome.tabs.onRemoved.addListener')));return new Promise<SourceValue>(resolve=>listener(message,{tab:{id:7,url:tabUrl},frameId:0},resolve));},native:(v:SourceValue)=>Object.assign(native,v),route:(v:string)=>tabUrl=v,live:(v:boolean)=>live=v,
  beforeNative:(fn:()=>Promise<void>)=>beforeNative=fn,count:()=>({probes,writes,wakes}),holdWriter:()=>{
   let release:()=>void=()=>{};writerRelease=new Promise<void>(resolve=>{release=resolve;});
   const entered=new Promise<void>(resolve=>{writerEntered=resolve;});return {entered,release};}};
}
{
 const f=sourceFixture();await f.setup();assert.equal(await f.bind(),true);
 assert.equal(f.data[f.key].sourceBindingSequence,22);assert.equal(f.sets.length,1,'event and CP use one atomic writer batch');
 assert.equal(Object.keys(f.sets[0]).length,2);assert.equal(await f.bind(),false);assert.equal(f.count().probes,1,'already-bound source never busy-probes');assert.equal(f.count().wakes,1,'only a newly committed source wakes the pump outside the CP queue');
}
{
 const f=sourceFixture();await f.setup();const held=f.holdWriter(),binding=f.bind();await held.entered;
 const finishing=f.run("completionCheckpointFinish(7,1000,'complete','root-request')");
 assert.equal(f.data[f.key].state,'active');held.release();assert.equal(await binding,true);assert.equal(await finishing,true);
 assert.equal(f.data[f.key].state,'complete');assert.equal(f.data[f.key].sourceBindingSequence,22,'queued finish preserves the writer metadata');
 assert.equal(f.sets.length,2,'producer does not publish an extra native-only checkpoint');
}
for(const changed of [{userId:'different-source-user-001'},{nativeUserRequestIdentity:false},{nativeConversationId:'local-chatgpt:'},
 {nativeConversationId:'another-conversation'},{lastUserSentAtMs:20000,userSentAtMs:20000},{isLatest:false},{isReadOnly:true}]) {
 const f=sourceFixture();await f.setup();f.native(changed);const before=structuredClone(f.data);assert.equal(await f.bind(),false);
 assert.deepEqual(f.data,before);assert.equal(f.count().writes,0);
}
for(const race of ['route','new-request','receipt','ingress']) {
 const f=sourceFixture();await f.setup();f.beforeNative(async()=>{
  if(race==='route')f.route('https://chatgpt.com/c/other');
  if(race==='new-request')await f.run('completionCheckpointStart(7,input)',{input:{url:'https://chatgpt.com/',requestSourceUrl:'https://chatgpt.com/',submittedUserId:'different-source-user-002',requestId:'new-request',startedAt:1100}});
  if(race==='receipt')f.cache.set(7,{requestId:'new-request',startedAt:1100});
  if(race==='ingress')f.live(false);
 });assert.equal(await f.bind(),false);assert.equal(f.count().writes,0,race);
}
{
 const f=sourceFixture();await f.setup();Object.assign(f.data[f.key],{nativeUserId:'synthetic-source-user-001',nativeUserSentAtMs:1001});
 assert.equal(await f.bind(),true,'native identity without a source receipt can retry the missing typed binding');
}
console.log('Canonical ROOT source producer: exact raw/native identity, serialized atomic checkpoint metadata, later retry and race refusals passed.');

{
 const f=sourceFixture(true);await f.setup();assert.equal(await f.bind(),true);
 const cp=f.data[f.key],event=f.data['chatgpt-journal:event:'+String(cp.sourceBindingSequence).padStart(12,'0')];
 assert.equal(event.kind,'request.source_bound');assert.equal(event.userId,cp.submittedUserId);assert.equal(event.requestId,cp.requestId);
 assert.equal(event.requestSequence,cp.requestSequence);assert.equal(event.sourceUrl,cp.url);
 assert.equal(f.sets.length,1,'actual writer atomically persists typed event, meta and native checkpoint');
 assert.equal(await f.bind(),false,'committed CP prevents a second producer event');
}
console.log('Canonical ROOT source producer integrates with actual serialized journal writer and atomic CP source flag.');

for(const complete of [false,true]) {
 const f=sourceFixture(true);await f.setup();f.native({nativeConversationId:'local-chatgpt:source-alias'});
 if(complete)f.data[f.key].state='complete';
 assert.equal(await f.bind(),true);assert.equal(f.data[f.key].state,complete?'complete':'active');
 assert.equal(f.count().probes,2,'alias source proof is freshly repeated before the writer');
 assert.ok(f.data[f.key].sourceBindingSequence);
}
for(const state of ['failed','stopped']) {
 const f=sourceFixture(true);await f.setup();f.data[f.key].state=state;f.native({nativeConversationId:'local-chatgpt:source-alias'});
 assert.equal(await f.bind(),false);assert.equal(f.count().probes,0);
}
{
 const f=sourceFixture(true);await f.setup();f.native({nativeConversationId:'local-chatgpt:source-alias'});
 f.beforeNative(async()=>{f.beforeNative(async()=>{f.native({nativeConversationId:'local-chatgpt:changed-alias'});});});
 assert.equal(await f.bind(),false);assert.equal(f.data[f.key].sourceBindingSequence,undefined,'changing alias never binds');
}
{
 const f=sourceFixture(true);await f.setup();f.native({nativeConversationId:'local-chatgpt:source-alias'});
 f.beforeNative(async()=>{f.beforeNative(async()=>{await f.run('completionCheckpointStart(7,input)',{input:{url:'https://chatgpt.com/',requestSourceUrl:'https://chatgpt.com/',submittedUserId:'newer-captured-user-001',requestId:'newer-request',startedAt:2000}});});});
 assert.equal(await f.bind(),false);assert.equal(f.data[f.key].requestId,'newer-request');assert.equal(f.data[f.key].sourceBindingSequence,undefined);
}
for(const lane of ['update','restore']) {
 const f=sourceFixture(true);await f.setup();f.data[f.key].state='complete';f.native({nativeConversationId:'local-chatgpt:source-alias'});
 const old=structuredClone(f.data[f.key]);
 await f.message({type:'CHATGPT_COMPLETION_CHECKPOINT',action:lane,url:old.url,startedAt:old.startedAt,requestId:old.requestId,promptKey:old.promptKey,baselineKey:old.baselineKey});
 assert.equal(f.data[f.key].state,'complete');assert.ok(f.data[f.key].sourceBindingSequence,lane+' retries retained COMPLETE CP');
}
{
 const f=sourceFixture(true);await f.setup();Object.assign(f.data[f.key],{url:'https://chatgpt.com/',promptKey:''});
 f.native({nativeConversationId:'local-chatgpt:source-alias',firstTurn:true,firstUserSentAtMs:1001,hasError:false,turnStatus:'complete',
  generating:false,assistantCompleted:true,assistantPhase:'final_answer',assistantId:'answer',assistantKey:'answer-key'});
 const result=await f.message({type:'CHATGPT_COMPLETION_CHECKPOINT',action:'restore',url:'https://chatgpt.com/c/root-source-proof'});
 assert.equal(result.ok,true);assert.equal(f.data[f.key].url,'https://chatgpt.com/c/root-source-proof');
 assert.ok(f.data[f.key].sourceBindingSequence,'the actual URL-allocation branch binds the original ROOT source');
}
console.log('Canonical ROOT source late proof: repeated captured alias, completed CP/update/restore, allocation hook and newer-CP fences passed.');
