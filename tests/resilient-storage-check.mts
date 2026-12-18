import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';

const IO_ERROR='IO error: /x/040152.ldb: Unable to create writable file (ChromeMethodBFE: 9::NewWritableFile::8)';
const load=(chrome:unknown,extra:Record<string,unknown>={})=>{
  const context=createContext({chrome,...extra,console:extra.console||{warn(){},info(){},error(){}},structuredClone,Object,Date,JSON,Promise,Symbol,Proxy,Reflect});
  runInContext(readFileSync('extension/resilient-storage.js','utf8'),context);
  return context as any;
};
const {ChatGPTStorage:lib}=load(undefined);
assert.equal(lib.status(),null,'without chrome.storage nothing is installed');

function fakePrimary(initial:Record<string,unknown>={}) {
  const data:Record<string,any>={...initial};
  const area:any={data,broken:false,
    async get(keys:any){
      if(keys===null)return structuredClone(data);
      const list=typeof keys==='string'?[keys]:Array.isArray(keys)?keys:Object.keys(keys);
      const out:Record<string,any>={};
      for(const key of list)if(Object.hasOwn(data,key))out[key]=structuredClone(data[key]);
      if(keys&&typeof keys==='object'&&!Array.isArray(keys))for(const [key,value] of Object.entries(keys))if(!Object.hasOwn(out,key))out[key]=value;
      return out;
    },
    async set(items:any){if(area.broken)throw new Error(IO_ERROR);Object.assign(data,structuredClone(items));},
    async remove(keys:any){if(area.broken)throw new Error(IO_ERROR);for(const key of [].concat(keys))delete data[key];},
    onChanged:{addListener(){}}};
  return area;
}
function fakeOverlay() {
  const rows=new Map<string,any>();
  return {rows,broken:false,
    async entries(){return new Map(rows);},
    async lookup(keys:string[]){return new Map(keys.filter(key=>rows.has(key)).map(key=>[key,rows.get(key)]));},
    async commit(items:[string,any][]){if(this.broken)throw new Error('overlay down');for(const [key,record] of items)rows.set(key,structuredClone(record));},
    async clear(revisions:Map<string,unknown>){for(const [key,rev] of revisions)if(rows.get(key)?.rev===rev)rows.delete(key);},
    async hasRecords(){if(this.unreadable)throw new Error('overlay unreadable');return rows.size>0;},
    unreadable:false};
}
const sharedLock=()=>{let tail:Promise<unknown>=Promise.resolve();return (fn:()=>Promise<unknown>)=>{const run=tail.then(fn);tail=run.catch(()=>{});return run;};};
const make=(primary:any,overlay:any,lock?:any)=>lib.create({primary,overlay,probeIntervalMs:0,...(lock?{lock}:{})});

{
 const area=fakePrimary();area.broken=true;const warnings:any[][]=[],infos:any[][]=[];
 // Startup only reads the existing overlay cursor before the failed primary
 // probe. Exercise the installed callback, rather than duplicating its wording.
 const indexedDB={open(){const request:any={};queueMicrotask(()=>{request.result={transaction(){
  const tx:any={objectStore(){return {openKeyCursor(){const cursor:any={};queueMicrotask(()=>{
   cursor.onsuccess({target:{result:{key:'saved-goal'}}});queueMicrotask(()=>tx.oncomplete());
  });return cursor;}};}};return tx;}};request.onsuccess();});return request;}};
 const chrome:any={storage:{local:area}};
 const installed=load(chrome,{indexedDB,console:{warn:(...args:any[])=>warnings.push(args),info:(...args:any[])=>infos.push(args),error(){}},
  navigator:{locks:{request:(_name:string,fn:()=>unknown)=>fn()}}}).ChatGPTStorage;
 await installed.recover();
 assert.match(infos[0][0],/overlay holds pending records/);
 assert.doesNotMatch(infos[0][0],/rejects writes|write failed/);
 assert.ok(warnings.every(args=>!args[0].includes('holds pending records')),'pending records alone are informational');
 assert.ok(warnings.some(args=>/recovery failed at primary-probe/.test(args[0])&&/IO error/.test(args[1])));
}

