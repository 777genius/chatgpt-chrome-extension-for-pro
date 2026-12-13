import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
import {parseHTML} from 'linkedom';
const id='11111111-1111-1111-1111-111111111111',other='22222222-2222-2222-2222-222222222222';
async function fixture(search:string,automatic=false) {
 const {document,window}=parseHTML(readFileSync('extension/journal.html','utf8'));
 const rows=[{sourceUrl:'https://chatgpt.com/c/'+other,text:'other private payload'},
  {sourceUrl:'https://chatgpt.com/c/'+id+'?model=pro',operationId:'op',text:'selected'},
  {operationId:'op',kind:'send.authorized'},
  {targetChatId:id,kind:'handoff.sent'},
  {sourceUrl:'https://evil.invalid/c/'+id,text:'not this origin'}].map((row,i)=>({sequence:i+1,kind:'event',...row}));
 const data:any={'chatgpt-journal:meta':{sequence:rows.length,startedAt:1,retryByChat:{other:'private'},active:{other:'private'},
  tabs:{7:{url:'https://chatgpt.com/c/'+id},8:{url:'https://chatgpt.com/c/'+other},9:{url:'https://chatgpt.com/c/'+id}}},
  ['chatgpt-goal:https://chatgpt.com/c/'+id]:{url:'https://chatgpt.com/c/'+id,id:'saved-goal',goal:'Saved objective',supplements:[{text:'Saved update'}]},
  'chatgpt-goal-composer:7':{id:'saved-arm',url:'https://chatgpt.com/c/'+id,phase:'intent',intent:{text:'Saved pending objective'}},
  'chatgpt-goal-composer:8':{url:'https://chatgpt.com/c/'+other,intent:{text:'other private payload'}},
  'chatgpt-goal-composer:9':{url:'https://chatgpt.com/c/'+other,intent:{text:'other private payload'}}};
 rows.forEach(row=>data['chatgpt-journal:event:'+String(row.sequence).padStart(12,'0')]=row);
 let downloads=0,blob:Blob|undefined,filename='',closed=0;
 const timers:(()=>void)[]=[];
 Object.defineProperty(document,'visibilityState',{value:'hidden',writable:true,configurable:true});
 window.close=()=>{closed++;};
 Object.defineProperty(window.HTMLElement.prototype,'click',{configurable:true,value(){if(this.tagName==='A'){downloads++;filename=this.download;}else this.dispatchEvent(new window.Event('click'));}});
 class TestURL extends URL {static override createObjectURL(value:Blob){blob=value;return 'blob:test';}static override revokeObjectURL(){}}
 let stateFailure=false;
 const storage={get:async(keys:string|string[])=>{if(stateFailure&&typeof keys==='string'&&keys.startsWith('chatgpt-goal:'))throw Error('Synthetic saved-state read unavailable');
  return Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(k=>[k,structuredClone(data[k])]))}};
 const location={search};
 const context=createContext({document,window,URL:TestURL,URLSearchParams,location,Blob,setTimeout:(fn:()=>void)=>{timers.push(fn);return timers.length;},chrome:{runtime:{getManifest:()=>({version:'fixture-version'})},storage:{local:storage}}});
 for(const file of ['journal-reader.js','journal.js'])runInContext(readFileSync('extension/'+file,'utf8'),context);
 const settle=async()=>{for(let i=0;i<20;i++)await new Promise(r=>setImmediate(r));};
 await settle();assert.equal(downloads,automatic?1:0,'only the explicit filtered download entry exports automatically');
 return {document,data,settle,location,failState:()=>{stateFailure=true;},close:()=>{for(const timer of timers.splice(0))timer();},closed:()=>closed,
  result:async()=>blob?JSON.parse(await blob.text()):null,
  export:async()=>{document.getElementById('export')!.click();await settle();return blob?JSON.parse(await blob.text()):null;},downloads:()=>downloads,filename:()=>filename};
}
const f=await fixture('?chat='+id);
assert.equal(f.document.querySelectorAll('article').length,3);
const exported=await f.export();assert.deepEqual(exported.events.map((e:any)=>e.sequence),[2,3,4]);
assert.equal(exported.scope.chatId,id);assert.equal(exported.meta.retryByChat,undefined);assert.equal(exported.meta.active,undefined);
assert.ok(f.filename().includes(id));assert.equal(exported.integrity.complete,true);
assert.ok(!JSON.stringify(exported).includes('other private payload'));
assert.equal(exported.extensionVersion,'fixture-version');assert.equal(exported.goalState.goal.goal,'Saved objective');
assert.equal(exported.goalState.composers.length,1);assert.equal(exported.goalState.composers[0].record.id,'saved-arm');
delete f.data['chatgpt-journal:event:000000000001'];
f.data['chatgpt-journal:event:000000000005']={sequence:99,text:'unrelated damaged payload'};
const partial=await f.export();assert.equal(partial.integrity.complete,false);
assert.deepEqual(partial.integrity.missingRanges,[[1,1]]);assert.deepEqual(partial.integrity.damagedRecords,[{expectedSequence:5}]);
for(const query of ['?chat=','?chat=bad','?chat='+id+'&chat='+other]) {
 const invalid=await fixture(query);assert.equal((invalid.document.getElementById('export') as HTMLButtonElement).disabled,true);
 assert.equal(await invalid.export(),null);assert.equal(invalid.downloads(),0);
}
console.log('Per-chat journal link: exact chat and related operations, scoped metadata, gap reporting, manual download and invalid-link refusal passed.');

for(const kind of ['background','foreground','visited','navigated']) {
 const automatic=await fixture('?chat='+id+'&download=1',true),log=await automatic.result();
 assert.deepEqual(log.events.map((event:any)=>event.sequence),[2,3,4]);assert.equal(log.scope.chatId,id);
 assert.equal(automatic.document.querySelectorAll('article').length,0,'background export does not also render the entire log');
 assert.ok(!JSON.stringify(log).includes('other private payload'));
 if(kind==='foreground')Object.defineProperty(automatic.document,'visibilityState',{value:'visible'});
 if(kind==='visited') {
  Object.defineProperty(automatic.document,'visibilityState',{value:'visible'});automatic.document.dispatchEvent(new automatic.document.defaultView!.Event('visibilitychange'));
  Object.defineProperty(automatic.document,'visibilityState',{value:'hidden'});automatic.document.dispatchEvent(new automatic.document.defaultView!.Event('visibilitychange'));
 }
 if(kind==='navigated')automatic.location.search='?chat='+other;
 automatic.close();assert.equal(automatic.closed(),kind==='background'?1:0,'only an untouched background helper can close itself');
}
{
 const unavailable=await fixture('?chat='+id);unavailable.failState();const log=await unavailable.export();
 assert.equal(log.goalState.ok,false);assert.match(log.goalState.error,/read unavailable/);assert.equal(log.goalState.goal,undefined,'failed reads must not look like missing Goals');
 assert.deepEqual(log.events.map((event:any)=>event.sequence),[2,3,4],'state diagnostics do not prevent journal export');
}
for(const search of ['?download=1','?chat=bad&download=1','?chat='+id+'&download=1&download=1']) {
 const invalid=await fixture(search);assert.equal(invalid.downloads(),0,'download flags cannot export an unscoped or ambiguous journal');
}
