import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
const url='https://chatgpt.com/c/slow-readiness',key='chatgpt-goal:'+url;
const record={schema:1,id:'saved-goal',url,originUrl:url,goal:'Original objective',rules:'Keep original scope',phase:'paused',manualOverride:true,operation:null,deadlineAt:Date.now()+3600000,startedAt:Date.now()-10000,continuations:2,maxContinuations:30,maxMinutes:1440,supplements:[{text:'First clarification',userId:'first'},{text:'Second clarification',userId:'second'}]};
const data:Record<string,any>={[key]:structuredClone(record)},events:any[]=[];
let release!:(value:any)=>void,requested!:(value?:unknown)=>void;
const probe=new Promise(resolve=>{release=resolve;}),started=new Promise(resolve=>{requested=resolve;});
const world=createContext({URL,Date,console});
for(const file of ['goal-policy.js','goal-store.js'])runInContext(readFileSync('extension/'+file,'utf8'),world);
const store=world.ChatGPTGoalStore.create({storage:{get:async(k:string)=>({[k]:structuredClone(data[k])}),set:async(v:any)=>Object.assign(data,structuredClone(v))},tabs:{sendMessage:async(_id:number,m:any)=>{assert.equal(m.type,'CHATGPT_GOAL_READINESS');requested();return probe;}},appendJournal:async(e:any)=>{events.push(e);return {ok:true};}});
const resuming=store.control({action:'resume',url,tabId:7});
await started;
let read=false,stopped=false;
const observing=store.get(url).then((r:any)=>{read=true;assert.equal(r.id,'saved-goal');assert.equal(JSON.stringify(r.supplements),JSON.stringify(record.supplements));});
const stopping=store.control({action:'stop',url,tabId:7}).then(()=>{stopped=true;});
// Deterministic microtask/task boundary; a pending native probe cannot retain
// the coordinator's write queue. This is not permission to retry any send.
await new Promise(resolve=>setImmediate(resolve));
assert.equal(read,true,'slow readiness must not block observing saved Goals');
assert.equal(stopped,true,'Stop must persist while an old Resume probe is pending');
release({ok:true,idle:true});
await assert.rejects(resuming,/возобновить|изменилась/);await observing;await stopping;
assert.equal(data[key].phase,'stopped');assert.equal(data[key].id,record.id);assert.equal(data[key].goal,record.goal);
assert.equal(JSON.stringify(data[key].supplements),JSON.stringify(record.supplements));assert.equal(data[key].deadlineAt,record.deadlineAt);assert.equal(data[key].continuations,2);
assert.equal(events.some(e=>e.kind==='goal.resumed'),false,'a stale Resume cannot overwrite Stop');
console.log('Slow Goal readiness: snapshots and Stop remain responsive, original objective/supplements/limits preserved, stale Resume never dispatches.');
