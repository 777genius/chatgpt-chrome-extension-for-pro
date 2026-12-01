import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
type V=Record<string,any>;
const url='https://chatgpt.com/c/stopped-reconciliation',prefix='/c/stopped-reconciliation|',key='chatgpt-goal:'+url;
const worker=readFileSync('extension/service-worker.js','utf8');
const proofFactory=worker.slice(worker.indexOf('function goalRecoveryProof('),worker.indexOf('async function reconcileStoppedGoalPreparation('));
const journalSource=readFileSync('extension/journal-store.js','utf8');
const ingressSource=journalSource.slice(journalSource.indexOf('const journalIngressByTab ='),journalSource.indexOf('async function hasProvisionalGoalCAS('));
const from=worker.indexOf('async function reconcileStoppedGoalPreparation('),until=worker.indexOf('const goalAckProofs=',from);
assert.ok(from>0&&until>from);
async function fixture(){
 const goal:V={schema:1,id:'original-goal',url,goal:'Keep original objective',rules:'Original criteria',startedAt:100,manualStartedAt:100,
  deadlineAt:600000,maxContinuations:9,maxMinutes:30,continuations:2,phase:'stopped',reason:'Stopped after unknown outcome',
  stopRequested:false,pauseRequested:false,manualPending:null,manualOverride:false,expectedPromptKey:prefix+'base',lastCompletionKey:prefix+'base|answer',
  lastConfirmedOperation:{id:'previous-accepted',tabId:7},supplements:[{userId:'earlier-user',requestId:'earlier-request',userText:'Keep earlier clarification',startedAt:110}],
  operation:{id:'unspent-op',tabId:7,status:'intent',kind:'continuation',text:'Previously authorized continuation',baselineKey:prefix+'base',createdAt:200}};
 const data:V={[key]:goal},sends:V[]=[],events:V[]=[];
 const own=(kind:string)=>({kind,operationId:'unspent-op',tabId:7,sourceUrl:url,goalId:goal.id});
 const journal:V[]=[{kind:'goal.answer_continue',tabId:7,sourceUrl:url,goalId:goal.id,phase:'preparing',operationId:'previous-accepted'},
  {kind:'send.dispatched',tabId:7,sourceUrl:url,operationId:'previous-accepted',text:'Previous completed continuation'},
  {kind:'request.started',tabId:7,sourceUrl:url,operationId:'previous-accepted',requestId:'base-request',eventAt:150},
  {...own('goal.answer_continue'),phase:'preparing'},
  own('goal.send_intent'),own('goal.blocked'),own('goal.dispatch_failed'),own('goal.stop_requested'),
  {kind:'request.started',tabId:7,sourceUrl:url,requestId:'latest-request',eventAt:1000}].map((x,i)=>({...x,sequence:i+1}));
 const active:V={7:{kind:'goal.send_intent',operationId:'unspent-op',goalId:goal.id,chatUrl:url,consumed:false}};
 const base:V={ok:true,url,historicalUserBound:true,isReadOnly:false,userId:'base-user',promptKey:prefix+'base',userSentAtMs:150,userText:'Previous completed continuation',
  recoveryTimeline:[{userId:'base-user',promptKey:prefix+'base',userSentAtMs:150,userText:'Previous completed continuation'},
   {userId:'latest-user',promptKey:prefix+'latest',userSentAtMs:1000,userText:'Keep this new sent clarification'}]};
 const native:V={ok:true,url,isLatest:true,isReadOnly:false,userId:'latest-user',promptKey:prefix+'latest',userSentAtMs:1000,
  userText:'Keep this new sent clarification',hasError:false,turnStatus:'in_progress',generating:true};
 let forgetReceipt=false,ownerOpen=true,observer=7,live=url,probes=0,onProbe:((count:number)=>void|Promise<void>)|null=null,reads=0,onRead:((count:number)=>void)|null=null;
 const append=async(e:V)=>{events.push(structuredClone(e));
  if(e.kind==='goal.unsent_release'){assert.equal(active[7]?.consumed,false);delete active[7];}
  journal.push({...e,tabId:7,sequence:journal.length+1});return {ok:true};};
 const receipt:V={requestId:'base-request',startedAt:150,operationId:'previous-accepted',url,submittedUserId:'base-user'};
 const snapshot=()=>({sequence:journal.length,startedAt:1,active:structuredClone(active)});
 const storage={get:async(keys:string|string[])=>{
  const names=Array.isArray(keys)?keys:[keys];
  if(names.includes('chatgpt-journal:meta'))onRead?.(++reads);
  return structuredClone(Object.fromEntries(names.map(name=>[name,name==='chatgpt-journal:meta'?snapshot():
   name.startsWith('chatgpt-journal:event:')?journal.find(event=>event.sequence===Number(name.slice('chatgpt-journal:event:'.length))):data[name]])));
 }};
 const ctx=createContext({URL,Date:class extends Date{static now(){return 2000;}},console,handoffKey:(id:number)=>'handoff:'+id,journalFailure:'',journalQueue:Promise.resolve(),inspectCompletedTurn:function inspectCompletedTurn(){},appendJournal:append,
  readJournal:async()=>{onRead?.(++reads);return {ok:true,meta:snapshot(),events:structuredClone(journal)};},
  readRequestReceipt:async()=>forgetReceipt?null:structuredClone(receipt),
  chrome:{storage:{local:storage},tabs:{get:async()=>({id:observer,url:live}),query:async()=>[...(ownerOpen?[{id:7,url}]:[]),...(observer!==7?[{id:observer,url}]:[])]},
   scripting:{executeScript:async({args}:V)=>{
    const selected=args[3]===native.userSentAtMs?{...native,historicalUserBound:true,recoveryTimeline:base.recoveryTimeline.filter((item:V)=>item.userSentAtMs>=args[3])}:base;
    const n=structuredClone(args[3]?selected:native);await onProbe?.(++probes);return [{result:n}];
   }}}});
 for(const name of ['goal-policy','goal-store','goal-recovery-journal'])runInContext(readFileSync('extension/'+name+'.js','utf8'),ctx);
 ctx.retryDraftUrl=(value:string)=>ctx.ChatGPTGoalPolicy.canonical(value);
 runInContext(ingressSource,ctx);runInContext(proofFactory,ctx);
 const store=ctx.ChatGPTGoalStore.create({storage:{get:async(k:string)=>({[k]:structuredClone(data[k])}),set:async(v:V)=>Object.assign(data,structuredClone(v))},
  appendJournal:append,now:()=>2000,uuid:()=> 'new-op',tabs:{get:async()=>({id:observer,url:live}),query:async()=>[...(ownerOpen?[{id:7,url}]:[]),...(observer!==7?[{id:observer,url}]:[])],sendMessage:async(_id:number,m:V)=>{sends.push(m);return {ok:true};}}});
 ctx.goalController=store;runInContext(worker.slice(from,until),ctx);
 runInContext(worker.slice(worker.indexOf('async function reconcileQueuedGoalResume('),worker.indexOf('async function reconcileAcceptedHandoffGoal(')),ctx);
 return {data,goal,events,journal,active,base,native,store,sends,receipt,forgetReceipt:()=>{forgetReceipt=true;},
  reconcile:()=>runInContext(`reconcileStoppedGoalPreparation(${observer},'${url}')`,ctx),
  queued:()=>runInContext(`reconcileQueuedGoalResume(${observer},'${url}')`,ctx),
  resume:async()=>{ctx.record=await store.get(url);return runInContext(`resumeReconciledStoppedGoal(${observer},'${url}',record)`,ctx);},
  observer:(id:number,open:boolean)=>{observer=id;ownerOpen=open;},route:(v:string)=>{live=v;},onProbe:(fn:(count:number)=>void|Promise<void>)=>{onProbe=fn;},onRead:(fn:(count:number)=>void)=>{onRead=fn;},
  failJournal:()=>{ctx.journalFailure='Synthetic unpersisted request failure';},
  queueRequest:()=>{
   ctx.recordJournalIngress({kind:'request.started',sourceUrl:url},{id:7,url});
   let settle!:()=>void;ctx.journalQueue=new Promise<void>(resolve=>{settle=resolve;});
   return ()=>{journal.push({sequence:journal.length+1,kind:'request.started',requestId:'pending-before-proof',tabId:7,sourceUrl:url,eventAt:1200});settle();};
  },
  ingress:(tabId:number|undefined=7,sourceUrl=url)=>ctx.recordJournalIngress({kind:'request.started',sourceUrl},{id:tabId,url:sourceUrl})};
}
{
 const h=await fixture(),before=structuredClone(h.goal);
 assert.equal((await h.reconcile()).ok,true);const g=h.data[key];
 assert.equal(g.phase,'stopped');assert.equal(g.operation,null);assert.equal(g.goal,before.goal);assert.equal(g.rules,before.rules);
 for(const name of ['id','deadlineAt','startedAt','maxMinutes','maxContinuations','continuations'])assert.equal(g[name],before[name]);
 assert.deepEqual(g.supplements.map((x:V)=>x.userText),['Keep earlier clarification','Keep this new sent clarification']);
 assert.equal(h.sends.length,0,'reconciliation never resumes or sends');assert.equal(h.active[7],undefined);
 await h.reconcile();assert.equal(h.events.filter(e=>e.kind==='goal.unsent_release').length,1);
 await assert.rejects(()=>h.store.control({action:'resume',url,tabId:7}),/Нельзя безопасно/,'a normal observer cannot supply explicit native Resume proof');
 assert.equal((await h.resume()).ok,true);assert.equal(h.data[key].phase,'waiting');assert.equal(h.sends.length,0,'Resume during a native answer observes that answer');
 assert.equal(h.data[key].expectedPromptKey,prefix+'latest');assert.equal(h.data[key].id,before.id);
 await h.store.completion({url,tabId:7,promptKey:prefix+'latest',completionKey:prefix+'latest|answer',userId:'latest-user',response:'Still working',nativeVerified:true,rawExact:false});
 assert.equal(h.sends.length,1,'only later verified completion reaches the existing guarded sender');
 assert.equal(h.sends[0].type,'CHATGPT_GOAL_DISPATCH');assert.equal(h.data[key].continuations,2,'budgets do not reset on recovery or Resume');
}
for(const failure of ['consumed','authorized','dispatched','own-request','clicked','gap','journal-failure','no-failure','foreign-grant','missing-manual',
 'automatic-followup','native-id','route-race','goal-race','grant-race']) {
 const h=await fixture();
 if(failure==='consumed')h.active[7].consumed=true;
 if(['authorized','dispatched','own-request'].includes(failure))h.journal.push({sequence:h.journal.length+1,kind:failure==='own-request'?'request.started':'send.'+failure,operationId:'unspent-op',sourceUrl:url,tabId:7});
 if(failure==='clicked')h.goal.operation.status='clicked';
 if(failure==='gap')h.journal[0].sequence=0;
 if(failure==='journal-failure')h.failJournal();
 if(failure==='no-failure')h.journal.find(event=>event.kind==='goal.blocked')!.kind='other';
 if(failure==='foreign-grant')h.active[8]={chatUrl:url,operationId:'foreign-op'};
 if(failure==='missing-manual')h.journal.pop();
 if(failure==='automatic-followup')h.journal.find(event=>event.requestId==='latest-request')!.operationId='retry-operation';
 if(failure==='native-id')h.native.userId='different-user';
 if(failure==='route-race')h.onProbe(count=>{if(count===3)h.route('https://chatgpt.com/c/other');});
 if(failure==='goal-race')h.onProbe(count=>{if(count===3)h.goal.operation.id='new-op';});
 if(failure==='grant-race')h.onRead(count=>{if(count===2)h.active[7].consumed=true;});
 await h.reconcile();assert.ok(h.data[key].operation,failure);assert.equal(h.sends.length,0,failure);
 assert.equal(h.events.some(e=>e.kind==='goal.unsent_release'),false,failure);
}
for(const failure of ['native-changed','Stop','expired','budget','error']) {
 const h=await fixture();await h.reconcile();
 if(failure==='native-changed')h.native.userText='Different edit';
 if(failure==='Stop')h.onProbe(async()=>{await h.store.control({action:'stop',url,tabId:7});});
 if(failure==='expired')h.data[key].deadlineAt=1999;
 if(failure==='budget')h.data[key].continuations=9;
 if(failure==='error')h.native.hasError=true;
 let result:V={ok:false};try{result=await h.resume();}catch{}assert.equal(result.ok,false,failure);
 assert.equal(h.data[key].phase,'stopped');assert.equal(h.sends.length,0,failure);
}
console.log('Stopped Goal: exact unspent proof clears only the dead operation, retains Stop/objective/limits/all clarifications; explicit native Resume waits for the current answer; consumed and race fences remain.');

