import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';

type Row=Record<string,any>;
type Manual={tabId:number;requestId:string;startedAt:number;sourceUrl:string};
type Scope={url:string;goalId:string;operationId:string;baselineOperationId?:string|null;baselineHandoff?:{id:string;sourceUrl:string};manualStart?:Manual;tabIds?:number[]};
type Snapshot={ok:true;meta:Row;events:Row[];firstSequence:number;head:number;scope:Scope;verification:Row};
type ClosedPlan={ok:true;code:string;head:number;journalStartedAt:number};
type ClosedInput={storage:Storage;owner:number;openTabIds:number[];journalError?:string;live?:()=>boolean;expectedOwner?:number;expectedOperationId?:string;expectedToken?:Row};
type ForeignResult={requestSequences:number[];writeErrorSequences:number[]};
type Reader={read:(storage:Storage,input:Scope)=>Promise<Snapshot>;refresh:(storage:Storage,snapshot:Snapshot)=>Promise<Snapshot>;
 foreignSuffixEvents:(input:{storage:Storage;url:string;tabId:number;fence:Row;meta:Row;goalId?:string;operationId?:string;firstSequence?:number})=>Promise<ForeignResult>;
 observeClosedUnspentHandoff:(input:ClosedInput)=>Promise<ClosedPlan>;
 refreshClosedUnspentHandoff:(input:Omit<ClosedInput,'owner'>&{plan:ClosedPlan})=>Promise<ClosedPlan>};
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
      if(!name.startsWith(prefix))return this.data[name]===undefined?[]:[[name,structuredClone(this.data[name])]];
      const sequence=Number(name.slice(prefix.length));
      if(this.missing.has(sequence))return [];
      return [[name,structuredClone(this.data[name]||{schema:1,sequence,kind:'handoff.fixture',sourceUrl:foreign,
        operationId:'foreign-operation',tabId:90,recordedAt:1,text:this.foreignPayload})]];
    }));
  }
  async set(_value:Row) {this.writes++;throw Error('Recovery is read-only');}
  async remove(_keys:string[]) {this.writes++;throw Error('Recovery is read-only');}
  async clear() {this.writes++;throw Error('Recovery is read-only');}
  sequences():number[] {return this.calls.flatMap(value=>Array.isArray(value)?value.filter(name=>name.startsWith(prefix)).map(name=>Number(name.slice(prefix.length))):[]);}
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

