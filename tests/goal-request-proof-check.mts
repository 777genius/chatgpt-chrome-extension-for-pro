import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';import {createContext,runInContext} from 'node:vm';
const ctx=createContext({TextDecoder,Uint8Array});runInContext(readFileSync('extension/goal-request-proof.js','utf8'),ctx);
const read=runInContext('ChatGPTGoalRequestProof.read',ctx);
const body={action:'next',messages:[{id:'synthetic-user-id-001',author:{role:'user'},content:{content_type:'text',parts:['Exact original goal']}}],secret:'must never be copied'};
const details=(value:unknown)=>({requestBody:{raw:[{bytes:new TextEncoder().encode(JSON.stringify(value)).buffer}]}});
assert.deepEqual(JSON.parse(JSON.stringify(read(details(body)))),{userId:'synthetic-user-id-001',userText:'Exact original goal'});
for(const value of [{...body,action:'continue'},{...body,messages:[...body.messages,...body.messages]},
 {...body,messages:[{...body.messages[0],author:{role:'assistant'}}]},
 {...body,messages:[{...body.messages[0],content:{content_type:'text',parts:['first','second']}}]},
 {...body,messages:[{...body.messages[0],content:{content_type:'text',parts:['x'.repeat(10001)]}}]}])assert.equal(read(details(value)),null);
assert.equal(read({requestBody:{raw:[{bytes:new Uint8Array(262145).buffer}]}}),null);
assert.equal(read({requestBody:{raw:[{file:'not read'}]}}),null);assert.equal(read({}),null);
for(const id of [1234567890123456,['synthetic-user-id-001'],{id:'synthetic-user-id-001'},null]) {
 const invalid=details({...body,messages:[{...body.messages[0],id}]});
 for(const method of ['read','readHandoff','readUserIdentity'])
  assert.equal(runInContext('ChatGPTGoalRequestProof.'+method,ctx)(invalid),null,'non-string IDs cannot become consent or identity');
}
console.log('Goal request proof: bounded exact user-only body, ambiguous/non-text/oversize refusal and no unrelated body storage passed.');

const identity=runInContext('ChatGPTGoalRequestProof.readUserIdentity',ctx);
const idOnly={userId:body.messages[0].id};
for(const value of [body,{...body,messages:[{...body.messages[0],content:{content_type:'multimodal_text',parts:[{asset_pointer:'synthetic-file'}]}}]},
 {...body,messages:[{...body.messages[0],content:{content_type:'text',parts:['x'.repeat(10001)]}}]},
 {...body,messages:[{...body.messages[0],content:undefined}]}])assert.deepEqual(JSON.parse(JSON.stringify(identity(details(value)))),idOnly);
for(const value of [{...body,action:'continue'},{...body,messages:[...body.messages,...body.messages]},
 {...body,messages:[{...body.messages[0],id:1234567890123456}]},
 {...body,messages:[{...body.messages[0],id:'short'}]},
 {...body,messages:[{...body.messages[0],id:'x'.repeat(65)}]},
 {...body,messages:[{...body.messages[0],author:{role:'assistant'}}]}])assert.equal(identity(details(value)),null);
for(const raw of [[{bytes:new Uint8Array(262145).buffer}],[{file:'synthetic'}],[{bytes:new Uint8Array([255]).buffer}]])assert.equal(identity({requestBody:{raw}}),null);
const bytes=new TextEncoder().encode(JSON.stringify(body)),cut=Math.floor(bytes.length/2);
assert.deepEqual(JSON.parse(JSON.stringify(identity({requestBody:{raw:[{bytes:bytes.slice(0,cut).buffer},{bytes:bytes.slice(cut).buffer}]}}))),idOnly);
assert.equal(read(details({...body,messages:[{...body.messages[0],content:{content_type:'multimodal_text',parts:['not consent']}}]})),null);
console.log('Request identity: bounded unique next-user ID only; text/file consent readers remain unchanged.');

const wireId='ABCDEF01-2345-6789-ABCD-EF0123456789',wireUrl='https://chatgpt.com/c/'+wireId.toLowerCase();
assert.deepEqual(JSON.parse(JSON.stringify(identity(details({...body,conversation_id:wireId})))),{...idOnly,conversationId:wireId.toLowerCase()});
assert.deepEqual(JSON.parse(JSON.stringify(read(details({...body,conversation_id:wireId})))),{userId:body.messages[0].id,userText:'Exact original goal'},'wire identity never expands Goal consent output');
for(const conversation_id of [null,undefined,'local-chatgpt:alias','abcdef01','https://chatgpt.com/c/'+wireId,wireId+'-extra',2,{},wireId.replace('A','Z')])
 assert.deepEqual(JSON.parse(JSON.stringify(identity(details({...body,conversation_id})))),idOnly,'invalid wire conversation cannot create a canonical URL');

