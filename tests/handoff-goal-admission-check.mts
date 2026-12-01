import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
type V=Record<string,any>;
const url='https://chatgpt.com/c/handoff-goal-admission',goalKey='chatgpt-goal:'+url,handoffKey='chatgpt-handoff:7';
const worker=readFileSync('extension/service-worker.js','utf8'),from=worker.indexOf('function handoffKey(tabId)'),listenerAt=worker.indexOf('chrome.runtime.onMessage.addListener');
const listenerSource=worker.slice(listenerAt,worker.indexOf('chrome.tabs.onRemoved.addListener',listenerAt));
async function fixture(){
  const data:V={},writes:V[]=[],messages:V[]=[];let listener!:(message:V,sender:V,respond:(value:V)=>void)=>unknown;
  let setHook:((value:V)=>void)|null=null,navigations=0;
  const local={get:async(keys:string|string[])=>structuredClone(Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(key=>[key,data[key]]))),
    set:async(value:V)=>{writes.push(structuredClone(value));Object.assign(data,structuredClone(value));setHook?.(value);},
    remove:async(key:string)=>{writes.push({removed:key});delete data[key];}};
  const chrome={runtime:{getManifest:()=>({version:'fixture'}),onMessage:{addListener:(fn:typeof listener)=>{listener=fn;}}},
    storage:{local},tabs:{get:async()=>({id:7,url}),query:async()=>[{id:7,url}],sendMessage:async(_id:number,message:V)=>{messages.push(message);return {ok:true};}}};
  const ctx=createContext({URL,console,chrome,handoffWrites:new Map(),messageChatUrl:()=>url,bindNativeManualSupplement:async()=>({ok:true}),
    Date:class extends Date{static now(){return 1000;}}});
  for(const name of ['goal-policy','goal-store','journal-store','handoff-title'])runInContext(readFileSync('extension/'+name+'.js','utf8'),ctx);
  const append=(event:V)=>{ctx.event=event;return runInContext(`appendJournal(event,{id:7,url:'${url}'})`,ctx) as Promise<V>;};
  await append({kind:'fixture.started',sourceUrl:url});
  const request=await append({kind:'request.started',sourceUrl:url,requestId:'manual-request',eventAt:500});
  const original:V={schema:1,id:'original-goal',url,goal:'Keep original objective',rules:'Keep original criteria',phase:'blocked',reason:'Preparation busy',
    startedAt:100,manualStartedAt:100,deadlineAt:100000,maxContinuations:9,maxMinutes:1440,continuations:2,expectedPromptKey:'/c/handoff-goal-admission|baseline',
    supplements:[],operation:{id:'reserved-goal-op',tabId:7,status:'reserved',kind:'continuation',text:'Saved continuation',createdAt:200},
    pauseRequested:false,stopRequested:false,manualPending:null,manualOverride:false,handoffPending:false};
  data[goalKey]=structuredClone(original);
  const store=runInContext('ChatGPTGoalStore.create({storage:chrome.storage.local,tabs:chrome.tabs,appendJournal,now:()=>1000,uuid:()=>"unused"})',ctx);
  ctx.goalController=store;runInContext(worker.slice(from,listenerAt),ctx);runInContext(listenerSource,ctx);
  const call=(message:V)=>new Promise<V>(resolve=>listener(message,{tab:{id:7,url},frameId:0},resolve));
  const record=(id='handoff-id',context:V={}):V=>({id,sourceUrl:url,sourceTitle:'Synthetic source',createdAt:1000,text:'Synthetic history\n'+(context.text||''),
    prompt:'Synthetic transfer',reasoningEffort:'max',reasoningModel:'gpt-fixture',...('goalId' in context?{contextGoalId:context.goalId,contextGoalRequired:context.goalRequired}:{})});
  const begin=async(id='handoff-id',context:V={})=>{const result=await call({type:'CHATGPT_HANDOFF_BEGIN',record:record(id,context)});
    if(result.ok&&result.record?.stage==='navigating')navigations++;return result;};
  const handler=(message:V)=>{ctx.message=message;return runInContext('handleHandoffMessage(message,7)',ctx) as Promise<V>;};
  const adopt=()=>store.adoptObservedManuals({url,tabId:7,expectedRecord:structuredClone(data[goalKey]),
    supplements:[{tabId:7,requestId:'manual-request',userId:'manual-user',userText:'Already sent clarification',
      userSentAtMs:500,startedAt:500,promptKey:'/c/handoff-goal-admission|manual'}],
    latest:{userId:'manual-user',userText:'Already sent clarification',userSentAtMs:500,promptKey:'/c/handoff-goal-admission|manual'},
    queuedResumeFence:{requestId:'manual-request',startedAt:500,userId:'manual-user',requestSequence:request.sequence},
    nativeVerified:true,noGrantVerified:true,proofStillCurrent:()=>true});
  return {data,writes,messages,original,store,record,begin,call,handler,adopt,append,
    onSet:(hook:typeof setHook)=>{setHook=hook;},get navigations(){return navigations;},
    silentClaim:()=>{ctx.goalController={...store,handoffBegin:async()=>undefined};}};
}
for(const phase of ['blocked','preparing']) {
  const h=await fixture();h.data[goalKey].phase=phase;
  const context=await h.call({type:'CHATGPT_GOAL_CONTEXT',url}),before=JSON.stringify(h.data),writes=h.writes.length;
  assert.equal(context.ok,true,'the actual context broker exposes the atomic Goal snapshot');
  assert.equal(context.goalId,h.original.id);assert.equal(context.goalRequired,true);assert.match(context.text,/Keep original objective/);
  const refusal=await h.begin('pending',context);
  assert.equal(refusal.ok,false);assert.equal(refusal.errorCode,'HANDOFF_GOAL_PENDING');
  assert.equal(refusal.goalId,h.original.id);assert.equal(refusal.goalDeadlineAt,h.original.deadlineAt);
  assert.equal(JSON.stringify(refusal).includes(h.original.goal),false,'only readonly identity/deadline leave the refusal broker');
  assert.equal(h.writes.length,writes);assert.equal(JSON.stringify(h.data),before);assert.equal(h.navigations,0);
  assert.equal(h.data[handoffKey],undefined);assert.equal(h.data['chatgpt-journal:meta'].handoffSourceClaims[url],undefined);
}
{
  const h=await fixture(),context=await h.store.contextSnapshot(url);
  assert.equal(await h.store.context(url),'','legacy context eligibility remains unchanged');
  assert.equal((await h.adopt()).ok,true,'the same positively unspent Goal adopts its already sent clarification');
  const result=await h.begin('after-recovery',context);
  assert.equal(result.ok,true);assert.equal(h.navigations,1);assert.match(result.record.text,/Keep original objective/);
  const goal=h.data[goalKey];assert.equal(goal.phase,'handoff');assert.equal(goal.handoffId,'after-recovery');assert.equal(goal.handoffTabId,7);
  for(const name of ['id','goal','rules','startedAt','deadlineAt','maxMinutes','maxContinuations','continuations'])assert.equal(goal[name],h.original[name]);
  assert.equal(goal.supplements[0].userText,'Already sent clarification');
  assert.equal(result.record.goalId,h.original.id);assert.equal(result.record.goalRequired,true);
  assert.equal(h.data['chatgpt-journal:meta'].handoffSourceClaims[url].operationId,'after-recovery');
  await h.handler({type:'CHATGPT_HANDOFF_GET'});await h.handler({type:'CHATGPT_HANDOFF_GET'});
  assert.equal(Object.values(h.data).filter((row:any)=>row?.kind==='goal.handoff_begin').length,1,'GET never duplicates the same Goal claim');
  assert.equal(h.messages.length,0,'admission does not send or navigate through tab APIs');
}
for(const scenario of ['intent','clicked','Stop','Pause','manual-pending','manual-override','expired','model-blocked']) {
  const h=await fixture();
  if(scenario==='intent'||scenario==='clicked')h.data[goalKey].operation.status=scenario;
  if(scenario==='Stop')h.data[goalKey].stopRequested=true;
  if(scenario==='Pause')h.data[goalKey].pauseRequested=true;
  if(scenario==='manual-pending')h.data[goalKey].manualPending={requestId:'pending'};
  if(scenario==='manual-override')h.data[goalKey].manualOverride=true;
  if(scenario==='expired')h.data[goalKey].deadlineAt=999;
  if(scenario==='model-blocked'){h.data[goalKey].operation=null;h.data[goalKey].reason='Модель ответила точным маркером GOAL_BLOCKED';}
  const before=JSON.stringify(h.data),writes=h.writes.length,result=await h.begin();
  assert.equal(result.ok,false,scenario);assert.equal(result.errorCode,undefined,scenario+' never arms a pending observation');
  assert.equal(h.navigations,0);assert.equal(h.writes.length,writes);assert.equal(JSON.stringify(h.data),before);
}
for(const scenario of ['new-goal','goal-appeared','required-changed']) {
  const h=await fixture();h.data[goalKey].phase='waiting';h.data[goalKey].operation=null;
  if(scenario==='goal-appeared')delete h.data[goalKey];
  const context=await h.store.contextSnapshot(url);
  if(scenario==='goal-appeared')h.data[goalKey]={...h.original,phase:'waiting',operation:null};
  if(scenario==='new-goal')h.data[goalKey].id='different-goal';
  if(scenario==='required-changed')h.data[goalKey].phase='completed';
  const before=JSON.stringify(h.data),writes=h.writes.length;
  assert.equal((await h.begin('context-race',context)).ok,false,scenario);assert.equal(h.navigations,0);
  assert.equal(h.writes.length,writes);assert.equal(JSON.stringify(h.data),before,'context identity is checked before source admission');
}
{
  const h=await fixture();h.data[goalKey].phase='waiting';h.data[goalKey].operation=null;
  const context=await h.store.contextSnapshot(url);let raced=false;
  h.onSet(value=>{if(!raced&&Object.values(value).some((row:any)=>row?.kind==='handoff.navigating')){raced=true;h.data[goalKey]={...h.data[goalKey],id:'newer-goal'};}});
  const result=await h.begin('claim-race',context);
  assert.equal(result.ok,false);assert.equal(h.navigations,0);assert.equal(h.data[goalKey].id,'newer-goal');assert.equal(h.data[goalKey].phase,'waiting');
  assert.equal(h.data[handoffKey].stage,'failed');assert.equal(h.data['chatgpt-journal:meta'].handoffSourceClaims[url],undefined);
  assert.equal(h.data[handoffKey+':source:'+url],undefined,'a proven pre-navigation race releases only its own marker');
}
{
  const h=await fixture();h.data[goalKey].phase='waiting';h.data[goalKey].operation=null;h.silentClaim();
  const result=await h.begin('silent-noop');
  assert.equal(result.ok,false);assert.equal(h.navigations,0);assert.equal(h.data[goalKey].phase,'waiting');
  assert.equal(h.data[handoffKey].stage,'failed','a silently unclaimed active Goal cannot authorize native navigation');
}
{
  const h=await fixture();h.data[goalKey].phase='waiting';h.data[goalKey].operation=null;let stopped=false;
  h.onSet(value=>{if(!stopped&&value[goalKey]?.phase==='handoff'){stopped=true;h.data[goalKey]={...h.data[goalKey],phase:'stopped'};}});
  const result=await h.begin('stopped-after-claim');
  assert.equal(result.ok,false);assert.equal(h.navigations,0);assert.equal(h.data[goalKey].phase,'stopped');
  assert.equal(h.data[handoffKey].stage,'failed','a Stop before the positive post-claim check cannot authorize navigation');
}
{
  const h=await fixture();h.data[handoffKey]={...h.record('saved-unclaimed'),stage:'preparing',goalId:h.original.id,goalRequired:true};
  await assert.rejects(()=>h.handler({type:'CHATGPT_HANDOFF_GET'}),(error:V)=>error.code==='HANDOFF_GOAL_PENDING');
  assert.equal(h.data[goalKey].phase,'blocked');assert.equal(h.navigations,0);
  assert.equal((await h.adopt()).ok,true);assert.equal((await h.handler({type:'CHATGPT_HANDOFF_GET'})).ok,true);
  assert.equal(h.data[goalKey].phase,'handoff');assert.equal(h.data[goalKey].handoffId,'saved-unclaimed');
  h.data[goalKey]={...h.original,id:'different-goal',phase:'waiting',operation:null};
  const before=JSON.stringify(h.data);await assert.rejects(()=>h.handler({type:'CHATGPT_HANDOFF_GET'}));
  assert.equal(JSON.stringify(h.data),before,'GET cannot enroll a different Goal into an older active transfer');
}
for(const phase of ['absent','completed','stopped','moved','paused']) {
  const h=await fixture();if(phase==='absent')delete h.data[goalKey];else{h.data[goalKey].phase=phase;h.data[goalKey].operation=null;}
  const before=structuredClone(h.data[goalKey]),context=await h.store.contextSnapshot(url),result=await h.begin('terminal-'+phase,context);
  assert.equal(result.ok,true,phase);assert.equal(h.navigations,1);
  if(phase==='paused'){assert.equal(h.data[goalKey].phase,'handoff');assert.equal(h.data[goalKey].preHandoffPhase,'paused');}
  else assert.deepEqual(h.data[goalKey],before,'a terminal/absent Goal does not get silently reactivated');
}
console.log('Handoff Goal admission: zero-write reserved refusal, same-Goal positive claim after recovery, atomic context identity, GET replay, race cleanup, Stop/unknown refusal and paused/terminal semantics.');
