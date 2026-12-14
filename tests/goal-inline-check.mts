import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
import {parseHTML} from 'linkedom';

type GoalRecord={stoppedReconciliation?:unknown;id:string;url:string;goal:string;rules:string;phase:string;reason?:string;resumeRequested?:boolean;continuations:number;maxContinuations:number;maxMinutes:number;deadlineAt:number;operation?:unknown;preHandoffPhase?:string;supplements?:{userText:string}[]};
type Config={rules:string;maxContinuations:number;maxMinutes:number};
type Composer={id:string;phase:'armed'|'intent'|'bound'|'disabled';url:string;config:Config;eventAt?:number;intent?:{text:string;baselineKey:string;eventAt:number};binding?:{url:string};requestCandidate?:{submission:{userText:string}};requestCandidateAmbiguous?:boolean};
type Request={type:string;action?:string;url:string;armId?:string;goalId?:string;text?:string;baselineKey?:string;eventAt?:number;rules?:string;maxContinuations?:number;maxMinutes?:number};
type Result={ok:boolean;record?:GoalRecord|null;composer?:Composer|null;url?:string;tabId?:number;error?:string;pending?:boolean;refused?:boolean};
type Instance={refresh:()=>Promise<void>;dispose:()=>void;manualIntent:(value:{text:string;baselineKey:string;eventAt:number})=>Promise<{ok:boolean}>};
const chat='https://chatgpt.com/c/synthetic-goal-a',other='https://chatgpt.com/c/synthetic-goal-b';
const tick=()=>new Promise<void>(resolve=>setImmediate(resolve));
const source=readFileSync('extension/goal-inline.js','utf8');
const policy=readFileSync('extension/goal-policy.js','utf8');
function goal(url=chat,phase='waiting'):GoalRecord {
  return {id:url+'-goal',url,goal:'Complete synthetic objective',rules:'Synthetic criteria',phase,
    continuations:1,maxContinuations:5,maxMinutes:30,deadlineAt:Date.now()+1800000};
}
function deferred<T>() {
  let resolve!:(value:T)=>void;
  const promise=new Promise<T>(done=>{resolve=done;});
  return {promise,resolve};
}
function fixture(initial=chat,beforeRoot=false,hiddenComposer=false,nestedReasoning=false,failInitialGet=false,diagnose:((url:string)=>Promise<any>)|null=null,initialRead:Promise<Result>|null=null) {
  const {window,document}=parseHTML('<html><head></head><body><main></main></body></html>');
  const calls:Request[]=[];
  let url=initial,record:GoalRecord|null=null,composerState:Composer|null=null,bindable=false,armCounter=0,nativeText='',live=true,subscription:((keys?:string[])=>void)|null=null,unsubscribed=0;
  let responder:((value:Request)=>Result|Promise<Result>)|null=null;
  const state={nativeSends:0,draftReads:0};
  let clock=1800000000000,timerId=0;
  const timers=new Map<number,{at:number;run:()=>void}>();
  Object.defineProperty(window,'setTimeout',{value:(run:()=>void,delay:number)=>{const id=++timerId;timers.set(id,{at:clock+delay,run});return id;},configurable:true});
  Object.defineProperty(window,'clearTimeout',{value:(id:number)=>timers.delete(id),configurable:true});
  class ClockDate extends Date {static override now(){return clock;}}
  let nativeDraft='  untouched draft\nwith spacing  ';
  let editor:HTMLElement;
  const proto=window.HTMLElement.prototype;
  Object.defineProperty(proto,'getBoundingClientRect',{value(){return {left:240,top:600,width:100,height:30,right:340,bottom:630};},configurable:true});
  Object.defineProperty(proto,'getClientRects',{value(this:HTMLElement){const rect=this.getBoundingClientRect();return rect.width&&rect.height?[rect]:[];},configurable:true});
  function composer() {
    const form=document.createElement('form');
    form.innerHTML='<div data-composer-body><div id="prompt-textarea" contenteditable="true"></div><div class="toolbar"><button type="button" data-composer-navigation-target="reasoning">Thinking</button><button type="submit" data-testid="send-button">Send</button></div></div>';
    if(nestedReasoning) {
      const reasoning=form.querySelector('[data-composer-navigation-target=reasoning]')!;
      const outer=document.createElement('div');outer.className='flex min-w-0 flex-1 justify-end';
      outer.innerHTML='<div class="flex min-w-0 items-center" data-native-effort-row><div class="min-w-0"><span class="max-w-full"></span></div></div>';
      reasoning.before(outer);outer.querySelector('span')!.append(reasoning);
    }
    editor=form.querySelector('#prompt-textarea')! as unknown as HTMLElement;
    // Reading the user's actual draft is a regression, even if no send follows.
    Object.defineProperty(editor,'textContent',{get(){state.draftReads++;return nativeDraft;},set(value){nativeDraft=String(value);},configurable:true});
    form.addEventListener('submit',event=>{event.preventDefault();state.nativeSends++;});
    document.querySelector('main')!.append(form);
    return form;
  }
  if(nestedReasoning)Object.defineProperty(window,'getComputedStyle',{value:(el:HTMLElement)=>({
    display:el.classList.contains('flex')?'flex':el.localName==='span'?'inline':el.localName==='button'?'flex':'block',
    flexDirection:'row',visibility:'visible'
  }),configurable:true});
  let form=composer();
  let hiddenForm:typeof form|null=null;
  if(hiddenComposer) {
    hiddenForm=form;
    const hiddenShell=document.createElement('section');
    hiddenForm.before(hiddenShell);hiddenShell.append(hiddenForm);
    hiddenShell.setAttribute('data-app-shell-active-page','false');
    // Hidden ancestors can leave each descendant's own computed display intact.
    for(const el of hiddenForm.querySelectorAll('#prompt-textarea,button'))
      Object.defineProperty(el,'getBoundingClientRect',{value:()=>({left:0,top:0,width:0,height:0,right:0,bottom:0}),configurable:true});
    form=composer();
    const activeShell=document.createElement('section');
    form.before(activeShell);activeShell.append(form);activeShell.setAttribute('data-app-shell-active-page','true');
  }
  const html=document.documentElement;
  if(beforeRoot)html.remove();
  const context=createContext({document,console,URL,Date:ClockDate});
  runInContext(policy,context);runInContext(source,context);
  const instance:Instance=runInContext('ChatGPTGoalInline',context).create({document,getUrl:()=>url,alive:()=>live,diagnose,version:'fixture-build',
    request:async(value:Request)=>{
      calls.push(value);
      if(value.action==='get'&&initialRead){const pending=initialRead;initialRead=null;return pending;}
      if(value.action==='get'&&failInitialGet){failInitialGet=false;return {ok:false,error:'Initial Goal load failed'};}
      if(responder)return responder(value);
      if(value.action==='arm')composerState={id:'synthetic-arm-'+(++armCounter),phase:'armed',url:value.url,
        config:{rules:value.rules!,maxContinuations:value.maxContinuations!,maxMinutes:value.maxMinutes!}};
      if(value.action==='disarm'&&composerState)composerState={...composerState,phase:'disabled'};
      if(value.action==='intent'&&composerState) {
        nativeText=value.text!;composerState={...composerState,phase:'intent',intent:{text:value.text!,baselineKey:value.baselineKey!,eventAt:value.eventAt!}};
      }
      if(value.action==='bind'&&composerState) {
        if(!bindable)return {ok:true,pending:true,url:value.url,composer:composerState,record};
        record={...goal(value.url),goal:nativeText};
        composerState={...composerState,phase:'bound',binding:{url:value.url}};
      }
      if(value.action==='pause'&&record)record=record.phase==='handoff'?{...record,preHandoffPhase:'paused'}:{...record,phase:'paused'};
      if(value.action==='resume'&&record)record=record.phase==='handoff'?{...record,preHandoffPhase:'waiting'}:{...record,phase:'waiting'};
      if(value.action==='stop'&&record)record={...record,phase:'stopped'};
      return {ok:true,url:value.url,tabId:7,record,composer:composerState};
    },subscribe:(fn:(keys?:string[])=>void)=>{subscription=fn;return ()=>{subscription=null;unsubscribed++;};}});
  function element<T=HTMLButtonElement>(selector:string):T {
    const result=document.querySelector(selector);assert.ok(result,selector);return result as unknown as T;
  }
  // Only this synthetic fixture helper represents real user input. In the
  // browser isTrusted is immutable and page-created clicks remain untrusted.
  function click(target:HTMLElement) {
    const event=new window.Event('click',{bubbles:true,cancelable:true});
    Object.defineProperty(event,'isTrusted',{value:true});target.dispatchEvent(event);
  }
  let nativeSendHandlers:Map<string,(event:Record<string,unknown>)=>void>|null=null;
  function nativeSend(type='keydown',changes:Record<string,unknown>={}) {
    if(!nativeSendHandlers) {
      nativeSendHandlers=new Map();
      const content=readFileSync('extension/content-script.js','utf8');
      const first=content.indexOf('  function rememberCompletionSendIntent()');
      const last=content.indexOf('  let handoffRecord =',first);
      assert.ok(first>0&&last>first);
      Object.assign(context,{inlineGoal:instance,Element:window.Element,listeners:new AbortController(),
        location:{get href(){return url;},get pathname(){return new URL(url).pathname;}},
        composer:()=>editor,rawEditorText:(value:HTMLElement)=>value.textContent,
        sendButton:()=>form.querySelector('[data-testid=send-button]'),
        latestPromptSnapshot:()=>({promptKey:'native-baseline'}),
        runtimeMessage:async()=>({ok:true}),ChatGPTHandoffTitle:{chatUrl:(value:string)=>new URL(value).pathname==='/'?'':value}});
      const original=document.addEventListener;
      document.addEventListener=((eventType:string,handler:(event:Record<string,unknown>)=>void)=>{
        nativeSendHandlers!.set(eventType,handler);
      }) as typeof document.addEventListener;
      try {runInContext(content.slice(first,last),context);}finally {document.addEventListener=original;}
    }
    nativeSendHandlers.get(type)!({isTrusted:true,target:type==='keydown'?editor:form.querySelector('[data-testid=send-button]'),key:'Enter',...changes});
  }
  return {document,window,calls,state,instance,element,click,context,nativeSend,
    now:()=>clock,timers:()=>timers.size,nextDelay:()=>timers.size?Math.min(...Array.from(timers.values(),t=>t.at-clock)):null,advance:async(ms:number)=>{clock+=ms;for(const [id,timer] of Array.from(timers))if(timer.at<=clock){timers.delete(id);timer.run();}await tick();},
    composerState:()=>composerState,setComposer:(value:Composer|null)=>{composerState=value;},bindable:(value=true)=>{bindable=value;},
    toggle:()=>element('[role=switch]'),details:()=>element('[aria-label="Goal settings"]'),panel:()=>element<HTMLElement>('[data-chatgpt-goal-inline=panel]'),
    field:(name:string)=>element<HTMLInputElement|HTMLTextAreaElement>('[data-goal-field='+name+']'),
    action:(name:string)=>element('[data-goal-action='+name+']'),
    setUrl:(value:string)=>{url=value;},setRecord:(value:GoalRecord|null)=>{record=value;},
    respond:(fn:typeof responder)=>{responder=fn;},notify:(keys?:string[])=>subscription?.(keys),
    remount:()=>{form.remove();form=composer();},
    ready:()=>{document.append(html);document.dispatchEvent(new window.Event('readystatechange'));document.dispatchEvent(new window.Event('DOMContentLoaded'));},
    hiddenForm:()=>hiddenForm,nativeForm:()=>form,draft:()=>nativeDraft,unsubscribed:()=>unsubscribed,setLive:(value:boolean)=>{live=value;}};
}

