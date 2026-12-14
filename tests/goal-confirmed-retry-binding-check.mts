import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';

type V=Record<string,any>;
const source=readFileSync('extension/service-worker.js','utf8');
const begin=source.indexOf('async function reconcileConfirmedGoalRetry(');
const end=source.indexOf('\nasync function ',begin+10);
const url='https://chatgpt.com/c/12345678-1234-1234-1234-123456789abc';
const other='https://chatgpt.com/c/abcdef01-2345-6789-abcd-ef0123456789',root='https://chatgpt.com/';
const oldPrompt=new URL(url).pathname+'|old',newPrompt=new URL(url).pathname+'|new';
const oldUser='prior-native-user-001',userId='new-native-user-0001';
const op='retry-operation',tabId=7,startedAt=101000,requestId='new-request';
const metaKey='chatgpt-journal:meta',key=(sequence:number)=>'chatgpt-journal:event:'+String(sequence).padStart(12,'0');

async function run(variant:string) {
 const events:V[]=[];
 const put=(kind:string,extra:V={})=>{const row={schema:1,sequence:events.length+1,kind,sourceUrl:url,observedTabUrl:url,tabId,...extra};events.push(row);return row;};
 put('request.started',{requestId:'old-request',eventAt:100000});
 const own={operationId:op},plan=put('retry.planned',{...own,requestId:'old-request',promptKey:oldPrompt,retryUserId:oldUser});
 put('retry.send_intent',own);put('send.authorized',{...own,text:'Retry'});
 const foreign=(route:string)=>put('request.started',{tabId:8,requestId:'other-request',eventAt:100500,sourceUrl:root,observedTabUrl:root,
   ...(route?{wireSourceProof:'captured-conversation-id',wireSourceUrl:route,wireUserId:'foreign-native-user-001'}:{})});
 if(variant==='foreign-before')foreign(other);
 if(variant==='unknown')foreign('');
 if(variant==='wire-current')foreign(url);
 const request=put('request.started',{...own,requestId,eventAt:startedAt});
 put('send.dispatched',{...own,text:'Retry'});put('retry.clicked',{...own,requestId:'old-request'});
 put('retry.confirmed',{...own,requestId:'old-request',confirmation:'native-user-and-request',newPromptKey:newPrompt});
 const goal:V={id:'goal-id',url,phase:'recovering',deadlineAt:200000,operation:null,expectedPromptKey:oldPrompt,
  queuedResumeFence:{requestId:'old-request',startedAt:100000,requestSequence:1,userId:oldUser}};
 const receipt:V={url,tabId,operationId:op,requestId,startedAt,submittedUserId:userId};
 const native:V={ok:true,url,isLatest:true,isReadOnly:false,userId,promptKey:newPrompt,userSentAtMs:startedAt,
  lastUserSentAtMs:startedAt,userText:'Retry',nativeUserRequestIdentity:true,nativeConversationId:new URL(url).pathname.split('/').at(-1),
  generating:true,turnStatus:'in_progress',assistantKey:'',goalResponse:''};
 const meta=()=>({sequence:events.length,startedAt:1,active:{},retrySendClaims:{prior:{operationId:op,tabId,sourceUrl:url,phase:'consumed',retryUserId:oldUser}}});
 const storage={get:async(keys:string|string[])=>structuredClone(Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(k=>[k,k===metaKey?meta():events.find(e=>key(e.sequence)===k)])))};
 let probes=0;const calls:V[]=[];
 const chrome={storage:{local:storage},tabs:{get:async()=>({id:tabId,url})},scripting:{executeScript:async()=>{
  const result=structuredClone(native);
  if(++probes===2){
   if(variant==='foreign-late')foreign(other);
   if(variant==='current-late')foreign(url);
   if(variant==='unknown-late')foreign('');
   if(variant==='assistant-progress'||variant==='foreign-late')Object.assign(result,{generating:false,turnStatus:'complete',assistantKey:'new-answer',goalResponse:'Done'});
   if(variant==='changed-user')result.userId='different-user';
   if(variant==='changed-prompt')result.promptKey=oldPrompt;
   if(variant==='changed-clock')result.userSentAtMs++;
   if(variant==='changed-text')result.userText='Different';
   if(variant==='readonly')result.isReadOnly=true;
   if(variant==='receipt-race')receipt.requestId='different-request';
  }
  return [{result}];
 }}};
 const ctx=createContext({URL,Date:class extends Date{static now(){return 110000;}},console,chrome,
  inspectCompletedTurn:()=>{},goalRecoveryProof:()=>()=>true,journalIngressSnapshot:()=>({}),
  latestRequestReceipt:async()=>structuredClone(receipt),
  goalController:{get:async()=>structuredClone(goal),retry:async(input:V)=>{calls.push(input);return {ok:true};}}});
 for(const name of ['goal-policy','goal-recovery-journal','journal-store'])runInContext(readFileSync('extension/'+name+'.js','utf8'),ctx);
 // The actual journal reader classifies immutable foreign ROOT records.
 // Full snapshots model the public readJournal contract.
 ctx.readJournal=async()=>({ok:true,storageError:'',meta:structuredClone(meta()),events:structuredClone(events)});
 ctx.journalIngressSnapshot=()=>({});
 runInContext(source.slice(begin,end),ctx);
 ctx.event={kind:'retry.confirmed',operationId:op,confirmation:'native-user-and-request',newPromptKey:newPrompt};
 const result=await runInContext('reconcileConfirmedGoalRetry(7,"'+url+'",event)',ctx);
 return {result,calls,request,plan};
}
for(const variant of ['valid','foreign-before','foreign-late','assistant-progress']) {
 const f=await run(variant);assert.equal(f.result.ok,true,variant);assert.equal(f.calls.length,1);
 assert.equal(f.calls[0].queuedResumeFence.requestSequence,f.request.sequence);
 assert.equal(f.calls[0].retryProof.planSequence,f.plan.sequence);
 assert.equal(f.calls[0].promptKey,newPrompt);
}
for(const variant of ['unknown','wire-current','current-late','unknown-late','changed-user','changed-prompt','changed-clock','changed-text','readonly','receipt-race']) {
 const f=await run(variant);assert.equal(f.result.ok,false,variant);assert.equal(f.calls.length,0,variant+' cannot retire the old Goal fence');
}
console.log('Confirmed Goal retry: immutable foreign ROOT proof on both snapshots; assistant progression allowed; conflicting route/request/user evidence refused.');
