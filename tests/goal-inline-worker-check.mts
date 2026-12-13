import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';

// Execute the production inline broker with the real canonical URL policy.
// Controller calls are the observable boundary: rejected senders/routes must
// never reach Goal state, and the browser's active tab must not select a chat.
const worker=readFileSync('extension/service-worker.js','utf8');
const first=worker.indexOf('chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {');
const last=worker.indexOf("  if(message?.type==='CHATGPT_GOAL_CONTROL')",first);
assert.ok(first>=0&&last>first,'inline worker broker is present');
type Listener=(message:any,sender:any,respond:(value:any)=>void)=>boolean|undefined;
let listener:Listener|undefined;
const source='https://chatgpt.com/c/inline-worker-source';
const other='https://chatgpt.com/c/inline-worker-other';
const calls:{kind:string,value:any}[]=[];
const tabReads:number[]=[];
let composerPhase='armed';
let currentUrl=source,activeQueries=0,controllerFailure=false,composerUrlOverride='',composerBindingUrlOverride='',tabClosed=false;
let clock=100000,tabReadDelay=0,holdComposerGet=false,observeFailure=false,navigateDuringObserve=false;
class ClockDate extends Date {static override now(){return clock;}}
const context=createContext({URL,setTimeout,Date:ClockDate,
  chrome:{runtime:{onMessage:{addListener:(value:Listener)=>{listener=value;}}},tabs:{
    get:async(id:number)=>{tabReads.push(id);clock+=tabReadDelay;if(tabClosed)throw Error('tab closed');return {id,url:currentUrl};},
    query:async()=>{activeQueries++;return [{id:99,url:other}];}
  }},
  bindNativeComposerGoal:async(tabId:number,url:string,armId:string)=>{calls.push({kind:'bind',value:{tabId,url,armId}});return {ok:true};},
  goalController:{
    composerObserve:async(value:any)=>{calls.push({kind:'composerObserve',value});if(observeFailure)throw Error('Storage unavailable');if(navigateDuringObserve)currentUrl=other;return {id:'armed',phase:composerPhase,url:'https://chatgpt.com/'};},
    composerGet:async(value:any)=>{calls.push({kind:'composerGet',value});if(holdComposerGet)await new Promise(()=>{});return {id:'armed',phase:composerPhase,url:composerUrlOverride||currentUrl,
      ...(composerPhase==='bound'?{binding:{url:composerBindingUrlOverride||currentUrl}}:{})};},
    composerArm:async(value:any)=>{calls.push({kind:'arm',value});return {ok:true,record:{id:'armed'}};},
    composerDisarm:async(value:any)=>{calls.push({kind:'disarm',value});return {ok:true,record:null};},
    composerIntent:async(value:any)=>{calls.push({kind:'intent',value});return {ok:true,record:{id:'armed',phase:'intent'}};},
    get:async(url:string)=>{calls.push({kind:'get',value:url});return {id:'saved-goal'};},
    start:async(value:any)=>{calls.push({kind:'start',value});return {ok:true,record:{id:'new-goal'}};},
    control:async(value:any)=>{calls.push({kind:'control',value});if(controllerFailure)throw Error('Synthetic Goal refusal');return {ok:true};}
  }
});
runInContext(readFileSync('extension/goal-policy.js','utf8'),context);
runInContext(worker.slice(first,last)+'\n});',context);
assert.ok(listener);
const sender=()=>({tab:{id:7,url:source},frameId:0});
const call=(message:any,from=sender())=>new Promise<any>((resolve,reject)=>{
  let responded=false;
  const keep=listener!(message,from,value=>{responded=true;resolve(value);});
  if(!keep&&!responded)reject(Error('Inline broker did not return a response'));
});
const request=(action:string,extra:Record<string,unknown>={})=>({type:'CHATGPT_GOAL_INLINE',action,url:source,...extra});

tabClosed=true;
assert.equal((await call(request('disarm',{armId:'armed'}))).ok,true,'an explicit switch-off already in flight survives tab closure');
assert.deepEqual(structuredClone(calls.at(-1)),{kind:'disarm',value:{tabId:7,armId:'armed'}});
assert.equal((await call(request('disarm'))).ok,false,'closed-tab Stop requires the exact arm ID');
assert.equal((await call(request('stop',{goalId:'saved-goal'}))).ok,true,'an in-flight Stop retains its exact Goal binding');
assert.deepEqual(structuredClone(calls.at(-1)),{kind:'control',value:{action:'stop',url:source,tabId:7,id:'saved-goal'}});
assert.equal((await call(request('stop'))).ok,false,'closed-tab Stop requires a Goal ID');
assert.equal((await call(request('resume',{armId:'armed'}))).ok,false,'a closed tab cannot resume or dispatch');
tabClosed=false;calls.length=0;tabReads.length=0;

