import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
type V=Record<string,any>;
const source=readFileSync('extension/journal-store.js','utf8');
const meta='chatgpt-journal:meta',prefix='chatgpt-journal:event:';
const root='https://chatgpt.com/',target='https://chatgpt.com/c/binding-target';
function fixture() {
 const data:V={};let time=1000,writes=0;
 const storage={get:async(keys:string|string[])=>{
  assert.notEqual(keys,null);return structuredClone(Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(key=>[key,data[key]])));
 },set:async(values:V)=>{writes++;Object.assign(data,structuredClone(values));}};
 let ctx:ReturnType<typeof createContext>;
 const boot=()=>{ctx=createContext({URL,console,chrome:{runtime:{getManifest:()=>({version:'synthetic'})},storage:{local:storage}},
  Date:class extends Date{static now(){return time;}}});runInContext(source,ctx);};boot();
 const append=(event:V,url=root)=>{ctx.event=event;ctx.tab={id:7,url};return runInContext('appendJournal(event,tab)',ctx) as Promise<V>;};
 const start=async()=>{
  await append({kind:'handoff.sending',operationId:'transfer',sourceUrl:'https://chatgpt.com/c/binding-source',targetUrl:root});
  await append({kind:'send.authorized',operationId:'transfer',sourceUrl:root});
 };
 const rows=()=>Object.entries(data).filter(([key])=>key.startsWith(prefix)).map(([,value])=>value as V).sort((a,b)=>a.sequence-b.sequence);
 const request=(details:V)=>{ctx.details=details;return runInContext("journalRequest('request.started',details)",ctx) as Promise<V>;};
 return {data,boot,append,start,rows,request,clock:(value:number)=>{time=value;},writes:()=>writes};
}
{
 const f=fixture();await f.start();f.clock(1100);
 const event={kind:'request.started',requestId:'automatic',eventAt:1100,sourceUrl:root};
 const first=await f.request({tabId:7,requestId:'automatic',timeStamp:1100,documentUrl:root}),original=structuredClone(f.rows().at(-1));
 assert.equal(first.requestId,'automatic');assert.equal(first.eventAt,1100);
 assert.equal(first.operationId,'transfer');
 const binding=structuredClone(f.data[meta].active[7].requestBinding);
 assert.deepEqual(binding,{requestId:'automatic',eventAt:1100,sourceUrl:root,sequence:first.sequence});
 f.boot();f.clock(1200);
 const before=f.writes(),duplicate=await f.request({tabId:7,requestId:'automatic',timeStamp:1100,documentUrl:root});
 assert.equal(duplicate.requestId,'automatic');assert.equal(duplicate.eventAt,1100);
 assert.equal(duplicate.duplicate,true);assert.equal(duplicate.sequence,first.sequence);
 assert.equal(f.writes(),before,'exact replay cannot add another automatic request row');
 assert.equal(f.rows().filter(row=>row.kind==='request.started').length,1);
 const manual=await f.append({kind:'request.started',requestId:'manual',eventAt:1200,sourceUrl:target},target);
 assert.equal(manual.operationId,null);assert.equal(f.rows().at(-1)?.automatic,false);
 const spoof=await f.append({kind:'request.started',requestId:'second',eventAt:1201,sourceUrl:target,operationId:'transfer'},target);
 assert.equal(spoof.operationId,null,'explicit old operation cannot bypass the first-request binding');
 assert.deepEqual(f.data[meta].active[7].requestBinding,binding);
 assert.equal(f.data[meta].active[7].consumed,true,'binding never releases the consumed send fence');
 assert.deepEqual(f.rows().find(row=>row.sequence===first.sequence),original);
 await assert.rejects(f.append({kind:'send.authorized',operationId:'transfer'}),/Повторная/);
 assert.equal((await f.append({kind:'request.failed',requestId:'automatic'},target)).operationId,'transfer');
 assert.equal(f.rows().at(-1)?.sourceUrl,root);
 f.boot();
 assert.equal((await f.append({kind:'request.completed',requestId:'automatic'},target)).operationId,'transfer','terminal replay survives pending-map cleanup and restart');
 assert.equal((await f.append({kind:'request.completed',requestId:'manual'},target)).operationId,null);
 assert.equal((await f.append({kind:'request.failed',requestId:'second',operationId:'transfer'},target)).operationId,null);
}
// Reused IDs with different metadata remain ambiguous, never positive manual
// evidence. Neither conflicting row is allowed to replace the first binding.
for(const changed of [{eventAt:1101},{sourceUrl:target}]) {
 const f=fixture();await f.start();f.clock(1100);
 const first={kind:'request.started',requestId:'automatic',eventAt:1100,sourceUrl:root};
 await f.append(first);const binding=structuredClone(f.data[meta].active[7].requestBinding);
 f.boot();assert.equal((await f.append({...first,...changed})).operationId,'transfer');
 assert.equal(f.rows().filter(row=>row.kind==='request.started').length,2);
 assert.deepEqual(f.data[meta].active[7].requestBinding,binding);
}
{
 const f=fixture();await f.append({kind:'handoff.sending',operationId:'transfer',targetUrl:root});
 assert.equal((await f.append({kind:'request.started',requestId:'before-grant',eventAt:1001,sourceUrl:root,operationId:'transfer'})).operationId,null,
  'an unconsumed intent cannot bind an automatic POST');
 assert.equal(f.data[meta].active[7].requestBinding,null);
}
// Old or malformed consumed entries lack a first-request proof. Keep the
// previous conservative correlation and unknown-send fence for these records.
for(const legacy of [true,false]) {
 const f=fixture();await f.start();
 if(legacy){delete f.data[meta].active[7].requestBindingSchema;delete f.data[meta].active[7].requestBinding;}
 else f.data[meta].active[7].requestBinding={requestId:'damaged'};
 f.boot();assert.equal((await f.append({kind:'request.started',requestId:'later',eventAt:1200,sourceUrl:target},target)).operationId,'transfer');
 assert.equal(f.data[meta].active[7].consumed,true);
}
// Goal sender correlation remains unchanged.
{
 const f=fixture();await f.append({kind:'goal.send_intent',operationId:'goal-op',goalId:'goal',sourceUrl:target},target);
 await f.append({kind:'send.authorized',operationId:'goal-op',sourceUrl:target},target);
 for(const requestId of ['goal-first','goal-second'])assert.equal((await f.append({kind:'request.started',requestId,eventAt:1100,sourceUrl:target},target)).operationId,'goal-op');
}
console.log('PASS: one consumed handoff grant binds one exact POST across restart; later manual requests, replay, conflicting identity, terminal correlation and legacy fences');
