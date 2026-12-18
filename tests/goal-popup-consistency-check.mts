import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
import {parseHTML} from 'linkedom';

const html=readFileSync(new URL('../extension/popup.html',import.meta.url),'utf8');
const source=readFileSync(new URL('../extension/popup.js',import.meta.url),'utf8');
const inline=readFileSync(new URL('../extension/goal-inline.js',import.meta.url),'utf8');
const {document}=parseHTML(html);
const chrome={
  storage:{local:{get:async()=>({})}},
  runtime:{
    sendMessage:async (message:{type:string})=>message.type==='CHATGPT_GOAL_CONTROL'?
      {ok:true,tabId:1,url:'https://chatgpt.com/c/synthetic',record:null}:{ok:true,available:false},
    getURL:(path:string)=>'chrome-extension://synthetic/'+path
  },
  tabs:{create:()=>{}}
};
let now=1800000000000,waitTick:(()=>void)|null=null;
class ClockDate extends Date {static override now(){return now;}}
const ctx=createContext({document,chrome,URL,Blob,setTimeout,console,Date:ClockDate,
 setInterval:(callback:()=>void)=>{waitTick=callback;return 1;},clearInterval:()=>{waitTick=null;}});
runInContext(readFileSync('extension/goal-policy.js','utf8'),ctx);
runInContext(source,ctx);
const objective=document.getElementById('goal-text') as HTMLTextAreaElement|null;
assert.ok(objective,'popup has a goal textarea');
const followups=document.getElementById('goal-followups');
assert.ok(followups,'popup has a distinct read-only follow-up view');
assert.match(html,/#goal-followups\s*\{[^}]*white-space:pre-wrap/);
assert.match(inline,/\[data-goal-objective\]\{white-space:pre-wrap\}/);
ctx.sample={goal:'Original goal',phase:'waiting',rules:'',continuations:0,maxContinuations:10,
  maxMinutes:60,deadlineAt:3000000,operation:null,
  supplements:[{userText:'Line 1\nLine 2'},{userText:'Second follow-up'}]};
runInContext('showGoal(sample)',ctx);
assert.equal(objective.value,'Original goal','original objective must not be rewritten');
assert.equal(followups.hidden,false);
assert.equal(followups.textContent,'Update 1:\nLine 1\nLine 2\n\nUpdate 2:\nSecond follow-up');
runInContext('showGoal({...sample,supplements:[]})',ctx);
assert.equal(followups.hidden,true,'no stale follow-ups on another goal');
assert.equal(followups.textContent,'');
runInContext('showGoal(null)',ctx);
assert.equal(followups.hidden,true,'clear old chat view');
console.log('Popup and inline Goal supplement rendering: immutable objective, multiline context, reset passed.');

ctx.waiting={goal:'Original goal',phase:'waiting',rules:'',continuations:0,maxContinuations:10,
 maxMinutes:1440,deadlineAt:now+86400000,taskWait:{dueAt:now+299000,minutes:5}};
runInContext('showGoal(waiting)',ctx);
const status=document.getElementById('goal-status')!;
assert.match(status.textContent!,/^Waiting · 04:59 left/);
now+=1000;(waitTick as unknown as ()=>void)();assert.match(status.textContent!,/^Waiting · 04:58 left/);
now+=300000;(waitTick as unknown as ()=>void)();assert.match(status.textContent!,/^Ready to continue/);assert.doesNotMatch(status.textContent!,/-\d/);
runInContext('showGoal({...waiting,pauseRequested:true})',ctx);assert.match(status.textContent!,/^Pausing/);
runInContext('showGoal({...waiting,stopRequested:true})',ctx);assert.match(status.textContent!,/^Stopping/);
