import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';

type Row=Record<string,any>;
type Manual={tabId:number;requestId:string;startedAt:number;sourceUrl:string};
type Scope={url:string;goalId:string;operationId:string;baselineOperationId?:string|null;baselineHandoff?:{id:string;sourceUrl:string};manualStart?:Manual;tabIds?:number[]};
type Snapshot={ok:true;meta:Row;events:Row[];firstSequence:number;head:number;scope:Scope;verification:Row};
type Reader={read:(storage:Storage,input:Scope)=>Promise<Snapshot>;refresh:(storage:Storage,snapshot:Snapshot)=>Promise<Snapshot>};
const url='https://chatgpt.com/c/scoped-goal',foreign='https://chatgpt.com/c/foreign-fixture';
const metaKey='chatgpt-journal:meta',prefix='chatgpt-journal:event:';
const key=(sequence:number)=>prefix+String(sequence).padStart(12,'0');
const scope:Scope={url,goalId:'fixture-goal',operationId:'current-op',baselineOperationId:'baseline-op'};
const ctx=createContext({URL});
runInContext(readFileSync('extension/goal-recovery-journal.js','utf8'),ctx);
const reader=ctx.ChatGPTGoalRecoveryJournal as Reader;
const creation=(sequence:number,operationId:string,patch:Row={}):Row=>({schema:1,sequence,kind:'goal.answer_continue',
  phase:'preparing',goalId:scope.goalId,operationId,tabId:7,sourceUrl:url,recordedAt:1,...patch});
class Storage {
  meta:Row;
  data:Record<string,Row>={};
  calls:(string|string[])[]=[];
  writes=0;
  missing=new Set<number>();
  splitAbove=50;
  onGet:((names:string[])=>void)|null=null;
  foreignPayload='Synthetic unrelated handoff '.repeat(5000);
  constructor(head=120) {
    this.meta={sequence:head,startedAt:1,active:{7:{kind:'goal.send_intent',operationId:'current-op',goalId:scope.goalId,chatUrl:url,consumed:false}},
      requests:{'native-fixture':{tabId:7,sourceUrl:url,text:'Unchanged request'}},
      goals:{[url]:{id:scope.goalId,goal:'Unchanged objective',phase:'stopped',continuations:3}}};
  }
  put(row:Row) {this.data[key(row.sequence)]=structuredClone(row);}
  async get(keys:string|string[]|null):Promise<Row> {
    assert.notEqual(keys,null,'Goal recovery must never request all storage');
    assert.ok(typeof keys==='string'||Array.isArray(keys));
    this.calls.push(Array.isArray(keys)?[...keys]:keys);
    const names=Array.isArray(keys)?keys:[keys as string];
    if(Array.isArray(keys))assert.ok(keys.length<=50,'every read is bounded to fifty event keys');
    this.onGet?.(names);
    if(names.length>this.splitAbove)throw Error('Synthetic response-size limit');
    return Object.fromEntries(names.flatMap(name=>{
      if(name===metaKey)return [[name,structuredClone(this.meta)]];
      const sequence=Number(name.slice(prefix.length));
      if(this.missing.has(sequence))return [];
      return [[name,structuredClone(this.data[name]||{schema:1,sequence,kind:'handoff.fixture',sourceUrl:foreign,
        operationId:'foreign-operation',tabId:90,recordedAt:1,text:this.foreignPayload})]];
    }));
  }
  async set(_value:Row) {this.writes++;throw Error('Recovery is read-only');}
  async remove(_keys:string[]) {this.writes++;throw Error('Recovery is read-only');}
  async clear() {this.writes++;throw Error('Recovery is read-only');}
  sequences():number[] {return this.calls.flatMap(value=>Array.isArray(value)?value.map(name=>Number(name.slice(prefix.length))):[]);}
}
const fixture=(head=120)=>{
  const storage=new Storage(head);
  storage.put(creation(100,'baseline-op',{kind:'goal.started',tabId:6,recordedAt:999999}));
  storage.put(creation(110,'current-op'));
  storage.put({sequence:102,kind:'send.authorized',operationId:'baseline-op',tabId:6,sourceUrl:url,recordedAt:999999});
  storage.put({sequence:103,kind:'send.dispatched',operationId:'baseline-op',tabId:6,sourceUrl:url,text:'Exact baseline text',recordedAt:2});
  storage.put({sequence:104,kind:'request.started',operationId:'baseline-op',tabId:6,sourceUrl:url,requestId:'baseline-request',eventAt:10});
  storage.put({sequence:111,kind:'goal.send_intent',operationId:'current-op',tabId:7,sourceUrl:url,goalId:scope.goalId});
  storage.put({sequence:112,kind:'goal.stop_requested',operationId:'current-op',tabId:7,sourceUrl:url,goalId:scope.goalId});
  return storage;
};
const rejects=async(storage:Storage,input:Scope=scope,code='GOAL_JOURNAL_EVENT')=>{
  await assert.rejects(()=>reader.read(storage,input),(error:any)=>error.code===code);
  assert.equal(storage.writes,0);
};