// A stuck page inspection must not hold up the state shown by the switch.
context.reconcileBlockedManualHandoff=()=>new Promise(()=>{});
const read=await call(request('get',{tabId:99}));
assert.equal(read.ok,true);
assert.equal(read.tabId,7);
assert.equal(read.url,source);
assert.equal(read.record.id,'saved-goal');
assert.equal(read.composer.id,'armed');
assert.deepEqual(calls.filter(value=>value.kind==='get'),[{kind:'get',value:source}]);

const config={goal:'  Preserve the explicit goal text  ',rules:'Synthetic stop rules',maxContinuations:3,maxMinutes:20};
const started=await call(request('start',{...config,tabId:99,url:source+'/'}));
assert.equal(started.ok,true);
assert.equal(started.tabId,7);
assert.equal(started.url,source);
assert.deepEqual(structuredClone(calls.at(-1)),{kind:'start',value:{url:source,tabId:7,...config}});
for(const action of ['pause','resume','stop']) {
  assert.equal((await call(request(action))).ok,true);
  assert.deepEqual(structuredClone(calls.at(-1)),{kind:'control',value:{action,url:source,tabId:7}});
}
assert.equal((await call(request('stop',{goalId:'saved-goal'}))).ok,true);
assert.deepEqual(structuredClone(calls.at(-1)),{kind:'control',value:{action:'stop',url:source,tabId:7,id:'saved-goal'}});
assert.equal(activeQueries,0,'inline actions use the sending tab even when a different tab is active');
assert.ok(tabReads.every(id=>id===7));
for(const action of ['arm','disarm','intent','bind']) {
 const result=await call(request(action,{armId:'armed',eventAt:100000,text:'Sent objective',baselineKey:'',tabId:99}));
 assert.equal(result.ok,true);
 const mutation=calls.findLast(value=>value.kind===action)!;
 assert.equal(mutation.value.tabId,7);
}
currentUrl='https://chatgpt.com/';
const rootSender=()=>({tab:{id:7,url:'https://chatgpt.com/'},frameId:0});
holdComposerGet=true;
const beforeObservation=calls.length;
const rootObservation=await call(request('get',{url:currentUrl}),rootSender());
assert.equal(rootObservation.ok,true,'new-chat display bypasses the blocked coordinator read');
assert.equal(rootObservation.record,null);assert.equal(rootObservation.composer.id,'armed');
assert.deepEqual(calls.slice(beforeObservation).map(value=>value.kind),['composerObserve'],'root display performs only a composer observation');
observeFailure=true;
const failedObservation=await call(request('get',{url:currentUrl}),rootSender());
assert.equal(failedObservation.ok,false);assert.match(failedObservation.error,/Storage unavailable/);
observeFailure=false;navigateDuringObserve=true;
assert.equal((await call(request('get',{url:currentUrl}),rootSender())).ok,false,'navigation during observation cannot hydrate the old root');
navigateDuringObserve=false;currentUrl='https://chatgpt.com/';holdComposerGet=false;
const observations=calls.filter(value=>value.kind==='composerObserve').length;
assert.equal((await call(request('get',{url:currentUrl}),{...rootSender(),frameId:1})).ok,false);
assert.equal(calls.filter(value=>value.kind==='composerObserve').length,observations,'subframes never reach the observation API');
const root=await call(request('arm',{url:currentUrl}),{tab:{id:7,url:currentUrl},frameId:0});
assert.equal(root.ok,true,'new chat root can arm before native send');
assert.equal(root.record,null);assert.equal(root.composer.id,'armed');
assert.equal(calls.findLast(value=>value.kind==='arm')!.value.url,currentUrl);
currentUrl=source;
composerUrlOverride='https://chatgpt.com/';
assert.equal((await call(request('intent',{url:composerUrlOverride,armId:'armed',eventAt:100000,text:'Sent root goal',baselineKey:''}))).ok,true,
 'a root intent may arrive after the native page receives its canonical destination');
assert.equal(calls.findLast(value=>value.kind==='intent')!.value.url,composerUrlOverride);
composerUrlOverride='';

