import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
import {parseHTML} from 'linkedom';

type Value=Record<string,any>;
const url='https://chatgpt.com/c/same-chat-restore-fixture',path='/c/same-chat-restore-fixture';
const goalKey='chatgpt-goal:'+url,composerKey='chatgpt-goal-composer:7';
const journalMeta='chatgpt-journal:meta',journalPrefix='chatgpt-journal:event:';
const worker=readFileSync('extension/service-worker.js','utf8');
const journalSource=readFileSync('extension/journal-store.js','utf8');
async function fixture(rich=false) {
 const data:Value={},events:Value[]=[],dispatches:Value[]=[],completionCAS:Value[]=[];
 let clock=100000,live=url,probes=0,sequence=0,afterProbe:((count:number)=>void|Promise<void>)|null=null,afterEvent:(()=>void)|null=null,afterSave:(()=>void)|null=null;
 const original=rich?'Review **[docs](https://example.test/spec)** and `code`.':'Original new objective';
 let receipt:Value|null={requestId:'followup-request-2',startedAt:180100,submittedUserId:'latest-followup'};
 const intentText=rich?'Review docs and code.':original;
 const rows=[{id:'before-goal',at:1000,text:'An older unrelated instruction'},
  {id:'original-native-user',at:100100,text:original},{id:'first-followup',at:140100,text:'First sent clarification'},
  {id:'latest-followup',at:180100,text:'Second sent clarification'}];
 const entries:Value[]=rows.map((row,i)=>({id:row.id,conversationId:'same-chat-restore-fixture',isMostRecentTurn:i===3,isReadOnly:false,
  timestampTurns:[{role:'user',sentAtMs:row.at}],turn:{status:'in_progress',items:[{type:'user-message',messageId:row.id,message:row.text},
   {type:'assistant-message',messageId:'latest-answer',message:'More work remains',phase:'final_answer',completed:true}]}}));
 const {document}=parseHTML('<html><body><section data-app-shell-active-page="true"><article data-content-search-turn-key="latest-followup"><div data-chatgpt-search-unit-key="latest-followup:0:user" data-chatgpt-search-message-ids="latest-followup">Second sent clarification</div><div data-chatgpt-search-unit-key="latest-followup:1:assistant" data-chatgpt-search-message-ids="latest-answer"><div class="markdown">More work remains</div></div></article></section><button data-testid="stop-button"></button></body></html>');
 for(const element of document.querySelectorAll('*'))Object.assign(element,{getClientRects:()=>[{width:10,height:10}]});
 Object.assign(document.querySelector('article')!,{__reactFiber$test:{memoizedProps:{entries},return:null}});
 const storage={get:async(keys:string|string[])=>structuredClone(Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(key=>[key,
  key===journalMeta?{sequence:events.at(-1)?.sequence||0,startedAt:1}:key.startsWith(journalPrefix)?
   events.find(event=>event.sequence===Number(key.slice(journalPrefix.length))):data[key]]))),
  set:async(values:Value)=>{Object.assign(data,structuredClone(values));if(values[goalKey]?.id==='same-chat-arm-1')afterSave?.();}};
 const append=async(event:Value,_tab?:Value,options?:Value)=>{events.push({...structuredClone(event),schema:1,tabId:7,sequence:(events.at(-1)?.sequence||0)+1,recordedAt:clock});
  if(options?.goalCAS){completionCAS.push(structuredClone(options.goalCAS));await storage.set({[goalKey]:options.goalCAS.next});}
  if(event.kind==='goal.manual_started')afterEvent?.();return {ok:true};};
 const context=createContext({URL,document,console,location:{origin:'https://chatgpt.com',pathname:path},
  Date:class extends Date{static now(){return clock;}},journalFailure:'',goalRequestObservations:new Map(),
  JOURNAL_META:journalMeta,JOURNAL_PREFIX:journalPrefix,RETRY_MIGRATION_BATCH_SIZE:50,
  latestRequestReceipt:async()=>structuredClone(receipt),
  readJournal:async()=>({ok:true,storageError:'',meta:{sequence:events.at(-1)?.sequence||0,startedAt:1},events:structuredClone(events)}),
  chrome:{storage:{local:storage},tabs:{get:async()=>({id:7,url:live}),sendMessage:async(_id:number,message:Value)=>{dispatches.push(message);return {ok:true};}}}});
 for(const name of ['goal-policy','goal-lineage','goal-store','completion-probe'])runInContext(readFileSync('extension/'+name+'.js','utf8'),context);
 context.retryDraftUrl=(value:string)=>context.ChatGPTGoalPolicy.canonical(value);
 runInContext(journalSource.slice(journalSource.indexOf('const journalIngressByTab ='),journalSource.indexOf('async function hasProvisionalGoalCAS(')),context);
 runInContext(worker.slice(worker.indexOf('function goalRecoveryProof('),worker.indexOf('async function reconcileStoppedGoalPreparation(')),context);
 context.chrome.scripting={executeScript:async({func,args}:Value)=>{assert.equal(func,context.inspectCompletedTurn);
  const result=context.inspectCompletedTurn(...args);probes++;await afterProbe?.(probes);return [{result}];}};
 const dependencies={storage,tabs:context.chrome.tabs,appendJournal:append,now:()=>clock,uuid:()=>`same-chat-arm-${++sequence}`};
 const store=context.ChatGPTGoalStore.create(dependencies);
 context.goalController=store;
 const old={schema:1,id:'old-stopped-goal',url,originUrl:url,phase:'stopped',operation:null,goal:'Old saved objective',
  supplements:[{userText:'Retained old clarification'}],rules:'Old criteria',startedAt:1000,deadlineAt:1000000,continuations:3,maxContinuations:8,maxMinutes:60};
 data[goalKey]=structuredClone(old);
 const armed=await store.composerArm({tabId:7,url,rules:'New criteria',maxContinuations:7,maxMinutes:60});
 await store.composerIntent({tabId:7,url,armId:armed.record.id,eventAt:clock,text:intentText,baselineKey:path+'|before-goal:0:user',
  linkTargets:rich?['https://example.test/spec']:[]});
 await store.composerRequest({tabId:7,armId:armed.record.id,url,requestId:'original-request',startedAt:100100,submittedUserId:'original-native-user'});
 for(const [i,row] of rows.slice(1).entries()) {
  await append({kind:'request.started',sourceUrl:url,requestId:i?'followup-request-'+i:'original-request',eventAt:row.at});
  if(i)await store.composerFollowup({tabId:7,url,requestId:'followup-request-'+i,startedAt:row.at,submission:{userId:row.id,userText:row.text}});
 }
 clock=200100;
 runInContext(worker.slice(worker.indexOf('async function recoverNativeComposerGoal('),worker.indexOf('async function bindNativeComposerGoal(')),context);
 runInContext(worker.slice(worker.indexOf('async function reconcileWaitingGoalAnswer('),worker.indexOf('async function reconcileCompletedSourceHandoff(')),context);
 return {data,events,dispatches,completionCAS,store,context,entries,document,old,original,intentText,id:armed.record.id,
  restore:(confirmed=true)=>runInContext(`restoreMissingComposerGoal(7,'${url}','${armed.record.id}',${confirmed})`,context),
  recover:()=>{context.pending=structuredClone(data[composerKey]);return runInContext(`recoverNativeComposerGoal(7,'${url}',pending)`,context);},
  observe:()=>runInContext(`reconcileWaitingGoalAnswer(7,'${url}')`,context),receipt:(value:Value|null)=>{receipt=value;},
  restart:()=>{context.goalController=context.ChatGPTGoalStore.create(dependencies);receipt=null;},
  time:(value:number)=>{clock=value;},route:(value:string)=>{live=value;},onProbe:(fn:typeof afterProbe)=>{afterProbe=fn;},onEvent:(fn:()=>void)=>{afterEvent=fn;},onSave:(fn:()=>void)=>{afterSave=fn;}};
}
for(const restart of [false,true]) {
 const f=await fixture();await f.restore();
 if(restart)f.restart();else f.receipt(null);
 f.entries.at(-1)!.turn.status='complete';f.document.querySelector('[data-testid="stop-button"]')!.remove();
 await f.observe();assert.equal(f.data[goalKey].phase,'preparing','a lost receipt cannot strand the restored running Goal');
 assert.equal(f.dispatches.length,1);await f.observe();assert.equal(f.dispatches.length,1,'the fenced completion is consumed once');
}
for(const scenario of ['missing-tail','tail-error','Stop','receipt','ingress','native']) {
 const f=await fixture();await f.restore();f.restart();
 f.entries.at(-1)!.turn.status='complete';f.document.querySelector('[data-testid="stop-button"]')!.remove();
 if(scenario==='missing-tail')f.events.splice(f.events.findIndex(event=>event.sequence===3),1);
 if(scenario==='tail-error')f.events.at(-1)!.previousWriteError='A failed write inside the waiting suffix';
 let observed=false;
 f.onProbe(async()=>{if(observed)return;observed=true;
  if(scenario==='Stop')await f.context.goalController.control({action:'stop',url,tabId:7,id:f.id});
  if(scenario==='receipt')f.receipt({requestId:'newer-request',startedAt:200101});
  if(scenario==='ingress')f.context.recordJournalIngress({kind:'request.started',sourceUrl:url},{id:8,url});
  if(scenario==='native')f.entries.at(-1)!.turn.items[0].messageId='changed-latest-user';
 });
 await f.observe();assert.equal(f.dispatches.length,0,'missing-receipt observation retains '+scenario+' fence');
}
{
 const f=await fixture();await f.restore();f.receipt({requestId:'different-request',startedAt:180100});
 f.entries.at(-1)!.turn.status='complete';f.document.querySelector('[data-testid="stop-button"]')!.remove();
 await f.observe();assert.equal(f.data[goalKey].phase,'waiting');assert.equal(f.dispatches.length,0,'a mismatched receipt never uses the absent-receipt fallback');
}
for(const scenario of ['prefix-gap','anchor-error','prefix-no-identity','suffix-gap','suffix-error']) {
 const f=await fixture();for(const event of f.events)event.sequence+=500;
 if(scenario==='anchor-error')f.events[0].previousWriteError='A failed write before the original request';
 if(scenario==='prefix-no-identity')delete f.data[composerKey].request.submittedUserId;
 if(scenario==='suffix-gap')f.events.splice(1,1);
 if(scenario==='suffix-error')f.events[1].previousWriteError='A failed write inside the recovery suffix';
 const result=await f.restore(),allowed=scenario==='prefix-gap'||scenario==='anchor-error';
 assert.equal(f.data[goalKey].id===f.id,allowed,scenario+' proves only the exact anchored request suffix');
 if(allowed) {
  assert.notEqual(result.pending,true);assert.equal(f.data[goalKey].queuedResumeFence.requestSequence,503);
  f.restart();f.entries.at(-1)!.turn.status='complete';f.document.querySelector('[data-testid="stop-button"]')!.remove();
  await f.observe();assert.equal(f.dispatches.length,1,'historical prefix damage cannot strand a positively restored Goal');
 } else assert.equal(f.dispatches.length,0);
}