{
 const storage=fixture();
 storage.put(creation(110,'current-op',{kind:'goal.wait_elapsed'}));
 const snapshot=await reader.read(storage,scope);
 assert.equal(snapshot.verification.anchors.find((a:Row)=>a.operationId==='current-op').eventKind,'goal.wait_elapsed');
 storage.put(creation(110,'current-op',{kind:'goal.wait_elapsed',phase:'waiting'}));
 await rejects(storage,scope,'GOAL_JOURNAL_ANCHOR');
}

// A large foreign prefix and tail cannot become recovery evidence or force a
// history-wide read. Nonmonotonic wall clocks cannot discard scoped events.
{
  const storage=new Storage(200600),base=200010,current=200180;
  storage.put(creation(base,'baseline-op',{kind:'goal.started',tabId:6,recordedAt:999999999}));
  storage.put(creation(current,'current-op',{recordedAt:1}));
  storage.put({sequence:200590,kind:'goal.stop_requested',goalId:scope.goalId,operationId:'current-op',tabId:7,sourceUrl:url,recordedAt:0});
  storage.put({sequence:200591,kind:'request.started',tabId:7,sourceUrl:foreign,requestId:'owner-other-source',eventAt:0});
  storage.put({sequence:200592,kind:'request.started',tabId:8,sourceUrl:url,requestId:'same-chat-manual',eventAt:-100});
  storage.put({sequence:200593,kind:'request.started',tabId:99,sourceUrl:'',requestId:'unknown-source',eventAt:2});
  storage.put({sequence:200594,kind:'request.started',tabId:90,sourceUrl:foreign,requestId:'foreign-request',eventAt:999999999});
  const original=JSON.stringify({meta:storage.meta,data:storage.data}),snapshot=await reader.read(storage,scope);
  assert.equal(snapshot.firstSequence,base);assert.equal(snapshot.head,200600);
  assert.equal(snapshot.verification.kind,'goal-operation-suffix');assert.equal(snapshot.verification.contiguous,true);
  assert.deepEqual(Array.from(snapshot.events,e=>e.sequence),[base,current,200590,200591,200592,200593]);
  assert.ok(storage.sequences().every(sequence=>sequence>base-50),'the unrelated old prefix is never scanned');
  assert.ok(storage.sequences().length<1250,'reads are proportional to the anchored suffix');
  assert.ok(JSON.stringify(snapshot).length<10000,'large foreign payloads are not retained');
  assert.equal(JSON.stringify({meta:storage.meta,data:storage.data}),original,'request/Goal data remain byte-for-byte unchanged');
  assert.equal(storage.writes,0);assert.equal(Object.isFrozen(storage.meta),false);
  assert.equal(Object.isFrozen(snapshot.meta.active[7]),true,'refresh evidence cannot be altered through a prior snapshot');
}

