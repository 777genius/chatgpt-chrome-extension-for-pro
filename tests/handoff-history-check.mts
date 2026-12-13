import assert from 'node:assert/strict';import{readFileSync}from'node:fs';import{createContext,runInContext}from'node:vm';import{parseHTML}from'linkedom';
const ctx=createContext({URL});runInContext(readFileSync('extension/goal-policy.js','utf8'),ctx);runInContext(readFileSync('extension/handoff-history.js','utf8'),ctx);const select=(m:any[],e:any[])=>JSON.parse(JSON.stringify(ctx.ChatGPTHandoffHistory.select(m,e,'https://chatgpt.com/c/source')));
const canFilter=ctx.ChatGPTHandoffHistory.canFilter;
const compacted=[{sequence:2,recordedAt:100},{sequence:5,recordedAt:1000000},{sequence:6,recordedAt:1000100},{sequence:7,recordedAt:1000200}];
const recent=[{role:'user',text:'Task',sentAtMs:1120000},{role:'assistant',text:'Progress'}];
const compactMeta={sequence:7,journalFloor:5,journalPrunedCount:3};
assert.equal(canFilter(recent,compacted,compactMeta),true,'contiguous retained suffix and recent native user support safe filtering');
assert.equal(canFilter(recent,compacted.filter((e:any)=>e.sequence!==6),compactMeta),false,'a gap after the floor never authorizes handoff');
assert.equal(canFilter(recent,compacted,{...compactMeta,journalPrunedCount:2}),false,'pruned count must match retained prefix');
assert.equal(canFilter([{role:'user',sentAtMs:1119999}],compacted,compactMeta),false,'messages near the compaction boundary remain untrusted');
assert.equal(canFilter([{role:'user'}],compacted,compactMeta),false,'missing native timestamp never authorizes handoff');
assert.equal(canFilter(recent,[...compacted,compacted.at(-1)],compactMeta),false,'duplicate events invalidate the suffix');
assert.equal(canFilter([{role:'user'}],[{sequence:1},{sequence:2}],{sequence:2}),true,'uncompacted complete history does not require timestamps');
const sourceUrl='https://chatgpt.com/c/source',op='automatic',tabId=1,events=[{kind:'retry.send_intent',operationId:op,sourceUrl,tabId},{kind:'send.authorized',operationId:op,sourceUrl,tabId},{kind:'send.dispatched',operationId:op,sourceUrl,tabId,text:'доделай е2е'},{kind:'request.started',operationId:op,sourceUrl,tabId,eventAt:100000}];
const messages=[{role:'user',id:'manual',text:'доделай е2е',sentAtMs:50000},{role:'assistant',id:'a',text:'Detailed progress'}, {role:'user',id:'auto',text:'доделай е2е',sentAtMs:100050},{role:'assistant',id:'blocked',text:'GOAL_BLOCKED'}, {role:'assistant',id:'quoted',text:'The marker GOAL_BLOCKED appears in this explanation.'},{role:'user',id:'new',text:'Why?',sentAtMs:150000}];
assert.deepEqual(select(messages,events).map((x:any)=>x.id),['manual','a','quoted','new'],'exclude only positively matched automatic send and exact marker');
const markdownMarkers=[{role:'assistant',id:'complete',text:'GOAL\\_COMPLETE'},
 {role:'assistant',id:'blocked',text:'GOAL\\_BLOCKED'},
 {role:'assistant',id:'explanation',text:'Explanation: GOAL\\_BLOCKED'}];
assert.deepEqual(select(markdownMarkers,[]).map((x:any)=>x.id),['explanation'],'escaped standalone Markdown markers are excluded without removing explanations');
assert.ok(select(messages,[]).some((x:any)=>x.id==='auto'),'missing journal evidence preserves matching text');
assert.ok(select(messages,events.filter(e=>e.kind!=='retry.send_intent')).some((x:any)=>x.id==='auto'),'a handoff payload without a retry or Goal intent is retained');
const initialEvents=events.map(e=>e.kind==='retry.send_intent'?{...e,kind:'goal.send_intent'}:e);
assert.ok(select(messages,[...initialEvents,{kind:'goal.started',operationId:op,sourceUrl,tabId}]).some((x:any)=>x.id==='auto'),
 'a user-authored initial Goal is retained even when the extension sent it');
