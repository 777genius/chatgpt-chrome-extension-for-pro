import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
import {parseHTML} from 'linkedom';
const probe=readFileSync('extension/page-probe.js','utf8');
const terminal='Вы достигли максимальной длины этого обсуждения, но можете продолжить обсуждение, начав новый чат.';
const {document,window}=parseHTML('<main data-app-shell-active-page="true"><article data-content-search-turn-key="latest"><div data-message-author-role="user" data-testid="user">Sent objective</div><aside role="alert" class="text-danger">Delivery timed out<button>Retry</button></aside></article><form data-composer-body><button data-testid="stop-button"></button></form></main>');
Object.defineProperty(window.HTMLElement.prototype,'getClientRects',{value(){return [{width:200,height:20}];},configurable:true,writable:true});
const alert=document.querySelector('aside')! as any,button=alert.querySelector('button')! as any;
// Linkedom reverses sibling order across different-depth ancestors.
alert.compareDocumentPosition=(node:Element)=>{
 const nodes=Array.from(document.querySelectorAll('*'));
 return nodes.indexOf(node)>nodes.indexOf(alert)?4:2;
};
const entry:any={id:'latest',isMostRecentTurn:true,isReadOnly:false,timestampTurns:[{role:'user',sentAtMs:100000}],turn:{status:'in_progress',items:[{type:'user-message',messageId:'native-user',message:'Sent objective'},{type:'assistant-message',messageId:'native-answer'}]}};
const fiber:any={memoizedProps:{entry},return:null};button.__reactFiber$test=fiber;alert.__reactFiber$test=fiber;
const context=createContext({document,URL,getComputedStyle:(node:HTMLElement)=>({display:node.style.display||'block',visibility:node.style.visibility||'visible'}),
 location:{origin:'https://chatgpt.com',pathname:'/c/synthetic',href:'https://chatgpt.com/c/synthetic'}});runInContext(probe,context);
const inspect=()=>JSON.parse(JSON.stringify(runInContext('inspectChatError()',context)));
assert.equal(inspect().action,'retry','current native red container does not need catalog IDs or legacy delivery flags');
assert.equal(inspect().deliveryUserSentAtMs,100000);
assert.equal(inspect().recoverySurface,'native-error');
const binding=inspect().recoveryBinding;assert.equal(binding.userId,'native-user');assert.equal(binding.assistantId,'native-answer');

// Retained inactive rows must not make the one visible current native row
// ambiguous. Use the real MAIN reader with a buttonless terminal banner.
for(const alias of [false,true]) {
 const row=alert.parentElement!,unit=row.querySelector('[data-message-author-role="user"]')!;
 if(alias) {
  row.setAttribute('data-content-search-turn-key','native-user');
  unit.setAttribute('data-chatgpt-search-unit-key','native-user:0:user');
  unit.setAttribute('data-chatgpt-search-message-ids','native-user');
 }
 const originalText=alert.firstChild!.textContent;alert.firstChild!.textContent=terminal;button.remove();
 assert.equal(inspect().action,'new-chat');
 for(const variant of ['hidden','inert','aria-hidden','display','visibility','ancestor-hidden','ancestor-inert','ancestor-aria-hidden','ancestor-display','ancestor-visibility','inactive-shell']) {
  const retained=row.cloneNode(true) as HTMLElement;retained.querySelector('aside')!.remove();
  const envelope=document.createElement('section');row.before(envelope);envelope.append(retained);
  const owner=variant.startsWith('ancestor-')||variant==='inactive-shell'?envelope:retained;
  const attr=variant.replace('ancestor-','');
  if(attr==='display')owner.style.display='none';
  else if(attr==='visibility')owner.style.visibility='hidden';
  else if(attr==='inactive-shell')owner.setAttribute('data-app-shell-active-page','false');
  else owner.setAttribute(attr,attr==='aria-hidden'?'true':'');
  assert.equal(inspect().action,'new-chat',`${alias?'first-user alias':'aggregate ID'} ${variant} duplicate is not a second visible owner`);
  envelope.remove();
 }
 const duplicate=row.cloneNode(true);duplicate.querySelector('aside')!.remove();row.before(duplicate);
 assert.equal(inspect().action,'unknown','two visible rows still cannot establish unique current-turn ownership');duplicate.remove();
 alert.firstChild!.textContent=originalText;alert.append(button);
 row.setAttribute('data-content-search-turn-key','latest');unit.removeAttribute('data-chatgpt-search-unit-key');unit.removeAttribute('data-chatgpt-search-message-ids');
}
{const row=alert.parentElement!,next=row.nextSibling;row.after(alert);row.remove();assert.equal(inspect().action,'unknown','an unmounted native row cannot bind an orphaned banner');document.querySelector('main')!.insertBefore(row,next);row.append(alert);}

