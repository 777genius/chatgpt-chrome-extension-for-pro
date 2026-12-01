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
