import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
import {parseHTML} from 'linkedom';
const id='11111111-1111-1111-1111-111111111111',other='22222222-2222-2222-2222-222222222222';
// A raw ROOT row may be positively foreign. Diagnostics must use the same
// classifier without exporting its foreign identities or authorizing writes.
{
 const url='https://chatgpt.com/c/'+id,meta={sequence:3,startedAt:1,tabs:{7:{url}}},data:Record<string,any>={
  'chatgpt-journal:meta':meta,['chatgpt-goal:'+url]:{id:'own-goal',url,expectedPromptKey:'/c/'+id+'|u',manualStart:{userId:'u'}},
  'chatgpt-completion-checkpoint:7':{schema:1,state:'complete',url,requestId:'r',startedAt:10,requestSequence:1,promptKey:'/c/'+id+'|u'},
  'chatgpt-request-receipts':[],
  'chatgpt-journal:event:000000000001':{sequence:1,kind:'request.started',tabId:7,requestId:'r',eventAt:10,sourceUrl:url},
  'chatgpt-journal:event:000000000002':{sequence:2,kind:'request.started',tabId:8,requestId:'foreign-secret',eventAt:11,sourceUrl:'https://chatgpt.com/',observedTabUrl:'https://chatgpt.com/'},
  'chatgpt-journal:event:000000000003':{sequence:3,kind:'watcher.started',tabId:8,previousWriteError:'foreign private error',sourceUrl:'https://chatgpt.com/c/'+other}};
 let classifications=0,writes=0;
 const storage={get:async(keys:string|string[])=>Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(key=>[key,data[key]])),set:async()=>{writes++;}};
 const c=createContext({URL,URLSearchParams,Date,setTimeout,clearTimeout,ChatGPTGoalRecoveryJournal:{foreignSuffixEvents:async(input:any)=>{classifications++;assert.equal(input.goalId,'own-goal');assert.equal(input.fence.userId,'u');return {requestSequences:[2],writeErrorSequences:[3]};}}});
 runInContext(readFileSync('extension/journal-reader.js','utf8'),c);
 const result=await c.ChatGPTJournalReader.chatState(storage,{meta},id,{waitSuffix:true});
 assert.equal(classifications,1);assert.deepEqual(JSON.parse(JSON.stringify(result.proofMetadata.tabs[0].waitSuffix.classification)),
  {status:'observed',resolvedForeignRequests:1,unresolvedUnknownRequests:0,resolvedForeignWriteErrors:1,unresolvedWriteErrors:0,firstUnresolvedRequestSequence:null,firstUnresolvedWriteErrorSequence:null});
 assert.equal(writes,0);const exported=JSON.stringify(result.proofMetadata);for(const secret of ['foreign-secret','foreign private error',other])assert.ok(!exported.includes(secret));
}
async function fixture(search:string,automatic=false,withProof:boolean|'bindings'=false) {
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
 if(withProof) {
  data['chatgpt-completion-checkpoint:7']={schema:1,state:'complete',url:'https://chatgpt.com/c/'+id,requestId:'anchor-request',startedAt:123,requestSequence:2,promptKey:'/c/'+id+'|native-user'};
  data['chatgpt-completion-checkpoint:9']={url:'https://chatgpt.com/c/'+other,requestSequence:1};
  data['chatgpt-journal:event:000000000002']={sequence:2,kind:'request.started',tabId:7,requestId:'anchor-request',eventAt:123,sourceUrl:'https://chatgpt.com/c/'+id,operationId:null,text:'private-anchor-text'};
  data['chatgpt-journal:event:000000000003']={sequence:3,kind:'request.started',tabId:7,sourceUrl:'https://chatgpt.com/',previousWriteError:'private-write-error',payload:'private-request-body'};
  delete data['chatgpt-journal:event:000000000004'];data['chatgpt-journal:event:000000000005']={sequence:99,payload:'private-corrupt-body'};
 }
 if(withProof==='bindings') {
  const root=(sequence:number,owner:number)=>({sequence,kind:'request.started',tabId:owner,requestId:'private-request-'+owner,eventAt:1000+owner,sourceUrl:'https://chatgpt.com/'});
  const manual=(sequence:number,owner:number,foreign=false)=>({sequence,kind:'goal.manual_started',tabId:owner,requestId:'private-request-'+owner,startedAt:1000+owner,sourceUrl:'https://chatgpt.com/c/'+(foreign?other:id),promptKey:'/c/'+(foreign?other:id)+'|private-prompt',userId:'private-user-'+owner,userSentAtMs:1000+owner});
  const extra=[{...root(3,20),previousWriteError:'Error: NoSW private-error-text',previousWriteContext:{body:'private-write-context'},journalStage:'commit-event'},manual(4,20,true),root(5,21),{...manual(6,21),bindingProof:'request-user-id',userSentAtMs:null},root(7,22),{...manual(8,22,true),requestId:'wrong-request'},root(9,23),manual(10,23,true),manual(11,23),{...manual(12,22,true),userSentAtMs:999999}];
  for(const row of extra)data['chatgpt-journal:event:'+String(row.sequence).padStart(12,'0')]=row;
  data['chatgpt-journal:meta'].sequence=12;
 }
 let downloads=0,blob:Blob|undefined,filename='',closed=0;
 const timers:(()=>void)[]=[];
 Object.defineProperty(document,'visibilityState',{value:'hidden',writable:true,configurable:true});
 window.close=()=>{closed++;};
 Object.defineProperty(window.HTMLElement.prototype,'click',{configurable:true,value(){if(this.tagName==='A'){downloads++;filename=this.download;}else this.dispatchEvent(new window.Event('click'));}});
 class TestURL extends URL {static override createObjectURL(value:Blob){blob=value;return 'blob:test';}static override revokeObjectURL(){}}
 let stateFailure=false,metaFailure=false,reveals=0;const readKeys:string[]=[];
 const storage={get:async(keys:string|string[])=>{readKeys.push(...(Array.isArray(keys)?keys:[keys]));if(metaFailure&&keys==='chatgpt-journal:meta')throw Error('Synthetic snapshot unavailable');if(stateFailure&&typeof keys==='string'&&keys.startsWith('chatgpt-goal:'))throw Error('Synthetic saved-state read unavailable');
  return Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(k=>[k,structuredClone(data[k])]))}};
 const location={search};
 const context=createContext({document,window,URL:TestURL,URLSearchParams,location,Blob,clearTimeout:()=>{},setTimeout:(fn:()=>void)=>{timers.push(fn);return timers.length;},chrome:{runtime:{getManifest:()=>({version:'fixture-version'})},storage:{local:storage},tabs:{getCurrent:async()=>({id:99}),update:async(id:number,info:any)=>{assert.equal(id,99);assert.equal(info.active,true);reveals++;}}}});
 for(const file of ['goal-recovery-journal.js','journal-reader.js','journal.js'])runInContext(readFileSync('extension/'+file,'utf8'),context);
 const settle=async()=>{for(let i=0;i<20;i++)await new Promise(r=>setImmediate(r));};
 await settle();assert.equal(downloads,automatic?1:0,'only the explicit filtered download entry exports automatically');
 return {document,data,settle,location,readKeys,failState:()=>{stateFailure=true;},failMeta:()=>{metaFailure=true;},reveals:()=>reveals,close:()=>{for(const timer of timers.splice(0))timer();},closed:()=>closed,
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

// Product-export runtime evidence remains metadata-only and per-chat. A
// foreign latest receipt must stay a conflict, never fall back to older proof.
{
 const c=createContext({URL,URLSearchParams,Date,setTimeout,clearTimeout});runInContext(readFileSync('extension/journal-reader.js','utf8'),c);
 const reader=runInContext('ChatGPTJournalReader',c),url='https://chatgpt.com/c/'+id,foreign='https://chatgpt.com/c/'+other,now=1800000000000;
 const meta={tabs:{7:{url},8:{url:foreign},9:{url}},active:{
  7:{chatUrl:url,payload:'grant-secret'},8:{chatUrl:foreign,operationId:'foreign-grant-secret'},
  10:{sourceUrl:url},unknown:{payload:'unknown-grant-secret'}}};
 const data:any={['chatgpt-goal:'+url]:{url,goal:'Own saved goal'},
  'chatgpt-completion-checkpoint:7':{schema:1,state:'active',url,startedAt:123,requestId:'own-request',requestSequence:42,promptKey:'/c/'+id+'|native-turn',nativeUserId:'own-user',userText:'checkpoint-secret',pendingIntent:{text:'draft-secret'}},
  'chatgpt-completion-checkpoint:9':{url:foreign,requestId:'foreign-request-secret'},
  'chatgpt-request-receipts':[{tabId:7,url,requestId:'local-only',cachedAt:now}]};
 const sessionData:any={'chatgpt-request-receipts':[
  {tabId:7,url,requestId:'expired',cachedAt:now-86400000},
  {tabId:7,url,requestId:'own-request',startedAt:123,submittedUserId:'own-user',operationId:'own-op',cachedAt:now,userText:'receipt-secret',submission:{userText:'submission-secret'}},
  {tabId:9,url,requestId:'older-matching',cachedAt:now-1},
  {tabId:9,url:foreign,requestId:'foreign-latest-secret',cachedAt:now}]};
 let writes=0;const reads:string[][]=[];
 const storage={get:async(keys:string|string[])=>{const list=Array.isArray(keys)?keys:[keys];reads.push(list);assert.ok(list.length<=25);return Object.fromEntries(list.map(key=>[key,data[key]]));},set:()=>writes++};
 const sessionStorage={get:async(key:string)=>({[key]:sessionData[key]}),set:()=>writes++};
 const result=await reader.chatState(storage,{meta},id,{sessionStorage,sessionStorageArea:'session',now:()=>now});
 assert.equal(result.ok,true);assert.equal(result.proofMetadataVersion,1);assert.equal(result.proofMetadata.ok,true);
 const [own,conflict]=result.proofMetadata.tabs;
 assert.equal(own.tabId,7);assert.equal(own.completionCheckpoint.requestSequence,42);assert.equal(own.completionCheckpoint.nativeUserId,'own-user');
 assert.equal(own.sessionReceipt.requestId,'own-request');assert.equal(own.sessionReceipt.storageArea,'session');
 assert.deepEqual({...own.activeGrantCounts},{sameTab:1,sameChat:2,unknownSource:1,blocking:3});
 assert.equal(conflict.completionCheckpoint.status,'foreign');assert.equal(conflict.sessionReceipt.status,'foreign');assert.equal(conflict.sessionReceipt.requestId,undefined);
 const diagnosticMeta:any=structuredClone(meta);
 diagnosticMeta.tabs.unknown={url:'https://chatgpt.com/'};
 diagnosticMeta.active.unknown={kind:'retry.send_intent',consumed:true,at:456,operationId:'private-operation-key',chatUrl:'https://chatgpt.com/',sourceUrl:'not-a-canonical-route',payload:'never-export-grant-body'};
 diagnosticMeta.retrySendClaims={privateClaim:{operationId:'private-operation-key',sourceUrl:url,payload:'never-export-index-body'},otherClaim:{operationId:'unrelated-op-secret',sourceUrl:foreign}};
 diagnosticMeta.retryPreparingByChat={[url]:{operationId:'private-operation-key'}};
 diagnosticMeta.requests={privateRequest:{operationId:'private-operation-key',sourceUrl:foreign}};
 diagnosticMeta.handoffSourceClaims={[foreign]:{operationId:'private-operation-key'}};
 diagnosticMeta.handoffNavigationClaims={'private-operation-key':{sourceUrl:url}};
 diagnosticMeta.retryConsumedOperations={'private-operation-key':42};
 const diagnostic=await reader.chatState(storage,{meta:diagnosticMeta},id,{sessionStorage,now:()=>now});
 const blocker=diagnostic.proofMetadata.tabs[0].unknownSourceBlockers[0];
 assert.equal(blocker.kind,'retry.send_intent');assert.equal(blocker.consumed,true);assert.equal(blocker.at,456);
 assert.equal(blocker.ownerIsCurrentTab,false);assert.equal(blocker.ownerHasRecordedTab,true);
 assert.equal(blocker.ownerTabIdValid,false);assert.equal(blocker.consumedState,'true');
 assert.deepEqual({...blocker.sources},{chatUrl:'root',sourceUrl:'noncanonical',recordedTabUrl:'root'});
 assert.equal(blocker.indexEvidence.uniqueCanonicalCandidates,2);assert.equal(blocker.indexEvidence.currentChatCandidates,1);assert.equal(blocker.indexEvidence.foreignChatCandidates,1);
 assert.deepEqual({...blocker.indexEvidence.hits},{retrySendClaims:1,retryPreparingByChat:1,requests:1,handoffSourceClaims:1,handoffNavigationClaims:1});
 assert.equal(blocker.indexEvidence.consumedOperationIndexed,true);
 for(const secret of ['private-operation-key','privateClaim','privateRequest','never-export-grant-body','never-export-index-body','unrelated-op-secret',foreign,'not-a-canonical-route'])assert.ok(!JSON.stringify(diagnostic.proofMetadata).includes(secret),secret+' must remain private');
 const shapeMeta:any=structuredClone(diagnosticMeta);
 shapeMeta.active={'12':{consumed:false,requestBindingSchema:1},'-1':{consumed:true},undefined:{requestBindingSchema:'1'},'9007199254740992':{consumed:'false',requestBindingSchema:null}};
 const shapes=(await reader.chatState(storage,{meta:shapeMeta},id,{sessionStorage,now:()=>now})).proofMetadata.tabs[0].unknownSourceBlockers;
 assert.deepEqual(Array.from(shapes,(item:any)=>[item.ownerTabIdValid,item.consumedState]),[[true,'false'],[false,'true'],[false,'absent'],[false,'malformed']]);
 assert.deepEqual(Array.from(shapes,(item:any)=>item.requestBindingSchema),[1,'absent','malformed','malformed']);
 const observedMeta:any=structuredClone(diagnosticMeta);
 observedMeta.active={'99':{kind:'handoff.sending',operationId:'private-operation-key'}};
 let queried=0,observed=0,lastLive:(()=>boolean)|null=null;
 const observe=async(input:any)=>{observed++;lastLive=input.live;assert.equal(input.live(),true);assert.equal(input.owner,99);assert.equal(input.storage,storage);assert.deepEqual(Array.from(input.openTabIds),[7]);return {ok:true,code:'HANDOFF_UNSPENT_TOKEN_OBSERVED',plan:'never-export-plan',operationId:'private-operation-key',url:foreign};};
 const readOpenTabIds=async()=>{queried++;return [7];};
 const preflight=(await reader.chatState(storage,{meta:observedMeta},id,{sessionStorage,now:()=>now,observeClosedUnspentHandoff:observe,readOpenTabIds})).proofMetadata;
 assert.equal(queried,1);assert.equal(observed,1);assert.equal((lastLive as unknown as ()=>boolean)(),false,'completed observation cannot retain live authority');
 assert.deepEqual({...preflight.tabs[0].unknownSourceBlockers[0].preflight},{ok:true,code:'HANDOFF_UNSPENT_TOKEN_OBSERVED'});
 assert.ok(!JSON.stringify(preflight).includes('never-export-plan'));assert.ok(!JSON.stringify(preflight).includes('private-operation-key'));
 const refusal=(await reader.chatState(storage,{meta:observedMeta},id,{sessionStorage,readOpenTabIds,observeClosedUnspentHandoff:async()=>{throw Object.assign(Error('private raw refusal'),{code:'HANDOFF_UNSPENT_OWNER_OPEN'});}})).proofMetadata.tabs[0].unknownSourceBlockers[0].preflight;
 assert.deepEqual({...refusal},{ok:false,code:'HANDOFF_UNSPENT_OWNER_OPEN'});
 const unavailable=(await reader.chatState(storage,{meta:observedMeta},id,{sessionStorage,observeClosedUnspentHandoff:observe,readOpenTabIds:async()=>{throw Error('private tabs error');}})).proofMetadata.tabs[0].unknownSourceBlockers[0].preflight;
 assert.deepEqual({...unavailable},{ok:false,code:'HANDOFF_UNSPENT_TABS_UNAVAILABLE'});
 let timerCalls=0,timeoutLive:(()=>boolean)|null=null;
 c.setTimeout=(run:()=>void)=>{timerCalls++;if(timerCalls===2)queueMicrotask(run);return timerCalls;};c.clearTimeout=()=>{};
 const timedOut=(await reader.chatState(storage,{meta:observedMeta},id,{sessionStorage,readOpenTabIds,observeClosedUnspentHandoff:async(input:any)=>{timeoutLive=input.live;return new Promise(()=>{});}})).proofMetadata.tabs[0].unknownSourceBlockers[0].preflight;
 assert.deepEqual({...timedOut},{ok:false,code:'HANDOFF_UNSPENT_OBSERVATION_TIMEOUT'});
 assert.equal((timeoutLive as unknown as ()=>boolean)(),false,'timeout cancels observation before further journal batches');
 c.setTimeout=setTimeout;c.clearTimeout=clearTimeout;
 assert.equal(writes,0,'preflight never invokes a journal writer');
 const html=readFileSync('extension/journal.html','utf8');assert.ok(html.indexOf('goal-recovery-journal.js')<html.indexOf('journal-reader.js'));
 for(let i=0;i<30;i++)diagnosticMeta.active['unknown-'+i]={kind:'private content with spaces',sourceUrl:'https://untrusted.invalid/private'};
 const bounded=await reader.chatState(storage,{meta:diagnosticMeta},id,{sessionStorage,now:()=>now});
 assert.equal(bounded.proofMetadata.tabs[0].unknownSourceBlockers.length,25);assert.equal(bounded.proofMetadata.tabs[0].unknownSourceBlockersTruncated,true);
 assert.equal(bounded.proofMetadata.tabs[0].activeGrantCounts.unknownSource,31);
 assert.equal(bounded.proofMetadata.tabs[0].unknownSourceBlockers[1].kind,'unknown');
 assert.equal(writes,0,'additional evidence joins never repair grants or write storage');
 data['chatgpt-journal:meta']={...meta,sequence:5000};const readsBefore=reads.length;
 const limited=await reader.chatState(storage,{meta},id,{sessionStorage,now:()=>now,waitSuffix:true});
 assert.equal(limited.proofMetadata.tabs[0].waitSuffix.code,'WAIT_SUFFIX_LIMIT');assert.ok(!reads.slice(readsBefore).flat().some(key=>key.startsWith('chatgpt-journal:event:')),'oversized suffix is refused without scanning');
 data['chatgpt-journal:meta']={...meta,sequence:43};let suffixReads=0,suffixTimers=0;
 const stalledStorage={get:async(keys:string|string[])=>{if((Array.isArray(keys)?keys:[keys]).some(key=>key.startsWith('chatgpt-journal:event:'))){suffixReads++;return new Promise(()=>{});}return storage.get(keys);}};
 c.setTimeout=(run:()=>void)=>{suffixTimers++;if(suffixTimers===2)queueMicrotask(run);return suffixTimers;};c.clearTimeout=()=>{};
 const stalled=await reader.chatState(stalledStorage,{meta},id,{sessionStorage,waitSuffix:true});
 assert.equal(stalled.ok,true);assert.equal(stalled.proofMetadata.tabs[0].waitSuffix.code,'WAIT_SUFFIX_TIMEOUT');assert.equal(suffixReads,1,'time budget prevents another pending read batch');
 c.setTimeout=setTimeout;c.clearTimeout=clearTimeout;
 const serialized=JSON.stringify(result.proofMetadata);
 for(const secret of ['checkpoint-secret','draft-secret','receipt-secret','submission-secret','foreign-latest-secret','foreign-request-secret',foreign,'grant-secret','older-matching','local-only'])assert.ok(!serialized.includes(secret),secret+' cannot leak into metadata');
 assert.ok(!reads.flat().some(key=>key.endsWith(':8')),'foreign tab keys are not read');assert.equal(writes,0);
 sessionData['chatgpt-request-receipts']=[{tabId:7,url,requestId:'expired',cachedAt:now-86400000}];
 assert.equal((await reader.chatState(storage,{meta},id,{sessionStorage,now:()=>now})).proofMetadata.tabs[0].sessionReceipt.status,'missing','exact TTL expiry is excluded');
 const fallback=await reader.chatState(storage,{meta},id);assert.equal(fallback.proofMetadata.tabs[0].sessionReceipt.storageArea,'local-fallback','three-argument API remains valid');
 const failed=await reader.chatState(storage,{meta},id,{sessionStorage:{get:async()=>{throw Error('private raw failure');}}});
 assert.equal(failed.ok,true);assert.equal(failed.goal.goal,'Own saved goal');assert.equal(failed.proofMetadata.ok,false);assert.equal(failed.proofMetadata.errorCode,'PROOF_METADATA_READ_UNAVAILABLE');assert.ok(!JSON.stringify(failed).includes('private raw failure'));
}

// State-only product exports never scan journal event keys or claim full history.
{
 const state=await fixture('?chat='+id+'&download=1&state=1',true),log=await state.result();
 assert.equal(log.goalState.goal.goal,'Saved objective');assert.equal(log.goalState.proofMetadataVersion,1);
 assert.deepEqual(log.events,[]);assert.equal(log.integrity.coverage,'saved-goal-state-only');assert.equal(log.integrity.complete,false);assert.equal(log.integrity.journalIncluded,false);
 assert.ok(state.filename().startsWith('chatgpt-goal-state-'+id));
 assert.equal(state.document.getElementById('export')!.textContent,'Download Goal diagnostics');
 assert.ok(!state.readKeys.some(key=>key.startsWith('chatgpt-journal:event:')),'diagnostics must not enumerate journal history');
 assert.ok(!JSON.stringify(log).includes('other private payload'));
 state.document.getElementById('refresh')!.click();await state.settle();assert.ok(!state.readKeys.some(key=>key.startsWith('chatgpt-journal:event:')));
}
for(const query of ['?chat='+id+'&download=1&state=1&state=1','?chat='+id+'&download=1&state=bad','?chat='+id+'&state=1','?download=1&state=1']) {
 const invalid=await fixture(query);assert.equal(invalid.downloads(),0);assert.equal(await invalid.export(),null,'ambiguous or unscoped state links must not fall back to full history');
}

// Optional proof diagnostics read only the bounded current-checkpoint suffix.
{
 const proof=await fixture('?chat='+id+'&download=1&state=1&proof=1',true,true),log=await proof.result();
 const suffix=log.goalState.proofMetadata.tabs[0].waitSuffix;
 assert.equal(suffix.status,'observed');assert.equal(suffix.code,'WAIT_SUFFIX_CONFLICT');assert.equal(suffix.firstSequence,2);assert.equal(suffix.head,5);
 assert.deepEqual(suffix.counts,{missing:1,corrupt:1,writeError:1,sameTabRequests:1,sameChatRequests:0,unknownSourceRequests:1});
 assert.deepEqual(suffix.anchor,{matchesCP:true,manual:true});
 assert.deepEqual(suffix.firstConflict,{sequence:3,kind:'request.started',ownerCategory:'same',sourceCategory:'root',observedCategory:'missing',recordedCurrentRouteCategory:'same'});
 assert.equal(log.goalState.proofMetadata.tabs[1].waitSuffix.code,'WAIT_SUFFIX_CHECKPOINT');
 assert.ok(proof.readKeys.filter(key=>key.startsWith('chatgpt-journal:event:')).every(key=>Number(key.split(':').at(-1))>=2),'no scan before current checkpoint');
 assert.ok(proof.readKeys.filter(key=>key.startsWith('chatgpt-journal:event:')).length<=4);
 for(const secret of ['private-anchor-text','private-write-error','private-request-body','private-corrupt-body',other])assert.ok(!JSON.stringify(suffix).includes(secret));
 assert.deepEqual(log.events,[]);assert.equal(log.goalState.ok,true);
}
for(const query of ['?chat='+id+'&download=1&state=1&proof=1&proof=1','?chat='+id+'&download=1&state=1&proof=bad','?chat='+id+'&download=1&proof=1','?proof=1']) {
 const invalid=await fixture(query);assert.equal(invalid.downloads(),0);assert.equal(await invalid.export(),null);
}

{
 const proof=await fixture('?chat='+id+'&download=1&state=1&proof=1',true,'bindings');
 const log=await proof.result(),suffix=log.goalState.proofMetadata.tabs[0].waitSuffix;
 assert.deepEqual(suffix.unknownRootManualBindings,{foreignResolved:1,currentResolved:1,unresolved:1,conflicting:1});
 assert.equal(suffix.firstWriteError.sequence,3);assert.equal(suffix.firstWriteError.previousWriteErrorCategory,'NoSW');assert.equal(suffix.firstWriteError.previousWriteContextPresent,true);assert.equal(suffix.firstWriteError.journalStage,'commit-event');
 for(const secret of ['private-request','private-prompt','private-user','private-error-text','private-write-context',other])assert.ok(!JSON.stringify(suffix).includes(secret));
 proof.data['chatgpt-journal:event:000000000003'].previousWriteError='IO error private message';
 proof.data['chatgpt-journal:event:000000000003'].journalStage='private-stage-text';
 const refreshed=await proof.export();assert.equal(refreshed.goalState.proofMetadata.tabs[0].waitSuffix.firstWriteError.previousWriteErrorCategory,'IO');
 assert.equal(refreshed.goalState.proofMetadata.tabs[0].waitSuffix.firstWriteError.journalStage,undefined);
}

// A foreign observed tab cannot hide an exact current-chat wire route. Unknown
// session receipts expose no request, user, operation or timestamp identifiers.
{
 const c=createContext({URL,URLSearchParams,Date,setTimeout,clearTimeout});runInContext(readFileSync('extension/journal-reader.js','utf8'),c);
 const reader=runInContext('ChatGPTJournalReader',c),url='https://chatgpt.com/c/'+id,foreign='https://chatgpt.com/c/'+other,now=1800000000000;
 const meta={sequence:2,tabs:{7:{url}}},row={sequence:2,kind:'request.started',tabId:8,sourceUrl:foreign,observedTabUrl:foreign,wireSourceProof:'captured-conversation-id',wireSourceUrl:url,wireUserId:'synthetic-foreign-user'};
 const data:any={'chatgpt-journal:meta':meta,'chatgpt-completion-checkpoint:7':{schema:1,state:'active',url,promptKey:'',requestSequence:1,requestId:'own',startedAt:10},'chatgpt-journal:event:000000000001':{sequence:1,kind:'request.started',tabId:7,sourceUrl:url,requestId:'own',eventAt:10},'chatgpt-journal:event:000000000002':row,'chatgpt-request-receipts':[{tabId:7,url:'',cachedAt:now,requestId:'private-unknown-request',submittedUserId:'private-unknown-user',operationId:'private-unknown-operation',startedAt:123}]};
 const storage={get:async(keys:string|string[])=>Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(k=>[k,data[k]]))};
 for(const route of [url,foreign]) {
  row.wireSourceUrl=route;const result=await reader.chatState(storage,{meta},id,{now:()=>now,waitSuffix:true});
  const tab=result.proofMetadata.tabs[0];assert.equal(tab.waitSuffix.counts.sameChatRequests,route===url?1:0);assert.equal(tab.waitSuffix.code,route===url?'WAIT_SUFFIX_CONFLICT':'WAIT_SUFFIX_CLEAR');
  if(route===url)assert.equal(tab.waitSuffix.firstConflict.wireCategory,'same');
  assert.deepEqual(JSON.parse(JSON.stringify(tab.sessionReceipt)),{status:'unknown-source',storageArea:'local-fallback',ttlMs:86400000});
  for(const secret of ['synthetic-foreign-user','private-unknown-request','private-unknown-user','private-unknown-operation'])assert.ok(!JSON.stringify(result).includes(secret));
 }
}

{
 const f=await fixture('?chat='+id+'&download=1',true);assert.equal(f.reveals(),0,'healthy export never activates its helper');
 f.failState();const partial=await f.export();assert.equal(partial.goalState.ok,false);assert.equal(partial.integrity.complete,false);assert.equal(partial.integrity.goalStateReadFailed,true);assert.equal(f.reveals(),1);
 assert.match(f.document.getElementById('status')!.textContent!,/не удалось прочитать сохранённую цель/);f.close();assert.equal(f.closed(),0);
}
{
 const f=await fixture('?chat='+id+'&download=1',true);f.failMeta();const before=f.downloads();await f.export();assert.equal(f.downloads(),before);assert.equal(f.reveals(),1);assert.match(f.document.getElementById('status')!.textContent!,/Не удалось экспортировать/);f.close();assert.equal(f.closed(),0);
}
