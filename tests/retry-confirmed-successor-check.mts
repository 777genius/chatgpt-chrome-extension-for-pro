import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
const code=readFileSync('extension/journal-store.js','utf8');
const url='https://chatgpt.com/c/retry-successor',tab={id:7,url},oldKey='/c/retry-successor|turn:0:user',newKey='/c/retry-successor|turn:2:user';
async function fixture(variant='valid') {
  let now=100000;const Clock=class extends Date {static now(){return now;}};
  const data:Record<string,any>={};
  const chrome={runtime:{getManifest:()=>({version:'fixture'})},storage:{local:{
    get:async(k:any)=>structuredClone(k===null?data:Array.isArray(k)?Object.fromEntries(k.map((s:string)=>[s,data[s]])):{[k]:data[k]}),
    set:async(v:any)=>Object.assign(data,structuredClone(v))}}};
  const ctx=createContext({URL,Date:Clock,console,chrome});runInContext(code,ctx);
  async function append(event:any,target=tab){ctx.event=event;ctx.target=target;return runInContext('appendJournal(event,target)',ctx);}
  await runInContext("initializeJournal('fixture')",ctx);
  const previous='prior-op',text='Continue',requestId='new-request';
  const plan=await append({kind:'retry.planned',sourceUrl:url,operationId:previous,promptKey:oldKey,attemptId:'90000',requestId:'old-request'});
  await append({kind:'retry.send_intent',sourceUrl:url,operationId:previous,promptKey:oldKey,text,attemptId:'90000',requestId:'old-request'});
  await append({kind:'send.authorized',sourceUrl:url,operationId:previous,text});
  now+=1000;const startedAt=now;
  const request=await append({kind:'request.started',sourceUrl:url,requestId,eventAt:startedAt});
  await append({kind:'send.dispatched',sourceUrl:url,operationId:previous,
    text:variant==='native-serialization'?'Continue with native serialization':text,
    ...(variant==='native-serialization'||variant==='wrong-requested-payload'?{requestedText:variant==='native-serialization'?text:'Different'}:{})});
  await append({kind:'retry.clicked',sourceUrl:url,operationId:previous,requestId:'old-request'});
  await append({kind:'retry.confirmed',sourceUrl:url,operationId:previous,requestId:'old-request',confirmation:'native-user-and-request',newPromptKey:newKey});
  await append({kind:'retry.finished',sourceUrl:url,operationId:previous,clicked:true,confirmed:true});
  const seq=(kind:string)=>Object.entries(data).find(([,value]:any)=>value?.operationId===previous&&value.kind===kind)?.[0];
  if(variant==='missing-grant')delete data[seq('send.authorized')!];
  if(variant==='wrong-prompt')data[seq('retry.confirmed')!].newPromptKey=oldKey;
  if(variant==='unconfirmed')data[seq('retry.confirmed')!].confirmation='unknown';
  if(variant==='wrong-payload')data[seq('send.dispatched')!].text='Different';
  if(variant==='write-error')data[seq('retry.finished')!].previousWriteError='unknown';
  if(variant==='new-request')await append({kind:'request.started',sourceUrl:url,requestId:'racing',eventAt:now+1},{id:8,url});
  if(variant==='unknown-request')await append({kind:'request.started',sourceUrl:'https://chatgpt.com/',requestId:'unknown',eventAt:now+1},{id:8,url:'https://chatgpt.com/'});
  if(variant==='other-chat')await append({kind:'request.started',sourceUrl:'https://chatgpt.com/c/other',requestId:'other',eventAt:now+1},{id:8,url:'https://chatgpt.com/c/other'});
  const proof={kind:'confirmed-retry',priorOperationId:previous,planSequence:plan.sequence,requestSequence:request.sequence,requestId,startedAt,userId:'new-native-user'};
  const next={kind:'retry.planned',sourceUrl:url,operationId:'next-op',promptKey:newKey,attemptId:String(startedAt),requestId,retryUserId:'new-native-user',legacyRetryProof:proof};
  return {append,next,data,now};
}
const good=await fixture();assert.equal((await good.append(good.next)).ok,true,'confirmed newer turn can reserve one retry');
await assert.rejects(()=>good.append({...good.next,operationId:'duplicate'}),/уже запускался/,'same turn remains single-claim');
assert.equal((await good.append({...good.next,kind:'retry.send_intent',text:'Continue again'})).ok,true);
assert.equal((await good.append({kind:'send.authorized',sourceUrl:url,operationId:'next-op',text:'Continue again'})).ok,true,'the proof is revalidated at send grant');
await assert.rejects(()=>good.append({kind:'send.authorized',sourceUrl:url,operationId:'next-op',text:'Continue again'}),'a consumed grant cannot be repeated');
{
 const f=await fixture();await f.append(f.next);
 await f.append({...f.next,kind:'retry.send_intent',text:'Continue again'});
 await f.append({kind:'request.started',sourceUrl:url,requestId:'late-request',eventAt:f.now+5},{id:8,url});
 await assert.rejects(()=>f.append({kind:'send.authorized',sourceUrl:url,operationId:'next-op',text:'Continue again'}),'a new request before send invalidates the reservation');
}
const serialized=await fixture('native-serialization');assert.equal((await serialized.append(serialized.next)).ok,true,'verified native serialization does not invalidate the requested text');
const unrelated=await fixture('other-chat');assert.equal((await unrelated.append(unrelated.next)).ok,true,'a positively identified different chat does not suppress recovery');
for(const variant of ['missing-grant','wrong-prompt','unconfirmed','wrong-payload','wrong-requested-payload','write-error','new-request','unknown-request']) {
 const f=await fixture(variant);await assert.rejects(()=>f.append(f.next),/уже запускался/,variant+' must stay fenced');
}
console.log('Confirmed retry successor: exact durable chain permits one reservation; incomplete, ambiguous and racing chains remain fenced.');
