import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
import {setImmediate as nextTurn} from 'node:timers/promises';
const code=readFileSync('extension/content-script.js','utf8');
const start=code.indexOf('  async function routeError('),end=code.indexOf('\n  function scheduleHandoffReadiness()',start);
assert.ok(start>=0&&end>start);
async function run(second:any) {
 const alert={isConnected:true},timers:Function[]=[],state={blocked:false,terminalHandled:false,reason:''};
 const outcomes=[{ok:true,action:'new-chat',messages:[{role:'user',text:'Goal'}]},second,{ok:true,action:'new-chat',messages:[{role:'user',text:'Goal'}]}];
 let handoffs=0,scans=0;
 const ctx=createContext({location:{pathname:'/c/source'},document:{querySelectorAll:()=>[alert]},
  ERROR_SELECTOR:'aside',currentErrors:()=>[alert],errorTextForAlert:()=> 'limit',historyRetryTimer:null,visibleErrors:new Set(),recoveryFirstSeen:new Map(),
  latestPromptSnapshot:()=>({promptKey:'prompt'}),retryState:()=>state,runtimeAvailable:()=>true,
  audit:async()=>{},notifyError:()=>{},notifyOperationWarning:()=>{},scheduleErrorCheck:()=>{},
  setTimeout:(fn:Function)=>{timers.push(fn);return timers.length},
  runtimeMessage:async()=>{scans++;const value=outcomes.shift();if(value==='throw')throw Error('temporary');return value;},
  beginHandoff:async()=>{handoffs++;if(handoffs===1)throw Object.assign(Error('Не удалось получить полные последние сообщения; исходный чат сохранён'),{code:'HANDOFF_HISTORY_PENDING'});}});
 runInContext(code.slice(start,end)+'\nglobalThis.route=routeError;',ctx);
 await ctx.route({fingerprint:'f',response:'limit'},'prompt',alert);
 assert.equal(timers.length,1);assert.equal(handoffs,1);
 timers.shift()!();await nextTurn();await nextTurn();
 if(second?.ok&&second.action==='retry'){
  assert.equal(timers.length,0,'a confirmed changed action stops the historical check');assert.equal(handoffs,1);return;
 }
 assert.equal(timers.length,1,'transient inspection failure is scheduled again');assert.equal(handoffs,1,'no handoff before confirmation');
 timers.shift()!();await nextTurn();await nextTurn();
 assert.equal(handoffs,2,'fresh verified history re-enters the guarded handoff');assert.equal(scans,3);
}
for(const value of [null,{ok:false,action:'unknown'},'throw',{ok:true,action:'new-chat',incomplete:true,messages:[]},{ok:true,action:'retry'}])await run(value);
// A persisted terminal classification must not strand a history wait after
// the extension restarts. Re-observation is once per page; the worker still
// owns the durable handoff claim and enforces single navigation.
for(const reason of ['Требуется новый чат','Неизвестный тип ошибки','Другое ограничение']) {
 const alert={isConnected:true},state={blocked:true,terminalHandled:true,reason};let handoffs=0;
 const ctx=createContext({location:{pathname:'/c/source'},document:{querySelectorAll:()=>[alert]},
  ERROR_SELECTOR:'aside',currentErrors:()=>[alert],errorTextForAlert:()=> 'limit',historyRetryTimer:null,visibleErrors:new Set(),recoveryFirstSeen:new Map(),
  latestPromptSnapshot:()=>({promptKey:'prompt'}),retryState:()=>state,runtimeAvailable:()=>true,
  audit:async()=>{},notifyError:()=>{},notifyOperationWarning:()=>{},scheduleErrorCheck:()=>{},
  runtimeMessage:async()=>({ok:true,action:'new-chat',messages:[{role:'user',text:'Goal'}]}),
  beginHandoff:async()=>{handoffs++;}});
 runInContext(code.slice(start,end)+'\nglobalThis.route=routeError;',ctx);
 await ctx.route({fingerprint:'f',response:'limit'},'prompt',alert);
 await ctx.route({fingerprint:'f',response:'limit'},'prompt',alert);
 assert.equal(handoffs,reason==='Другое ограничение'?0:1,'only a verified new-chat terminal is rechecked once');
}
console.log('Handoff history recheck: transient errors remain observable; changed actions and unconfirmed history never navigate.');
