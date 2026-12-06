import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
const url='https://chatgpt.com/c/synthetic-steering-goal',text='Continue the synthetic objective',userId='11111111-2222-3333-4444-555555555555';
const worker=readFileSync('extension/service-worker.js','utf8');
const binding=worker.slice(worker.indexOf('async function verifySteeringGoalRequest('),worker.indexOf('// An initial native conversation may retain its local alias'));
async function fixture(kind='good') {
 const data:Record<string,any>={},events:any[]=[];let route=url,reads=0;
 const request:any={requestId:'request-one',startedAt:1000100,url,submittedUserId:userId};
 const native:any={ok:true,url,isLatest:true,isReadOnly:false,nativeUserRequestIdentity:true,userId,userText:text,userVisibleText:text,
   userSentAtMs:null,promptKey:'/c/synthetic-steering-goal|first-user:2:user',firstTurn:false,generating:false,turnStatus:'complete',assistantCompleted:false};
 const rows:any[]=[{sequence:1,kind:'request.started',tabId:7,sourceUrl:url,requestId:request.requestId,eventAt:request.startedAt}];
 if(kind==='automatic')rows[0].operationId='unconfirmed-operation';
 if(kind==='later-request')rows.push({sequence:2,kind:'request.started',tabId:7,sourceUrl:url,requestId:'later',eventAt:1000300});
 if(kind==='wrong-user')native.userId='99999999-2222-3333-4444-555555555555';
 if(kind==='unbound-unit')native.nativeUserRequestIdentity=false;
 if(kind==='old-time')native.userSentAtMs=800000;
 const map=new Map([[7,request]]),observations=new Map();
 if(kind==='observation-failed')observations.set(7,Promise.reject(Error('Synthetic observer failure')));
 const ctx=createContext({URL,Date,crypto:globalThis.crypto,manualRequestReceiptsByTab:map,goalRequestObservations:observations,
  latestRequestReceipt:async()=>request,readJournal:async()=>{if(kind==='journal-failed')return {ok:false};return {ok:true,events:rows,meta:{sequence:rows.length}};},
  inspectCompletedTurn:()=>null,recoverNativeComposerGoal:async()=>({ok:true,pending:true}),
  chrome:{tabs:{get:async()=>({id:7,url:route})},scripting:{executeScript:async()=>{reads++;if(kind==='changed-route'&&reads===2)route='https://chatgpt.com/c/other';if(kind==='changed-proof'&&reads===2)map.set(7,{...request,requestId:'changed'});if(kind==='changed-native'&&reads===2)return [{result:{...native,userId:'changed'}}];return [{result:{...native}}];}}}});
 for(const file of ['goal-policy','goal-store'])runInContext(readFileSync('extension/'+file+'.js','utf8'),ctx);
 (ctx as any).options={storage:{get:async(k:string)=>{if(kind==='changed-store-read'&&k.startsWith('chatgpt-goal-composer-binding:'))map.set(7,{...request,requestId:'newer-read'});return structuredClone({[k]:data[k]});},set:async(v:any)=>Object.assign(data,structuredClone(v))},
   tabs:{get:async()=>({id:7,url:route}),sendMessage:async()=>{throw Error('No native send is allowed');}},
   appendJournal:async(e:any)=>events.push(structuredClone(e)),now:()=>1000200,uuid:()=> 'synthetic-arm'};
 runInContext('const goalController=ChatGPTGoalStore.create(options);',ctx);
 const controller=runInContext('goalController',ctx);
 const arm=await controller.composerArm({tabId:7,url,rules:'Keep exact criteria',maxContinuations:9,maxMinutes:60,armActionAt:1000000});
 await controller.composerIntent({tabId:7,url,armId:arm.record.id,eventAt:1000000,receivedAt:1000200,text,baselineKey:'/c/synthetic-steering-goal|old:0:user'});
 await controller.composerRequest({tabId:7,armId:arm.record.id,requestId:request.requestId,startedAt:request.startedAt,url});
 runInContext(binding,ctx);(ctx as any).armId=arm.record.id;
 let result:any;try{result=await runInContext(`bindNativeComposerGoal(7,${JSON.stringify(url)},armId)`,ctx);}catch(e){if(kind==='good')throw e;result={ok:false,error:String(e)};}
 return {result,data,events,controller};
}
{
 const f=await fixture();assert.equal(f.result.ok,true);assert.equal(f.result.record.phase,'waiting');
 assert.equal(f.result.record.goal,text);assert.equal(f.result.record.rules,'Keep exact criteria');assert.equal(f.result.record.maxContinuations,9);
 assert.equal(f.result.record.manualStart.userSentAtMs,null,'no fabricated native timestamp');
 assert.equal(f.result.record.manualStart.bindingProof,'request-user-id');assert.equal(f.result.record.continuations,0);
 assert.equal(f.events.filter(e=>e.kind==='goal.manual_started').length,1);assert.equal(f.events.some(e=>/send_intent|send.authorized/.test(e.kind)),false);
}
for(const kind of ['automatic','later-request','wrong-user','unbound-unit','old-time','journal-failed','observation-failed','changed-native','changed-proof','changed-route','changed-store-read']) {
 const f=await fixture(kind);assert.equal(f.result.record?.phase==='waiting',false,kind+' must not bind a Goal');
 assert.equal(f.events.some(e=>e.kind==='goal.manual_started'),false,kind+' must preserve the unconfirmed intent');
}
console.log('Steering Goal binding: exact settled manual request/native ID, null native time, no sends, preserved settings and request/operation/journal/native races passed.');
