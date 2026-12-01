import type {NativeTabCensus,NativeTabState} from './chrome-memory.mts';
export class NativeCensusFault extends Error {readonly code:string;constructor(code:string){super(code);this.code=code;}}
// Read-only browser-native census through an already authorized local relay.
// It never opens a browser socket or accepts arbitrary expressions/URLs.
export function createNativeCensus(config:{port:number;token:string}):NativeTabCensus {
 if(!Number.isInteger(config.port)||config.port<1||config.port>65535||typeof config.token!=='string'||!config.token)throw Error('invalid-native-bridge-config');
 let lease:string|null=null;
 const request=async(path:string,body:Record<string,unknown>={})=>{
  // begin/end own a service-page lifecycle. An observation deadline must not
  // abandon its acknowledgement and lose the lease required for cleanup.
  const lifecycle=path==='/native/begin'||path==='/native/end';
  let response:Response;
  try{response=await fetch(`http://127.0.0.1:${config.port}${path}`,{method:'POST',redirect:'error',headers:{Authorization:`Bearer ${config.token}`,'Content-Type':'application/json'},body:JSON.stringify(body),...(!lifecycle?{signal:AbortSignal.timeout(10000)}:{})});}
  catch{throw new NativeCensusFault('native-census-transport-failed');}
  const value=await response.json() as {result?:any;error?:{code?:string}};
  if(!response.ok||value.error||!Object.hasOwn(value,'result')){
   const safe=new Set(['native-census-busy','native-observation-timeout','native-metadata-unavailable','owned-native-page-changed','native-page-not-ready','native-lease-mismatch','native-cleanup-outcome-unresolved']);
   throw new NativeCensusFault(safe.has(value.error?.code||'')?value.error!.code!:'native-census-bridge-failed');
  }return value.result;
 };
 const read:NativeTabCensus=async()=>{
  if(!lease)throw Error('native-census-not-prepared');
  const rows=await request('/native/census',{lease});
  if(!Array.isArray(rows)||!rows.length||rows.some(row=>typeof row?.url!=='string'||!['loaded','unloaded','unknown'].includes(row.loading)||!['hidden','visible'].includes(row.visibility)))throw Error('invalid-native-census');
  return rows as NativeTabState[];
 };
 read.prepare=async()=>{const status=await request('/native/status');if(status?.leaseActive===true)throw new NativeCensusFault('native-census-busy');const result=await request('/native/begin');if(typeof result?.lease!=='string'||!result.lease)throw new NativeCensusFault('native-lease-not-confirmed');lease=result.lease;};
 read.dispose=async()=>{
  if(!lease)return;
  const ownedLease=lease;
  let result:any;
  try{result=await request('/native/end',{lease:ownedLease});}
  catch(error){
   if(!(error instanceof NativeCensusFault)||error.code!=='native-cleanup-outcome-unresolved')throw error;
   // An already issued read may settle after its observation timeout. Never
   // retry a mutation with unknown outcome or adopt another client's lease.
   const deadline=performance.now()+10000;
   while(performance.now()<deadline){
    const status=await request('/native/status');
    if(lease!==ownedLease||status?.leaseActive!==true||status.recoveryProof?.lease!==ownedLease||
      status.unknownMutationCount!==0||!Number.isInteger(status.pendingCount)||status.pendingCount<0)throw error;
    if(status.pendingCount===0&&status.lifecycleBusy===false){
     result=await request('/native/end',{lease:ownedLease});break;
    }
    await new Promise(resolve=>setTimeout(resolve,Math.min(250,Math.max(0,deadline-performance.now()))));
   }
   if(result===undefined)throw error;
  }
  if(result?.restored!==true)throw Error('native-census-cleanup-not-confirmed');
  lease=null;
 };
 return read;
}
