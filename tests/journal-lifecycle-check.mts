import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';

type Value=Record<string,any>;
const source=readFileSync('extension/journal-store.js','utf8');
const url='https://chatgpt.com/c/journal-lifecycle-fixture',goalKey='chatgpt-goal:'+url;
const metaKey='chatgpt-journal:meta',eventKey=(n:number)=>'chatgpt-journal:event:'+String(n).padStart(12,'0');
function fixture(initial:Value={}) {
 const data:Value=structuredClone(initial),logs:any[][]=[];
 let manifests=0,writes=0,manifestFails=true,failure:'none'|'read'|'before'|'after'='none';
 const fault=new Error('No SW');
 const context=createContext({URL,console:{error:(...args:any[])=>logs.push(args)},chrome:{
  runtime:{getManifest:()=>{manifests++;if(manifestFails)throw fault;return {version:'1.8.199'};}},
  storage:{local:{get:async(keys:string|string[]|null)=>{
   if(failure==='read')throw fault;
   return structuredClone(keys===null?data:Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(k=>[k,data[k]])));
  },set:async(values:Value)=>{
   writes++;if(failure==='before')throw fault;Object.assign(data,structuredClone(values));if(failure==='after')throw fault;
  }}}
 }});
 runInContext(source,context);
 return {context,data,logs,fault,get manifests(){return manifests;},get writes(){return writes;},
  manifest:(fails:boolean)=>{manifestFails=fails;},fail:(where:typeof failure)=>{failure=where;},
  append:()=>context.appendJournal({kind:'watcher.started'},{id:7,url})};
}

// Optional manifest metadata must not lose an audit event or block a saved Goal.
{
 const goal={id:'saved-goal',goal:'Original objective',phase:'stopped',supplements:[{userText:'Keep clarification'}]},h=fixture({[goalKey]:goal});
 const first=await h.append();assert.equal(first.ok,true,'missing worker manifest cannot veto a healthy journal commit');
 assert.equal(h.writes,1);assert.equal(h.data[metaKey].sequence,1);
 assert.equal(h.data[eventKey(1)].version,null);assert.equal(h.data[eventKey(1)].versionUnavailable,true);
 assert.deepEqual(h.data[goalKey],goal);assert.equal(h.logs.length,0);
 h.manifest(false);await h.append();assert.equal(h.data[eventKey(2)].version,'1.8.199');
 h.manifest(true);await h.append();assert.equal(h.manifests,2,'only a successfully read immutable version is cached');
 assert.equal(h.data[eventKey(3)].version,'1.8.199');assert.equal(h.data[metaKey].sequence,3);
 assert.equal((await h.context.readJournal()).storageError,'');
}

// A real storage failure stays fatal even with the same No SW text. In
// particular, a rejected acknowledgement may follow a successful atomic write.
for(const failure of ['read','before','after'] as const) {
 const h=fixture();h.manifest(false);h.fail(failure);
 await assert.rejects(h.append(),error=>error===h.fault);
 assert.equal(h.writes,failure==='read'?0:1,'failed journal transactions are never automatically replayed');
 assert.equal(h.data[metaKey]?.sequence,failure==='after'?1:undefined);
 assert.equal(h.logs.length,1);assert.equal(h.logs[0].at(-1),h.fault,'console retains the original error and stack');
 assert.equal((h.fault as Error&{journalStage:string}).journalStage,failure==='read'?'read-meta':'commit-event');
 h.fail('none');const read=await h.context.readJournal();assert.equal(read.storageError,'No SW');
 assert.equal(read.events.length,failure==='after'?1:0,'an uncertain committed event remains visible');
}

// Recovery writes must also survive unavailable optional manifest metadata.
for(const kind of ['goal','retry']) {
 const expected:Value=kind==='goal'?{id:'goal-id',url,phase:'waiting',goal:'Original objective',supplements:[{userText:'Preserve detail'}]}:{blocked:true,count:3};
 const next=kind==='goal'?{...expected,phase:'preparing'}:{...expected,blocked:false};
 const event=kind==='goal'?{kind:'goal.answer_continue',goalId:expected.id}:{kind:'retry.preparation_recovered',operationId:'owned-operation'};
 const receiptKey=kind==='goal'?'chatgpt-goal-cas:provisional':'chatgpt-retry-cas:provisional';
 const meta:Value={sequence:1,startedAt:1,active:{7:{operationId:'retain-grant'}},retryByChat:{'journal-lifecycle-fixture':next}};
 const h=fixture({[metaKey]:meta,[eventKey(1)]:{...event,schema:1,sequence:1,sourceUrl:url,tabId:7},
  ...(kind==='goal'?{[goalKey]:next}:{}),[receiptKey]:{schema:1,url,tabId:7,sequence:1,kind:event.kind,operationId:'owned-operation',expected,next}});
 const result=await h.context.recoverProvisionalGoalCAS();assert.equal(result.recovered,true,kind+' rollback remains available');
 assert.equal(h.data[receiptKey],null);assert.equal(h.data[metaKey].sequence,2);
 assert.deepEqual(kind==='goal'?h.data[goalKey]:h.data[metaKey].retryByChat['journal-lifecycle-fixture'],expected);
 assert.deepEqual(h.data[metaKey].active,meta.active,'rollback retains the consumed send grant');
 assert.equal(h.data[eventKey(2)].versionUnavailable,true);assert.equal(h.writes,1);
}
console.log('Journal lifecycle: optional manifest failure cannot drop events or prevent rollback; storage failure keeps the original stack, stage, committed history and send fences without replay.');