// Arming saves only criteria and finite limits. The native draft is neither
// read nor sent, and a fresh root chat is supported before its first message.
{
  const f=fixture('https://chatgpt.com/');await tick();
  assert.equal(f.toggle().disabled,false);assert.equal(f.toggle().getAttribute('aria-checked'),'false');
  assert.deepEqual(f.calls.map(value=>value.action),['get']);
  f.details().click();assert.equal(f.panel().parentElement,f.document.body);
  assert.equal(f.document.querySelector('[data-goal-field=goal]'),null);
  assert.equal(f.document.querySelector('[data-goal-action=start]'),null);
  assert.equal(f.field('maxContinuations').value,'30');assert.equal(f.field('maxMinutes').value,'1440');
  f.field('rules').value='Synthetic criteria';f.click(f.toggle());f.click(f.toggle());await tick();
  assert.equal(f.calls.filter(value=>value.action==='arm').length,1);
  const armed=f.calls.find(value=>value.action==='arm')!;
  assert.equal(armed.rules,'Synthetic criteria');assert.equal(armed.maxContinuations,30);assert.equal(armed.maxMinutes,1440);
  assert.equal('text' in armed,false);assert.equal('goal' in armed,false);
  assert.equal(f.toggle().getAttribute('aria-checked'),'true');assert.equal(f.field('rules').disabled,true);
  assert.match(f.panel().textContent!,/Write the goal in the message box and send it yourself/);
  assert.equal(f.timers(),0,'arming never starts polling or sending');
  const armedId=f.composerState()!.id;f.click(f.toggle());await tick();assert.equal(f.calls.at(-1)!.action,'disarm');
  assert.equal(f.calls.at(-1)!.armId,armedId,'Off is fenced to the exact acknowledged arming');
  assert.equal(f.toggle().getAttribute('aria-checked'),'false');assert.equal(f.field('rules').disabled,false);
  assert.equal(f.state.draftReads,0);assert.equal(f.state.nativeSends,0);assert.equal(f.draft(),'  untouched draft\nwith spacing  ');
  let nativeKeys=0;f.document.addEventListener('keydown',()=>nativeKeys++);
  f.field('rules').dispatchEvent(new f.window.Event('keydown',{bubbles:true,cancelable:true}));assert.equal(nativeKeys,0);
  const escape=new f.window.Event('keydown',{bubbles:true,cancelable:true});Object.defineProperty(escape,'key',{value:'Escape'});
  f.field('rules').dispatchEvent(escape);assert.equal(f.panel().hidden,true);assert.equal(escape.defaultPrevented,true);
  f.instance.dispose();assert.equal(f.nativeForm().isConnected,true);assert.equal(f.unsubscribed(),1);
}

// A failed initial read leaves an explicit retry path. Trusted retry reads
// fresh state only, including an already-running Goal, without arming/stopping.
{
  const f=fixture('https://chatgpt.com/',false,false,false,true);await tick();
  assert.equal(f.toggle().disabled,false);assert.equal(f.toggle().getAttribute('aria-checked'),'false');
  assert.match(f.toggle().title,/Retry loading/);
  assert.equal(f.document.querySelector('[data-chatgpt-goal-inline=panel]'),null,'background failure must not open settings');
  assert.match(f.toggle().getAttribute('aria-description')||'',/Initial Goal load failed/);
  const count=f.calls.length;f.toggle().click();await tick();assert.equal(f.calls.length,count,'untrusted input cannot retry');
  const pending=deferred<Result>();f.respond(()=>pending.promise);f.click(f.toggle());
  assert.equal(f.calls.at(-1)!.action,'get');assert.equal(f.toggle().disabled,true);
  f.click(f.toggle());assert.equal(f.calls.length,count+1,'retry is disabled while pending');
  pending.resolve({ok:true,url:'https://chatgpt.com/',record:null,composer:null});await tick();
  assert.equal(f.toggle().disabled,false);assert.equal(f.toggle().getAttribute('aria-checked'),'false');
  assert.ok(f.calls.every(value=>value.action==='get'),'successful retry does not also arm');
  f.respond(null);f.click(f.toggle());await tick();assert.equal(f.calls.at(-1)!.action,'arm');
  assert.equal(f.state.draftReads,0);assert.equal(f.state.nativeSends,0);f.instance.dispose();
  const h=fixture(chat,false,false,false,true);await tick();
  h.details().click();assert.equal(h.panel().hidden,false);
  assert.match(h.panel().textContent!,/Initial Goal load failed/);h.instance.dispose();
  const g=fixture(chat,false,false,false,true);await tick();g.setRecord(goal());g.click(g.toggle());await tick();
  assert.equal(g.toggle().getAttribute('aria-checked'),'true','retry reflects existing active Goal');
  assert.ok(g.calls.every(value=>value.action==='get'),'unknown state never grants Stop or Arm');g.instance.dispose();
}

// Refused trusted mutations expose the status even when settings were closed.
{
  const f=fixture();await tick();assert.equal(f.document.querySelector('[data-chatgpt-goal-inline=panel]'),null);
  f.respond(()=>({ok:false,error:'Synthetic arming refusal'}));f.click(f.toggle());await tick();
  assert.equal(f.panel().hidden,false);assert.match(f.panel().textContent!,/Synthetic arming refusal/);
  assert.equal(f.toggle().getAttribute('aria-checked'),'false');
  f.respond(null);f.click(f.toggle());await tick();
  f.element('[aria-label="Close Goal settings"]').click();f.respond(()=>({ok:false,error:'Synthetic disarm refusal'}));
  f.click(f.toggle());await tick();assert.equal(f.panel().hidden,false);assert.match(f.panel().textContent!,/Synthetic disarm refusal/);
  assert.equal(f.toggle().getAttribute('aria-checked'),'true');f.instance.dispose();
}

// Shared DOM is not authority: page-created Arm/Disarm/Pause/Resume/Stop
// clicks cannot mutate state, and hidden or disabled controls stay inert even
// when the fixture models trusted input. Native browser isTrusted is immutable.
{
  const f=fixture();await tick();
  const before=f.calls.length;f.toggle().click();await tick();
  assert.equal(f.calls.length,before,'untrusted switch cannot arm');
  assert.equal(f.toggle().getAttribute('aria-checked'),'false');
  f.click(f.toggle());await tick();const armed=f.calls.length;
  f.toggle().click();await tick();assert.equal(f.calls.length,armed,'untrusted switch cannot disarm');
  f.click(f.toggle());await tick();f.setRecord(goal());await f.instance.refresh();f.details().click();
  const running=f.calls.length;
  f.action('pause').click();f.action('stop').click();f.toggle().click();await tick();
  assert.equal(f.calls.length,running,'untrusted Pause/Stop/switch cannot change active Goal');
  f.click(f.action('resume'));await tick();assert.equal(f.calls.length,running,'hidden Resume cannot dispatch');
  f.element('[aria-label="Close Goal settings"]').click();f.click(f.action('pause'));await tick();
  assert.equal(f.calls.length,running,'controls in a hidden panel cannot dispatch');
  f.details().click();f.action('pause').disabled=true;f.click(f.action('pause'));await tick();
  assert.equal(f.calls.length,running,'disabled Pause cannot dispatch');
  await f.instance.refresh();f.click(f.action('pause'));await tick();const paused=f.calls.length;
  f.action('resume').click();f.click(f.action('pause'));await tick();
  assert.equal(f.calls.length,paused,'untrusted Resume and hidden Pause cannot dispatch');
  assert.equal(f.action('resume').hidden,false);f.click(f.action('resume'));await tick();
  assert.equal(f.calls.at(-1)!.action,'resume');f.click(f.action('stop'));await tick();
  assert.equal(f.calls.at(-1)!.action,'stop');assert.equal(f.calls.at(-1)!.goalId,goal().id);f.instance.dispose();
}

// Handoff retains its own phase; Pause/Resume changes the policy carried to
// the confirmed destination, including a paused handoff restored from storage.
{
  const f=fixture();await tick();
  f.setRecord({...goal(chat,'handoff'),preHandoffPhase:'waiting'});await f.instance.refresh();f.details().click();
  assert.equal(f.action('pause').hidden,false);assert.equal(f.action('pause').disabled,false);
  assert.equal(f.action('resume').hidden,true);
  f.click(f.action('pause'));await tick();
  assert.equal(f.calls.at(-1)!.action,'pause');
  assert.equal(f.action('pause').hidden,true);assert.equal(f.action('resume').hidden,false);
  assert.equal(f.action('resume').disabled,false);
  assert.equal(f.toggle().getAttribute('aria-checked'),'false','a paused transfer keeps its Goal while showing continuations are paused');
  f.click(f.action('resume'));await tick();
  assert.equal(f.calls.at(-1)!.action,'resume');
  assert.equal(f.action('pause').hidden,false);assert.equal(f.action('resume').hidden,true);
  f.setRecord({...goal(chat,'handoff'),preHandoffPhase:'paused'});f.notify();await tick();
  assert.equal(f.action('resume').hidden,false,'persisted paused handoff exposes Resume');f.instance.dispose();
}

// A paused switch resumes the saved Goal, rather than stopping it or arming a
// replacement objective. No composer access or native send belongs to the UI.
for(const phase of ['paused','handoff']) {
  const f=fixture();await tick();
  const saved={...goal(chat,phase),...(phase==='handoff'?{preHandoffPhase:'paused'}:{})};
  f.setRecord(saved);await f.instance.refresh();
  assert.equal(f.toggle().getAttribute('aria-checked'),'false','paused Goal is not shown as running');
  assert.equal(f.toggle().disabled,false);assert.match(f.toggle().title,/Resume/);
  const before=f.calls.length;f.click(f.toggle());f.click(f.toggle());await tick();
  assert.deepEqual(f.calls.slice(before).map(c=>[c.action,c.goalId]),[['resume',saved.id]],'one click resumes exactly the saved Goal');
  assert.equal(f.toggle().getAttribute('aria-checked'),'true');
  assert.equal(f.state.nativeSends,0);assert.equal(f.state.draftReads,0);f.instance.dispose();
}
{
  const f=fixture();await tick();
  f.setRecord({...goal(chat,'paused'),operation:{id:'unconfirmed',status:'clicked'}});await f.instance.refresh();
  assert.equal(f.toggle().disabled,true,'a paused unknown send remains fenced');
  const before=f.calls.length;f.click(f.toggle());await tick();assert.equal(f.calls.length,before);f.instance.dispose();
}

// Only an explicit root adapter call captures the trusted native-send intent.
// A terminal old record must not repaint Stopped over a new pending Goal.
for(const phase of ['stopped','completed','moved']) {
 const f=fixture();await tick();
 const previous={...goal(chat,phase),id:'previous-goal',goal:'Previous objective'};
 f.setRecord(previous);await f.instance.refresh();f.click(f.toggle());await tick();
 assert.equal(f.element<HTMLElement>('[data-chatgpt-goal-inline=banner]').hidden,true,'Arm hides only the old terminal banner');
 const intent=await f.instance.manualIntent({text:'New submitted objective',baselineKey:'old-user',eventAt:f.now()});
 assert.equal(intent.ok,true);await f.instance.refresh();
 const banner=f.element<HTMLElement>('[data-chatgpt-goal-inline=banner]');
 assert.match(banner.textContent!,/Goal pending/);assert.match(banner.textContent!,/New submitted objective/);
 assert.doesNotMatch(banner.textContent!,/Stopped|Previous objective/);
 await f.advance(5000);await f.instance.refresh();assert.match(banner.textContent!,/Goal pending/,'pending GET and bind observations do not revive old Stopped');
 f.bindable();await f.advance(5000);await tick();
  assert.equal(f.composerState()!.phase,'bound');assert.doesNotMatch(banner.textContent!,/Stopped|Goal pending/);
  assert.match(banner.textContent!,/New submitted objective/);
 assert.equal(previous.phase,phase);assert.equal(previous.id,'previous-goal','presentation never deletes the durable old Goal');
 assert.equal(f.state.nativeSends,0);assert.equal(f.state.draftReads,0);f.instance.dispose();
}
{
 const f=fixture();await tick();
 f.setRecord({...goal(chat,'stopped'),operation:{id:'unknown-old-send',status:'clicked'}});
 f.setComposer({id:'another-arm',phase:'intent',url:chat,config:{rules:'',maxContinuations:30,maxMinutes:1440},
  intent:{text:'Another pending objective',eventAt:f.now(),baselineKey:'old-user'}});
 await f.instance.refresh();assert.match(f.element<HTMLElement>('[data-chatgpt-goal-inline=banner]').textContent!,/Stopped/,
  'a pending composer cannot hide an unknown old send');
 assert.equal(f.state.nativeSends,0);f.instance.dispose();
}