for(const open of [true,false]) {const h=await fixture();h.observer(8,open);const r=await h.reconcile();assert.equal(r?.ok,!open?true:undefined);assert.equal(h.sends.length,0);if(!open){assert.equal(h.data[key].operation,null);assert.equal((await h.resume()).ok,true);assert.equal(h.data[key].id,'original-goal');}}

for(const patch of [{submittedUserId:'wrong'},{requestId:'wrong'},{operationId:'wrong'},{startedAt:151},{url:'https://chatgpt.com/c/other'}]){const h=await fixture();Object.assign(h.receipt,patch);await h.reconcile();assert.ok(h.data[key].operation);assert.equal(h.sends.length,0);}

for(const reopened of [false,true]) {
 const h=await fixture();if(reopened)h.observer(8,false);h.forgetReceipt();
 h.journal.find(event=>event.kind==='send.dispatched')!.recordedAt=160;
 h.journal.splice(h.journal.findIndex(event=>event.kind==='send.dispatched'),0,{kind:'send.authorized',tabId:7,sourceUrl:url,operationId:'previous-accepted',recordedAt:140});
 h.journal.splice(h.journal.findIndex(event=>event.requestId==='base-request')+1,0,{kind:'goal.confirmed',tabId:7,sourceUrl:url,goalId:'original-goal',operationId:'previous-accepted',promptKey:prefix+'base'});
 h.journal.forEach((e,i)=>e.sequence=i+1);assert.equal((await h.reconcile()).ok,true,'exact durable acceptance survives lost receipts in both the same and a reopened tab');
 assert.equal((await h.resume()).ok,true);assert.equal(h.sends.length,0);
}

