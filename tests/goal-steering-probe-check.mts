import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {parseHTML} from 'linkedom';
const {inspectCompletedTurn}=createRequire(import.meta.url)('../extension/completion-probe.js');
const url='https://chatgpt.com/c/synthetic-steering';
const {document}=parseHTML('<section data-app-shell-active-page="true"><article data-content-search-turn-key="first-user"><div data-chatgpt-search-unit-key="first-user:0:user" data-chatgpt-search-message-ids="first-user"></div><div data-chatgpt-search-unit-key="first-user:1:assistant" data-chatgpt-search-message-ids="old-final"><p>GOAL_COMPLETE</p></div><div data-chatgpt-search-unit-key="first-user:2:user" data-chatgpt-search-message-ids="new-user"></div></article></section>');
const entry:any={id:'aggregate',conversationId:'synthetic-steering',isMostRecentTurn:true,isReadOnly:false,timestampTurns:[{role:'user',sentAtMs:1000}],turn:{status:'complete',items:[
 {type:'user-message',messageId:'first-user',message:'Original'},
 {type:'assistant-message',messageId:'old-final',phase:'final_answer',completed:true,content:'GOAL_COMPLETE'},
 {type:'user-message',messageId:'new-user',serverMessageId:'new-user',message:'Continue objective',sentAtMs:null,steeringStatus:'pending'}]}};
for(const node of document.querySelectorAll('*'))Object.assign(node,{getClientRects:()=>[{}]});
(document.querySelector('article') as any).__reactFiber$test={memoizedProps:{entries:[entry]},return:null};
const g=globalThis as any,old={document:g.document,location:g.location};g.document=document;g.location={origin:'https://chatgpt.com',pathname:'/c/synthetic-steering'};
try {
 const probe=()=>inspectCompletedTurn(url,true);
 const pending=probe();assert.equal(pending.ok,true);assert.equal(pending.userId,'new-user');
 assert.equal(pending.lastUserSentAtMs,null);assert.equal(pending.userSentAtMs,null,'queued steering has no per-message timestamp; original group time is not its time');
 assert.equal(pending.nativeUserRequestIdentity,true);assert.equal(pending.assistantCompleted,false);assert.equal(pending.assistantId,'');assert.equal(pending.goalResponse,'');
 entry.turn.items[2].steeringStatus=undefined;
 assert.equal(probe().assistantCompleted,false,'an earlier final cannot complete a later user even after pending clears');
 entry.turn.items.push({type:'assistant-message',messageId:'new-final',phase:'final_answer',completed:true,content:'Finished'});
 document.querySelector('article')!.insertAdjacentHTML('beforeend','<div data-chatgpt-search-unit-key="first-user:3:assistant" data-chatgpt-search-message-ids="new-final"></div>');
 assert.equal(probe().assistantId,'new-final');assert.equal(probe().assistantCompleted,true);
 entry.turn.items[2].sentAtMs=9000;assert.equal(probe().userSentAtMs,9000,'an exact per-message timestamp is preferred');
 document.querySelector('[data-chatgpt-search-message-ids="new-user"]')!.setAttribute('data-chatgpt-search-message-ids','wrong');
 assert.equal(probe().nativeUserRequestIdentity,false,'request identity requires exact native/DOM message IDs');
}finally{g.document=old.document;g.location=old.location;}
console.log('Steering probe: no borrowed timestamps or earlier answers; exact current native/DOM identity and per-message time passed.');
