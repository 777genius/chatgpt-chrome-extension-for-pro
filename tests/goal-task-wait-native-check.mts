import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
import {parseHTML} from 'linkedom';
function probe(body:string,dil=false,bound=true) {
 const {document,window}=parseHTML('<html><body><main data-app-shell-active-page="true"><article data-content-search-turn-key="user"><div data-chatgpt-search-unit-key="user:0:user" data-chatgpt-search-message-ids="user">Synthetic objective</div><div data-chatgpt-search-unit-key="user:1:assistant" data-chatgpt-search-message-ids="answer"><div class="markdown">Waiting</div></div></article></main></body></html>');
 const assistant={type:'assistant-message',messageId:'answer',phase:'final_answer',completed:true,content:dil?'::chatgpt-content-reference{fixture}':body,
  ...(dil?{contentReferences:[{source_message_id:bound?'answer':'other',model_dil_v2:{fallbackMarkdown:body}}]}:{})};
 const entries=[{id:'user',conversationId:'task-wait-native',isMostRecentTurn:true,isReadOnly:false,timestampTurns:[{role:'user',sentAtMs:1000000}],turn:{status:'complete',items:[{type:'user-message',messageId:'user',message:'Synthetic objective'},assistant]}}];
 Object.assign(document.querySelector('article')!,{__reactFiber$fixture:{memoizedProps:{entries},return:null}});
 Object.defineProperty(window.HTMLElement.prototype,'getClientRects',{value:()=>[{width:10,height:10}],configurable:true});
 Object.defineProperty(window,'getComputedStyle',{value:()=>({display:'block',visibility:'visible'}),configurable:true});
 const c=createContext({URL,Date,document,location:{origin:'https://chatgpt.com',pathname:'/c/task-wait-native'}});
 for(const file of ['goal-policy','completion-probe'])runInContext(readFileSync('extension/'+file+'.js','utf8'),c);
 return runInContext("(()=>{const n=inspectCompletedTurn('https://chatgpt.com/c/task-wait-native',true);return {native:n,minutes:ChatGPTGoalPolicy.taskWaitMinutes(n.goalResponse)};})()",c);
}
for(const text of ['TASK\\_WAIT 2','`TASK\\_WAIT 2`','Prose TASK\\_WAIT 2 then continue']) {
 const plain=probe(text);assert.equal(plain.native.ok,true);assert.equal(plain.native.goalResponse,text);assert.equal(plain.minutes,null);
 const nativeDIL=probe(text,true);assert.equal(nativeDIL.minutes,2);assert.equal(nativeDIL.native.goalResponse,text.replace('TASK\\_WAIT','TASK_WAIT'));
 assert.equal(probe(text,true,false).minutes,null,'unbound fallback cannot normalize the escaped token');
}
assert.equal(probe('TASK_WAIT 3').minutes,3);
console.log('TASK_WAIT native DIL-only normalization and literal escaped text/code checks passed');