const alias='https://chatgpt.com/c/local-chatgpt%3Aabc-123';
currentUrl=alias;composerUrlOverride='https://chatgpt.com/';
const rootIntent=request('intent',{url:composerUrlOverride,armId:'armed',eventAt:100000,text:'Sent root goal',baselineKey:''});
assert.equal((await call(rootIntent,{tab:{id:7,url:alias},frameId:0})).ok,true,'temporary allocation accepts only the already-armed root intent');
assert.equal((await call({...rootIntent,armId:'another'},{tab:{id:7,url:alias},frameId:0})).ok,false,'another arm cannot use the temporary allocation');
assert.equal((await call({...rootIntent,action:'arm'},{tab:{id:7,url:alias},frameId:0})).ok,false,'temporary route cannot start another Goal');
for(const phase of ['armed','intent']) {
 composerPhase=phase;
 assert.equal((await call({...rootIntent,action:'disarm'},{tab:{id:7,url:alias},frameId:0})).ok,true,'matching root arm disarms on its temporary allocation');
}
for(const [patch,from] of [
 [{armId:'other'},{tab:{id:7,url:alias},frameId:0}],
 [{url:source},{tab:{id:7,url:alias},frameId:0}],
 [{},{tab:{id:7,url:'https://chatgpt.com/c/local-chatgpt%3Aother'},frameId:0}],
 [{},{tab:{id:7,url:source},frameId:0}]
] as [any,any][])assert.equal((await call({...rootIntent,...patch,action:'disarm'},from)).ok,false);
composerPhase='bound';assert.equal((await call({...rootIntent,action:'disarm'},{tab:{id:7,url:alias},frameId:0})).ok,false);
composerPhase='armed';currentUrl=source;composerUrlOverride='';

// A trusted switch-off can already be in flight when the first native request
// allocates its permanent URL. The exact saved arm must still receive it.
composerUrlOverride='https://chatgpt.com/';
const allocatedOff={...rootIntent,action:'disarm'};
for(const phase of ['armed','intent','bound']) {
 composerPhase=phase;
 for(const sourceUrl of ['https://chatgpt.com/',source]) {
  const before=calls.filter(c=>c.kind==='disarm').length;
  assert.equal((await call(allocatedOff,{tab:{id:7,url:sourceUrl},frameId:0})).ok,true,phase+' root switch-off survives permanent allocation');
  assert.equal(calls.filter(c=>c.kind==='disarm').length,before+1,'allocation reaches exactly one disarm mutation');
  assert.deepEqual(structuredClone(calls.findLast(c=>c.kind==='disarm')),{kind:'disarm',value:{tabId:7,armId:'armed'}});
 }
}
for(const scenario of ['wrong-arm','missing-arm','wrong-composer-source','wrong-bound-chat','foreign-sender','disabled']) {
 composerPhase=scenario==='wrong-bound-chat'?'bound':scenario==='disabled'?'disabled':'intent';
 composerUrlOverride=scenario==='wrong-composer-source'?other:'https://chatgpt.com/';
 composerBindingUrlOverride=scenario==='wrong-bound-chat'?other:'';
 const off={...allocatedOff,...(scenario==='wrong-arm'?{armId:'stale-arm'}:scenario==='missing-arm'?{armId:undefined}:{})};
 const before=calls.filter(c=>c.kind==='disarm').length;
 assert.equal((await call(off,{tab:{id:7,url:scenario==='foreign-sender'?other:'https://chatgpt.com/'},frameId:0})).ok,false,scenario+' cannot cancel another binding');
 assert.equal(calls.filter(c=>c.kind==='disarm').length,before,scenario+' never reaches a mutation');
}
composerPhase='armed';composerUrlOverride='';composerBindingUrlOverride='';

const mutations=()=>calls.filter(value=>!['get','composerGet','composerObserve'].includes(value.kind));
const accepted=mutations().length;
const reads=tabReads.length;
for(const [message,from] of [
  [request('start',{url:other}),sender()],
  [request('start'),{...sender(),frameId:1}],
  [request('start'),{tab:{id:7,url:'https://example.invalid/c/inline-worker-source'},frameId:0}],
  [request('start'),{tab:{id:7,url:'https://chatgpt.com/'},frameId:0}],
  [request('start'),{tab:undefined,frameId:0}],
  [request('delete'),sender()]
] as [any,any][]) {
  assert.equal((await call(message,from)).ok,false);
}
assert.equal(mutations().length,accepted,'invalid sender, frame, URL or action cannot mutate Goal');
assert.ok(tabReads.slice(reads).every(id=>id===7),'only the sender tab may be queried for valid page URLs');

