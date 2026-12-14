import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
import {parseHTML} from 'linkedom';
type V=Record<string,any>;
const url='https://chatgpt.com/c/native-wait-fixture',chat='native-wait-fixture',uid='offscreen-native-user-001',payload='Exact synthetic saved objective';
function fixture() {
 const {document,window}=parseHTML('<html><body><main data-app-shell-active-page="true"><article data-content-search-turn-key="older-entry"><div data-chatgpt-search-unit-key="older-entry:0:user" data-chatgpt-search-message-ids="older-native-user-001">Older visible request</div></article></main></body></html>');
 Object.defineProperty(window.HTMLElement.prototype,'getClientRects',{value:()=>[{width:10,height:10}],configurable:true});
 Object.defineProperty(window,'getComputedStyle',{value:(node:any)=>({display:node.style?.display||'block',visibility:node.style?.visibility||'visible'}),configurable:true});
 const assistant:V={type:'assistant-message',messageId:'native-assistant-001',phase:'final_answer',completed:true,content:'::chatgpt-content-reference{fixture}',
  contentReferences:[{source_message_id:'native-assistant-001',source_message_status:'finished_successfully',source_streaming_animation_mode:'idle',model_dil_v2:{fallbackMarkdown:'Progress saved. TASK\\_WAIT 2. More context remains.'}}]};
 const user:V={type:'user-message',messageId:uid,serverMessageId:uid,message:payload};
 const earlier:V={id:'older-entry',conversationId:chat,isMostRecentTurn:false,isReadOnly:false,turn:{status:'complete',items:[{type:'user-message',messageId:'older-native-user-001',serverMessageId:'older-native-user-001',message:'Older visible request'}]}};
 const latest:V={id:'native-aggregate',conversationId:chat,isMostRecentTurn:true,isReadOnly:false,errorMessage:null,timestampTurns:[{role:'user',sentAtMs:1000001}],
  turn:{status:'complete',items:[user,{type:'chatgpt-reasoning-group'},assistant]}};
 const entries=[earlier,latest],controller:V={entries,isChatConversation:true,conversationId:chat,composerConversationId:chat,scrollStateConversationId:chat,
  isConversationFetching:false,isConversationLoading:false,loadError:null,isTurnActive:false,awaitingGptContinuation:false,showPendingLoadingMessage:false,
  isComposerDisabled:false,isSubmitDisabled:false,isWorkConversation:false,isSharedConversation:false};
 const row=document.querySelector('article')!,fiber:V={memoizedProps:{entries},return:{memoizedProps:controller,return:null}};
 const hostRoot:V={tag:3,return:null,stateNode:{},child:fiber.return};hostRoot.stateNode.current=hostRoot;
 fiber.return.child=fiber;fiber.return.return=hostRoot;
 Object.assign(row,{__reactFiber$fixture:fiber});
 const expected:V={userId:uid,userText:payload,promptKey:'/c/'+chat+'|'+uid+':0:user',userSentAtMs:1000001,startedAt:1000000,requestId:'native-request',requestSequence:12};
 const c=createContext({URL,document,location:{origin:'https://chatgpt.com',pathname:'/c/'+chat}});
 runInContext(readFileSync('extension/completion-probe.js','utf8'),c);
 const inspect=(patch:V={})=>{c.expected={...expected,...patch};return runInContext(`inspectNativeTaskWait('${url}',expected)`,c);};
 return {document,row,earlier,latest,entries,controller,user,assistant,expected,fiber,hostRoot,inspect,general:()=>runInContext(`inspectCompletedTurn('${url}',true)`,c)};
}
{
 const f=fixture();assert.equal(f.general().reason,'native-turn-missing','general completion still requires the mounted latest row');
 const n=f.inspect();assert.equal(n.ok,true);assert.equal(n.taskWaitNativeOnly,true);assert.equal(n.minutes,2);
 assert.equal(n.promptKey,f.expected.promptKey);assert.equal(n.assistantKey,uid+':2:assistant');assert.equal(n.assistantId,'native-assistant-001');
 assert.equal(n.taskWaitResponse,'Progress saved. TASK_WAIT 2. More context remains.');
 for(const key of ['goalResponse','goalRawExact','nativeVerified','assistantCompleted','assistantPhase','turnStatus','generating','hasError'])assert.equal(key in n,false,key+' supplies no general completion authority');
}
for(const kind of ['wire','typed']) {
 const f=fixture(),alias='local-chatgpt:accepted-alias';f.controller.conversationId=alias;f.controller.composerConversationId=alias;f.entries.forEach(e=>e.conversationId=alias);
 assert.equal(f.inspect().ok,false);assert.equal(f.inspect({sourceProof:{kind,url,userId:uid,requestId:'native-request',requestSequence:12,startedAt:1000000},conversationAlias:alias}).ok,true);
}
{
 const f=fixture();f.latest.turn.status='in_progress';f.assistant.completed=false;f.controller.isTurnActive=true;f.controller.isSubmitDisabled=true;
 assert.equal(f.inspect().ok,false);const n=f.inspect({mode:'user-identity'});assert.equal(n.ok,true);assert.equal(n.nativeRequestIdentityOnly,true);
 for(const key of ['taskWaitNativeOnly','assistantId','assistantKey','taskWaitResponse','minutes','goalResponse','turnStatus','assistantCompleted','generating'])assert.equal(key in n,false,key+' absent from user ACK capability');
}
console.log('Offscreen native WAIT: older mounted anchor, unchanged general refusal, finished bound DIL, independent alias proof and identity-only ACK passed.');

