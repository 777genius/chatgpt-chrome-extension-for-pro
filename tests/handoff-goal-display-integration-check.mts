import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
import {parseHTML} from 'linkedom';
import {setImmediate as tick} from 'node:timers/promises';

// Exercise the actual Goal coordinator and banner together: changing the URL
// alone does not make an unconfirmed transfer look like an active new Goal.
const source='https://chatgpt.com/c/synthetic-source';
const target='https://chatgpt.com/c/synthetic-target';
const sourceKey='chatgpt-goal:'+source,targetKey='chatgpt-goal:'+target;
for(const phase of ['waiting','paused']) {
 const {window,document}=parseHTML('<html><head></head><body><main><form><div data-composer-body><div id="prompt-textarea" contenteditable="true"></div><button type="button" data-composer-navigation-target="reasoning">Thinking</button></div></form></main></body></html>');
 Object.defineProperty(window.HTMLElement.prototype,'getClientRects',{value:()=>[{width:100,height:30}],configurable:true});
 Object.defineProperty(window.HTMLElement.prototype,'getBoundingClientRect',{value:()=>({left:0,top:0,width:100,height:30,right:100,bottom:30}),configurable:true});
 const now=Date.now(), original={id:'same-goal',url:source,originUrl:source,goal:'Complete the synthetic objective',
  rules:'Finish all checks',phase,continuations:3,maxContinuations:9,maxMinutes:60,startedAt:now,
  deadlineAt:now+3600000,operation:null,supplements:[{userText:'Preserve this clarification'}]};
 const data:Record<string,any>={[sourceKey]:structuredClone(original)},listeners=new Set<()=>void>(),events:any[]=[],messages:any[]=[];
 let url=source;
 const storage={get:async(key:string)=>({[key]:structuredClone(data[key])}),set:async(values:Record<string,any>)=>{
  Object.assign(data,structuredClone(values));for(const listener of listeners)queueMicrotask(listener);
 }};
 const tabs={get:async()=>({id:7,url}),sendMessage:async(_id:number,message:any)=>{messages.push(message);return {ok:true};}};
 const context=createContext({document,console,URL,Date,queueMicrotask});
 for(const file of ['goal-policy.js','goal-store.js','goal-inline.js'])runInContext(readFileSync('extension/'+file,'utf8'),context);
 const store=runInContext('ChatGPTGoalStore',context).create({storage,tabs,appendJournal:async(e:any)=>{events.push(e);return {ok:true};}});
 const makeBanner=()=>runInContext('ChatGPTGoalInline',context).create({document,getUrl:()=>url,
  request:async()=>({ok:true,url,record:await store.get(url),composer:null}),
  subscribe:(listener:()=>void)=>{listeners.add(listener);return()=>listeners.delete(listener);},composerActivity:()=> 'idle'});
 let inline=makeBanner();await tick();
 await store.handoffBegin({sourceUrl:source,handoffId:'synthetic-handoff',tabId:7});
 const contextText=await store.context(source);
 assert.match(contextText,/Активная цель расширения/);
 assert.ok(contextText.includes(original.goal));assert.ok(contextText.includes(original.rules));
 assert.ok(contextText.includes(original.supplements[0].userText));
 url=target;await inline.refresh();
 const banner=()=>document.querySelector('[data-chatgpt-goal-inline="banner"]') as HTMLElement;
 const toggle=()=>document.querySelector('[role="switch"][aria-label="Goal"]') as HTMLElement;
 assert.equal(banner().hidden,true,'no target Goal is asserted before accepted transfer');
 await store.handoffConfirm({sourceUrl:source,targetUrl:target,handoffId:'synthetic-handoff',tabId:7,acceptedUserId:'accepted-user'});
 await tick();await tick();
 assert.equal(data[sourceKey].phase,'moved');assert.equal(data[targetKey].id,original.id);
 for(const field of ['goal','rules','continuations','maxContinuations','maxMinutes','deadlineAt'])assert.equal(data[targetKey][field],(original as any)[field],field);
 assert.deepEqual(data[targetKey].supplements,original.supplements);
 assert.equal(data[targetKey].phase,phase);assert.equal(data[targetKey].handoffPending,true);
 assert.equal(banner().hidden,false,'confirmed Goal is visible above the composer');
 assert.match(banner().textContent!,/Complete the synthetic objective/);
 assert.equal(toggle().getAttribute('aria-checked'),String(phase!=='paused'),'the switch reflects the preserved pause state');
 assert.equal((document.querySelector('[aria-label="Resume Goal"]') as HTMLElement).hidden,phase!=='paused');
 assert.equal(messages.length,0,'display and transfer do not independently send');
 assert.equal(events.filter(e=>e.kind==='goal.handoff_confirmed').length,1);
 inline.dispose();inline=makeBanner();await tick();
 assert.equal(banner().hidden,false,'the same target Goal appears again after UI reload');
 assert.match(banner().textContent!,/Complete the synthetic objective/);
 assert.equal(toggle().getAttribute('aria-checked'),String(phase!=='paused'),'UI reload retains the paused switch and the same Goal');inline.dispose();
}
console.log('Handoff Goal display: confirmed original objective, limits and pause state render and survive UI reload without extra sends.');