// A gap or write failure anywhere in the suffix is fatal even in another chat.
for(const patch of ['missing','sequence','kind','schema','write-error']) {
  const storage=fixture();
  if(patch==='missing')storage.missing.add(109);
  else storage.data[key(109)]={sequence:109,kind:'foreign.event',sourceUrl:foreign,
    ...(patch==='sequence'?{sequence:108}:patch==='kind'?{kind:''}:patch==='schema'?{schema:2}:{previousWriteError:'Synthetic failed durable write'})};
  await rejects(storage);
}
for(const patch of ['missing-current','missing-baseline','confirmation-only','duplicate','wrong-goal','wrong-source','wrong-phase']) {
  const storage=fixture();
  if(patch==='missing-current')delete storage.data[key(110)];
  if(patch==='missing-baseline')delete storage.data[key(100)];
  if(patch==='confirmation-only')storage.data[key(110)].kind='goal.confirmed';
  if(patch==='duplicate')storage.put(creation(115,'current-op'));
  if(patch==='wrong-goal')storage.data[key(110)].goalId='other-goal';
  if(patch==='wrong-source')storage.data[key(110)].sourceUrl=foreign;
  if(patch==='wrong-phase')storage.data[key(110)].phase='waiting';
  await rejects(storage,scope,'GOAL_JOURNAL_ANCHOR');
}
for(const kind of ['goal.started','goal.answer_continue','goal.preparation_retried','goal.resumed']) {
  const storage=fixture();storage.data[key(110)].kind=kind;
  assert.equal((await reader.read(storage,scope)).firstSequence,100,kind+' positively creates a preparing operation');
}
for(const head of [-1,1.5,Number.NaN,Number.MAX_SAFE_INTEGER+1]) {
  const storage=fixture();storage.meta.sequence=head;
  await rejects(storage,scope,'GOAL_JOURNAL_META');
}

// An append while older keys are being read belongs to the next snapshot;
// the fixed-head proof never claims to observe pending or later ingress.
{
  const storage=fixture();let appended=false;
  storage.onGet=names=>{
    if(appended||names[0]===metaKey)return;
    appended=true;storage.meta.sequence=121;
    storage.put({sequence:121,kind:'request.started',sourceUrl:url,tabId:7,requestId:'concurrent-request',eventAt:0});
  };
  const snapshot=await reader.read(storage,scope);
  assert.equal(snapshot.head,120);assert.equal(snapshot.events.some(event=>event.sequence===121),false);
  storage.calls=[];
  const fresh=await reader.refresh(storage,snapshot);
  assert.equal(fresh.head,121);assert.equal(fresh.events.at(-1)?.requestId,'concurrent-request');
  assert.deepEqual(storage.sequences(),[121]);
}

// The manual baseline is the exact persisted request identity, including the
// root source URL used before ChatGPT allocates the saved conversation URL.
{
  const manual:Manual={tabId:6,requestId:'manual-root-request',startedAt:45,sourceUrl:'https://chatgpt.com/'};
  const input:Scope={url,goalId:scope.goalId,operationId:'current-op',manualStart:manual};
  const storage=fixture();delete storage.data[key(100)];
  storage.put({sequence:99,kind:'request.started',tabId:6,requestId:manual.requestId,eventAt:45,sourceUrl:manual.sourceUrl});
  const snapshot=await reader.read(storage,input);
  assert.equal(snapshot.firstSequence,99);assert.equal(snapshot.scope.manualStart?.sourceUrl,manual.sourceUrl);
  assert.ok(snapshot.events.some(event=>event.sequence===99&&event.sourceUrl==='https://chatgpt.com/'));
  for(const patch of [{tabId:8},{requestId:'wrong-request'},{eventAt:46},{sourceUrl:url},{operationId:'automatic'}]) {
    const bad=fixture();delete bad.data[key(100)];bad.put({...storage.data[key(99)],...patch});
    await rejects(bad,input,'GOAL_JOURNAL_ANCHOR');
  }
  storage.meta.sequence=121;storage.put({...storage.data[key(99)],sequence:121});
  await assert.rejects(()=>reader.refresh(storage,snapshot),(error:any)=>error.code==='GOAL_JOURNAL_ANCHOR');
}