// Existing overlay records describe pending recovery, not a newly failed
// primary write. Failed recovery retains its actual phase/error for diagnostics.
{
 const primary=fakePrimary(),overlay=fakeOverlay(),states:any[]=[];
 overlay.rows.set('goal',{value:{phase:'waiting'},rev:'saved'});
 const store=lib.create({primary,overlay,onStateChange:(state:any)=>states.push(state)});
 assert.deepEqual(await store.get('goal'),{goal:{phase:'waiting'}});
 assert.equal(states[0].reason,'IndexedDB overlay holds records not yet copied back');
 assert.equal(states[0].recoveryError,'');assert.equal(states[0].recoveryStage,'');
 assert.equal(store.status().degraded,false);assert.equal(overlay.rows.size,0);
}
{
 const primary=fakePrimary(),overlay=fakeOverlay(),states:any[]=[];
 overlay.rows.set('goal',{value:{phase:'waiting'},rev:'saved'});primary.broken=true;
 const store=lib.create({primary,overlay,onStateChange:(state:any)=>states.push(state)});
 assert.deepEqual(await store.get('goal'),{goal:{phase:'waiting'}});
 assert.equal(store.status().recoveryStage,'primary-probe');assert.match(store.status().recoveryError,/IO error/);
 assert.equal(states.at(-1).recoveryError,store.status().recoveryError,'actual recovery failure is emitted');
 primary.broken=false;assert.equal(await store.recover(),true);
 assert.equal(store.status().recoveryError,'');assert.equal(store.status().recoveryStage,'');
}
{
 const primary=fakePrimary(),overlay=fakeOverlay();
 for(let i=0;i<101;i++)overlay.rows.set('saved-'+i,{value:i,rev:'saved-'+i});
 overlay.rows.set('deleted',{deleted:true,rev:'deleted'});
 const saved=structuredClone(overlay.rows),realSet=primary.set;let writes=0;
 primary.set=async(items:any)=>{if(++writes===3)throw new Error('IO error: copy-back '+ 'x'.repeat(1000));return realSet(items);};
 const store=make(primary,overlay);assert.deepEqual(await store.get('saved-100'),{'saved-100':100});
 assert.equal(store.status().degraded,true);assert.equal(store.status().recoveryStage,'copy-back');
 assert.match(store.status().recoveryError,/IO error: copy-back/);assert.ok(store.status().recoveryError.length<=500);
 assert.deepEqual(overlay.rows,saved,'partial copy-back retains the complete overlay including tombstones/revisions');
 primary.set=realSet;assert.equal(await store.recover(),true);assert.equal(overlay.rows.size,0);
 assert.equal(store.status().recoveryError,'');assert.equal(store.status().recoveryStage,'');
}