assert.ok(select(messages,[...events,{kind:'request.started',operationId:null,sourceUrl,tabId,eventAt:100001}]).some((x:any)=>x.id==='auto'),'ambiguous nearby manual send preserves text');
const noTime=messages.map(x=>x.id==='auto'?{...x,sentAtMs:undefined,promptKey:'/c/source|native:0:user'}:x);
assert.ok(!select(noTime,[...events,{kind:'retry.confirmed',operationId:op,sourceUrl,tabId,promptKey:'/c/source|native:0:user'}]).some((x:any)=>x.id==='auto'),'exact confirmed native prompt identity works without a timestamp');
assert.ok(select(noTime,[...events,{kind:'retry.confirmed',operationId:op,sourceUrl,tabId,promptKey:'/c/source|other:0:user'}]).some((x:any)=>x.id==='auto'),'a different prompt identity never suppresses a user message');
const many=Array.from({length:70},(_,i)=>[{role:'user',id:'u'+i,text:'User '+i},{role:'assistant',id:'a'+i,text:'Answer '+i}]).flat();const result=select(many,[]);assert.equal(result.length,10);assert.equal(result[0].id,'u65');assert.equal(result.at(-1).id,'a69');
const progress=[{role:'user',id:'task',text:'Task'},...Array.from({length:12},(_,i)=>({role:'assistant',id:'p'+i,text:'Progress '+i}))];
assert.deepEqual(select(progress,[]).map((x:any)=>x.id),['task',...Array.from({length:9},(_,i)=>'p'+(i+3))],'retain the latest user request alongside recent progress within the limit');
assert.equal(ctx.ChatGPTHandoffHistory.select(progress,[],sourceUrl,0).length,0,'zero limit never forwards the entire history');
// Exercise the boundary from the native error's React history to the worker
// filter, including a user-authored Goal sent by the extension itself.
const dom=parseHTML('<aside role="alert" class="text-danger"><button>New chat</button></aside>');
const entries=Array.from({length:25},(_,i)=>({id:'turn-'+i,turn:{items:[
 {type:'user-message',messageId:'native-u'+i,message:'User '+i},
 {type:'assistant-message',messageId:'native-a'+i,phase:'final_answer',content:'Answer '+i}]} }));
entries.push({id:'turn-auto',turn:{items:[{type:'user-message',messageId:'native-auto',message:'доделай е2е'},
 {type:'assistant-message',messageId:'native-marker',phase:'final_answer',content:'GOAL\\_BLOCKED'}]}} as any);
const button=dom.document.querySelector('button')! as any;
button.__reactFiber$test={memoizedProps:{children:{props:{id:'chatgptConversations.responseError.startNewChat'}}},return:{memoizedProps:{entries,isChatConversation:true,conversationId:'source',isConversationFetching:false,isConversationLoading:false,hasLoadError:false},return:null}};
const nativeCtx=createContext({document:dom.document,URL,location:{pathname:'/c/source'}});
runInContext(readFileSync('extension/page-probe.js','utf8'),nativeCtx);
const captured=JSON.parse(JSON.stringify(runInContext('inspectChatError(0,true)',nativeCtx)));
assert.equal(captured.action,'new-chat');assert.equal(captured.incomplete,false);
// Modern ChatGPT exposes an explicit null loadError instead of hasLoadError.
// Readiness still requires native idle flags and the exact conversation.
const historyProps=button.__reactFiber$test.return.memoizedProps;
const originalHistoryProps={...historyProps};
function captureReadiness(extra:Record<string,unknown>,remove:string[]=[]) {
 Object.keys(historyProps).forEach(key=>delete historyProps[key]);
 Object.assign(historyProps,originalHistoryProps,extra);
 for(const key of remove)delete historyProps[key];
 return JSON.parse(JSON.stringify(runInContext('inspectChatError(0,true)',nativeCtx)));
}
const modernReady=captureReadiness({loadError:null},['hasLoadError']);
assert.equal(modernReady.historyLoaded,true,'explicit modern no-load-error with idle native history permits capture');
assert.equal(modernReady.incomplete,false,'loaded terminal history must reach handoff admission');
assert.deepEqual(select(modernReady.messages,[]).map((item:any)=>item.id),select(captured.messages,[]).map((item:any)=>item.id),
 'modern readiness retains the same ten ordered messages');