// This observes only the current unused token, never historical delivery.
// The token/claims/payload remain intact; no journal history is read at all.
const closedOwner=17,closedOperation='closed-transfer',closedRecord='chatgpt-handoff:'+closedOwner;
function closedFixture() {
 const storage=new Storage(200600);
 storage.meta={sequence:200600,startedAt:1,journalFloor:200500,
  active:{[closedOwner]:{kind:'handoff.sending',operationId:closedOperation,at:2}},requests:{},
  handoffSourceClaims:{[foreign]:{operationId:closedOperation,tabId:closedOwner,at:1}},
  handoffNavigationClaims:{[closedOperation]:{sourceUrl:foreign,tabId:closedOwner,at:1}}};
 storage.data[closedRecord]={id:closedOperation,sourceUrl:foreign,stage:'sending',prompt:'Preserve exact synthetic context\n  and attachments',fileName:'context.txt'};
 storage.data['chatgpt-goal:'+url]={id:'untouched-goal',goal:'Exact saved objective',phase:'waiting'};
 return storage;
}
const observeClosed=(storage:Storage,openTabIds=[7])=>reader.observeClosedUnspentHandoff({storage,owner:closedOwner,openTabIds});
for(const explicitFalse of [false,true]) {
 const storage=closedFixture();
 if(explicitFalse)Object.assign(storage.meta.active[closedOwner],{consumed:false,requestBinding:null,requestBindingSchema:1});
 const before=JSON.stringify({meta:storage.meta,data:storage.data}),plan=await observeClosed(storage);
 assert.equal(plan.ok,true);assert.equal(plan.code,'HANDOFF_UNSPENT_TOKEN_OBSERVED');assert.equal(plan.head,200600);assert.equal(plan.journalStartedAt,1);
 assert.equal(Object.isFrozen(plan),true);assert.ok(JSON.stringify(plan).length<300,'public plans contain only coarse bounded metadata');
 assert.equal(JSON.stringify(plan).includes(closedOperation),false);assert.equal(JSON.stringify(plan).includes(foreign),false);
 assert.deepEqual(storage.sequences(),[],'current-token observation never reads the historical journal');assert.equal(storage.writes,0);
 assert.equal(JSON.stringify({meta:storage.meta,data:storage.data}),before);
 storage.calls=[];storage.meta.sequence=200602;
 const fresh=await reader.refreshClosedUnspentHandoff({storage,plan,openTabIds:[7],expectedOwner:closedOwner,expectedOperationId:closedOperation,expectedToken:storage.meta.active[closedOwner]});
 assert.equal(fresh.head,200602);assert.deepEqual(storage.sequences(),[],'refresh also checks only current state');
 await assert.rejects(()=>reader.refreshClosedUnspentHandoff({storage,plan:structuredClone(plan),openTabIds:[]}),{code:'HANDOFF_UNSPENT_SNAPSHOT'});
 await assert.rejects(()=>reader.refreshClosedUnspentHandoff({storage:closedFixture(),plan,openTabIds:[]}),{code:'HANDOFF_UNSPENT_SNAPSHOT'});
 await assert.rejects(()=>reader.refreshClosedUnspentHandoff({storage,plan,openTabIds:[],expectedOwner:18}),{code:'HANDOFF_UNSPENT_SCOPE'});
 await assert.rejects(()=>reader.refreshClosedUnspentHandoff({storage,plan,openTabIds:[],expectedOperationId:'another-operation'}),{code:'HANDOFF_UNSPENT_SCOPE'});
 await assert.rejects(()=>reader.refreshClosedUnspentHandoff({storage,plan,openTabIds:[],expectedToken:{...storage.meta.active[closedOwner],at:3}}),{code:'HANDOFF_UNSPENT_SCOPE'});
 assert.equal(storage.writes,0);
}
for(const kind of ['consumed','malformed-consumed','live','invalid-owner','invalid-open','claim-owner','claim-source','duplicate-source','navigation-owner','missing-record','record-id',
 'receipt','accepted','terminal','request-binding','request-index','retry-index','goal-provisional','retry-provisional','record-request','invalid-at','owner-conflict','race']) {
 const storage=closedFixture(),active=storage.meta.active[closedOwner];let owner=closedOwner,openTabIds=[7];
 if(kind==='consumed')active.consumed=true;
 if(kind==='malformed-consumed')active.consumed='false';
 if(kind==='live')openTabIds.push(closedOwner);
 if(kind==='invalid-owner')owner=-1;
 if(kind==='invalid-open')openTabIds=[Number.NaN];
 if(kind==='claim-owner')storage.meta.handoffSourceClaims[foreign].tabId=18;
 if(kind==='claim-source')storage.meta.handoffNavigationClaims[closedOperation].sourceUrl=url;
 if(kind==='duplicate-source')storage.meta.handoffSourceClaims[url]={...storage.meta.handoffSourceClaims[foreign]};
 if(kind==='navigation-owner')storage.meta.handoffNavigationClaims[closedOperation].tabId=18;
 if(kind==='missing-record')delete storage.data[closedRecord];
 if(kind==='record-id')storage.data[closedRecord].id='other-handoff';
 if(kind==='receipt')storage.data[closedRecord].sendReceipt={};
 if(kind==='accepted')storage.data[closedRecord].acceptance={};
 if(kind==='terminal')storage.data[closedRecord].stage='sent';
 if(kind==='request-binding')active.requestBinding={requestId:'observed-request'};
 if(kind==='record-request')storage.data[closedRecord].requestWitnesses=[{requestId:'native-request'}];
 if(kind==='request-index')storage.meta.requests.r={operationId:closedOperation,sourceUrl:foreign};
 if(kind==='retry-index')storage.meta.retryConsumedOperations={[closedOperation]:200521};
 if(kind==='goal-provisional')storage.data['chatgpt-goal-cas:provisional']={schema:1};
 if(kind==='retry-provisional')storage.data['chatgpt-retry-cas:provisional']={schema:1};
 if(kind==='invalid-at')active.at=Number.NaN;
 if(kind==='owner-conflict')storage.meta.active[18]={...active};
 let headers=0;
 if(kind==='race')storage.onGet=names=>{if(names[0]===metaKey&&++headers===2)active.consumed=true;};
 await assert.rejects(()=>reader.observeClosedUnspentHandoff({storage,owner,openTabIds}),kind);
 assert.equal(storage.writes,0,kind+' never modifies any storage');
}
{
 const storage=closedFixture();let live=true;
 storage.onGet=names=>{if(names.includes(closedRecord))live=false;};
 await assert.rejects(()=>reader.observeClosedUnspentHandoff({storage,owner:closedOwner,openTabIds:[],live:()=>live}),{code:'HANDOFF_UNSPENT_OBSERVATION_CANCELLED'});
 assert.equal(storage.calls.length,2,'cancellation stops before another metadata read');assert.equal(storage.writes,0);
}
for(const kind of ['live','reused-id','changed-schema','changed-record','regression','new-journal','journal-error']) {
 const storage=closedFixture(),plan=await observeClosed(storage);let openTabIds=[7];
 if(kind==='live')openTabIds.push(closedOwner);
 if(kind==='reused-id')storage.meta.active[closedOwner].at++;
 if(kind==='changed-schema')storage.meta.active[closedOwner].requestBindingSchema=1;
 if(kind==='changed-record')storage.data[closedRecord].prompt+=' Changed';
 if(kind==='regression')storage.meta.sequence--;
 if(kind==='new-journal')storage.meta.startedAt++;
 await assert.rejects(()=>reader.refreshClosedUnspentHandoff({storage,plan,openTabIds,journalError:kind==='journal-error'?'Synthetic writer failure':''}),kind);
 assert.equal(storage.writes,0);
}
{
 const storage=closedFixture();storage.meta.sequence=Number.NaN;
 await assert.rejects(()=>observeClosed(storage),{code:'HANDOFF_UNSPENT_JOURNAL_META'});
 assert.equal(storage.writes,0);
}
{
 const storage=closedFixture();let headers=0;
 storage.onGet=names=>{if(names[0]===metaKey&&++headers===2)storage.meta.sequence++;};
 assert.equal((await observeClosed(storage)).head,200601,'unrelated journal append does not invalidate the unchanged current token');
 assert.equal(storage.writes,0);assert.deepEqual(storage.sequences(),[]);
}
console.log('Closed unused handoff token: current-state private plans, exact fingerprints/claims/payload, zero history reads/writes and changed/live/consumed/health refusals passed.');

