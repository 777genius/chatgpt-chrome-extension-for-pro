import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
import {parseHTML} from 'linkedom';
type Value=Record<string,any>;
const url='https://chatgpt.com/c/captured-steering-fixture',path='/c/captured-steering-fixture',text='Finish the synthetic task';
const goalKey='chatgpt-goal:'+url,composerKey='chatgpt-goal-composer:7',prefix='chatgpt-journal:event:';
const worker=readFileSync('extension/service-worker.js','utf8');
async function fixture(origin=2,split=false) {
 const rows=[1000,40000,100100,140100].map((at,i)=>({at,id:'10000000-0000-0000-0000-00000000000'+i,requestId:'manual-request-'+i}));
 let clock=rows[origin].at-100,route=url,probes=0,onProbe:((count:number)=>void|Promise<void>)|null=null,onCommit:(()=>void)|null=null;
 const {document,window}=parseHTML('<html><body><main data-app-shell-active-page="true"></main><button data-testid="stop-button"></button></body></html>');
 Object.defineProperty(window.HTMLElement.prototype,'getClientRects',{value:()=>[{width:10,height:10}],configurable:true});
 Object.defineProperty(window,'getComputedStyle',{value:(node:any)=>({display:node.style?.display||'block',visibility:node.style?.visibility||'visible'}),configurable:true});
 const users:Value[]=rows.map((row,i)=>({type:'user-message',messageId:row.id,serverMessageId:row.id,message:text,...(i>=2?{sentAtMs:null}:{})}));
 const latestIndex=split?3:2;
 const entries:Value[]=rows.slice(0,latestIndex+1).map((row,i)=>({id:row.id,conversationId:'captured-steering-fixture',isReadOnly:false,isMostRecentTurn:i===latestIndex,
  timestampTurns:split&&i>=2?[]:[{role:'user',sentAtMs:row.at}],turn:{status:i===latestIndex?'in_progress':'complete',items:!split&&i===2?[users[2],users[3]]:i===latestIndex?[users[i]]:
   [users[i],{type:'assistant-message',messageId:'older-answer-'+i,message:'Earlier completed answer',phase:'final_answer',completed:true}]}}));
 const article=(entry:Value)=>{
  const node=document.createElement('article');node.setAttribute('data-content-search-turn-key',entry.id);
  for(const [i,item] of entry.turn.items.entries()) {
   const role=item.type==='user-message'?'user':'assistant',unit=document.createElement('div');
   unit.setAttribute('data-chatgpt-search-unit-key',entry.id+':'+i+':'+role);unit.setAttribute('data-chatgpt-search-message-ids',item.messageId);
   if(role==='user')unit.textContent=item.message;else unit.innerHTML='<div class="markdown">'+item.message+'</div>';
   node.append(unit);
  }
  return node;
 };
 for(const entry of entries)document.querySelector('main')!.append(article(entry));
 const current=document.querySelector('article:last-child')!;Object.assign(current,{__reactFiber$fixture:{memoizedProps:{entries},return:null}});
 const data:Value={},dispatched:Value[]=[],receipts=new Map<number,Value>();
 const storage={get:async(keys:string|string[]|null)=>structuredClone(keys===null?data:Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(key=>[key,data[key]]))),
  set:async(values:Value)=>Object.assign(data,structuredClone(values))};
 const context=createContext({URL,document,console,location:{origin:'https://chatgpt.com',pathname:path},Date:class extends Date{static now(){return clock;}},
  manualRequestReceiptsByTab:receipts,goalRequestObservations:new Map(),latestRequestReceipt:async()=>structuredClone(receipts.get(7)||null),
  chrome:{runtime:{getManifest:()=>({version:'fixture'})},storage:{local:storage},tabs:{get:async()=>({id:7,url:route}),
   sendMessage:async(_id:number,message:Value)=>{dispatched.push(message);return {ok:true};}}}});
 for(const name of ['goal-policy','goal-lineage','goal-store','completion-probe','journal-store'])runInContext(readFileSync('extension/'+name+'.js','utf8'),context);
 context.chrome.scripting={executeScript:async({func,args}:Value)=>{assert.equal(func,context.inspectCompletedTurn);const result=func(...args);await onProbe?.(++probes);return [{result}];}};
 await context.initializeJournal('synthetic-captured-recovery');
 const append=async(event:Value)=>{const result=await context.appendJournal(event,{id:7,url});if(event.kind==='goal.manual_started')onCommit?.();return result;};
 const store=context.ChatGPTGoalStore.create({storage,tabs:context.chrome.tabs,appendJournal:append,now:()=>clock,uuid:()=> 'captured-arm'});context.goalController=store;
 const arm=await store.composerArm({tabId:7,url,rules:'Retain the exact criteria',maxContinuations:9,maxMinutes:60});
 await store.composerIntent({tabId:7,url,armId:arm.record.id,eventAt:clock,text,baselineKey:path+'|'+rows[origin-1].id+':0:user'});
 await store.composerRequest({tabId:7,url,armId:arm.record.id,requestId:rows[origin].requestId,startedAt:rows[origin].at,
  submission:{userId:rows[origin].id,userText:text},submittedUserId:rows[origin].id});
 for(const [i,row] of rows.entries()) {
  await append({kind:'request.started',sourceUrl:url,requestId:row.requestId,eventAt:row.at});
  receipts.set(7,{url,requestId:row.requestId,startedAt:row.at,submittedUserId:row.id,operationId:null});
  if(i>origin)await store.composerFollowup({tabId:7,url,requestId:row.requestId,startedAt:row.at,submission:{userId:row.id,userText:text}});
 }
 clock=200100;
  let journalReads=0;const readJournal=context.readJournal;
  context.readJournal=()=>{journalReads++;return readJournal();};
 runInContext(worker.slice(worker.indexOf('function goalRecoveryProof('),worker.indexOf('async function reconcileStoppedGoalPreparation(')),context);
 runInContext(worker.slice(worker.indexOf('async function recoverCapturedComposerGoal('),worker.indexOf('// An initial native conversation may retain its local alias')),context);
 runInContext(worker.slice(worker.indexOf('async function reconcileWaitingGoalAnswer('),worker.indexOf('async function reconcileCompletedSourceHandoff(')),context);
 const events=()=>Object.entries(data).filter(([key])=>key.startsWith(prefix)).map(([,e])=>e as Value).sort((a,b)=>a.sequence-b.sequence);
 return {data,rows,users,entries,document,current,context,store,dispatched,receipts,events,origin,journalReads:()=>journalReads,
  bind:()=>context.bindNativeComposerGoal(7,url,arm.record.id),observe:()=>context.reconcileWaitingGoalAnswer(7,url),
  route:(value:string)=>{route=value;},onProbe:(fn:typeof onProbe)=>{onProbe=fn;},onCommit:(fn:()=>void)=>{onCommit=fn;},
  final:()=>{const latest=entries.at(-1)!,index=latest.turn.items.length;latest.turn.status='complete';latest.turn.items.push({type:'assistant-message',messageId:'current-final',message:'More authorized work remains',phase:'final_answer',completed:true});
   current.insertAdjacentHTML('beforeend','<div data-chatgpt-search-unit-key="'+latest.id+':'+index+':assistant" data-chatgpt-search-message-ids="current-final"><div class="markdown">More authorized work remains</div></div>');document.querySelector('[data-testid="stop-button"]')?.remove();}};
}
for(const [origin,virtualized,split,nullOriginal] of [[1,false,false,false],[2,false,false,false],[1,true,false,false],
 [1,true,false,true],[1,true,true,false],[2,true,true,false]] as const) {
 const f=await fixture(origin,split),pending=structuredClone(f.data[composerKey]);
 if(nullOriginal){f.users[origin].sentAtMs=null;f.entries[origin].timestampTurns=[];}
 if(virtualized) {
  for(const row of Array.from(f.document.querySelectorAll('article')).slice(origin,-1))row.remove();
  const selected=f.context.inspectCompletedTurn(url,true,null,null,null,null,false,{userId:f.rows[origin].id,userText:text});
  assert.equal(selected.ok,true);assert.equal(selected.isLatest,false);assert.equal(selected.userVisibleText,null);
  assert.equal(selected.userId,f.rows[origin].id);assert.equal(selected.userSentAtMs,origin===2||nullOriginal?null:f.rows[origin].at);
  assert.equal(selected.promptKey,path+'|'+f.entries[origin].id+':0:user');
  assert.equal(selected.identityTimeline.length,f.rows.length-origin);
  assert.equal(selected.identityTimeline[0].nativeUserRequestIdentity,true);
  for(const key of ['assistantKey','assistantId','assistantPhase','assistantCompleted','turnStatus','nativeTurnStatus','completionProof','goalResponse','goalRawExact','generating'])
   assert.equal(Object.hasOwn(selected,key),false,'virtualized identity metadata never certifies an old answer: '+key);
 }
 const result=await f.bind(),goal=f.data[goalKey];
 assert.equal(result.ok,true);assert.equal(f.data[composerKey].phase,'bound','captured original and every nullable steering user bind together');
 assert.equal(f.journalReads(),2,'the legacy observation and fallback share their initial full journal snapshot');
 assert.equal(goal.phase,'waiting');assert.equal(goal.operation,null);assert.equal(f.dispatched.length,0,'an active response is never interrupted or resent');
 assert.equal(goal.id,pending.id);assert.equal(goal.goal,text);assert.equal(goal.startedAt,f.rows[origin].at);
 assert.equal(goal.deadlineAt,f.rows[origin].at+60*60000);assert.equal(goal.rules,'Retain the exact criteria');assert.equal(goal.maxContinuations,9);assert.equal(goal.continuations,0);
 assert.deepEqual(goal.supplements.map((s:Value)=>s.userId),f.rows.slice(origin+1).map(row=>row.id),'identical text remains separate ordered user identities');
 for(const supplement of goal.supplements){assert.equal(supplement.userSentAtMs,null);assert.equal(supplement.eventAt,supplement.startedAt,'null is never converted to an artificial zero clock');}
 assert.equal(goal.manualStart.userSentAtMs,origin===2||nullOriginal?null:f.rows[origin].at);
 await f.bind();assert.equal(f.dispatched.length,0);
 f.final();await f.observe();assert.equal(f.dispatched.length,1,'only the latest new final answer can authorize one continuation');
 await f.observe();await f.bind();assert.equal(f.dispatched.length,1,'duplicate recovery and final observation never repeat the dispatch');
}
for(const kind of ['missing-server-id','forged-server-id','missing-followup-server-id','duplicate-entry-id','most-recent','readonly','conversation',
 'mounted-hidden-row','duplicate-row','hidden-unit','hidden-extra-unit','malformed-alias-row','malformed-alias-duplicate','latest-unmounted','latest-duplicate',
 'missing-capture','extra-capture','native-race','Stop']) {
 const f=await fixture(1,true),composer=f.data[composerKey],original=f.document.querySelectorAll('article')[1];
 for(const row of Array.from(f.document.querySelectorAll('article')).slice(1,-1))row.remove();
 if(kind==='missing-server-id')delete f.users[1].serverMessageId;
 if(kind==='forged-server-id')f.users[1].serverMessageId='forged-historical-user';
 if(kind==='missing-followup-server-id')delete f.users[2].serverMessageId;
 if(kind==='duplicate-entry-id')f.entries[2].id=f.entries[1].id;
 if(kind==='most-recent')f.entries[1].isMostRecentTurn=true;
 if(kind==='readonly')f.entries[1].isReadOnly=true;
 if(kind==='conversation')f.entries[1].conversationId='other-conversation';
 if(['mounted-hidden-row','duplicate-row','hidden-unit','hidden-extra-unit','malformed-alias-row','malformed-alias-duplicate'].includes(kind)) {
  f.current.before(original);
  const unit=original.querySelector('[data-chatgpt-search-unit-key$=":user"]')!;
  if(kind==='mounted-hidden-row')original.setAttribute('hidden','');
  if(kind==='duplicate-row')f.current.before(original.cloneNode(true));
  if(kind==='hidden-unit')unit.setAttribute('hidden','');
  if(kind==='hidden-extra-unit'){const duplicate=unit.cloneNode(true) as any;duplicate.setAttribute('hidden','');original.append(duplicate);}
  if(kind==='malformed-alias-row'){f.entries[1].id='historical-native-entry';unit.setAttribute('data-chatgpt-search-message-ids','wrong-user');}
  if(kind==='malformed-alias-duplicate'){
   f.entries[1].id='historical-native-entry';
   const duplicate=original.cloneNode(true) as HTMLElement;
   duplicate.querySelector('[data-chatgpt-search-unit-key$=":user"]')!.setAttribute('data-chatgpt-search-message-ids','wrong-user');
   original.before(duplicate);
   const selected=f.context.inspectCompletedTurn(url,true,null,null,null,null,false,{userId:f.rows[1].id,userText:text});
   assert.equal(selected.reason,'request-identity-row-ambiguous','malformed alias still conflicts with a valid alias');
  }
 }
 if(kind==='latest-unmounted')f.current.remove();
 if(kind==='latest-duplicate')f.current.before(f.current.cloneNode(true));
 if(kind==='missing-capture')composer.sentFollowups.shift();
 if(kind==='extra-capture')composer.sentFollowups.push({...composer.sentFollowups[0]});
 if(kind==='native-race')f.onProbe(count=>{if(count===3)f.users[1].serverMessageId='changed-after-observation';});
 if(kind==='Stop')f.onProbe(async count=>{if(count===3)await f.store.composerDisarm({tabId:7,armId:composer.id});});
 await f.bind().catch(()=>null);
 assert.equal(f.data[goalKey],undefined,kind+' refuses virtualized historical recovery');
 assert.equal(f.dispatched.length,0,kind+' never sends');
 if(kind!=='Stop')assert.equal(f.data[composerKey].phase,'intent',kind+' preserves the captured original and followups');
}
for(const kind of ['missing-original','original-id','original-text','missing-followup','extra-capture','reordered-captures','native-id','native-text','native-server-id','native-unit-id','duplicate-original-native',
 'hidden-unit','duplicate-unit','extra-native','journal-gap','journal-error','automatic-request','receipt-id','receipt-time','receipt-user','receipt-url','receipt-operation',
 'peer-request','unknown-request','readonly','parent-ingress','new-ingress','native-race','Stop','route','commit-ingress','commit-goal']) {
 const f=await fixture(kind==='reordered-captures'?1:2),composer=f.data[composerKey];
 if(kind==='missing-original')delete composer.request.submission;
 if(kind==='original-id')composer.request.submission.userId='wrong-original-id';
 if(kind==='original-text')composer.request.submission.userText+=' Changed';
 if(kind==='missing-followup')composer.sentFollowups=[];
 if(kind==='extra-capture')composer.sentFollowups.push({...composer.sentFollowups[0]});
 if(kind==='reordered-captures')composer.sentFollowups.reverse();
 if(kind==='native-id')f.users[3].messageId='wrong-current-user';
 if(kind==='native-text')f.users[3].message+=' Changed';
 if(kind==='duplicate-original-native'){f.users[0].messageId=f.rows[2].id;f.users[0].message='Different earlier native text';}
 if(kind==='native-server-id')delete f.users[3].serverMessageId;
 const unit=f.current.querySelector('[data-chatgpt-search-unit-key$=":1:user"]')!;
 if(kind==='native-unit-id')unit.setAttribute('data-chatgpt-search-message-ids','wrong-current-id');
 if(kind==='hidden-unit')unit.setAttribute('hidden','');
 if(kind==='duplicate-unit')f.current.append(unit.cloneNode(true));
 if(kind==='extra-native') {
  f.entries[2].turn.items.push({type:'user-message',messageId:'extra-native-user',serverMessageId:'extra-native-user',message:text,sentAtMs:null});
  f.current.insertAdjacentHTML('beforeend','<div data-chatgpt-search-unit-key="'+f.entries[2].id+':2:user" data-chatgpt-search-message-ids="extra-native-user">'+text+'</div>');
 }
 const event=f.events().find(e=>e.requestId===f.rows[3].requestId)!;
 if(kind==='journal-gap')delete f.data[prefix+String(event.sequence).padStart(12,'0')];
 if(kind==='journal-error')event.previousWriteError='Synthetic suffix failure';
 if(kind==='automatic-request')event.operationId='unknown-automatic-operation';
 const receipt=f.receipts.get(7)!;
 if(kind==='receipt-id')receipt.requestId='different-request';
 if(kind==='receipt-time')receipt.startedAt++;
 if(kind==='receipt-user')receipt.submittedUserId=f.rows[2].id;
 if(kind==='receipt-url')receipt.url='https://chatgpt.com/c/other';
 if(kind==='receipt-operation')receipt.operationId='unknown-automatic-operation';
 if(kind==='peer-request'||kind==='unknown-request')await f.context.appendJournal({kind:'request.started',sourceUrl:kind==='peer-request'?url:'https://chatgpt.com/',requestId:'peer-request',eventAt:200101},
  {id:8,url:kind==='peer-request'?url:'https://chatgpt.com/'});
 if(kind==='readonly')f.entries[2].isReadOnly=true;
 if(kind==='parent-ingress')f.onProbe(count=>{if(count===1)f.context.recordJournalIngress({kind:'request.started',sourceUrl:url},{id:8,url});});
 if(['new-ingress','native-race','Stop','route'].includes(kind))f.onProbe(async count=>{if(count!==3)return;
  if(kind==='new-ingress')f.context.recordJournalIngress({kind:'request.started',sourceUrl:url},{id:8,url});
  if(kind==='native-race')f.users[3].message+=' Changed during probe';
  if(kind==='Stop')await f.store.composerDisarm({tabId:7,armId:composer.id});
  if(kind==='route')f.route('https://chatgpt.com/c/other');
 });
 if(kind==='commit-ingress')f.onCommit(()=>f.context.recordJournalIngress({kind:'request.started',sourceUrl:url},{id:8,url}));
 if(kind==='commit-goal')f.onCommit(()=>{f.data[goalKey]={id:'later-owner-goal',url,phase:'stopped',operation:null};});
 await f.bind().catch(()=>null);
 assert.equal(f.data[goalKey]?.id,kind==='commit-goal'?'later-owner-goal':undefined,kind+' cannot install an unproven Goal or overwrite a newer one');
 assert.equal(f.dispatched.length,0,kind+' never sends');
 if(kind!=='Stop')assert.equal(f.data[composerKey].phase,'intent',kind+' retains the saved intent');
}
for(const kind of ['missing-snapshot','wrong-goal-snapshot','wrong-original-identity','wrong-null-identity','wrong-capture','false-proof']) {
 const f=await fixture(),store=f.store;
 f.context.goalController={...store,composerBind:(input:Value)=>{
  if(kind==='missing-snapshot')delete input.expectedComposer;
  if(kind==='wrong-goal-snapshot')input.expectedGoal={id:'not-the-current-goal'};
  if(kind==='wrong-original-identity')input.recovery.originalNativeRequestIdentity=false;
  if(kind==='wrong-null-identity')input.recovery.supplements[0].nativeUserRequestIdentity=false;
  if(kind==='wrong-capture')input.recovery.supplements[0].requestId='different-captured-request';
  if(kind==='false-proof')input.proofStillCurrent=()=>false;
  return store.composerBind(input);
 }};
 await assert.rejects(()=>f.bind(),kind+' is independently refused by the coordinator');
 assert.equal(f.data[goalKey],undefined);assert.equal(f.data[composerKey].phase,'intent');assert.equal(f.dispatched.length,0);
}
console.log('Captured nullable steering: actual native/request/store integration, all same-text identities, null clocks, latest-only continuation and missing/changed/racing evidence refusals passed.');
