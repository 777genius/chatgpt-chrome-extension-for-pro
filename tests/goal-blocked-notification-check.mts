import assert from 'node:assert/strict';import{readFileSync}from'node:fs';import{createRequire}from'node:module';import{createContext,runInContext}from'node:vm';const require=createRequire(import.meta.url),policy=require('../extension/goal-policy.js');
const s=readFileSync('extension/service-worker.js','utf8'),from=s.indexOf('      // handoffConfirm may already'),until=s.indexOf('      if(suppressGoalNotice)journalInBackground',from);assert.ok(from>0&&until>from);
function check(patch:any={}){const w=createContext({currentGoal:{phase:'blocked',lastCompletionKey:'prompt|answer',expectedPromptKey:'prompt'},rawCompletionKey:'prompt|answer',goalAnswer:{promptKey:'prompt',response:'GOAL_BLOCKED',rawExact:true,nativeVerified:true},ChatGPTGoalPolicy:policy,goalAnswerIncomplete:false,acceptedGoalMarker:false,goalBlocked:false,...patch});runInContext('let suppressGoalNotice;'+s.slice(from,until)+';globalThis.suppressed=suppressGoalNotice;',w);return w;}
const blocked=check();assert.equal(blocked.acceptedGoalMarker,true);assert.equal(blocked.goalBlocked,true);assert.equal(blocked.suppressed,false,'accepted early handoff blocker gets an error notification');
for(const patch of [{rawCompletionKey:'other|answer'},{currentGoal:{phase:'blocked',lastCompletionKey:'prompt|answer',expectedPromptKey:'other'}},{currentGoal:{phase:'waiting',expectedPromptKey:'old-prompt',lastCompletionKey:''}}]) {
 const w=check(patch);assert.equal(w.acceptedGoalMarker,false);assert.equal(w.goalBlocked,false);
 assert.equal(w.suppressed,false,'an unrelated or stranded Goal cannot silence a completed response');
}
const quoted=check({goalAnswer:{promptKey:'prompt',response:'Mention GOAL_BLOCKED',rawExact:false,nativeVerified:true}});
assert.equal(quoted.acceptedGoalMarker,false);assert.equal(quoted.goalBlocked,false);assert.equal(quoted.suppressed,true,'quotation never becomes an accepted terminal marker');
assert.equal(check({goalAnswerIncomplete:true,currentGoal:{phase:'preparing',expectedPromptKey:'prompt',lastCompletionKey:'prompt|answer'}}).suppressed,true,'normal accepted Goal continuation remains silent');
assert.equal(check({goalAnswerIncomplete:true,currentGoal:null}).suppressed,false,'Goal removed during reconciliation cannot cause a silent or crashing notification');
const complete=check({currentGoal:{phase:'completed',lastCompletionKey:'prompt|answer',expectedPromptKey:'prompt'},goalAnswer:{promptKey:'prompt',response:'GOAL_COMPLETE',rawExact:true,nativeVerified:true}});assert.equal(complete.acceptedGoalMarker,true);assert.equal(complete.goalBlocked,false);assert.equal(complete.suppressed,false);
assert.match(s,/isError:isError\|\|goalBlocked/);assert.match(s,/isWarning\?'warning':isError\|\|goalBlocked\?'error':'success'/);console.log('Goal early terminal handoff: matching persisted BLOCKED not suppressed, error glyph; unrelated/quoted blocker stays fenced.');

assert.equal(check({goalAnswerIncomplete:true,currentGoal:{phase:'stopped',expectedPromptKey:'prompt',lastCompletionKey:'prompt|answer'}}).suppressed,true,'accepted budget/deadline stop must not emit a false success');