// A startup read cannot present an unknown overlay as an empty Goal store.
// Otherwise Start can prepare a replacement before its journal write makes
// the overlay readable and copies the existing Goal back to the primary.
{
  const url='https://chatgpt.com/c/preserved-overlay-goal',goalKey='chatgpt-goal:'+url,composerKey='chatgpt-goal-composer:7';
  const original={schema:1,id:'original-overlay-goal',url,originUrl:url,goal:'Keep the saved objective',phase:'waiting',operation:null,
    deadlineAt:Date.now()+600000,maxContinuations:30,maxMinutes:1440,continuations:4,supplements:[{userText:'Keep the saved clarification'}]};
  const composer={id:original.id,phase:'bound',url,binding:{url}};
  const primary=fakePrimary(),overlay=fakeOverlay();
  overlay.rows.set(goalKey,{value:original,rev:'saved-goal'});overlay.rows.set(composerKey,{value:composer,rev:'saved-binding'});
  overlay.unreadable=true;
  const saved=structuredClone(overlay.rows),storage=make(primary,overlay);let journals=0,dispatches=0;
  const context=createContext({URL,Date});
  for(const file of ['goal-policy','goal-store'])runInContext(readFileSync('extension/'+file+'.js','utf8'),context);
  const goals=context.ChatGPTGoalStore.create({storage,now:()=>Date.now(),uuid:()=> 'replacement-goal',
    tabs:{sendMessage:async()=>{dispatches++;return {ok:true};}},appendJournal:async()=>{
      journals++;overlay.unreadable=false;await storage.set({'synthetic-journal-event':{kind:'goal.started'}});return {ok:true};
    }});
  await assert.rejects(()=>goals.start({url,tabId:7,goal:'Replacement based on an empty read',maxContinuations:30,maxMinutes:1440}),{code:'STORAGE_OVERLAY_UNREADABLE'});
  assert.equal(journals,0,'an unknown Goal read cannot reach the journal write that would unblock stale preparation');
  assert.equal(dispatches,0);assert.deepEqual(primary.data,{});assert.deepEqual(overlay.rows,saved,'the existing objective and binding are untouched');
  overlay.unreadable=false;
  assert.deepEqual(structuredClone(await goals.get(url)),original,'a later read sees the saved Goal once its overlay is readable');
  assert.deepEqual(await goals.composerGet({tabId:7}),composer);
  await assert.rejects(()=>goals.start({url,tabId:7,goal:'Another replacement',maxContinuations:30,maxMinutes:1440}),/уже запущена цель/);
  assert.equal(journals,0);assert.equal(dispatches,0);assert.deepEqual(primary.data,{},'recovered reads never copy back or create records');
  assert.deepEqual(overlay.rows,saved);
}
{
  const goalKey='chatgpt-goal:https://chatgpt.com/c/unknown-overlay-goal',intentKey='chatgpt-goal-composer:8';
  const goal={id:'saved-goal',phase:'waiting',goal:'Preserve this objective'},intent={id:'saved-arm',phase:'intent',intent:{text:'Already sent objective'}};
  const primary=fakePrimary({[goalKey]:{id:'stale-primary-goal'}}),overlay=fakeOverlay();
  overlay.rows.set(goalKey,{value:goal,rev:'goal-revision'});overlay.rows.set(intentKey,{value:intent,rev:'intent-revision'});overlay.unreadable=true;
  let writes=0,removes=0;const primarySet=primary.set,primaryRemove=primary.remove;
  primary.set=async(values:any)=>{writes++;return primarySet(values);};primary.remove=async(keys:any)=>{removes++;return primaryRemove(keys);};
  const store=make(primary,overlay),saved=structuredClone(overlay.rows);
  for(const keys of [[goalKey,intentKey],{[goalKey]:null},null])
    await assert.rejects(()=>store.get(keys),{code:'STORAGE_OVERLAY_UNREADABLE'},'unknown reads cannot return stale data or caller defaults');
  assert.equal(store.status().unknown,true);assert.equal(writes,0);assert.equal(removes,0);assert.deepEqual(overlay.rows,saved);
  overlay.unreadable=false;
  assert.deepEqual(await store.get([goalKey,intentKey]),{[goalKey]:goal,[intentKey]:intent});
  assert.equal(store.status().unknown,false);assert.equal(store.status().degraded,true,'known overlay records remain pending without read-induced copy-back');
  assert.equal(writes,0);assert.equal(removes,0);assert.deepEqual(overlay.rows,saved);assert.equal(primary.data[goalKey].id,'stale-primary-goal');
}

// A transient synchronous open failure must not poison the cached connection.
// Until the overlay can be inspected, preserve the existing write fence.
{
  let opens=0;
  const indexedDB={open(){
    if(++opens===1)throw new Error('Synthetic IndexedDB temporarily unavailable');
    const request:any={result:{transaction(){
      const tx:any={objectStore:()=>({openKeyCursor(){
        const cursor:any={};
        queueMicrotask(()=>{cursor.onsuccess({target:{result:null}});tx.oncomplete();});
        return cursor;
      }})};
      return tx;
    }}};
    queueMicrotask(()=>request.onsuccess());
    return request;
  }};
  const primary=fakePrimary({intent:'previous operation'});
  const overlay=lib.createIndexedDbOverlay({indexedDB}),store=make(primary,overlay);
  assert.deepEqual(await store.get('intent'),{intent:'previous operation'});
  assert.equal(opens,2,'a read retries IndexedDB.open after its synchronous startup failure');
  assert.equal(store.status().unknown,false,'the read completes only once the overlay is known');
  await store.set({intent:'new persisted operation'});
  assert.equal(opens,2,'the recovered connection is reused by the next write');
  assert.equal(store.status().unknown,false);
  assert.deepEqual(await store.get('intent'),{intent:'new persisted operation'});
}

