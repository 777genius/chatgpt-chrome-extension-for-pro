import {randomUUID,timingSafeEqual} from 'node:crypto';
import type {Server,IncomingMessage,ServerResponse} from 'node:http';
interface Socket {readyState:number;send(value:string):void;addEventListener(type:string,listener:(event:any)=>void):void}
export interface NativeDiagnosticLease {id:string;target?:string;session?:string;restore:boolean}
interface Owner {server:Server;socket:Socket;token:string;nextId:()=>number}
const toggle=(enable:boolean)=>`(()=>{if(location.href!=='chrome://chrome-urls/')return {ok:false};const root=document.querySelector('chrome-urls-app')?.shadowRoot;const buttons=[...root?.querySelectorAll('cr-button')||[]];const wanted=${JSON.stringify(enable?'Enable internal debugging pages':'Disable internal debugging pages')};const opposite=${JSON.stringify(enable?'Disable internal debugging pages':'Enable internal debugging pages')};const button=buttons.find(e=>e.textContent.trim()===wanted);if(button){button.click();return {ok:true,changed:true};}return {ok:buttons.some(e=>e.textContent.trim()===opposite),changed:false};})()`;
export const NATIVE_CENSUS=`(async()=>{if(location.href!=='chrome://discards/')throw Error('Wrong native diagnostic page');const [api,states,types]=await Promise.all([import('chrome://discards/discards.js'),import('chrome://discards/lifecycle_unit_state.mojom-webui.js'),import('chrome://discards/discards.mojom-webui.js')]);if(typeof api.getOrCreateDetailsProvider!=='function'||!Number.isInteger(states.LifecycleUnitLoadingState?.UNLOADED)||!Number.isInteger(types.LifecycleUnitVisibility?.HIDDEN))throw Error('Unknown native metadata schema');const result=await api.getOrCreateDetailsProvider().getTabDiscardsInfo();if(!Array.isArray(result.infos))throw Error('Missing native tab census');return result.infos.map(row=>({url:row.tabUrl,loading:row.loadingState===states.LifecycleUnitLoadingState.UNLOADED?'unloaded':row.loadingState===states.LifecycleUnitLoadingState.LOADED?'loaded':'unknown',visibility:row.visibility===types.LifecycleUnitVisibility.HIDDEN?'hidden':'visible'}));})()`;
// These routes extend only the agent-owned local relay. They retain its existing
// Chrome socket; no new browser debugging connection or extension access occurs.
export function installNativeMemoryRoutes(owner:Owner) {
 const {server,socket,token,nextId}=owner;
 const installation=Symbol.for('chatgpt-memory-native-routes-v3');
 if(Object.prototype.hasOwnProperty.call(server,installation))throw Error('native-routes-already-installed');
 const previous=server.listeners('request');
 let lease:NativeDiagnosticLease|null=null;
 let lifecycleBusy=false;
 // A timed-out mutation is never made safe merely by waiting or reading a heap.
 const unknownMutations=new Set<number>();
 const pending=new Map<number,{resolve:(value:any)=>void;reject:(error:Error)=>void;timer:ReturnType<typeof setTimeout>}>();
 socket.addEventListener('message',event=>{let value;try{value=JSON.parse(String(event.data));}catch{return;}const item=pending.get(value.id);if(!item)return;pending.delete(value.id);clearTimeout(item.timer);value.error?item.reject(Error('native-cdp-command-failed')):item.resolve(value.result);});
 const call=(method:string,params:Record<string,unknown>={},sessionId?:string,timeout=5000):Promise<any>=>new Promise((resolve,reject)=>{
  if(socket.readyState!==1){reject(Error('existing-browser-socket-unavailable'));return;}
  const id=nextId(),timer=setTimeout(()=>{if(!['Target.getTargets','Runtime.evaluate','HeapProfiler.collectGarbage'].includes(method)||params.awaitPromise===true&&String(params.expression).includes('button.click()'))unknownMutations.add(id);reject(Error('native-observation-timeout'));},timeout);
  pending.set(id,{resolve,reject,timer});try{socket.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})}));}catch{pending.delete(id);clearTimeout(timer);unknownMutations.add(id);reject(Error('existing-browser-socket-send-failed'));}
 });
 const evaluate=async(expression:string,timeout=5000)=>{const result=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true},lease?.session,timeout);if(result.exceptionDetails){if(expression.includes('button.click()'))unknownMutations.add(-1);throw Error('native-metadata-unavailable');}return result.result?.value;};
 const nativeOwner=async()=>{
  if(!lease?.target)throw Error('native-lease-not-ready');
  const tabs=await call('Target.getTargets');const target=tabs.targetInfos?.find((item:any)=>item.targetId===lease?.target);
  if(!target||!/^chrome:\/\/(chrome-urls|discards|debug-webuis-disabled)(\/|\?|$)/.test(target.url))throw Error('owned-native-page-changed');
 };
 const navigate=async(url:string)=>{await nativeOwner();await call('Page.navigate',{url},lease?.session);};
 const ready=async(expression:string)=>{
  const deadline=performance.now()+30000;
  while(performance.now()<deadline){
   // Retry only acknowledged not-ready observations. An unknown RPC or toggle
   // aborts immediately and retains the existing pending/mutation fences.
   const value=await evaluate(expression,Math.max(1,Math.min(5000,Math.floor(deadline-performance.now()))));
   if(value?.ok===true)return value;
   if(value?.ok!==false)throw Error('native-metadata-unavailable');
   const remaining=deadline-performance.now();if(remaining<=0)break;
   await new Promise(resolve=>setTimeout(resolve,Math.min(100,remaining)));
  }
  throw Error('native-page-not-ready');
 };
 const finish=async()=>{
  if(!lease)return;
  if(pending.size||unknownMutations.size)throw Error('native-cleanup-outcome-unresolved');
  const tabs=await call('Target.getTargets');
  if(!Array.isArray(tabs.targetInfos))throw Error('native-target-census-unavailable');
  if(!tabs.targetInfos.some((item:any)=>item.targetId===lease?.target)){
   if(!lease.target||lease.restore)throw Error('native-owned-target-missing');
   lease=null;return;
  }
  await nativeOwner();
  if(lease.restore){await navigate('chrome://chrome-urls');await ready(toggle(false));await ready(`(()=>({ok:[...document.querySelector('chrome-urls-app')?.shadowRoot?.querySelectorAll('cr-button')||[]].some(e=>e.textContent.trim()==='Enable internal debugging pages')}))()`);lease.restore=false;}
  // Keep the attached session until close is acknowledged, so a refused close
  // remains recoverable. Closing the target also disposes its attachment.
  await nativeOwner();const closed=await call('Target.closeTarget',{targetId:lease.target});
  if(closed?.success!==true)throw Error('native-close-not-confirmed');lease=null;
 };
 const handler=async(req:IncomingMessage,res:ServerResponse)=>{
  if(!['/native/status','/native/begin','/native/census','/native/end','/native/recover','/memory-gc'].includes(req.url||'')){for(const prior of previous)prior.call(server,req,res);return;}
  const auth=String(req.headers.authorization||''),expected=`Bearer ${token}`;
  if(req.method!=='POST'||Buffer.byteLength(auth)!==Buffer.byteLength(expected)||!timingSafeEqual(Buffer.from(auth),Buffer.from(expected))){res.writeHead(403);res.end();return;}
  try {
   let body='';for await(const chunk of req){body+=chunk;if(body.length>16000)throw Error('native-request-too-large');}const payload=body?JSON.parse(body):{};
   let result:any;
   const ownsLifecycle=req.url!=='/native/status'&&req.url!=='/memory-gc';
   if(ownsLifecycle&&lifecycleBusy)throw Error('native-census-busy');
   if(ownsLifecycle)lifecycleBusy=true;
   try{
   if(req.url==='/native/status')result={version:3,recoverySupported:true,browserSocketReused:true,gcTimeoutMs:60000,leaseActive:!!lease,lifecycleBusy,pendingCount:pending.size,unknownMutationCount:unknownMutations.size,recoveryProof:lease?{lease:lease.id,target:lease.target,session:lease.session,restore:lease.restore}:null};
   else if(req.url==='/memory-gc'){
    if(payload.method!=='HeapProfiler.collectGarbage'||typeof payload.sessionId!=='string'||!payload.sessionId)throw Error('invalid-gc-request');
    result=await call('HeapProfiler.collectGarbage',{},payload.sessionId,60000);
   }else if(req.url==='/native/begin'){
    if(lease)throw Error('native-census-busy');if(pending.size||unknownMutations.size)throw Error('native-cleanup-outcome-unresolved');lease={id:randomUUID(),restore:false};
    try {
     const created=await call('Target.createTarget',{url:'chrome://chrome-urls',background:true});lease.target=created.targetId;
     const attached=await call('Target.attachToTarget',{targetId:lease.target,flatten:true});lease.session=attached.sessionId;
     // Unknown toggle outcomes remain fenced by call/evaluate; only a positive
     // changed acknowledgement grants authority to restore a shared setting.
     const enabled=await ready(toggle(true));lease.restore=enabled.changed===true;
     await navigate('chrome://discards');await ready(`(()=>({ok:location.href==='chrome://discards/'&&!!document.querySelector('discards-main')}))()`);
     result={lease:lease.id};
    }catch(error){try{await finish();}catch{/* Keep the lease fenced if cleanup itself is unknown. */}throw error;}
   }else{
    if(!lease||payload.lease!==lease.id)throw Error('native-lease-mismatch');
    if(req.url==='/native/census'){await nativeOwner();result=await evaluate(NATIVE_CENSUS);}
    else {
     if(req.url==='/native/recover'&&(payload.target!==lease.target||payload.session!==lease.session||payload.restore!==lease.restore))throw Error('native-recovery-proof-mismatch');
     await finish();result={restored:true};
    }
   }
   }finally{if(ownsLifecycle)lifecycleBusy=false;}
   res.setHeader('Content-Type','application/json');res.end(JSON.stringify({result}));
  }catch(error){res.statusCode=409;res.setHeader('Content-Type','application/json');res.end(JSON.stringify({error:{code:error instanceof Error?error.message:'native-operation-failed'}}));}
 };
 server.removeAllListeners('request');server.on('request',handler);
 Object.defineProperty(server,installation,{value:true});
 return {installed:true,version:3,recoverySupported:true,closeInspectorAfterInstall:false};
}