const badCases:[string,(f:ReturnType<typeof fixture>)=>void][]=[
 ['hidden-anchor',f=>{f.row.hidden=true;}],['inert-anchor',f=>{f.row.setAttribute('inert','');}],
 ['duplicate-anchor',f=>{f.row.after(f.row.cloneNode(true));}],
 ['malformed-anchor',f=>{f.row.querySelector('div')!.setAttribute('data-chatgpt-search-message-ids','different-user');}],
 ['unlinked-controller',f=>{f.fiber.memoizedProps.entries=[...f.entries];}],
 ['wrong-controller-chat',f=>{f.controller.conversationId='other';}],['wrong-composer',f=>{f.controller.composerConversationId='other';}],
 ['wrong-scroll-chat',f=>{f.controller.scrollStateConversationId='other';}],
 ['fetching',f=>{f.controller.isConversationFetching=true;}],['loading',f=>{f.controller.isConversationLoading=true;}],
 ['load-error',f=>{f.controller.loadError={message:'synthetic'};}],['missing-load-proof',f=>{delete f.controller.loadError;}],
 ['legacy-conflict',f=>{f.controller.hasLoadError=true;}],['shared',f=>{f.controller.isSharedConversation=true;}],['work',f=>{f.controller.isWorkConversation=true;}],
 ['active',f=>{f.controller.isTurnActive=true;}],['continuation',f=>{f.controller.awaitingGptContinuation=true;}],
 ['pending',f=>{f.controller.showPendingLoadingMessage=true;}],['disabled',f=>{f.controller.isSubmitDisabled=true;}],
 ['readonly',f=>{f.latest.isReadOnly=true;}],['not-latest',f=>{f.latest.isMostRecentTurn=false;}],
 ['duplicate-latest',f=>{f.earlier.isMostRecentTurn=true;}],['duplicate-user',f=>{f.earlier.turn.items.push({...f.user});}],
 ['wrong-raw-id',f=>{f.user.messageId='different-native-user-001';}],['no-server-id',f=>{delete f.user.serverMessageId;}],
 ['wrong-text',f=>{f.user.message='Changed payload';}],['old-clock',f=>{f.latest.timestampTurns[0].sentAtMs=1;}],
 ['clock-missing',f=>{f.latest.timestampTurns=[];}],['pending-user',f=>{f.user.steeringStatus='pending';}],
 ['newer-user',f=>{f.latest.turn.items.push({type:'user-message',messageId:'newer-native-user-001',serverMessageId:'newer-native-user-001',message:payload});}],
 ['in-progress',f=>{f.latest.turn.status='in_progress';}],['native-error',f=>{f.latest.errorMessage='synthetic failure';}],
 ['automation',f=>{f.latest.turn.automation={};}],['not-completed',f=>{f.assistant.completed=false;}],
 ['analysis-phase',f=>{f.assistant.phase='analysis';}],['later-analysis',f=>{f.latest.turn.items.push({type:'assistant-message',messageId:'later-analysis',phase:'analysis',completed:false});}],
 ['wrong-DIL-source',f=>{f.assistant.contentReferences[0].source_message_id='different-assistant';}],
 ['DIL-source-streaming',f=>{f.assistant.contentReferences[0].source_message_status='in_progress';}],
 ['DIL-source-missing',f=>{delete f.assistant.contentReferences[0].source_message_status;}],
 ['DIL-animation',f=>{f.assistant.contentReferences[0].source_streaming_animation_mode='streaming';}],
 ['DIL-inner-conflict',f=>{f.assistant.contentReferences[0].model_dil_v2.status='in_progress';}],
 ['DIL-overflow',f=>{f.assistant.contentReferences=Array.from({length:65},()=>f.assistant.contentReferences[0]);}],
 ['DIL-large',f=>{f.assistant.contentReferences[0].model_dil_v2.fallbackMarkdown='x'.repeat(2000001);}],
 ['terminal-only',f=>{f.assistant.content='GOAL_COMPLETE';}],
 ['legacy-terminal',f=>{f.assistant.content='GOAL_COMPLETE\n\nИтог:\n- TASK_WAIT 1';}],
 ['escaped-code',f=>{f.assistant.content='`TASK\\_WAIT 1`';}],['fraction',f=>{f.assistant.content='TASK_WAIT 1/2';}],
 ['controller-conflict',f=>{f.fiber.return.return={memoizedProps:{...f.controller,isTurnActive:true},return:null};}]
];
for(const [name,change] of badCases) {const f=fixture();change(f);assert.equal(f.inspect().ok,false,name);}
for(const change of [{userId:'wrong-native-user-001'},{userText:'Wrong payload'},{promptKey:'/c/'+chat+'|wrong:0:user'},
 {userSentAtMs:1000002},{startedAt:1},{mode:'general-completion'}])assert.equal(fixture().inspect(change).ok,false,JSON.stringify(change));
