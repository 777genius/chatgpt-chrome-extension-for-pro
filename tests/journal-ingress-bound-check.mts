import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';

// Exercise the volatile ingress barrier with the production implementation.
// Compaction is allowed only if every older in-flight proof is invalidated.
const source=readFileSync('extension/journal-store.js','utf8');
const end=source.indexOf('async function hasProvisionalGoalCAS()');
assert.ok(end>0);
const ingress=source.slice(source.indexOf('const journalIngressByTab ='),end);
const context=createContext({URL});
const bootstrap=[
  'function retryDraftUrl(value) {',
  '  try { const url=new URL(value); const path=url.pathname.endsWith("/")?url.pathname.slice(0,-1):url.pathname;',
  '    const id=path.slice(3); return url.origin==="https://chatgpt.com"&&path.startsWith("/c/")&&id.length>0&&!id.includes("/")?url.origin+path:null; }',
  '  catch { return null; }',
  '}',
  ingress,
  'globalThis.ingress={record:recordJournalIngress,snapshot:journalIngressSnapshot,changed:journalIngressChanged,',
  '  max:JOURNAL_INGRESS_MAX_ROUTES,size:()=>journalIngressRoutes.size};'
].join(String.fromCharCode(10));
runInContext(bootstrap,context);
const api=(context as any).ingress;
const target='https://chatgpt.com/c/protected';
api.record({kind:'request.started',sourceUrl:target},{id:7,url:target});
const before=api.snapshot(7,target);
for(let i=0;i<api.max-1;i++) {
  const url='https://chatgpt.com/c/filler-'+i;
  api.record({kind:'request.started',sourceUrl:url},{id:100+i,url});
}
assert.equal(api.size(),api.max,'the route index remains within its hard bound');
// The next distinct route triggers a generation change and invalidates all
// snapshots taken before the compaction barrier.
api.record({kind:'request.started',sourceUrl:'https://chatgpt.com/c/filler-overflow'},{id:9999,url:'https://chatgpt.com/c/filler-overflow'});
assert.equal(api.size(),1);
assert.equal(api.changed(before,7,target,{}),true,'pre-compaction proof cannot survive index eviction');
const fresh=api.snapshot(7,target);
api.record({kind:'request.started',sourceUrl:'https://chatgpt.com/c/unrelated'},{id:9998,url:'https://chatgpt.com/c/unrelated'});
assert.equal(api.changed(fresh,7,target,{}),false,'new proof is not invalidated by an unrelated route after its barrier');
api.record({kind:'request.started',sourceUrl:target},{id:7,url:target});
assert.equal(api.changed(fresh,7,target,{}),true,'matching request ingress invalidates the exact tab/chat proof');
console.log('Journal ingress index: bounded route history, invalidated pre-compaction proofs and exact post-barrier tab/chat fences passed.');
