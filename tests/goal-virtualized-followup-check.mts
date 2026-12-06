import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
import {parseHTML} from 'linkedom';

type Value=Record<string,any>;
const url='https://chatgpt.com/c/virtualized-followup-fixture',path='/c/virtualized-followup-fixture',goalKey='chatgpt-goal:'+url;
const worker=readFileSync('extension/service-worker.js','utf8');
const helper=worker.slice(worker.indexOf('async function reconcileUnstagedGoalFollowups('),worker.indexOf('async function stageObservedGoalFollowup('));
const proof=worker.slice(worker.indexOf('function goalRecoveryProof('),worker.indexOf('async function reconcileStoppedGoalPreparation('));
const journal=readFileSync('extension/journal-store.js','utf8');
const ingress=journal.slice(journal.indexOf('const journalIngressByTab ='),journal.indexOf('async function hasProvisionalGoalCAS('));
const listenerAt=worker.indexOf('chrome.runtime.onMessage.addListener');
const broker=worker.slice(listenerAt,worker.indexOf('chrome.tabs.onRemoved.addListener',listenerAt));

async function fixture(retainedBaseline=false,unknownAck=false) {
 const data:Value={},events:Value[]=[],dispatches:Value[]=[];
 const meta:Value={sequence:0,startedAt:1,active:{}};let time=1000,id=0,live=url,probes=0,onProbe:((count:number)=>void)|null=null;
 let listener!:(message:Value,sender:Value,respond:(value:Value)=>void)=>unknown;
 const storage={get:async(keys:string|string[])=>structuredClone(Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(key=>[key,
  key==='chatgpt-journal:meta'?{...meta,sequence:events.length}:key.startsWith('chatgpt-journal:event:')?
  events.find(event=>event.sequence===Number(key.slice('chatgpt-journal:event:'.length))):data[key]]))),
  set:async(values:Value)=>Object.assign(data,structuredClone(values))};
 const append=async(event:Value)=>{const row={...event,schema:1,sequence:events.length+1,recordedAt:time,tabId:7,sourceUrl:url};events.push(row);return {ok:true,record:row};};
 const {document}=parseHTML('<html><body><section data-app-shell-active-page="true"><article data-content-search-turn-key="manual-two"><div data-chatgpt-search-unit-key="manual-two:0:user" data-chatgpt-search-message-ids="manual-two-user">Second exact clarification</div><div data-chatgpt-search-unit-key="manual-two:1:assistant" data-chatgpt-search-message-ids="answer-user"><div class="markdown">Continuing the objective</div></div></article></section></body></html>');
 for(const element of document.querySelectorAll('*'))Object.assign(element,{getClientRects:()=>[{width:10,height:10}]});
 const ctx=createContext({URL,console,document,location:{origin:'https://chatgpt.com',pathname:path},Date:class extends Date{static now(){return time;}},
  journalFailure:'',journalQueue:Promise.resolve(),appendJournal:append,JOURNAL_META:'chatgpt-journal:meta',
  readJournal:async()=>{throw Error('No full journal scan');},handoffWrites:new Map(),chrome:{runtime:{onMessage:{addListener:(fn:typeof listener)=>{listener=fn;}}},storage:{local:storage},tabs:{get:async()=>({id:7,url:live}),
   sendMessage:async(_id:number,message:Value)=>{dispatches.push(message);return {ok:true};}}}});
 for(const name of ['goal-policy','goal-store','goal-recovery-journal','completion-probe','handoff-title'])runInContext(readFileSync('extension/'+name+'.js','utf8'),ctx);
 ctx.retryDraftUrl=(value:string)=>ctx.ChatGPTGoalPolicy.canonical(value);runInContext(ingress,ctx);runInContext(proof,ctx);
 const store=ctx.ChatGPTGoalStore.create({storage,tabs:ctx.chrome.tabs,appendJournal:append,now:()=>time,uuid:()=>`virtualized-goal-${++id}`});ctx.goalController=store;
 await store.start({url,tabId:7,goal:'Original exact objective',rules:'Original criteria',maxContinuations:9,maxMinutes:1440});
 const record=data[goalKey],op=structuredClone(record.operation);
 await store.intent({url,tabId:7,id:record.id,operationId:op.id,text:op.text,baselineKey:path+'|previous'});
 time=1900;await append({kind:'send.authorized',operationId:op.id,text:op.text});
 time=2000;await append({kind:'request.started',operationId:op.id,requestId:'baseline-request',eventAt:2000});
 time=2100;await append({kind:'send.dispatched',operationId:op.id,requestedText:op.text,text:op.text});
 await store.report({url,tabId:7,id:record.id,operationId:op.id,status:'clicked'});
 time=2200;
 if(unknownAck) {
  await store.report({url,tabId:7,id:record.id,operationId:op.id,status:'blocked',reason:'Synthetic lost acknowledgement'});
  await store.control({action:'stop',url,tabId:7});
 } else await store.report({url,tabId:7,id:record.id,operationId:op.id,status:'confirmed',newPromptKey:path+'|baseline:0:user'});
 const rows=[{id:'baseline',at:2000,text:op.text},{id:'manual-one',at:50000.5,text:'First exact clarification'},
  {id:'manual-two',at:80000.75,text:'Second exact clarification'}];
 const entries:Value[]=rows.map((row,index)=>({id:row.id,conversationId:'virtualized-followup-fixture',isMostRecentTurn:index===2,isReadOnly:false,
  timestampTurns:[{role:'user',sentAtMs:row.at}],turn:{status:'complete',items:[{type:'user-message',messageId:row.id+'-user',message:row.text},
   {type:'assistant-message',messageId:'answer-user',message:'Continuing the objective',phase:'final_answer',completed:true}]}}));
 Object.assign(document.querySelector('article')!,{__reactFiber$test:{memoizedProps:{entries},return:null}});
 time=50000.25;await append({kind:'request.started',requestId:'manual-one-request',eventAt:time});
 time=80000.5;await append({kind:'request.started',requestId:'manual-two-request',eventAt:time});
 const receipt:Value={requestId:'manual-two-request',startedAt:80000.5,submittedUserId:'manual-two-user',url:''};
 ctx.latestRequestReceipt=async()=>structuredClone(receipt);
 ctx.readRequestReceipt=async()=>retainedBaseline?{requestId:'baseline-request',startedAt:2000,submittedUserId:'baseline-user',operationId:op.id,url}:null;
 ctx.chrome.scripting={executeScript:async({func,args}:Value)=>{assert.equal(func,ctx.inspectCompletedTurn);probes++;onProbe?.(probes);return [{result:ctx.inspectCompletedTurn(...args)}];}};
 time=100000;runInContext(helper,ctx);
 runInContext(worker.slice(worker.indexOf('function handoffKey(tabId)'),worker.indexOf('async function recoverHandoffAfterUnsentGoal(')),ctx);
 runInContext(worker.slice(worker.indexOf('async function handleHandoffMessage('),worker.indexOf('async function recoverNativeComposerGoal(')),ctx);
 runInContext(worker.slice(worker.indexOf('async function reconcileStoppedGoalPreparation('),worker.indexOf('async function reconcileQueuedGoalResume(')),ctx);
 runInContext(worker.slice(worker.indexOf('async function bindNativeManualSupplement('),listenerAt),ctx);runInContext(broker,ctx);
 return {data,events,dispatches,entries,document,receipt,meta,ctx,op,route:(value:string)=>{live=value;},onProbe:(fn:(count:number)=>void)=>{onProbe=fn;},
  call:(message:Value)=>new Promise<Value>(resolve=>listener(message,{tab:{id:7,url},frameId:0},resolve)),
  run:()=>runInContext(`reconcileUnstagedGoalFollowups(7,'${url}')`,ctx)};
}