for(const [extra,remove] of [
 [{},['hasLoadError']],
 [{loadError:undefined},['hasLoadError']],
 [{loadError:false},['hasLoadError']],
 [{loadError:{message:'history failed'}},['hasLoadError']],
 [{loadError:null,hasLoadError:true},[]],
 [{loadError:{message:'history failed'},hasLoadError:false},[]],
 [{loadError:null,hasLoadError:undefined},[]],
 [{loadError:null,isConversationFetching:true},['hasLoadError']],
 [{loadError:null,isConversationLoading:true},['hasLoadError']],
 [{loadError:null,isConversationFetching:undefined},['hasLoadError']],
 [{loadError:null,conversationId:'different'},['hasLoadError']]
] as [Record<string,unknown>,string[]][]) {
 const unready=captureReadiness(extra,remove);
 assert.notEqual(unready.historyLoaded,true,'unknown, conflicting, active, or foreign native history stays unready');
 assert.equal(unready.incomplete,true,'unready native history never authorizes a transfer');
}
captureReadiness({});

// A recovery banner can retain a native latest-turn binding while the
// rendered user row is virtualized. History capture must carry that binding.
const recoveryDom=parseHTML('<div data-content-search-turn-key="last-turn"><div role="status"><span class="text-chatgpt-recovery">Interrupted</span><button>New chat</button></div></div>');
const recoveryButton=recoveryDom.document.querySelector('button')! as any;
for(const node of recoveryDom.document.querySelectorAll('*'))Object.assign(node,{getClientRects:()=>[{width:240,height:32}]});
const latest={id:'last-turn',isMostRecentTurn:true,isReadOnly:false,turn:{items:[{type:'user-message',messageId:'last-user',message:'Latest task'}]}};
recoveryButton.__reactFiber$test={memoizedProps:{children:{props:{id:'chatgptConversations.responseError.startNewChat'}}},return:{memoizedProps:{entries:[latest],isChatConversation:true,conversationId:'source',isConversationFetching:false,isConversationLoading:false,hasLoadError:false},return:null}};
const recoveryCtx=createContext({document:recoveryDom.document,URL,location:{pathname:'/c/source',origin:'https://chatgpt.com'}});
runInContext(readFileSync('extension/page-probe.js','utf8'),recoveryCtx);
const bound=JSON.parse(JSON.stringify(runInContext('inspectChatError(0,true)',recoveryCtx)));
assert.equal(bound.action,'new-chat');assert.equal(bound.recoveryBinding?.userId,'last-user');assert.equal(bound.recoveryBinding?.entryId,'last-turn');
latest.isReadOnly=true;
assert.equal(runInContext('inspectChatError(0,true)',recoveryCtx).recoveryBinding,null,'a read-only turn cannot provide a recovery binding');
const autoEvents=[...events,{kind:'retry.confirmed',operationId:op,sourceUrl,tabId,userId:'native-auto'}];
const initialOp='initial-goal',initialEvents2=[{kind:'goal.started',operationId:initialOp,sourceUrl,tabId},
 {kind:'goal.send_intent',operationId:initialOp,sourceUrl,tabId},{kind:'send.authorized',operationId:initialOp,sourceUrl,tabId},
 {kind:'send.dispatched',operationId:initialOp,sourceUrl,tabId,text:'User 10'},
 {kind:'request.started',operationId:initialOp,sourceUrl,tabId,eventAt:300000},
 {kind:'goal.confirmed',operationId:initialOp,sourceUrl,tabId,userId:'native-u10'}];