// Only an explicit root adapter call captures the trusted native-send intent.
// Pending confirmation is idempotent and follows / to a permanent route.
{
  const f=fixture('https://chatgpt.com/');await tick();f.click(f.toggle());await tick();
  const eventAt=f.now();
  const first=f.instance.manualIntent({text:'  User sent this exact goal  ',baselineKey:'',eventAt});
  const duplicate=await f.instance.manualIntent({text:'Must not replace',baselineKey:'',eventAt});
  assert.equal(duplicate.ok,false);assert.equal((await first).ok,true);
  assert.equal(f.calls.filter(value=>value.action==='intent').length,1);
  assert.equal(f.calls.at(-1)!.text,'  User sent this exact goal  ');assert.equal(f.timers(),1);
  await f.advance(5000);assert.equal(f.calls.at(-1)!.action,'bind');assert.equal(f.timers(),1);
  f.setUrl(chat);await f.instance.refresh();
  assert.equal(f.toggle().getAttribute('aria-checked'),'true');
  f.bindable();await f.advance(5000);
  assert.equal(f.calls.at(-1)!.action,'bind');assert.equal(f.calls.at(-1)!.url,chat);assert.equal(f.timers(),0);
  f.details().click();assert.match(f.panel().textContent!,/User sent this exact goal/);
  assert.equal(f.document.querySelector('[data-goal-objective]')!.localName,'p','bound objective is read-only');
  f.click(f.action('pause'));await tick();assert.equal(f.action('resume').hidden,false);
  f.click(f.action('resume'));await tick();assert.equal(f.action('pause').hidden,false);
  f.click(f.toggle());await tick();assert.equal(f.calls.at(-1)!.action,'stop');assert.equal(f.toggle().getAttribute('aria-checked'),'false');
  assert.equal(f.state.draftReads,0);assert.equal(f.state.nativeSends,0);
  assert.ok(f.calls.every(value=>value.action!=='start'),'inline never authorizes a separate initial send');f.instance.dispose();
}

// The real native-send capture handler may run before Arm's acknowledgement
// or during a GET refresh. Exactly one trusted payload belongs to that Arm.
for(const allocation of ['none','temporary','saved']) {
  const f=fixture('https://chatgpt.com/');await tick();
  const slowArm=deferred<Result>();f.respond(value=>value.action==='arm'?slowArm.promise:{ok:true,url:value.url,composer:f.composerState()});
  f.click(f.toggle());
  assert.equal(f.calls.at(-1)!.action,'arm');
  const capturedDraft=f.draft();f.nativeSend('keydown');
  f.nativeForm().querySelector('#prompt-textarea')!.textContent='  Next owner draft  ';f.nativeSend('click');
  assert.equal(f.calls.filter(value=>value.action==='intent').length,0,'capture waits for the exact saved Arm');
  if(allocation==='temporary')f.setUrl('https://chatgpt.com/c/local-chatgpt%3Afirst-send');
  if(allocation==='saved')f.setUrl(chat);
  f.notify();await tick();
  const armed:Composer={id:'delayed-arm',url:'https://chatgpt.com/',phase:'armed',config:{rules:'',maxContinuations:30,maxMinutes:1440}};
  f.setComposer(armed);f.respond(null);slowArm.resolve({ok:true,url:'https://chatgpt.com/',composer:armed});await tick();
  const intents=f.calls.filter(value=>value.action==='intent');
  assert.equal(intents.length,1,'the first trusted send survives a slow Arm ACK: '+allocation);
  assert.equal(intents[0]!.armId,armed.id);assert.equal(intents[0]!.url,'https://chatgpt.com/');
  assert.equal(intents[0]!.text,capturedDraft,'the first capture is immutable despite a second send and concurrent edits');assert.equal(intents[0]!.baselineKey,'native-baseline');
  assert.equal(f.state.nativeSends,0,'capturing an intent never submits the native composer');
  assert.equal(f.draft(),'  Next owner draft  ');f.instance.dispose();
}
for(const failure of ['arm-refused','malformed-ack','wrong-route','wrong-alias','disposed','untrusted','newline']) {
  const origin=failure==='wrong-alias'?'https://chatgpt.com/':chat;
  const f=fixture(origin);await tick();const slowArm=deferred<Result>();f.respond(()=>slowArm.promise);f.click(f.toggle());
  f.nativeSend('keydown',failure==='untrusted'?{isTrusted:false}:failure==='newline'?{shiftKey:true}:{});
  if(failure==='wrong-route'){f.setUrl(other);f.respond(null);await f.instance.refresh();}
  if(failure==='wrong-alias') {
    f.setUrl('https://chatgpt.com/c/local-chatgpt%3Afirst-send');f.notify();await tick();
    f.setUrl('https://chatgpt.com/c/local-chatgpt%3Aother-send');f.respond(null);await f.instance.refresh();
  }
  if(failure==='disposed')f.instance.dispose();
  const armed:Composer={id:'refused-or-stale-arm',url:origin,phase:'armed',config:{rules:'',maxContinuations:30,maxMinutes:1440}};
  f.setComposer(armed);f.respond(null);slowArm.resolve(failure==='arm-refused'?{ok:false,error:'Synthetic Arm refusal'}:failure==='malformed-ack'?{ok:true,url:origin,composer:{...armed,phase:'disabled'}}:{ok:true,url:origin,composer:armed});await tick();
  assert.equal(f.calls.filter(value=>value.action==='intent').length,0,failure+' cannot authorize the initial Goal');
  assert.equal(f.state.nativeSends,0);f.instance.dispose();
}
{
  const f=fixture();await tick();f.click(f.toggle());await tick();
  const staleGet=deferred<Result>(),armed=f.composerState()!;f.respond(value=>value.action==='get'?staleGet.promise:{ok:true,url:chat,composer:f.composerState()});
  const get=f.instance.refresh();f.respond(null);f.nativeSend();await tick();
  const saved=f.composerState()!;assert.equal(saved.phase,'intent','GET loading cannot drop a trusted native send');
  staleGet.resolve({ok:true,url:chat,composer:armed});await get;
  assert.match(f.toggle().getAttribute('aria-description')||'',/Confirmation pending/,'stale GET cannot roll the captured intent back to Armed');
  f.click(f.toggle());await tick();const count=f.calls.filter(value=>value.action==='intent').length;
  f.nativeSend();await tick();assert.equal(f.calls.filter(value=>value.action==='intent').length,count,'explicit Disarm cancels future Goal capture');
  f.instance.dispose();
}
for(const cancellation of ['disarm','stop']) {
  const f=fixture();await tick();
  if(cancellation==='disarm'){f.click(f.toggle());await tick();}else{f.setRecord(goal());await f.instance.refresh();}
  const pending=deferred<Result>();f.respond(()=>pending.promise);f.click(f.toggle());f.nativeSend();
  assert.equal(f.calls.at(-1)!.action,cancellation);
  if(cancellation==='disarm')f.setComposer({...f.composerState()!,phase:'disabled'});
  pending.resolve({ok:true,url:chat,composer:f.composerState(),record:cancellation==='stop'?goal(chat,'stopped'):null});await tick();
  assert.equal(f.calls.filter(value=>value.action==='intent').length,0,'a pending '+cancellation+' cannot capture a new Goal');
  f.instance.dispose();
}

// Leaving an Arm's chat retires its pending UI authority. A trusted send
// during Stop in another chat must never borrow that earlier Arm or hide Stop.
for(const order of ['old-arm-first','stop-first']) {
  const f=fixture();await tick();const armAck=deferred<Result>();f.respond(()=>armAck.promise);f.click(f.toggle());
  const oldArm:Composer={id:'old-chat-arm',url:chat,phase:'armed',config:{rules:'',maxContinuations:30,maxMinutes:1440}};
  f.setUrl(other);f.setComposer(null);f.setRecord(goal(other));f.respond(null);await f.instance.refresh();
  const stopAck=deferred<Result>();
  f.respond(value=>value.action==='stop'?stopAck.promise:value.action==='intent'?{ok:false,error:'Synthetic wrong-chat intent'}:{ok:true,url:other,record:goal(other)});
  f.click(f.toggle());assert.equal(f.calls.at(-1)!.action,'stop');f.nativeSend();
  const draft=f.draft();
  const finishArm=async()=>{armAck.resolve({ok:true,url:chat,composer:oldArm});await tick();};
  const finishStop=async()=>{stopAck.resolve({ok:true,url:other,composer:null,record:goal(other,'stopped')});await tick();};
  if(order==='old-arm-first'){await finishArm();await finishStop();}else{await finishStop();await finishArm();}
  assert.equal(f.calls.filter(value=>value.action==='intent').length,0,'a stale Arm cannot capture the new chat send: '+order);
  assert.equal(f.toggle().getAttribute('aria-checked'),'false','the new chat Stop acknowledgement remains effective: '+order);
  assert.equal(f.toggle().disabled,false,'the old Arm cannot leave the new chat busy');
  f.details().click();assert.match(f.panel().textContent!,/Stopped/);
  assert.equal(f.draft(),draft);assert.equal(f.state.nativeSends,0);f.instance.dispose();
}

// Allocation can occur while the intent acknowledgement is in flight. A real
// cross-chat navigation invalidates callbacks and cancels pending confirmation.
{
  const f=fixture('https://chatgpt.com/');await tick();f.click(f.toggle());await tick();
  const arm=f.composerState()!,pending=deferred<Result>();f.respond(()=>pending.promise);
  const intent=f.instance.manualIntent({text:'Exact native goal',baselineKey:'',eventAt:f.now()});
  f.setUrl(chat);await f.instance.refresh();
  f.respond(null);const saved={...arm,phase:'intent' as const,eventAt:f.now()};f.setComposer(saved);
  pending.resolve({ok:true,url:'https://chatgpt.com/',composer:saved});assert.equal((await intent).ok,true);await tick();
  assert.equal(f.toggle().getAttribute('aria-checked'),'true');assert.equal(f.timers(),1);
  f.setUrl(other);f.setComposer(null);await f.instance.refresh();
  assert.equal(f.toggle().getAttribute('aria-checked'),'false');assert.equal(f.timers(),0);f.details().click();assert.equal(f.field('rules').value,'');
  const count=f.calls.length;await f.advance(1000);assert.equal(f.calls.length,count);f.instance.dispose();
}

// Allocating the root chat retires an in-flight observation without keeping
// Restore disabled forever. Its stale reply cannot replace the new snapshot.
{
  const root='https://chatgpt.com/',f=fixture(root);await tick();f.click(f.toggle());await tick();
  const armed=f.composerState()!;
  await f.instance.manualIntent({text:'Original objective before allocation',baselineKey:'',eventAt:f.now()});
  const saved=f.composerState()!,oldGet=deferred<Result>(),freshGet=deferred<Result>();
  f.respond(value=>value.action==='get'?(value.url===root?oldGet.promise:freshGet.promise):
    {ok:true,pending:true,url:value.url,composer:saved});
  const oldReading=f.instance.refresh();
  assert.equal(f.calls.at(-1)!.url,root);
  f.setUrl(chat);const freshReading=f.instance.refresh();
  assert.equal(f.calls.at(-1)!.action,'get');
  assert.equal(f.calls.at(-1)!.url,chat,'allocation must allow a fresh read while the obsolete root GET is outstanding');
  freshGet.resolve({ok:true,url:chat,composer:saved});await freshReading;await tick();
  f.details().click();
  assert.equal(f.action('restore').hidden,false);
  assert.equal(f.action('restore').disabled,false,'a completed current read releases Restore even before the obsolete read settles');
  oldGet.resolve({ok:true,url:root,composer:armed});await oldReading;await tick();
  assert.match(f.toggle().getAttribute('aria-description')||'',/Confirmation pending/,'an obsolete root reply cannot replace the saved intent');
  assert.equal(f.action('restore').disabled,false);
  assert.equal(f.toggle().disabled,false);
  assert.deepEqual(f.composerState(),saved,'observation preserves the original objective and limits');
  assert.equal(f.state.nativeSends,0);assert.equal(f.state.draftReads,0);f.instance.dispose();
}

