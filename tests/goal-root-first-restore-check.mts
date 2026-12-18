import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
import {parseHTML} from 'linkedom';
type Value=Record<string,any>;
const root='https://chatgpt.com/',url=root+'c/root-explicit-restore-fixture',path='/c/root-explicit-restore-fixture';
const goalKey='chatgpt-goal:'+url,composerKey='chatgpt-goal-composer:7',metaKey='chatgpt-journal:meta',eventPrefix='chatgpt-journal:event:';
const worker=readFileSync('extension/service-worker.js','utf8');
async function fixture(followups=0,quick=false,rootReceiptUrl:string|null='') {
 const data:Value={},sent:Value[]=[],receipts=new Map<string,Value>();
 let clock=100000,live=url,probes=0,id=0,latest:Value|null=null,onProbe:((count:number)=>void|Promise<void>)|null=null,onEvent:(()=>void)|null=null,onRecovery:(()=>void)|null=null;
 const goal='Review docs &#x20;',links=['https://example.test/spec'];
 let body='[https://example.test/spec](https://example.test/spec)';
 for(let i=0;i<3;i++)body='['+body.replace(/[\[\]\\]/g,'\\$&')+'](https://example.test/spec)';
 body='Review '+body+' &#x20;';
 const rows=[{id:'root-original-user',at:100100,text:body},...Array.from({length:followups},(_,i)=>({id:'sent-followup-'+i,
  at:quick?104100+i*4000:140100+i*40000,text:quick&&i===0?goal:'Sent clarification '+(i+1)}))];
 const entries:Value[]=rows.map((row,i)=>({id:row.id,conversationId:'root-explicit-restore-fixture',isReadOnly:false,isMostRecentTurn:i===rows.length-1,
  timestampTurns:[{role:'user',sentAtMs:row.at}],turn:{status:'in_progress',messageIds:[row.id],items:[{type:'user-message',messageId:row.id,message:row.text},
   {type:'assistant-message',messageId:'latest-answer',message:'More work remains',phase:'final_answer',completed:true}]}}));
 const last=rows.at(-1)!;
 const {document}=parseHTML('<html><body><section data-app-shell-active-page="true"><article><div data-turn="user"></div><div data-turn="assistant"><div class="markdown">More work remains</div></div></article></section><button data-testid="stop-button"></button></body></html>');
 const article=document.querySelector('article')!,user=article.firstElementChild!,assistant=article.lastElementChild!;
 article.setAttribute('data-content-search-turn-key',last.id);user.setAttribute('data-chatgpt-search-unit-key',last.id+':0:user');
 user.setAttribute('data-chatgpt-search-message-ids',last.id);user.textContent=last.text;
 assistant.setAttribute('data-chatgpt-search-unit-key',last.id+':1:assistant');assistant.setAttribute('data-chatgpt-search-message-ids','latest-answer');
 for(const node of document.querySelectorAll('*'))Object.assign(node,{getClientRects:()=>[{width:10,height:10}]});
 Object.assign(article,{__reactFiber$test:{memoizedProps:{entries},return:null}});
 const storage={get:async(keys:string|string[]|null)=>structuredClone(keys===null?data:Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(key=>[key,data[key]]))),
  set:async(values:Value)=>Object.assign(data,structuredClone(values))};
 const context=createContext({URL,document,console,location:{origin:'https://chatgpt.com',pathname:path},Date:class extends Date{static now(){return clock;}},
  goalRequestObservations:new Map(),handoffKey:()=> 'chatgpt-handoff:7',
  latestRequestReceipt:async()=>structuredClone(latest),readRequestReceipt:async(_tab:number,selection:Value)=>structuredClone(receipts.get(selection.requestId)||null),
  chrome:{runtime:{getManifest:()=>({version:'fixture'})},storage:{local:storage},tabs:{get:async()=>({id:7,url:live}),sendMessage:async(_tab:number,message:Value)=>{if(message.type==='CHATGPT_GOAL_DISPATCH')sent.push(message);return {ok:true};}}}});
 for(const name of ['goal-policy','goal-lineage','goal-store','goal-recovery-journal','completion-probe','journal-store','handoff-title'])runInContext(readFileSync('extension/'+name+'.js','utf8'),context);
 runInContext(worker.slice(worker.indexOf('function goalRecoveryProof('),worker.indexOf('async function reconcileStoppedGoalPreparation(')),context);
 context.chrome.scripting={executeScript:async({func,args}:Value)=>{assert.equal(func,context.inspectCompletedTurn);const result=context.inspectCompletedTurn(...args);await onProbe?.(++probes);return [{result}];}};
 await runInContext("initializeJournal('fixture')",context);
 const append=async(event:Value,tab?:Value,options?:Value)=>{const result=await context.appendJournal(event,tab||{id:7,url:event.observedTabUrl||event.sourceUrl||url},options);
  if(event.kind==='goal.composer_restored')onEvent?.();if(event.kind==='goal.recovery'&&event.recoveryKind==='retry.confirmed')onRecovery?.();return result;};
 const dependencies={storage,tabs:context.chrome.tabs,appendJournal:append,now:()=>clock,uuid:()=>`root-arm-${++id}`};
 const store=context.ChatGPTGoalStore.create(dependencies);context.goalController=store;
 const arm=await store.composerArm({tabId:7,url:root,rules:'Preserve the requested scope',maxContinuations:7,maxMinutes:60});
 await store.composerRequest({tabId:7,armId:arm.record.id,url:root,requestId:'root-request',startedAt:100100,submission:{userId:rows[0].id,userText:body}});
 await store.composerIntent({tabId:7,armId:arm.record.id,url:root,eventAt:100000,text:goal,baselineKey:'',linkTargets:links});
 await store.composerRequest({tabId:7,armId:arm.record.id,url:root,requestId:'root-request',startedAt:100100});
 for(const [index,row] of rows.entries()) {
  const requestId=index?'followup-request-'+index:'root-request';
  await append({kind:'request.started',sourceUrl:index?url:root,observedTabUrl:index?url:root,requestId,eventAt:row.at});
  const receipt={tabId:7,requestId,startedAt:row.at,url:index?url:rootReceiptUrl,submittedUserId:row.id,operationId:null};receipts.set(requestId,receipt);latest=receipt;
  if(!index)await append({kind:'tab.updated',sourceUrl:root,changes:{url}},{id:7,url});
  else await store.composerFollowup({tabId:7,url,requestId,startedAt:row.at,submission:{userId:row.id,userText:row.text}});
 }
 clock=300100;
 runInContext(worker.slice(worker.indexOf('async function restoreMissingComposerGoal('),worker.indexOf('// A positively accepted later manual message')),context);
 runInContext(worker.slice(worker.indexOf('async function reconcileConfirmedGoalRetry('),worker.indexOf('async function reconcileCompletedSourceHandoff(')),context);
 const logSource=worker.slice(worker.indexOf("  if (message?.type === 'CHATGPT_LOG_EVENT')"),worker.indexOf("  if (message?.type === 'CHATGPT_INSPECT_HANDOFF_SEED')"));
 runInContext('globalThis.logEvent=(message,sender,sendResponse)=>{'+logSource+'}',context);
 const log=(event:Value)=>new Promise<Value>(resolve=>context.logEvent({type:'CHATGPT_LOG_EVENT',event:{sourceUrl:url,...event}},{tab:{id:7,url},frameId:0},resolve));
 const events=()=>Object.entries(data).filter(([key])=>key.startsWith(eventPrefix)).map(([,value])=>value as Value).sort((a,b)=>a.sequence-b.sequence);
 return {data,events,sent,store,context,entries,document,goal,links,body,rows,receipts,log,append,
  nativeUser:(row:Value)=>{for(const entry of entries)entry.isMostRecentTurn=false;entries.push({id:row.id,conversationId:'root-explicit-restore-fixture',isReadOnly:false,isMostRecentTurn:true,timestampTurns:[{role:'user',sentAtMs:row.at}],turn:{status:'in_progress',items:[{type:'user-message',messageId:row.id,message:row.text},{type:'assistant-message',messageId:'latest-answer',message:'More work remains',phase:'final_answer',completed:true}]}});article.setAttribute('data-content-search-turn-key',row.id);user.setAttribute('data-chatgpt-search-unit-key',row.id+':0:user');user.setAttribute('data-chatgpt-search-message-ids',row.id);user.textContent=row.text;assistant.setAttribute('data-chatgpt-search-unit-key',row.id+':1:assistant');},
  restore:(confirmed=true)=>runInContext(`restoreMissingComposerGoal(7,'${url}','${arm.record.id}',${confirmed})`,context),
  observe:()=>runInContext(`reconcileWaitingGoalAnswer(7,'${url}')`,context),
  complete:()=>{entries.at(-1)!.turn.status='complete';document.querySelector('[data-testid="stop-button"]')?.remove();},
  restart:()=>{context.goalController=context.ChatGPTGoalStore.create(dependencies);latest=null;},receipt:(value:Value|null)=>{latest=value;},
  interceptRestore:(change:(value:Value)=>Value)=>{context.goalController={...store,composerRestore:(value:Value)=>store.composerRestore(change(value))};},
  time:(value:number)=>{clock=value;},route:(value:string)=>{live=value;},onProbe:(fn:typeof onProbe)=>{onProbe=fn;},onEvent:(fn:()=>void)=>{onEvent=fn;},onRecovery:(fn:()=>void)=>{onRecovery=fn;}};
}
{
 const f=await fixture(2,true);await f.restore();
 assert.deepEqual(f.data[goalKey].supplements.map((value:Value)=>value.userText),f.rows.slice(1).map(row=>row.text),
  'close native follow-ups, including a repeated saved objective, remain separate clarifications');
}