for(const retainedBaseline of [false,true]) {
 const h=await fixture(retainedBaseline),before=structuredClone(h.data[goalKey]),sends=h.dispatches.length;
 assert.equal(h.ctx.inspectCompletedTurn(url,true,null,2000,null,h.op.text).reason,'historical-user-not-rendered',
  'the confirmed baseline has no mounted DOM and cannot be used as send acknowledgement');
 const current=h.ctx.inspectCompletedTurn(url,true,null,80000.5,null,'Second exact clarification');
 assert.equal(current.ok,true);assert.equal(current.recoveryTimeline.length,3,'mounted latest provides complete native chronological metadata');
 const result=await h.run();assert.equal(result?.ok,true,'a confirmed virtualized baseline recovers both already-sent clarifications');
 const after=h.data[goalKey];assert.equal(after.expectedPromptKey,path+'|manual-two:0:user');
 assert.deepEqual(after.supplements.map((item:Value)=>item.userText),['First exact clarification','Second exact clarification']);
 for(const name of ['id','goal','rules','startedAt','deadlineAt','maxContinuations','maxMinutes','continuations'])assert.equal(after[name],before[name],name+' stays unchanged');
 assert.equal(after.queuedResumeFence.requestId,'manual-two-request');assert.equal(h.dispatches.length,sends,'observation never sends or touches the draft');
 assert.equal(await h.run(),undefined,'a duplicate observer cannot adopt the same clarifications twice');
}
{
 const h=await fixture();h.entries[0].timestampTurns[0].sentAtMs=1821;
 assert.equal((await h.run())?.ok,true,'a positively confirmed baseline uses its recorded request tolerance when native time precedes the click grant');
 assert.equal(h.data[goalKey].supplements.length,2);
}