for(const rich of [false,true]) {
 const f=await fixture(rich),pending=structuredClone(f.data[composerKey]);
 assert.equal(f.context.inspectCompletedTurn(url,true,null,100100,null,f.original).reason,'historical-user-not-rendered');
 assert.equal((await f.recover()).pending,true,'background recovery retains its existing native DOM fence');
 assert.deepEqual(f.data[goalKey],f.old);
 const restored=await f.restore();assert.equal(restored.ok,true);assert.notEqual(restored.pending,true,'explicit same-chat Restore must bind');
 const goal:Value=f.data[goalKey];assert.equal(goal.id,f.id);assert.equal(goal.phase,'waiting');assert.equal(goal.goal,f.original);
 assert.equal(goal.rules,'New criteria');assert.equal(goal.startedAt,100100);assert.equal(goal.deadlineAt,100100+60*60000);
 assert.equal(goal.maxContinuations,7);assert.equal(goal.continuations,0);
 assert.deepEqual(goal.supplements.map((item:Value)=>item.userText),['First sent clarification','Second sent clarification']);
 assert.equal(goal.expectedPromptKey,path+'|latest-followup:0:user');assert.equal(f.data[composerKey].phase,'bound');
 assert.equal(goal.queuedResumeFence.requestId,'followup-request-2');assert.equal(goal.queuedResumeFence.requestSequence,3);
 assert.equal(f.dispatches.length,0,'the original message and running reply are never replayed');
 assert.equal(f.data[composerKey].intent.text,pending.intent.text);assert.deepEqual(f.data[composerKey].intent.linkTargets,pending.intent.linkTargets);
 const before=structuredClone(goal);await f.restore();assert.deepEqual(f.data[goalKey],before);assert.equal(f.dispatches.length,0);
}
for(const scenario of ['wrong-original','wrong-time','wrong-id','duplicate-original','wrong-link','missing-followup','duplicate-request',
 'missing-captured-followup','captured-extra-followup','peer-request','unknown-source',
 'unknown-old-send','active-old-goal','unmounted-current','readonly-history','native-race','Stop-race','disarm-race','new-arm-race','route-race','ingress-race','journal-race','event-ingress-race']) {
 const f=await fixture(scenario==='wrong-link');
 if(scenario==='wrong-original')f.entries[1].turn.items[0].message='A different objective';
 if(scenario==='wrong-time')f.entries[1].timestampTurns[0].sentAtMs=120100;
 if(scenario==='wrong-id')f.data[composerKey].request.submittedUserId='different-original-user';
 if(scenario==='duplicate-original')f.entries.splice(2,0,{...structuredClone(f.entries[1]),id:'duplicate-original',turn:{...f.entries[1].turn,items:[{...f.entries[1].turn.items[0],messageId:'duplicate-original'}]}});
 if(scenario==='wrong-link')f.entries[1].turn.items[0].message=f.original.replace('/spec','/other');
 if(scenario==='missing-followup')f.events.find(event=>event.requestId==='followup-request-1')!.kind='unrelated';
 if(scenario==='duplicate-request')f.events.push({...f.events[1],sequence:f.events.length+1});
 if(scenario==='missing-captured-followup')f.data[composerKey].sentFollowups.shift();
 if(scenario==='captured-extra-followup')f.data[composerKey].sentFollowups.push({requestId:'unproven-followup',startedAt:190000,url,userId:'unproven-user',userText:'Unproven clarification'});
 if(scenario==='peer-request'||scenario==='unknown-source')f.events.push({kind:'request.started',schema:1,sequence:f.events.length+1,
  tabId:8,sourceUrl:scenario==='peer-request'?url:'unidentified-route',requestId:'peer-request',eventAt:190000});
 if(scenario==='unknown-old-send')f.data[goalKey].operation={id:'unknown-old-send',status:'clicked'};
 if(scenario==='active-old-goal')f.data[goalKey].phase='waiting';
 if(scenario==='unmounted-current')f.document.querySelector('[data-chatgpt-search-unit-key$=":user"]')!.remove();
 if(scenario==='readonly-history')f.entries[1].isReadOnly=true;
 if(scenario.endsWith('-race')&&scenario!=='event-ingress-race')f.onProbe(async count=>{if(count!==3)return;
  if(scenario==='native-race')f.entries[1].turn.items[0].message='Changed during verification';
  if(scenario==='Stop-race')await f.store.control({action:'stop',url,tabId:7,id:f.old.id});
  if(scenario==='disarm-race')await f.store.composerDisarm({tabId:7,armId:f.id});
  if(scenario==='new-arm-race'){await f.store.composerDisarm({tabId:7,armId:f.id});await f.store.composerArm({tabId:7,url});}
  if(scenario==='route-race')f.route('https://chatgpt.com/c/other-synthetic-chat');
  if(scenario==='ingress-race')f.context.recordJournalIngress({kind:'request.started',sourceUrl:url},{id:7,url});
  if(scenario==='journal-race')f.events.push({kind:'request.started',schema:1,sequence:f.events.length+1,tabId:7,sourceUrl:url,requestId:'later-request',eventAt:200101});
 });
 if(scenario==='event-ingress-race')f.onEvent(()=>f.context.recordJournalIngress({kind:'request.started',sourceUrl:url},{id:7,url}));
 await f.restore().catch(()=>null);assert.notEqual(f.data[goalKey].id,f.id,scenario+' cannot bind a Goal');
 assert.equal(f.dispatches.length,0,scenario+' cannot send');
}
{
 const f=await fixture();f.time(100100+60*60000+1);await f.restore();
 assert.equal(f.data[goalKey].id,f.id);assert.equal(f.data[goalKey].phase,'stopped');
 assert.equal(f.data[goalKey].deadlineAt,100100+60*60000);assert.equal(f.dispatches.length,0,'Restore never renews an expired budget');
}
{
 const f=await fixture();f.entries.at(-1)!.turn.status='complete';f.document.querySelector('[data-testid="stop-button"]')!.remove();
 await f.restore();assert.equal(f.data[goalKey].phase,'preparing');assert.equal(f.dispatches.length,1);
 assert.equal(f.completionCAS.length,1,'the existing durable request fence guards completion before dispatch');
 assert.deepEqual(f.completionCAS[0].fence,{requestId:'followup-request-2',startedAt:180100,userId:'latest-followup',requestSequence:3});
 assert.equal(f.dispatches[0].type,'CHATGPT_GOAL_DISPATCH');assert.equal(f.dispatches[0].goalId,f.id);
 for(const text of [f.original,'First sent clarification','Second sent clarification'])assert.ok(f.dispatches[0].text.includes(text));
 await f.restore();assert.equal(f.dispatches.length,1,'only one continuation follows the verified latest completed answer');
}
{
 const f=await fixture();f.entries.at(-1)!.turn.status='complete';f.document.querySelector('[data-testid="stop-button"]')!.remove();
 f.onSave(()=>f.context.recordJournalIngress({kind:'request.started',sourceUrl:url},{id:7,url}));
 await f.restore();assert.equal(f.data[goalKey].id,f.id);assert.equal(f.data[goalKey].phase,'waiting');
 assert.equal(f.dispatches.length,0,'ingress after adoption cannot consume an obsolete completed answer');
}
console.log('Explicit same-chat Restore: native timeline binds original and every clarification, preserving consent/limits; Stop, unknown sends, identity, rich links, ingress and duplicate fences passed.');