// A confirmed handoff baseline has its own exact source-chat navigation
// anchor. Its root-source dispatch events stay retained across destination binding.
for(const navigationSequence of [100,115]) {
  const storage=fixture(),source='https://chatgpt.com/c/handoff-source';
  const input:Scope={url,goalId:scope.goalId,operationId:'current-op',baselineHandoff:{id:'baseline-handoff',sourceUrl:source}};
  delete storage.data[key(100)];
  const navigating={sequence:navigationSequence,kind:'handoff.navigating',operationId:'baseline-handoff',goalId:scope.goalId,sourceUrl:source,tabId:6};
  storage.put(navigating);
  storage.put({sequence:116,kind:'send.dispatched',operationId:'baseline-handoff',sourceUrl:'https://chatgpt.com/',tabId:6,text:'Accepted handoff'});
  storage.put({sequence:117,kind:'request.started',sourceUrl:foreign,tabId:6,requestId:'handoff-owner-later-request',eventAt:4});
  const snapshot=await reader.read(storage,input);
  assert.equal(snapshot.firstSequence,Math.min(110,navigationSequence),'both the current creation and source navigation anchors are required');
  assert.equal(snapshot.verification.anchors.length,2);
  assert.ok(snapshot.verification.anchors.some((a:Row)=>a.kind==='handoff-navigation'&&a.operationId==='baseline-handoff'));
  assert.ok(snapshot.events.some(e=>e.sequence===116&&e.sourceUrl==='https://chatgpt.com/'),'baseline handoff ID retains a root dispatch');
  assert.ok(snapshot.events.some(e=>e.requestId==='handoff-owner-later-request'),'source anchor discovers its ingress owner');
  storage.meta.sequence=121;storage.put({sequence:121,kind:'send.confirmed',operationId:'baseline-handoff',sourceUrl:source,tabId:6});
  const fresh=await reader.refresh(storage,snapshot);
  assert.equal(fresh.scope.baselineHandoff?.sourceUrl,source);assert.equal(fresh.firstSequence,snapshot.firstSequence);
  assert.ok(fresh.events.some(e=>e.sequence===121),'refresh keeps the same handoff scope');
  storage.meta.sequence=122;storage.put({...navigating,sequence:122});
  await assert.rejects(()=>reader.refresh(storage,fresh),(error:any)=>error.code==='GOAL_JOURNAL_ANCHOR','refresh rejects a second navigation anchor');
  assert.equal(storage.writes,0);
}
for(const failure of ['missing','duplicate','wrong-goal','wrong-source','invalid-tab','missing-current']) {
  const storage=fixture(),source='https://chatgpt.com/c/handoff-source';
  const input:Scope={url,goalId:scope.goalId,operationId:'current-op',baselineHandoff:{id:'baseline-handoff',sourceUrl:source}};
  delete storage.data[key(100)];
  const navigating:Row={sequence:100,kind:'handoff.navigating',operationId:'baseline-handoff',goalId:scope.goalId,sourceUrl:source,tabId:6};
  if(failure==='wrong-goal')navigating.goalId='other-goal';
  if(failure==='wrong-source')navigating.sourceUrl=foreign;
  if(failure==='invalid-tab')navigating.tabId=-1;
  if(failure!=='missing')storage.put(navigating);
  // Both duplicates lie after the pending operation's creation, so both
  // belong to the verified suffix. No assertion scans an older foreign prefix.
  if(failure==='duplicate'){delete storage.data[key(100)];storage.put({...navigating,sequence:115});storage.put({...navigating,sequence:118});}
  if(failure==='missing-current')delete storage.data[key(110)];
  await rejects(storage,input,'GOAL_JOURNAL_ANCHOR');
}
for(const patch of [
  {baselineOperationId:'baseline-op'},
  {manualStart:{tabId:6,requestId:'manual',startedAt:45,sourceUrl:url}},
  {baselineHandoff:{id:'current-op',sourceUrl:foreign}},
  {baselineHandoff:{id:'',sourceUrl:foreign}},
  {baselineHandoff:{id:'baseline-handoff',sourceUrl:url}},
  {baselineHandoff:{id:'baseline-handoff',sourceUrl:'https://chatgpt.com/'}},
  {baselineHandoff:{id:'baseline-handoff',sourceUrl:foreign+'?other=1'}},
]) {
  await rejects(fixture(),{url,goalId:scope.goalId,operationId:'current-op',baselineHandoff:{id:'baseline-handoff',sourceUrl:foreign},...patch},'GOAL_JOURNAL_SCOPE');
}

