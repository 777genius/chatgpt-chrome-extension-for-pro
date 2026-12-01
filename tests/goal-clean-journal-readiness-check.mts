import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';

// A clean, initialized journal may be busy with another tab. That must not
// freeze every Goal snapshot; unresolved or corrupt receipts still fence it.
const worker=readFileSync('extension/service-worker.js','utf8');
const start=worker.indexOf('async function ensureGoalCoordinatorRecovery()');
assert.ok(start>=0);
const readySource=worker.slice(start,worker.indexOf('\nconst goalController=',start));
const goalUrl='https://chatgpt.com/c/goal-ready-fixture';
const goal={id:'saved',url:goalUrl,phase:'paused',operation:null,goal:'Original objective',supplements:[{userText:'Keep clarification'}],deadlineAt:Date.now()+3600000,maxContinuations:30,continuations:3};
async function fixture(receipt:unknown,kind='chatgpt-goal-cas:provisional'){
 const data:Record<string,any>={['chatgpt-goal:'+goalUrl]:structuredClone(goal),[kind]:receipt};
 let releaseStartup!:()=>void,releaseRecovery!:()=>void,recoveryCalls=0,goalReads=0;
 const startup=new Promise<void>(r=>{releaseStartup=r}),recovery=new Promise<void>(r=>{releaseRecovery=r});
 const ctx=createContext({URL,console,GOAL_CAS_RECEIPT:'chatgpt-goal-cas:provisional',RETRY_CAS_RECEIPT:'chatgpt-retry-cas:provisional',
  ensureJournalStartupRecovery:()=>startup,
  recoverProvisionalGoalCAS:async()=>{recoveryCalls++;await recovery;if(receipt===false)throw Error('Uncertain provisional receipt');data[kind]=null;},
  chrome:{storage:{local:{get:async(keys:string|string[])=>{if(typeof keys==='string'&&keys.startsWith('chatgpt-goal:'))goalReads++;return structuredClone(Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(k=>[k,data[k]])));}}}}});
 for(const name of ['goal-policy.js','goal-store.js'])runInContext(readFileSync('extension/'+name,'utf8'),ctx);
 runInContext(readySource,ctx);
 const store=ctx.ChatGPTGoalStore.create({storage:ctx.chrome.storage.local,tabs:{},appendJournal:async()=>{throw Error('Snapshot cannot send or write');},ready:()=>runInContext('ensureGoalCoordinatorRecovery()',ctx)});
 return {store,releaseStartup,releaseRecovery,data,recoveryCalls:()=>recoveryCalls,goalReads:()=>goalReads};
}
for(const absent of [null,undefined]){
 const f=await fixture(absent);let settled=false;
 const result=f.store.get(goalUrl).then((r:any)=>{settled=true;return r});
 await new Promise(r=>setImmediate(r));assert.equal(f.goalReads(),0,'startup recovery remains mandatory');
 f.releaseStartup();await new Promise(r=>setImmediate(r));
 assert.equal(settled,true,'clean Goal snapshots do not wait for the unrelated journal writer');
 assert.equal(f.recoveryCalls(),0);assert.deepEqual(JSON.parse(JSON.stringify(await result)),goal,'objective, clarifications and limits survive');
}
for(const kind of ['chatgpt-goal-cas:provisional','chatgpt-retry-cas:provisional']){
 const f=await fixture({pending:true},kind);f.releaseStartup();let settled=false;
 const result=f.store.get(goalUrl).then((r:any)=>{settled=true;return r});
 await new Promise(r=>setImmediate(r));assert.equal(settled,false);assert.equal(f.recoveryCalls(),1);assert.equal(f.goalReads(),0,'provisional receipts still fence Goal access');
 f.releaseRecovery();assert.deepEqual(JSON.parse(JSON.stringify(await result)),goal);
}
{
 const f=await fixture(false);f.releaseStartup();f.releaseRecovery();
 await assert.rejects(()=>f.store.get(goalUrl),/Uncertain provisional receipt/);
 assert.equal(f.goalReads(),0,'a corrupt false receipt is not mistaken for absence');
}
console.log('Goal readiness: clean snapshots bypass unrelated journal backlog; startup, provisional/corrupt receipts and saved objective/clarifications/limits remain protected.');