{const h=await fixture();h.journal.find(event=>event.kind==='goal.dispatch_failed')!.kind='other';assert.equal((await h.reconcile()).ok,true,'exact unspent proof and Stop suffice when the best-effort dispatch callback is missing');assert.equal(h.sends.length,0);}

{
 const h=await fixture();
 const followup={tabId:7,userId:'latest-user',requestId:'latest-request',userText:'Keep this new sent clarification',text:'Keep this new sent clarification',
  startedAt:1000,promptKey:prefix+'latest',userSentAtMs:1000};
 h.goal.supplements.push(followup);h.goal.manualSupplementBinding=followup;h.goal.manualStartedAt=1000;
 h.goal.expectedPromptKey=prefix+'latest';h.goal.operation.baselineKey=prefix+'latest';
 const before=structuredClone(h.goal.supplements);
 assert.equal((await h.reconcile())?.ok,true,'an already-bound latest clarification is the baseline, not a duplicate supplement');
 assert.deepEqual(h.data[key].supplements,before,'the verified latest clarification is retained exactly once');
 assert.equal(h.data[key].phase,'stopped');assert.equal(h.data[key].operation,null);assert.equal(h.sends.length,0);
 assert.equal((await h.resume()).ok,true);assert.equal(h.data[key].phase,'waiting');assert.equal(h.sends.length,0);
}