for(const change of [{}, {sourceProof:{kind:'wire',url:'https://chatgpt.com/c/other',userId:uid,requestId:'native-request',requestSequence:12,startedAt:1000000}},
 {sourceProof:{kind:'wire',url,userId:'other-native-user-001',requestId:'native-request',requestSequence:12,startedAt:1000000}},
 {sourceProof:{kind:'wire',url,userId:uid,requestId:'other-request',requestSequence:12,startedAt:1000000}},
 {sourceProof:{kind:'wire',url,userId:uid,requestId:'native-request',requestSequence:13,startedAt:1000000}}]) {
 const f=fixture(),alias='local-chatgpt:accepted-alias';f.controller.conversationId=alias;f.controller.composerConversationId=alias;f.entries.forEach(e=>e.conversationId=alias);
 assert.equal(f.inspect(change).ok,false,'alias lacks exact independent immutable source');
}
{
 const f=fixture();delete f.controller.loadError;f.controller.hasLoadError=false;assert.equal(f.inspect().ok,true,'explicit legacy no-error controller is supported');
 const before=f.inspect();f.assistant.contentReferences[0].model_dil_v2.fallbackMarkdown='Different body. TASK_WAIT 2';const after=f.inspect();
 assert.equal(before.assistantId,after.assistantId);assert.equal(before.minutes,after.minutes);assert.notEqual(before.taskWaitResponse,after.taskWaitResponse,'same-minutes mutation remains visible to the worker full-body digest');
}
console.log('Offscreen WAIT negative matrix: controller/UID/payload/clock/steering/source/DIL/terminal/ambiguity guards fail closed.');