// Final proof ignores positively unrelated activity, but uses the last native state.
{
 const f=await fixture();f.onProbe(async count=>{if(count===3)await f.context.appendJournal({kind:'watcher.started',sourceUrl:root+'c/unrelated'},{id:8,url:root+'c/unrelated'});});
 assert.equal((await f.restore()).ok,true);assert.ok(f.data[goalKey],'unrelated watcher activity does not invalidate the scoped proof');
}
for(const response of ['More work remains','GOAL_COMPLETE']) {
 const f=await fixture();f.complete();f.entries[0].turn.items[1].message=response;
 f.document.querySelector('.markdown')!.textContent=response;
 f.onProbe(count=>{if(count===3){f.entries[0].turn.status='in_progress';const stop=f.document.createElement('button');stop.setAttribute('data-testid','stop-button');Object.assign(stop,{getClientRects:()=>[{width:10,height:10}]});f.document.body.append(stop);}});
 await f.restore();assert.equal(f.data[goalKey].phase,'waiting','final active native evidence overrides an older completed answer/marker');assert.equal(f.sent.length,0);
}
{
 const f=await fixture();delete f.data[composerKey].requestCandidate;f.receipts.delete('root-request');
 const result=await f.restore();assert.equal(result.ok,false);assert.equal(result.errorCode,'GOAL_RESTORE_ORIGINAL_UNPROVEN');
 assert.equal(f.data[composerKey].intent.text,f.goal);assert.equal(f.sent.length,0);
}

