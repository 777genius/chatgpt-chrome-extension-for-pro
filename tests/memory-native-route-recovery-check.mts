import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {installNativeMemoryRoutes} from '../scripts/memory-bridge-native.mts';

// A synthetic retained socket is the only browser transport. These regressions
// detect premature lease release, duplicate lifecycle effects and unknown resets.
async function fixture() {
 const server=createServer();let listener:(event:{data:string})=>void=()=>{};
 let next=0,url='chrome://chrome-urls/',present=true,restore=false,closeSuccess=true;
 let holdCensus=false,holdGc=false,held:number|undefined,throwClose=false;
 let notReadyReads=0,onNotReady=()=>{};
 const methods:string[]=[];
 const reply=(id:number,result:unknown)=>listener({data:JSON.stringify({id,result})});
 const socket={readyState:1,addEventListener(_type:string,fn:typeof listener){listener=fn;},send(raw:string){
  const v=JSON.parse(raw);methods.push(v.method);
  if(v.method==='Target.closeTarget'&&throwClose)throw Error('synthetic ambiguous send');
  let result:unknown={};
  if(v.method==='Target.createTarget')result={targetId:'owned-diagnostic'};
  else if(v.method==='Target.attachToTarget')result={sessionId:'owned-session'};
  else if(v.method==='Target.getTargets')result={targetInfos:present?[{targetId:'owned-diagnostic',type:'page',url}]:[]};
  else if(v.method==='Page.navigate')url=v.params.url+'/';
  else if(v.method==='Target.closeTarget'){result={success:closeSuccess};if(closeSuccess)present=false;}
  else if(v.method==='HeapProfiler.collectGarbage'&&holdGc){held=v.id;return;}
  else if(v.method==='Runtime.evaluate'){
   if(v.params.expression.includes('getTabDiscardsInfo')){
    if(holdCensus){held=v.id;return;}result={result:{value:[{url:'https://synthetic.invalid/',loading:'loaded',visibility:'hidden'}]}};
   }else if(notReadyReads>0){notReadyReads--;onNotReady();result={result:{value:{ok:false}}};}
   else result={result:{value:{ok:true,changed:restore}}};
  }
  queueMicrotask(()=>reply(v.id,result));
 }};
 const owner={server,socket,token:'synthetic',nextId:()=>++next};
 assert.equal(installNativeMemoryRoutes(owner).version,3);
 const handler=server.listeners('request')[0];
 assert.throws(()=>installNativeMemoryRoutes(owner),/native-routes-already-installed/);
 assert.equal(server.listeners('request')[0],handler,'repeat installation cannot reset a retained closure');
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 const address=server.address();assert(address&&typeof address!=='string');
 const request=async(path:string,body:unknown={})=>{const response=await fetch(`http://127.0.0.1:${address.port}${path}`,{method:'POST',headers:{Authorization:'Bearer synthetic'},body:JSON.stringify(body)});return await response.json() as any;};
 const begin=async()=>{const response=await request('/native/begin');assert(response.result?.lease);return {lease:response.result.lease,target:'owned-diagnostic',session:'owned-session',restore};};
 return {request,begin,methods,reply,set notReadyReads(v:number){notReadyReads=v;},set onNotReady(v:()=>void){onNotReady=v;},get held(){return held;},set holdCensus(v:boolean){holdCensus=v;},set holdGc(v:boolean){holdGc=v;},set present(v:boolean){present=v;},set restore(v:boolean){restore=v;},set closeSuccess(v:boolean){closeSuccess=v;},set throwClose(v:boolean){throwClose=v;},set url(v:string){url=v;},close:()=>new Promise<void>(resolve=>server.close(()=>resolve()))};
}
{
 const f=await fixture();try{
  const proof=await f.begin();f.closeSuccess=false;
  assert.equal((await f.request('/native/end',proof)).error.code,'native-close-not-confirmed');
  assert.equal((await f.request('/native/status')).result.leaseActive,true);
  assert(!f.methods.includes('Target.detachFromTarget'),'a failed close must retain the session for recovery');
  const count=f.methods.length;
  assert.equal((await f.request('/native/recover',{...proof,session:'foreign'})).error.code,'native-recovery-proof-mismatch');
  assert.equal(f.methods.length,count,'incorrect ownership proof has no browser effects');
  f.closeSuccess=true;assert.equal((await f.request('/native/recover',proof)).result.restored,true);
  assert.equal((await f.request('/native/status')).result.leaseActive,false);
 }finally{await f.close();}
}
for(const restore of [false,true]){
 const f=await fixture();try{
  f.restore=restore;const proof=await f.begin();f.present=false;const count=f.methods.length;
  const result=await f.request('/native/recover',proof);
  if(restore){assert.equal(result.error.code,'native-owned-target-missing');assert.equal((await f.request('/native/status')).result.leaseActive,true);}
  else{assert.equal(result.result.restored,true);assert.equal((await f.request('/native/status')).result.leaseActive,false);}
  assert.deepEqual(f.methods.slice(count),['Target.getTargets'],'missing diagnostic never creates another privileged page');
 }finally{await f.close();}
}
{
 const f=await fixture();try{
  const proof=await f.begin();f.holdCensus=true;
  const reading=f.request('/native/census',proof);
  while(f.held===undefined)await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await f.request('/native/recover',proof)).error.code,'native-census-busy');
  assert.equal((await reading).error.code,'native-observation-timeout');
  assert.equal((await f.request('/native/status')).result.pendingCount,1,'timeout does not erase an outstanding transport operation');
  assert.equal((await f.request('/native/recover',proof)).error.code,'native-cleanup-outcome-unresolved');
  f.reply(f.held!,{result:{value:[]}});
  assert.equal((await f.request('/native/recover',proof)).result.restored,true,'late read acknowledgement permits exact owned cleanup');
 }finally{await f.close();}
}
{
 const f=await fixture();try{
  const proof=await f.begin();f.throwClose=true;
  assert.equal((await f.request('/native/end',proof)).error.code,'existing-browser-socket-send-failed');
  f.throwClose=false;const count=f.methods.length;
  assert.equal((await f.request('/native/recover',proof)).error.code,'native-cleanup-outcome-unresolved');
  assert.equal(f.methods.length,count,'ambiguous mutation never retries or clears ownership');
  assert.equal((await f.request('/native/status')).result.leaseActive,true);
 }finally{await f.close();}
}
// Control the platform clock only in this isolated test process. Production
// keeps its real monotonic wall deadline; no test-only runtime option exists.
{
 const descriptor=Object.getOwnPropertyDescriptor(performance,'now');let clock=0;
 Object.defineProperty(performance,'now',{configurable:true,value:()=>clock});
 try{
  const late=await fixture();try{
   late.notReadyReads=22;late.onNotReady=()=>{clock+=1100;};
   const proof=await late.begin();
   assert.equal(late.methods.filter(method=>method==='Runtime.evaluate').length,24,'readiness can survive more than the former twenty positive not-ready replies');
   assert.equal((await late.request('/native/end',proof)).result.restored,true);
  }finally{await late.close();}
  clock=0;const never=await fixture();try{
   never.notReadyReads=Infinity;never.onNotReady=()=>{clock+=5000;};
   assert.equal((await never.request('/native/begin')).error.code,'native-page-not-ready');
   assert.equal(clock,30000,'a permanently unavailable own diagnostic stops at its monotonic deadline');
   assert.equal(never.methods.filter(method=>method==='Runtime.evaluate').length,6,'the deadline bounds polling rather than an arbitrary retry count');
   const status=(await never.request('/native/status')).result;
   assert.equal(status.version,3);assert.equal(status.leaseActive,false);assert.equal(status.pendingCount,0);assert.equal(status.unknownMutationCount,0);
  }finally{await never.close();}
 }finally{if(descriptor)Object.defineProperty(performance,'now',descriptor);else delete (performance as unknown as {now?:unknown}).now;}
}
console.log('Native relay recovery: exact ownership, pending acknowledgements, ambiguous sends and absent target restoration fences passed.');

 // Accelerate only the synthetic 60 s GC timer, leaving production deadlines intact.
{
 const f=await fixture(),original=globalThis.setTimeout;
 try{
  f.holdGc=true;let observedTimeout=false;
  globalThis.setTimeout=((callback:Parameters<typeof setTimeout>[0],delay?:number,...args:any[])=>{
   if(delay===60000){observedTimeout=true;return original(callback,1,...args);}
   return original(callback,delay,...args);
  }) as typeof setTimeout;
  const gc=await f.request('/memory-gc',{method:'HeapProfiler.collectGarbage',sessionId:'synthetic-isolate'});
  assert.equal(observedTimeout,true);assert.equal(gc.error.code,'native-observation-timeout');
  const status=(await f.request('/native/status')).result;
  assert.equal(status.pendingCount,1);assert.equal(status.unknownMutationCount,0);
  assert.equal((await f.request('/native/begin')).error.code,'native-cleanup-outcome-unresolved');
  f.reply(f.held!,{});const proof=await f.begin();
  assert.equal((await f.request('/native/end',proof)).result.restored,true);
 }finally{globalThis.setTimeout=original;await f.close();}
}