// The worker can confirm allocation before this page's route event arrives.
// Keep the first-message intent pending and paint a Goal only on its real URL.
{
  const f=fixture('https://chatgpt.com/');await tick();f.click(f.toggle());await tick();
  await f.instance.manualIntent({text:'Root native goal',baselineKey:'',eventAt:f.now()});
  const bound={...f.composerState()!,phase:'bound' as const,binding:{url:chat}};
  const record={...goal(chat),goal:'Root native goal'};
  f.respond(()=>({ok:true,url:chat,record,composer:bound}));await f.advance(5000);
  assert.equal(f.timers(),1,'a worker-first allocation stays within the existing confirmation window');
  f.details().click();assert.doesNotMatch(f.panel().textContent!,/another chat/);
  assert.equal(f.document.querySelector('[data-goal-objective]')!.textContent,'','allocated record is not painted at root');
  // A storage-triggered GET may also see bound state before location changes.
  f.respond(()=>({ok:true,url:'https://chatgpt.com/',record:null,composer:bound}));await f.instance.refresh();
  assert.equal(f.timers(),1);assert.equal(f.toggle().getAttribute('aria-checked'),'true');
  f.setUrl(chat);f.setRecord(record);f.setComposer(bound);f.respond(null);await f.instance.refresh();
  assert.equal(f.timers(),0);f.details().click();assert.match(f.panel().textContent!,/Root native goal/);f.instance.dispose();
  const g=fixture('https://chatgpt.com/');await tick();g.click(g.toggle());await tick();
  await g.instance.manualIntent({text:'Root native goal',baselineKey:'',eventAt:g.now()});
  g.respond(()=>({ok:true,url:chat,record,composer:{...g.composerState()!,phase:'bound',binding:{url:chat}}}));
  await g.advance(5000);g.setUrl(other);g.respond(()=>({ok:true,url:other,record:null,composer:null}));await g.instance.refresh();
  assert.equal(g.timers(),0);assert.equal(g.toggle().getAttribute('aria-checked'),'false','allocation evidence cannot follow a different chat');g.instance.dispose();
}

// A fresh conversation passes through ChatGPT's temporary local alias while
// the trusted first-message intent is still being persisted.
{
  const root='https://chatgpt.com/',alias='https://chatgpt.com/c/local-chatgpt%3Aabc-123';
  const f=fixture(root);await tick();f.click(f.toggle());await tick();
  const pending=deferred<Result>();const armed=f.composerState()!;
  f.respond(value=>value.action==='intent'?pending.promise:{ok:true,url:value.url,record:null,composer:f.composerState()});
  const intent=f.instance.manualIntent({text:'Original first goal',baselineKey:'',eventAt:f.now()});
  f.setUrl(alias);await f.instance.refresh();
  const saved:Composer={...armed,phase:'intent',intent:{text:'Original first goal',baselineKey:'',eventAt:f.now()}};
  f.setComposer(saved);pending.resolve({ok:true,url:root,record:null,composer:saved});
  assert.equal((await intent).ok,true,'temporary alias cannot discard a persisted first-message intent');
  assert.equal(f.toggle().getAttribute('aria-checked'),'true');
  f.setUrl(chat);f.respond(null);f.bindable();await f.instance.refresh();await f.advance(5000);
  assert.equal(f.composerState()?.phase,'bound','permanent chat receives the original intent');
  assert.equal(f.state.nativeSends,0,'allocation recovery never resends the first message');f.instance.dispose();
  const g=fixture(root);await tick();g.click(g.toggle());await tick();
  const slow=deferred<Result>(),old=g.composerState()!;
  g.respond(value=>value.action==='intent'?slow.promise:{ok:true,url:value.url,record:null,composer:null});
  const pendingIntent=g.instance.manualIntent({text:'First goal',baselineKey:'',eventAt:g.now()});
  g.setUrl(alias);await g.instance.refresh();
  g.setUrl('https://chatgpt.com/c/local-chatgpt%3Adifferent');await g.instance.refresh();
  slow.resolve({ok:true,url:root,record:null,composer:{...old,phase:'intent',intent:{text:'First goal',baselineKey:'',eventAt:g.now()}}});
  assert.equal((await pendingIntent).ok,false,'another temporary allocation cannot adopt a stale intent');g.instance.dispose();
}

// Persistence failures never turn the switch on, failed disarm/Stop never
// pretend it is off. Unknown native outcomes remain pending observations.
{
  const f=fixture();await tick();f.details().click();
  f.respond(()=>({ok:false,error:'Storage unavailable'}));f.click(f.toggle());await tick();
  assert.equal(f.toggle().getAttribute('aria-checked'),'false');assert.match(f.panel().textContent!,/Storage unavailable/);
  f.respond(null);f.click(f.toggle());await tick();
  f.respond(()=>({ok:false,error:'Disarm refused'}));f.click(f.toggle());await tick();
  assert.equal(f.toggle().getAttribute('aria-checked'),'true');assert.match(f.panel().textContent!,/Disarm refused/);
  f.respond(null);await f.instance.manualIntent({text:'Native goal',baselineKey:'/c/synthetic-goal-a|before',eventAt:f.now()});
  f.respond(()=>({ok:false,error:'Native outcome unknown'}));await f.advance(5000);
  assert.equal(f.timers(),1);assert.match(f.panel().textContent!,/Confirmation pending/);assert.doesNotMatch(f.panel().textContent!,/Native outcome unknown|timed out/);
  const count=f.calls.length;await f.advance(1000);assert.equal(f.calls.length,count);
  f.respond(null);f.notify();await tick();assert.match(f.panel().textContent!,/Confirmation pending/);assert.equal(f.timers(),1);
  f.click(f.toggle());await tick();assert.equal(f.calls.at(-1)!.action,'disarm');assert.equal(f.toggle().getAttribute('aria-checked'),'false');f.instance.dispose();
}

// A worker may finish this exact intent after this instance stopped polling.
// A fresh GET reconciles only its own binding error, never another intent/error.
for(const variant of ['same','different-intent','unrelated-error'] as const) {
  const f=fixture();await tick();f.details().click();f.click(f.toggle());await tick();
  await f.instance.manualIntent({text:'Late native goal',baselineKey:'before',eventAt:f.now()});
  const intent=f.composerState()!;
  f.respond(()=>({ok:false,refused:true,error:'Native binding explicitly refused'}));await f.advance(5000);
  assert.match(f.panel().textContent!,/Native binding explicitly refused/);
  if(variant==='unrelated-error') {f.respond(()=>({ok:false,error:'Unrelated permission failure'}));await f.instance.refresh();}
  const id=variant==='different-intent'?'different-arm':intent.id;
  const adopted={...goal(),id,goal:'Late native goal'};
  f.setRecord(adopted);f.setComposer({...intent,id,phase:'bound',binding:{url:chat}});f.respond(null);
  const bindCount=f.calls.filter(c=>c.action==='bind').length;
  await f.instance.refresh();
  if(variant==='same') {
    assert.doesNotMatch(f.panel().textContent!,/Native binding explicitly refused/);
    assert.match(f.panel().textContent!,/Active/);assert.equal(f.toggle().getAttribute('aria-checked'),'true');
  } else assert.match(f.panel().textContent!,variant==='different-intent'?/Native binding explicitly refused/:/Unrelated permission failure/);
  if(variant==='different-intent'){await f.instance.refresh();assert.match(f.panel().textContent!,/Native binding explicitly refused/);}
  assert.equal(f.calls.filter(c=>c.action==='bind').length,bindCount,'late GET does not restart or replay binding');
  assert.equal(f.state.nativeSends,0);f.instance.dispose();
}

// Reload resumes an intent within its original 30-minute observation window.
// Disposal clears timers, subscriptions and listeners and rejects late results.
{
  const f=fixture();await tick();
  f.setComposer({id:'saved-arm',phase:'intent',url:chat,intent:{text:'Saved native goal',baselineKey:'before',eventAt:f.now()-(30*60*1000-10000)},
    config:{rules:'Saved criteria',maxContinuations:10,maxMinutes:1440}});await f.instance.refresh();
  assert.equal(f.timers(),1);await f.advance(5000);assert.equal(f.timers(),1);await f.advance(5000);
  assert.equal(f.timers(),0);f.details().click();assert.match(f.panel().textContent!,/Confirmation pending/);assert.doesNotMatch(f.panel().textContent!,/timed out|Turn Goal off/);
  assert.equal(f.toggle().getAttribute('aria-checked'),'true','observation expiry does not disarm the saved intent');
  const count=f.calls.length;await f.advance(1000);assert.equal(f.calls.length,count);f.instance.dispose();
  const g=fixture();await tick();g.click(g.toggle());await tick();
  await g.instance.manualIntent({text:'Native goal',baselineKey:'before',eventAt:g.now()});
  const pending=deferred<Result>();g.respond(()=>pending.promise);await g.advance(5000);g.instance.dispose();g.instance.dispose();
  pending.resolve({ok:true,record:goal(),composer:{...g.composerState()!,phase:'bound',binding:{url:chat}}});await tick();
  assert.equal(g.timers(),0);assert.equal(g.unsubscribed(),1);assert.equal(g.document.querySelector('[data-chatgpt-goal-inline]'),null);
  g.remount();await tick();assert.equal(g.document.querySelector('[role=switch]'),null);assert.equal(g.nativeForm().isConnected,true);
}

// A stale arm/Get response cannot expose another chat's settings or state.
{
  const f=fixture();await tick();f.details().click();f.field('rules').value='Only for chat A';
  const pending=deferred<Result>();f.respond(()=>pending.promise);f.click(f.toggle());
  f.setUrl(other);f.respond(()=>({ok:true,url:other,record:null,composer:null}));await f.instance.refresh();
  pending.resolve({ok:true,url:chat,composer:{id:'stale-arm',phase:'armed',url:chat,
    config:{rules:'Only for chat A',maxContinuations:10,maxMinutes:1440}}});await tick();
  f.details().click();assert.equal(f.field('rules').value,'');assert.equal(f.toggle().getAttribute('aria-checked'),'false');
  f.respond(()=>({ok:true,url:chat,record:goal()}));await f.instance.refresh();
  assert.equal(f.toggle().disabled,false);assert.match(f.toggle().title,/Retry loading/);assert.match(f.panel().textContent!,/another chat/);f.instance.dispose();
}

// A reserved operation is a known pre-click refusal, not an unknown send.
{
  const f=fixture();await tick();f.setRecord({...goal(chat,'blocked'),operation:{status:'reserved'}});
  await f.instance.refresh();f.details().click();assert.match(f.panel().textContent!,/Message was not sent/);
  assert.doesNotMatch(f.panel().textContent!,/Previous send is unconfirmed/);
  f.setRecord({...goal(chat,'blocked'),operation:{status:'intent'}});await f.instance.refresh();
  assert.match(f.panel().textContent!,/Previous send is unconfirmed/);f.instance.dispose();
}