{
 const h=await fixture();
 h.goal.manualStart={tabId:7,sourceUrl:'https://chatgpt.com/',requestId:'base-request',startedAt:150,promptKey:prefix+'base',
  userId:'base-user',userText:'Previous completed continuation'};
 h.goal.lastConfirmedOperation=null;
 const request=h.journal.find(event=>event.requestId==='base-request')!;request.sourceUrl='https://chatgpt.com/';delete request.operationId;
 assert.equal((await h.reconcile())?.ok,true,'an original unsaved-chat manual request remains a valid exact baseline');
 assert.equal(h.data[key].operation,null);assert.equal(h.sends.length,0);
 assert.equal(h.data[key].supplements.at(-1).userText,'Keep this new sent clarification');
}

for(const scenario of ['owner','same-chat-peer','unknown-source','closed-original-owner']) {
 const h=await fixture();
 if(scenario==='closed-original-owner')h.observer(8,false);
 h.onProbe(count=>{if(count===2)h.ingress(['same-chat-peer','unknown-source'].includes(scenario)?9:7,
  scenario==='unknown-source'?'':scenario==='same-chat-peer'?url:'https://chatgpt.com/c/other-ingress-fixture');});
 await h.reconcile();
 assert.ok(h.data[key].operation,'an already-enqueued '+scenario+' request retains the stopped operation');
 assert.equal(h.events.some(event=>event.kind==='goal.unsent_release'),false,'pending ingress cannot clear the unspent grant');
 assert.equal(h.sends.length,0);
}
{
 const h=await fixture();h.onProbe(count=>{if(count===2)h.failJournal();});
 await h.reconcile();
 assert.ok(h.data[key].operation,'an unpersisted journal failure during native verification keeps the operation fenced');
 assert.equal(h.events.some(event=>event.kind==='goal.unsent_release'),false);assert.equal(h.sends.length,0);
}
{
 const h=await fixture(),commit=h.queueRequest();let settled=false;
 const recovery=h.reconcile().then((result:V|undefined)=>{settled=true;return result;});
 await new Promise<void>(resolve=>setImmediate(resolve));
 assert.equal(settled,false,'a stopped operation must observe requests already queued before its proof');
 assert.ok(h.data[key].operation);commit();await recovery;
 assert.ok(h.data[key].operation);assert.equal(h.events.some(event=>event.kind==='goal.unsent_release'),false);assert.equal(h.sends.length,0);
}

