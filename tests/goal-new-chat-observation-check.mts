import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
import {setImmediate as nextTurn} from 'node:timers/promises';
const url='https://chatgpt.com/c/observation-fixture',composerKey='chatgpt-goal-composer:8';
const original={schema:1,id:'original-arm',phase:'armed',url:'https://chatgpt.com/',config:{rules:'Keep scope',maxContinuations:3,maxMinutes:20},armedAt:100};
const data:Record<string,any>={[composerKey]:structuredClone(original),['chatgpt-goal:'+url]:{
 schema:1,id:'saved-goal',url,phase:'waiting',deadlineAt:100000,startedAt:100,continuations:1,
 goal:'Original objective',supplements:[{text:'Retain clarification',userId:'first'}],operation:null}};
let release!:()=>void,started!:()=>void,writeCount=0,journalCount=0,failRead=false;
const gate=new Promise<void>(resolve=>{release=resolve;}),entered=new Promise<void>(resolve=>{started=resolve;});
const ctx=createContext({URL,Date,console});
for(const file of ['goal-policy.js','goal-store.js'])runInContext(readFileSync('extension/'+file,'utf8'),ctx);
const store=ctx.ChatGPTGoalStore.create({storage:{get:async(key:string)=>{if(failRead)throw Error('Storage unavailable');return {[key]:structuredClone(data[key])};},
 set:async(value:any)=>{writeCount++;Object.assign(data,structuredClone(value));}},tabs:{},now:()=>1000,uuid:()=> 'new-arm',
 appendJournal:async()=>{journalCount++;started();await gate;return {ok:true};}});
const pausing=store.control({action:'pause',url,tabId:7});await entered;
const arming=store.composerArm({tabId:8,url:'https://chatgpt.com/',rules:'New scope',maxContinuations:4,maxMinutes:30});
let observed=false;
const observation=store.composerObserve({tabId:8}).then((record:any)=>{observed=true;assert.deepEqual(structuredClone(record),original);});
await nextTurn();
assert.equal(observed,true,'new-chat display must not wait behind another chat journal write');
assert.equal(writeCount,0,'display observation does not commit pending mutations');
assert.equal(journalCount,1,'display observation does not append or replay journal events');
assert.ok(store.diagnostics().pending>=2,'mutations remain serialized while display is responsive');
assert.deepEqual(data[composerKey],original,'display observation preserves exact persisted settings');
release();await pausing;await arming;await observation;
assert.equal(data[composerKey].id,'new-arm');
await assert.rejects(store.composerIntent({tabId:8,url:'https://chatgpt.com/',armId:'original-arm',eventAt:1000,text:'Stale input',baselineKey:''}),/изменилось/);
assert.equal(data[composerKey].id,'new-arm','stale displayed IDs cannot overwrite a newer arm');
assert.equal(data['chatgpt-goal:'+url].supplements[0].text,'Retain clarification');
assert.equal(data['chatgpt-goal:'+url].phase,'paused');
failRead=true;
await assert.rejects(store.composerObserve({tabId:8}),/Storage unavailable/,'storage failure must never be rendered as an empty Goal');
await assert.rejects(store.composerObserve({tabId:-1}),/Вкладка/);
console.log('New-chat display: one persisted read bypasses unrelated journal waits; writes, stale IDs, errors and saved clarifications stay protected.');
