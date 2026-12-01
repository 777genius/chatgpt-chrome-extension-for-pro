import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';

const source=readFileSync('extension/content-script.js','utf8');
const start=source.indexOf('  async function routeError(');
const end=source.indexOf('\n  function scheduleHandoffReadiness()',start);
assert.ok(start>=0&&end>start);

async function scenario(first:unknown) {
  const fingerprint='error|prompt|failure',seen=new Set([fingerprint]);
  const state={blocked:false,terminalHandled:false},checks:number[]=[],handled:unknown[]=[],auditEvents:unknown[]=[];
  const alert={isConnected:true};
  let result=first;
  const ctx=createContext({location:{pathname:'/c/example'},document:{querySelectorAll:()=>[alert]},
    alert,visibleErrors:seen,recoveryFirstSeen:new Map(),
    runtimeMessage:async()=>result,latestPromptSnapshot:()=>({promptKey:'prompt'}),
    scheduleErrorCheck:(delay:number)=>checks.push(delay),retryState:()=>state,
    audit:async(...args:unknown[])=>auditEvents.push(args),handleError:(...args:unknown[])=>handled.push(args),
    normalize:(value:string)=>value,ERROR_SELECTOR:'aside',notifySuppressedError:()=>{},notifyError:()=>{}});
  runInContext(source.slice(start,end)+'\nglobalThis.route=routeError;',ctx);
  await ctx.route({fingerprint,response:'delivery failed'},'prompt',ctx.alert);
  assert.deepEqual(checks,[30000]);
  assert.equal(seen.has(fingerprint),false,'same visible banner is eligible for reinspection');
  assert.equal(state.blocked,false);assert.equal(state.terminalHandled,false);
  assert.equal(handled.length,0,'unknown inspection result never sends');
  assert.equal(auditEvents.length,0,'temporary inspection failure is not a terminal decision');
  result={ok:true,action:'retry'};
  await ctx.route({fingerprint,response:'delivery failed'},'prompt',ctx.alert);
  assert.equal(handled.length,1,'a later verified action goes through the shared guarded retry');
}
await scenario(null);
await scenario({ok:false,action:'unknown'});
{
  const state={blocked:true,terminalHandled:true,reason:'Неизвестный тип ошибки'};
  let handoffs=0;
  const alert={isConnected:true};
  const ctx=createContext({location:{pathname:'/c/example'},document:{querySelectorAll:()=>[alert]},
    runtimeMessage:async()=>({ok:true,action:'new-chat'}),latestPromptSnapshot:()=>({promptKey:'prompt'}),
    retryState:()=>state,audit:async()=>{},notifyError:()=>{},beginHandoff:async()=>{handoffs++;},
    ERROR_SELECTOR:'aside',visibleErrors:new Set(),recoveryFirstSeen:new Map(),scheduleErrorCheck:()=>{}});
  runInContext(source.slice(start,end)+'\nglobalThis.route=routeError;',ctx);
  await ctx.route({fingerprint:'f',response:'limit'},'prompt',alert);
  await ctx.route({fingerprint:'f',response:'limit'},'prompt',alert);
  assert.equal(handoffs,1,'a formerly unknown native new-chat error may start one guarded handoff');
  assert.equal(state.reason,'Требуется новый чат');
}
{
  const state={blocked:true,terminalHandled:true,reason:'Ранее обработано'};
  let handoffs=0;const alert={isConnected:true};
  const ctx=createContext({location:{pathname:'/c/example'},document:{querySelectorAll:()=>[alert]},
    runtimeMessage:async()=>({ok:true,action:'new-chat'}),latestPromptSnapshot:()=>({promptKey:'prompt'}),
    retryState:()=>state,audit:async()=>{},notifyError:()=>{},beginHandoff:async()=>{handoffs++;},
    ERROR_SELECTOR:'aside',visibleErrors:new Set(),recoveryFirstSeen:new Map(),scheduleErrorCheck:()=>{}});
  runInContext(source.slice(start,end)+'\nglobalThis.route=routeError;',ctx);
  await ctx.route({fingerprint:'f',response:'limit'},'prompt',alert);
  assert.equal(handoffs,0,'unrelated persisted terminal states cannot be bypassed');
}
console.log('Error inspection: transient failure is reinspected without consuming or bypassing retry fences.');