// The current renderer keys the native row by its first message, not entry.id.
{
 const row=alert.parentElement!,unit=row.querySelector('[data-message-author-role="user"]')!;
 row.setAttribute('data-content-search-turn-key','native-user');
 unit.setAttribute('data-chatgpt-search-unit-key','native-user:0:user');
 unit.setAttribute('data-chatgpt-search-message-ids','native-user');
 assert.equal(inspect().action,'retry','message-keyed latest red error is recognized structurally');
 assert.equal(inspect().recoveryBinding.entryId,'latest','the durable binding retains the native aggregate ID');
 assert.equal(inspect().deliveryUserSentAtMs,100000);
 unit.setAttribute('data-chatgpt-search-message-ids','wrong-user');assert.equal(inspect().action,'unknown');
 unit.setAttribute('data-chatgpt-search-message-ids','native-user');
 const conflict=structuredClone(entry);conflict.turn.items[0].messageId='conflicting-first-user';
 fiber.return={memoizedProps:{entry:conflict},return:null};
 assert.equal(inspect().action,'unknown','a mismatched alias copy of the same native aggregate remains a conflict');fiber.return=null;
 const duplicate=row.cloneNode(true);row.after(duplicate);assert.equal(inspect().action,'unknown','duplicate alias rows cannot bind');
 (duplicate as HTMLElement).hidden=true;
 assert.equal(inspect().action,'retry','a retained hidden alias row does not make the current error ambiguous');
 duplicate.remove();
 const malformed=row.cloneNode(true) as HTMLElement;
 malformed.querySelector('aside')!.remove();
 malformed.querySelector('[data-chatgpt-search-unit-key$=":user"]')!.setAttribute('data-chatgpt-search-message-ids','wrong-user');
 row.before(malformed);
 assert.equal(inspect().action,'unknown','a malformed visible alias cannot be discarded before checking row uniqueness');
 malformed.hidden=true;
 assert.equal(inspect().action,'retry','a malformed hidden copy still cannot shadow the visible owner');
 malformed.remove();
 const originalItems=entry.turn.items,originalTimes=entry.timestampTurns;
 entry.turn.items=[...originalItems,{type:'user-message',messageId:'later-user',message:'Later sent request',sentAtMs:123000}];
 const later=document.createElement('div');later.setAttribute('data-chatgpt-search-unit-key','native-user:2:user');later.setAttribute('data-chatgpt-search-message-ids','later-user');row.insertBefore(later,alert);
 assert.equal(inspect().deliveryUserSentAtMs,123000,'the later user keeps its own per-message time');
 assert.equal(inspect().recoveryBinding.userId,'later-user');
 entry.turn.items[2].sentAtMs=null;assert.equal(inspect().deliveryUserSentAtMs,null,'never borrow the original group timestamp for a later user');
 entry.turn.items=originalItems;entry.timestampTurns=originalTimes;later.remove();
 row.setAttribute('data-content-search-turn-key','latest');unit.removeAttribute('data-chatgpt-search-unit-key');unit.removeAttribute('data-chatgpt-search-message-ids');
}

