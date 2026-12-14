import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
import {setImmediate as tick} from 'node:timers/promises';
const source=readFileSync('extension/content-script.js','utf8');
const part=source.slice(source.indexOf('  function retryState() {'),source.indexOf('  function notifyError('));
const url='https://chatgpt.com/c/synthetic-retry-observation',path='/c/synthetic-retry-observation';
function fixture() {
 let now=100000,alive=true;
 const pending:{resolve:(v:any)=>void;reject:(e:any)=>void}[]=[],scheduled:number[]=[];
 const ctx:any=createContext({Date:class extends Date{static now(){return now;}},location:{href:url,pathname:path},
  retryRestoredPath:'',retryRestoreTask:null,retryRestoreGeneration:0,retryRestoreStartedAt:0,retryRestoreUrl:'',retryRestoreNextAt:0,
  retryStates:new Map(),visibleErrors:new Set(['retained-banner']),pendingDrafts:new Map(),replacingDraft:false,stoppingRecovery:false,draftRestoreBusy:false,handoffBusy:false,handoffReconcileBusy:false,handoffRecord:null,watchToken:0,
  __chatgptNotifierAttemptId:'100000',__chatgptNotifierRequestId:'native-request',__chatgptNotifierRequestStartedAt:100000,
  RETRY_WINDOW_MS:120000,runtimeAvailable:()=>alive,scheduleErrorCheck:(n=150)=>scheduled.push(n),
  runtimeMessage:()=>new Promise((resolve,reject)=>pending.push({resolve,reject}))});
 runInContext(part,ctx);
 return {ctx,pending,scheduled,ready:(force=false,onUnavailable?:()=>void)=>ctx.retryStateReady(force,onUnavailable),advance:()=>{now+=300000;},dispose:()=>{alive=false;},
  flush:async()=>{for(let i=0;i<4;i++)await tick();},state:()=>ctx.retryStates.get(path)};
}
for(const reject of [false,true]) {
 const f=fixture();assert.equal(f.ready(),false);await f.flush();
 if(reject)f.pending[0].reject(Error('Synthetic transient worker failure'));else f.pending[0].resolve({ok:false});
 await f.flush();assert.equal(f.ctx.retryRestoredPath,'','a failed read is never a restored state');
 assert.equal(f.state(),undefined,'a transport failure must not fabricate a permanent retry block');
 assert.equal(f.scheduled.at(-1),0,'a genuine failed read wakes the notification-only scan');
 let unavailable=0;
 for(let i=0;i<5;i++)f.ready(false,()=>{unavailable++;});await f.flush();
 assert.equal(unavailable,5,'only the failed-read backoff exposes the notice lane');
 assert.equal(f.scheduled.at(-1),30000,'failure retries remain backed off');
 assert.equal(f.pending.length,1,'mutations cannot bypass the failure backoff');
 f.advance();f.ready();await f.flush();f.pending[1].resolve({ok:true,state:{blocked:false,remainingRetries:2}});await f.flush();
 assert.equal(f.ready(),true);assert.equal(f.state().remainingRetries,2);
}
{
 const f=fixture();f.ready();await f.flush();f.advance();f.ready(true);await f.flush();
 assert.equal(f.pending.length,2,'the browser tick supersedes a lost state reply');
 f.pending[1].resolve({ok:true,state:{blocked:true,remainingRetries:0,reason:'Unknown send'}});await f.flush();
 f.pending[0].resolve({ok:true,state:{blocked:false,remainingRetries:4}});await f.flush();
 assert.equal(f.state().blocked,true);assert.equal(f.state().remainingRetries,0,'an obsolete reply cannot release the newer durable block');
}
{
 const f=fixture();f.ready();await f.flush();f.pending[0].resolve({ok:true,state:{blocked:true,remainingRetries:2,reason:'Unconfirmed outcome'}});await f.flush();
 const old=f.state();f.ready(true);await f.flush();assert.equal(f.state(),old,'blocked state remains in force while reinspection runs');
 f.pending[1].resolve({ok:true,state:{blocked:false,remainingRetries:1,preparationRecovered:true,lastPromptKey:'verified-key'}});await f.flush();
 assert.equal(f.state().blocked,false);assert.equal(f.state().remainingRetries,1);assert.equal(f.state().lastAttempt,'');
 assert.equal(f.ctx.visibleErrors.size,0,'only a successful fresh worker proof reopens banner routing');
}
for(const fence of ['route','request','state','disposed','stop']) {
 const f=fixture();f.ready();await f.flush();
 if(fence==='route')f.ctx.location.href='https://chatgpt.com/c/other';
 if(fence==='request')f.ctx.__chatgptNotifierRequestId='new-request';
 if(fence==='state')f.ctx.retryStates.set(path,{blocked:true,remainingRetries:0});
 if(fence==='disposed')f.dispose();
 if(fence==='stop')f.ctx.watchToken++;
 f.pending[0].resolve({ok:true,state:{blocked:false,remainingRetries:4}});await f.flush();
 assert.notEqual(f.ctx.retryRestoredPath,path,fence+' invalidates the old observation');
 assert.notEqual(f.state()?.blocked,false);
}
for(const fence of ['replacingDraft','stoppingRecovery','draftRestoreBusy','handoffBusy','handoffReconcileBusy','savedDraft','retryPreparing','goalPreparationRetry','handoffGoalRetry']) {
 const f=fixture();f.ready();await f.flush();f.pending[0].resolve({ok:true,state:{blocked:true,remainingRetries:0}});await f.flush();
 if(fence==='savedDraft')f.ctx.pendingDrafts.set(path,'Protected draft');else if(['retryPreparing','goalPreparationRetry','handoffGoalRetry'].includes(fence))f.state()[fence]=true;else f.ctx[fence]=true;
 f.ready(true);await f.flush();assert.equal(f.pending.length,1,'active draft/recovery work must not be replaced by a periodic observation');
 assert.equal(f.state().blocked,true);assert.equal(f.state().remainingRetries,0);
}
console.log('Retry observation: failed/lost reads, bounded retry, stale reply/request/route/state fences, authoritative blocked recovery and draft isolation passed.');

