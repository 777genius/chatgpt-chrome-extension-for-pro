import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {parseHTML} from 'linkedom';
const {inspectCompletedTurn}=createRequire(import.meta.url)('../extension/completion-probe.js');
const {document,window}=parseHTML('<html><body><section data-app-shell-active-page="true"><article data-content-search-turn-key="turn-0"><div data-chatgpt-search-unit-key="turn-0:0:user"></div></article><article data-content-search-turn-key="turn-1"><div data-chatgpt-search-unit-key="turn-1:0:user"></div></article></section></body></html>');
const rows=[...document.querySelectorAll('article')];
for(const e of document.querySelectorAll('*'))Object.assign(e,{getClientRects:()=>[{width:10,height:10}]});
const entries=rows.map((_,i)=>({id:'turn-'+i,conversationId:'local-native-conversation',isMostRecentTurn:i===1,isReadOnly:false,
 timestampTurns:[{role:'user',sentAtMs:100000+i*20000}],turn:{status:'in_progress',items:[{type:'user-message',messageId:'user-'+i,message:'Message '+i}]}}));
Object.assign(rows[1],{__reactFiber$test:{memoizedProps:{entries},return:null}});
const g=globalThis as any,old={document:g.document,location:g.location};
g.document=document;g.location={origin:'https://chatgpt.com',pathname:'/c/probe-recovery'};
try{
 const mountOwner=(depth:number,ownerEntries:unknown=entries)=>{
  type Fiber={memoizedProps:Record<string,unknown>;return:Fiber|null};
  let fiber:Fiber={memoizedProps:{entries:ownerEntries},return:null};
  for(let i=0;i<depth;i++)fiber={memoizedProps:{},return:fiber};
  (rows[1] as any).__reactFiber$test=fiber;
 };
 for(const depth of [20,43,63]) {
  mountOwner(depth);
  const deep=inspectCompletedTurn('https://chatgpt.com/c/probe-recovery',true);
  assert.equal(deep.ok,true,'native entries owner at depth '+depth+' retains exact latest-row binding');
  assert.equal(deep.userId,'user-1');assert.equal(deep.isLatest,true);assert.equal(deep.isReadOnly,false);
 }
 mountOwner(64);
 assert.equal(inspectCompletedTurn('https://chatgpt.com/c/probe-recovery',true).reason,'native-turn-missing','owners outside the fixed 64-fiber bound remain refused');
 for(const depth of [20,43]) {
  mountOwner(depth,[{...entries[0],isMostRecentTurn:true}]);
  assert.equal(inspectCompletedTurn('https://chatgpt.com/c/probe-recovery',true).reason,'native-turn-missing','a foreign latest row at depth '+depth+' cannot bind this mounted row');
  mountOwner(depth,[{...entries[1],isMostRecentTurn:false}]);
  assert.equal(inspectCompletedTurn('https://chatgpt.com/c/probe-recovery',true).reason,'native-turn-missing','a non-latest native entry remains refused at depth '+depth);
 }
 mountOwner(0);
 const n=inspectCompletedTurn('https://chatgpt.com/c/probe-recovery',true,null,100000);
 assert.deepEqual(n.recoveryTimeline.map((u:any)=>u.userId),['user-0','user-1']);
 assert.equal(n.userId,'user-0');assert.equal(n.isLatest,false);assert.equal(n.firstTurn,false,'history recovery does not falsify latest-only allocation evidence');
 assert.equal(inspectCompletedTurn('https://chatgpt.com/c/probe-recovery').recoveryTimeline,undefined,'metadata-only probes never expose sent text');
 const window={notBefore:99000,notAfter:101000,userText:'Message 0',submittedText:'Serialized Message 0'};
 assert.equal(inspectCompletedTurn('https://chatgpt.com/c/probe-recovery',true,null,window).userId,'user-0');
 assert.equal(inspectCompletedTurn('https://chatgpt.com/c/probe-recovery',true,null,{...window,notBefore:100001}).ok,false);
 assert.equal(inspectCompletedTurn('https://chatgpt.com/c/probe-recovery',true,null,{...window,userText:'Different',submittedText:'Also different'}).ok,false);
 entries[1].timestampTurns[0].sentAtMs=100000;entries[1].turn.items[0].message='Message 0';
 assert.equal(inspectCompletedTurn('https://chatgpt.com/c/probe-recovery',true,null,window).reason,'historical-user-ambiguous');
 entries[1].timestampTurns[0].sentAtMs=120000;entries[1].turn.items[0].message='Message 1';
 entries[1].conversationId='other';assert.equal(inspectCompletedTurn('https://chatgpt.com/c/probe-recovery',true,null,100000).recoveryTimeline,null);
 entries[1].conversationId=entries[0].conversationId;entries[1].isReadOnly=true;
 assert.equal(inspectCompletedTurn('https://chatgpt.com/c/probe-recovery',true,null,100000).recoveryTimeline,null);
 entries[1].isReadOnly=false;
 entries[1].timestampTurns[0].sentAtMs=100005;
 assert.equal(inspectCompletedTurn('https://chatgpt.com/c/probe-recovery',true,null,100000).ok,false,'ambiguous time alone remains refused');
 const matched=inspectCompletedTurn('https://chatgpt.com/c/probe-recovery',true,null,100000,null,'Message 0');
 assert.equal(matched.userId,'user-0');assert.equal(matched.historicalUserBound,true,'exact text disambiguates native historical user');
 entries[1].timestampTurns[0].sentAtMs=120000;
 entries[1].timestampTurns.push({role:'user',sentAtMs:140000});
 entries[1].turn.items.push({type:'user-message',messageId:'user-2',message:'Message 2'});
 rows[1].insertAdjacentHTML('beforeend','<div data-chatgpt-search-unit-key="turn-1:1:user"></div>');
 const aggregate=inspectCompletedTurn('https://chatgpt.com/c/probe-recovery',true,null,120000,null,'Message 1');
 assert.equal(aggregate.isLatest,true);assert.equal(aggregate.userId,'user-1');assert.equal(aggregate.historicalUserBound,true,
   'historical-user proof is independent from latest aggregate identity');
 // Current ChatGPT rows can use the first native message ID rather than the
 // aggregate entry ID. Later manual messages still belong to that same row.
 for(const [i,row] of rows.entries()) {
  row.setAttribute('data-content-search-turn-key','user-'+i);
  for(const unit of row.querySelectorAll('[data-chatgpt-search-unit-key]'))
   unit.setAttribute('data-chatgpt-search-unit-key',unit.getAttribute('data-chatgpt-search-unit-key')!.replace('turn-'+i,'user-'+i));
  row.querySelector('[data-chatgpt-search-unit-key]')!.setAttribute('data-chatgpt-search-message-ids','user-'+i);
 }
 assert.equal(inspectCompletedTurn('https://chatgpt.com/c/probe-recovery',true).userId,'user-2');
 assert.equal(inspectCompletedTurn('https://chatgpt.com/c/probe-recovery',false,'/c/probe-recovery|user-0:0:user').absentPromptKey,null,
   'a retained first-message row identity must not be declared absent');
 const messageRow=inspectCompletedTurn('https://chatgpt.com/c/probe-recovery',true,null,120000,null,'Message 1');
 assert.equal(messageRow.userId,'user-1');assert.equal(messageRow.historicalUserBound,true);
 assert.deepEqual(messageRow.recoveryTimeline.map((x:any)=>x.userId),['user-0','user-1','user-2']);
 {
  const duplicate=rows[0].cloneNode(true) as HTMLElement;
  for(const element of [duplicate,...duplicate.querySelectorAll('*')])Object.assign(element,{getClientRects:()=>[{width:10,height:10}]});
  duplicate.querySelector('[data-chatgpt-search-unit-key]')!.setAttribute('data-chatgpt-search-message-ids','wrong-user');
  rows[0].before(duplicate);
  assert.equal(inspectCompletedTurn('https://chatgpt.com/c/probe-recovery',true,null,100000).reason,'historical-row-ambiguous',
    'a malformed visible duplicate cannot disappear from the candidate count');
  const latest=inspectCompletedTurn('https://chatgpt.com/c/probe-recovery',true,null,120000,null,'Message 1');
  assert.equal(latest.ok,true);assert.equal(latest.recoveryTimeline,null,'ambiguous older row invalidates the timeline, not the exact current message');
  duplicate.hidden=true;
  assert.equal(inspectCompletedTurn('https://chatgpt.com/c/probe-recovery',true,null,100000).ok,true,'ordinary timestamp proof still ignores hidden retained copies');
  duplicate.remove();
 }
 rows[1].setAttribute('data-content-search-turn-key','unrelated-message');
 assert.equal(inspectCompletedTurn('https://chatgpt.com/c/probe-recovery',true).ok,false,'unrelated row cannot bind the latest native entry');
 rows[1].setAttribute('data-content-search-turn-key','user-1');
 rows[1].querySelector('[data-chatgpt-search-unit-key]')!.setAttribute('data-chatgpt-search-message-ids','unrelated-id');
 assert.equal(inspectCompletedTurn('https://chatgpt.com/c/probe-recovery',true).ok,false,'row alias needs the exact native first message ID');
 rows[1].querySelector('[data-chatgpt-search-unit-key]')!.setAttribute('data-chatgpt-search-message-ids','user-1');
 // Restore legacy keys for the remaining independent cases.
 for(const [i,row] of rows.entries()) {
  row.setAttribute('data-content-search-turn-key','turn-'+i);
  for(const unit of row.querySelectorAll('[data-chatgpt-search-unit-key]'))
   unit.setAttribute('data-chatgpt-search-unit-key',unit.getAttribute('data-chatgpt-search-unit-key')!.replace('user-'+i+':','turn-'+i+':'));
  row.querySelector('[data-chatgpt-search-unit-key]')!.removeAttribute('data-chatgpt-search-message-ids');
 }
 entries[1].isReadOnly=false;rows[0].remove();
 assert.equal(inspectCompletedTurn('https://chatgpt.com/c/probe-recovery',true,null,100000).ok,false,'unrendered history cannot authorize recovery');
 entries[0].conversationId=entries[1].conversationId='local-chatgpt:fixture';
 entries[0].turn.items.push({type:'chatgpt-automation'} as any);
 entries[1].turn.items=[{type:'assistant-message',messageId:'scheduled-result',message:'GOAL_COMPLETE'}];
 entries[1].turn.status='complete';
 rows[1].replaceChildren();
 entries[1].timestampTurns=[{role:'assistant',sentAtMs:160000}];
 const scheduledUrl='https://chatgpt.com/c/probe-recovery';
 const scheduled=inspectCompletedTurn(scheduledUrl,true,null,100000,null,'Message 0',true);
 assert.equal(scheduled.userId,'user-0');
 assert.equal(scheduled.recoveryTimeline.length,1);
 const anchor=inspectCompletedTurn(scheduledUrl,true,null,null,null,null,true);
 assert.equal(anchor.userId,'user-0');
 assert.equal(anchor.assistantCompleted,undefined,'scheduled output cannot finalize a Goal');
 assert.equal(inspectCompletedTurn(scheduledUrl,true).ok,false,'ordinary completion does not use scheduled recovery');
}finally{g.document=old.document;g.location=old.location;}
console.log('Composer recovery probe: native conversation identity, chronological rendered users, text opt-in, readonly and missing history fences passed.');
