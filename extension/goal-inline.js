'use strict';

// Presentation only: the worker and existing guarded sender own authorization.
(function(root) {
  let instance=0;
  function create({document,getUrl,request,diagnose=null,version='',subscribe=()=>()=>{},alive=()=>true,composerActivity=()=>'unknown'}) {
    const policy=root.ChatGPTGoalPolicy;
    if(!policy)throw Error('Goal policy is not loaded');
    const win=document.defaultView||root;
    const prefix='chatgpt-goal-inline-'+(++instance);
    const ownerToken=prefix+'-'+Math.random().toString(36).slice(2);
    const ownerAttribute='data-chatgpt-goal-inline-owner';
    let ownsDOM=false;
    let disposed=false,route=null,epoch=0,sequence=0,record=null,composer=null,loaded=false,loading=false,readFailed=false,ownTabId=null;
    let busy=false,journalBusy=false,arming=null,pendingRefresh=false,error='',armFailure='',open=false,anchor=null,editor=null,layoutItem=null,hydrated=null;
    const cleanups=[];
    let observer=null,binding=null,bindTimer=null,bindGeneration=0,failedBinding=null,readObservation=null;
    const ROOT_URL='https://chatgpt.com/';
    const BIND_WINDOW=30*60*1000;
    const node=(tag,attrs={},text='')=>{
      const el=document.createElement(tag);
      for(const [name,value] of Object.entries(attrs))el.setAttribute(name,value);
      if(text)el.textContent=text;
      return el;
    };
    const listen=(target,type,fn,options)=>{
      target.addEventListener(type,fn,options);
      cleanups.push(()=>target.removeEventListener(type,fn,options));
    };
    const valid=()=>!disposed&&alive()&&(!ownsDOM||document.documentElement?.getAttribute(ownerAttribute)===ownerToken);
    const current=()=>policy.pageUrl(getUrl());
    const armed=()=>['armed','intent'].includes(composer?.phase);
    const restorableArmed=()=>composer?.phase==='armed'&&composer.url===ROOT_URL&&
      !composer.requestCandidateAmbiguous&&!!composer.requestCandidate?.submission?.userText&&!!policy.canonical(route);
    const savedObjective=()=>composer?.phase==='intent'?composer.intent?.text:restorableArmed()?composer.requestCandidate.submission.userText:'';
    const resumableStopped=()=>record?.phase==='stopped'&&(!!record.operation||!!record.stoppedReconciliation&&
      Date.now()<record.deadlineAt&&record.continuations<record.maxContinuations);
    const resumableUnknown=()=>record?.phase==='blocked'&&['intent','reserved','clicked'].includes(record.operation?.status);
    const active=()=>!!record&&!['completed','blocked','stopped','moved'].includes(record.phase);
    const pausedGoal=()=>record?.phase==='paused'||record?.phase==='handoff'&&record.preHandoffPhase==='paused';
    const banner=node('div',{class:'cggi-banner','data-chatgpt-goal-inline':'banner'});
    const bannerStatus=node('strong'),bannerText=node('span',{class:'cggi-summary'}),bannerTime=node('span');
    banner.append(bannerStatus,bannerText,bannerTime);
    const icons={
      stop:'<path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v5m4-5v5"/>',
      pause:'<circle cx="12" cy="12" r="9"/><path d="M10 9v6m4-6v6"/>',
      resume:'<circle cx="12" cy="12" r="9"/><path d="m10 8 6 4-6 4z"/>',
      expand:'<path d="M8 4H4v4m12-4h4v4M4 16v4h4m12-4v4h-4"/>'
    };
    const bannerActions={};
    for(const [action,label] of [['stop','Stop Goal'],['pause','Pause Goal'],['resume','Resume Goal'],['expand','Goal details']]) {
      const button=node('button',{type:'button','aria-label':label,title:label});
      button.innerHTML='<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+icons[action]+'</svg>';
      bannerActions[action]=button;
      banner.append(button);
      listen(button,'click',event=>{event.stopPropagation();if(consent(event,button))action==='expand'?show(!open):void act(action);});
    }
    banner.hidden=true;
    let elapsedId=null,elapsedBase=0,elapsedSince=null,pageOpen=true;
    function waitLabel(value) {
      if(value?.stopRequested)return 'Stopping';
      if(value?.pauseRequested)return 'Pausing';
      const due=value?.taskWait?.dueAt;
      if(!Number.isFinite(due))return 'Waiting';
      const seconds=Math.max(0,Math.ceil((due-Date.now())/1000));
      return seconds?'Waiting · '+String(Math.floor(seconds/60)).padStart(2,'0')+':'+String(seconds%60).padStart(2,'0')+' left':'Ready to continue';
    }
    function updateElapsed() {
      const id=record?.id||null, now=Date.now();
      if(elapsedId&&elapsedSince!==null) {
        elapsedBase+=Math.max(0,now-elapsedSince);
        try{win.localStorage.setItem('cggi-elapsed:'+elapsedId,String(elapsedBase));}catch{}
      }
      if(id!==elapsedId) {
        elapsedId=id;elapsedBase=0;
        try{if(id)elapsedBase=Math.max(0,Number(win.localStorage.getItem('cggi-elapsed:'+id))||0);}catch{}
      }
      const activity=record?.phase==='waiting'?composerActivity():null;
      if(record?.taskWait&&record.phase==='waiting')bannerStatus.textContent='◎ '+waitLabel(record);
      else if(activity!==null) {
        const label='◎ '+(activity==='generating'?'Active':record.manualPending?'Confirming message':
          activity==='idle'?'Waiting to continue':'Checking chat');
        if(bannerStatus.textContent!==label)bannerStatus.textContent=label;
      }
      elapsedSince=(activity===null||activity==='generating')&&pageOpen&&id&&active()&&record.phase!=='paused'&&!record.pauseRequested&&!record.stopRequested?now:null;
      const seconds=Math.floor(elapsedBase/1000),minutes=Math.floor(seconds/60);
      const elapsedText=id?(minutes>=60?Math.floor(minutes/60)+'h '+minutes%60+'m':minutes?minutes+'m':seconds+'s'):'';
      if(bannerTime.textContent!==elapsedText)bannerTime.textContent=elapsedText;
      if(record?.taskWait&&record.phase==='waiting'&&open&&!busy&&!error)
        status.textContent=status.textContent.replace(/^(?:Waiting(?: · \d+:\d{2} left)?|Ready to continue|Pausing|Stopping)/,waitLabel(record));
    }
    const elapsedTimer=win.setInterval?.(updateElapsed,1000);
    listen(win,'pagehide',()=>{pageOpen=false;updateElapsed();});
    listen(win,'pageshow',()=>{pageOpen=true;updateElapsed();});
    const controls=node('span',{'data-chatgpt-goal-inline':'controls','data-chatgpt-goal-version':version,class:'cggi-controls'});
    const toggle=node('button',{type:'button',role:'switch','aria-label':'Goal','aria-checked':'false',class:'cggi-switch'},'Goal');
    const track=node('span',{'aria-hidden':'true',class:'cggi-track'});
    toggle.append(track);
    const details=node('button',{type:'button','aria-label':'Goal settings','aria-haspopup':'dialog','aria-controls':prefix,class:'cggi-details'},'⋯');
    controls.append(toggle,details);
    const panel=node('section',{id:prefix,role:'dialog','aria-modal':'false','aria-labelledby':prefix+'-title','data-chatgpt-goal-inline':'panel',class:'cggi-panel'});
    panel.hidden=true;
    const header=node('div',{class:'cggi-header'});
    header.append(node('strong',{id:prefix+'-title'},'Goal'));
    const close=node('button',{type:'button','aria-label':'Close Goal settings',class:'cggi-close'},'×');
    header.append(close);
    panel.append(header);
    const status=node('p',{role:'status','aria-live':'polite',class:'cggi-status'});
    const statusCard=node('div',{class:'cggi-status-card'});
    statusCard.append(node('strong',{class:'cggi-section-label'},'Status'),status);panel.append(statusCard);
    const fields={};
    function field(name,title,tag,attrs={}) {
      const label=node('label',{for:prefix+'-'+name},title);
      const input=node(tag,{id:prefix+'-'+name,'data-goal-field':name,...attrs});
      panel.append(label,input);
      fields[name]=input;
      return input;
    }
    const objective=node('p',{'data-goal-objective':'',class:'cggi-status'});
    const objectiveCard=node('section',{'data-goal-objective-card':'',class:'cggi-objective-card'});
    const objectiveHeader=node('div',{class:'cggi-objective-header'});
    const objectiveTitle=node('strong',{class:'cggi-section-label'},'Objective');
    const copyGoal=node('button',{type:'button','data-goal-copy':'',title:'Copy the original objective'},'Copy goal');
    const copyFeedback=node('span',{role:'status','aria-live':'polite',class:'cggi-note','data-goal-copy-feedback':''});
    const followups=node('p',{'data-goal-followups':'',class:'cggi-objective-updates'});
    objectiveHeader.append(objectiveTitle,copyGoal);objectiveCard.append(objectiveHeader,objective,followups,copyFeedback);
    objectiveCard.hidden=true;panel.append(objectiveCard);
    listen(copyGoal,'click',async event=>{
      if(!valid()||!consent(event,copyGoal))return;
      // The route can change before the mutation observer has repainted the
      // settings panel. Never copy an objective belonging to the old chat.
      if(current()!==route){void refresh();return;}
      const text=record?.goal||savedObjective(),url=route,revision=epoch;
      if(!text)return;
      const copyCurrent=()=>valid()&&current()===url&&route===url&&epoch===revision&&(record?.goal||savedObjective())===text;
      try {
        if(!root.navigator?.clipboard?.writeText)throw Error('Clipboard unavailable');
        await root.navigator.clipboard.writeText(text);
        if(copyCurrent())copyFeedback.textContent='Copied.';
      } catch {
        if(copyCurrent())copyFeedback.textContent='Select the objective and press Ctrl/Cmd+C to copy.';
      }
    });
    field('rules','Completion criteria (optional)','textarea',{rows:'2',maxlength:'5000'});
    const limits=node('div',{class:'cggi-limits'});
    for(const [name,title,max] of [['maxContinuations','Continuations',100],['maxMinutes','Minutes',1440]]) {
      const group=node('div');
      const label=node('label',{for:prefix+'-'+name},title);
      const input=node('input',{id:prefix+'-'+name,'data-goal-field':name,type:'number',min:'1',max:String(max),step:'1'});
      fields[name]=input;
      group.append(label,input);limits.append(group);
    }
    panel.append(limits);
    panel.append(node('p',{class:'cggi-note'},'Write the goal in the message box and send it yourself. Goal checks completion after the first answer. GOAL_COMPLETE declares completion; GOAL_BLOCKED stops a blocked goal.'));
    const actions=node('div',{class:'cggi-actions'}),buttons={};
    for(const [action,title] of [['restore','Restore saved goal'],['pause','Pause'],['resume','Resume'],['stop','Stop Goal']]) {
      const button=node('button',{type:'button','data-goal-action':action},title);
      buttons[action]=button;actions.append(button);
      // Shared page DOM is not authority to change durable Goal state.
      listen(button,'click',event=>{if(consent(event,button))void act(action);});
    }
    panel.append(actions);
    const journalButton=node('button',{type:'button','data-goal-journal':'',title:'Download the activity log for this chat'},'Download chat log');
    const journalFeedback=node('p',{role:'status','aria-live':'polite',class:'cggi-note','data-goal-journal-feedback':''});
    journalFeedback.hidden=true;
    statusCard.append(journalButton,journalFeedback);
    listen(journalButton,'click',async event=>{
      if(!valid()||!consent(event,journalButton)||journalBusy)return;
      if(current()!==route){void refresh();return;}
      if(!policy.canonical(route))return;
      const url=route,revision=epoch;
      journalBusy=true;journalButton.disabled=true;journalFeedback.hidden=false;journalFeedback.textContent='Preparing chat log…';
      try {
        const result=await request({type:'CHATGPT_JOURNAL_DOWNLOAD',url});
        if(!valid()||current()!==url||route!==url||epoch!==revision)return;
        if(!result?.ok)throw Error(result?.error||'Could not prepare the chat log.');
        journalFeedback.textContent='Preparing your file in the background. Check browser downloads.';
      } catch(cause) {
        if(valid()&&current()===url&&route===url&&epoch===revision)journalFeedback.textContent=String(cause?.message||cause);
      } finally {journalBusy=false;if(valid())journalButton.disabled=!policy.canonical(route);}
    });
    const style=node('style',{'data-chatgpt-goal-inline':'style'});
    style.textContent=`
[data-cggi-compact-composer]{box-sizing:border-box;width:100%!important;max-width:100%!important;padding:0!important;margin:0!important;min-height:0!important}
[data-cggi-compact-composer] :is([data-cggi-compact-padding],[data-composer-body],[data-composer-surface],[data-composer-layout]){padding:0!important;margin:0!important;min-height:0!important}
[data-cggi-compact-composer][data-cggi-compact-surface],[data-cggi-compact-composer] [data-cggi-compact-surface]{width:100%!important;max-width:100%!important;padding:4px 8px!important;margin:0!important}
[data-cggi-compact-composer] :is(#prompt-textarea,[data-composer-markdown][contenteditable="true"]){padding:0!important;margin:0!important;min-height:20px!important}
[data-cggi-compact-composer] :is(button[data-testid="send-button"],button#composer-submit-button,button[data-testid="stop-button"],button[data-testid="fruitjuice-stop-button"],button[data-testid="composer-speech-button"],button[data-testid="voice-mode-button"],button:has(use[href$="#codex-icon-voice-regular-20"]),button:has(svg.icon-primary-action path[d^="M4.5 5.75C4.5"])){width:36px!important;height:36px!important;min-width:36px!important;min-height:36px!important}
.cggi-banner{position:relative;z-index:1;box-sizing:border-box;width:100%;min-width:0;display:flex;align-items:center;gap:8px;padding:5px 12px;border:1px solid rgba(127,127,127,.25);border-radius:18px 18px 0 0;background:#ececec;color:inherit;text-align:left;font:inherit;cursor:pointer}
html.dark .cggi-banner,[data-theme=dark] .cggi-banner{background:#242424}
@media(prefers-color-scheme:dark){html:not(.light):not([data-theme=light]) .cggi-banner{background:#242424}}
.cggi-banner[hidden],.cggi-banner button[hidden]{display:none}
.cggi-banner button{display:grid;place-items:center;flex:none;width:28px;height:28px;padding:0;border:0;border-radius:7px;background:none;color:inherit;opacity:.65;cursor:pointer}
.cggi-banner button:hover{background:rgba(127,127,127,.17);opacity:1}.cggi-banner button:disabled{opacity:.3;cursor:default}
.cggi-banner:not([hidden])+[data-cggi-compact-composer] [data-cggi-compact-surface],.cggi-banner:not([hidden])+form,.cggi-banner:not([hidden])+form [data-composer-body],.cggi-banner:not([hidden])+form [data-composer-surface],.cggi-banner:not([hidden])+form [data-composer-layout],.cggi-banner:not([hidden])+[data-composer-body]{border-top-left-radius:0!important;border-top-right-radius:0!important}
.cggi-banner strong,.cggi-banner span:nth-child(3){white-space:nowrap;font-size:12px}.cggi-banner .cggi-summary{min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;opacity:.78}
.cggi-controls{display:inline-flex;align-items:center;gap:1px;flex-shrink:0;margin-inline-start:6px;color:inherit;font:500 12px/1.2 system-ui,sans-serif}
.cggi-controls button{box-sizing:border-box;color:inherit;font:inherit;cursor:pointer;background:transparent;border:0}
.cggi-switch{display:inline-flex;align-items:center;gap:6px;min-height:30px;border-radius:16px!important;padding:4px 6px!important}
.cggi-switch:hover,.cggi-details:hover{background:rgba(127,127,127,.15)}
.cggi-track{width:25px;height:15px;border-radius:12px;background:#8b8b8b;display:inline-block;position:relative}
.cggi-track:after{content:'';position:absolute;width:11px;height:11px;left:2px;top:2px;border-radius:50%;background:white}
.cggi-switch[aria-checked=true] .cggi-track{background:#16895a}.cggi-switch[aria-checked=true] .cggi-track:after{left:12px}
.cggi-details{padding:4px!important;min-width:24px;min-height:30px;border-radius:12px;font-size:18px!important}
.cggi-controls button:disabled{opacity:.5;cursor:default}.cggi-controls button:focus-visible,.cggi-panel button:focus-visible{outline:2px solid #358af0;outline-offset:2px}
.cggi-panel{box-sizing:border-box;position:fixed;z-index:2147483646;width:360px;max-width:calc(100vw - 24px);max-height:calc(100dvh - 24px);overflow:auto;overscroll-behavior:contain;padding:16px;border:1px solid #d3d3d3;border-radius:16px;background:#fff;color:#202123;box-shadow:0 8px 36px #0003;font:13px/1.45 system-ui,sans-serif;color-scheme:light}
.cggi-panel[hidden]{display:none!important}[data-goal-objective]{white-space:pre-wrap}.cggi-header{display:flex;justify-content:space-between;align-items:center;font-size:16px}.cggi-panel button{font:inherit;cursor:pointer;border:1px solid #ccc;border-radius:8px;padding:7px 10px;background:transparent;color:inherit}.cggi-close{border:0!important;font-size:22px!important;padding:0 5px!important}.cggi-panel label{display:block;font-weight:500;margin-top:10px}.cggi-panel textarea,.cggi-panel input{display:block;box-sizing:border-box;width:100%;margin-top:4px;border:1px solid #b6b6b6;border-radius:8px;padding:8px;background:transparent;color:inherit;font:inherit}.cggi-panel textarea{resize:vertical;min-height:50px;max-height:25vh}.cggi-panel :disabled{opacity:.55;cursor:default}.cggi-limits{display:flex;gap:12px}.cggi-limits>div{flex:1;min-width:0}.cggi-status{overflow-wrap:anywhere;margin:4px 0 0}.cggi-status-card{margin:12px 0;padding:8px 10px;border-radius:10px;background:rgba(127,127,127,.09)}.cggi-section-label{font-size:11px;opacity:.7}.cggi-objective-card{margin:12px 0}.cggi-objective-header{display:flex;align-items:center;justify-content:space-between;gap:8px}.cggi-objective-card [data-goal-objective],.cggi-objective-updates{white-space:pre-wrap;overflow-wrap:anywhere;user-select:text;cursor:text;max-height:180px;overflow:auto;margin:8px 0;padding:8px 10px;border:1px solid rgba(127,127,127,.25);border-radius:8px}.cggi-objective-updates{font-size:12px}.cggi-note{font-size:11px;opacity:.7}.cggi-actions{display:flex;flex-wrap:wrap;gap:8px}
html.dark .cggi-panel,[data-theme=dark] .cggi-panel{background:#242424;color:#ececec;border-color:#555;color-scheme:dark}
@media(prefers-color-scheme:dark){html:not(.light):not([data-theme=light]) .cggi-panel{background:#242424;color:#ececec;border-color:#555;color-scheme:dark}}
`;
    function resetFields() {
      fields.rules.value='';
      fields.maxContinuations.value=String(policy.DEFAULTS.maxContinuations);fields.maxMinutes.value=String(policy.DEFAULTS.maxMinutes);
      hydrated=null;
    }
    resetFields();
    const phases={preparing:'Preparing message',sending:'Sending authorized message',clicked:'Awaiting send confirmation',waiting:'Active',recovering:'Recovering request',handoff:'Moving to a new chat',paused:'Paused',completed:'Model declared GOAL_COMPLETE',blocked:'Blocked',stopped:'Stopped',moved:'Moved to a new chat'};
    const phaseLabel=value=>value?.taskWait&&value.phase==='waiting'?waitLabel(value):value?.resumeRequested?'Resume queued':value?.phase!=='blocked'?(phases[value?.phase]||value?.phase):
      value.reason==='Модель ответила точным маркером GOAL_BLOCKED'?'Blocked':
      value.reason==='Восстановление запроса завершилось ошибкой'?'Recovery paused':
      value.operation?.status==='reserved'?'Send paused':'Needs review';
    function render() {
      if(!valid())return;
      journalButton.disabled=journalBusy||!policy.canonical(route);
      const goalText=record?.goal||savedObjective();
      banner.hidden=!goalText||record?.phase==='moved';
      bannerStatus.textContent='◎ '+(record?phaseLabel(record):'Goal pending');
      bannerText.textContent=goalText||'';
      banner.title=goalText||'';
      updateElapsed();
      const on=(active()&&!pausedGoal()&&!record.pauseRequested&&!record.stopRequested)||record?.resumeRequested===true||armed();
      toggle.setAttribute('aria-checked',String(on));
      toggle.disabled=!route||(loading&&!loaded)||busy||(!loaded&&!error)||(!on&&(!!record?.operation||record?.phase==='blocked')&&!resumableStopped()&&!resumableUnknown());
      toggle.title=!route?'Goal is available on ChatGPT chat pages':!loaded&&error?'Retry loading Goal':pausedGoal()?'Resume Goal automatic continuations':active()?'Stop Goal automatic continuations':armed()?'Turn Goal off':'Turn Goal on for the message you send';
      details.setAttribute('aria-expanded',String(open));
      const editable=!!route&&loaded&&!loading&&!busy&&!active()&&!armed()&&!resumableStopped();
      const paused=resumableStopped()||resumableUnknown()||pausedGoal()||
        record?.phase==='blocked'&&!record.operation&&
        ['Восстановление запроса завершилось ошибкой','Модель ответила точным маркером GOAL_BLOCKED'].includes(record.reason);
      for(const input of Object.values(fields))input.disabled=!editable;
      const restorable=!record&&(composer?.phase==='intent'||restorableArmed())&&Boolean(policy.canonical(route));
      buttons.restore.hidden=!restorable;
      buttons.restore.disabled=busy||loading||!loaded;
      buttons.pause.hidden=!active()||paused;
      buttons.resume.hidden=!paused;
      buttons.stop.hidden=!active()&&record?.phase!=='blocked';
      buttons.pause.disabled=busy||loading||!loaded||!!record?.pauseRequested||!!record?.stopRequested;
      buttons.resume.disabled=busy||loading||!loaded||!!record?.operation&&!resumableStopped()&&!resumableUnknown()||!!record?.resumeRequested;
      buttons.stop.disabled=busy||loading||!loaded||!!record?.stopRequested;
      for(const action of ['stop','pause','resume']) {
        bannerActions[action].hidden=buttons[action].hidden;
        bannerActions[action].disabled=buttons[action].disabled;
      }
      const objectiveText=record?.goal||(restorable?savedObjective():'');
      if(objective.textContent!==objectiveText)copyFeedback.textContent='';
      objectiveCard.hidden=!objectiveText;objective.hidden=!objectiveText;copyGoal.disabled=!objectiveText;
      objectiveTitle.textContent=restorable?'Saved objective':'Objective';
      objective.textContent=objectiveText;
      followups.textContent=(record?.supplements||[]).map((item,index)=>'Update '+(index+1)+': '+item.userText).join('\n\n');
      followups.hidden=!followups.textContent;
      let message=!route?'Open a ChatGPT chat to use Goal.':!loaded?'Loading Goal…':'Off. Turn Goal on, then write the goal in the message box and send it yourself.';
      if(record) {
        message=phaseLabel(record)+' · '+record.continuations+' / '+record.maxContinuations+' continuations';
        if(record.deadlineAt)message+=' · deadline '+new Date(record.deadlineAt).toLocaleTimeString();
        if(record.reason)message+=' · '+record.reason;
        if(record.recoveryJournalFailure)message+=' · Last recovery check could not verify the activity journal. Goal and history are preserved; no recovery was authorized. Review the activity log.';
        if(record.operation&&['blocked','stopped'].includes(record.phase))message+=record.operation.status==='reserved'
          ?' · Message was not sent. Resume verifies the saved operation before continuing.'
          :' · Previous send is unconfirmed. Resume verifies it before continuing. Your Goal and history are saved.';
        if(record.phase==='blocked'&&!paused)message+=' · Review the activity log before continuing.';
      }
      if(composer?.phase==='armed')message='On. Write the goal in the message box and send it yourself. Turn Goal off to change settings.';
      if(restorableArmed())message='Your first message is saved. Restore saved goal to confirm Goal without resending it.';
      if(composer?.phase==='intent')message='Confirmation pending. Your objective is saved. Background verification continues without resending your message.';
      status.textContent=error||(busy?'Saving Goal…':message);
      toggle.setAttribute('aria-description',status.textContent);
      if(open)position();
    }
    function hydrate() {
      const source=active()?record:armed()?composer.config:record;
      const key=active()?'goal:'+record.id:armed()?'composer:'+composer.id:record?'goal:'+record.id:null;
      if(source&&key!==hydrated) {
        fields.rules.value=source.rules||'';
        fields.maxContinuations.value=String(source.maxContinuations);
        fields.maxMinutes.value=String(source.maxMinutes);hydrated=key;
      }
    }
    function position() {
      if(!open||!controls.isConnected)return;
      const rect=controls.getBoundingClientRect();
      const width=win.innerWidth||1024,height=win.innerHeight||768;
      const box=panel.getBoundingClientRect();
      panel.style.left=Math.max(12,Math.min(rect.left,width-(box.width||360)-12))+'px';
      panel.style.top=Math.max(12,Math.min(rect.top-(box.height||400)-8,height-(box.height||400)-12))+'px';
    }
    function show(value,focus=true) {
      if(!valid()||(value&&!document.body))return;
      open=value;
      if(open) {
        if(!panel.isConnected)document.body.append(panel);
        panel.hidden=false;render();
        if(typeof diagnose==='function') {
          const url=route,revision=epoch;
          controls.setAttribute('data-chatgpt-goal-background','checking');
          Promise.resolve().then(()=>diagnose(url)).then(result=>{
            if(!valid()||route!==url||epoch!==revision)return;
            const stage=result?.ok===true?(result.startupRecovered===true?result.queue?.stage:result.startupStage||'startup'):'unavailable';
            controls.setAttribute('data-chatgpt-goal-background',['startup','recovering-saved-state','initializing-journal','failed','idle','recovery','operation'].includes(stage)?stage:'unavailable');
            if(result?.ok===true&&typeof result.version==='string')controls.setAttribute('data-chatgpt-goal-worker-version',result.version);
          }).catch(()=>{if(valid()&&route===url&&epoch===revision)controls.setAttribute('data-chatgpt-goal-background','unavailable');});
        }
        if(focus)(active()||armed()?close:route&&loaded?fields.rules:close).focus();
      } else {
        panel.hidden=true;render();
        if(details.isConnected)details.focus();
      }
    }
    function bindingFailure(message) {
      binding.stopped=true;error=message;
      failedBinding={id:binding.id,message};
    }
    function stopBinding() {
      bindGeneration++;
      if(bindTimer!==null)win.clearTimeout(bindTimer);
      bindTimer=null;binding=null;
    }
    function temporaryAllocation() {
      const temporary=policy.temporaryPageUrl(getUrl());
      if(!temporary||!binding||binding.origin!==ROOT_URL||route!==ROOT_URL||
          binding.temporary&&binding.temporary!==temporary)return false;
      binding.temporary=temporary;
      return true;
    }
    function clearActionDiagnostics() {
      controls.removeAttribute('data-chatgpt-goal-error-code');controls.removeAttribute('data-chatgpt-goal-error-detail');
    }
    function syncRoute() {
      const next=current();
      if(next===route)return false;
      if(temporaryAllocation())return false;
      const allocation=binding&&binding.origin===ROOT_URL&&route===ROOT_URL&&!!policy.canonical(next)&&
        (!binding.allocated||binding.allocated===next);
      journalFeedback.textContent='';journalFeedback.hidden=true;
      route=next;epoch++;sequence++;clearActionDiagnostics();
      readObservation?.cancel();
      if(allocation) {
        binding.allocated=next;
        // The obsolete root read can no longer clear its own loading flag.
        // Keep a captured Arm/intent action's separate busy ownership intact.
        loading=false;pendingRefresh=false;
        if(record&&policy.canonical(record.url)!==next)record=null;
        return true;
      }
      stopBinding();arming=null;record=null;composer=null;loaded=false;loading=false;readFailed=false;busy=false;pendingRefresh=false;error='';armFailure='';failedBinding=null;
      open=false;panel.hidden=true;resetFields();render();
      return true;
    }
    function visible(el) {
      if(!el.isConnected||el.closest('[hidden],[inert],[aria-hidden="true"],[data-app-shell-active-page="false"]'))return false;
      const computed=win.getComputedStyle?.(el);
      if(computed?.display==='none'||['hidden','collapse'].includes(computed?.visibility))return false;
      const rects=typeof el.getClientRects==='function'?Array.from(el.getClientRects()):[el.getBoundingClientRect()];
      return rects.some(rect=>rect.width>0&&rect.height>0);
    }
    function consent(event,control) {
      return event.isTrusted===true&&!control.disabled&&!control.hidden&&visible(control);
    }
    function inlineItem(reasoning,composer) {
      // The native effort button can be block-level inside inline/block wrappers.
      // Join the nearest existing horizontal row as its own layout item.
      let item=reasoning,parent=item.parentElement;
      while(parent&&parent!==composer) {
        const computed=win.getComputedStyle?.(parent);
        if(['flex','inline-flex'].includes(computed?.display)&&
            !['column','column-reverse'].includes(computed?.flexDirection))return item;
        item=parent;parent=item.parentElement;
      }
      return reasoning;
    }
    let compactComposer=null,compactSurface=null,compactPaddingNodes=[];
    function compactPathMatches() {
      let current=editor,index=0;
      for(;current&&current!==compactComposer;current=current.parentElement,index++)
        if(compactPaddingNodes[index]!==current)return false;
      return current===compactComposer&&index===compactPaddingNodes.length;
    }
    function clearCompactComposer() {
      if(compactComposer?.getAttribute('data-cggi-compact-composer')===ownerToken)compactComposer.removeAttribute('data-cggi-compact-composer');
      for(const element of compactPaddingNodes)
        if(element.getAttribute('data-cggi-compact-padding')===ownerToken)element.removeAttribute('data-cggi-compact-padding');
      if(compactSurface?.getAttribute('data-cggi-compact-surface')===ownerToken)compactSurface.removeAttribute('data-cggi-compact-surface');
      compactPaddingNodes=[];compactSurface=null;compactComposer=null;
    }
    function attach() {
      // Streaming mutations do not rescan the conversation while our anchor lives.
      if(compactComposer?.isConnected&&compactPathMatches()&&anchor?.isConnected&&editor?.isConnected&&controls.isConnected&&controls.previousElementSibling===layoutItem&&visible(anchor)&&visible(editor))return;
      clearCompactComposer();controls.remove();banner.remove();anchor=null;editor=null;layoutItem=null;
      const page=document.querySelector('[data-app-shell-active-page="true"]')||document;
      for(const candidate of page.querySelectorAll('#prompt-textarea[contenteditable="true"],textarea#prompt-textarea,[data-composer-markdown][contenteditable="true"]')) {
        if(!visible(candidate))continue;
        const composer=candidate.closest('form')||candidate.closest('[data-composer-body]')||candidate.parentElement;
        const reasoning=composer?.querySelector('[data-composer-navigation-target="reasoning"]');
        if(!reasoning||!visible(reasoning))continue;
        editor=candidate;anchor=reasoning;
        compactComposer=composer;composer.setAttribute('data-cggi-compact-composer',ownerToken);
        // Native padding can live on unlabelled wrappers. Scope only the
        // selected editor's ancestry, never model/Goal control internals.
        for(let element=candidate;element&&element!==composer;element=element.parentElement) {
          element.setAttribute('data-cggi-compact-padding',ownerToken);compactPaddingNodes.push(element);
        }
        // Put spacing inside the native rounded box, rather than outside it.
        // Its outer width then remains aligned with the Goal banner.
        for(let element=candidate.parentElement;element;element=element.parentElement) {
          const computed=win.getComputedStyle?.(element);
          const rounded=Number.parseFloat(computed?.borderBottomLeftRadius)>0||Number.parseFloat(computed?.borderBottomRightRadius)>0;
          const background=computed?.backgroundColor;
          const painted=background&&background!=='transparent'&&!/rgba\([^)]*,\s*0(?:\.0+)?\s*\)$/.test(background)||
            computed?.backgroundImage&&computed.backgroundImage!=='none'||Number.parseFloat(computed?.borderBottomWidth)>0;
          if(rounded&&painted)compactSurface=element;
          if(element===composer)break;
        }
        compactSurface=compactSurface||candidate.closest('[data-composer-body]')||composer;
        compactSurface.setAttribute('data-cggi-compact-surface',ownerToken);
        layoutItem=inlineItem(reasoning,composer);
        layoutItem.after(controls);composer.before?.(banner);break;
      }
      if(open)position();
    }
    function accepts(url,revision,serial) {
      return valid()&&current()===url&&route===url&&epoch===revision&&sequence===serial;
    }
    function mount() {
      if(observer)return true;
      const target=document.documentElement;
      if(!target)return false;
      // Extension reloads can replace the isolated world while leaving its DOM.
      // Acquire one shared UI slot before removing only extension-owned nodes.
      target.setAttribute(ownerAttribute,ownerToken);ownsDOM=true;
      // A replaced isolated world may leave its native-node markers behind.
      for(const attribute of ['data-cggi-compact-composer','data-cggi-compact-padding','data-cggi-compact-surface'])
        for(const element of document.querySelectorAll('['+attribute+']'))
          if(element.getAttribute(attribute)!==ownerToken)element.removeAttribute(attribute);
      for(const stale of document.querySelectorAll('[data-chatgpt-goal-inline]'))stale.remove();
      (document.head||target).append(style);
      observer=new win.MutationObserver(()=>{
        if(!valid())return;
        const changed=syncRoute();attach();
        if(changed)void refresh();
      });
      observer.observe(target,{childList:true,subtree:true,attributes:true,
        attributeFilter:['hidden','inert','aria-hidden','data-app-shell-active-page','style','class']});
      return true;
    }
    function contextMatches(token) {
      if(!valid()||!binding||binding.token!==token)return false;
      syncRoute();
      return !!binding&&binding.token===token&&(current()===route||temporaryAllocation())&&
        (route===binding.origin||route===binding.allocated);
    }
    function validateResult(result,url) {
      if(result?.url&&policy.pageUrl(result.url)!==url)throw Error('Goal response belongs to another chat');
      if(result?.record&&policy.canonical(result.record.url)!==policy.canonical(url))throw Error('Goal response belongs to another chat');
    }
    function apply(result) {
      readFailed=false;
      clearActionDiagnostics();
      if(Number.isInteger(result.tabId)&&result.tabId>=0)ownTabId=result.tabId;
      record=result.record||null;
      composer=result.composer||null;
      if(composer) {
        const source=policy.pageUrl(composer.url);
        const bound=policy.canonical(composer.binding?.url);
        const matches=composer.phase==='bound'?bound===policy.canonical(route):source===route||
          (source===ROOT_URL&&!!policy.canonical(route)&&(composer.phase==='intent'||composer.phase==='armed'&&composer.requestCandidate));
        if(!matches)composer=null;
      }
      // A newer saved arm/intent owns this UI while confirmation is pending.
      // Keep the old terminal Goal in storage; never hide an unknown send.
      if(armed()&&composer.id!==record?.id&&record&&!record.operation&&
          ['stopped','completed','moved'].includes(record.phase))record=null;
      loaded=true;hydrate();
    }
    function scheduleBind() {
      if(!binding||binding.stopped||!binding.persisted||binding.inFlight||bindTimer!==null||!valid())return;
      if(Date.now()>=binding.deadline) {
        binding.observationExpired=true;render();return;
      }
      const token=binding.token;
      const age=Date.now()-(binding.deadline-BIND_WINDOW);
      const interval=age<30000?5000:age<300000?30000:300000;
      bindTimer=win.setTimeout(()=>{bindTimer=null;void pollBind(token);},Math.min(interval,binding.deadline-Date.now()));
    }
    function resumeBinding() {
      if(composer?.phase!=='intent') {if(binding?.persisted)stopBinding();return;}
      if(!binding||binding.id!==composer.id) {
        stopBinding();
        const origin=policy.pageUrl(composer.url);
        binding={id:composer.id,origin,allocated:origin===ROOT_URL&&policy.canonical(route)?route:'',
          token:bindGeneration,persisted:true,inFlight:false,stopped:false,
          deadline:Number(composer.intent?.eventAt??composer.eventAt)+BIND_WINDOW};
      } else binding.persisted=true;
      if(!Number.isFinite(binding.deadline)||binding.deadline<=BIND_WINDOW) {
        binding.observationExpired=true;render();return;
      }
      scheduleBind();
    }
    function deferAllocation(result) {
      if(!binding||binding.origin!==ROOT_URL||route!==ROOT_URL||result?.composer?.id!==binding.id)return false;
      const allocated=policy.canonical(result.url)||policy.canonical(result.composer.binding?.url);
      if(!allocated||binding.allocated&&binding.allocated!==allocated)return false;
      // The worker can confirm a new chat before this page observes its route.
      // Keep polling within the original deadline; never paint that chat here.
      binding.allocated=allocated;binding.inFlight=false;scheduleBind();return true;
    }
    async function pollBind(token) {
      if(!contextMatches(token))return;
      if(temporaryAllocation()){scheduleBind();return;}
      if(Date.now()>=binding.deadline){scheduleBind();return;}
      binding.inFlight=true;
      const url=route,id=binding.id;
      try {
        const result=await request({type:'CHATGPT_GOAL_INLINE',action:'bind',armId:id,url});
        if(!contextMatches(token))return;
        if(!result?.ok)throw Object.assign(Error(result?.error||result?.reason||'Goal message confirmation is pending'),{confirmationRefused:result?.refused===true});
        // Re-read the real page URL in contextMatches before accepting a result.
        if(deferAllocation(result))return;
        if(result?.url&&![url,route].includes(policy.pageUrl(result.url)))throw Error('Goal confirmation belongs to another chat');
        if(result.pending===true) {
          if(result.composer&&result.composer.id!==id)throw Error('Goal intent changed');
          binding.inFlight=false;scheduleBind();return;
        }
        validateResult({...result,url:route},route);
        if(!result.record||result.composer?.phase!=='bound'||result.composer.id!==id)throw Error('Goal message confirmation was not acknowledged');
        apply(result);
        if(!record||composer?.phase!=='bound')throw Error('Goal message confirmation belongs to another chat');
        stopBinding();error='';failedBinding=null;render();
      } catch(cause) {
        if(!contextMatches(token))return;
        binding.inFlight=false;
        if(cause?.confirmationRefused===true)bindingFailure('Goal: '+String(cause?.message||cause));
        else {error='';scheduleBind();}
        render();
      }
    }
    async function readGoal(url) {
      // Only GET observation may time out. Never time out and replay an Arm,
      // intent, Resume or send whose outcome could already be committed.
      let timer=null;
      const observation={cancel:null};
      const deadline=new Promise((_,reject)=>{
        observation.cancel=()=>reject(Error('Goal observation cancelled'));
        timer=win.setTimeout(()=>reject(Error('Goal is taking longer than expected. Click Goal to check again. Your saved Goal is unchanged.')),10000);
      });
      readObservation=observation;
      try {
        return await Promise.race([request({type:'CHATGPT_GOAL_INLINE',action:'get',url}),deadline]);
      } finally {
        if(timer!==null)win.clearTimeout(timer);
        if(readObservation===observation)readObservation=null;
      }
    }
    async function refresh() {
      if(!valid()||!mount())return;
      syncRoute();attach();
      if(temporaryAllocation()){render();return;}
      if(!route){loaded=true;render();return;}
      // A slow read must be allowed to hydrate the UI. Storage notices from
      // other tabs otherwise keep invalidating it and leave Loading Goal forever.
      if(busy||loading){pendingRefresh=true;return;}
      const url=route,revision=epoch,serial=++sequence;
      loading=true;readFailed=false;render();
      try {
        const result=await readGoal(url);
        if(!accepts(url,revision,serial))return;
        if(!result?.ok)throw Error(result?.error||result?.reason||'Could not load Goal');
        if(deferAllocation(result)){render();return;}
        validateResult(result,url);
        const keepError=!!binding?.stopped||failedBinding&&error===failedBinding.message||!!armFailure;
        apply(result);
        const adopted=failedBinding&&(!binding||binding.id===failedBinding.id)&&composer?.phase==='bound'&&
          composer.id===failedBinding.id&&record?.id===failedBinding.id;
        if(adopted&&error===failedBinding.message){error='';failedBinding=null;}
        else if(armFailure&&(armed()||active()&&!record.stopRequested)){error='';armFailure='';}
        else if(armFailure)error=armFailure;
        else if(!keepError)error='';
        resumeBinding();render();
      } catch(cause) {
        if(!accepts(url,revision,serial))return;
        loaded=false;readFailed=true;pendingRefresh=false;error='Goal: '+String(cause?.message||cause);
      } finally {
        if(accepts(url,revision,serial)) {
          loading=false;render();
          if(pendingRefresh){pendingRefresh=false;void refresh();}
        }
      }
    }
    async function act(action) {
      if(!valid())return;
      if(syncRoute()){void refresh();return;}
      if(!route||!loaded||busy)return;
      // Hidden/disabled actions fence stale events as well as duplicate clicks.
      if(buttons[action]&&(buttons[action].disabled||buttons[action].hidden))return;
      if(!buttons[action]&&!['arm','disarm'].includes(action))return;
      let input={};
      if(action==='arm') {
        if(active()||armed()||record?.operation||record?.phase==='blocked')return;
        try {
          input=policy.composerSettings({rules:fields.rules.value,
            maxContinuations:Number(fields.maxContinuations.value),maxMinutes:Number(fields.maxMinutes.value)});
        } catch(cause){error=String(cause?.message||cause);render();return;}
      }
      if(action==='restore'){if(record||composer?.phase!=='intent'&&!restorableArmed())return;input={armId:composer.id};stopBinding();}
      if((action==='stop'||action==='resume')&&record?.id)input={goalId:record.id};
      if(action==='disarm') {
        if(!composer?.id)return;
        input={armId:composer.id};
        stopBinding();
      }
      const url=route,revision=epoch,serial=++sequence;
      readObservation?.cancel();
      let settleArm,acknowledgedId=null;
      const arm=action==='arm'?{token:null,actionAt:Date.now(),promise:new Promise(resolve=>{settleArm=resolve;})}:null;
      if(arm){arming=arm;input={...input,armActionAt:arm.actionAt};}
      // A trusted native send captured during Arm may follow the same initial
      // allocation while the worker's acknowledgement is still in flight.
      const currentAction=()=>accepts(url,revision,serial)||arm?.token!=null&&contextMatches(arm.token);
      // A user action supersedes a read-only background snapshot. The sequence
      // above rejects its late reply; only the worker validates the mutation.
      loading=false;busy=true;error='';armFailure='';failedBinding=null;
      clearActionDiagnostics();render();
      try {
        const result=await request({type:'CHATGPT_GOAL_INLINE',action,url,...input});
        if(!currentAction())return;
        validateResult(result,url);
        if(!result?.ok) {
          if(/^GOAL_[A-Z_]{1,80}$/.test(result?.errorCode||''))controls.setAttribute('data-chatgpt-goal-error-code',result.errorCode);
          if(/^[a-z-]{1,80}$/.test(result?.detailCode||''))controls.setAttribute('data-chatgpt-goal-error-detail',result.detailCode);
          throw Error(result?.error||result?.reason||'Goal action was not confirmed');
        }
        if(arm) {
          if(typeof result.composer?.id!=='string'||!result.composer.id||result.composer.phase!=='armed'||policy.pageUrl(result.composer.url)!==url)
            throw Error('Goal arming was not acknowledged');
          acknowledgedId=result.composer.id;
        }
        if(arm?.token!=null) {
          binding.id=acknowledgedId;composer=result.composer;record=result.record||null;loaded=true;hydrate();
        } else {apply(result);resumeBinding();}
      } catch(cause) {
        if(!currentAction())return;
        acknowledgedId=null;error='Goal: '+String(cause?.message||cause);
        if(arm)armFailure=error;
        if(controls.isConnected)show(true,false);
      } finally {
        if(currentAction()) {
          // The captured send owns this same busy interval until its intent is
          // saved. An intervening GET must not overwrite the exact Arm ACK.
          if(!(acknowledgedId&&arm?.token!=null)) {
            busy=false;render();
            if(pendingRefresh){pendingRefresh=false;void refresh();}
          }
        }
        if(arm){if(arming===arm)arming=null;settleArm(acknowledgedId);}
      }
    }
    async function manualIntent({text,baselineKey,eventAt,linkTargets}) {
      if(!valid())return {ok:false};
      if(syncRoute()){void refresh();return {ok:false};}
      const arm=busy?arming:null;
      if(!route||!loaded||busy&&!arm||arm?.token!=null||!arm&&composer?.phase!=='armed'||
          typeof text!=='string'||!text.trim()||typeof baselineKey!=='string'||!Number.isFinite(eventAt))return {ok:false};
      const url=route;
      let id=arm?null:composer.id;
      // Copy only the already captured trusted payload. Never re-read the
      // composer after waiting for an Arm acknowledgement or a route change.
      if(Array.isArray(linkTargets))linkTargets=linkTargets.slice();
      stopBinding();
      binding={id,origin:url,allocated:'',token:bindGeneration,persisted:false,inFlight:false,stopped:false,deadline:eventAt+BIND_WINDOW};
      const token=binding.token;
      if(arm) {
        arm.token=token;
        id=await arm.promise;
        if(!id||!contextMatches(token)||composer?.id!==id||composer.phase!=='armed') {
          if(contextMatches(token))stopBinding();
          return {ok:false};
        }
      }
      busy=true;loading=false;error='';failedBinding=null;sequence++;readObservation?.cancel();render();
      try {
        const result=await request({type:'CHATGPT_GOAL_INLINE',action:'intent',armId:id,url,text,baselineKey,eventAt,linkTargets});
        if(!contextMatches(token))return {ok:false};
        if(result?.url&&![url,route].includes(policy.pageUrl(result.url)))throw Error('Goal intent belongs to another chat');
        if(!result?.ok)throw Error(result?.error||result?.reason||'Goal intent was not saved');
        if(result.composer?.id!==id||result.composer.phase!=='intent')throw Error('Goal intent was not acknowledged');
        // A persisted intent may follow a new chat from / to its allocated URL.
        composer=result.composer;record=null;loaded=true;hydrate();resumeBinding();
        return {ok:true};
      } catch(cause) {
        if(contextMatches(token)) {
          bindingFailure('Goal: '+String(cause?.message||cause));
        }
        return {ok:false};
      } finally {
        if(contextMatches(token)) {
          busy=false;render();
          if(pendingRefresh){pendingRefresh=false;void refresh();}
        }
      }
    }
    listen(toggle,'click',event=>{
      if(!consent(event,toggle))return;
      if(syncRoute()){void refresh();return;}
      if(toggle.disabled)return;
      // A click after a failed read retries that read only. Unknown state is
      // never permission to arm, disarm or stop an existing Goal.
      if(!loaded){void refresh();return;}
      void act(record?.resumeRequested?'stop':pausedGoal()?'resume':active()&&!record.stopRequested?'stop':armed()?'disarm':resumableStopped()||resumableUnknown()?'resume':'arm');
    });
    listen(details,'click',()=>{if(syncRoute()||!loaded)void refresh();show(!open);});
    listen(close,'click',()=>show(false));
    for(const target of [controls,panel]) {
      for(const type of ['click','pointerdown','mousedown','input','change','keyup','keypress'])listen(target,type,event=>event.stopPropagation());
      listen(target,'keydown',event=>{
        event.stopPropagation();
        if(event.key==='Escape'){event.preventDefault();show(false);}
      });
    }
    listen(document,'keydown',event=>{if(open&&event.key==='Escape'){event.preventDefault();event.stopPropagation();show(false);}});
    listen(document,'pointerdown',event=>{if(open&&!panel.contains(event.target)&&!controls.contains(event.target)&&!banner.contains(event.target)){open=false;panel.hidden=true;render();}});
    listen(win,'resize',position);
    listen(win,'scroll',position,true);
    listen(win,'popstate',()=>void refresh());
    // document_start may run before <html> exists. Readiness events defer all
    // mounting and observation; dispose removes them even before initialization.
    const ready=()=>{if(!observer&&document.documentElement)void refresh();};
    listen(document,'DOMContentLoaded',ready);
    listen(document,'readystatechange',ready);
    const unsubscribe=subscribe(keys=>{
      // Only an exact state change may recover a failed observation. Foreign
      // or unknown storage traffic must not restart its timeout indefinitely.
      if(readFailed&&(!Array.isArray(keys)||!keys.some(key=>
          key==='chatgpt-goal:'+policy.canonical(current())||
          ownTabId!==null&&key==='chatgpt-goal-composer:'+ownTabId)))return;
      // Tab-local composer updates must not make every open chat read Goal.
      // Before tab identity is hydrated, retain conservative reconciliation.
      if(Array.isArray(keys)&&ownTabId!==null&&!keys.some(key=>key==='chatgpt-goal-composer:'+ownTabId||
          key==='chatgpt-goal:'+policy.canonical(current())))return;
      void refresh();
    });
    void refresh();
    function dispose() {
      if(disposed)return;
      updateElapsed();elapsedSince=null;
      if(elapsedTimer!=null)win.clearInterval?.(elapsedTimer);
      disposed=true;epoch++;sequence++;readObservation?.cancel();
      observer?.disconnect();
      stopBinding();
      if(typeof unsubscribe==='function')unsubscribe();
      for(const cleanup of cleanups)cleanup();
      clearCompactComposer();controls.remove();banner.remove();panel.remove();style.remove();
      if(document.documentElement?.getAttribute(ownerAttribute)===ownerToken)document.documentElement.removeAttribute(ownerAttribute);
    }
    return Object.freeze({refresh,dispose,manualIntent});
  }
  const api=Object.freeze({create});
  root.ChatGPTGoalInline=api;
  if(typeof module!=='undefined')module.exports=api;
})(globalThis);
