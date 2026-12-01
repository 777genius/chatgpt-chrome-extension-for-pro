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
async function run(options:{gap?:boolean;old?:boolean;changed?:boolean;storageError?:boolean;bounded?:boolean;requiredMissing?:boolean;emptyFragment?:boolean;unloaded?:boolean}={}) {
  const snapshot=structuredClone(journal);
  if(options.gap)snapshot.events.splice(2,1);
  if(options.storageError)snapshot.storageError='unavailable';
  const captured=structuredClone(messages);if(options.old)captured[0].sentAtMs=1000001;
  const fallback: Array<{role:string;text:string;id:string;sentAtMs?:number;bodyOmitted?:boolean;textLength?:number;turnId?:string}>=[{role:'assistant',text:'',id:'large-old',bodyOmitted:true,textLength:2000001},
    ...Array.from({length:10},(_,i)=>({role:i%2?'assistant':'user',id:'recent-'+i,text:'Recent '+i,sentAtMs:1120000+i}))];
  if(options.requiredMissing)Object.assign(fallback.at(-1)!,{text:'',bodyOmitted:true,textLength:2000001});
  if(options.emptyFragment) {
    Object.assign(fallback.at(-1)!,{turnId:'latest-turn'});
    fallback.push({role:'assistant',text:'',id:'missing-fragment',turnId:'latest-turn'});
  }
  const result=options.bounded?{action:'new-chat',messages:[],historyCandidates:fallback,historyDiagnostics:{captureTooLarge:true},
    historyLoaded:!options.unloaded,incomplete:true}:{action:'new-chat',messages:captured,historyLoaded:true,incomplete:false};
  const context=createContext({URL,inspectChatError:()=>{},chrome:{scripting:{executeScript:async()=>[{result}]},tabs:{get:async()=>({url:options.changed?'https://chatgpt.com/c/changed':url})}},readJournal:async()=>snapshot});
  runInContext(readFileSync('extension/goal-policy.js','utf8'),context);
  runInContext(readFileSync('extension/handoff-title.js','utf8'),context);
  runInContext(readFileSync('extension/handoff-history.js','utf8'),context);
  runInContext(`globalThis.invoke=(message,sender,sendResponse)=>{${worker.slice(start,end)} }`,context);
  return await new Promise<any>(resolve=>context.invoke({type:'CHATGPT_INSPECT_ERROR',captureHistory:true,alertIndex:0},{tab:{id:7,url},frameId:0},resolve));
}
const valid=await run();assert.equal(valid.ok,true);assert.equal(valid.action,'new-chat');assert.equal(valid.incomplete,false);assert.deepEqual(Array.from(valid.messages,(e:any)=>e.id),['u','a']);
for(const scenario of ['gap','old','changed','storageError'] as const)assert.equal((await run({[scenario]:true})).ok,false,scenario);
console.log('Handoff inspection: compacted contiguous history succeeds only with recent bound messages; gaps, old turns, route changes and storage errors fail closed.');

const bounded=await run({bounded:true});assert.equal(bounded.ok,true);assert.equal(bounded.incomplete,false);
assert.deepEqual(Array.from(bounded.messages,(e:any)=>e.id),Array.from({length:10},(_,i)=>'recent-'+i));
assert.equal(bounded.historyCandidates,undefined,'omitted bodies and raw candidates remain internal');
for(const options of [{requiredMissing:true},{emptyFragment:true},{unloaded:true}]) {
 const refused=await run({bounded:true,...options});assert.equal(refused.incomplete,true);assert.equal(refused.messages.length,0);
}
assert.equal((await run({bounded:true,gap:true})).ok,false,'bounded capture never relaxes journal proof');
