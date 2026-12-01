import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
import {parseHTML} from 'linkedom';

type Value=Record<string,any>;
const pageCode=readFileSync('extension/page-probe.js','utf8');
const url='https://chatgpt.com/c/native-seed';
const literal='--- Exact history ---\nhttps://example.test/path';
const serialized='\\--- Exact history ---\n[https://example.test/path](https://example.test/path)';
function fixture(markdown=false) {
  const {document,window}=parseHTML('<html><body><section data-app-shell-active-page="true"><form data-composer-body><div id="prompt-textarea" contenteditable="true"></div><button type="submit">Send</button><button type="button" data-composer-navigation-target="reasoning" data-selected-reasoning-effort="max">Max</button></form></section></body></html>');
  Object.defineProperty(window.HTMLElement.prototype,'getClientRects',{value:()=>[{width:240,height:32}],configurable:true});
  const editor=document.querySelector<HTMLElement>('[contenteditable]')!;
  const text=markdown?literal:'Exact literal handoff text';
  editor.innerHTML=markdown?'<p>--- Exact history ---</p><p><span>https://example.test/path</span></p>':text;
  let native=markdown?serialized:text,plain=text,hints:unknown=[],ready=true,pending:unknown=null,clicks=0;
  const doc:Value={type:'doc',content:[{type:'paragraph',content:[{type:'text',text:'--- Exact history ---'}]},
    {type:'paragraph',content:[{type:'text',text:'https://example.test/path',marks:[{type:'link',attrs:{href:'https://example.test/path',isAutolink:true,isGeneratedAutolink:true}}]}]}]};
  const controller={view:{dom:editor,state:{doc:{toJSON:()=>doc}}},markdownEditor:{serialize:()=>native},
    getChatGptPrompt:()=>({prompt:native,systemHints:hints}),getPlainText:()=>plain,
    get submitReady(){return ready;},get pendingSubmit(){return pending;}};
  (document.querySelector('form') as unknown as Value).__reactFiber$seed={memoizedProps:{composerController:controller}};
  const reasoning=document.querySelector('[data-selected-reasoning-effort]')!;
  const candidate={reasoningEffort:'max',model:'gpt-6-thinking'};
  (reasoning as unknown as Value).__reactFiber$mode={memoizedProps:{selectedLabelCandidate:candidate}};
  document.querySelector('[type="submit"]')!.addEventListener('click',()=>{clicks++;});
  const location={href:url};const context=createContext({document,location});runInContext(pageCode,context);
  function control(extra:Value={}) {
    context.options={action:'inspect-handoff-seed',url,text,expectedEffort:'max',expectedModel:'gpt-6-thinking',...extra};
    return runInContext('controlChatComposer(options)',context) as Value;
  }
  function attach(name='history.txt',status='ready') {
    let root=document.querySelector('[data-composer-attachments]');
    if(!root){root=document.createElement('div');root.setAttribute('data-composer-attachments','');document.querySelector('form')!.append(root);}
    const node=document.createElement('span');node.textContent=name;
    (node as unknown as Value).__reactFiber$file={memoizedProps:{attachment:{name,status,uploadId:'upload-'+name,id:'file-'+name}}};root.append(node);
  }
  return {control,text,doc,editor,candidate,reasoning,location,attach,
    native:(value:string)=>{native=value;},plain:(value:string)=>{plain=value;},hints:(value:unknown)=>{hints=value;},
    ready:(value:boolean)=>{ready=value;},pending:(value:unknown)=>{pending=value;},get clicks(){return clicks;}};
}
for(const markdown of [false,true]) {
  const h=fixture(markdown),seed=h.control();
  assert.equal(seed.ok,true);assert.equal(seed.matches,true);assert.equal(seed.ready,true);
  assert.equal(seed.submittedText,markdown?serialized:h.text);
  assert.equal(Object.hasOwn(seed,'clicked'),false);assert.equal(Object.hasOwn(seed,'clickedAt'),false);
  assert.equal(h.clicks,0,'attesting an exact native serialization never clicks');
  assert.equal(Object.hasOwn(h.control({action:'inspect'}),'submittedText'),false,'ordinary inspection never exposes the seed attestation');
  assert.equal(h.control({action:'send',expectedNativeText:seed.submittedText}).clicked,true,'actual send accepts the worker-owned exact native seed');
  assert.equal(h.clicks,1);
}
for(const mode of ['route','DOM-draft','plain-draft','hint','hint-shape','pending','not-ready','model','effort','missing-mode','empty','file','extra-file','uploading','hidden-link','rich-node'] as const) {
  const h=fixture(true);let options:Value={};
  if(mode==='route')h.location.href='https://chatgpt.com/c/other';
  if(mode==='DOM-draft')h.editor.textContent='Owner current draft';
  if(mode==='plain-draft')h.plain('Owner current draft');
  if(mode==='hint')h.hints(['Owner hidden context']);
  if(mode==='hint-shape')h.hints({context:'Owner hidden context'});
  if(mode==='pending')h.pending({queued:true});
  if(mode==='not-ready')h.ready(false);
  if(mode==='model')h.candidate.model='gpt-6-pro';
  if(mode==='effort')h.reasoning.setAttribute('data-selected-reasoning-effort','medium');
  if(mode==='missing-mode')options={expectedEffort:undefined,expectedModel:undefined};
  if(mode==='empty'){h.editor.textContent='';h.plain('');h.native('');options={text:''};}
  if(mode==='file')h.attach('owner-private.txt');
  if(mode==='extra-file'){h.attach();h.attach('owner-private.txt');options={fileName:'history.txt'};}
  if(mode==='uploading'){h.attach('history.txt','uploading');options={fileName:'history.txt'};}
  if(mode==='hidden-link')h.doc.content[1].content[0].marks[0].attrs.href='https://different.test/path';
  if(mode==='rich-node')h.doc.content.push({type:'mention',attrs:{prompt:'Owner hidden draft'}});
  const refused=h.control(options);
  assert.equal(refused.ok,false,mode);assert.equal(Object.hasOwn(refused,'submittedText'),false,mode+' must not attest an unchecked payload');
  assert.equal(h.clicks,0,mode+' never clicks');
}
{
  const h=fixture(true);h.attach();
  const seed=h.control({fileName:'history.txt'});
  assert.equal(seed.submittedText,serialized,'the exact one-ready-history-file proof is reusable for pre-click inspection');
  assert.equal(h.clicks,0);
}
for(const expectedNativeText of [serialized+' changed',null,123,'']) {
  const h=fixture(true);
  assert.equal(h.control({action:'send',expectedNativeText}).ok,false,'a missing/changed/non-text persisted seed cannot authorize a click');
  assert.equal(h.clicks,0);
}
{
  const h=fixture(true),seed=h.control();
  // This is another valid native representation of the same independently
  // checked literal document; only the persisted pre-click seed has changed.
  h.native(serialized+' ');
  assert.equal(h.control().ok,true,'current text can still pass ordinary literal serialization validation');
  assert.equal(h.control({action:'send',expectedNativeText:seed.submittedText}).ok,false,'native serialization changing between seed persistence and click fails closed');
  assert.equal(h.clicks,0);
}
console.log('Handoff native seed: checked literal/autolink attestation, no clicks or unsafe payload exposure, model/files/readiness fences and atomic changed-native refusal passed.');