for(const scenario of ['unknown-baseline','missing-confirmation','wrong-text','wrong-time','ambiguous-baseline','missing-history',
 'wrong-current-receipt','unmounted-current','wrong-current-conversation','readonly-history','missing-request','automatic-request','Pause','Stop','expired','goal-race','route-race','native-race','ingress-race']) {
 const h=await fixture(),record=h.data[goalKey],sends=h.dispatches.length;
 if(scenario==='unknown-baseline'){record.phase='blocked';record.operation={id:h.op.id,status:'clicked',tabId:7};}
 if(scenario==='missing-confirmation')h.events.find(event=>event.kind==='goal.confirmed')!.kind='unconfirmed';
 if(scenario==='wrong-text')h.entries[0].turn.items[0].message='Another objective';
 if(scenario==='wrong-time')h.entries[0].timestampTurns[0].sentAtMs=30000;
 if(scenario==='ambiguous-baseline')h.entries.unshift({...h.entries[0],id:'duplicate-baseline',turn:{...h.entries[0].turn,items:[{...h.entries[0].turn.items[0],messageId:'other-baseline-user'}]}});
 if(scenario==='missing-history')h.entries[0].timestampTurns=[];
 if(scenario==='wrong-current-receipt')h.receipt.submittedUserId='different-user';
 if(scenario==='unmounted-current')h.document.querySelector('[data-chatgpt-search-unit-key$=":user"]')!.remove();
 if(scenario==='wrong-current-conversation')h.entries[2].conversationId='other-chat';
 if(scenario==='readonly-history')h.entries[0].isReadOnly=true;
 if(scenario==='missing-request')h.events.find(event=>event.requestId==='manual-one-request')!.kind='unrelated';
 if(scenario==='automatic-request')h.events.find(event=>event.requestId==='manual-one-request')!.operationId='another-operation';
 if(scenario==='Pause')record.phase='paused';
 if(scenario==='Stop')record.stopRequested=true;
 if(scenario==='expired')record.deadlineAt=1;
 if(scenario.endsWith('-race'))h.onProbe(count=>{if(count!==4)return;
  if(scenario==='goal-race')record.pauseRequested=true;
  if(scenario==='route-race')h.route('https://chatgpt.com/c/other-fixture');
  if(scenario==='native-race')h.entries[2].turn.items[0].message='A later native edit';
  if(scenario==='ingress-race')h.ctx.recordJournalIngress({kind:'request.started',sourceUrl:url},{id:7,url});
 });
 await h.run();assert.equal((h.data[goalKey].supplements||[]).length,0,scenario+' remains fenced');
 assert.equal(h.dispatches.length,sends,scenario+' cannot send');
}
{
 const h=await fixture(),before=structuredClone(h.data[goalKey]),sends=h.dispatches.length;
 const clarifications=['A'.repeat(69),'B'.repeat(11),'C'.repeat(164)];
 h.entries[1].turn.items[0].message=clarifications[0];h.entries[2].turn.items[0].message=clarifications[1];
 h.entries[2].isMostRecentTurn=false;
 h.entries.push({id:'manual-three',conversationId:'virtualized-followup-fixture',isMostRecentTurn:true,isReadOnly:false,
  errorMessage:'Synthetic maximum conversation length',timestampTurns:[{role:'user',sentAtMs:90000.3}],
  turn:{status:'in_progress',items:[{type:'user-message',messageId:'manual-three-user',message:clarifications[2]}]}});
 const article=h.document.querySelector('article')!,user=article.firstElementChild!;
 article.setAttribute('data-content-search-turn-key','manual-three');user.setAttribute('data-chatgpt-search-unit-key','manual-three:0:user');
 user.setAttribute('data-chatgpt-search-message-ids','manual-three-user');user.textContent=clarifications[2];article.lastElementChild!.remove();
 h.events.push({schema:1,sequence:h.events.length+1,kind:'request.started',tabId:7,sourceUrl:url,requestId:'manual-three-request',eventAt:90000.1,recordedAt:90000.2});
 Object.assign(h.receipt,{requestId:'manual-three-request',startedAt:90000.1,submittedUserId:'manual-three-user'});
 const native=h.ctx.inspectCompletedTurn(url,true);assert.equal(native.hasError,true);assert.equal(native.generating,false);assert.equal(native.turnStatus,'in_progress');
 const context=await h.call({type:'CHATGPT_GOAL_CONTEXT',url});assert.equal(context.ok,true,context.error);
 assert.equal(context.goalId,before.id);assert.equal(context.goalRequired,true);
 assert.deepEqual((h.data[goalKey].supplements||[]).map((item:Value)=>item.userText),clarifications,
  'handoff context catches up all missed manual requests before any Goal poll');
 let at=-1;for(const clarification of clarifications){const next=context.text.indexOf(clarification);assert.ok(next>at,'each exact clarification is transferred in chronological order');at=next;}
 assert.equal(h.dispatches.length,sends,'context observation never sends a Goal continuation, including on a native terminal error');
 const record={id:'virtualized-context-transfer',sourceUrl:url,sourceTitle:'Synthetic source',text:'Synthetic history\n'+context.text,
  prompt:'Synthetic transfer',reasoningEffort:'max',reasoningModel:'synthetic-model',contextGoalId:context.goalId,contextGoalRequired:context.goalRequired};
 const transfer=await h.call({type:'CHATGPT_HANDOFF_BEGIN',record});assert.equal(transfer.ok,true,transfer.error);
 assert.equal(transfer.record.stage,'navigating');assert.equal(transfer.record.goalId,before.id);
 assert.equal(transfer.record.text,record.text,'the durable handoff receives the full recovered Goal context');
 assert.equal(h.data[goalKey].phase,'handoff');assert.deepEqual(h.data[goalKey].supplements.map((item:Value)=>item.userText),clarifications);
 for(const name of ['id','goal','rules','startedAt','deadlineAt','maxContinuations','maxMinutes','continuations'])assert.equal(h.data[goalKey][name],before[name],name+' survives context capture and handoff');
 assert.equal(h.dispatches.length,sends,'preparing handoff does not dispatch a continuation');
}
// Explicit Resume can observe an owned historical send through the validated
// native timeline of the mounted current user. Background Stop stays strict.
for(const reconcileFirst of [false,true]) {
 const h=await fixture(false,true),before=structuredClone(h.data[goalKey]),sends=h.dispatches.length;
 h.entries.at(-1)!.turn.status='in_progress';
 const stop=h.document.createElement('button');stop.setAttribute('data-testid','stop-button');
 Object.assign(stop,{getClientRects:()=>[{width:10,height:10}]});h.document.body.append(stop);
 assert.equal(h.ctx.inspectCompletedTurn(url,true,null,2000,null,h.op.text).reason,'historical-user-not-rendered');
 await h.ctx.reconcileNativeGoalAcknowledgement(7,url);
 assert.deepEqual(h.data[goalKey],before,'background observation cannot clear an explicit Stop');
 if(reconcileFirst) {
  const acknowledged=await h.ctx.reconcileNativeGoalAcknowledgement(7,url,true);
  assert.equal(acknowledged?.ok,true,'explicit reconciliation verifies the accepted historical send');
  assert.equal(h.data[goalKey].phase,'stopped','acceptance observation alone preserves Stop');
  assert.equal(h.data[goalKey].operation,null);assert.equal(h.dispatches.length,sends);
 }
 const result=await h.call({type:'CHATGPT_GOAL_INLINE',action:'resume',url,goalId:before.id});
 assert.equal(result.ok,true,result.error);
 const after=h.data[goalKey];assert.equal(after.phase,'waiting');assert.equal(after.operation,null);
 assert.equal(h.dispatches.length,sends,'Resume waits for the active answer and never replays the historical send');
 assert.deepEqual(after.supplements.map((s:Value)=>s.userText),['First exact clarification','Second exact clarification']);
 for(const field of ['id','goal','rules','startedAt','deadlineAt','maxContinuations','maxMinutes','continuations'])assert.equal(after[field],before[field],field+' survives historical acceptance');
 assert.equal(after.expectedPromptKey,path+'|manual-two:0:user');
}
for(const scenario of ['wrong-text','wrong-time','duplicate-history','readonly-history','missing-time','unmounted-current',
 'wrong-current-id','missing-grant','missing-followup','automatic-followup','history-race','goal-race','route-race','ingress-race']) {
 const h=await fixture(false,true),record=h.data[goalKey],sends=h.dispatches.length;
 if(scenario==='wrong-text')h.entries[0].turn.items[0].message='Different historical payload';
 if(scenario==='wrong-time')h.entries[0].timestampTurns[0].sentAtMs=30000;
 if(scenario==='duplicate-history')h.entries.unshift(structuredClone(h.entries[0]));
 if(scenario==='readonly-history')h.entries[0].isReadOnly=true;
 if(scenario==='missing-time')h.entries[1].timestampTurns=[];
 if(scenario==='unmounted-current')h.document.querySelector('[data-chatgpt-search-unit-key$=":user"]')!.remove();
 if(scenario==='wrong-current-id')h.document.querySelector('[data-chatgpt-search-unit-key$=":user"]')!.setAttribute('data-chatgpt-search-message-ids','different-user');
 if(scenario==='missing-grant')h.events.find(e=>e.kind==='send.authorized')!.kind='unrelated';
 if(scenario==='missing-followup')h.events.find(e=>e.requestId==='manual-one-request')!.kind='unrelated';
 if(scenario==='automatic-followup')h.events.find(e=>e.requestId==='manual-one-request')!.operationId='another-send';
 if(scenario.endsWith('-race'))h.onProbe(count=>{if(count!==4)return;
  if(scenario==='history-race')h.entries[0].turn.items[0].message='Edited historical payload';
  if(scenario==='goal-race')record.stopRequested=true;
  if(scenario==='route-race')h.route('https://chatgpt.com/c/another-fixture');
  if(scenario==='ingress-race')h.ctx.recordJournalIngress({kind:'request.started',sourceUrl:url},{id:7,url});
 });
 await h.ctx.reconcileNativeGoalAcknowledgement(7,url,true);
 assert.equal(h.data[goalKey].operation?.id,h.op.id,scenario+' keeps the unknown send fenced');
 assert.equal(h.data[goalKey].phase,'stopped');assert.equal((h.data[goalKey].supplements||[]).length,0);
 assert.equal(h.dispatches.length,sends,scenario+' never dispatches or resets Goal');
}
console.log('Virtualized confirmed Goal baseline: native/DOM timeline recovers exact clarifications; explicit historical ACK waits for the active current answer.');
