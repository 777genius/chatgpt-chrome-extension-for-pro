import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';import {createContext,runInContext} from 'node:vm';
const ctx=createContext({TextDecoder,Uint8Array});runInContext(readFileSync('extension/goal-request-proof.js','utf8'),ctx);
const read=runInContext('ChatGPTGoalRequestProof.read',ctx);
const body={action:'next',messages:[{id:'synthetic-user-id-001',author:{role:'user'},content:{content_type:'text',parts:['Exact original goal']}}],secret:'must never be copied'};
const details=(value:unknown)=>({requestBody:{raw:[{bytes:new TextEncoder().encode(JSON.stringify(value)).buffer}]}});
assert.deepEqual(JSON.parse(JSON.stringify(read(details(body)))),{userId:'synthetic-user-id-001',userText:'Exact original goal'});
for(const value of [{...body,action:'continue'},{...body,messages:[...body.messages,...body.messages]},
 {...body,messages:[{...body.messages[0],author:{role:'assistant'}}]},
 {...body,messages:[{...body.messages[0],content:{content_type:'text',parts:['first','second']}}]},
 {...body,messages:[{...body.messages[0],content:{content_type:'text',parts:['x'.repeat(10001)]}}]}])assert.equal(read(details(value)),null);
assert.equal(read({requestBody:{raw:[{bytes:new Uint8Array(262145).buffer}]}}),null);
assert.equal(read({requestBody:{raw:[{file:'not read'}]}}),null);assert.equal(read({}),null);
console.log('Goal request proof: bounded exact user-only body, ambiguous/non-text/oversize refusal and no unrelated body storage passed.');

const identity=runInContext('ChatGPTGoalRequestProof.readUserIdentity',ctx);
const idOnly={userId:body.messages[0].id};
for(const value of [body,{...body,messages:[{...body.messages[0],content:{content_type:'multimodal_text',parts:[{asset_pointer:'synthetic-file'}]}}]},
 {...body,messages:[{...body.messages[0],content:{content_type:'text',parts:['x'.repeat(10001)]}}]},
 {...body,messages:[{...body.messages[0],content:undefined}]}])assert.deepEqual(JSON.parse(JSON.stringify(identity(details(value)))),idOnly);
for(const value of [{...body,action:'continue'},{...body,messages:[...body.messages,...body.messages]},
 {...body,messages:[{...body.messages[0],id:1234567890123456}]},
 {...body,messages:[{...body.messages[0],id:'short'}]},
 {...body,messages:[{...body.messages[0],id:'x'.repeat(65)}]},
 {...body,messages:[{...body.messages[0],author:{role:'assistant'}}]}])assert.equal(identity(details(value)),null);
for(const raw of [[{bytes:new Uint8Array(262145).buffer}],[{file:'synthetic'}],[{bytes:new Uint8Array([255]).buffer}]])assert.equal(identity({requestBody:{raw}}),null);
const bytes=new TextEncoder().encode(JSON.stringify(body)),cut=Math.floor(bytes.length/2);
assert.deepEqual(JSON.parse(JSON.stringify(identity({requestBody:{raw:[{bytes:bytes.slice(0,cut).buffer},{bytes:bytes.slice(cut).buffer}]}}))),idOnly);
assert.equal(read(details({...body,messages:[{...body.messages[0],content:{content_type:'multimodal_text',parts:['not consent']}}]})),null);
console.log('Request identity: bounded unique next-user ID only; text/file consent readers remain unchanged.');