for(const kind of ['wire','typed']) {
 const f=fixture(),proof={kind,url,userId:uid,requestId:'native-request',requestSequence:12,startedAt:1000000};
 const first={type:'user-message',messageId:'steering-original-user-001',serverMessageId:'steering-original-user-001',message:'Earlier request'};
 f.latest.turn.items=[first,{type:'assistant-message',messageId:'earlier-answer',phase:'final_answer',completed:true},f.user,f.assistant];
 f.latest.timestampTurns=[{role:'user',sentAtMs:1000001}];
 const promptKey='/c/'+chat+'|'+first.messageId+':2:user';
 assert.equal(f.inspect({promptKey,sourceProof:proof}).ok,false,'do not borrow the first user timestamp');
 assert.equal(f.inspect({promptKey,userSentAtMs:null}).ok,false,'missing native clock needs independent captured source');
 const n=f.inspect({promptKey,userSentAtMs:null,sourceProof:proof});assert.equal(n.ok,true);assert.equal(n.userSentAtMs,null);assert.equal(n.lastUserSentAtMs,null);
 assert.equal(f.inspect({promptKey,userSentAtMs:null,sourceProof:proof,mode:'user-identity'}).ok,false,'ACK mode requires a finite native user clock');
 f.user.sentAtMs=1000001;assert.equal(f.inspect({promptKey,userSentAtMs:null,sourceProof:proof}).ok,false,'finite native time cannot contradict expected explicit null');
}
console.log('Offscreen captured steering: explicit null WAIT clock needs immutable source proof; no borrowed time or no-clock ACK.');

{
 const f=fixture(),sourceProof={kind:'wire',url,userId:uid,requestId:'native-request',requestSequence:12,startedAt:1000000};
 f.latest.timestampTurns[0].sentAtMs=1000839.301;const before=structuredClone(f.expected);
 assert.equal(f.inspect({sourceProof}).ok,false,'finite hydration is opt-in, not a generic clock relaxation');
 const n=f.inspect({allowClockHydration:true,sourceProof});assert.equal(n.ok,true);assert.equal(n.userSentAtMs,1000839.301);assert.equal(n.lastUserSentAtMs,1000839.301);
 assert.deepEqual(f.expected,before,'the captured clock is never changed');
 assert.equal(f.inspect({allowClockHydration:true,sourceProof,mode:'user-identity'}).ok,false,'ACK remains strict on its captured finite clock');
 for(const patch of [{sourceProof:undefined},{sourceProof:{...sourceProof,requestId:'different-request'}},{userSentAtMs:null},{userSentAtMs:undefined},
  {userSentAtMs:900000},{startedAt:undefined},{userText:'Different payload'},{userId:'different-native-user-001'}])
  assert.equal(f.inspect({allowClockHydration:true,sourceProof,...patch}).ok,false,'hydration requires every exact independent request/payload field');
 f.latest.timestampTurns[0].sentAtMs=1010001;assert.equal(f.inspect({allowClockHydration:true,sourceProof}).ok,false,'fresh native clock must remain inside request window');
 f.latest.timestampTurns[0].sentAtMs=1009000;assert.equal(f.inspect({allowClockHydration:true,sourceProof,userSentAtMs:991000}).ok,false,'opposite ends of request window cannot exceed native clock skew');
 f.latest.timestampTurns=[];assert.equal(f.inspect({allowClockHydration:true,sourceProof}).ok,false,'finite-to-null is refused');
}
console.log('Offscreen native clock hydration: opt-in WAIT-only finite clocks stay in exact source/request window; no consent mutation or null/ACK widening.');