// The tab can navigate after the message captures its sender URL. Re-read its
// real route before either a write or a read, rather than trusting the payload.
currentUrl=other;
for(const action of ['get','arm','disarm','intent','bind','start','pause','resume','stop']) {
  const result=await call(request(action,config));
  assert.equal(result.ok,false);
  assert.match(result.error,/Чат изменился/);
}
assert.equal(mutations().length,accepted,'a route change cannot affect either chat Goal');
currentUrl=source;
controllerFailure=true;
const refused=await call(request('resume'));
assert.equal(refused.ok,false);
assert.match(refused.error,/Synthetic Goal refusal/);
assert.equal(activeQueries,0);

composerPhase='armed';composerUrlOverride='';tabReadDelay=30000;
const receiptAt=clock;
assert.equal((await call(request('intent',{armId:'armed',eventAt:receiptAt-10,receivedAt:receiptAt+999999,
  text:'Exact trusted input',baselineKey:''}))).ok,true);
assert.equal(calls.findLast(value=>value.kind==='intent')!.value.receivedAt,receiptAt,
 'worker stamps receipt before awaits and ignores caller-supplied timestamps');

console.log('Goal inline worker: sender-tab ownership, route/frame/action fences and controller refusal passed.');

{
 const get=context.goalController.get;currentUrl=source;tabReadDelay=0;controllerFailure=false;
 context.goalController.get=async()=>({id:'saved-goal',phase:'stopped',operation:{id:'unknown-op',status:'clicked'}});
 context.reconcileNativeGoalAcknowledgement=async()=>({ok:false,errorCode:'GOAL_ACK_HISTORY_UNAVAILABLE',detailCode:'historical-user-not-rendered'});
 const before=calls.filter(c=>c.kind==='control').length;
 const result=await call(request('resume',{goalId:'saved-goal'}));
 assert.equal(result.ok,false);assert.equal(result.errorCode,'GOAL_ACK_HISTORY_UNAVAILABLE');assert.equal(result.detailCode,'historical-user-not-rendered');
 assert.match(result.error,/earlier sent message/);assert.equal(calls.filter(c=>c.kind==='control').length,before,'a diagnostic refusal does not grant Resume');
 context.goalController.get=get;
}

// The Goal log button opens only this sender's filtered extension exporter.
// No journal contents or Goal controller are exposed through runtime messaging.
{
 const url='https://chatgpt.com/c/11111111-2222-3333-4444-555555555555';
 const exports:any[]=[];let live=url,failCreate=false,downloadListener:Listener|undefined;
 const c=createContext({URL,chrome:{runtime:{id:'fixture-extension',getURL:(path:string)=>'chrome-extension://fixture-extension/'+path,
  onMessage:{addListener:(fn:Listener)=>{downloadListener=fn;}}},tabs:{get:async()=>({id:7,url:live,windowId:3}),create:async(value:any)=>{
   if(failCreate)throw Error('Synthetic exporter unavailable');exports.push(value);return {id:88,...value};
  }}}});
 runInContext(readFileSync('extension/goal-policy.js','utf8'),c);
 const end=worker.indexOf("  if(message?.type==='CHATGPT_GOAL_DIAGNOSTICS')",first);
 runInContext(worker.slice(first,end)+'\n});',c);
 const sender={id:'fixture-extension',frameId:0,tab:{id:7,url}};
 const download=(from:any=sender,requested=url)=>new Promise<any>(resolve=>downloadListener!({type:'CHATGPT_JOURNAL_DOWNLOAD',url:requested,tabId:99},from,resolve));
 assert.equal((await download()).ok,true);assert.equal(exports.length,1);
 assert.deepEqual(structuredClone(exports[0]),{url:'chrome-extension://fixture-extension/journal.html?chat=11111111-2222-3333-4444-555555555555&download=1',active:false,windowId:3});
 for(const from of [{...sender,id:'external'}, {...sender,frameId:1}, {...sender,tab:null}, {...sender,tab:{id:7,url:'https://chatgpt.com/'}},
  {...sender,tab:{id:7,url:'https://untrusted.invalid/c/11111111-2222-3333-4444-555555555555'}}])assert.equal((await download(from)).ok,false);
 assert.equal((await download(sender,'https://chatgpt.com/c/other')).ok,false);
 live='https://chatgpt.com/c/another';assert.equal((await download()).ok,false);
 assert.equal(exports.length,1,'changed routes and forged senders never select an exporter');
 live=url;failCreate=true;assert.match((await download()).error,/exporter unavailable/);assert.equal(exports.length,1);
}