// Refresh reads only the appended contiguous suffix and keeps its original
// creation boundary. A new grant or request is visible without a second history read.
{
  const storage=fixture(),snapshot=await reader.read(storage,scope),oldMeta=JSON.stringify(snapshot.meta);
  storage.calls=[];storage.meta.sequence=180;storage.meta.active[7].consumed=true;
  storage.put({sequence:125,kind:'send.authorized',operationId:'current-op',tabId:7,sourceUrl:url});
  storage.put({sequence:160,kind:'request.started',tabId:6,sourceUrl:foreign,requestId:'baseline-owner-later-request',eventAt:0});
  storage.put({sequence:179,kind:'request.started',tabId:99,sourceUrl:'',requestId:'unknown-later-request',eventAt:0});
  const fresh=await reader.refresh(storage,snapshot);
  assert.equal(fresh.firstSequence,100);assert.equal(fresh.head,180);
  assert.equal(JSON.stringify(snapshot.meta),oldMeta);assert.equal(fresh.meta.active[7].consumed,true);
  assert.deepEqual(Array.from(fresh.events.slice(snapshot.events.length),event=>event.sequence),[125,160,179]);
  assert.ok(storage.sequences().every(sequence=>sequence>120));assert.equal(storage.writes,0);
  storage.calls=[];const unchanged=await reader.refresh(storage,fresh);
  assert.equal(unchanged.head,180);assert.equal(storage.sequences().length,0,'unchanged heads read metadata only');
  storage.meta.sequence=179;
  await assert.rejects(()=>reader.refresh(storage,fresh),(error:any)=>error.code==='GOAL_JOURNAL_HEAD');
  storage.meta.sequence=181;storage.missing.add(181);
  await assert.rejects(()=>reader.refresh(storage,fresh),(error:any)=>error.code==='GOAL_JOURNAL_EVENT');
  storage.missing.clear();storage.put(creation(181,'current-op'));
  await assert.rejects(()=>reader.refresh(storage,fresh),(error:any)=>error.code==='GOAL_JOURNAL_ANCHOR');
  await assert.rejects(()=>reader.refresh(storage,{...fresh}),(error:any)=>error.code==='GOAL_JOURNAL_SNAPSHOT');
}

// Appended reservation rebound records can reveal another ingress owner.
{
  const storage=fixture();
  storage.put({sequence:115,kind:'request.started',sourceUrl:foreign,tabId:8,requestId:'earlier-owner-request',eventAt:0});
  const snapshot=await reader.read(storage,scope);
  assert.equal(snapshot.events.some(event=>event.requestId==='earlier-owner-request'),false);
  storage.calls=[];storage.meta.sequence=150;
  storage.put({sequence:125,kind:'goal.reservation_rebound',operationId:'current-op',goalId:scope.goalId,sourceUrl:url,tabId:8,previousTabId:7});
  storage.put({sequence:140,kind:'request.started',sourceUrl:foreign,tabId:8,requestId:'rebound-owner-request',eventAt:0});
  const fresh=await reader.refresh(storage,snapshot);
  assert.ok(fresh.events.some(event=>event.requestId==='rebound-owner-request'),'refresh discovers ingress for a rebound operation owner');
  assert.ok(fresh.events.some(event=>event.requestId==='earlier-owner-request'),'refresh also discovers earlier ingress in the verified suffix');
  assert.ok(storage.sequences().every(sequence=>sequence>=snapshot.firstSequence),'owner catch-up never reads before the verified suffix');
  const freshRead=await reader.read(storage,scope);
  assert.deepEqual(Array.from(fresh.events,e=>e.sequence),Array.from(freshRead.events,e=>e.sequence),'refresh and a fresh read retain the same ingress');
}
// Response-size retries keep the backwards creation boundary and never combine
// foreign large payloads into a full-history allocation.
{
  const storage=fixture();storage.splitAbove=8;
  const snapshot=await reader.read(storage,{...scope,tabIds:[6,7]});
  assert.equal(snapshot.firstSequence,100);assert.equal(snapshot.events[0].kind,'goal.started');
  assert.ok(storage.sequences().every(sequence=>sequence>=71),'split reads never fall through to old history');
}
console.log('Goal recovery journal: fixed-head creation suffix, bounded foreign payloads, exact manual binding, strict gaps/corruption and incremental read-only refresh.');
