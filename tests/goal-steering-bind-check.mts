import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
const url='https://chatgpt.com/c/synthetic-steering-goal',text='Continue the synthetic objective',userId='11111111-2222-3333-4444-555555555555';
const worker=readFileSync('extension/service-worker.js','utf8');
const binding=worker.slice(worker.indexOf('async function verifySteeringGoalRequest('),worker.indexOf('// An initial native conversation may retain its local alias'));
const journalSource=readFileSync('extension/journal-store.js','utf8');
const ingressSource=journalSource.slice(journalSource.indexOf('const journalIngressByTab ='),journalSource.indexOf('async function hasProvisionalGoalCAS('));
const proofSource=worker.slice(worker.indexOf('function goalRecoveryProof('),worker.indexOf('async function reconcileStoppedGoalPreparation('));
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
 if(kind.startsWith('suffix-')||['prefix-gap','prefix-running','unrelated-tail','unrelated-ingress','journal-ingress','probe-ingress','commit-ingress','receipt-operation','saved-mismatch'].includes(kind))rows[0].sequence=501;
 if(kind==='prefix-running'){native.generating=true;native.turnStatus='in_progress';}
 const peer={sequence:502,kind:'request.started',tabId:8,sourceUrl:'https://chatgpt.com/c/other',requestId:'peer',eventAt:1000300};
 if(kind==='unrelated-tail')rows.push(peer);
 if(kind==='suffix-missing')rows.push({...peer,sequence:503,kind:'watcher.started'});
 if(kind==='suffix-duplicate')rows.push({...rows[0]});
 if(kind==='suffix-peer')rows.push({...peer,sourceUrl:url});
 if(kind==='suffix-observed')rows.push({...peer,observedTabUrl:url});
 if(kind==='suffix-unknown')rows.push({...peer,sourceUrl:'https://chatgpt.com/'});
 if(kind==='suffix-malformed')rows.push({...peer,sequence:502.5});
 if(kind==='suffix-error')rows.push({...peer,kind:'watcher.started',previousWriteError:'Synthetic write failure'});
 if(kind==='receipt-operation')request.operationId='unknown-operation';
 const map=new Map([[7,request]]),observations=new Map();
 if(kind==='observation-failed')observations.set(7,Promise.reject(Error('Synthetic observer failure')));
 const ctx=createContext({URL,Date,crypto:globalThis.crypto,journalFailure:'',manualRequestReceiptsByTab:map,goalRequestObservations:observations,
  latestRequestReceipt:async()=>request,readJournal:async()=>{if(kind==='journal-failed')return {ok:false};if(kind==='journal-ingress')ctx.recordJournalIngress({kind:'request.started',sourceUrl:url},{id:8,url});
   return {ok:true,storageError:kind==='suffix-storage'?'Synthetic storage error':'',events:rows,meta:{sequence:rows.at(-1)!.sequence}};},
  inspectCompletedTurn:()=>null,recoverNativeComposerGoal:async()=>({ok:true,pending:true}),
  chrome:{tabs:{get:async()=>({id:7,url:route})},scripting:{executeScript:async()=>{reads++;if(kind==='changed-route'&&reads===2)route='https://chatgpt.com/c/other';if(kind==='changed-proof'&&reads===2)map.set(7,{...request,requestId:'changed'});if(kind==='changed-native'&&reads===2)return [{result:{...native,userId:'changed'}}];return [{result:{...native}}];}}}});
 for(const file of ['goal-policy','goal-store'])runInContext(readFileSync('extension/'+file+'.js','utf8'),ctx);
 ctx.retryDraftUrl=(value:string)=>ctx.ChatGPTGoalPolicy.canonical(value);
 runInContext(ingressSource+proofSource,ctx);
 const execute=ctx.chrome.scripting.executeScript;
 ctx.chrome.scripting.executeScript=async()=>{const value=await execute();if(reads===2&&['probe-ingress','unrelated-ingress'].includes(kind)){
  const sourceUrl=kind==='probe-ingress'?url:'https://chatgpt.com/c/other';ctx.recordJournalIngress({kind:'request.started',sourceUrl},{id:8,url:sourceUrl});}return value;};
 (ctx as any).options={storage:{get:async(k:string)=>{if(kind==='changed-store-read'&&k.startsWith('chatgpt-goal-composer-binding:'))map.set(7,{...request,requestId:'newer-read'});return structuredClone({[k]:data[k]});},set:async(v:any)=>Object.assign(data,structuredClone(v))},
   tabs:{get:async()=>({id:7,url:route}),sendMessage:async()=>{throw Error('No native send is allowed');}},
   appendJournal:async(e:any)=>{events.push(structuredClone(e));if(kind==='commit-ingress'&&e.kind==='goal.manual_started')ctx.recordJournalIngress({kind:'request.started',sourceUrl:url},{id:8,url});},now:()=>1000200,uuid:()=> 'synthetic-arm'};
 runInContext('const goalController=ChatGPTGoalStore.create(options);',ctx);
 const controller=runInContext('goalController',ctx);
 const arm=await controller.composerArm({tabId:7,url,rules:'Keep exact criteria',maxContinuations:9,maxMinutes:60,armActionAt:1000000});
 await controller.composerIntent({tabId:7,url,armId:arm.record.id,eventAt:1000000,receivedAt:1000200,text,baselineKey:'/c/synthetic-steering-goal|old:0:user'});
 await controller.composerRequest({tabId:7,armId:arm.record.id,requestId:request.requestId,startedAt:request.startedAt,url});
 if(kind==='saved-mismatch')data['chatgpt-goal-composer:7'].request.startedAt++;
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
for(const kind of ['prefix-gap','prefix-running','unrelated-tail','unrelated-ingress']) {
 const f=await fixture(kind);assert.equal(f.result.record?.phase,'waiting',kind+' binds only the exact current steering request');
 assert.equal(f.result.record.manualStart.userSentAtMs,null);assert.equal(f.result.record.manualStart.bindingProof,'request-user-id');
 assert.equal(f.result.record.goal,text);assert.equal(f.result.record.maxContinuations,9);assert.equal(f.result.record.deadlineAt,1000100+60*60000);
 assert.equal(f.result.record.operation,null);assert.equal(f.events.filter(e=>e.kind==='goal.manual_started').length,1);
}
for(const kind of ['automatic','later-request','wrong-user','unbound-unit','old-time','journal-failed','observation-failed','changed-native','changed-proof','changed-route','changed-store-read',
 'suffix-missing','suffix-duplicate','suffix-peer','suffix-observed','suffix-unknown','suffix-malformed','suffix-error','suffix-storage','journal-ingress','probe-ingress','commit-ingress','receipt-operation','saved-mismatch']) {
 const f=await fixture(kind);assert.equal(f.result.record?.phase==='waiting',false,kind+' must not bind a Goal');
 assert.equal(f.data['chatgpt-goal-composer:7'].phase,'intent');assert.equal(f.data['chatgpt-goal:'+url],undefined,kind+' must preserve the unconfirmed intent');
 if(kind!=='commit-ingress')assert.equal(f.events.some(e=>e.kind==='goal.manual_started'),false,kind+' cannot reach a commit attempt');
}
console.log('Steering Goal binding: exact settled manual request/native ID, null native time, no sends, preserved settings and request/operation/journal/native races passed.');