for(const failure of ['no-grant','no-confirmation','no-dispatch-time','wrong-confirmation']) {
 const h=await fixture();h.forgetReceipt();
 h.journal.find(event=>event.kind==='send.dispatched')!.recordedAt=160;
 h.journal.splice(1,0,{kind:'send.authorized',tabId:7,sourceUrl:url,operationId:'previous-accepted',recordedAt:140});
 h.journal.splice(4,0,{kind:'goal.confirmed',tabId:7,sourceUrl:url,goalId:'original-goal',operationId:'previous-accepted',promptKey:prefix+'base'});
 if(failure==='no-grant')h.journal.find(event=>event.kind==='send.authorized')!.kind='other';
 if(failure==='no-confirmation')h.journal.find(event=>event.kind==='goal.confirmed')!.kind='other';
 if(failure==='no-dispatch-time')delete h.journal.find(event=>event.kind==='send.dispatched')!.recordedAt;
 if(failure==='wrong-confirmation')h.journal.find(event=>event.kind==='goal.confirmed')!.promptKey=prefix+'wrong';
 h.journal.forEach((e,i)=>e.sequence=i+1);await h.reconcile();
 assert.ok(h.data[key].operation,failure+' must keep the unknown send fenced after worker restart');
 assert.equal(h.sends.length,0);assert.equal(h.events.some(e=>e.kind==='goal.unsent_release'),false);
}

