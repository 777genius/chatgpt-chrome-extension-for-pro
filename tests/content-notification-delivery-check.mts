import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
const source=readFileSync('extension/content-script.js','utf8');
const code=source.slice(source.indexOf('  function sendCompletion('),source.indexOf('  // Late first-turn allocation'));
async function fixture(replies:any[],stale=false){
 const snapshot={promptKey:'prompt',assistantKey:'answer',response:'Completed fixture'};
 const attempt={id:'attempt',token:1,path:'/c/test',requestId:'request',startedAt:10,goalNativeVerified:true,goalNativeResponse:'TASK_WAIT\n5'};
 let calls=0;const timers:Array<()=>void>=[];
 const world=createContext({completionDelivery:null,lastSentFingerprint:'',completionAttempt:attempt,watchToken:1,
 __chatgptNotifierAttemptId:'attempt',__chatgptNotifierRequestId:'request',runtimeAvailable:()=>true,
 location:{pathname:'/c/test',href:'https://chatgpt.com/c/test'},document:{title:'Fixture'},isGenerating:()=>false,currentErrors:()=>[],latestPromptSnapshot:()=>snapshot,
 audit:async()=>{},consumeDuration:()=>123,runtimeMessage:async(payload:any)=>{calls++;assert.equal(payload.goalNativeResponse,'TASK_WAIT\n5');return replies.shift();},
 setTimeout:(fn:()=>void)=>{timers.push(fn);return timers.length;},clearTimeout:()=>{},deferredTaskObserver:null,renameHandoff:async()=>{}});
 runInContext(code,world);world.snapshot=snapshot;world.attempt=attempt;
 runInContext('sendCompletion(snapshot,attempt);sendCompletion(snapshot,attempt)',world);
 const settle=()=>new Promise(r=>setImmediate(r));await settle();assert.equal(calls,1,'in-flight notification deduplicated');
 if(stale)world.watchToken=2;
 while(timers.length){timers.shift()!();await settle();}
 const before=calls;runInContext('sendCompletion(snapshot,attempt)',world);await settle();
 assert.equal(calls,before,'settled/unknown/exhausted delivery remains locally deduplicated');
 return {calls,world};
}
assert.equal((await fixture([{ok:false,retryable:true},{ok:true}])).calls,2);
assert.equal((await fixture(Array(3).fill({ok:false,retryable:true}))).calls,3,'proven failures bounded to three notification attempts');
assert.equal((await fixture([undefined])).calls,1,'unknown ACK cannot repeat OS notification');
assert.equal((await fixture([{ok:false,retryable:true}],true)).calls,1,'obsolete watcher cannot retry');
assert.equal((await fixture([{ok:false}])).calls,1,'permanent refusal not retried');
const good=await fixture([{ok:true}]);assert.equal(good.world.lastSentFingerprint,'prompt|answer|Completed fixture');
const turnsCode=source.slice(source.indexOf('  function turnNodes()'),source.indexOf('  function roleOf('));
const outer={parentElement:null},inner={parentElement:outer},live={parentElement:null},hidden={parentElement:null};
const context=createContext({pageRoot:()=>({querySelectorAll:(selector:string)=>{assert.match(selector,/search-unit-key\$=/);return [hidden,outer,inner,live];}}),isElementVisible:(node:unknown)=>node!==hidden});
runInContext(turnsCode,context);assert.deepEqual(Array.from(runInContext('turnNodes()',context)),[outer,live],'visible native units survive hidden fallback; nested row deduplicated in DOM order');
console.log('Content notification delivery: bounded ACK retries, stale fences, visible ordered turn union passed.');