for(const text of ['配信がタイムアウトしました','Unknown error','A different server error']){alert.firstChild!.textContent=text;assert.equal(inspect().action,'retry');}
for(const field of ['isMostRecentTurn','isReadOnly']){const before=entry[field];entry[field]=!before;assert.equal(inspect().action,'unknown');entry[field]=before;}
const article=alert.parentElement!;article.setAttribute('data-content-search-turn-key','older');assert.equal(inspect().action,'unknown');article.setAttribute('data-content-search-turn-key','latest');
for(const attr of ['hidden','aria-hidden','inert']){article.setAttribute(attr,attr==='aria-hidden'?'true':'');assert.equal(inspect().action,'unknown');article.removeAttribute(attr);}
article.classList.add('markdown');assert.equal(inspect().action,'unknown');article.classList.remove('markdown');
document.querySelector('main')!.setAttribute('data-app-shell-active-page','false');assert.equal(inspect().action,'unknown');document.querySelector('main')!.setAttribute('data-app-shell-active-page','true');
fiber.return={memoizedProps:{entry:structuredClone(entry)},return:null};assert.equal(inspect().action,'retry','equivalent React entry copies establish the same native contract');
assert.deepEqual(inspect().recoveryBinding,binding);
for(const change of [
 (copy:any)=>{copy.turn.items[0].messageId='different-user';},
 (copy:any)=>{copy.turn.items[1].messageId='different-assistant';},
 (copy:any)=>{copy.timestampTurns[0].sentAtMs++;},
 (copy:any)=>{copy.turn.status='complete';},
 (copy:any)=>{copy.isReadOnly=true;},
 (copy:any)=>{copy.isMostRecentTurn=false;}
]){const copy=structuredClone(entry);change(copy);fiber.return.memoizedProps.entry=copy;assert.equal(inspect().action,'unknown','conflicting native identities cannot establish one current turn');}
fiber.return=null;
entry.turn.status='pending';assert.equal(inspect().action,'unknown','unsupported native turn status cannot authorize red recovery');entry.turn.status='in_progress';
alert.getClientRects=()=>[];assert.equal(inspect().action,'unknown');delete alert.getClientRects;
const newer=document.createElement('div');newer.setAttribute('data-message-author-role','user');document.querySelector('main')!.append(newer);assert.equal(inspect().action,'unknown');newer.remove();
alert.firstChild!.textContent=terminal;fiber.memoizedProps.children={props:{id:'chatgptConversations.responseError.retry'}};
assert.equal(inspect().action,'new-chat','exact terminal error wins even with a Retry CTA');
assert.equal(inspect().localNavigation,'retry','terminal classification must preserve the actual local Retry action');
assert.equal(runInContext('inspectChatError(0,true).localNavigation',context),'retry','history inspection must preserve the action distinction');
fiber.memoizedProps.children=[{props:{id:'chatgptConversations.responseError.retry'}},{props:{id:'chatgptConversations.responseError.startNewChat'}}];
assert.equal(inspect().localNavigation,'unverified','conflicting native controls must not be treated as verified navigation');
delete fiber.memoizedProps.children;
assert.equal(inspect().localNavigation,'unverified','unidentified local button cannot authorize navigation from terminal text alone');
button.remove();assert.equal(inspect().action,'new-chat','buttonless terminal error remains terminal');assert.equal(inspect().localNavigation,undefined);alert.append(button);
alert.firstChild!.textContent='Ordinary failure';let stops=0;document.querySelector('[data-testid="stop-button"]')!.addEventListener('click',()=>stops++);
Object.assign(context,{binding});
assert.equal(runInContext("inspectChatError(0,false,'stop-recovery','https://chatgpt.com/c/synthetic','/c/synthetic|user',binding).stopped",context),true);assert.equal(stops,1);
(context as any).binding={...binding,userId:'changed-user'};
assert.equal(runInContext("inspectChatError(0,false,'stop-recovery','https://chatgpt.com/c/synthetic','/c/synthetic|user',binding).ok",context),false);assert.equal(stops,1);
console.log('PASS: current native red errors, terminal priority, visibility/order/binding and guarded native Stop');
