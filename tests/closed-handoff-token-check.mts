import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
type Value=Record<string,any>;
const metaKey='chatgpt-journal:meta',prefix='chatgpt-journal:event:',owner=7,operationId='closed-handoff-token';
const source='https://chatgpt.com/c/closed-token-source',other='https://chatgpt.com/c/preserved-other-goal';
const writer=readFileSync('extension/journal-store.js','utf8'),core=readFileSync('extension/goal-recovery-journal.js','utf8');
const tick=()=>new Promise<void>(resolve=>setImmediate(resolve));
function deferred(){let resolve!:()=>void;const promise=new Promise<void>(done=>{resolve=done;});return {promise,resolve};}
async function fixture() {
 const data:Value={},reads:(string|string[])[]=[],writes:Value[]=[];
 let open:Value[]=[],queries=0,readCount=0;
 let afterRead:((keys:string|string[],count:number)=>void|Promise<void>)|null=null;
 let afterQuery:((count:number)=>void|Promise<void>)|null=null,beforeWrite:((values:Value)=>void|Promise<void>)|null=null;
 const storage={get:async(keys:string|string[])=>{
  assert.notEqual(keys,null,'one-token revocation never exports all storage');reads.push(keys);
  const snapshot=structuredClone(Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(key=>[key,data[key]])));
  await afterRead?.(keys,++readCount);return snapshot;
 },set:async(values:Value)=>{await beforeWrite?.(values);writes.push(structuredClone(values));Object.assign(data,structuredClone(values));}};
 let context:ReturnType<typeof createContext>;
 const boot=()=>{
  context=createContext({URL,console,Date:class extends Date{static now(){return 100000;}},chrome:{runtime:{getManifest:()=>({version:'synthetic'})},storage:{local:storage},
   tabs:{query:async()=>{const snapshot=structuredClone(open);await afterQuery?.(++queries);return snapshot;}}}});
  runInContext(core,context);runInContext(writer,context);
 };
 boot();assert.equal(typeof context!.revokeClosedUnspentHandoff,'function','the existing writer must own unused-token revocation');
 const append=(kind:string,extra:Value={},tab:Value={id:owner,url:'https://chatgpt.com/'})=>context.appendJournal({kind,operationId,sourceUrl:source,...extra},tab);
 await append('handoff.navigating');await append('handoff.navigation_intent');await append('handoff.sending',{targetUrl:'https://chatgpt.com/'});
 data['chatgpt-handoff:'+owner]={id:operationId,sourceUrl:source,stage:'sending',text:'Preserved synthetic history\n'.repeat(50),prompt:'Exact preserved payload',
  reasoningEffort:'high',reasoningModel:'synthetic-model',context:{goal:'Original scope'},nativeSubmissionSeed:{operationId,submittedText:'Native preserved payload'}};
 data['chatgpt-goal:'+other]={id:'original-other-goal',url:other,goal:'Keep original objective',supplements:[{userText:'Keep every clarification'}],deadlineAt:900000,phase:'paused',operation:null};
 data[metaKey].active[8]={kind:'goal.send_intent',operationId:'other-unknown',consumed:true,chatUrl:other,at:90000};
 delete data[metaKey].tabs[owner];reads.length=0;writes.length=0;
 const token=()=>structuredClone(data[metaKey].active[owner]);
 const revoke=(expected:Value=token())=>context.revokeClosedUnspentHandoff(owner,operationId,expected);
 const rows=()=>Object.entries(data).filter(([key])=>key.startsWith(prefix)).map(([,row])=>row as Value);
 return {data,context:()=>context,storage,reads,writes,append,revoke,token,rows,boot,open:(value:Value[])=>{open=value;},
  onRead:(fn:typeof afterRead)=>{afterRead=fn;readCount=0;},onQuery:(fn:typeof afterQuery)=>{afterQuery=fn;queries=0;},onWrite:(fn:typeof beforeWrite)=>{beforeWrite=fn;}};
}
{
 const f=await fixture(),before=structuredClone(f.data),expected=f.token(),result=await f.revoke(expected);
 assert.equal(result.ok,true);assert.equal(f.data[metaKey].active[owner],undefined);
 const event=f.rows().find(row=>row.kind==='handoff.unspent_token_revoked')!;
 assert.equal(event.operationId,operationId);assert.equal(event.tabId,owner);assert.equal(event.scope,'current-unused-token');
 assert.equal(f.data[metaKey].sequence,before[metaKey].sequence+1);assert.equal(f.writes.length,1,'event and token deletion use one atomic write');
 const preserved=structuredClone(f.data);delete preserved[prefix+String(event.sequence).padStart(12,'0')];
 preserved[metaKey].active[owner]=expected;preserved[metaKey].sequence=before[metaKey].sequence;preserved[metaKey].lastAt=before[metaKey].lastAt;
 assert.deepEqual(preserved,before,'payload, claims, Goals and every other lock stay exact');
 assert.equal(f.data[metaKey].tabs[owner],undefined,'no source or destination tab route is invented');
 assert.ok(f.reads.every(keys=>typeof keys==='string'||keys.length<=10));
 assert.equal(f.reads.some(keys=>(Array.isArray(keys)?keys:[keys]).some(key=>key.startsWith(prefix))),false,'no historical journal rows are scanned');
 await assert.rejects(()=>f.revoke(expected));f.boot();await assert.rejects(()=>f.revoke(expected));
 assert.equal(f.rows().filter(row=>row.kind==='handoff.unspent_token_revoked').length,1);
 await assert.rejects(()=>f.append('send.authorized'));await assert.rejects(()=>f.append('handoff.unspent_token_revoked'));
}
{
 const f=await fixture(),expected=f.token();await f.append('send.authorized');await assert.rejects(()=>f.revoke(expected));
 assert.equal(f.data[metaKey].active[owner].consumed,true,'an authorized token remains fenced even without a MAIN reply');
}
{
 const f=await fixture(),gate=deferred(),expected=f.token();let entered=false;
 f.onWrite(async values=>{if(Object.values(values).some(row=>row?.kind==='send.authorized')){entered=true;await gate.promise;}});
 const authorizing=f.append('send.authorized');await tick();assert.equal(entered,true);
 const revoking=f.revoke(expected);gate.resolve();await authorizing;await assert.rejects(()=>revoking);
 assert.equal(f.data[metaKey].active[owner].consumed,true,'pending authorization queued first keeps the consumed fence');
}
{
 const f=await fixture(),gate=deferred(),expected=f.token();let entered=false;
 f.onWrite(async values=>{if(Object.values(values).some(row=>row?.kind==='handoff.unspent_token_revoked')){entered=true;await gate.promise;}});
 const revoking=f.revoke(expected);await tick();assert.equal(entered,true);
 const authorizing=f.append('send.authorized');gate.resolve();await revoking;await assert.rejects(()=>authorizing);
 assert.equal(f.data[metaKey].active[owner],undefined,'authorization queued after revocation cannot obtain a click grant');
}
for(const kind of ['consumed','malformed-consumed','missing-at','wrong-at','wrong-op','wrong-kind','binding','schema','record','receipt','witness','overflow','request-index',
 'source-claim','navigation-claim','duplicate-owner','goal-provisional','retry-provisional','live-owner','invalid-tabs','query-failure','journal-failure','ingress-query','ingress-read',
 'record-race','token-race','new-token','provisional-race','storage-failure','late-record-race','late-meta-race','owner-reopened','unknown-ingress']) {
 const f=await fixture(),expected=f.token(),meta=f.data[metaKey],record=f.data['chatgpt-handoff:'+owner];
 if(kind==='consumed')meta.active[owner].consumed=true;
 if(kind==='malformed-consumed')meta.active[owner].consumed='false';
 if(kind==='missing-at')delete meta.active[owner].at;
 if(kind==='wrong-at')expected.at--;
 if(kind==='wrong-op')expected.operationId='different-operation';
 if(kind==='wrong-kind')meta.active[owner].kind='goal.send_intent';
 if(kind==='binding')meta.active[owner].requestBinding={requestId:'previously-bound'};
 if(kind==='schema')meta.active[owner].requestBindingSchema=2;
 if(kind==='record')record.id='another-preserved-operation';
 if(kind==='receipt')record.sendReceipt={operationId};
 if(kind==='witness')record.requestWitnesses=[{requestId:'submitted-request'}];
 if(kind==='overflow')record.requestWitnessOverflow=true;
 if(kind==='request-index')meta.requests={request:{operationId}};
 if(kind==='source-claim')meta.handoffSourceClaims={};
 if(kind==='navigation-claim')meta.handoffNavigationClaims={};
 if(kind==='duplicate-owner')meta.active[9]={...meta.active[owner]};
 if(kind==='goal-provisional')f.data['chatgpt-goal-cas:provisional']={unknown:true};
 if(kind==='retry-provisional')f.data['chatgpt-retry-cas:provisional']=false;
 if(kind==='live-owner')f.open([{id:owner}]);
 if(kind==='owner-reopened')f.onQuery(count=>{if(count===1)f.open([{id:owner}]);});
 if(kind==='invalid-tabs')f.open([{id:'unproven-owner'}]);
 if(kind==='query-failure')f.onQuery(()=>{throw Error('Synthetic query unavailable');});
 if(kind==='journal-failure')runInContext("journalFailure='Synthetic unresolved write'",f.context());
 if(kind==='ingress-query')f.onQuery(count=>{if(count===2)f.context().recordJournalIngress({kind:'request.started'},{id:owner,url:'https://chatgpt.com/'});});
 if(kind==='ingress-read')f.onRead((_keys,count)=>{if(count===2)f.context().recordJournalIngress({kind:'request.started'},{id:owner,url:'https://chatgpt.com/'});});
 if(kind==='unknown-ingress')f.onRead((_keys,count)=>{if(count===2)f.context().recordJournalIngress({kind:'request.started'},{id:99,url:'https://chatgpt.com/'});});
 if(kind==='late-record-race'||kind==='late-meta-race')f.onRead((_keys,count)=>{if(count!==9)return;
  if(kind==='late-record-race')record.prompt+=' changed after final proof';else meta.active[owner].consumed=true;
 });
 if(['record-race','token-race','new-token','provisional-race'].includes(kind))f.onQuery(count=>{if(count!==2)return;
  if(kind==='record-race')record.prompt+=' changed';
  if(kind==='token-race')meta.active[owner].consumed=true;
  if(kind==='new-token')meta.active[owner]={...meta.active[owner],at:meta.active[owner].at+1};
  if(kind==='provisional-race')f.data['chatgpt-goal-cas:provisional']={unknown:true};
 });
 if(kind==='storage-failure')f.onRead(()=>{throw Error('Synthetic storage unavailable');});
 const before=structuredClone(f.data);await assert.rejects(()=>f.revoke(expected),kind+' refuses unproven revocation');
 assert.equal(f.rows().some(row=>row.kind==='handoff.unspent_token_revoked'),false);assert.equal(f.writes.length,0,kind+' changes no authority');
 assert.deepEqual(f.data['chatgpt-goal:'+other],before['chatgpt-goal:'+other]);assert.deepEqual(f.data[metaKey].active[8],before[metaKey].active[8]);
}
for(const committed of [false,true]) {
 const f=await fixture(),expected=f.token();
 f.onWrite(values=>{if(committed)Object.assign(f.data,structuredClone(values));throw Error('Synthetic atomic-write acknowledgement lost');});
 await assert.rejects(()=>f.revoke(expected));f.onWrite(null);await assert.rejects(()=>f.revoke(expected));
 assert.equal(Boolean(f.data[metaKey].active[owner]),!committed,'an uncertain write never recreates a grant');
 f.boot();if(committed)await assert.rejects(()=>f.revoke(expected));
 assert.equal(f.rows().filter(row=>row.kind==='handoff.unspent_token_revoked').length,committed?1:0);
 assert.equal(f.data[metaKey].active[8].consumed,true);
}
{
 const f=await fixture(),worker=readFileSync('extension/service-worker.js','utf8'),start=worker.indexOf('function revokeClosedHandoffTokens()'),end=worker.indexOf('async function taskWaitDigest(',start);
 assert.ok(start>0&&end>start);const meta=f.data[metaKey];
 meta.active[9]={kind:'handoff.sending',operationId:'known-source',at:1,sourceUrl:other};
 meta.active[10]={kind:'handoff.sending',operationId:'known-tab',at:1};meta.tabs[10]={id:10,url:other};
 meta.active[11]={kind:'handoff.sending',operationId:'consumed',at:1,consumed:true};meta.active[12]={kind:'retry.send_intent',operationId:'retry',at:1};
 const calls:unknown[][]=[],real=f.context().revokeClosedUnspentHandoff;
 f.context().revokeClosedUnspentHandoff=(...args:unknown[])=>{calls.push(args);return real(...args);};f.context().ensureJournalStartupRecovery=async()=>{};
 runInContext(readFileSync('extension/goal-policy.js','utf8'),f.context());runInContext('let closedHandoffSweep=null;'+worker.slice(start,end),f.context());
 const gate=deferred();let probing=false;f.onQuery(async()=>{probing=true;await gate.promise;});
 const sweep=f.context().revokeClosedHandoffTokens();assert.equal(f.context().revokeClosedHandoffTokens(),sweep,'maintenance coalesces concurrent wakeups');
 await tick();assert.equal(probing,true);
 const readyStart=worker.indexOf('async function ensureGoalCoordinatorRecovery()');
 runInContext(worker.slice(readyStart,worker.indexOf('\nconst goalController=',readyStart)),f.context());
 runInContext(readFileSync('extension/goal-store.js','utf8'),f.context());
 const goals=f.context().ChatGPTGoalStore.create({storage:f.storage,tabs:{},appendJournal:async()=>assert.fail('a snapshot grants no send'),ready:f.context().ensureGoalCoordinatorRecovery});
 let observed=false;const reading=goals.get(other).then((goal:Value)=>{observed=true;assert.equal(goal.id,'original-other-goal');});
 await tick();assert.equal(observed,true,'closed-token maintenance never puts clean Goal reads behind its browser query');
 gate.resolve();await sweep;await reading;
 assert.deepEqual(calls.map(args=>args[0]),[owner]);assert.equal(f.data[metaKey].active[owner],undefined);
 assert.equal(f.data[metaKey].active[9].operationId,'known-source');assert.equal(f.data[metaKey].active[8].consumed,true);
}
console.log('Closed handoff token: atomic unused-capability revocation, authorization orderings, retained context, strict races and bounded maintenance passed.');