// Stopping an uncertain send retains the fence. An explicit Resume may ask
// the worker to verify it; the switch never creates a replacement Goal.
for(const opStatus of ['intent','clicked']) {
  const f=fixture();await tick();
  f.setRecord({...goal(chat,'stopped'),reason:'Явно остановлено после неизвестного исхода; проверьте журнал перед новым запуском',operation:{status:opStatus}});
  await f.instance.refresh();assert.equal(f.toggle().disabled,false);
  f.details().click();assert.match(f.panel().textContent!,/Resume verifies/);
  f.respond(()=>({ok:false,error:'Previous send is still unconfirmed'}));
  const draft=f.draft();f.click(f.toggle());await tick();
  assert.equal(f.calls.at(-1)!.action,'resume');assert.equal(f.calls.some(c=>c.action==='arm'),false);
  assert.equal(f.toggle().getAttribute('aria-checked'),'false','a missing proof keeps the uncertain Goal stopped');
  assert.equal(f.draft(),draft);assert.equal(f.state.draftReads,0);
  assert.equal(f.state.nativeSends,0);
  f.instance.dispose();
}

// The real effort button is display:flex inside an inline span and a block
// wrapper. Controls join its existing row without restyling native wrappers.
{
  const f=fixture(chat,false,false,true);await tick();
  const row=f.document.querySelector('[data-native-effort-row]')!;
  const nativeItem=row.firstElementChild!;
  assert.equal(f.toggle().parentElement!.parentElement,row,'Goal is a peer in the effort row');
  assert.equal(f.toggle().parentElement!.previousElementSibling,nativeItem);
  assert.equal(nativeItem.localName,'div');
  const wrapper=nativeItem.firstElementChild!;
  assert.equal(wrapper.localName,'span');assert.equal(wrapper.children.length,1,'native effort span keeps one button');
  assert.equal(wrapper.firstElementChild!.getAttribute('data-composer-navigation-target'),'reasoning');
  assert.equal(nativeItem.getAttribute('style'),null);assert.equal(wrapper.getAttribute('style'),null);
  assert.equal(nativeItem.className,'min-w-0');assert.equal(wrapper.className,'max-w-full');
  f.instance.dispose();assert.equal(row.children.length,1);assert.equal(nativeItem.isConnected,true);
}

// ChatGPT preserves hidden composers across SPA navigation. The controls must
// follow the active visible composer even while the previous anchor stays live.
{
  const f=fixture(chat,false,true);await tick();
  assert.equal(f.hiddenForm()!.isConnected,true);
  assert.equal(f.toggle().closest('form'),f.nativeForm(),'initial mounting skips retained inactive composer');
  assert.equal(f.hiddenForm()!.querySelector('[role=switch]'),null);
  const oldForm=f.nativeForm(),oldToggle=f.toggle();
  const activeShell=oldForm.parentElement!;
  activeShell.setAttribute('data-app-shell-active-page','false');
  const next=f.document.createElement('section');next.setAttribute('data-app-shell-active-page','true');
  next.innerHTML='<form><div id="prompt-textarea" contenteditable="true"></div><button type="button" data-composer-navigation-target="reasoning">Thinking</button></form>';
  f.document.querySelector('main')!.append(next);await tick();
  assert.equal(oldForm.isConnected,true);
  assert.equal(f.toggle(),oldToggle);assert.equal(f.toggle().closest('form'),next.querySelector('form'));
  assert.equal(oldForm.querySelector('[role=switch]'),null);
  assert.equal(f.document.querySelectorAll('[role=switch]').length,1);
  // Visibility can also change without adding/removing any native nodes.
  const retained=next.querySelector('form')!;
  activeShell.setAttribute('data-app-shell-active-page','true');next.setAttribute('data-app-shell-active-page','false');
  await tick();assert.equal(f.toggle().closest('form'),oldForm,'attribute-only page activation reattaches controls');
  assert.equal(retained.isConnected,true);f.instance.dispose();
}

// Even without app-shell markers, zero-size native controls are not active.
{
  const f=fixture(chat,false,true);await tick();
  for(const shell of f.document.querySelectorAll('[data-app-shell-active-page]'))shell.removeAttribute('data-app-shell-active-page');
  await f.instance.refresh();
  assert.equal(f.toggle().closest('form'),f.nativeForm());
  // Remove the active controls to force candidate selection with the hidden
  // composer first in document order, rather than merely exercising fast-path.
  f.toggle().parentElement!.remove();await tick();
  assert.equal(f.toggle().closest('form'),f.nativeForm());
  assert.equal(f.hiddenForm()!.querySelector('[role=switch]'),null);
  const oldForm=f.nativeForm();
  const next=oldForm.cloneNode(true) as unknown as HTMLElement;
  next.querySelector('[data-chatgpt-goal-inline]')?.remove();f.document.querySelector('main')!.append(next);await tick();
  assert.equal(f.toggle().closest('form'),oldForm);
  for(const el of oldForm.querySelectorAll('#prompt-textarea,button'))
    Object.defineProperty(el,'getBoundingClientRect',{value:()=>({left:0,top:0,width:0,height:0,right:0,bottom:0}),configurable:true});
  oldForm.setAttribute('style','display:none');await tick();
  assert.equal(oldForm.isConnected,true);assert.equal(f.toggle().closest('form'),next,'hidden connected anchor does not hold the fast-path');
  f.instance.dispose();
}

// A document_start script must survive a missing root/head, initialize once
// when parsing reaches readiness, and stay disposed if readiness arrives later.
{
  const f=fixture(chat,true);
  assert.equal(f.document.documentElement,null);assert.equal(f.calls.length,0);
  await f.instance.refresh();assert.equal(f.calls.length,0);
  f.ready();await tick();
  assert.equal(f.calls.length,1,'multiple readiness events initialize only once');
  assert.equal(f.document.querySelectorAll('[data-chatgpt-goal-inline=style]').length,1);
  assert.equal(f.toggle().getAttribute('aria-checked'),'false');
  f.remount();await tick();assert.equal(f.document.querySelectorAll('[role=switch]').length,1);
  f.instance.dispose();assert.equal(f.document.querySelector('[data-chatgpt-goal-inline]'),null);
  const disposed=fixture(chat,true);disposed.instance.dispose();disposed.ready();
  await tick();await disposed.instance.refresh();
  assert.equal(disposed.calls.length,0,'readiness cannot revive a disposed instance');
  assert.equal(disposed.document.querySelector('[data-chatgpt-goal-inline]'),null);
  assert.equal(disposed.unsubscribed(),1);
}

{
 const f=fixture();await tick();const original='Original objective\n  Preserve exact spacing';
 f.setRecord({...goal(),goal:original,supplements:[{userText:'First follow-up\nwith URL https://example.test/item'},{userText:'Second follow-up'}]});
 await f.instance.refresh();f.details().click();
 const objective=f.document.querySelector('[data-goal-objective]')!;
 assert.equal(objective.textContent,original);
 assert.equal(f.document.querySelector('[data-goal-followups]')!.textContent,'Update 1: First follow-up\nwith URL https://example.test/item\n\nUpdate 2: Second follow-up');
 assert.equal(objective.localName,'p');assert.equal(f.state.nativeSends,0);f.instance.dispose();
}
console.log('Inline Goal native arming, explicit intent, bounded confirmation, draft isolation, route fences, layout and disposal passed.');

// Reloaded isolated worlds share DOM but cannot rely on the old JS disposer.
{
 const f=fixture();await tick();const oldCalls=f.calls.length;
 runInContext(source,f.context);
 const replacement:Instance=runInContext('ChatGPTGoalInline',f.context).create({document:f.document,getUrl:()=>chat,
   alive:()=>true,request:async()=>({ok:true,url:chat,record:null,composer:null})});
 await tick();await tick();
 assert.equal(f.document.querySelectorAll('[data-chatgpt-goal-inline=controls]').length,1);
 assert.equal(f.document.querySelectorAll('[data-chatgpt-goal-inline=style]').length,1);
 await f.instance.refresh();assert.equal(f.calls.length,oldCalls,'superseded world cannot resume its requests');
 f.instance.dispose();await replacement.refresh();
 assert.equal(f.document.querySelectorAll('[data-chatgpt-goal-inline=controls]').length,1,'old disposal cannot remove new controls');
 assert.equal(f.state.draftReads,0);assert.equal(f.state.nativeSends,0);
 replacement.dispose();assert.equal(f.document.querySelector('[data-chatgpt-goal-inline]'),null);
}
// A legacy unconfirmed intent remains reviewable and requires a fresh trusted
// Restore action. Neither background refresh nor a page-created click consents.
{
 const f=fixture(chat);await tick();
 const saved:Composer={id:'saved-arm',phase:'intent',url:'https://chatgpt.com/',
  config:{rules:'Original criteria',maxContinuations:10,maxMinutes:1440},
  intent:{text:'Saved original objective',baselineKey:'',eventAt:f.now()-40000}};
 f.setComposer(saved);await f.instance.refresh();f.click(f.details());
 assert.equal(f.action('restore').hidden,false);assert.match(f.panel().textContent!,/Saved original objective/);
 const count=f.calls.length;f.action('restore').click();await tick();assert.equal(f.calls.length,count,'untrusted Restore is ignored');
 f.respond(value=>value.action==='restore'?{ok:true,url:chat,record:{...goal(chat),goal:saved.intent!.text},
  composer:{...saved,phase:'bound',binding:{url:chat}}}:{ok:true,url:chat,composer:saved});
 f.click(f.action('restore'));await tick();assert.equal(f.calls.at(-1)!.action,'restore');assert.equal(f.calls.at(-1)!.armId,'saved-arm');
 assert.equal(f.action('restore').hidden,true);assert.equal(f.state.nativeSends,0);assert.equal(f.state.draftReads,0);f.instance.dispose();
}

