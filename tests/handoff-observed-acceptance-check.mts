import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';

type V=Record<string,any>;
type Snapshot={events:V[];meta:V;anchorSequence:number};
type API={observe:(input:V)=>Promise<V|null>;readOperation:(storage:V,handoff:V,tabId:number)=>Promise<Snapshot|null>;
 sameOperation:(a:unknown,b:unknown)=>boolean};
const ctx=createContext({URL});
runInContext(readFileSync('extension/handoff-acceptance-proof.js','utf8'),ctx);
const api=ctx.ChatGPTHandoffAcceptanceProof as API;
const source='https://chatgpt.com/c/observed-source',target='https://chatgpt.com/c/observed-target';
const metaKey='chatgpt-journal:meta',key=(n:number)=>'chatgpt-journal:event:'+String(n).padStart(12,'0');
function fixture() {
 const handoff:V={id:'transfer-id',goalId:'goal-id',stage:'awaiting-confirmation',sourceUrl:source,targetUrl:'https://chatgpt.com/',prompt:'  Exact authorized history\nwith spacing  '};
 const goal:V={id:'goal-id',url:source,phase:'handoff',handoffId:handoff.id,handoffTabId:7,preHandoffPhase:'waiting',
  startedAt:100,deadlineAt:1000000,operation:null,pauseRequested:false,stopRequested:false};
 const meta:V={sequence:110,active:{7:{kind:'handoff.sending',operationId:handoff.id,consumed:true,chatUrl:'https://chatgpt.com/'}}};
 const rows:Record<number,V>={};
 for(let n=1;n<=meta.sequence;n++)rows[n]={sequence:n,kind:'foreign.fixture',tabId:90,sourceUrl:'https://chatgpt.com/c/foreign',text:'Foreign payload '.repeat(1000)};
 const put=(n:number,kind:string,patch:V={})=>rows[n]={schema:1,sequence:n,kind,tabId:7,operationId:handoff.id,sourceUrl:source,recordedAt:900+n,...patch};
 put(101,'handoff.navigating',{goalId:goal.id,text:'Large source context '.repeat(1000)});
 put(102,'goal.handoff_begin',{operationId:goal.id,goalId:goal.id,handoffId:handoff.id});
 put(103,'handoff.preparing',{targetUrl:'https://chatgpt.com/'});
 put(104,'handoff.sending',{targetUrl:'https://chatgpt.com/'});
 put(105,'send.authorized',{sourceUrl:'https://chatgpt.com/',text:handoff.prompt,recordedAt:1000});
 put(106,'request.started',{sourceUrl:'https://chatgpt.com/',requestId:'observed-post',eventAt:1001});
 put(107,'handoff.awaiting-confirmation');
 // A later manual turn is still Thinking. The probe must select the historical
 // first user, rather than treating the latest manual request as the handoff.
 put(109,'request.started',{operationId:null,sourceUrl:target,requestId:'later-manual',eventAt:200000});
 let receipt:V|null={tabId:7,requestId:'observed-post',startedAt:1001,operationId:handoff.id,
  submittedUserId:'native-first-user',url:'https://chatgpt.com/',cachedAt:1002};
 const native:V={ok:true,url:target,historicalUserBound:true,isLatest:false,isReadOnly:false,
  userId:'native-first-user',userText:handoff.prompt,userSentAtMs:1001,promptKey:'/c/observed-target|first-user',
  firstTurnMessageIds:['native-first-user','native-first-answer'],entryId:'first-turn',generating:true};
 let currentTarget=target,proof=true,probes=0,receiptReads=0,writes=0;
 let afterProbe:((count:number)=>void)|null=null,onRead:((names:string[])=>void)|null=null;
 const calls:(string|string[])[]=[];
 const storage={get:async(names:string|string[])=>{
  calls.push(typeof names==='string'?names:[...names]);
  const list=Array.isArray(names)?names:[names];assert.ok(list.length<=25,'event reads stay bounded');
  onRead?.(list);
  return structuredClone(Object.fromEntries(list.map(name=>[name,name===metaKey?meta:rows[Number(name.split(':').at(-1))]])));
 },set:async()=>{writes++;throw Error('Unexpected write');},remove:async()=>{writes++;throw Error('Unexpected delete');}};
 const input:V={storage,handoff,goal,tabId:7,targetUrl:target,
  readReceipt:async(selection:V)=>{receiptReads++;assert.deepEqual(structuredClone(selection),{requestId:'observed-post',startedAt:1001});return structuredClone(receipt);},
  probe:async(selection:V)=>{
   probes++;assert.deepEqual(structuredClone({...selection,submittedUserId:null}),{targetUrl:target,requestId:'observed-post',startedAt:1001,
    submittedUserId:null,submittedText:handoff.nativeSubmissionSeed?.submittedText||handoff.prompt});
   assert.equal(typeof selection.submittedUserId,'string');
   const answer=structuredClone(native);afterProbe?.(probes);return answer;
  },getCurrent:async()=>structuredClone({handoff,goal,targetUrl:currentTarget}),proofStillCurrent:()=>proof};
 return {input,handoff,goal,meta,rows,put,calls,storage,
  observe:()=>api.observe(input),afterProbe:(fn:(count:number)=>void)=>{afterProbe=fn;},onRead:(fn:(names:string[])=>void)=>{onRead=fn;},
  receipt:(value:V|null)=>{receipt=value;},patchReceipt:(patch:V)=>Object.assign(receipt!,patch),
  patchNative:(patch:V)=>Object.assign(native,patch),native:()=>native,
  route:(url:string)=>{currentTarget=url;},proof:(value:boolean)=>{proof=value;},
  get writes(){return writes;},get probes(){return probes;},get receiptReads(){return receiptReads;}};
}
{
 const h=fixture(),before=JSON.stringify({h:h.handoff,g:h.goal,meta:h.meta,rows:h.rows}),result=await h.observe();
 assert.ok(result?.acceptance);assert.deepEqual(structuredClone(result.acceptance),{targetUrl:target,messageId:'native-first-user',entryId:'first-turn'});
 assert.deepEqual(structuredClone(result.observedAcceptance),{kind:'request-native',operationId:'transfer-id',requestId:'observed-post',
  startedAt:1001,submittedUserId:'native-first-user',submittedText:h.handoff.prompt});
 assert.equal(Object.hasOwn(result,'sendReceipt'),false);assert.equal(Object.hasOwn(result.observedAcceptance,'clickedAt'),false);
 assert.equal(h.probes,2);assert.equal(h.receiptReads,2);assert.equal(h.writes,0);
 assert.equal(JSON.stringify({h:h.handoff,g:h.goal,meta:h.meta,rows:h.rows}),before,'observing acceptance never mutates source or journal');
 assert.equal(result.journal.anchorSequence,101);assert.equal(result.journal.events.length,10);
 assert.ok(JSON.stringify(result.journal).length<10000,'foreign/source payloads are not retained');
 const again=await api.readOperation(h.storage,h.handoff,7);assert.ok(api.sameOperation(result.journal,again));
 assert.equal(api.sameOperation(null,null),false,'two failed reads are never a stable proof');
}
{
 const h=fixture();h.goal.preHandoffPhase='paused';const result=await h.observe();
 assert.ok(result?.acceptance,'acknowledging already sent history preserves a previously paused Goal');
 assert.equal(h.goal.preHandoffPhase,'paused');assert.equal(h.writes,0);
}
{
 const h=fixture();h.meta.sequence=170;
 for(let n=111;n<=170;n++)h.rows[n]={sequence:n,kind:'foreign.fixture',tabId:90,sourceUrl:'https://chatgpt.com/c/foreign',text:'Discard this large unrelated payload '.repeat(1000)};
 const result=await h.observe();assert.ok(result?.acceptance);
 assert.equal(result.journal.events[0].sequence,101);assert.equal(result.journal.events.at(-1).sequence,170);
 assert.ok(h.calls.filter(Array.isArray).length>=6,'longer suffixes are read in multiple bounded batches, including fresh verification');
 assert.ok(result.journal.events.every((e:V)=>e.sequence>=101),'the prefix before the exact anchor is never retained');
 assert.ok(JSON.stringify(result.journal).length<25000,'large foreign bodies never accumulate in the retained suffix');
}
for(const patch of [{stopRequested:true},{pauseRequested:true},{operation:{id:'unknown'}},
 {manualPending:{}},{manualPendingQueue:[{}]},{manualOverride:true},{id:'replaced-goal'},{handoffTabId:8},{phase:'stopped'},{handoffId:'other'}]) {
 const h=fixture();Object.assign(h.goal,patch);assert.equal(await h.observe(),null);assert.equal(h.probes,0);
}
for(const patch of [{stage:'failed'},{asFile:true},{sendReceipt:{clickedAt:1}},{acceptance:{messageId:'old'}},
 {targetUrl:'https://chatgpt.com/c/unrelated'},{goalId:null},{sourceUrl:target}]) {
 const h=fixture();Object.assign(h.handoff,patch);assert.equal(await h.observe(),null);assert.equal(h.probes,0);
}
for(const mode of ['missing-anchor','gap','bad-sequence','write-error','wrong-anchor-goal','wrong-anchor-owner','wrong-grant-text',
 'wrong-grant-route','reordered','too-late','duplicate-request','inherited-manual','unknown-request','competing-grant','terminal-refusal','Stop-event','foreign-owner']) {
 const h=fixture();
 if(mode==='missing-anchor')h.rows[101].kind='other';
 if(mode==='gap')delete h.rows[108];
 if(mode==='bad-sequence')h.rows[108].sequence=999;
 if(mode==='write-error')h.rows[108].previousWriteError='Failed durable write';
 if(mode==='wrong-anchor-goal')h.rows[101].goalId='other';
 if(mode==='wrong-anchor-owner')h.rows[101].tabId=8;
 if(mode==='wrong-grant-text')h.rows[105].text='Different message';
 if(mode==='wrong-grant-route')h.rows[105].sourceUrl=source;
 if(mode==='reordered')h.rows[105].kind='request.started';
 if(mode==='too-late')h.rows[106].eventAt=17000;
 if(mode==='duplicate-request')h.put(108,'request.started',{sourceUrl:target,requestId:'duplicate',eventAt:1002});
 if(mode==='inherited-manual')h.rows[109].operationId=h.handoff.id;
 if(mode==='unknown-request')h.put(108,'request.started',{tabId:90,operationId:null,sourceUrl:'',requestId:'unknown-origin',eventAt:1002});
 if(mode==='competing-grant')h.put(108,'send.authorized',{operationId:'different',sourceUrl:target,text:'Other payload'});
 if(mode==='terminal-refusal')h.put(108,'send.not_clicked');
 if(mode==='Stop-event')h.put(108,'goal.stopped',{operationId:h.goal.id});
 if(mode==='foreign-owner')h.meta.active[8]={operationId:'uncertain',kind:'goal.send_intent',chatUrl:target,consumed:true};
 assert.equal(await h.observe(),null,mode);assert.equal(h.writes,0);
}
for(const patch of [{submittedUserId:''},{submittedUserId:'different-user'},{operationId:'other'},{requestId:'other'},
 {startedAt:1002},{tabId:8},{url:source}]) {
 const h=fixture();h.patchReceipt(patch);assert.equal(await h.observe(),null);
}
{
 const h=fixture();h.receipt(null);assert.equal(await h.observe(),null,'missing/multimodal POST evidence never substitutes native text alone');
}
for(const patch of [{ok:false},{historicalUserBound:false},{isReadOnly:true},{userId:'later-manual'},
 {userText:'Different authorized context'},{userText:'Escaped or normalized context'},
 {userSentAtMs:20000},{url:source},{promptKey:'/c/unrelated|first'},
 {firstTurnMessageIds:[]},{firstTurnMessageIds:['different-first','native-first-user']},
 {firstTurnMessageIds:['native-first-user','native-first-user']}]) {
 const h=fixture();h.patchNative(patch);assert.equal(await h.observe(),null);
}
for(const mode of ['native','receipt','source-Stop','handoff','route','journal-head','proof']) {
 const h=fixture();h.afterProbe(count=>{
  if(count!==1)return;
  if(mode==='native')h.patchNative({userText:'Changed native body'});
  if(mode==='receipt')h.patchReceipt({submittedUserId:'changed'});
  if(mode==='source-Stop')h.goal.stopRequested=true;
  if(mode==='handoff')h.handoff.id='new-operation';
  if(mode==='route')h.route('https://chatgpt.com/c/another');
  if(mode==='journal-head')h.meta.sequence++;
  if(mode==='proof')h.proof(false);
 });
 assert.equal(await h.observe(),null,mode);assert.equal(h.writes,0);
}
for(const mode of ['storage','receipt','probe','current','proof']) {
 const h=fixture();
 if(mode==='storage')h.onRead(()=>{throw Error('Storage read unavailable');});
 if(mode==='receipt')h.input.readReceipt=async()=>{throw Error('Receipt missing');};
 if(mode==='probe')h.input.probe=async()=>{throw Error('MAIN unavailable');};
 if(mode==='current')h.input.getCurrent=async()=>{throw Error('Route unavailable');};
 if(mode==='proof')h.input.proofStillCurrent=()=>{throw Error('Ingress fence unavailable');};
 assert.equal(await h.observe(),null,mode);assert.equal(h.writes,0);
}
{
 const h=fixture();h.onRead(names=>{if(names.some(name=>name===key(101)))h.meta.sequence++;});
 assert.equal(await h.observe(),null,'a moving journal head never forms a stable suffix proof');
}
console.log('Observed handoff acceptance: lost MAIN reply, historical first user with current manual Thinking, bounded journal, strict native/POST identity, fresh-state fences and zero writes passed.');

