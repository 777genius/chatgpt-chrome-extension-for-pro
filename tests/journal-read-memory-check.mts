import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
const prefix='chatgpt-journal:event:',metaKey='chatgpt-journal:meta';
const data:Record<string,any>={[metaKey]:{sequence:120,startedAt:1,retrySchema:1,handoffSourceClaimSchema:1,retrySendClaimSchema:2}};
for(let i=1;i<=120;i++)data[prefix+String(i).padStart(12,'0')]={schema:1,sequence:i,kind:'fixture.event',recordedAt:i,text:'Synthetic history'};
let batches=0,fail=false,hold=false,held=false,release!:()=>void,entered!:()=>void;
let gate=Promise.resolve(),started=Promise.resolve();
function blockFirstBatch(){hold=true;held=false;gate=new Promise<void>(resolve=>{release=resolve;});started=new Promise<void>(resolve=>{entered=resolve;});}
const ctx=createContext({URL,console,chrome:{runtime:{getManifest:()=>({version:'fixture'})},storage:{local:{
 get:async(keys:string|string[])=>{
  if(fail)throw Error('Synthetic read failure');
  const names=Array.isArray(keys)?keys:[keys];
  const snapshot=structuredClone(Object.fromEntries(names.filter(k=>k in data).map(k=>[k,data[k]])));
  if(Array.isArray(keys)){batches++;if(hold&&!held){held=true;entered();await gate;}}
  return snapshot;
 },set:async(value:Record<string,any>)=>Object.assign(data,structuredClone(value))
}}}});
runInContext(readFileSync('extension/journal-store.js','utf8'),ctx);
const read=()=>runInContext('readJournal()',ctx) as Promise<any>;
blockFirstBatch();const readers=Array.from({length:12},read);await started;release();
const results=await Promise.all(readers);
assert.equal(batches,3,'parallel readers at the same journal barrier must deserialize one full snapshot, not twelve');
for(const result of results){assert.equal(result.events.length,120);assert.strictEqual(result,results[0]);}
const next=await read();assert.notStrictEqual(next,results[0],'settled snapshots are not cached');assert.equal(batches,6);
blockFirstBatch();const old=read();await started;
await runInContext("appendJournal({kind:'fixture.new'})",ctx);
const newer=read();release();
const [before,after]=await Promise.all([old,newer]);
assert.equal(before.meta.sequence,120);assert.equal(after.meta.sequence,121,'a queued write must prevent reuse of an older in-flight read');
assert.equal(after.events.at(-1).kind,'fixture.new');assert.notStrictEqual(before,after);
fail=true;await assert.rejects(read,/Synthetic read failure/);fail=false;
assert.equal((await read()).events.length,121,'a rejected snapshot never poisons future reads');
console.log('Journal memory: twelve concurrent readers share one transient snapshot, no settled/error cache, writes require fresh complete evidence.');