{
 const f=fixture();f.ready();await f.flush();f.pending[0].resolve({ok:true,state:{blocked:true,remainingRetries:2}});await f.flush();
 f.ready(true);await f.flush();f.state().remainingRetries=0;
 f.pending[1].resolve({ok:true,state:{blocked:false,remainingRetries:2}});await f.flush();
 assert.equal(f.state().blocked,true);assert.equal(f.state().remainingRetries,0,'in-place budget changes invalidate a stale refresh');
}
{
 const f=fixture();f.ready();await f.flush();f.advance();f.ready(true);await f.flush();
 const newer=f.ctx.retryRestoreTask;
 f.pending[0].resolve({ok:true,state:{blocked:false}});await f.flush();
 assert.equal(f.ctx.retryRestoreTask,newer,'obsolete finally cannot clear the current fetch');
 f.pending[1].resolve({ok:true,state:{blocked:true,remainingRetries:0}});await f.flush();
 f.ready(true);await f.flush();f.pending[2].resolve(null);await f.flush();
 assert.equal(f.state().blocked,true);assert.equal(f.state().remainingRetries,0,'failed refresh preserves durable fences');
}

{
 const f=fixture();f.ready();await f.flush();
 f.pending[0].resolve({ok:false});await f.flush();
 const scheduled=f.scheduled.length;
 f.ready();await f.flush();
 assert.equal(f.pending.length,1,'an earlier coalesced scan must respect the next observation time');
 assert.equal(f.scheduled.length,scheduled+1,'an early wake schedules the remaining wait instead of stranding the state');
 assert.equal(f.scheduled.at(-1),30000);
 f.advance();f.ready();await f.flush();f.pending[1].resolve({ok:true,state:{blocked:true,remainingRetries:0}});await f.flush();
 assert.equal(f.ready(),true,'state observation resumes after a coalesced early wake without discarding the durable block');
}


// The scanner's callback distinguishes real failure from an ordinary pending
// read or a busy retry/handoff. It is not a retry authorization.
{
 const f=fixture();let unavailable=0;const notice=()=>{unavailable++;};
 assert.equal(f.ready(false,notice),false);assert.equal(f.ready(false,notice),false);
 assert.equal(unavailable,0,'initial or in-flight state observation must not paint a failure');
 f.pending[0].resolve({ok:false});await f.flush();
 f.ctx.pendingDrafts.set(path,'protected draft');f.ready(false,notice);
 assert.equal(unavailable,0,'busy local preparation suppresses the notice lane');
 f.ctx.pendingDrafts.clear();f.ready(false,notice);assert.equal(unavailable,1);
 f.advance();f.ready(false,notice);assert.equal(unavailable,2,'the actual prior failure remains observable at the next read boundary');
 f.ready(false,notice);assert.equal(unavailable,2,'the replacement read itself is not another failure');
 f.pending[1].resolve({ok:true,state:{blocked:false,remainingRetries:2}});await f.flush();
 assert.equal(f.ready(false,notice),true);assert.equal(unavailable,2);
}
