import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
import {parseHTML} from 'linkedom';

const count=80,prefix='chatgpt-journal:event:';
const data:Record<string,any>={'chatgpt-journal:meta':{sequence:count,startedAt:1000}};
for(let i=1;i<=count;i++)data[prefix+String(i).padStart(12,'0')]={sequence:i,kind:'request.started',recordedAt:i,text:'payload '.repeat(100)};
let oversized=0,downloads=0,blob:Blob|undefined;
const storage={get:async(input:string|string[]|null)=>{
  const keys=input===null?Object.keys(data):Array.isArray(input)?input:[input];
  const rows=Object.fromEntries(keys.filter(k=>k in data).map(k=>[k,structuredClone(data[k])]));
  if(JSON.stringify(rows).length>3500){oversized++;throw Error('Message exceeded maximum allowed size');}
  return rows;
}};
const worker=createContext({URL,chrome:{storage:{local:storage}}});
runInContext(readFileSync('extension/journal-store.js','utf8'),worker);
const result=await runInContext('readJournal()',worker);
assert.deepEqual(Array.from(result.events,(e:any)=>e.sequence),Array.from({length:count},(_,i)=>i+1));
assert.ok(oversized>0,'oversized storage reads are split');

const {document,window}=parseHTML(readFileSync('extension/journal.html','utf8'));
Object.defineProperty(window.HTMLElement.prototype,'click',{configurable:true,value(){if(this.tagName==='A')downloads++;else this.dispatchEvent(new window.Event('click'));}});
const fakeURL={createObjectURL:(value:Blob)=>{blob=value;return 'blob:fixture'},revokeObjectURL:()=>{}};
const context=createContext({location:{search:""},URLSearchParams,document,window,chrome:{storage:{local:storage}},URL:fakeURL,Blob,Date,Number,JSON,Math,setTimeout:()=>0,console});
runInContext(readFileSync('extension/journal-reader.js','utf8'),context);
runInContext(readFileSync('extension/journal.js','utf8'),context);
const wait=async(predicate:()=>boolean)=>{for(let i=0;i<200&&!predicate();i++)await new Promise(r=>setTimeout(r,5));assert.ok(predicate(),'operation must complete')};
await wait(()=>document.querySelectorAll('article').length===count);
document.getElementById('export')!.click();
await wait(()=>downloads===1);
const exported=JSON.parse(await blob!.text());
assert.equal(exported.meta.sequence,count);
assert.deepEqual(exported.events.map((e:any)=>e.sequence),Array.from({length:count},(_,i)=>i+1));
assert.equal(exported.events[0].text,data[prefix+'000000000001'].text);
assert.equal(exported.integrity.complete,true);
delete data[prefix+'000000000001'];delete data[prefix+'000000000002'];
data[prefix+'000000000030']={sequence:999,kind:'damaged',text:'preserve exact original'};
document.getElementById('export')!.click();
await wait(()=>downloads===2);
const partial=JSON.parse(await blob!.text());
assert.equal(partial.integrity.complete,false,'a gap must never produce an apparently complete export');
assert.deepEqual(partial.integrity.missingRanges,[[1,2]]);
assert.deepEqual(partial.integrity.damagedRecords,[{expectedSequence:30,value:{sequence:999,kind:'damaged',text:'preserve exact original'}}]);
assert.deepEqual(partial.events.map((e:any)=>e.sequence),Array.from({length:78},(_,i)=>i+3).filter((i:number)=>i!==30));
assert.match(document.getElementById('status')!.textContent!,/Экспорт неполный/);
console.log('Large journal: bounded reads, ordered export and explicit missing/corrupt record preservation passed.');
