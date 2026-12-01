import assert from 'node:assert/strict';
import {createNativeCensus,NativeCensusFault} from '../scripts/chrome-memory-native.mts';
const original=globalThis.fetch,calls:string[]=[];
let busy=false,release:(()=>void)|undefined;
try{
 globalThis.fetch=async(input,options)=>{
  const path=new URL(String(input)).pathname;calls.push(path);
  if(path==='/native/status')return Response.json({result:{leaseActive:busy}});
  if(path==='/native/begin'){
   assert.equal(options?.signal,undefined,'lifecycle acknowledgement cannot be abandoned by a local observation timer');
   await new Promise<void>(r=>{release=r;});return Response.json({result:{lease:'owned-test-lease'}});
  }
  assert.equal(path,'/native/end');assert.equal(options?.signal,undefined);
  assert.equal(JSON.parse(String(options?.body)).lease,'owned-test-lease');return Response.json({result:{restored:true}});
 };
 const census=createNativeCensus({port:12345,token:'synthetic'});
 let settled=false;const prepared=census.prepare!().then(()=>{settled=true;});
 while(!release)await new Promise(r=>setImmediate(r));
 assert.equal(settled,false);release();await prepared;await census.dispose!();
 assert.deepEqual(calls,['/native/status','/native/begin','/native/end']);
 busy=true;calls.length=0;
 await assert.rejects(census.prepare!(),e=>e instanceof NativeCensusFault&&e.code==='native-census-busy');
 assert.deepEqual(calls,['/native/status'],'an unknown existing lease cannot be reset or retried');
 console.log('Native lifecycle: acknowledgement retained, exact lease cleanup, typed busy refusal and zero duplicate begin passed.');
}finally{globalThis.fetch=original;}

for(const scenario of ['late-read','unknown-mutation','foreign-lease']) {
 const original=globalThis.fetch,events:string[]=[];let ended=0,checked=0;
 try{
  globalThis.fetch=async(input,options)=>{
   const path=new URL(String(input)).pathname;events.push(path);
   if(path==='/native/status'){
    if(++checked===1)return Response.json({result:{leaseActive:false}});
    return Response.json({result:{leaseActive:true,recoveryProof:{lease:scenario==='foreign-lease'?'other':'owned'},unknownMutationCount:scenario==='unknown-mutation'?1:0,pendingCount:checked===2?1:0,lifecycleBusy:false}});
   }
   if(path==='/native/begin')return Response.json({result:{lease:'owned'}});
   assert.equal(path,'/native/end');assert.equal(JSON.parse(String(options?.body)).lease,'owned');
   if(++ended===1)return Response.json({error:{code:'native-cleanup-outcome-unresolved'}},{status:409});
   return Response.json({result:{restored:true}});
  };
  const census=createNativeCensus({port:12345,token:'synthetic'});await census.prepare!();
  if(scenario==='late-read'){await census.dispose!();assert.equal(ended,2);assert.equal(checked,3);await census.dispose!();assert.equal(ended,2);}
  else{await assert.rejects(census.dispose!(),/native-cleanup-outcome-unresolved/);assert.equal(ended,1);}
 }finally{globalThis.fetch=original;}
}