assert.equal(lib.isStorageFault(new Error(IO_ERROR)),true,'the sticky LevelDB failure is classified');
assert.equal(lib.isStorageFault(new Error('QUOTA_BYTES quota exceeded')),false,'quota and argument errors are not storage faults');
assert.equal(lib.isStorageFault(new Error('No SW')),false,'worker lifecycle errors must not redirect writes into the disk-fault overlay');
{
  const primary=fakePrimary(),overlay=fakeOverlay(),store=make(primary,overlay);
  await store.set({a:1});
  assert.deepEqual(await store.get('a'),{a:1});
  assert.equal(overlay.rows.size,0,'a healthy store never touches the overlay');
}
{
  const primary=fakePrimary({old:1,gone:2}),overlay=fakeOverlay(),store=make(primary,overlay);
  primary.broken=true;
  await store.set({journal:{seq:5},old:9});
  await store.remove(['gone']);
  assert.equal(store.status().degraded,true);
  assert.deepEqual(await store.get(['journal','old','gone']),{journal:{seq:5},old:9},'reads merge overlay writes and deletes over the primary store');
  assert.deepEqual(await store.get({gone:'default',missing:7}),{gone:'default',missing:7},'a deleted key falls back to its default');
  assert.deepEqual(await store.get(null),{journal:{seq:5},old:9});
  assert.equal(primary.data.old,1,'the primary store is untouched while degraded');
}
{
  const primary=fakePrimary(),overlay=fakeOverlay(),store=make(primary,overlay);
  primary.set=async()=>{throw new Error('QUOTA_BYTES quota exceeded');};
  await assert.rejects(store.set({a:1}),/QUOTA_BYTES/,'non-fault errors keep their original behavior');
  assert.equal(store.status().degraded,false);
  assert.equal(overlay.rows.size,0);
}
{
  const primary=fakePrimary(),overlay=fakeOverlay(),store=make(primary,overlay);
  primary.broken=true;overlay.broken=true;
  await assert.rejects(store.set({a:1}),/IO error/,'when the overlay fails too the original error rejects, so automatic sends stay blocked');
  assert.equal(store.status().degraded,false);
  const bare=fakePrimary();bare.broken=true;
  await assert.rejects(make(bare,null).set({a:1}),/IO error/,'no overlay available behaves like plain chrome.storage.local');
}
{
  const primary=fakePrimary({gone:1,keep:1}),overlay=fakeOverlay(),store=make(primary,overlay);
  primary.broken=true;
  await store.set({keep:2,fresh:3});
  await store.remove('gone');
  primary.broken=false;
  await store.set({later:4});
  assert.equal(store.status().degraded,false,'the next write probes the primary store and recovers');
  assert.equal(overlay.rows.size,0,'the overlay is cleared after the copy-back');
  assert.deepEqual(primary.data,{keep:2,fresh:3,later:4},'copy-back applies sets and deletes before the new write');
}
{
  const primary=fakePrimary(),overlay=fakeOverlay(),store=make(primary,overlay);
  primary.broken=true;
  await store.set({a:1});
  primary.broken=false;
  const realSet=primary.set;let writes=0;
  primary.set=async(items:any)=>{writes++;if(writes===2)throw new Error(IO_ERROR);return realSet(items);};
  await store.set({b:2});
  assert.equal(store.status().degraded,true,'a failed copy-back keeps the overlay authoritative');
  assert.deepEqual(await store.get(['a','b']),{a:1,b:2});
}
{
  const primary=fakePrimary({x:1}),overlay=fakeOverlay();
  overlay.rows.set('x',{value:5});
  primary.broken=true;
  const store=make(primary,overlay);
  assert.deepEqual(await store.get('x'),{x:5},'leftover overlay data wins over the stale primary value after a restart');
  assert.equal(store.status().degraded,true);
  primary.broken=false;
  await store.recover();
  assert.equal(store.status().degraded,false);
  assert.deepEqual(primary.data,{x:5});
}
{
  const primary=fakePrimary(),overlay=fakeOverlay(),store=make(primary,overlay);
  primary.broken=true;
  await Promise.all(Array.from({length:20},(_,index)=>store.set({counter:index})));
  assert.deepEqual(await store.get('counter'),{counter:19},'concurrent writes during a fault keep submission order');
}
// Several contexts (service worker, popup) each own a wrapper over the same stores.
{
  // A successful older read and a delayed/missing broadcast do not establish
  // that the primary still contains the latest durable Goal or journal state.
  const key='chatgpt-goal:https://chatgpt.com/c/shared-read';
  const primary=fakePrimary({[key]:{id:'existing',phase:'waiting'}}),overlay=fakeOverlay(),lock=sharedLock();
  const popup=make(primary,overlay,lock),worker=make(primary,overlay,lock);
  assert.deepEqual(await popup.get(key),{[key]:{id:'existing',phase:'waiting'}});
  primary.broken=true;
  await worker.set({[key]:{id:'existing',phase:'paused'},intent:'pending'});
  await worker.remove('obsolete');
  assert.equal(popup.status().degraded,false,'this reader has not received a broadcast');
  assert.deepEqual(await popup.get([key,'intent']),{[key]:{id:'existing',phase:'paused'},intent:'pending'});
  const saved=structuredClone(overlay.rows);
  primary.broken=false;
  assert.deepEqual(await popup.get(key),{[key]:{id:'existing',phase:'paused'}});
  assert.deepEqual(overlay.rows,saved,'read observation does not copy back');
  await worker.recover();
  assert.equal(popup.status().degraded,true,'the reader still remembers the old overlay');
  assert.deepEqual(await popup.get(key),{[key]:{id:'existing',phase:'paused'}});
  assert.equal(popup.status().degraded,false);
  overlay.unreadable=true;
  await assert.rejects(()=>popup.get(key),{code:'STORAGE_OVERLAY_UNREADABLE'},'a previously healthy context must not hide a later unknown overlay');
  overlay.unreadable=false;
  assert.deepEqual(await popup.get(key),{[key]:{id:'existing',phase:'paused'}});
}
{
  // A context that never heard about the overlay must not write past it and be overwritten by the copy-back.
  const primary=fakePrimary(),overlay=fakeOverlay(),lock=sharedLock();
  const popup=make(primary,overlay,lock),worker=make(primary,overlay,lock);
  primary.broken=true;
  await worker.set({k:1});
  primary.broken=false;
  await popup.set({k:2});
  assert.equal(primary.data.k,2,'a stale-healthy context drains the overlay before writing, so older records never overwrite newer ones');
  assert.equal(overlay.rows.size,0);
}
{
  // Concurrent copy-back from two contexts and a write that lands meanwhile: nothing is lost or rolled back.
  const primary=fakePrimary(),overlay=fakeOverlay(),lock=sharedLock();
  const worker=make(primary,overlay,lock);
  primary.broken=true;
  await worker.set({meta:{sequence:149},intent:'op-1'});
  primary.broken=false;
  const popup=make(primary,overlay,lock);
  await Promise.all([popup.recover(),worker.set({intent:'op-2 persisted before click'}),worker.set({meta:{sequence:150}}),popup.recover()]);
  assert.deepEqual(await worker.get(['meta','intent']),{meta:{sequence:150},intent:'op-2 persisted before click'});
  assert.deepEqual(await popup.get(['meta','intent']),{meta:{sequence:150},intent:'op-2 persisted before click'});
  assert.equal(overlay.rows.size,0);
}
{
  // Even if a record were changed by a context outside the lock, a record that changed after the copy-back snapshot is kept, never cleared.
  const primary=fakePrimary(),overlay=fakeOverlay(),store=make(primary,overlay);
  primary.broken=true;
  await store.set({k:'old'});
  primary.broken=false;
  const realSet=primary.set;
  primary.set=async(items:any)=>{await realSet(items);if(Object.hasOwn(items,'k'))overlay.rows.set('k',{value:'newer',rev:'other-context'});};
  assert.equal(await store.recover(),false,'a changed record keeps the store degraded');
  assert.equal(store.status().degraded,true);
  primary.set=realSet;
  assert.equal(await store.recover(),true);
  assert.equal(primary.data.k,'newer','the newer record is copied on the next pass');
}
{
  // An overlay that cannot be read is unknown, not empty: writes are refused rather than risk being overtaken.
  const primary=fakePrimary({a:1}),overlay=fakeOverlay();
  overlay.unreadable=true;
  const store=make(primary,overlay);
  await assert.rejects(store.set({a:2}),/overlay unreadable/);
  assert.equal(primary.data.a,1,'the primary store is untouched while the overlay state is unknown');
  await assert.rejects(()=>store.get('a'),{code:'STORAGE_OVERLAY_UNREADABLE'},'unknown overlay reads cannot return an older primary value');
  overlay.unreadable=false;
  await store.set({a:3});
  assert.equal(primary.data.a,3,'writes resume as soon as the overlay is readable again');
}
{
  // A failed install (non-configurable storage.local) must never break service worker start.
  const chrome:any={storage:Object.freeze({local:fakePrimary()})};
  const {ChatGPTStorage:failed}=load(chrome);
  assert.equal(failed.status(),null);
}
{
  // Deterministic version of the rollback race: the popup's copy-back has taken its snapshot and is
  // about to write it when the worker persists a newer record. Without the Web Lock the stale snapshot lands last.
  const scenario=async(lock:any)=>{
    const primary=fakePrimary(),overlay=fakeOverlay(),worker=make(primary,overlay,lock);
    primary.broken=true;
    await worker.set({meta:{sequence:149},intent:'op-1'});
    primary.broken=false;
    let release!:()=>void,reached!:()=>void,gated=false;
    const gate=new Promise<void>(resolve=>{release=resolve;}),atGate=new Promise<void>(resolve=>{reached=resolve;});
    const realSet=primary.set;
    primary.set=async(items:any)=>{if(Object.hasOwn(items,'intent')&&!gated){gated=true;reached();await gate;}return realSet(items);};
    const popup=make(primary,overlay,lock);
    await atGate;
    const newer=worker.set({intent:'op-2 persisted before click'});
    await new Promise(resolve=>setTimeout(resolve,25));
    release();
    await newer;await popup.recover();
    return {primary,overlay};
  };
  const shared=await scenario(sharedLock());
  assert.equal(shared.primary.data.intent,'op-2 persisted before click','a newer record is never rolled back by another context\'s copy-back');
  assert.equal(shared.overlay.rows.size,0);
  const {ChatGPTStorage:withLocks}=load(undefined,{navigator:globalThis.navigator});
  assert.ok(globalThis.navigator?.locks,'Node provides navigator.locks');
  const realLocks=await (async()=>{
    const primary=fakePrimary(),overlay=fakeOverlay(),make2=()=>withLocks.create({primary,overlay,probeIntervalMs:0});
    const worker=make2();primary.broken=true;
    await worker.set({meta:{sequence:149},intent:'op-1'});primary.broken=false;
    let release!:()=>void,reached!:()=>void,gated=false;
    const gate=new Promise<void>(resolve=>{release=resolve;}),atGate=new Promise<void>(resolve=>{reached=resolve;});
    const realSet=primary.set;
    primary.set=async(items:any)=>{if(Object.hasOwn(items,'intent')&&!gated){gated=true;reached();await gate;}return realSet(items);};
    const popup=make2();await atGate;
    const newer=worker.set({intent:'op-2'});await new Promise(resolve=>setTimeout(resolve,25));release();await newer;await popup.recover();
    return primary.data.intent;
  })();
  assert.equal(realLocks,'op-2','the default navigator.locks lock serializes the two wrappers as well');
}
console.log('Resilient storage: fault classification, overlay writes/deletes, merged reads, copy-back and fail-closed fences passed.');

{
  const area=fakePrimary({seed:1});
  const chrome:any={storage:{local:area}};
  const {ChatGPTStorage:installed}=load(chrome);
  const decorated=chrome.storage.local;
  assert.notEqual(decorated,area,'chrome.storage.local is decorated in place');
  assert.equal(decorated.onChanged,area.onChanged,'members other than get/set/remove are delegated');
  await decorated.set({a:1});
  assert.deepEqual(await decorated.get('a'),{a:1});
  assert.equal(installed.install(),installed.install(),'installing twice returns one store and never double-wraps');
  assert.equal(chrome.storage.local,decorated);
  area.broken=true;
  await assert.rejects(decorated.set({b:2}),/IO error/,'without an overlay (no IndexedDB) a storage fault still rejects');
}
console.log('Resilient storage install: in-place decoration, delegation and idempotence passed.');
