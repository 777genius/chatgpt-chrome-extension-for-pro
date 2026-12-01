import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
import {parseHTML} from 'linkedom';
const id='11111111-1111-1111-1111-111111111111',other='22222222-2222-2222-2222-222222222222';
async function fixture(search:string) {
 const {document,window}=parseHTML(readFileSync('extension/journal.html','utf8'));
 const rows=[{sourceUrl:'https://chatgpt.com/c/'+other,text:'other private payload'},
  {sourceUrl:'https://chatgpt.com/c/'+id+'?model=pro',operationId:'op',text:'selected'},
  {operationId:'op',kind:'send.authorized'},
  {targetChatId:id,kind:'handoff.sent'},
  {sourceUrl:'https://evil.invalid/c/'+id,text:'not this origin'}].map((row,i)=>({sequence:i+1,kind:'event',...row}));
 const data:any={'chatgpt-journal:meta':{sequence:rows.length,startedAt:1,retryByChat:{other:'private'},active:{other:'private'}}};
 rows.forEach(row=>data['chatgpt-journal:event:'+String(row.sequence).padStart(12,'0')]=row);
 let downloads=0,blob:Blob|undefined,filename='';
 Object.defineProperty(window.HTMLElement.prototype,'click',{configurable:true,value(){if(this.tagName==='A'){downloads++;filename=this.download;}else this.dispatchEvent(new window.Event('click'));}});
 class TestURL extends URL {static override createObjectURL(value:Blob){blob=value;return 'blob:test';}static override revokeObjectURL(){}}
 const storage={get:async(keys:string|string[])=>Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(k=>[k,structuredClone(data[k])]))};
 const context=createContext({document,URL:TestURL,URLSearchParams,location:{search},Blob,setTimeout:()=>0,chrome:{storage:{local:storage}}});
 for(const file of ['journal-reader.js','journal.js'])runInContext(readFileSync('extension/'+file,'utf8'),context);
 const settle=async()=>{for(let i=0;i<20;i++)await new Promise(r=>setImmediate(r));};
 await settle();assert.equal(downloads,0,'a link never starts a download automatically');
 return {document,data,settle,export:async()=>{document.getElementById('export')!.click();await settle();return blob?JSON.parse(await blob.text()):null;},downloads:()=>downloads,filename:()=>filename};
}
const f=await fixture('?chat='+id);
assert.equal(f.document.querySelectorAll('article').length,3);
const exported=await f.export();assert.deepEqual(exported.events.map((e:any)=>e.sequence),[2,3,4]);
assert.equal(exported.scope.chatId,id);assert.equal(exported.meta.retryByChat,undefined);assert.equal(exported.meta.active,undefined);
assert.ok(f.filename().includes(id));assert.equal(exported.integrity.complete,true);
assert.ok(!JSON.stringify(exported).includes('other private payload'));
delete f.data['chatgpt-journal:event:000000000001'];
f.data['chatgpt-journal:event:000000000005']={sequence:99,text:'unrelated damaged payload'};
const partial=await f.export();assert.equal(partial.integrity.complete,false);
assert.deepEqual(partial.integrity.missingRanges,[[1,1]]);assert.deepEqual(partial.integrity.damagedRecords,[{expectedSequence:5}]);
for(const query of ['?chat=','?chat=bad','?chat='+id+'&chat='+other]) {
 const invalid=await fixture(query);assert.equal((invalid.document.getElementById('export') as HTMLButtonElement).disabled,true);
 assert.equal(await invalid.export(),null);assert.equal(invalid.downloads(),0);
}
console.log('Per-chat journal link: exact chat and related operations, scoped metadata, gap reporting, manual download and invalid-link refusal passed.');