const filtered=select(captured.messages,[...autoEvents,...initialEvents2]);
assert.equal(filtered.length,10);assert.deepEqual(filtered.map((x:any)=>x.id),Array.from({length:5},(_,i)=>['native-u'+(i+20),'native-a'+(i+20)]).flat(),'retain the ten latest eligible messages in order');
assert.ok(!filtered.some((x:any)=>['native-auto','native-marker'].includes(x.id)),'automatic retry and escaped marker are removed');
assert.equal(filtered[0].id,'native-u20');assert.equal(filtered.at(-1).id,'native-a24');
console.log('Handoff history: latest 10 chronological messages; automatic retries need exact durable provenance; standalone terminal markers omitted.');

// A delayed native timestamp from the reported chat must still bind the retry,
// but a later independently sent request keeps the same user text.
const delayed=messages.map(x=>x.id==='auto'?{...x,sentAtMs:117350}:x);
assert.ok(!select(delayed,events).some((x:any)=>x.id==='auto'),'a uniquely bound delayed retry is omitted');
assert.ok(select(delayed,[...events,{kind:'request.started',operationId:null,sourceUrl,tabId:9,eventAt:110000}]).some((x:any)=>x.id==='auto'),'a newer cross-tab request prevents attribution');
const agentDom=parseHTML('<aside role="alert" class="text-danger"><button>New chat</button></aside>');
const agentButton=agentDom.document.querySelector('button')! as any;
const agentEntries=[{id:'agent-turn',timestampTurns:[{role:'user',sentAtMs:1}],turn:{items:[
 {type:'user-message',messageId:'task',message:'Original task'},
 {type:'chatgpt-reasoning-group',items:[
  {type:'reasoning',presentation:'preamble',completed:true,content:'Visible progress 1'},
  {type:'reasoning',presentation:'thought',completed:true,content:'Private thought'},
  {type:'exec',output:{aggregatedOutput:'Tool output'}},
  {type:'reasoning',presentation:'preamble',completed:true,isTransient:true,content:'Transient'},
  {type:'reasoning',presentation:'preamble',completed:true,content:'Visible progress 2'}]}]}}];
agentButton.__reactFiber$test={memoizedProps:{children:{props:{id:'chatgptConversations.responseError.startNewChat'}}},return:{memoizedProps:{entries:agentEntries,isChatConversation:true,conversationId:'source',isConversationFetching:false,isConversationLoading:false,hasLoadError:false},return:null}};
const agentCtx=createContext({document:agentDom.document,URL,location:{pathname:'/c/source'}});runInContext(readFileSync('extension/page-probe.js','utf8'),agentCtx);
const agentHistory=JSON.parse(JSON.stringify(runInContext('inspectChatError(0,true)',agentCtx)));
assert.deepEqual(agentHistory.messages.map((x:any)=>x.text),['Original task','Visible progress 1','Visible progress 2'],'include completed user-facing progress only, in original order');
const priorTurns=Array.from({length:6},(_,i)=>[
 {role:'user',id:'old-u'+i,text:'User '+i,turnId:'old-'+i},
 {role:'assistant',id:'old-a'+i,text:'Answer '+i,turnId:'old-'+i}
]).flat();
const longProgress={role:'assistant',id:'progress',text:'Progress ',turnId:'agent-turn'};
const recentProgress=Array.from({length:20},(_,i)=>({...longProgress,id:'progress-'+i,text:'Progress '+i}));
const grouped=select([...priorTurns,agentHistory.messages[0],...recentProgress,{role:'assistant',id:'marker',text:'GOAL_BLOCKED',turnId:'agent-turn'}],[]);
assert.equal(grouped.length,10,'progress updates within one native turn count as one message');
assert.equal(grouped[0].id,'old-u2','prior user and assistant turns remain in the last ten');
assert.deepEqual(grouped.slice(-2).map((item:any)=>item.id),['task','progress-0']);
assert.equal(grouped.at(-1).text,recentProgress.map(item=>item.text).join('\n\n'));
assert.equal(recentProgress[0].text,'Progress 0','grouping does not mutate captured history');
assert.ok(!grouped.at(-1).text.includes('GOAL_BLOCKED'),'standalone terminal markers remain filtered');
assert.equal(select([{role:'assistant',id:'x',text:'One',turnId:'a'},{role:'assistant',id:'y',text:'Two',turnId:'b'}],[]).length,2,
 'different assistant turns remain separate');