const rootUrl='https://chatgpt.com/',foreignGoal='foreign-root-goal',foreignBinding='chatgpt-goal-composer-binding:'+foreignGoal;
function foreignFixture() {
 const storage=new Storage(120),fence={requestSequence:100,requestId:'current-request',startedAt:1,userId:'current-user'};
 storage.put({sequence:100,kind:'request.started',tabId:7,requestId:fence.requestId,eventAt:1,sourceUrl:url});
 storage.put({sequence:110,kind:'request.started',tabId:8,requestId:'root-request',eventAt:100000,sourceUrl:rootUrl,observedTabUrl:rootUrl});
 storage.put({sequence:115,kind:'goal.manual_started',tabId:8,requestId:'root-request',startedAt:100000,sourceUrl:foreign,
  observedTabUrl:foreign,composerSourceUrl:rootUrl,goalId:foreignGoal,operationId:foreignGoal,promptKey:'/c/foreign-fixture|foreign-user:0:user',userId:'foreign-user',userSentAtMs:100005,text:'Exact foreign submitted objective'});
 const proof=storage.data[key(115)];
 storage.data[foreignBinding]={url:foreign,tabId:8,requestId:proof.requestId,startedAt:proof.startedAt,promptKey:proof.promptKey,
  userId:proof.userId,userSentAtMs:proof.userSentAtMs,userText:proof.text};
 const input={storage,url,tabId:7,fence,meta:structuredClone(storage.meta),goalId:scope.goalId,operationId:scope.operationId};
 return {storage,fence,input,request:storage.data[key(110)],proof,binding:storage.data[foreignBinding]};
}
for(const [identity,pendingSource] of [[false,false],[true,false],[false,true]] as const) {
 const f=foreignFixture();
 if(pendingSource)f.proof.sourceUrl=rootUrl;
 if(identity){f.proof.userSentAtMs=null;f.proof.bindingProof='request-user-id';Object.assign(f.binding,{userSentAtMs:null,bindingProof:'request-user-id'});}
 const before=JSON.stringify({meta:f.storage.meta,data:f.storage.data}),result=await reader.foreignSuffixEvents(f.input);
 assert.deepEqual(Array.from(result.requestSequences),[110]);assert.deepEqual(Array.from(result.writeErrorSequences),[]);
 assert.ok(Object.isFrozen(result)&&Object.isFrozen(result.requestSequences));assert.equal(JSON.stringify(result).includes('foreign-user'),false);
 assert.equal(JSON.stringify({meta:f.storage.meta,data:f.storage.data}),before);assert.equal(f.storage.writes,0);
 assert.ok(f.storage.sequences().every(sequence=>sequence>=100),'foreign classification never reads the old prefix');
 f.storage.calls=[];const delta=await reader.foreignSuffixEvents({...f.input,firstSequence:111});
 assert.deepEqual(Array.from(delta.requestSequences),[]);assert.ok(f.storage.sequences().every(sequence=>sequence>=111));
}
for(const kind of ['missing-proof','missing-binding','request-owner','request-observed','automatic','current-owner','current-request-id','current-goal','current-op','null-manual-op','arbitrary-manual-op','current-route','pending-current','pending-observed-mismatch','pending-unallocated',
 'observed-conflict','composer-source','wrong-time','null-no-identity','wrong-user','wrong-prompt','wrong-text','wrong-binding-time','wrong-binding-owner','duplicate-proof','reused-request']) {
 const f=foreignFixture();
 if(kind==='missing-proof')delete f.storage.data[key(115)];
 if(kind==='missing-binding')delete f.storage.data[foreignBinding];
 if(kind==='request-owner')f.request.tabId=null;
 if(kind==='request-observed')delete f.request.observedTabUrl;
 if(kind==='automatic')f.request.operationId='automatic-root-send';
 if(kind==='current-owner')f.request.tabId=7;
 if(kind==='current-request-id')f.request.requestId=f.fence.requestId;
 if(kind==='current-goal')f.proof.goalId=scope.goalId;
 if(kind==='current-op')f.proof.operationId=scope.operationId;
 if(kind==='null-manual-op')f.proof.operationId=null;
 if(kind==='arbitrary-manual-op')f.proof.operationId='unrelated-operation';
 if(kind==='current-route')f.proof.sourceUrl=url;
 if(kind.startsWith('pending-')){f.proof.sourceUrl=rootUrl;f.proof.observedTabUrl=kind==='pending-current'?url:kind==='pending-unallocated'?rootUrl:'https://chatgpt.com/c/another-foreign';}
 if(kind==='observed-conflict')f.proof.observedTabUrl=url;
 if(kind==='composer-source')f.proof.composerSourceUrl=foreign;
 if(kind==='wrong-time')f.proof.startedAt++;
 if(kind==='null-no-identity'){f.proof.userSentAtMs=null;f.binding.userSentAtMs=null;}
 if(kind==='wrong-user')f.binding.userId='different-native-user';
 if(kind==='wrong-prompt')f.binding.promptKey+='changed';
 if(kind==='wrong-text')f.binding.userText+=' Changed';
 if(kind==='wrong-binding-time')f.binding.userSentAtMs++;
 if(kind==='wrong-binding-owner')f.binding.tabId=9;
 if(kind==='duplicate-proof')f.storage.put({...f.proof,sequence:116});
 if(kind==='reused-request')f.storage.put({...f.request,sequence:111,sourceUrl:url,observedTabUrl:url,tabId:9});
 assert.deepEqual(Array.from((await reader.foreignSuffixEvents(f.input)).requestSequences),[],kind+' remains unresolved under the caller strict fence');
 assert.equal(f.storage.writes,0);
}
for(const kind of ['foreign','legacy','unknown','current-owner','current-route','root-route','empty-routes','null-route','current-goal','current-op','bad-schema','goal-no-id','overflow']) {
 const f=foreignFixture(),context:Row={schema:1,tabId:8,kind:'request.started',routes:[foreign],unknown:false};
 if(kind==='unknown')context.unknown=true;
 if(kind==='current-owner')context.tabId=7;
 if(kind==='current-route')context.routes.push(url);
 if(kind==='root-route')context.routes=[rootUrl];
 if(kind==='empty-routes')context.routes=[];
 if(kind==='null-route')context.routes=[null];
 if(kind==='current-goal')context.goalId=scope.goalId;
 if(kind==='current-op')context.operationId=scope.operationId;
 if(kind==='bad-schema')context.schema=2;
 if(kind==='goal-no-id')context.kind='goal.send_intent';
 f.storage.put({sequence:116,kind:'watcher.started',sourceUrl:url,previousWriteError:'Synthetic failure',
  ...(kind==='legacy'?{}:{previousWriteContexts:kind==='overflow'?Array(17).fill(context):[context]})});
 const result=await reader.foreignSuffixEvents(f.input);
 assert.deepEqual(Array.from(result.writeErrorSequences),kind==='foreign'?[116]:[],kind+' write error classification');assert.equal(f.storage.writes,0);
}
{
 const f=foreignFixture();f.storage.missing.add(112);
 await assert.rejects(()=>reader.foreignSuffixEvents(f.input),{code:'GOAL_JOURNAL_EVENT'});assert.equal(f.storage.writes,0);
}
for(const kind of ['manual','automatic','both','index-moved','index-deleted','immutable-uid-conflict','immutable-request-conflict','wrong-sequence','wrong-owner','wrong-proof','wrong-time','wrong-uid','wrong-prompt','wrong-route','current-goal','current-op','operation-conflict','duplicate','route-conflict']) {
 const f=foreignFixture();
 if(!['both','index-moved','index-deleted','immutable-uid-conflict','immutable-request-conflict','route-conflict'].includes(kind))delete f.storage.data[key(115)];
 const binding:Row={sequence:117,kind:'request.source_bound',requestSequence:110,requestId:'root-request',startedAt:100000,
  tabId:8,userId:'foreign-user',promptKey:'/c/foreign-fixture|foreign-user:0:user',sourceUrl:foreign,
  nativeUserSentAtMs:100005,proof:'captured-native-user',operationId:null};
 if(kind==='automatic'){f.request.operationId='foreign-automatic';binding.operationId='foreign-automatic';}
 if(kind==='wrong-sequence')binding.requestSequence--;
 if(kind==='wrong-owner')binding.tabId=9;
 if(kind==='wrong-proof')binding.proof='unverified';
 if(kind==='wrong-time')binding.nativeUserSentAtMs+=20000;
 if(kind==='wrong-uid')binding.userId=f.fence.userId;
 if(kind==='wrong-prompt')binding.promptKey='/c/other|user';
 if(kind==='wrong-route')binding.sourceUrl=url;
 if(kind==='current-goal')binding.goalId=scope.goalId;
 if(kind==='current-op'){f.request.operationId=scope.operationId;binding.operationId=scope.operationId;}
 if(kind==='operation-conflict')binding.operationId='different-automatic';
 if(kind==='route-conflict'){binding.sourceUrl='https://chatgpt.com/c/another-foreign';binding.promptKey='/c/another-foreign|foreign-user:0:user';delete f.storage.data[foreignBinding];}
 if(kind==='index-moved')f.binding.url='https://chatgpt.com/c/foreign-handoff-target';
 if(kind==='index-deleted')delete f.storage.data[foreignBinding];
 if(kind==='immutable-uid-conflict'){f.proof.userId='another-user';f.binding.userId='another-user';delete f.storage.data[foreignBinding];}
 if(kind==='immutable-request-conflict'){f.proof.startedAt++;f.binding.url='https://chatgpt.com/c/foreign-handoff-target';}
 f.storage.put(binding);
 if(kind==='duplicate')f.storage.put({...binding,sequence:118});
 const result=await reader.foreignSuffixEvents(f.input);
 assert.deepEqual(Array.from(result.requestSequences),['manual','automatic','both','index-moved','index-deleted'].includes(kind)?[110]:[],kind+' typed ROOT source classification');
 assert.equal(f.storage.writes,0);
}
console.log('Foreign suffix classification: persisted Goal/native ROOT source proof, strict identities/reuse/lineage/gaps, scoped errors only and zero writes passed.');
const wireRoute='https://chatgpt.com/c/abcdef01-2345-6789-abcd-ef0123456789',wireUser='10000000-0000-0000-0000-000000000008';
for(const kind of ['foreign','automatic','missing','null','bad-url','array-url','bad-uid','bad-proof','bad-schema','bad-clock','current-route','current-user','current-goal','current-op','duplicate',
 'native-matches','native-route-conflict','native-uid-conflict','native-request-conflict','manual-matches','manual-route-conflict','manual-uid-conflict']) {
 const f=foreignFixture();delete f.storage.data[key(115)];delete f.storage.data[foreignBinding];
 Object.assign(f.request,{schema:1,wireSourceUrl:wireRoute,wireUserId:wireUser,wireSourceProof:'captured-conversation-id'});
 if(kind==='automatic')f.request.operationId='foreign-automatic-wire';
 if(kind==='missing')delete f.request.wireSourceUrl;
 if(kind==='null')f.request.wireSourceUrl=null;
 if(kind==='bad-url')f.request.wireSourceUrl='https://chatgpt.com/c/not-a-uuid';
 if(kind==='array-url')f.request.wireSourceUrl=[wireRoute];
 if(kind==='bad-uid')f.request.wireUserId='short';
 if(kind==='bad-proof')f.request.wireSourceProof='url-guess';
 if(kind==='bad-schema')delete f.request.schema;
 if(kind==='bad-clock')f.request.eventAt=Number.NaN;
 if(kind==='current-route'){f.input.url=wireRoute;f.storage.data[key(100)].sourceUrl=wireRoute;}
 if(kind==='current-user')f.fence.userId=wireUser;
 if(kind==='current-goal')f.request.goalId=scope.goalId;
 if(kind==='current-op')f.request.operationId=scope.operationId;
 if(kind==='duplicate')f.storage.put({...f.request,sequence:111});
 if(kind.startsWith('native-')) {
  const proof:Row={schema:1,sequence:115,kind:'request.source_bound',tabId:8,requestSequence:110,requestId:f.request.requestId,startedAt:100000,
   sourceUrl:wireRoute,promptKey:new URL(wireRoute).pathname+'|wire-user:0:user',userId:wireUser,nativeUserSentAtMs:100005,proof:'captured-native-user'};
  if(kind==='native-route-conflict'){proof.sourceUrl=foreign;proof.promptKey='/c/foreign-fixture|wire-user:0:user';}
  if(kind==='native-uid-conflict')proof.userId='10000000-0000-0000-0000-000000000009';
  if(kind==='native-request-conflict')proof.startedAt++;
  f.storage.put(proof);
 }
 if(kind.startsWith('manual-')) {
  const proof:Row={...f.proof,sequence:115,sourceUrl:rootUrl,observedTabUrl:wireRoute,userId:wireUser,promptKey:new URL(wireRoute).pathname+'|wire-user:0:user'};
  if(kind==='manual-route-conflict')proof.observedTabUrl=foreign;
  if(kind==='manual-uid-conflict')proof.userId='10000000-0000-0000-0000-000000000009';
  f.storage.put(proof);
 }
 const result=await reader.foreignSuffixEvents(f.input);
 assert.deepEqual(Array.from(result.requestSequences),['foreign','automatic','native-matches','manual-matches'].includes(kind)?[110]:[],kind+' additive wire authority');
 assert.equal(f.request.sourceUrl,rootUrl);assert.equal(f.request.observedTabUrl,rootUrl);assert.equal(f.storage.writes,0);
}
// The real journal producer must keep ROOT semantics while stamping wire
// provenance. Resolve that committed row without a later CP/native witness.
for(const kind of ['foreign','missing','null','malformed','current']) {
 const data:Row={},writes:Row[]=[];
 const storage={get:async(names:string|string[])=>structuredClone(Object.fromEntries((Array.isArray(names)?names:[names]).map(name=>[name,data[name]]))),
  set:async(values:Row)=>{writes.push(structuredClone(values));Object.assign(data,structuredClone(values));}};
 const context=createContext({URL,console,chrome:{runtime:{getManifest:()=>({version:'synthetic-wire'})},storage:{local:storage}}});
 runInContext(readFileSync('extension/journal-store.js','utf8'),context);runInContext(readFileSync('extension/goal-recovery-journal.js','utf8'),context);
 const currentUrl=kind==='current'?wireRoute:url;
 const anchor=await context.appendJournal({kind:'request.started',sourceUrl:currentUrl,requestId:'actual-current',eventAt:1},{id:7,url:currentUrl});
 await context.appendJournal({kind:'tab.updated'},{id:8,url:rootUrl});
 const details={tabId:8,requestId:'actual-wire-root',timeStamp:100000,documentUrl:rootUrl};
 const captured=kind==='missing'?undefined:kind==='null'?null:{url:kind==='malformed'?wireRoute+'-bad':wireRoute,userId:wireUser};
 const started=await context.journalRequest('request.started',details,captured),record=data[key(started.sequence)],before=JSON.stringify(data),count=writes.length;
 assert.equal(record.sourceUrl,rootUrl);assert.equal(record.observedTabUrl,rootUrl);
 const result=await context.ChatGPTGoalRecoveryJournal.foreignSuffixEvents({storage,url:currentUrl,tabId:7,
  fence:{requestSequence:anchor.sequence,requestId:'actual-current',userId:'actual-current-user'},meta:data[metaKey],goalId:scope.goalId,operationId:scope.operationId});
 assert.deepEqual(Array.from(result.requestSequences),kind==='foreign'?[started.sequence]:[],kind+' actual additive wire producer');
 assert.equal(JSON.stringify(data),before);assert.equal(writes.length,count,'wire classification never writes');
}
{
 const f=foreignFixture();f.storage.meta.sequence=300;f.input.meta=structuredClone(f.storage.meta);
 for(let i=0;i<65;i++)f.storage.put({sequence:150+i,kind:'request.started',tabId:8,requestId:'bounded-root-'+i,eventAt:100000+i,sourceUrl:rootUrl,observedTabUrl:rootUrl});
 await assert.rejects(()=>reader.foreignSuffixEvents(f.input),{code:'GOAL_JOURNAL_OVERFLOW'});assert.equal(f.storage.writes,0);
}

// More than one batch of proven foreign ROOT requests must not permanently
// starve a matured wait. Duplicate identity in another batch remains unknown.
for(const duplicate of [false,true]) {
 const f=foreignFixture();f.storage.meta.sequence=300;f.input.meta=structuredClone(f.storage.meta);
 for(let i=0;i<130;i++)f.storage.put({schema:1,sequence:150+i,kind:'request.started',tabId:8,requestId:'proven-root-'+i,eventAt:100000+i,sourceUrl:rootUrl,observedTabUrl:rootUrl,wireSourceUrl:wireRoute,wireUserId:wireUser,wireSourceProof:'captured-conversation-id'});
 if(duplicate)f.storage.put({schema:1,sequence:295,kind:'request.started',tabId:9,requestId:'proven-root-0',eventAt:100000,sourceUrl:foreign,observedTabUrl:foreign});
 const result=await reader.foreignSuffixEvents(f.input);assert.equal(result.requestSequences.length,duplicate?130:131);
 assert.equal(result.requestSequences.includes(150),!duplicate,'cross-batch duplicate cannot acquire a foreign proof');
 assert.equal(f.storage.writes,0);
}