const worker=readFileSync('extension/service-worker.js','utf8');
const beforeSource=worker.slice(worker.indexOf('chrome.webRequest.onBeforeRequest.addListener'),worker.indexOf('chrome.webRequest.onCompleted.addListener'));
async function wireStart(conversation_id:unknown,documentUrl='https://chatgpt.com/',withGoal=false,options:Record<string,any>={}) {
 const data:Record<string,any>={},receipts=new Map<number,any>();let listener:(d:any)=>void,captured:any;
 const c=createContext({URL,TextDecoder,Uint8Array,CHATGPT_REQUEST_FILTER:{urls:[]},isAnswerStreamRequest:()=>true,
  statusReceipt:()=>({epoch:'wire-fixture',order:1}),manualRequestReceiptsByTab:receipts,rememberRequestReceipt:async()=>{},
  goalRequestObservations:new Map(),stageObservedGoalFollowup:async()=>{},observeSubmittedGoalRequest:async()=>{},markChatLoading:async()=>({}),broadcastChatStatus:async()=>{},signalConversationRequestEvent:async()=>{},
  journalRequest:async(kind:string,d:any,wire?:{url:string;userId:string})=>{captured={kind,wire,documentUrl:d.documentUrl};return {sequence:1,sourceUrl:d.documentUrl};},
  chrome:{storage:{local:{get:async(k:string)=>structuredClone({[k]:data[k]}),set:async(v:any)=>Object.assign(data,structuredClone(v))}},
   tabs:{get:async()=>({id:7,url:wireUrl}),sendMessage:async()=>{throw Error('No dispatch authorized in wire capture fixture');}},scripting:{executeScript:async()=>[{result:true}]},webRequest:{onBeforeRequest:{addListener:(fn:typeof listener)=>{listener=fn;}}}}});
 for(const name of ['handoff-title','completion-checkpoint','goal-request-proof'])runInContext(readFileSync('extension/'+name+'.js','utf8'),c);
 if(withGoal) {
  for(const name of ['goal-policy','goal-store'])runInContext(readFileSync('extension/'+name+'.js','utf8'),c);
  runInContext("const goalController=ChatGPTGoalStore.create({storage:chrome.storage.local,tabs:chrome.tabs,appendJournal:async()=>({ok:true}),now:()=>1002,uuid:()=> 'wire-goal-arm'});",c);
  await runInContext("goalController.composerArm({tabId:7,url:'https://chatgpt.com/'})",c);
  c.goalIntent={tabId:7,url:'https://chatgpt.com/',armId:'wire-goal-arm',eventAt:1002,text:body.messages[0].content.parts[0],baselineKey:''};
  await runInContext('goalController.composerIntent(goalIntent)',c);
  runInContext(worker.slice(worker.indexOf('function observeSubmittedGoalRequest('),worker.indexOf('// Submitted-body evidence survives')),c);
 }
 runInContext(beforeSource,c);
 const intentUrl=options.intentUrl??documentUrl;
 c.intent={url:intentUrl,at:options.intentAt??999,baselineKey:intentUrl==='https://chatgpt.com/'?'':new URL(intentUrl).pathname+'|old'};
 await runInContext('completionCheckpointIntent(7,intent)',c);
 const submitted=options.userId===undefined?body:{...body,messages:[{...body.messages[0],id:options.userId}]};
 const input={...details({...submitted,conversation_id}),tabId:7,requestId:'wire-request',timeStamp:withGoal?1003:1000,documentUrl:options.missingDocument?undefined:documentUrl,initiator:options.missingDocument?'https://chatgpt.com':undefined};
 const original=Array.from(new Uint8Array(input.requestBody.raw[0].bytes));listener!(input);await new Promise<void>(resolve=>setImmediate(resolve));
 assert.deepEqual(Array.from(new Uint8Array(input.requestBody.raw[0].bytes)),original,'capturing source never mutates the request');
 return {cp:await runInContext('completionCheckpointRead(7)',c),receipt:receipts.get(7),captured,c};
}
for(const documentUrl of ['https://chatgpt.com/','https://chatgpt.com/c/different-observed']) {
 const f=await wireStart(wireId,documentUrl);assert.equal(f.cp.url,documentUrl);assert.equal(f.cp.requestSourceUrl,documentUrl);
 assert.equal(f.receipt.url,documentUrl==='https://chatgpt.com/'?'':documentUrl);
 assert.deepEqual(JSON.parse(JSON.stringify(f.captured.wire)),{url:wireUrl,userId:idOnly.userId});assert.equal(f.captured.documentUrl,documentUrl);
 assert.equal(f.cp.submittedUserId,idOnly.userId);
 assert.equal(f.cp.baselineKey,documentUrl==='https://chatgpt.com/'?'':new URL(documentUrl).pathname+'|old','wire evidence preserves original trusted send-page intent');
}
for(const value of [null,undefined,'local-chatgpt:alias','invalid']) {
 const f=await wireStart(value);assert.equal(f.cp.url,'https://chatgpt.com/');assert.equal(f.captured.wire,undefined);
}
console.log('Captured wire evidence: exact UUID/user metadata only; receipt/checkpoint/Goal intent keep original document route and request bytes.');