const nativePrior=Array.from({length:6},(_,i)=>({id:'native-turn-'+i,turn:{items:[
 {type:'user-message',messageId:'prior-u'+i,message:'Prior '+i},
 {type:'assistant-message',messageId:'prior-a'+i,phase:'final_answer',content:'Answer '+i}
]}}));
const nativeLongTurn={id:'long',turn:{items:[{type:'user-message',messageId:'latest-user',message:'Latest task'},
 {type:'chatgpt-reasoning-group',items:Array.from({length:200},(_,i)=>({type:'reasoning',presentation:'preamble',completed:true,content:'Progress '+i}))}]}};
agentButton.__reactFiber$test.return.memoizedProps.entries=[...nativePrior,nativeLongTurn];
const nativeLong=JSON.parse(JSON.stringify(runInContext('inspectChatError(0,true)',agentCtx)));
assert.equal(nativeLong.incomplete,false);assert.equal(nativeLong.messages.filter((m:any)=>m.role==='assistant').length,206,
 'native capture keeps earlier turns when a single response contains over 150 progress fragments');
const selectedLong=select(nativeLong.messages,[]);
assert.equal(selectedLong.length,10);assert.equal(selectedLong[0].id,'prior-u2');
assert.deepEqual(selectedLong.slice(-2).map((m:any)=>m.id),['latest-user','long:1:preamble:0']);
assert.match(selectedLong.at(-1).text,/Progress 199$/);
(nativeLongTurn.turn.items[1] as {items:{content:string}[]}).items[0].content='X'.repeat(2000001);
const oversized=JSON.parse(JSON.stringify(runInContext('inspectChatError(0,true)',agentCtx)));
assert.equal(oversized.incomplete,true);assert.equal(oversized.messages.length,0);
assert.equal(oversized.historyDiagnostics.captureTooLarge,true,'oversized history is never returned as a complete partial capture');
assert.ok(select(oversized.historyCandidates,[]).some((m:any)=>m.bodyOmitted===true),'required oversized agent turn remains incomplete');
agentButton.__reactFiber$test.return.memoizedProps.entries=[
 {id:'old-large',turn:{items:[{type:'user-message',messageId:'old-large-user',message:'Old task'},
 {type:'assistant-message',messageId:'old-large-answer',phase:'final_answer',content:'X'.repeat(2000001)}]}},...nativePrior];
const bounded=JSON.parse(JSON.stringify(runInContext('inspectChatError(0,true)',agentCtx)));
assert.equal(bounded.historyDiagnostics.captureTooLarge,true);
assert.equal(bounded.historyLoaded,true);
assert.equal(bounded.messages.length,0,'partial raw capture is not itself a handoff');
assert.ok(bounded.historyCandidates.some((m:any)=>m.id==='old-large-answer'&&m.bodyOmitted===true));
assert.deepEqual(select(bounded.historyCandidates,[]),select(nativeLong.messages.filter((m:any)=>m.id.startsWith('prior-')),[]),
 'an oversized older answer does not evict the latest ten complete messages');

for(const variant of ['https://chatgpt.com/c/source?model=pro','https://chatgpt.com/c/source#latest','https://chatgpt.com/c/source/']) {
 const equivalent=events.map(event=>({...event,sourceUrl:variant}));
 assert.ok(!select(messages,equivalent).some((message:any)=>message.id==='auto'),'equivalent chat URLs retain exact automatic provenance');
 const selected=JSON.parse(JSON.stringify(ctx.ChatGPTHandoffHistory.select(messages,events,variant)));
 assert.ok(!selected.some((message:any)=>message.id==='auto'),'canonicalize the caller URL as well');
 assert.ok(select(messages,equivalent.map(event=>({...event,sourceUrl:variant.replace('/source','/different')}))).some((message:any)=>message.id==='auto'),
  'a different chat cannot suppress identical user text');
}
