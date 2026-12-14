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
  context=createContext({URL,console:{...console,error(){},warn(){}},Date:class extends Date{static now(){return 100000;}},chrome:{runtime:{getManifest:()=>({version:'synthetic'})},storage:{local:storage},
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

// Error contexts belong to failed enqueues, not the later successful carrier.
{
 const f=await fixture(),a='https://chatgpt.com/c/failure-a',b='https://chatgpt.com/c/failure-b';
 f.onWrite(values=>{if(Object.values(values).some(row=>row?.kind==='watcher.failed-write'))throw Error('Synthetic failed journal write');});
 await Promise.allSettled([f.append('watcher.failed-write',{sourceUrl:a,operationId:'failed-a'},{id:90,url:a}),
  f.append('watcher.failed-write',{sourceUrl:b,operationId:'failed-b'},{id:91,url:b})]);
 f.onWrite(null);await f.append('watcher.carrier');const row=f.rows().find(row=>row.kind==='watcher.carrier')!;
 assert.equal(row.previousWriteContexts.length,2);assert.deepEqual(row.previousWriteContexts.map((value:Value)=>value.routes),[[a],[b]]);
 assert.ok(row.previousWriteContexts.every((value:Value)=>value.schema===1&&value.unknown===false));
 await f.append('watcher.after-carrier');assert.equal(f.rows().find(row=>row.kind==='watcher.after-carrier')!.previousWriteContexts,undefined);
}
for(const kind of ['legacy','root','missing-observed','missing-goal','overflow','revoke-error']) {
 const f=await fixture();
 if(kind==='legacy')runInContext("journalFailure='Legacy unscoped failure'",f.context());
 f.onWrite(()=>{throw Error('Synthetic scoped-write failure');});
 if(kind==='revoke-error')await assert.rejects(()=>f.revoke());
 else for(let i=0;i<(kind==='overflow'?17:1);i++)await assert.rejects(()=>f.append(kind==='missing-goal'?'goal.failed-write':'watcher.failed-write',
  {sourceUrl:kind==='root'?'https://chatgpt.com/':other,operationId:'foreign-failed-'+i},kind==='missing-observed'?{id:90}:{id:90,url:other}));
 f.onWrite(null);await f.append('watcher.carrier');const row=f.rows().find(row=>row.kind==='watcher.carrier')!;
 assert.equal(row.previousWriteContexts.length,1);assert.equal(row.previousWriteContexts[0].unknown,true,kind+' cannot acquire scope from the carrier');
}

async function sourceFixture(state='active') {
 const f=await fixture(),tabId=32,uid='captured-native-user-0001',url='https://chatgpt.com/c/canonical-source';
 const request=await f.append('request.started',{sourceUrl:'https://chatgpt.com/',operationId:null,requestId:'source-request',eventAt:90000},{id:tabId,url:'https://chatgpt.com/'});
 const key='chatgpt-completion-checkpoint:'+tabId;
 const cp={schema:1,state,url,requestSourceUrl:'https://chatgpt.com/',submittedUserId:uid,requestId:'source-request',startedAt:90000,
  requestSequence:request.sequence,baselineKey:'',promptKey:'/c/canonical-source|'+uid,httpCompleted:false};
 f.data[key]=cp;f.context().chrome.tabs.get=async()=>({id:tabId,url});
 const input={tabId,url,expectedCheckpoint:structuredClone(cp),nextCheckpoint:{...cp,nativeUserId:uid,nativeUserSentAtMs:90003},submittedUserId:uid,proofStillCurrent:()=>true};
 return {...f,key,input,stamp:()=>f.context().recordCanonicalRequestSource(input)};
}
for(const [state,bound] of [['active',false],['complete',false],['complete',true]] as const) {
 const f=await sourceFixture(state);
 if(bound)Object.assign(f.data[f.key],{nativeUserId:f.input.submittedUserId,nativeUserSentAtMs:90003});
 if(bound)Object.assign(f.input.expectedCheckpoint,{nativeUserId:f.input.submittedUserId,nativeUserSentAtMs:90003});
 const before=structuredClone(f.data),result=await f.stamp(),event=f.rows().find(row=>row.kind==='request.source_bound')!;
 assert.equal(result.ok,true);assert.equal(f.data[f.key].sourceBindingSequence,result.sequence);assert.equal(event.userId,f.input.submittedUserId);
 assert.equal(f.data[f.key].state,state,'metadata adoption never reopens a completed checkpoint');
 assert.equal(event.requestSequence,f.input.expectedCheckpoint.requestSequence);assert.equal(event.sourceUrl,f.input.url);assert.equal(event.operationId,null);
 assert.equal(event.proof,'captured-native-user');assert.equal(event.nativeUserSentAtMs,90003);
 const writes=f.writes.length;await f.stamp();assert.equal(f.writes.length,writes,'exact CP/event replay does not append another source binding');
 assert.deepEqual(f.data['chatgpt-handoff:'+owner],before['chatgpt-handoff:'+owner]);assert.deepEqual(f.data['chatgpt-goal:'+other],before['chatgpt-goal:'+other]);
 assert.deepEqual(f.data[metaKey].active,before[metaKey].active,'typed source observation grants or consumes no send');
 await assert.rejects(()=>f.append('request.source_bound'));
}
for(const kind of ['uid','time','request','cp','mutation','route','proof','ingress','provisional','failed-state',
 'complete-missing-capture','complete-missing-source','complete-replaced','complete-native-conflict','complete-ingress','complete-reopen']) {
 const f=await sourceFixture(kind.startsWith('complete')?'complete':kind==='failed-state'?'failed':'active');
 if(kind==='uid')f.input.submittedUserId='different-native-user';
 if(kind==='time')f.input.nextCheckpoint.nativeUserSentAtMs+=10001;
 if(kind==='request')f.data[prefix+String(f.input.expectedCheckpoint.requestSequence).padStart(12,'0')].requestId='different-request';
 if(kind==='cp')f.data[f.key].httpCompleted=true;
 if(kind==='mutation')f.input.nextCheckpoint.httpCompleted=true;
 if(kind==='route')f.context().chrome.tabs.get=async()=>({id:32,url:other});
 if(kind==='proof')f.input.proofStillCurrent=()=>false;
 if(kind==='ingress')f.onRead((_keys,count)=>{if(count===2)f.context().recordJournalIngress({kind:'request.started'},{id:32,url:'https://chatgpt.com/'});});
 if(kind==='provisional')f.data['chatgpt-goal-cas:provisional']=false;
 if(kind==='complete-missing-capture'||kind==='complete-missing-source')for(const value of [f.data[f.key],f.input.expectedCheckpoint,f.input.nextCheckpoint] as Value[])
  delete value[kind==='complete-missing-capture'?'submittedUserId':'requestSourceUrl'];
 if(kind==='complete-replaced')Object.assign(f.data[f.key],{state:'active',requestId:'newer-captured-request'});
 if(kind==='complete-reopen')f.input.nextCheckpoint.state='active';
 if(kind==='complete-native-conflict')for(const value of [f.data[f.key],f.input.expectedCheckpoint] as Value[])value.nativeUserId='different-existing-native-user';
 if(kind==='complete-ingress')f.onRead((_keys,count)=>{if(count===2)f.context().recordJournalIngress({kind:'request.started'},{id:32,url:'https://chatgpt.com/'});});
 const before=structuredClone(f.data);await assert.rejects(()=>f.stamp(),kind+' cannot create a typed native source binding');
 assert.deepEqual(f.data,before);assert.equal(f.rows().some(row=>row.kind==='request.source_bound'),false);
}
{
 const f=await sourceFixture('complete');f.onRead((_keys,count)=>{if(count===1)f.data[f.key].state='failed';});
 await assert.rejects(()=>f.stamp());assert.equal(f.data[f.key].state,'failed');
 assert.equal(f.data[f.key].sourceBindingSequence,undefined,'a newer terminal state cannot be overwritten during a metadata read');
}
for(const state of ['active','complete']) {
 const f=await sourceFixture(state);f.onWrite(values=>{Object.assign(f.data,structuredClone(values));throw Error('Synthetic source-binding ACK lost');});
 await assert.rejects(()=>f.stamp());f.onWrite(null);f.boot();await f.stamp();
 assert.equal(f.rows().filter(row=>row.kind==='request.source_bound').length,1,'atomic CP flag identifies a committed write after restart/ACK loss');
}

// Real coordinator/typed producers must agree with the atomic Goal fence.
for(const lane of ['goal','typed','missing-binding'])for(const error of ['none','foreign','current','unknown','legacy']) {
 const f=await fixture(),url='https://chatgpt.com/c/fence-current',foreign='https://chatgpt.com/c/fence-foreign',goalId='current-fence-goal';
 const own=await f.append('request.started',{sourceUrl:url,operationId:null,requestId:'current-manual',eventAt:80000},{id:31,url});
 const fence={requestId:'current-manual',startedAt:80000,requestSequence:own.sequence,userId:'current-native-user'};
 const expected={id:goalId,url,phase:'waiting',operation:null,queuedResumeFence:fence};f.data['chatgpt-goal:'+url]=expected;
 runInContext(readFileSync('extension/goal-policy.js','utf8'),f.context());
 runInContext(readFileSync('extension/goal-store.js','utf8'),f.context());
 const store=f.context().ChatGPTGoalStore.create({storage:f.storage,tabs:{},appendJournal:f.context().appendJournal,now:()=>100000,uuid:()=> 'foreign-binding-goal'});
 if(lane!=='typed') {
  await store.composerArm({tabId:32,url:'https://chatgpt.com/'});
  await store.composerIntent({tabId:32,url:'https://chatgpt.com/',armId:'foreign-binding-goal',eventAt:100000,text:'Foreign objective',baselineKey:''});
 }
 const userId='foreign-native-user-0001',promptKey='/c/fence-foreign|'+userId;
 const request=await f.append('request.started',{sourceUrl:'https://chatgpt.com/',operationId:null,requestId:'foreign-manual',eventAt:100001},{id:32,url:'https://chatgpt.com/'});
 if(lane==='typed') {
  const cp={schema:1,state:'active',url:foreign,requestSourceUrl:'https://chatgpt.com/',submittedUserId:userId,requestId:'foreign-manual',startedAt:100001,
   requestSequence:request.sequence,baselineKey:'',promptKey};f.data['chatgpt-completion-checkpoint:32']=cp;
  f.context().chrome.tabs.get=async()=>({id:32,url:foreign});
  await f.context().recordCanonicalRequestSource({tabId:32,url:foreign,expectedCheckpoint:cp,nextCheckpoint:{...cp,nativeUserId:userId,nativeUserSentAtMs:100001},submittedUserId:userId,proofStillCurrent:()=>true});
 } else {
  await store.composerRequest({tabId:32,url:'https://chatgpt.com/',armId:'foreign-binding-goal',requestId:'foreign-manual',startedAt:100001,submission:{userId,userText:'Foreign objective'}});
  await store.composerBind({tabId:32,armId:'foreign-binding-goal',url:foreign,requestId:'foreign-manual',startedAt:100001,promptKey,userId,userText:'Foreign objective',userSentAtMs:100001,firstTurn:true,nativeVerified:true});
  if(lane==='missing-binding')delete f.data['chatgpt-goal-composer-binding:foreign-binding-goal'];
 }
 if(error!=='none') {
  if(error==='legacy')runInContext("journalFailure='Legacy unscoped write failure'",f.context());
  else {
   const failedUrl=error==='foreign'?foreign:error==='current'?url:'https://chatgpt.com/',failedOwner=error==='current'?31:32;
   f.onWrite(()=>{throw Error('Synthetic actual producer failure');});
   await assert.rejects(()=>f.append('watcher.loss',{sourceUrl:failedUrl,operationId:'failed-watcher'},{id:failedOwner,url:failedUrl}));f.onWrite(null);
  }
  await f.append('watcher.carrier',{sourceUrl:url,operationId:null},{id:31,url});
 }
 const next={...expected,phase:'completed',queuedResumeFence:null};
 const commit=()=>f.context().appendJournal({kind:'goal.answer_complete',sourceUrl:url,goalId,operationId:goalId},{id:31,url},{goalCAS:{url,expected,next,fence}});
 if(lane!=='missing-binding'&&['none','foreign'].includes(error)){
  const resolved=await f.context().ChatGPTGoalRecoveryJournal.foreignSuffixEvents({storage:f.storage,url,tabId:31,fence,meta:f.data[metaKey],goalId,operationId:goalId});
  assert.ok(resolved.requestSequences.includes(request.sequence),lane+'/'+error+' must resolve the actual committed producer binding');
  await assert.doesNotReject(commit,lane+'/'+error+' must pass the atomic writer fence');assert.equal(f.data['chatgpt-goal:'+url].phase,'completed');
 }
 else {await assert.rejects(commit);assert.equal(f.data['chatgpt-goal:'+url].phase,'waiting');}
}
console.log('Scoped future errors and native ROOT source binding: actual producers, atomic checkpoint/Goal CAS, strict legacy/current/unknown and race refusals passed.');

const wireA='https://chatgpt.com/c/10000000-0000-4000-8000-000000000031',wireB='https://chatgpt.com/c/10000000-0000-4000-8000-000000000032';
const wireUid='captured-wire-user-0001';
for(const wire of [{url:wireB,userId:wireUid},null,undefined,{url:'https://chatgpt.com/',userId:wireUid},
 {url:'https://chatgpt.com/c/not-a-uuid',userId:wireUid},{url:wireB+'?model=synthetic',userId:wireUid},{url:wireB+'#fragment',userId:wireUid},
 {url:'http://chatgpt.com/c/10000000-0000-4000-8000-000000000032',userId:wireUid},{url:wireB,userId:'short'},wireB]) {
 const f=await fixture(),details={tabId:32,requestId:'wire-request',timeStamp:90000,documentUrl:'https://chatgpt.com/'};
 f.data[metaKey].tabs[32]={id:32,url:details.documentUrl};
 const result=await f.context().journalRequest('request.started',details,wire),row=f.rows().find(row=>row.requestId===details.requestId)!;
 const valid=typeof wire==='object'&&wire?.url===wireB&&wire.userId===wireUid;
 assert.equal(result.requestId,details.requestId);assert.equal(result.eventAt,details.timeStamp);
 assert.equal(row.sourceUrl,details.documentUrl);assert.equal(row.observedTabUrl,details.documentUrl);
 assert.equal(row.wireSourceUrl,valid?wireB:undefined);assert.equal(row.wireUserId,valid?wireUid:undefined);
 assert.equal(row.wireSourceProof,valid?'captured-conversation-id':undefined);
 assert.equal(f.data[metaKey].tabs[32].url,details.documentUrl,'wire evidence cannot rewrite the original tab/document route');
}
for(const [documentUrl,wire,blocked,observedUrl] of [['https://chatgpt.com/',wireB,false,'https://chatgpt.com/'],
 [wireA,wireB,true,wireA],[wireB,wireA,true,wireB],['https://chatgpt.com/',wireB,true,wireA]] as const) {
 const f=await fixture(),start=await f.append('request.started',{sourceUrl:wireA,operationId:null,requestId:'own-wire-anchor',eventAt:80000},{id:31,url:wireA});
 const fence={requestId:'own-wire-anchor',startedAt:80000,requestSequence:start.sequence,userId:'own-wire-user'};
 const expected={id:'wire-goal',url:wireA,phase:'waiting',operation:null,queuedResumeFence:fence};f.data['chatgpt-goal:'+wireA]=expected;
 f.data[metaKey].tabs[32]={id:32,url:observedUrl};
 await f.context().journalRequest('request.started',{tabId:32,requestId:'later-wire-request',timeStamp:90000,documentUrl},{url:wire,userId:wireUid});
 const row=f.rows().find(row=>row.requestId==='later-wire-request')!;assert.equal(row.sourceUrl,documentUrl);assert.equal(row.observedTabUrl,observedUrl);assert.equal(row.wireSourceUrl,wire);
 assert.equal(f.data[metaKey].tabs[32].url,observedUrl,'a stale document URL never replaces the observed tab route');
 const next={...expected,phase:'completed',queuedResumeFence:null};
 const commit=()=>f.context().appendJournal({kind:'goal.answer_complete',sourceUrl:wireA,goalId:expected.id,operationId:expected.id},{id:31,url:wireA},
  {goalCAS:{url:wireA,expected,next,fence}});
 if(blocked)await assert.rejects(commit);else await assert.doesNotReject(commit);
}
{
 const f=await fixture();await f.context().journalRequest('request.completed',{tabId:32,requestId:'terminal-without-start',timeStamp:90000,documentUrl:'https://chatgpt.com/'},{url:wireB,userId:wireUid});
 const row=f.rows().find(row=>row.requestId==='terminal-without-start')!;assert.equal(row.sourceUrl,'https://chatgpt.com/');assert.equal(row.wireSourceUrl,undefined);
}
console.log('Wire request source: strict captured UUID conversation, preserved document scope, ROOT fallback and both navigation conflict directions passed.');
{
 const f=await fixture();await f.append('send.authorized');
 await f.context().journalRequest('request.started',{tabId:owner,requestId:'wire-handoff-post',timeStamp:100001,documentUrl:'https://chatgpt.com/'},{url:wireB,userId:wireUid});
 const row=f.rows().find(row=>row.requestId==='wire-handoff-post')!;
 assert.equal(row.operationId,operationId);assert.equal(row.sourceUrl,'https://chatgpt.com/');assert.equal(row.wireSourceUrl,wireB);
 assert.equal(f.data[metaKey].active[owner].requestBinding.sourceUrl,'https://chatgpt.com/','handoff acknowledgement still correlates its original send page');
}
for(const [documentUrl,wire,affectsA,affectsB] of [['https://chatgpt.com/',{url:wireB,userId:wireUid},false,true],
 [wireA,{url:wireB,userId:wireUid},true,true],['https://chatgpt.com/',{url:wireB,userId:'short'},true,true]] as const) {
 const f=await fixture(),a=f.context().journalIngressSnapshot(31,wireA),b=f.context().journalIngressSnapshot(31,wireB);
 await f.context().journalRequest('request.started',{tabId:32,requestId:'wire-ingress',timeStamp:90000,documentUrl},wire);
 assert.equal(f.context().journalIngressChanged(a,31,wireA),affectsA);assert.equal(f.context().journalIngressChanged(b,31,wireB),affectsB);
}

// An original ROOT checkpoint can have a canonical immutable journal row:
// missing documentUrl falls back to the writer's previously observed tab.
for(const variant of ['matching','missing-wire','wire-url','wire-user','source-conflict','observed-conflict']) {
 const f=await sourceFixture(),request=f.data[prefix+String(f.input.expectedCheckpoint.requestSequence).padStart(12,'0')];
 request.sourceUrl=f.input.url;request.observedTabUrl=f.input.url;
 Object.assign(request,{wireSourceProof:'captured-conversation-id',wireSourceUrl:f.input.url,wireUserId:f.input.submittedUserId});
 // The wire contract requires a captured UUID; use a synthetic canonical UUID.
 const canonical='https://chatgpt.com/c/12345678-1234-1234-1234-123456789abc';
 for(const cp of [f.data[f.key],f.input.expectedCheckpoint,f.input.nextCheckpoint]) {cp.url=canonical;cp.promptKey='/c/12345678-1234-1234-1234-123456789abc|'+f.input.submittedUserId;}
 f.input.url=canonical;request.sourceUrl=canonical;request.observedTabUrl=canonical;request.wireSourceUrl=canonical;
 f.context().chrome.tabs.get=async()=>({id:32,url:canonical});
 if(variant==='missing-wire')delete request.wireSourceProof;
 if(variant==='wire-url')request.wireSourceUrl='https://chatgpt.com/c/abcdef01-2345-6789-abcd-ef0123456789';
 if(variant==='wire-user')request.wireUserId='other-captured-user-001';
 if(variant==='source-conflict')request.sourceUrl=other;
 if(variant==='observed-conflict')request.observedTabUrl=other;
 const before=structuredClone(f.data);
 if(variant==='matching') {
  assert.equal((await f.stamp()).ok,true);
  assert.equal(f.data[f.key].requestSourceUrl,'https://chatgpt.com/');
  assert.deepEqual(f.data[prefix+String(f.input.expectedCheckpoint.requestSequence).padStart(12,'0')],before[prefix+String(f.input.expectedCheckpoint.requestSequence).padStart(12,'0')],'source observation never rewrites the original request row');
  assert.equal(f.rows().filter(row=>row.kind==='request.source_bound').length,1);
 } else {await assert.rejects(()=>f.stamp(),{code:'REQUEST_SOURCE_UNPROVEN'});assert.deepEqual(f.data,before,variant);}
}
console.log('Canonical journal source adoption requires exact immutable captured wire URL/user; document/checkpoint source and conflicts stay unchanged.');

// Real request producer supplies document/optional wire evidence without a
// tab object. An absent observation is not a conflicting supplied route.
for(const scenario of ['document','wire','observed-conflict','root']) {
 const f=await fixture(),foreign='https://chatgpt.com/c/abcdef01-2345-6789-abcd-ef0123456789',uid='foreign-wire-user-001';
 if(scenario==='observed-conflict')await f.append('tab.updated',{sourceUrl:other},{id:95,url:other});
 f.onWrite(values=>{if(Object.values(values).some(row=>row?.kind==='request.started'&&row.requestId==='failed-request'))throw Error('Synthetic request journal failure');});
 await assert.rejects(()=>f.context().journalRequest('request.started',{tabId:95,requestId:'failed-request',timeStamp:90000,documentUrl:scenario==='root'?'https://chatgpt.com/':foreign},scenario==='wire'?{url:other,userId:uid}:null));
 f.onWrite(null);await f.append('watcher.carrier');const context=f.rows().find(row=>row.kind==='watcher.carrier')!.previousWriteContexts[0];
 assert.equal(context.unknown,scenario==='observed-conflict'||scenario==='root',scenario);
 if(scenario==='document')assert.deepEqual(context.routes,[foreign]);
 if(scenario==='wire')assert.deepEqual(context.routes,[foreign,other]);
}