async function acceptedRetry(variant='valid') {
 const f=await fixture(0,false,variant==='literal-ROOT'?root:variant==='null-url'?null:'');await f.restore();f.complete();f.time(400000);
 assert.equal(f.context.ChatGPTHandoffTitle.chatUrl(root),'','actual request utility canonicalizes ROOT to an empty receipt URL');
 if(variant==='missing-receipt')f.receipt(null);
 if(variant==='root-plan-proof')f.data[goalKey].restoredOriginal.submittedText+=' Not captured';
 const event={operationId:'accepted-retry',attemptId:'100100',requestId:'root-request',promptKey:f.data[goalKey].expectedPromptKey,text:'Continue the saved task'};
 assert.equal((await f.log({...event,kind:'retry.planned'})).ok,true);
 await f.append({...event,kind:'retry.send_intent'});
 await f.append({...event,kind:'send.authorized'});
 const row={id:'retry-native-user',at:400100,text:event.text};f.nativeUser(row);
 await f.append({kind:'request.started',sourceUrl:url,requestId:'retry-request',eventAt:row.at});
 await f.append({...event,kind:'send.dispatched'});await f.append({...event,kind:'retry.clicked'});
 f.receipt({tabId:7,url,operationId:event.operationId,requestId:'retry-request',startedAt:row.at,submittedUserId:row.id});
 if(variant==='payload')f.events().find(e=>e.kind==='send.dispatched')!.text='Different native payload';
 if(variant==='missing-grant')delete f.data[eventPrefix+String(f.events().find(e=>e.kind==='send.authorized')!.sequence).padStart(12,'0')];
 if(variant==='receipt')f.receipt({tabId:7,url,operationId:event.operationId,requestId:'different',startedAt:row.at,submittedUserId:row.id});
 if(variant==='Pause')await f.store.control({url,tabId:7,action:'pause'});
 if(variant==='Stop')await f.store.control({url,tabId:7,action:'stop'});
 if(variant==='current-goal')f.onProbe(count=>{if(count===1)f.data[goalKey].id='a-new-goal';});
 if(variant==='event-race')f.onRecovery(()=>f.context.recordJournalIngress({kind:'request.started',sourceUrl:url},{id:8,url}));
 if(variant==='event-goal-race')f.onRecovery(()=>{f.data[goalKey].id='a-new-goal';});
 if(variant==='refused-proof'||variant==='bad-fence'||variant==='bad-snapshot')f.context.goalController={...f.store,retry:(value:Value)=>f.store.retry({...value,...(variant==='refused-proof'?{proofStillCurrent:()=>false}:variant==='bad-fence'?{queuedResumeFence:{...value.queuedResumeFence,requestId:'forged'}}:{expectedRecord:{...value.expectedRecord,id:'stale'}})})};
 if(variant==='native-race')f.onProbe(count=>{if(count===1)f.entries.at(-1)!.turn.items[0].message='Changed retry body';});
 if(variant==='ingress-race')f.onProbe(count=>{if(count===1)f.context.recordJournalIngress({kind:'request.started',sourceUrl:url},{id:8,url});});
 const callback={...event,kind:'retry.confirmed',confirmation:'native-user-and-request',newPromptKey:path+'|'+row.id+':0:user'};
 await f.log(variant==='stale-callback'?{...callback,newPromptKey:path+'|stale-user:0:user'}:callback);return {f,callback,row};
}
{
 const {f,callback,row}=await acceptedRetry();
 assert.equal(f.data[goalKey].queuedResumeFence.userId,row.id,'actual confirmed-retry producer advances the exact persisted request fence');
 assert.equal(f.data[goalKey].expectedPromptKey,callback.newPromptKey);assert.equal(f.sent.length,0);
 await f.log(callback);assert.equal(f.data[goalKey].queuedResumeFence.userId,row.id,'duplicate callbacks retain the same fence');
 f.restart();f.complete();await f.observe();assert.equal(f.sent.length,1,'accepted retry completes once after worker receipt-cache loss');
 await f.observe();assert.equal(f.sent.length,1);
}
{
 const {f,row}=await acceptedRetry('Pause');assert.equal(f.data[goalKey].phase,'paused');
 assert.equal(f.data[goalKey].queuedResumeFence.userId,row.id,'confirmed bookkeeping preserves Pause and binds the exact accepted retry');
 f.complete();await f.observe();assert.equal(f.sent.length,0);await f.store.control({url,tabId:7,action:'resume'});
 f.restart();await f.observe();assert.equal(f.sent.length,1,'Resume observes the accepted retry after receipt-cache loss');
}
for(const variant of ['literal-ROOT','null-url']) {
 const {f,row}=await acceptedRetry(variant);assert.equal(f.data[goalKey].queuedResumeFence.userId,row.id,variant+' uses only the exact captured original/allocation proof');
 f.restart();f.complete();await f.observe();assert.equal(f.sent.length,1);
}
for(const variant of ['payload','missing-grant','receipt','Stop','native-race','ingress-race','current-goal','event-race','event-goal-race','refused-proof','bad-fence','bad-snapshot','stale-callback','root-plan-proof','missing-receipt']) {
 const {f}=await acceptedRetry(variant);assert.equal(f.data[goalKey].queuedResumeFence.userId,'root-original-user',variant+' cannot release the old fence');
 f.complete();await f.observe();assert.equal(f.sent.length,0);
}
{
 const f=await fixture();await f.restore();await f.store.retry({url,tabId:7,kind:'retry.confirmed',promptKey:path+'|forged:0:user',attemptId:'400100'});
 assert.equal(f.data[goalKey].queuedResumeFence.userId,'root-original-user');assert.equal(f.data[goalKey].expectedPromptKey,path+'|root-original-user:0:user');
}

