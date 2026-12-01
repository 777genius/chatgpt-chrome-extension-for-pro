import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';

const ctx=createContext({TextDecoder,Uint8Array});
runInContext(readFileSync('extension/goal-request-proof.js','utf8'),ctx);
type V=Record<string,any>;
const {read,readHandoff}=ctx.ChatGPTGoalRequestProof as {read:(details:V)=>V|null;readHandoff:(details:V)=>V|null};
const body=(text:string):V=>({action:'next',messages:[{id:'synthetic-handoff-user-001',author:{role:'user'},
 content:{content_type:'text',parts:[text]}}],unrelated:'Never retained'});
const encode=(value:unknown)=>new TextEncoder().encode(JSON.stringify(value));
const details=(value:unknown)=>({requestBody:{raw:[{bytes:encode(value).buffer}]}});
const result=(value:V|null)=>value&&structuredClone(value);

for(const text of ['  Exact handoff\nwith spacing  ','x'.repeat(10000),'x'.repeat(10001),'x'.repeat(12000),
 '\\_'.repeat(12000),'x'.repeat(48000)]) {
 const input=body(text),before=JSON.stringify(input),expected={userId:input.messages[0].id,userText:text};
 assert.deepEqual(result(readHandoff(details(input))),expected,'handoff observations retain the exact posted text up to 48000 characters');
 if(text.length>10000)assert.equal(read(details(input)),null,'the separate Goal/manual consent parser keeps its 10000-character cap');
 else assert.deepEqual(result(read(details(input))),expected);
 assert.equal(JSON.stringify(input),before);
}
assert.equal(readHandoff(details(body('x'.repeat(48001)))),null);
assert.equal(readHandoff(details(body(' \n '))),null);
assert.equal(readHandoff(details({...body('Exact handoff'),unrelated:'x'.repeat(262144)})),null,'the entire JSON body remains capped at 262144 bytes');
{
 const input={...body('Exact at byte boundary'),padding:''};
 input.padding='x'.repeat(262144-encode(input).byteLength);
 assert.equal(encode(input).byteLength,262144);
 assert.equal(readHandoff(details(input))?.userText,'Exact at byte boundary');
 input.padding+='x';assert.equal(readHandoff(details(input)),null,'one byte beyond the JSON cap is refused');
}
{
 const bytes=encode(body('Split native handoff'));
 assert.deepEqual(result(readHandoff({requestBody:{raw:[{bytes:bytes.slice(0,12).buffer},{bytes:bytes.slice(12).buffer}]}})),
  {userId:'synthetic-handoff-user-001',userText:'Split native handoff'});
}
for(const mutate of [
 (b:V)=>{b.action='continue';},
 (b:V)=>{b.messages.push(structuredClone(b.messages[0]));},
 (b:V)=>{b.messages[0].id='bad-id';},
 (b:V)=>{b.messages[0].author.role='assistant';},
 (b:V)=>{b.messages[0].content.parts=['first','second'];},
 (b:V)=>{b.messages[0].content.parts=[{text:'File wrapper'}];},
 (b:V)=>{b.messages[0].content.content_type='multimodal_text';},
 (b:V)=>{b.messages[0].metadata={attachments:[{id:'private-file'}]};},
 (b:V)=>{b.messages[0].metadata={attachments:[]};},
 (b:V)=>{b.messages[0].metadata={file_ids:['private-file']};},
 (b:V)=>{b.messages[0].metadata={file_id:'private-file'};},
 (b:V)=>{b.messages[0].metadata={fileName:'private.txt'};},
 (b:V)=>{b.messages[0].metadata={attachment_ids:['private-file']};},
 (b:V)=>{b.messages[0].metadata={nested:{upload_id:'private-upload'}};},
 (b:V)=>{b.messages[0].metadata={file_uploads:['private-upload']};},
 (b:V)=>{b.messages[0].metadata={attachment_metadata:{}};},
 (b:V)=>{b.attachments=[{file_id:'private-file'}];},
 (b:V)=>{b.extra={asset_pointer:'private-asset'};},
 (b:V)=>{b.extra={image_url:'https://example.invalid/private.png'};}
]) {
 const input=body('Exact handoff');mutate(input);assert.equal(readHandoff(details(input)),null,'file/attachment/multimodal or ambiguous request cannot witness a text-only handoff');
}
for(const input of [{},{requestBody:{raw:[]}},{requestBody:{raw:[null]}},{requestBody:{raw:[{file:'not read'}]}},
 {requestBody:{raw:[{bytes:new Uint8Array(262145).buffer}]}},
 {requestBody:{raw:[{bytes:new Uint8Array([0xff,0xfe]).buffer}]}},
 {requestBody:{raw:[{bytes:new TextEncoder().encode('{broken').buffer}]}}]) {
 assert.equal(readHandoff(input),null);
}
// Adding the observation-only parser does not tighten unrelated legacy Goal
// metadata handling or copy any additional body fields into its result.
const legacy=body('Original consent');legacy.messages[0].metadata={attachments:[]};
assert.deepEqual(result(read(details(legacy))),{userId:'synthetic-handoff-user-001',userText:'Original consent'});
console.log('Handoff request proof: separate 48000-character text-only cap, unchanged Goal cap, exact split bytes, strict file/multimodal/JSON limits and no unrelated body retention passed.');
