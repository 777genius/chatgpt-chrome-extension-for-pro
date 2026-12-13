import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
import {parseHTML} from 'linkedom';

// Actual MAIN native probe, worker adoption helper and durable Goal store.
// Only Chrome storage, request observation and delivery are synthetic.
type Value=Record<string,any>;
const root='https://chatgpt.com/',url=root+'c/native-visible-row-fixture',path='/c/native-visible-row-fixture';
const objective='Complete the synthetic task',worker=readFileSync('extension/service-worker.js','utf8');
async function fixture(kind='plain',source=url) {
 const {document,window}=parseHTML('<html><body><main data-app-shell-active-page="true"><article data-content-search-turn-key="native-user"><div data-chatgpt-search-unit-key="native-user:0:user" data-chatgpt-search-message-ids="native-user">'+objective+'</div><div data-chatgpt-search-unit-key="native-user:1:assistant" data-chatgpt-search-message-ids="native-answer"><div class="markdown">More work remains</div></div></article></main></body></html>');
 const article=document.querySelector('article')!,main=document.querySelector('main')!;
 const entries=[{id:'native-user',conversationId:'native-visible-row-fixture',isMostRecentTurn:true,isReadOnly:kind==='readonly',
  timestampTurns:[{role:'user',sentAtMs:100010}],turn:{status:'complete',messageIds:['native-user','native-answer'],items:[
   {type:'user-message',messageId:'native-user',message:objective},
   {type:'assistant-message',messageId:'native-answer',message:'More work remains',phase:'final_answer',completed:true}]}}];
 Object.assign(article,{__reactFiber$fixture:{memoizedProps:{entries},return:null}});
 if(!['plain','readonly','hidden-current'].includes(kind)) {
  const retained=document.createElement('section');
  if(kind==='hidden-tail'||kind==='hidden-duplicate')retained.hidden=true;
  if(kind==='inert')retained.setAttribute('inert','');
  if(kind==='aria-hidden')retained.setAttribute('aria-hidden','true');
  if(kind==='inactive-page')retained.setAttribute('data-app-shell-active-page','false');
  if(kind==='css-display')retained.style.display='none';
  if(kind==='css-visibility')retained.style.visibility='hidden';
  if(kind==='css-collapse')retained.style.visibility='collapse';
  retained.innerHTML=kind.endsWith('duplicate')?article.outerHTML:'<article data-testid="conversation-turn-999">Retained obsolete turn</article>';
  // Computed ancestor visibility must win even if a retained child's own
  // synthetic rects/style look visible; no hidden row can supply native proof.
  retained.querySelector('article')!.style.visibility='visible';
  if(kind.endsWith('duplicate'))main.prepend(retained);else main.append(retained);
 }
 if(kind==='hidden-current')article.hidden=true;
 Object.defineProperty(window.HTMLElement.prototype,'getClientRects',{value:()=>[{width:10,height:10}],configurable:true});
 Object.defineProperty(window,'getComputedStyle',{value:(node:any)=>({display:node.style?.display||'block',visibility:node.style?.visibility||'visible'}),configurable:true});
 const data:Value={},dispatched:Value[]=[],request={requestId:'native-request',startedAt:100010,url:source};
 const ctx=createContext({URL,Date,document,location:{origin:'https://chatgpt.com',pathname:path},latestRequestReceipt:async()=>request,
  chrome:{tabs:{get:async()=>({id:7,url})},scripting:{executeScript:async({func,args}:Value)=>[{result:func(...args)}]}}});
 for(const file of ['goal-policy','goal-store','completion-probe'])runInContext(readFileSync('extension/'+file+'.js','utf8'),ctx);
 const store=ctx.ChatGPTGoalStore.create({storage:{get:async(k:string)=>structuredClone({[k]:data[k]}),set:async(v:Value)=>Object.assign(data,structuredClone(v))},
  tabs:{get:async()=>({id:7,url}),sendMessage:async(_id:number,message:Value)=>{dispatched.push(message);return {ok:true};}},
  appendJournal:async()=>({ok:true}),now:()=>100100,uuid:()=> 'synthetic-arm'});
 ctx.goalController=store;
 await store.composerArm({tabId:7,url:source,armActionAt:100000,rules:'Keep the original criteria',maxContinuations:7,maxMinutes:60});
 await store.composerIntent({tabId:7,url:source,armId:'synthetic-arm',eventAt:100000,text:objective,baselineKey:source===root?'':path+'|previous-user'});
 await store.composerRequest({tabId:7,url:source,armId:'synthetic-arm',requestId:request.requestId,startedAt:request.startedAt});
 runInContext(worker.slice(worker.indexOf('async function bindNativeComposerGoal('),worker.indexOf('// An initial native conversation may retain its local alias')),ctx);
 return {data,dispatched,inspect:()=>ctx.inspectCompletedTurn(url,true),bind:()=>ctx.bindNativeComposerGoal(7,url,'synthetic-arm')};
}
for(const source of [url,root])for(const kind of ['plain','hidden-tail','hidden-duplicate','inert','aria-hidden','inactive-page','css-display','css-visibility','css-collapse']) {
 const f=await fixture(kind,source),native=f.inspect();
 assert.equal(native.ok,true,kind+' cannot mask the visible native row');
 assert.equal(native.userId,'native-user');assert.equal(native.promptKey,path+'|native-user:0:user');
 const result=await f.bind(),goal=f.data['chatgpt-goal:'+url];
 assert.equal(result.ok,true);assert.equal(f.data['chatgpt-goal-composer:7'].phase,'bound',kind+' binds the exact saved intent');
 assert.equal(f.dispatched.length,1,kind+' completed non-marker answer authorizes one continuation');
 assert.equal(goal.goal,objective);assert.equal(goal.id,'synthetic-arm');assert.equal(goal.rules,'Keep the original criteria');
 assert.equal(goal.deadlineAt,100010+60*60000);assert.equal(goal.maxContinuations,7);assert.equal(goal.continuations,0);
 await f.bind();assert.equal(f.dispatched.length,1,'reobserving the bound Goal never repeats its dispatch');
}
for(const kind of ['readonly','hidden-current','visible-duplicate']) {
 const f=await fixture(kind),before=structuredClone(f.data);
 assert.equal((await f.bind()).pending,true,kind+' cannot adopt an unproven native turn');
 assert.equal(f.data['chatgpt-goal-composer:7'].phase,'intent');assert.equal(f.data['chatgpt-goal:'+url],undefined);
 assert.deepEqual(f.data,before,kind+' retains all persisted Goal evidence');assert.equal(f.dispatched.length,0);
}
console.log('Native Goal visibility: hidden retained rows and duplicate IDs cannot mask the exact visible native request; original limits, one continuation and readonly/hidden/ambiguous refusals passed.');