for(const followups of [0,2]) {
 const f=await fixture(followups),pending=structuredClone(f.data[composerKey]);
 assert.equal(f.context.ChatGPTGoalPolicy.submittedTextMatches(f.goal,f.body,f.body,f.links),false,'changed native body is never equivalent to the saved objective');
 assert.equal((await f.restore(false)).pending,true);assert.equal(Boolean(f.data[goalKey]),false,'background matching cannot adopt the changed body');
 const result=await f.restore();assert.equal(result.ok,true);assert.notEqual(result.pending,true,'explicit fresh ROOT Restore must bind');
 const restored:Value=f.data[goalKey];assert.equal(restored.goal,f.goal);assert.equal(restored.id,pending.id);assert.equal(restored.phase,'waiting');
 assert.deepEqual(restored.goalLinkTargets,f.links);assert.equal(restored.rules,pending.config.rules);
 assert.equal(restored.startedAt,100100);assert.equal(restored.deadlineAt,100100+60*60000);assert.equal(restored.maxContinuations,7);assert.equal(restored.continuations,0);
 assert.equal(restored.restoredOriginal.submittedText,f.body);assert.equal(restored.restoredOriginal.submittedUserId,f.rows[0].id);
 assert.equal(restored.restoredIntent.confirmation,'explicit-root-user');
 assert.deepEqual(restored.supplements.map((item:Value)=>item.userText),f.rows.slice(1).map(row=>row.text),'the original anchor is not a clarification');
 assert.equal(f.sent.length,0,'a running answer is never interrupted or replayed');
 const handoff=f.context.ChatGPTGoalPolicy.handoffText(restored);assert.ok(handoff.includes(f.goal));assert.ok(handoff.includes(f.links[0]));assert.equal(handoff.includes(f.body),false);
 f.restart();f.complete();await f.observe();assert.equal(f.sent.length,1,'actual writer admits one protected continuation after worker cache loss');
 assert.equal(f.sent[0].type,'CHATGPT_GOAL_DISPATCH');assert.ok(f.sent[0].text.includes(f.goal));assert.ok(f.sent[0].text.includes(f.links[0]));assert.equal(f.sent[0].text.includes(f.body),false);
 for(const row of f.rows.slice(1))assert.ok(f.sent[0].text.includes(row.text));
 await f.restore();await f.observe();assert.equal(f.sent.length,1,'duplicate Restore/completion cannot send again');
 if(!followups) {
  const goal=f.data[goalKey],operation=goal.operation;
  await f.context.goalController.intent({url,tabId:7,id:goal.id,operationId:operation.id,text:operation.text,baselineKey:goal.expectedPromptKey});
  await f.context.appendJournal({kind:'send.authorized',sourceUrl:url,operationId:operation.id},{id:7,url});
  assert.equal(f.data[metaKey].active[7].consumed,true,'actual writer admits the same one-use first-root fence at send authorization');
 }
}
for(const scenario of ['prefix-gap','anchor-error','suffix-gap','suffix-error','missing-proof','wrong-id','wrong-body','wrong-allocation','unknown-target','active-grant',
 'missing-followup','changed-followup','Stop-race','route-race','native-race','ingress-race','event-ingress-race']) {
 const f=await fixture(2),allowed=scenario==='prefix-gap'||scenario==='anchor-error';
 const original=f.events().find(event=>event.requestId==='root-request')!,allocation=f.events().find(event=>event.kind==='tab.updated')!;
 if(scenario==='prefix-gap')delete f.data[eventPrefix+String(original.sequence-1).padStart(12,'0')];
 if(scenario==='anchor-error')original.previousWriteError='A failure before the original request';
 if(scenario==='suffix-gap')delete f.data[eventPrefix+String(allocation.sequence).padStart(12,'0')];
 if(scenario==='suffix-error')allocation.previousWriteError='A failure inside the original suffix';
 if(scenario==='missing-proof'){delete f.data[composerKey].requestCandidate;f.receipts.delete('root-request');}
 if(scenario==='wrong-id')f.data[composerKey].requestCandidate.submission.userId='wrong-native-original';
 if(scenario==='wrong-body')f.data[composerKey].requestCandidate.submission.userText+=' Unsent text';
 if(scenario==='wrong-allocation')allocation.changes.url=root+'c/other-allocation';
 if(scenario==='unknown-target')f.data[goalKey]={id:'old-unknown-goal',url,phase:'stopped',operation:{id:'old-send',status:'clicked'}};
 if(scenario==='active-grant')f.data[metaKey].active[7]={kind:'goal.send_intent',operationId:'unknown-grant',chatUrl:url};
 if(scenario==='missing-followup')f.events().find(event=>event.requestId==='followup-request-1')!.kind='unrelated';
 if(scenario==='changed-followup')f.entries[1].turn.items[0].message='A changed native clarification';
 if(scenario.endsWith('-race')&&scenario!=='event-ingress-race')f.onProbe(async count=>{if(count!==2)return;
  if(scenario==='Stop-race')await f.store.composerDisarm({tabId:7,armId:f.data[composerKey].id});
  if(scenario==='route-race')f.route(root+'c/other-native-route');
  if(scenario==='native-race')f.entries[0].turn.items[0].message='Changed native original';
  if(scenario==='ingress-race')f.context.recordJournalIngress({kind:'request.started',sourceUrl:url},{id:8,url});
 });
 if(scenario==='event-ingress-race')f.onEvent(()=>f.context.recordJournalIngress({kind:'request.started',sourceUrl:url},{id:7,url}));
 await f.restore().catch(()=>null);
 assert.equal(f.data[composerKey]?.phase==='bound',allowed,scenario+' preserves the exact Root restoration proof');
 assert.equal(f.sent.length,0,scenario+' never replays the original request');
}
for(const scenario of ['not-explicit','wrong-store-body','wrong-store-ID','wrong-original-anchor','wrong-fence','refused-proof','bad-links','null-links']) {
 const f=await fixture();
 if(scenario==='bad-links')f.data[composerKey].intent.linkTargets=['javascript:invalid'];
 if(scenario==='null-links')f.data[composerKey].intent.linkTargets=null;
 f.interceptRestore(value=>{
  if(scenario==='not-explicit')value.userConfirmed=false;
  if(scenario==='wrong-store-body')value.originalRequestProof.submittedText+=' Not observed';
  if(scenario==='wrong-store-ID')value.originalRequestProof.submittedUserId='not-captured';
  if(scenario==='wrong-original-anchor')value.originalAnchor.requestId='different';
  if(scenario==='wrong-fence')value.queuedResumeFence.requestSequence++;
  if(scenario==='refused-proof')value.proofStillCurrent=()=>false;
  return value;
 });
 await assert.rejects(()=>f.restore());assert.equal(f.data[goalKey],undefined,scenario+' is independently rejected by the store');assert.equal(f.sent.length,0);
}
{
 const f=await fixture();delete f.data[composerKey].requestCandidate;
 await f.restore();assert.equal(f.data[goalKey].goal,f.goal);assert.equal(f.data[goalKey].restoredOriginal.submittedText,f.body);
 assert.equal(f.data[goalKey].restoredOriginal.receiptWitness.submittedUserId,'root-original-user','exact cached request ID proves the observed native original independently of text equivalence');
}
for(const scenario of ['missing-allocation','conflicting-allocation','wrong-proof','legacy-record','transferred-record','pending-grant','writer-ingress']) {
 const f=await fixture();await f.restore();const goal=f.data[goalKey],proof=goal.restoredOriginal;
 if(scenario==='missing-allocation')delete f.data[eventPrefix+String(proof.allocationSequence).padStart(12,'0')];
 if(scenario==='conflicting-allocation')f.data[eventPrefix+String(proof.allocationSequence).padStart(12,'0')].changes.url=root+'c/another-allocation';
 if(scenario==='wrong-proof')proof.submittedUserId='different-original';
 if(scenario==='legacy-record')goal.restoredIntent.confirmation='explicit-user';
 if(scenario==='transferred-record')goal.originUrl=root+'c/another-origin';
 if(scenario==='pending-grant')f.data[metaKey].active[7]={kind:'goal.send_intent',operationId:'pending-unknown',chatUrl:url};
 if(scenario==='writer-ingress')await f.context.appendJournal({kind:'request.started',sourceUrl:url,requestId:'later-request',eventAt:300101},{id:8,url});
 f.complete();const native=f.context.inspectCompletedTurn(url,true);
 const result=await f.context.goalController.completion({url,tabId:7,promptKey:native.promptKey,userId:native.userId,
  completionKey:native.promptKey+'|'+native.assistantKey,response:'More work remains',rawExact:false,nativeVerified:true,verifiedQueuedResumeFence:goal.queuedResumeFence});
 assert.equal(result.ok,false,scenario+' is rejected by the actual journal CAS');assert.equal(f.sent.length,0);
}
{
 const f=await fixture();f.time(100100+60*60000+1);await f.restore();assert.equal(f.data[goalKey].phase,'stopped');
 assert.equal(f.data[goalKey].deadlineAt,100100+60*60000);assert.equal(f.sent.length,0);
}
{
 const f=await fixture();await f.restore();f.complete();f.receipt({requestId:'different-request',startedAt:100100});
 await f.observe();assert.equal(f.sent.length,0,'a conflicting receipt never uses the restored immutable fence');
}
{
 const f=await fixture(2);await f.restore();const target=root+'c/confirmed-transfer-target';
 await f.store.handoffBegin({sourceUrl:url,handoffId:'confirmed-transfer',tabId:7});
 await f.store.handoffConfirm({sourceUrl:url,targetUrl:target,handoffId:'confirmed-transfer',tabId:7,acceptedUserId:'accepted-transfer-user'});
 const moved=await f.store.get(target);assert.equal(moved.goal,f.goal);assert.deepEqual(moved.goalLinkTargets,f.links);
 assert.ok(f.context.ChatGPTGoalPolicy.handoffText(moved).includes(f.links[0]));
 assert.equal(moved.restoredOriginal.allocationUrl,url,'transfer does not expand the original root-allocation proof');
}
console.log('Fresh explicit ROOT Restore: actual journal writer, original-only/all clarifications, saved objective/links and cache-loss continuation passed.');
