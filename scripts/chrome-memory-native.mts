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
   const safe=new Set(['native-census-busy','native-observation-timeout','native-metadata-unavailable','owned-native-page-changed','native-page-not-ready','native-lease-mismatch']);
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
 read.dispose=async()=>{if(!lease)return;const result=await request('/native/end',{lease});if(result?.restored!==true)throw Error('native-census-cleanup-not-confirmed');lease=null;};
 return read;
}