function seeded() {
 const h=fixture(),requestedText='--- History ---\nhttps://example.invalid/path',
  submittedText='\\--- History ---\n[https://example.invalid/path](https://example.invalid/path)';
 h.handoff.prompt=requestedText;
 h.handoff.nativeSubmissionSeed={operationId:h.handoff.id,requestedText,submittedText,sendUrl:'https://chatgpt.com/',preparedAt:999};
 h.put(103,'handoff.native_seed',{sourceUrl:'https://chatgpt.com/',text:submittedText,requestedText,preparedAt:999});
 h.rows[105].text=requestedText;h.rows[105].nativeText=submittedText;
 h.patchReceipt({submittedText});h.patchNative({userText:submittedText});
 return h;
}
{
 const h=seeded(),result=await h.observe();assert.ok(result?.acceptance);
 assert.equal(result.observedAcceptance.submittedText,h.handoff.nativeSubmissionSeed.submittedText,'observed acceptance retains exact seeded native serialization');
 assert.notEqual(result.observedAcceptance.submittedText,h.handoff.prompt,'literal intent is never substituted for the actual native/POST body');
 const audit=result.journal.events.find((e:V)=>e.kind==='handoff.native_seed');
 assert.equal(audit.text,h.handoff.nativeSubmissionSeed.submittedText);assert.equal(audit.requestedText,h.handoff.prompt);assert.equal(audit.preparedAt,999);
 assert.equal(result.journal.events.find((e:V)=>e.kind==='send.authorized').nativeText,result.observedAcceptance.submittedText);
 assert.equal(Object.hasOwn(result.observedAcceptance,'clickedAt'),false);assert.equal(h.writes,0);
}
for(const mode of ['seed-op','seed-intent','seed-url','seed-time','missing-audit','duplicate-audit','audit-text','audit-intent','audit-time','audit-url',
 'audit-after-grant','grant-native','missing-POST-body','different-POST-body','literal-native-body']) {
 const h=seeded(),seed=h.handoff.nativeSubmissionSeed;
 if(mode==='seed-op')seed.operationId='other';
 if(mode==='seed-intent')seed.requestedText='Other intent';
 if(mode==='seed-url')seed.sendUrl=source;
 if(mode==='seed-time')seed.preparedAt=1002;
 if(mode==='missing-audit')h.rows[103].kind='handoff.preparing';
 if(mode==='duplicate-audit')h.put(108,'handoff.native_seed',{...h.rows[103],sequence:108});
 if(mode==='audit-text')h.rows[103].text='Other serialization';
 if(mode==='audit-intent')h.rows[103].requestedText='Other intent';
 if(mode==='audit-time')h.rows[103].preparedAt=998;
 if(mode==='audit-url')h.rows[103].sourceUrl=source;
 if(mode==='audit-after-grant'){h.rows[108]={...h.rows[103],sequence:108};h.rows[103].kind='handoff.preparing';}
 if(mode==='grant-native')h.rows[105].nativeText='Other serialization';
 if(mode==='missing-POST-body')h.patchReceipt({submittedText:undefined});
 if(mode==='different-POST-body')h.patchReceipt({submittedText:'Other posted serialization'});
 if(mode==='literal-native-body')h.patchNative({userText:h.handoff.prompt});
 assert.equal(await h.observe(),null,mode);
}
{
 const h=seeded();delete h.handoff.nativeSubmissionSeed;
 assert.equal(await h.observe(),null,'a native-seed audit or normalized grant cannot replace a missing durable seed');
}
console.log('Observed handoff native seed: exact intent/audit/grant/POST/native serialization, seedless literal compatibility and mismatch refusal passed.');
