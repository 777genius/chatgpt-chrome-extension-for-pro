import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
const worker=readFileSync('extension/service-worker.js','utf8');
const start=worker.indexOf("  if (message?.type === 'CHATGPT_INSPECT_ERROR') {");
const end=worker.indexOf("  if (['CHATGPT_HANDOFF_GET'",start);
assert.ok(start>=0&&end>start);
const url='https://chatgpt.com/c/example';
const journal={ok:true,storageError:'',meta:{sequence:7,journalFloor:5,journalPrunedCount:3},events:[
  {sequence:2,recordedAt:100},{sequence:5,recordedAt:1000000},{sequence:6,recordedAt:1000100},{sequence:7,recordedAt:1000200}]};
const messages=[{role:'user',text:'Goal',id:'u',sentAtMs:1120000},{role:'assistant',text:'Progress',id:'a'}];
async function run(options:{gap?:boolean;old?:boolean;changed?:boolean;storageError?:boolean}={}) {
  const snapshot=structuredClone(journal);
  if(options.gap)snapshot.events.splice(2,1);
  if(options.storageError)snapshot.storageError='unavailable';
  const captured=structuredClone(messages);if(options.old)captured[0].sentAtMs=1000001;
  const context=createContext({URL,inspectChatError:()=>{},chrome:{scripting:{executeScript:async()=>[{result:{action:'new-chat',messages:captured,historyLoaded:true,incomplete:false}}]},tabs:{get:async()=>({url:options.changed?'https://chatgpt.com/c/changed':url})}},readJournal:async()=>snapshot});
  runInContext(readFileSync('extension/goal-policy.js','utf8'),context);
  runInContext(readFileSync('extension/handoff-title.js','utf8'),context);
  runInContext(readFileSync('extension/handoff-history.js','utf8'),context);
  runInContext(`globalThis.invoke=(message,sender,sendResponse)=>{${worker.slice(start,end)} }`,context);
  return await new Promise<any>(resolve=>context.invoke({type:'CHATGPT_INSPECT_ERROR',captureHistory:true,alertIndex:0},{tab:{id:7,url},frameId:0},resolve));
}
const valid=await run();assert.equal(valid.ok,true);assert.equal(valid.action,'new-chat');assert.equal(valid.incomplete,false);assert.deepEqual(Array.from(valid.messages,(e:any)=>e.id),['u','a']);
for(const scenario of ['gap','old','changed','storageError'] as const)assert.equal((await run({[scenario]:true})).ok,false,scenario);
console.log('Handoff inspection: compacted contiguous history succeeds only with recent bound messages; gaps, old turns, route changes and storage errors fail closed.');