function transferredBaseline(h:V,observed=false,seeded=false) {
 h.forgetReceipt();h.goal.lastConfirmedOperation=null;h.goal.handoffId='accepted-handoff';h.goal.handoffAcceptedUserId='base-user';
 const source='https://chatgpt.com/c/old-source';
 h.data['handoff:7']={id:'accepted-handoff',stage:'sent',sourceUrl:source,targetUrl:url,
   acceptance:{messageId:'base-user'},sendReceipt:{operationId:'accepted-handoff',submittedText:h.base.userText,clickedAt:150,sendUrl:'https://chatgpt.com/'}};
 const tail=h.journal.slice(3);
 h.journal.splice(0,h.journal.length,
   {kind:'handoff.navigating',operationId:'accepted-handoff',goalId:h.goal.id,sourceUrl:source,tabId:7},
   {kind:'send.authorized',operationId:'accepted-handoff',sourceUrl:'https://chatgpt.com/',tabId:7,recordedAt:140},
   {kind:'send.dispatched',operationId:'accepted-handoff',sourceUrl:'https://chatgpt.com/',tabId:7,text:h.base.userText,recordedAt:160},
   {kind:'request.started',operationId:'accepted-handoff',sourceUrl:'https://chatgpt.com/',tabId:7,requestId:'handoff-request',eventAt:150},
   {kind:'handoff.sent',operationId:'accepted-handoff',sourceUrl:source,targetUrl:url,tabId:7},...tail);
 if(observed) {
   const record=h.data['handoff:7'];record.prompt=h.base.userText;
   record.observedAcceptance={kind:'request-native',operationId:record.id,requestId:'handoff-request',startedAt:150,
     submittedUserId:'base-user',submittedText:h.base.userText};delete record.sendReceipt;
   h.journal.splice(h.journal.findIndex((e:V)=>e.kind==='send.dispatched'),1);
   h.journal.find((e:V)=>e.kind==='send.authorized').text=record.prompt;
   if(seeded) {
     record.prompt='Literal requested transfer';
     const grant=h.journal.find((e:V)=>e.kind==='send.authorized');grant.text=record.prompt;grant.nativeText=h.base.userText;
     record.nativeSubmissionSeed={operationId:record.id,requestedText:record.prompt,submittedText:h.base.userText,sendUrl:'https://chatgpt.com/',preparedAt:130};
     h.journal.splice(1,0,{kind:'handoff.native_seed',operationId:record.id,tabId:7,sourceUrl:'https://chatgpt.com/',requestedText:record.prompt,text:h.base.userText,preparedAt:130});
   }
 }
 h.journal.forEach((e:V,i:number)=>e.sequence=i+1);
}
for(const [observed,seeded] of [[false,false],[true,false],[true,true]]) {
 const h=await fixture();transferredBaseline(h,observed,seeded);const before=structuredClone(h.goal);
 assert.equal((await h.reconcile())?.ok,true,'a transferred accepted first turn is a valid baseline without a manual/Goal receipt');
 assert.equal(h.data[key].phase,'stopped');assert.equal(h.data[key].operation,null);assert.equal(h.data[key].id,before.id);
 assert.equal(h.data[key].goal,before.goal);assert.equal(h.data[key].deadlineAt,before.deadlineAt);
 assert.equal(h.data[key].supplements.at(-1).userText,'Keep this new sent clarification');
 assert.equal((await h.resume()).ok,true);assert.equal(h.data[key].phase,'waiting');assert.equal(h.sends.length,0,'ongoing manual response is observed without a second send');
}
for(const failure of ['observed-request','observed-time','observed-user','observed-text','observed-grant','observed-duplicate',
 'acceptance','handoff-id','source','payload','request-source','grant','sent','window','native-baseline','consumed','handoff-race','handoff-journal-race']) {
 const h=await fixture();transferredBaseline(h,failure.startsWith('observed-'));
 const record=h.data['handoff:7'];
 if(failure==='observed-request')record.observedAcceptance.requestId='other';
 if(failure==='observed-time')record.observedAcceptance.startedAt=151;
 if(failure==='observed-user')record.observedAcceptance.submittedUserId='other';
 if(failure==='observed-text')record.observedAcceptance.submittedText='other';
 if(failure==='observed-grant')h.journal.find(e=>e.kind==='send.authorized')!.text='other';
 if(failure==='observed-duplicate')h.journal.push({...h.journal.find(e=>e.requestId==='handoff-request'),sequence:h.journal.length+1});
 if(failure==='acceptance')record.acceptance.messageId='wrong-user';
 if(failure==='handoff-id')record.id='other';
 if(failure==='source')record.sourceUrl=url;
 if(failure==='payload')record.sendReceipt.submittedText='different text';
 if(failure==='request-source')h.journal.find(e=>e.requestId==='handoff-request')!.sourceUrl='https://chatgpt.com/c/other';
 if(failure==='grant')h.journal.find(e=>e.kind==='send.authorized')!.kind='other';
 if(failure==='sent')h.journal.find(e=>e.kind==='handoff.sent')!.kind='other';
 if(failure==='window')record.sendReceipt.clickedAt=130;
 if(failure==='native-baseline')h.base.promptKey=prefix+'wrong';
 if(failure==='consumed')h.active[7].consumed=true;
 if(failure==='handoff-race')h.onProbe(count=>{if(count===3)record.id='changed';});
 if(failure==='handoff-journal-race')h.onProbe(count=>{if(count===3)h.journal.push({kind:'send.authorized',operationId:'accepted-handoff',tabId:7,sourceUrl:'https://chatgpt.com/',recordedAt:140,sequence:h.journal.length+1});});
 await h.reconcile();assert.ok(h.data[key].operation,failure);assert.equal(h.sends.length,0,failure);
 assert.equal(h.events.some(e=>e.kind==='goal.unsent_release'),false,failure);
}

