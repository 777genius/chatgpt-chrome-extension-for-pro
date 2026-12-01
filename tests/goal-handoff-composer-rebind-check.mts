import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';

type Value=Record<string,any>;
const A='https://chatgpt.com/c/composer-handoff-a',B='https://chatgpt.com/c/composer-handoff-b',C='https://chatgpt.com/c/composer-handoff-c';
const goal=(url:string)=>'chatgpt-goal:'+url,composer='chatgpt-goal-composer:7';
const binding=(id:string)=>'chatgpt-goal-composer-binding:'+id;
const objective='  Keep the original objective\nwith exact whitespace  ';
async function fixture() {
 const data:Value={},writes:Value[]=[],events:Value[]=[],messages:Value[]=[];
 let sequence=0,failSet=false,afterJournal:(()=>void)|null=null,afterCompletionJournal:(()=>void)|null=null,beforeDispatch:(()=>void)|null=null,live=A;
 const context=createContext({URL});
 for(const file of ['goal-policy','goal-store'])runInContext(readFileSync('extension/'+file+'.js','utf8'),context);
 const options={
  storage:{get:async(key:string)=>structuredClone({[key]:data[key]}),set:async(values:Value)=>{
   if(failSet)throw Error('Synthetic atomic storage failure');
   writes.push(structuredClone(values));Object.assign(data,structuredClone(values));
  }},tabs:{get:async(id:number)=>({id,url:live}),sendMessage:async(_id:number,message:Value)=>{messages.push(message);return {ok:true};}},
  beforeDispatch:async()=>{beforeDispatch?.();},
  now:()=>1000000,uuid:()=> 'bound-goal-'+(++sequence),
  appendJournal:async(event:Value)=>{events.push(structuredClone(event));if(event.kind==='goal.handoff_confirmed')afterJournal?.();if(event.kind.startsWith('goal.answer_'))afterCompletionJournal?.();return {ok:true};}
 };
 const fresh=()=>context.ChatGPTGoalStore.create(options),store=fresh();
 const armed=await store.composerArm({tabId:7,url:A,rules:'Keep the original clarification and Stop',maxContinuations:7,maxMinutes:60});
 const id=armed.record.id;
 await store.composerIntent({tabId:7,url:A,armId:id,eventAt:1000000,text:objective,baselineKey:'/c/composer-handoff-a|previous'});
 await store.composerRequest({tabId:7,url:A,armId:id,requestId:'original-request',startedAt:1000010});
 await store.composerBind({tabId:7,url:A,armId:id,requestId:'original-request',startedAt:1000010,
  promptKey:'/c/composer-handoff-a|original-user',userId:'original-user',userText:objective,userVisibleText:objective,
  userSentAtMs:1000010,firstTurn:false,nativeVerified:true});
 data[goal(A)].continuations=3;
 data[goal(A)].supplements=[{requestId:'clarification-request',userText:'Keep this clarification',startedAt:1000020}];
 const confirm=(sourceUrl=A,targetUrl=B,handoffId='handoff-a-b',tabId=7,extra:Value={})=>store.handoffConfirm({sourceUrl,targetUrl,handoffId,tabId,acceptedUserId:'accepted-'+handoffId,...extra});
 const begin=(sourceUrl=A,handoffId='handoff-a-b')=>store.handoffBegin({sourceUrl,handoffId,tabId:7});
 return {data,writes,events,messages,store,fresh,id,confirm,begin,route:(url:string)=>{live=url;},completionRace:(hook:()=>void)=>{afterCompletionJournal=hook;},dispatchRace:(hook:()=>void)=>{beforeDispatch=hook;},fail:(value:boolean)=>{failSet=value;},race:(hook:()=>void)=>{afterJournal=hook;}};
}
function assertBinding(env:Awaited<ReturnType<typeof fixture>>,url:string,original:Value,index:Value) {
 assert.deepEqual(env.data[composer],{...original,binding:{...original.binding,url}},'only the bound composer route changes');
 assert.deepEqual(env.data[binding(env.id)],{...index,url},'the durable binding index follows in the same write');
}
{
 const e=await fixture(),original=structuredClone(e.data[composer]),index=structuredClone(e.data[binding(e.id)]),initial=structuredClone(e.data[goal(A)]);
 await e.begin();await e.confirm();assertBinding(e,B,original,index);
 const committed=e.writes.at(-1)!;
 for(const key of [goal(A),goal(B),composer,binding(e.id)])assert.ok(Object.hasOwn(committed,key),'source, destination and both binding keys commit together');
 for(const name of ['id','goal','rules','startedAt','deadlineAt','continuations','maxContinuations','maxMinutes','supplements','manualStart'])assert.deepEqual(e.data[goal(B)][name],initial[name],name+' is retained');
 await e.begin(B,'handoff-b-c');await e.confirm(B,C,'handoff-b-c');assertBinding(e,C,original,index);
 const before=structuredClone(e.data),writeCount=e.writes.length;
 await e.confirm();assert.deepEqual(e.data,before,'replaying A -> B after B -> C cannot rewind the composer');assert.equal(e.writes.length,writeCount);
 await assert.rejects(()=>e.store.composerArm({tabId:7,url:C}),/ещё активна/,'the current moved Goal still owns its composer');
 await e.store.composerDisarm({tabId:7,armId:e.id});
 assert.equal(e.data[goal(C)].phase,'stopped','switch-off stops the final destination Goal');
 assert.equal(e.data[goal(B)].phase,'moved');assert.equal(e.data[goal(A)].phase,'moved');assert.equal(e.messages.length,0,'binding transfer never sends a message');
}
for(const phase of ['waiting','paused','stopped','blocked']) {
 const e=await fixture(),original=structuredClone(e.data[composer]),index=structuredClone(e.data[binding(e.id)]);
 await e.begin();await e.confirm();
 e.data[composer]=structuredClone(original);e.data[binding(e.id)]=structuredClone(index);
 Object.assign(e.data[goal(B)],{phase,reason:'Preserve exact destination state',pauseRequested:phase==='paused',stopRequested:phase==='stopped'});
 if(phase==='blocked')e.data[goal(B)].operation={id:'unknown-destination-send',status:'clicked',tabId:7};
 const destination=structuredClone(e.data[goal(B)]),source=structuredClone(e.data[goal(A)]),events=e.events.length;
 await e.confirm();assertBinding(e,B,original,index);
 assert.deepEqual(e.data[goal(B)],destination,'legacy binding repair cannot reset '+phase+' state or unknown operations');
 assert.deepEqual(e.data[goal(A)],source);assert.equal(e.events.length,events,'idempotent binding repair does not repeat confirmation');
 assert.deepEqual(Object.keys(e.writes.at(-1)!).sort(),[composer,binding(e.id)].sort(),'legacy repair changes binding keys only');
 assert.equal(e.messages.length,0);
}
for(const scenario of ['new-arm','other-goal','other-route','foreign-index','journal-race']) {
 const e=await fixture();await e.begin();
 const unrelated=scenario==='new-arm'||scenario==='journal-race'?{id:'new-arm',phase:'armed',url:C,config:{rules:'New owner choice'}}:
  scenario==='other-goal'?{...e.data[composer],id:'different-goal'}:scenario==='other-route'?{...e.data[composer],binding:{...e.data[composer].binding,url:C}}:structuredClone(e.data[composer]);
 if(scenario==='journal-race')e.race(()=>{e.data[composer]=structuredClone(unrelated);});else e.data[composer]=structuredClone(unrelated);
 if(scenario==='foreign-index')e.data[binding(e.id)]={...e.data[binding(e.id)],tabId:8};
 const index=structuredClone(e.data[binding(e.id)]);
 await e.confirm();assert.deepEqual(e.data[composer],unrelated,'handoff leaves '+scenario+' composer untouched');
 assert.deepEqual(e.data[binding(e.id)],index,'an unrelated binding index is not overwritten');
 assert.equal(e.data[goal(B)].id,e.id,'the confirmed Goal transfer is independent of a later composer arm');
}
for(const scenario of ['wrong-tab','wrong-handoff','destination-operation','destination-stopped','source-operation','atomic-failure']) {
 const e=await fixture();await e.begin();
 if(scenario==='destination-operation')e.data[goal(B)]={id:'other-goal',url:B,phase:'blocked',operation:{id:'unknown-send',status:'clicked'}};
 if(scenario==='destination-stopped')e.data[goal(B)]={id:e.id,url:B,phase:'stopped',stopRequested:true};
 if(scenario==='source-operation')e.data[goal(A)].operation={id:'unknown-source-send',status:'clicked'};
 const before=structuredClone(e.data);
 if(scenario==='atomic-failure')e.fail(true);
 try{await e.confirm(A,B,scenario==='wrong-handoff'?'other-handoff':'handoff-a-b',scenario==='wrong-tab'?8:7);}catch(error){assert.ok(error instanceof Error||typeof error==='object');}
 assert.deepEqual(e.data,before,scenario+' cannot overwrite any existing Goal or binding');assert.equal(e.messages.length,0);
}
for(const scenario of ['wrong-accepted-user','wrong-owner','different-handoff']) {
 const e=await fixture(),original=structuredClone(e.data[composer]),index=structuredClone(e.data[binding(e.id)]);
 await e.begin();await e.confirm();e.data[composer]=original;e.data[binding(e.id)]=index;
 const before=structuredClone(e.data);
 await e.store.handoffConfirm({sourceUrl:A,targetUrl:B,handoffId:scenario==='different-handoff'?'different-handoff':'handoff-a-b',
  tabId:scenario==='wrong-owner'?8:7,acceptedUserId:scenario==='wrong-accepted-user'?'unrelated-user':'accepted-handoff-a-b'});
 assert.deepEqual(e.data,before,scenario+' cannot repair a legacy binding');
}
{
 const e=await fixture();await e.begin();await e.store.control({action:'stop',url:A,tabId:7,id:e.id});
 const stopped=structuredClone(e.data);await e.confirm();assert.deepEqual(e.data,stopped,'an explicit source Stop wins before handoff confirmation');
}
{
 const e=await fixture();await e.begin();
 const originalComposer=structuredClone(e.data[composer]);
 e.race(()=>{e.data[goal(A)]={...e.data[goal(A)],phase:'stopped',reason:'Stop while journal acknowledgement was pending'};});
 await e.confirm();assert.equal(e.data[goal(A)].phase,'stopped');assert.equal(e.data[goal(B)],undefined);
 assert.deepEqual(e.data[composer],originalComposer,'a newer source Stop cannot be clobbered during context rebind');
}
for(const scenario of ['accepted','missing-binding','wrong-handoff','wrong-user','wrong-tab','Stop','Pause','expired','unknown-send','changed-record','stale-proof']) {
 const e=await fixture();await e.begin();await e.confirm();
 if(scenario==='Stop')e.data[goal(B)].stopRequested=true;
 if(scenario==='Pause')e.data[goal(B)].pauseRequested=true;
 if(scenario==='expired')e.data[goal(B)].deadlineAt=1;
 if(scenario==='unknown-send')e.data[goal(B)].operation={id:'unknown',status:'clicked'};
 const before=structuredClone(e.data),old=structuredClone(e.data[goal(B)]);
 if(scenario==='changed-record')old.id='outdated-goal';
 const latest={url:B,tabId:7,userId:'manual-successor',requestId:'manual-successor-request',startedAt:1000500,userSentAtMs:1000500,
  promptKey:'/c/composer-handoff-b|manual-successor',userText:'Keep this later manual clarification'};
 const handoffBinding=scenario==='missing-binding'?undefined:{id:scenario==='wrong-handoff'?'other-handoff':'handoff-a-b',
  acceptedUserId:scenario==='wrong-user'?'other-user':'accepted-handoff-a-b'};
 const result=await e.store.adoptObservedManuals({url:B,tabId:scenario==='wrong-tab'?8:7,expectedRecord:old,supplements:[latest],latest,
  nativeVerified:true,proofStillCurrent:()=>scenario!=='stale-proof',handoffBinding,
  queuedResumeFence:{requestSequence:77,requestId:latest.requestId,startedAt:latest.startedAt,userId:latest.userId}});
 assert.equal(result.ok,scenario==='accepted',scenario);
 if(scenario==='accepted') {
  const next=e.data[goal(B)];assert.equal(next.handoffPending,false);assert.equal(next.expectedPromptKey,latest.promptKey);
  assert.equal(next.supplements.at(-1).userText,latest.userText);assert.equal(next.supplements.length,old.supplements.length+1);
  for(const field of ['id','goal','rules','deadlineAt','continuations','maxContinuations','maxMinutes'])assert.deepEqual(next[field],old[field],field+' remains immutable while adopting the witnessed follow-up');
 } else assert.deepEqual(e.data,before,scenario+' leaves the accepted handoff pending and all state untouched');
 assert.equal(e.messages.length,0,'adopting observed follow-up never sends');
}
async function stageEarly(e:Awaited<ReturnType<typeof fixture>>,response:string) {
 await e.begin();
 const early={url:B,tabId:7,completionKey:'/c/composer-handoff-b|accepted|first-answer',promptKey:'/c/composer-handoff-b|accepted',
  response,nativeVerified:true,rawExact:response==='GOAL_COMPLETE',userId:'accepted-handoff-a-b'};
 await e.store.stageHandoffCompletion({...early,sourceUrl:A,targetUrl:B,handoffId:'handoff-a-b'});
 return early;
}
const handoffBinding={id:'handoff-a-b',acceptedUserId:'accepted-handoff-a-b'};
for(const response of ['Still working','GOAL_COMPLETE']) {
 const e=await fixture(),early=await stageEarly(e,response),source=structuredClone(e.data[goal(A)]);
 await e.confirm(A,B,'handoff-a-b',7,{deferEarlyCompletion:true});e.route(B);
 assert.equal(e.data[goal(B)].phase,'waiting');assert.equal(e.data[goal(B)].handoffPending,true);
 assert.deepEqual(e.data[goal(B)].earlyCompletion,{...early,response:response==='GOAL_COMPLETE'?response:'',nativeMarkerPending:false},'the compact first-answer proof remains durably available, without consuming it');
 assert.equal(e.data[goal(B)].operation,null);assert.equal(e.messages.length,0);
 const parked=structuredClone(e.data);
 await e.fresh().recoverTab({id:7,url:B});
 await e.confirm(A,B,'handoff-a-b',7,{deferEarlyCompletion:true});
 await e.confirm();
 assert.deepEqual(e.data,parked,'restart and idempotent/legacy replay cannot consume a deferred stale answer');
 for(const proof of [{},{handoffBinding},{handoffBinding,proofStillCurrent:()=>false},
  {handoffBinding,proofStillCurrent:()=>true,userId:'unrelated-response-user'},
  {handoffBinding:{id:'wrong-handoff',acceptedUserId:handoffBinding.acceptedUserId},proofStillCurrent:()=>true}]) {
  assert.equal((await e.store.completion({...early,...proof})).ok,false,'cached answer requires an exact live handoff proof');
  assert.deepEqual(e.data,parked);
 }
 const latest={url:B,tabId:7,userId:'later-manual',requestId:'later-manual-request',startedAt:1000600,userSentAtMs:1000600,
  promptKey:'/c/composer-handoff-b|later-manual',userText:'Clarification already sent after the first answer'};
 const old=structuredClone(e.data[goal(B)]);
 assert.equal((await e.store.adoptObservedManuals({url:B,tabId:7,expectedRecord:old,supplements:[latest],latest,nativeVerified:true,
  handoffBinding,proofStillCurrent:()=>true,queuedResumeFence:{requestSequence:99,requestId:latest.requestId,startedAt:latest.startedAt,userId:latest.userId}})).ok,true);
 assert.equal(e.data[goal(B)].handoffPending,false);assert.equal(e.data[goal(B)].handoffEarlyCompletionDeferred,false);
 assert.equal(e.data[goal(B)].earlyCompletion,null);assert.equal(e.data[goal(B)].expectedPromptKey,latest.promptKey);
 assert.equal((await e.store.completion({...early,handoffBinding,proofStillCurrent:()=>true})).ok,false,'an older exact GOAL_COMPLETE cannot complete a newer manual turn');
 assert.equal(e.data[goal(B)].phase,'waiting');assert.equal(e.messages.length,0);
 for(const field of ['id','goal','rules','deadlineAt','continuations','maxContinuations','maxMinutes'])assert.deepEqual(e.data[goal(B)][field],source[field]);
}
for(const response of ['Still working','GOAL_COMPLETE']) {
 const e=await fixture(),early=await stageEarly(e,response);
 await e.confirm(A,B,'handoff-a-b',7,{deferEarlyCompletion:true});e.route(B);
 const result=await e.store.completion({...early,handoffBinding,proofStillCurrent:()=>true});
 assert.equal(result.ok,true,'a freshly reverified first answer remains usable when no later manual exists');
 assert.equal(e.data[goal(B)].phase,response==='GOAL_COMPLETE'?'completed':'preparing');
 assert.equal(e.messages.length,response==='GOAL_COMPLETE'?0:1,'a current answer may dispatch exactly one continuation');
 await e.store.completion({...early,handoffBinding,proofStillCurrent:()=>true});
 assert.equal(e.messages.length,response==='GOAL_COMPLETE'?0:1,'duplicate fresh proof never dispatches twice');
}
for(const race of ['journal','dispatch']) {
 const e=await fixture(),early=await stageEarly(e,'Still working');let current=true;
 await e.confirm(A,B,'handoff-a-b',7,{deferEarlyCompletion:true});e.route(B);
 if(race==='journal')e.completionRace(()=>{current=false;});else e.dispatchRace(()=>{current=false;});
 await e.store.completion({...early,handoffBinding,proofStillCurrent:()=>current});
 assert.equal(e.messages.length,0,'manual ingress invalidation during '+race+' cannot dispatch a stale continuation');
 assert.equal(e.data[goal(B)].phase,race==='journal'?'waiting':'blocked');
 if(race==='journal')assert.ok(e.data[goal(B)].earlyCompletion,'stale journal acknowledgement preserves the deferred candidate');
 else {await e.fresh().recoverTab({id:7,url:B});assert.equal(e.messages.length,0,'restart cannot release a reservation whose volatile native proof expired');}
}
console.log('Goal handoff composer: atomic A -> B -> C binding, original budget/clarifications/Stop, legacy repair without rewind, unrelated arms, owner and unknown-operation fences passed.');