// Slow tabs may need minutes to expose the accepted native user. Observation
// remains presentation only: no replay, no deadline reset and one sparse timer.
{
 const f=fixture();await tick();f.click(f.toggle());await tick();
 const sentAt=f.now();await f.instance.manualIntent({text:'Saved lagging native objective',baselineKey:'before',eventAt:sentAt});
 f.details().click();assert.equal(f.nextDelay(),5000);
 await f.advance(30000);assert.equal(f.nextDelay(),30000);
 await f.advance(270000);assert.equal(f.nextDelay(),300000);
 f.respond(()=>{throw Error('Synthetic observation transport unavailable');});await f.advance(300000);
 assert.equal(f.timers(),1);assert.match(f.panel().textContent!,/Confirmation pending/);assert.doesNotMatch(f.panel().textContent!,/timed out|transport unavailable|Turn Goal off/);
 f.respond(null);await f.advance(10*60000);f.bindable();await f.advance(300000);
 assert.equal(f.timers(),0);assert.equal(f.composerState()!.phase,'bound');assert.match(f.panel().textContent!,/Active/);
 assert.equal(f.calls.filter(c=>c.action==='intent').length,1);assert.equal(f.calls.filter(c=>c.action==='disarm').length,0);
 assert.equal(f.calls.some(c=>c.action==='start'),false);assert.equal(f.state.nativeSends,0);assert.equal(f.state.draftReads,0);f.instance.dispose();
}
{
 const f=fixture();await tick();f.click(f.toggle());await tick();const at=f.now();
 await f.instance.manualIntent({text:'Long native confirmation',baselineKey:'before',eventAt:at});f.details().click();
 while(f.timers()) {assert.equal(f.timers(),1);const delay=f.nextDelay()!;assert.ok(delay>=0&&delay<=300000);await f.advance(delay);}
 assert.equal(f.now(),at+30*60000,'UI observation duration is exactly 30 minutes from original intent');
 assert.ok(f.calls.filter(c=>c.action==='bind').length<=21,'observation does not create a polling storm');
 assert.equal(f.toggle().getAttribute('aria-checked'),'true');assert.equal(f.composerState()!.phase,'intent');
 assert.match(f.panel().textContent!,/Confirmation pending.*objective is saved.*Background verification continues/);
 assert.doesNotMatch(f.panel().textContent!,/timed out|resend the original|Turn Goal off/);
 const count=f.calls.length;await f.advance(60*60000);assert.equal(f.calls.length,count);
 await f.instance.refresh();assert.equal(f.timers(),0,'GET/reload state cannot restart the original observation window');
 f.bindable();const saved=f.composerState()!;f.setRecord({...goal(),id:saved.id});f.setComposer({...saved,phase:'bound',binding:{url:chat}});
 await f.instance.refresh();assert.match(f.panel().textContent!,/Active/,'background accepted proof resolves expired UI observation');
 assert.equal(f.state.nativeSends,0);assert.equal(f.state.draftReads,0);f.instance.dispose();
}
{
 const f=fixture();await tick();f.click(f.toggle());await tick();
 await f.instance.manualIntent({text:'Intent cancelled by owner',baselineKey:'before',eventAt:f.now()});assert.equal(f.timers(),1);
 f.click(f.toggle());await tick();assert.equal(f.timers(),0,'explicit disarm cancels the only confirmation timer');
 const calls=f.calls.length;await f.advance(30*60000);assert.equal(f.calls.length,calls);assert.equal(f.composerState()!.phase,'disabled');f.instance.dispose();
}
console.log('Lag-tolerant Goal confirmation: 30-minute original window, sparse single timer, pending-not-failure, late proof and explicit cancellation passed.');
{
 const f=fixture();await tick();
 f.setRecord({...goal(chat,'blocked'),reason:'Модель ответила точным маркером GOAL_BLOCKED'});
 await f.instance.refresh();f.details().click();
 assert.equal(f.action('resume').hidden,false);
 assert.equal(f.action('resume').disabled,false);
 f.click(f.action('resume'));await tick();assert.equal(f.calls.at(-1)!.action,'resume');
 f.instance.dispose();
}
{
 const f=fixture();await tick();f.setRecord({...goal(chat,'blocked'),reason:'Восстановление запроса завершилось ошибкой'});await f.instance.refresh();
 const banner=f.element<HTMLElement>('[data-chatgpt-goal-inline=banner]');assert.match(banner.textContent!,/Recovery paused/);
 let bubbled=0;banner.addEventListener('click',()=>bubbled++);f.click(f.element<HTMLElement>('[aria-label="Resume Goal"]'));await tick();
 assert.equal(bubbled,0,'action clicks must not reach a parent handler');assert.equal(f.calls.at(-1)!.action,'resume');f.instance.dispose();
}
{
 const f=fixture();await tick();f.setRecord({...goal(chat,'blocked'),reason:'Восстановление запроса завершилось ошибкой',resumeRequested:true});await f.instance.refresh();
 assert.match(f.element<HTMLElement>('[data-chatgpt-goal-inline=banner]').textContent!,/Resume queued/);
 assert.equal(f.toggle().getAttribute('aria-checked'),'true');assert.equal(f.element<HTMLButtonElement>('[aria-label="Resume Goal"]').disabled,true);
 f.click(f.toggle());await tick();assert.equal(f.calls.at(-1)!.action,'stop','the user can cancel a queued resume');f.instance.dispose();
}

{
 const f=fixture();await tick();f.setRecord({...goal(chat,'handoff'),preHandoffPhase:'paused',resumeRequested:true});
 await f.instance.refresh();assert.equal(f.toggle().getAttribute('aria-checked'),'true');
 f.click(f.toggle());await tick();assert.equal(f.calls.at(-1)!.action,'stop','queued Resume can be cancelled during paused handoff');f.instance.dispose();
}

// A burst of storage notices must not replace every slow read before it can
// hydrate the saved Goal. Coalesce observations, then fetch one fresh snapshot.
{
 const f=fixture();await tick();const saved=goal();f.setRecord(saved);
 const slow=deferred<Result>();f.respond(()=>slow.promise);
 const before=f.calls.length,reading=f.instance.refresh();
 for(let i=0;i<25;i++)f.notify();
 assert.equal(f.calls.length-before,1,'one in-flight Goal read per page under storage-notice bursts');
 f.respond(null);slow.resolve({ok:true,url:chat,record:saved});await reading;await tick();
 assert.equal(f.toggle().getAttribute('aria-checked'),'true');assert.equal(f.toggle().disabled,false);
 assert.equal(f.calls.length-before,2,'one trailing observation gets the newest state');
 assert.equal(f.state.nativeSends,0);assert.equal(f.state.draftReads,0);f.instance.dispose();
}

{
 const health=deferred<any>();let queries=0;
 const f=fixture(chat,false,false,false,false,async url=>{queries++;assert.equal(url,chat);return health.promise;});
 await tick();const reads=f.calls.length;f.details().click();await tick();
 const controls=f.element<HTMLElement>('[data-chatgpt-goal-inline=controls]');
 assert.equal(controls.getAttribute('data-chatgpt-goal-version'),'fixture-build');
 assert.equal(controls.getAttribute('data-chatgpt-goal-background'),'checking');assert.equal(queries,1);
 health.resolve({ok:true,version:'fixture-worker',startupRecovered:false,queue:{stage:'recovery'},record:{goal:'Do not expose diagnostic record'}});await tick();
 assert.equal(controls.getAttribute('data-chatgpt-goal-background'),'startup');assert.equal(controls.getAttribute('data-chatgpt-goal-worker-version'),'fixture-worker');
 assert.equal(f.calls.length,reads,'health observation does not query or mutate Goal records');
 assert.equal(f.document.body.textContent!.includes('Do not expose diagnostic record'),false);assert.equal(f.state.nativeSends,0);assert.equal(f.state.draftReads,0);f.instance.dispose();
}

// A background observation may stall while another tab or the machine is busy.
// A hydrated switch remains usable; an older GET cannot overwrite a newer Arm.
{
 const f=fixture();await tick();const stale=deferred<Result>();
 f.respond(value=>value.action==='get'?stale.promise:{ok:true,url:chat,composer:{id:'new-arm',phase:'armed',url:chat,config:{rules:'',maxContinuations:30,maxMinutes:1440}}});
 const reading=f.instance.refresh();
 assert.equal(f.toggle().disabled,false,'a background read must not disable a hydrated Goal switch');
 f.click(f.toggle());await tick();
 assert.equal(f.calls.at(-1)!.action,'arm');assert.equal(f.toggle().getAttribute('aria-checked'),'true');
 stale.resolve({ok:true,url:chat,record:null,composer:null});await reading;await tick();
 assert.equal(f.toggle().getAttribute('aria-checked'),'true','late pre-action snapshot must not undo Arm');
 assert.equal(f.state.nativeSends,0);assert.equal(f.state.draftReads,0);f.instance.dispose();
}

// Shared Goal changes and this tab's composer reconcile; foreign tabs and
// journal-overlay traffic do not create another read storm.
{
 const f=fixture();await tick();const before=f.calls.length;
 for(let i=0;i<100;i++)f.notify(['chatgpt-goal-composer:'+(8+i),'chatgpt-journal-event:'+i]);
 f.notify(['chatgpt-goal:'+other]);await tick();
 assert.equal(f.calls.length,before,'unrelated storage notices cause no Goal reads');
 f.notify(['chatgpt-goal-composer:7']);await tick();
 assert.equal(f.calls.length,before+1,'own composer is observed');
 f.setRecord(goal());f.notify(['chatgpt-goal:'+chat]);await tick();
 assert.equal(f.toggle().getAttribute('aria-checked'),'true');
 f.setRecord({...goal(),phase:'stopped'});f.notify(['chatgpt-goal:'+chat]);await tick();
 assert.equal(f.toggle().getAttribute('aria-checked'),'false','shared Stop remains authoritative');
 assert.equal(f.state.nativeSends,0);assert.equal(f.state.draftReads,0);f.instance.dispose();
}
{
 const f=fixture('https://chatgpt.com/');await tick();
 const config={rules:'Keep criteria',maxContinuations:9,maxMinutes:70};
 f.setComposer({id:'saved-first-arm',phase:'armed',url:'https://chatgpt.com/',config,
   requestCandidate:{submission:{userText:'Original sent objective'}}});
 f.setUrl(chat);await f.instance.refresh();
 assert.equal(f.toggle().getAttribute('aria-checked'),'true','allocation keeps the saved armed state visible');
 assert.match(f.element<HTMLElement>('[data-chatgpt-goal-inline=banner]').textContent!,/Goal pending.*Original sent objective/);
 f.click(f.details());await tick();
 assert.equal(f.action('restore').hidden,false);
 const before=f.calls.length;
 f.action('restore').click();await tick();assert.equal(f.calls.length,before,'page-created Restore is not consent');
 f.respond(value=>value.action==='restore'?{ok:true,url:chat,tabId:7,record:{...goal(),id:'saved-first-arm',goal:'Original sent objective'},
   composer:{id:'saved-first-arm',phase:'bound',url:'https://chatgpt.com/',config,binding:{url:chat}}}:{ok:false});
 f.click(f.action('restore'));await tick();
 assert.equal(f.calls.at(-1)!.action,'restore');assert.equal(f.calls.at(-1)!.armId,'saved-first-arm');
 assert.match(f.element<HTMLElement>('[data-chatgpt-goal-inline=banner]').textContent!,/Checking chat/);
 assert.equal(f.toggle().getAttribute('aria-checked'),'true');assert.equal(f.action('restore').hidden,true);
 assert.equal(f.state.nativeSends,0);assert.equal(f.state.draftReads,0);f.instance.dispose();
}

{
 const f=fixture();await tick();f.setRecord({...goal(chat,'stopped'),deadlineAt:f.now()+3600000,stoppedReconciliation:{operationId:'proven-old-op'}});await f.instance.refresh();
 assert.equal(f.toggle().disabled,false);assert.equal(f.toggle().getAttribute('aria-checked'),'false');
 const resume=f.element<HTMLButtonElement>('[aria-label="Resume Goal"]');assert.equal(resume.hidden,false);assert.equal(resume.disabled,false);
 f.click(f.toggle());await tick();assert.equal(f.calls.at(-1)!.action,'resume','one click resumes the original reconciled Goal instead of replacing its objective');
 assert.equal(f.toggle().getAttribute('aria-checked'),'true');assert.equal(f.state.nativeSends,0);assert.equal(f.state.draftReads,0);f.instance.dispose();
}

{
 const f=fixture();await tick();f.setRecord({...goal(chat,'stopped'),operation:{id:'unknown-op',status:'intent'}});await f.instance.refresh();
 assert.equal(f.toggle().disabled,false,'a stopped operation offers an explicit verification action');
 f.respond(()=>({ok:false,error:'Previous send is still unconfirmed. Goal and history were kept.'}));
 f.click(f.toggle());await tick();assert.equal(f.calls.at(-1)!.action,'resume');assert.equal(f.calls.at(-1)!.goalId,goal().id);
 assert.equal(f.toggle().getAttribute('aria-checked'),'false','unproven sends remain stopped after the failed verification');
 assert.equal(f.state.nativeSends,0);assert.equal(f.state.draftReads,0);f.instance.dispose();
}

for(const status of ['intent','reserved','clicked']) {
 const f=fixture();await tick();
 f.setRecord({...goal(chat,'blocked'),operation:{id:'unknown-op',status}});await f.instance.refresh();
 const resume=f.element<HTMLButtonElement>('[aria-label="Resume Goal"]');
 assert.equal(resume.hidden,false);assert.equal(resume.disabled,false);
 f.respond(()=>({ok:true,url:chat,record:{...goal(chat,'blocked'),operation:{id:'unknown-op',status},resumeRequested:true}}));
 f.click(f.toggle());await tick();assert.equal(f.calls.at(-1)!.action,'resume');
 assert.equal(f.calls.at(-1)!.goalId,goal().id);assert.equal(f.calls.some(c=>c.action==='arm'),false);
 assert.equal(f.state.nativeSends,0);assert.equal(f.state.draftReads,0);
 assert.equal(f.element<HTMLButtonElement>('[aria-label="Resume Goal"]').disabled,true,'queued observation cannot issue a second Resume');
 f.instance.dispose();
}

