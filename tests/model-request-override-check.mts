import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
type Call={input:any;init?:RequestInit;receiver:any};
const source=readFileSync('extension/model-request-override.js','utf8');
const calls:Call[]=[],xhrCalls:any[]=[];
const response={native:true};let fail=false;
class XHR {
 open(...args:any[]){xhrCalls.push({kind:'open',args,owner:this});}
 send(body?:any){xhrCalls.push({kind:'send',body,owner:this});}
}
const context=createContext({location:{origin:'https://chatgpt.com',href:'https://chatgpt.com/'},URL,Request,XMLHttpRequest:XHR,
 fetch:function(this:any,input:any,init?:RequestInit){calls.push({input,init,receiver:this});return fail?Promise.reject(Error('native failure')):Promise.resolve(response);}});
runInContext(source,context);
const fetch=context.fetch as typeof globalThis.fetch;
const body={model:'gpt-6-2',action:'next',conversation_id:'synthetic-chat',parent_message_id:'synthetic-parent',
 model_selection:{picker:'merged',model:'gpt-6-2',thinking_effort:null},
 messages:[{id:'synthetic-user',content:{parts:['  Keep exact text\n']}}],client_prepare_state:'success',other:{value:1}};
const expected={...body,model:'gpt-6-2-thinking',thinking_effort:'max'} as any;delete expected.model_selection;
for(const path of ['/backend-api/f/conversation','/backend-api/f/conversation/prepare']) {
 const headers={'content-type':'application/json','x-test':'unchanged'},init={method:'POST',body:JSON.stringify(body),headers,credentials:'include' as const};
 const before=structuredClone(init);assert.equal(await fetch(path,init),response);
 const call=calls.at(-1)!;assert.deepEqual(JSON.parse(call.init!.body as string),expected);assert.deepEqual(init,before);
 assert.equal(call.init!.headers,headers);assert.equal(call.init!.credentials,'include');
}
for(const [url,method,payload] of [
 ['https://other.example/backend-api/f/conversation','POST',body],['/backend-api/f/conversation/else','POST',body],
 ['/backend-api/f/conversation','PUT',body],['/backend-api/f/conversation','POST',{...body,model:'other-model'}],
 ['/backend-api/f/conversation','POST',{...body,model:'gpt-6-2-thinking',thinking_effort:'high'}],
 ['/backend-api/f/conversation','POST',null]
] as const) {
 const init={method,body:JSON.stringify(payload)};await fetch(url,init);assert.equal(calls.at(-1)!.init,init,'unrelated request stays exact');
}
for(const payload of ['not JSON','[]','null']){const init={method:'POST',body:payload};await fetch('/backend-api/f/conversation',init);assert.equal(calls.at(-1)!.init,init);}
{
 const controller=new AbortController();
 const request=new Request('https://chatgpt.com/backend-api/f/conversation',{method:'POST',body:JSON.stringify(body),
  headers:{'content-type':'application/json','x-test':'original'},credentials:'include',redirect:'manual',cache:'no-store',signal:controller.signal});
 await fetch(request,{headers:{'content-type':'application/json','x-test':'override'}});
 assert.equal(request.bodyUsed,false,'inspecting a Request never consumes the original');
 const sent=calls.at(-1)!.input as Request;assert.equal(sent.method,'POST');assert.equal(sent.credentials,'include');assert.equal(sent.redirect,'manual');assert.equal(sent.cache,'no-store');
 assert.equal(sent.headers.get('x-test'),'override');assert.deepEqual(await sent.json(),expected);
 controller.abort();assert.equal(sent.signal.aborted,true,'abort remains connected');
 const other=new Request('https://chatgpt.com/backend-api/f/conversation',{method:'POST',body:JSON.stringify({...body,model:'other-model'})});
 const init={headers:{'x-test':'override'}};await fetch(other,init);
 assert.equal(other.bodyUsed,false);assert.equal(calls.at(-1)!.input,other);assert.equal(calls.at(-1)!.init,init);
}
{
 const xhr=new context.XMLHttpRequest();xhr.open('POST','/backend-api/f/conversation');xhr.send(JSON.stringify(body));
 assert.deepEqual(JSON.parse(xhrCalls.at(-1).body),expected);assert.equal(xhrCalls.at(-1).owner,xhr);
 xhr.open('POST','https://other.example/backend-api/f/conversation');const raw=JSON.stringify(body);xhr.send(raw);assert.equal(xhrCalls.at(-1).body,raw);
 const mutable=new URL('https://other.example/backend-api/f/conversation');xhr.open('POST',mutable);mutable.hostname='chatgpt.com';xhr.send(raw);
 assert.equal(xhrCalls.at(-1).body,raw,'the opened endpoint, not a later mutated URL, determines the override');
}
const installed=context.fetch,send=context.XMLHttpRequest.prototype.send;runInContext(source,context);
assert.equal(context.fetch,installed);assert.equal(context.XMLHttpRequest.prototype.send,send,'reinjection is idempotent');
const count=calls.length;fail=true;await assert.rejects(fetch('/backend-api/f/conversation',{method:'POST',body:JSON.stringify(body)}),/native failure/);
assert.equal(calls.length,count+1,'a native failure never causes another send');
const manifest=JSON.parse(readFileSync('extension/manifest.json','utf8'));
assert.ok(manifest.content_scripts.some((s:any)=>s.world==='MAIN'&&s.run_at==='document_start'&&s.js.includes('model-request-override.js')));
console.log('Model wire override: exact conversation/prepare body, native Request options/abort, non-target refusal, XHR, idempotence and no replay passed.');