{
 const h=await fixture();h.goal.phase='blocked';h.goal.resumeRequested=true;
 h.journal.find(e=>e.kind==='goal.stop_requested')!.kind='other';
 const before=structuredClone(h.goal);
 assert.equal((await h.queued())?.ok,true,'queued Resume reconciles an unspent unknown operation without requiring Stop first');
 const g=h.data[key];assert.equal(g.phase,'waiting');assert.equal(g.operation,null);assert.equal(g.resumeRequested,false);
 for(const name of ['id','goal','rules','deadlineAt','maxContinuations','continuations'])assert.equal(g[name],before[name]);
 assert.equal(g.supplements.at(-1).userText,'Keep this new sent clarification');
 assert.equal(h.sends.length,0,'a current manual generation is observed, never duplicated');
}
for(const scenario of ['no-resume','Stop','Pause','consumed','authorized','draft','record-race']) {
 const h=await fixture();h.goal.phase='blocked';h.goal.resumeRequested=true;
 h.journal.find(e=>e.kind==='goal.stop_requested')!.kind='other';
 if(scenario==='no-resume')h.goal.resumeRequested=false;
 if(scenario==='Stop')h.goal.stopRequested=true;
 if(scenario==='Pause')h.goal.pauseRequested=true;
 if(scenario==='consumed')h.active[7].consumed=true;
 if(scenario==='authorized')h.journal.push({kind:'send.authorized',operationId:'unspent-op',sourceUrl:url,tabId:7,sequence:h.journal.length+1});
 if(scenario==='draft')h.goal.manualPending={text:'Owner unsent draft'};
 if(scenario==='record-race')h.onProbe(count=>{if(count===3)h.goal.resumeRequested=false;});
 await h.reconcile();assert.ok(h.data[key].operation,scenario);assert.equal(h.sends.length,0,scenario);
 assert.equal(h.events.some(e=>e.kind==='goal.unsent_release'),false,scenario);
}

// Stop after clearing the old operation, but before the fresh Resume CAS,
// must win even when the earlier queued Resume had a valid no-grant proof.
{
 const h=await fixture();h.goal.phase='blocked';h.goal.resumeRequested=true;
 h.journal.find(e=>e.kind==='goal.stop_requested')!.kind='other';
 h.onProbe(async count=>{if(count===4)await h.store.control({action:'stop',url,tabId:7});});
 await assert.rejects(()=>h.queued(),/Нельзя безопасно/);
 const g=h.data[key];assert.equal(g.phase,'stopped');assert.equal(g.operation,null);
 assert.equal(g.resumeRequested,false);assert.equal(g.stoppedReconciliation,null);assert.equal(h.sends.length,0);
 assert.equal(h.events.some(e=>e.kind==='goal.resumed'),false);
}

// Clearing a proven unspent reservation must retire the old queued Resume.
{
 const h=await fixture();h.goal.phase='blocked';h.goal.resumeRequested=true;
 const latest={userId:'base-user',promptKey:prefix+'base',userText:h.base.userText,userSentAtMs:150};
 const r=await h.store.clearStoppedPreparation({url,tabId:7,expectedRecord:structuredClone(h.goal),operationId:'unspent-op',latest,nativeVerified:true,noGrantVerified:true,proofStillCurrent:()=>true});
 assert.equal(r.ok,true);const g=h.data[key];assert.equal(g.phase,'stopped');assert.equal(g.resumeRequested,false);
 assert.equal(g.stoppedReconciliation.operationId,'unspent-op');assert.equal(h.sends.length,0);
}