// A lost GET must not leave the Goal switch disabled forever. A timeout only
// permits another observation; it never authorizes an Arm or repeats a send.
{
 const lost=deferred<Result>();const f=fixture(chat,false,false,false,false,null,lost.promise);await tick();
 assert.equal(f.toggle().disabled,true);
 await f.advance(10000);
 assert.equal(f.toggle().disabled,false,'a lost read leaves a safe retry control');
 assert.match(f.toggle().title,/Retry loading/);
 const saved={...goal(),supplements:[{userText:'Keep the synthetic follow-up'}]};f.setRecord(saved);
 f.click(f.toggle());await tick();
 assert.equal(f.toggle().getAttribute('aria-checked'),'true');
 assert.equal(f.calls.every(c=>c.action==='get'),true,'retrying the read never arms, stops or resends');
 lost.resolve({ok:true,url:chat,record:null});await tick();
 assert.equal(f.toggle().getAttribute('aria-checked'),'true','a late obsolete GET cannot erase the saved Goal');
 f.details().click();assert.match(f.panel().textContent!,/Keep the synthetic follow-up/);
 assert.equal(f.state.nativeSends,0);assert.equal(f.state.draftReads,0);assert.equal(f.timers(),0);f.instance.dispose();
}

{
 const f=fixture();await tick();const pending=deferred<Result>();
 f.respond(value=>value.action==='arm'?pending.promise:{ok:true,url:value.url});
 f.click(f.toggle());await f.advance(10000);
 assert.equal(f.toggle().disabled,true,'an unknown mutating Arm outcome is not released by the GET deadline');
 assert.equal(f.calls.filter(c=>c.action==='arm').length,1);assert.equal(f.state.nativeSends,0);
 f.instance.dispose();pending.resolve({ok:false,error:'Synthetic delayed Arm refusal'});await tick();assert.equal(f.timers(),0);
}

{
 const f=fixture();await tick();f.setRecord({...goal(chat,'stopped'),operation:{id:'unknown-op',status:'clicked'}});await f.instance.refresh();
 f.respond(()=>({ok:false,error:'Waiting for the earlier sent message. Goal and history are saved.',errorCode:'GOAL_ACK_HISTORY_UNAVAILABLE',detailCode:'historical-user-not-rendered'} as Result));
 f.click(f.toggle());await tick();
 const control=f.element<HTMLElement>('[data-chatgpt-goal-inline=controls]');
 assert.equal(control.getAttribute('data-chatgpt-goal-error-code'),'GOAL_ACK_HISTORY_UNAVAILABLE');
 assert.equal(control.getAttribute('data-chatgpt-goal-error-detail'),'historical-user-not-rendered');
 assert.equal(f.toggle().getAttribute('aria-checked'),'false');assert.equal(f.state.nativeSends,0);assert.equal(f.state.draftReads,0);
 f.respond(()=>({ok:true,url:chat,record:goal()}));await f.instance.refresh();
 assert.equal(control.hasAttribute('data-chatgpt-goal-error-code'),false,'a successful fresh observation retires stale diagnostics');
 f.instance.dispose();
}

// Persisted TASK_WAIT countdown is display-only; Goal elapsed stays distinct.
{
 const f=fixture();await tick();const record={...goal(),taskWait:{dueAt:f.now()+299000,minutes:5}};
 f.setRecord(record);await f.instance.refresh();
 const status=f.element('.cggi-banner strong');
 assert.match(status.textContent!,/04:59 left/);
 const before=f.calls.length;await f.advance(299000);await f.instance.refresh();
 assert.match(status.textContent!,/Ready to continue/);assert.doesNotMatch(status.textContent!,/-\d/);
 assert.ok(f.calls.slice(before).every(call=>['get','composer-get'].includes(call.action||'')),'countdown cannot dispatch a message');
 const form=f.document.querySelector('form')!;
 assert.ok(form.getAttribute('data-cggi-compact-composer'));
 const css=f.document.querySelector('style')!.textContent!;
 const selector=css.split('\n').find(line=>line.includes('width:36px!important'))!.split('{')[0]!;
 const selected=Array.from(f.document.querySelectorAll(selector));
 assert.ok(selected.includes(form.querySelector('[data-testid="send-button"]')!));
 assert.ok(!selected.includes(form.querySelector('[data-composer-navigation-target="reasoning"]')!));
 assert.ok(!selected.includes(f.toggle()),'Goal action remains full size');
 const unrelated=f.document.createElement('form');unrelated.innerHTML='<button data-testid="send-button">Unrelated send</button>';
 f.document.body.append(unrelated);assert.ok(!Array.from(f.document.querySelectorAll(selector)).includes(unrelated.firstElementChild!));
 f.instance.dispose();assert.equal(form.hasAttribute('data-cggi-compact-composer'),false,'disposal restores native composer styling');
}

// Compact CSS must not collapse an empty native editor and make attach remove
// and reinsert its own controls forever. Drain the real observer with a cap.
{
 const {window,document}=parseHTML('<html><head></head><body><main></main></body></html>');
 let callbacks=0,childChanges=0,limited=false,draftReads=0,nativeSends=0;
 const NativeObserver=window.MutationObserver;
 class BoundedObserver {
  readonly inner:MutationObserver;
  constructor(callback:MutationCallback){this.inner=new NativeObserver(records=>{
   callbacks++;childChanges+=records.filter(record=>record.type==='childList').length;
   if(callbacks>=16){limited=true;this.inner.disconnect();return;}
   callback(records,this.inner);
  });}
  observe(target:Node,options:MutationObserverInit){this.inner.observe(target,options);}
  disconnect(){this.inner.disconnect();}
 }
 // linkedom's window proxy supplies its native MutationObserver directly;
 // provide a scoped defaultView to wrap that real observer with the cap.
 Object.defineProperty(document,'defaultView',{configurable:true,value:{
  MutationObserver:BoundedObserver,setTimeout,clearTimeout,setInterval:()=>0,clearInterval:()=>{},
  addEventListener:window.addEventListener.bind(window),removeEventListener:window.removeEventListener.bind(window),
  getComputedStyle:(element:Element)=>({display:(element as HTMLElement).style.display||'block',visibility:'visible'}),
  innerWidth:1200,innerHeight:900
 }});
 Object.defineProperty(window.HTMLElement.prototype,'getBoundingClientRect',{configurable:true,value:()=>({left:240,top:600,width:300,height:32})});
 Object.defineProperty(window.HTMLElement.prototype,'getClientRects',{configurable:true,value(this:HTMLElement){
  if(this.closest('[hidden],[inert],[aria-hidden="true"],[data-app-shell-active-page="false"]'))return [];
  let height=32;
  if(this.id==='prompt-textarea') {
   // Model the native empty editor's min-height through the actual injected
   // stylesheet declarations. Compact rules follow native styles and the
   // editor-specific rule has higher specificity than its ancestry reset.
   for(const style of document.querySelectorAll('style'))for(const candidate of style.sheet?.cssRules||[]) {
    const rule=candidate as CSSStyleRule,value=rule.style?.getPropertyValue('min-height');
    if(value&&rule.selectorText&&this.matches(rule.selectorText))height=Number.parseFloat(value);
   }
  }
  return height>0?[{left:240,top:600,width:300,height}]:[];
 }});
 function mountComposer(){
  const form=document.createElement('form');
  form.innerHTML='<div data-composer-body><div id="prompt-textarea" contenteditable="true"></div><div><button type="button" data-composer-navigation-target="reasoning">Thinking</button><button type="submit" data-testid="send-button">Send</button></div></div>';
  const editor=form.querySelector('#prompt-textarea')!;
  Object.defineProperty(editor,'textContent',{configurable:true,get(){draftReads++;return '';}});
  form.addEventListener('submit',event=>{event.preventDefault();nativeSends++;});
  document.querySelector('main')!.append(form);return form;
 }
 let form=mountComposer();
 const context=createContext({document,console,URL});runInContext(policy,context);runInContext(source,context);
 const instance:Instance=runInContext('ChatGPTGoalInline',context).create({document,getUrl:()=>chat,
  request:async()=>({ok:true,url:chat,record:null,composer:null})});
 try {
  await tick();assert.equal(limited,false,'own compact styles must settle before the real MutationObserver drain cap');
  assert.ok(callbacks<8);assert.ok(childChanges<24);
  assert.equal(form.querySelector('#prompt-textarea')!.getClientRects()[0]!.height,20,'an empty compact editor retains one visible line');
  assert.equal(form.querySelectorAll('[data-chatgpt-goal-inline=controls]').length,1);
  const settled=callbacks;await tick();assert.equal(callbacks,settled,'own mutations stop without another callback');
  const old=form;old.remove();form=mountComposer();await tick();
  assert.equal(limited,false);assert.equal(old.hasAttribute('data-cggi-compact-composer'),false);
  assert.equal(form.querySelectorAll('[data-chatgpt-goal-inline=controls]').length,1,'a real composer remount still attaches once');
  form.hidden=true;await tick();
  assert.equal(form.hasAttribute('data-cggi-compact-composer'),false,'hidden composers remain ineligible');
  assert.equal(document.querySelectorAll('[data-chatgpt-goal-inline=controls]').length,0);
  form.hidden=false;await tick();
  assert.equal(limited,false);assert.equal(form.querySelectorAll('[data-chatgpt-goal-inline=controls]').length,1);
  assert.equal(draftReads,0);assert.equal(nativeSends,0);
 } finally {instance.dispose();}
}

// A replacement UI owns its marker; disposing the old instance cannot erase it.
{
 const f=fixture();await tick();
 const form=f.document.querySelector('form')!;
 const oldToken=form.getAttribute('data-cggi-compact-composer');assert.ok(oldToken);
 const next=runInContext('ChatGPTGoalInline',f.context).create({document:f.document,getUrl:()=>chat,
  request:async()=>({ok:true,url:chat,tabId:7,record:null,composer:null}),alive:()=>true});
 await tick();const newToken=form.getAttribute('data-cggi-compact-composer');assert.ok(newToken);assert.notEqual(newToken,oldToken);
 f.instance.dispose();assert.equal(form.getAttribute('data-cggi-compact-composer'),newToken);
 await next.refresh();assert.equal(form.getAttribute('data-cggi-compact-composer'),newToken);
 next.dispose();assert.equal(form.hasAttribute('data-cggi-compact-composer'),false);
}
// The supported form-less composer body itself receives scoped padding.
{
 const f=fixture();await tick();const form=f.document.querySelector('form')!,body=form.querySelector('[data-composer-body]')!;
 form.replaceWith(body);await f.instance.refresh();await tick();
 assert.ok(body.getAttribute('data-cggi-compact-composer'));
 const css=f.document.querySelector('style')!.textContent!;
 const paddingSelector=css.split('\n').find(line=>line.includes('padding:4px 8px!important'))!.split('{')[0]!;
 assert.ok(Array.from(f.document.querySelectorAll(paddingSelector)).includes(body),'self-marked native body receives padding');
 f.instance.dispose();assert.equal(body.hasAttribute('data-cggi-compact-composer'),false);
}

// Copy preserves the original objective, leaves updates/status separate and never submits.
{
 const f=fixture();await tick();const text='Exact objective\n  with spacing';
 f.setRecord({...goal(),goal:text,supplements:[{userText:'Keep this update'}]});await f.instance.refresh();f.details().click();
 const copies:string[]=[];
 f.context.navigator={clipboard:{writeText:async(value:string)=>{copies.push(value);}}};
 const copy=f.element('[data-goal-copy]');copy.click();await tick();assert.deepEqual(copies,[],'untrusted page click cannot overwrite clipboard');
 f.click(copy);await tick();assert.deepEqual(copies,[text]);assert.equal(f.element('[data-goal-copy-feedback]').textContent,'Copied.');
 assert.equal(f.element('[data-goal-objective]').textContent,text);
 assert.ok(!f.element('.cggi-status-card').contains(f.element('[data-goal-objective]')));
 assert.match(f.element('[data-goal-followups]').textContent!,/Keep this update/);
 f.context.navigator={clipboard:{writeText:async()=>{throw Error('denied');}}};
 f.click(copy);await tick();assert.match(f.element('[data-goal-copy-feedback]').textContent!,/Ctrl\/Cmd\+C/);
 assert.equal(f.state.nativeSends,0);assert.equal(f.state.draftReads,0);f.instance.dispose();
}