{
 const f=await wireStart(wireId,'https://chatgpt.com/',true);
 const pending=await runInContext('goalController.composerGet({tabId:7})',f.c);
 assert.equal(pending.phase,'intent');assert.equal(pending.url,'https://chatgpt.com/');
 assert.equal(pending.request.url,'https://chatgpt.com/','actual request observer retains ROOT consent despite additive wire destination');
 f.c.binding={tabId:7,armId:pending.id,url:wireUrl,requestId:'wire-request',startedAt:1003,promptKey:new URL(wireUrl).pathname+'|native-user',
  userId:idOnly.userId,userText:body.messages[0].content.parts[0],userSentAtMs:1004,firstTurn:true,nativeVerified:true};
 assert.equal((await runInContext('goalController.composerBind(binding)',f.c)).ok,true);
 assert.equal((await runInContext('goalController.get(binding.url)',f.c)).phase,'waiting');
 assert.equal(f.cp.baselineKey,'','quick-final ROOT checkpoint retains its trusted empty baseline');
}
console.log('Additive wire evidence preserves actual ROOT Goal intent/request/native binding and quick-final empty baseline.');

// A missing document URL must not lose a saved-chat baseline whose trusted
// intent and captured outgoing conversation/user identities agree exactly.
for(const missingDocument of [false,true]) {
 const f=await wireStart(wireId,'https://chatgpt.com/',false,{intentUrl:wireUrl,missingDocument});
 assert.equal(f.cp.url,wireUrl,'matching saved intent and captured wire recover observation routing');
 assert.equal(f.cp.baselineKey,new URL(wireUrl).pathname+'|old');
 assert.equal(f.cp.requestSourceUrl,'https://chatgpt.com/','original document/send-page source remains immutable');
 assert.equal(f.receipt.url,'','Goal consent and handoff receipt retain the original ROOT document semantics');
 assert.equal(f.captured.documentUrl,missingDocument?undefined:'https://chatgpt.com/');
}
for(const options of [{intentUrl:'https://chatgpt.com/c/other'}, {intentUrl:wireUrl,intentAt:-9001},
 {intentUrl:wireUrl,intentAt:1001}, {intentUrl:wireUrl,userId:'short'}]) {
 const f=await wireStart(wireId,'https://chatgpt.com/',false,options);
 assert.equal(f.cp.url,'https://chatgpt.com/');assert.equal(f.cp.baselineKey,null);
}
for(const conversation of [null,'invalid']) {
 const f=await wireStart(conversation,'https://chatgpt.com/',false,{intentUrl:wireUrl});
 assert.equal(f.cp.url,'https://chatgpt.com/');assert.equal(f.cp.baselineKey,null);
}
{
 const documentUrl='https://chatgpt.com/c/different-observed';
 const f=await wireStart(wireId,documentUrl,false,{intentUrl:wireUrl});
 assert.equal(f.cp.url,documentUrl,'wire cannot replace an explicit conflicting document route');assert.equal(f.cp.baselineKey,null);
}
console.log('Saved-chat checkpoint source: exact captured wire plus fresh saved intent recovers baseline; ROOT consent, receipts, conflicts and stale/invalid identities stay fenced.');
