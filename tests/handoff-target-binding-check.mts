import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';

const source=readFileSync('extension/content-script.js','utf8');
const start=source.indexOf('  async function submitHandoff()');
const end=source.indexOf('  async function resolveHandoffSuccessor(',start);
assert.ok(start>=0&&end>start);
const code=source.slice(start,end)+';globalThis.submit=submitHandoff;';
async function fixture(current:string,expected:string,changeDuringWait=false) {
  const record:any={id:'handoff-target-fixture',sourceUrl:'https://chatgpt.com/c/source',
    targetUrl:expected,stage:'navigating',preparationRecoveries:1};
  const updates:any[]=[];let waits=0,warnings=0,schedules=0;
  const location:any={href:current,pathname:new URL(current).pathname};
  const context=createContext({URL,location,document:{title:'Fixture'},manualSendIntent:null,handoffBusy:false,handoffRecord:record,
    waitHandoff:async()=>{waits++;if(changeDuringWait){location.href='https://chatgpt.com/c/user-selected';location.pathname='/c/user-selected';}return {};},
    updateHandoff:async(stage:string,details:any)=>{updates.push({stage,details});record.stage=stage;record.reason=details?.reason||'';},
    notifyOperationWarning:()=>{warnings++;},scheduleHandoffReadiness:()=>{schedules++;},console});
  runInContext(code,context);
  await (context as any).submit();
  return {record,updates,waits,warnings,schedules};
}
{
 const h=await fixture('https://chatgpt.com/c/user-selected','https://chatgpt.com/');
 assert.equal(h.waits,0,'a recovered handoff must not inspect or send into a different user-selected chat');
 assert.equal(h.record.stage,'failed');
 assert.match(h.record.reason,/Целевой чат изменился/);
 assert.equal(h.warnings,1);
}
{
 const h=await fixture('https://chatgpt.com/','https://chatgpt.com/',true);
 assert.equal(h.waits,1);
 assert.equal(h.record.stage,'failed','navigation during composer readiness is rejected before replacing the editor or sending');
 assert.match(h.record.reason,/Целевой чат изменился/);
 assert.equal(h.warnings,1);
}
{
 const h=await fixture('https://chatgpt.com/?temporary=1','https://chatgpt.com/');
 assert.equal(h.waits,1,'query-only changes do not change the bound ChatGPT route');
 assert.equal(h.record.stage,'failed','the synthetic wait stops before any composer access');
}
console.log('Handoff destination binding: wrong-route recovery and route changes during composer readiness fail closed before editor/send access.');