// A trusted click can arrive after SPA navigation but before the old panel
// is repainted. Copy and export may only use the current chat's state.
for(const action of ['copy','journal']){
 const f=fixture();await tick();
 f.setRecord({...goal(),goal:'Old private objective'});await f.instance.refresh();f.details().click();
 const copies:string[]=[];
 f.context.navigator={clipboard:{writeText:async(value:string)=>{copies.push(value);}}};
 const button=f.element('[data-goal-'+action+']');
 const before=f.calls.length;
 f.setUrl(other);f.setRecord({...goal(other),goal:'New objective'});
 f.click(button);await tick();
 assert.deepEqual(copies,[],'stale route cannot copy the old objective');
 assert.equal(f.calls.slice(before).filter(call=>call.type==='CHATGPT_JOURNAL_DOWNLOAD').length,0,'stale route cannot request the old log');
 assert.equal(f.calls.at(-1)?.url,other,'the stale action refreshes the actual route');
 f.details().click();
 f.click(f.element('[data-goal-'+action+']'));await tick();
 if(action==='copy')assert.deepEqual(copies,['New objective']);
 else assert.equal(f.calls.at(-1)?.url,other);
 assert.equal(f.state.nativeSends,0);assert.equal(f.state.draftReads,0);
 f.instance.dispose();
}

// Unlabelled native wrappers also lose stacked padding; remounts are reversible.
{
 const f=fixture();await tick();const editor=f.document.querySelector('#prompt-textarea')!;
 const wrapper=f.document.createElement('div');wrapper.style.padding='24px';editor.before(wrapper);wrapper.append(editor);
 await f.instance.refresh();assert.ok(wrapper.hasAttribute('data-cggi-compact-padding'));
 const previous=f.document.createElement('div');wrapper.before(previous);previous.append(wrapper);
 await f.instance.refresh();assert.ok(previous.hasAttribute('data-cggi-compact-padding'),'new wrapper around the same editor is detected');
 const reasoning=f.document.querySelector('[data-composer-navigation-target="reasoning"]')!;
 assert.equal(reasoning.hasAttribute('data-cggi-compact-padding'),false,'model selector internals retain native spacing');
 f.instance.dispose();assert.equal(wrapper.hasAttribute('data-cggi-compact-padding'),false);assert.equal(previous.hasAttribute('data-cggi-compact-padding'),false);
 assert.equal(wrapper.style.padding,'24px','original inline styles survive disposal');
}

// Ambient GET notices cannot erase a refusal and make Arm silently fall back Off.
{
 const f=fixture();await tick();f.respond(value=>value.action==='arm'?{ok:false,error:'Arm refused by saved Goal'}:{ok:true,url:chat,record:null,composer:null});
 f.click(f.toggle());await tick();assert.match(f.panel().textContent!,/Arm refused/);
 f.notify();await tick();assert.match(f.panel().textContent!,/Arm refused/,'read-only refresh retains the actionable reason');
 assert.equal(f.toggle().getAttribute('aria-checked'),'false');
 f.respond(null);f.click(f.toggle());await tick();assert.equal(f.toggle().getAttribute('aria-checked'),'true');
 assert.doesNotMatch(f.panel().textContent!,/Arm refused/);assert.equal(f.state.nativeSends,0);f.instance.dispose();
}

// Reconnection can select a different painted surface; stale markers cannot stack.
{
 const f=fixture();await tick();const form=f.document.querySelector('form')!,body=form.querySelector('[data-composer-body]')!;
 assert.ok(body.hasAttribute('data-cggi-compact-surface'));
 Object.defineProperty(f.document.defaultView!,'getComputedStyle',{configurable:true,value:(el:Element)=>({display:'block',visibility:'visible',borderBottomLeftRadius:el===form?'24px':'0px',backgroundColor:el===form?'rgb(36, 36, 36)':'transparent'})});
 runInContext(source,f.context);
 const next:Instance=runInContext('ChatGPTGoalInline',f.context).create({document:f.document,getUrl:()=>chat,alive:()=>true,request:async()=>({ok:true,url:chat,record:null,composer:null})});
 await tick();assert.equal(body.hasAttribute('data-cggi-compact-surface'),false);assert.ok(form.hasAttribute('data-cggi-compact-surface'));
 assert.equal(f.document.querySelectorAll('[data-cggi-compact-surface]').length,1);
 const token=form.getAttribute('data-cggi-compact-surface');f.instance.dispose();assert.equal(form.getAttribute('data-cggi-compact-surface'),token);
 next.dispose();assert.equal(f.document.querySelectorAll('[data-cggi-compact-surface]').length,0);
}

// Diagnostics must remain usable while Goal is pending, without taking over
// its busy state, reading the draft or performing a Goal action.
{
 const f=fixture(),saved=goal(),beforeGoal=structuredClone(saved);await tick();f.setRecord(saved);await f.instance.refresh();f.details().click();
 const button=f.element('[data-goal-journal]');
 const prepared=deferred<Result>();f.respond(value=>value.type==='CHATGPT_JOURNAL_DOWNLOAD'?prepared.promise:{ok:true,url:chat,record:saved});
 const before=f.calls.length;button.click();await tick();assert.equal(f.calls.length,before,'page-created clicks cannot export private logs');
 f.click(button);await tick();assert.equal(button.disabled,true);assert.equal(f.calls.at(-1)!.type,'CHATGPT_JOURNAL_DOWNLOAD');
 assert.equal(f.calls.at(-1)!.url,chat);assert.equal(f.calls.at(-1)!.action,undefined);
 f.click(button);await tick();assert.equal(f.calls.length,before+1,'a pending export cannot be started twice');
 assert.equal(f.toggle().disabled,false,'diagnostics do not disable Goal controls');
 prepared.resolve({ok:true});await tick();assert.equal(button.disabled,false);assert.match(f.element<HTMLElement>('[data-goal-journal-feedback]').textContent!,/background/);
 assert.deepEqual(saved,beforeGoal);assert.equal(f.calls.filter(call=>call.action&&call.action!=='get').length,0);assert.equal(f.state.nativeSends,0);assert.equal(f.state.draftReads,0);f.instance.dispose();
}
{
 const f=fixture('https://chatgpt.com/');await tick();f.details().click();assert.equal(f.element('[data-goal-journal]').disabled,true,'unsaved chats cannot export unrelated logs');f.instance.dispose();
}

// A cold timed-out observation must not turn storage notices into an endless
// disabled retry loop. Only an explicit retry observes again; it never Arms.
{
 const pending=deferred<Result>();const f=fixture(chat,false,false,false,false,null,pending.promise);await tick();
 f.respond(()=>pending.promise);
 f.notify(['chatgpt-goal:https://chatgpt.com/c/foreign']);
 await f.advance(10000);
 assert.equal(f.calls.length,1,'timeout discards queued storage refresh instead of immediately disabling Retry');
 assert.equal(f.toggle().disabled,false,'unknown state exposes usable observation retry');
 assert.match(f.toggle().getAttribute('aria-description')!,/taking longer/);
 for(let i=0;i<3;i++){f.notify(['chatgpt-goal:https://chatgpt.com/c/foreign']);await f.advance(10000);}
 assert.equal(f.calls.length,1,'foreign notices cannot restart a failed cold read');
 const saved=goal();f.respond(()=>({ok:true,url:chat,record:saved,composer:null}));
 f.toggle().click();await tick();assert.equal(f.calls.length,1,'untrusted switch clicks cannot retry');
 f.click(f.toggle());await tick();assert.equal(f.calls.length,2);assert.equal(f.calls.at(-1)!.action,'get');
 assert.equal(f.toggle().getAttribute('aria-checked'),'true','successful explicit read adopts original saved Goal');
 pending.resolve({ok:true,url:chat,record:null,composer:null});await tick();
 assert.equal(f.toggle().getAttribute('aria-checked'),'true','late timed-out result cannot erase adopted Goal');
 assert.ok(f.calls.every(call=>call.action==='get'));assert.equal(f.state.nativeSends,0);assert.equal(f.state.draftReads,0);f.instance.dispose();
}

// A valid asynchronous bind retires an earlier GET failure and restores
// same-chat observation, so a subsequent authoritative Stop is adopted.
{
 const f=fixture();await tick();f.click(f.toggle());await tick();
 await f.instance.manualIntent({text:'Original verified objective',baselineKey:'/c/synthetic-goal-a|before',eventAt:f.now()});
 const intent=f.composerState()!,get=deferred<Result>(),bind=deferred<Result>();
 f.respond(value=>value.action==='get'?get.promise:value.action==='bind'?bind.promise:{ok:false});
 const observing=f.instance.refresh();await f.advance(5000);await f.advance(5000);await observing;
 assert.match(f.toggle().getAttribute('aria-description')!,/taking longer/);
 const saved={...goal(),id:intent.id,goal:'Original verified objective'};
 const bound:Composer={...intent,phase:'bound',binding:{url:chat}};
 f.setRecord(saved);f.setComposer(bound);bind.resolve({ok:true,url:chat,tabId:7,record:saved,composer:bound});await tick();
 assert.equal(f.toggle().getAttribute('aria-checked'),'true');
 f.respond(null);f.setRecord({...saved,phase:'stopped'});const before=f.calls.length;
 f.notify(['chatgpt-goal:'+chat]);await tick();
 assert.equal(f.calls.length,before+1,'successful binding clears failed-read suppression for authoritative updates');
 assert.equal(f.calls.at(-1)!.action,'get');assert.equal(f.toggle().getAttribute('aria-checked'),'false','same-chat Stop remains authoritative');
 get.resolve({ok:true,url:chat,record:saved,composer:bound});await tick();assert.equal(f.toggle().getAttribute('aria-checked'),'false','late timed-out GET cannot undo Stop');
 assert.equal(f.state.nativeSends,0);assert.equal(f.state.draftReads,0);f.instance.dispose();
}

// A failed background GET must not hide a later exact-chat Stop notice.
{
 const f=fixture();await tick();const saved=goal();f.setRecord(saved);await f.instance.refresh();
 const held=deferred<Result>();f.respond(()=>held.promise);const reading=f.instance.refresh();await f.advance(10000);await reading;
 assert.equal(f.toggle().getAttribute('aria-checked'),'true','failed read preserves the known Goal');
 f.respond(null);f.setRecord({...saved,phase:'stopped'});const before=f.calls.length;
 f.notify(['chatgpt-goal:'+chat]);await tick();
 assert.equal(f.calls.length,before+1,'exact-chat state change can recover a failed observation');
 assert.equal(f.toggle().getAttribute('aria-checked'),'false','authoritative Stop must not remain stale');
 held.resolve({ok:true,url:chat,record:saved,composer:null});await tick();assert.equal(f.toggle().getAttribute('aria-checked'),'false');
 assert.equal(f.state.nativeSends,0);f.instance.dispose();
}

// An authoritative Stop arriving during a failing GET is not lost when that
// GET times out. Foreign startup notices still cannot create a retry storm.
{
 const f=fixture();await tick();const saved=goal();f.setRecord(saved);await f.instance.refresh();
 const held=deferred<Result>();f.respond(()=>held.promise);const reading=f.instance.refresh();await tick();
 f.notify(['chatgpt-goal:'+chat]);f.setRecord({...saved,phase:'stopped'});f.respond(null);const before=f.calls.length;
 await f.advance(10000);await reading;await tick();assert.equal(f.calls.length,before+1,'one queued authoritative refresh survives timeout');
 assert.equal(f.toggle().getAttribute('aria-checked'),'false');held.resolve({ok:true,url:chat,record:saved,composer:null});await tick();
 assert.equal(f.toggle().getAttribute('aria-checked'),'false');assert.equal(f.state.nativeSends,0);f.instance.dispose();
}