{
 const f=fixture(),currentController=f.fiber.return,currentHosts=[f.fiber];
 for(let i=1;i<3;i++) {
  const id='mounted-older-'+i,userId='mounted-older-user-00'+i,row=f.row.cloneNode(true) as any;
  row.setAttribute('data-content-search-turn-key',id);row.querySelector('div').setAttribute('data-chatgpt-search-unit-key',id+':0:user');
  row.querySelector('div').setAttribute('data-chatgpt-search-message-ids',userId);f.row.after(row);
  f.entries.splice(i,0,{...f.earlier,id,turn:{status:'complete',items:[{type:'user-message',messageId:userId,serverMessageId:userId,message:'Older request '+i}]}});
  currentHosts.push({memoizedProps:{entries:f.entries},return:currentController,stateNode:row});
 }
 currentController.child=currentHosts[0];currentHosts.forEach((host,i)=>{host.sibling=currentHosts[i+1]||null;});
 for(let i=0;i<3;i++) {
  const current=currentHosts[i],row=i===0?f.row:current.stateNode,staleEntries=structuredClone(f.entries);
  staleEntries.at(-1)!.turn.items.at(-1)!.content='Stale differing body TASK_WAIT 99';
  const staleController:V={memoizedProps:{...f.controller,entries:staleEntries}},staleRoot:V={tag:3,stateNode:f.hostRoot.stateNode,return:null,child:staleController};
  const stale:V={memoizedProps:{entries:staleEntries},return:staleController};staleController.child=stale;staleController.return=staleRoot;
  current.alternate=stale;stale.alternate=current;row.__reactFiber$fixture=i===0?stale:current;
 }
 const n=f.inspect();assert.equal(n.ok,true);assert.equal(n.minutes,2,'mixed retained pointers select only the shared current controller');
 assert.equal(n.taskWaitResponse,'Progress saved. TASK_WAIT 2. More context remains.');assert.equal(f.general().reason,'native-turn-missing');
}
{
 const f=fixture(),row=f.row.cloneNode(true) as any,id='other-current-anchor',otherUid='other-current-user-001';
 row.setAttribute('data-content-search-turn-key',id);row.querySelector('div').setAttribute('data-chatgpt-search-unit-key',id+':0:user');
 row.querySelector('div').setAttribute('data-chatgpt-search-message-ids',otherUid);f.row.after(row);
 const entries=structuredClone(f.entries);entries[0]={...entries[0],id,turn:{status:'complete',items:[{type:'user-message',messageId:otherUid}]}};
 entries.at(-1)!.turn.items.at(-1)!.content='Different CURRENT body TASK_WAIT 9';
 const controller:V={memoizedProps:{...f.controller,entries}},host:V={memoizedProps:{entries},return:controller};
 const root:V={tag:3,stateNode:{},child:controller,return:null};root.stateNode.current=root;controller.child=host;controller.return=root;
 row.__reactFiber$fixture=host;assert.equal(f.inspect().reason,'wait-controller-ambiguous','different current snapshots still refuse even with identical latest IDs');
}
{
 const f=fixture();let child=f.fiber.return;
 for(let i=0;i<350;i++){const parent:V={memoizedProps:{},child,return:null};child.return=parent;child=parent;}
 f.hostRoot.child=child;child.return=f.hostRoot;assert.equal(f.inspect().ok,true,'current root beyond the old 64-depth controller scan remains proven');
}
for(const mutate of [
 (f:ReturnType<typeof fixture>)=>{f.hostRoot.stateNode.current={};},
 (f:ReturnType<typeof fixture>)=>{f.fiber.return.child={};},
 (f:ReturnType<typeof fixture>)=>{f.fiber.return.return=f.fiber;f.fiber.child=f.fiber.return;},
 (f:ReturnType<typeof fixture>)=>{let child=f.fiber.return;for(let i=0;i<512;i++){const parent:V={child,return:null};child.return=parent;child=parent;}f.hostRoot.child=child;child.return=f.hostRoot;},
 (f:ReturnType<typeof fixture>)=>{const alternate:V={memoizedProps:{entries:f.entries},return:f.fiber.return};f.fiber.sibling=alternate;f.fiber.alternate=alternate;},
 (f:ReturnType<typeof fixture>)=>{const sibling:V={};sibling.sibling=sibling;f.fiber.return.child=sibling;}
]) {const f=fixture();mutate(f);assert.equal(f.inspect().ok,false,'unproven/ambiguous/cyclic/overdeep current branches refuse');}
{
 const f=fixture();let sibling:V=f.fiber;for(let i=0;i<50000;i++)sibling={sibling};f.fiber.return.child=sibling;
 assert.equal(f.inspect().reason,'wait-fiber-limit','all rows/branches share one bounded traversal budget');
}
console.log('Offscreen current React proof: mixed stale host pointers converge on exact current controller; membership, root, ambiguity, depth and shared-work limits fail closed.');
