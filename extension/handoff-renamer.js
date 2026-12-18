'use strict';

const titleJobs = new Map();
const pendingTitles = new Map();
const titleRequests = new Map();
// Unchanged passive observations have no durable consequence. Keep only
// their short cooldown in worker memory; restart may observe once again,
// but cannot reopen the durable preparation budget or authorize a save.
const titlePassiveCooldowns = new Map();
chrome.tabs.onRemoved?.addListener(tabId=>titlePassiveCooldowns.delete(tabId));
const TITLE_REQUEST_FILTER = {urls:['https://chatgpt.com/backend-api/*']};
chrome.webRequest.onBeforeRequest.addListener(details=>{
  const pending=pendingTitles.get(details.tabId);
  if (!pending || !['PATCH','POST'].includes(details.method)) return;
  const id=journalChatId(pending.url);
  const pathname=new URL(details.url).pathname;
  const nativeRename=details.method==='POST'&&pathname===`/backend-api/conversation/id/${id}/rename`;
  const legacyRename=pathname===`/backend-api/conversation/${id}`||pathname===`/backend-api/conversations/${id}`;
  if (!nativeRename&&!legacyRename) return;
  const raw=details.requestBody?.raw;
  if (!raw || raw.reduce((sum,item)=>sum+(item.bytes?.byteLength||0),0)>65536) return;
  try {
    const bytes=new Uint8Array(raw.reduce((sum,item)=>sum+(item.bytes?.byteLength||0),0));
    let offset=0;
    for(const item of raw) {if(item.bytes){bytes.set(new Uint8Array(item.bytes),offset);offset+=item.bytes.byteLength;}}
    const body=JSON.parse(new TextDecoder().decode(bytes));
    if (body.title!==pending.title) return;
    if(pending.requestId!==null) {
      if(pending.requestId!==details.requestId)pending.failure='Multiple matching native rename requests';
      return;
    }
    pending.requestId=details.requestId;
    titleRequests.set(details.requestId,pending);
    journalInBackground({kind:'handoff.title_request',operationId:pending.id,targetUrl:pending.url,title:pending.title,requestId:details.requestId},{id:details.tabId});
  } catch {}
},TITLE_REQUEST_FILTER,['requestBody']);
chrome.webRequest.onCompleted.addListener(details=>{
  const pending=titleRequests.get(details.requestId);
  titleRequests.delete(details.requestId);
  if (!pending) return;
  pending.ack=details.statusCode>=200&&details.statusCode<300;
  if(!pending.failure&&!pending.ack)pending.failure=`HTTP ${details.statusCode}`;
  journalInBackground({kind:'handoff.title_response',operationId:pending.id,targetUrl:pending.url,statusCode:details.statusCode,requestId:details.requestId},{id:details.tabId});
},TITLE_REQUEST_FILTER);
chrome.webRequest.onErrorOccurred.addListener(details=>{
  const pending=titleRequests.get(details.requestId);
  titleRequests.delete(details.requestId);
  if (pending) pending.failure=details.error||'request-failed';
},TITLE_REQUEST_FILTER);

// Title state belongs to the same handoff record as navigation/acceptance.
// Hold its existing per-tab writer only for a bounded storage/journal commit,
// never while waiting for the native menu or HTTP acknowledgement.
function commitHandoffTitle(tabId,expected,next,event,additionalRecords={},expectedRecords={},seal=null) {
  const key=handoffKey(tabId),previous=handoffWrites.get(tabId)||Promise.resolve();
  const conflict=()=>Object.assign(Error('Передача изменилась'),{code:'HANDOFF_TITLE_CHANGED'});
  const work=previous.catch(()=>{}).then(async()=>{
    const keys=[key,...Object.keys(expectedRecords)],matches=values=>JSON.stringify(values[key])===JSON.stringify(expected)&&
      Object.keys(expectedRecords).every(name=>JSON.stringify(values[name])===JSON.stringify(expectedRecords[name]));
    if(expected?.stage!=='sent'||next.id!==expected.id||next.stage!=='sent'||!matches(await chrome.storage.local.get(keys)))throw conflict();
    // Journal preparation as an attempt until the actual state write succeeds.
    const completed=event&&['handoff.title_no_click_recovered','handoff.title_confirmed'].includes(event.kind);
    if(event)await appendJournal(completed?{...event,kind:event.kind==='handoff.title_confirmed'?'handoff.title_confirmation_attempted':'handoff.title_no_click_recovery_attempted'}:event,{id:tabId});
    if(!matches(await chrome.storage.local.get(keys)))throw conflict();
    if(seal)seal(); // synchronous observation boundary, before durable commit
    await chrome.storage.local.set({...additionalRecords,[key]:next});
    if(completed)await appendJournal(event,{id:tabId});
    return next;
  });
  handoffWrites.set(tabId,work);
  return work.finally(()=>{if(handoffWrites.get(tabId)===work)handoffWrites.delete(tabId);});
}
function renameSavedHandoff(tabId,id,{recoverTemporaryTarget=false,goalOperationId=null,recoverNativeTitle=null}={}) {
  if (titleJobs.has(tabId)) return titleJobs.get(tabId);
  const job=(async()=>{
    const key=handoffKey(tabId);
    let record=(await chrome.storage.local.get(key))[key];
    if (!record || record.id!==id || record.stage!=='sent' || !record.naming || record.titleStatus==='confirmed') {
      titlePassiveCooldowns.delete(tabId);
      return {ok:true,skipped:true};
    }
    if (record.titleStatus==='saving') return {ok:false,reason:'Предыдущая попытка переименования не подтверждена; повторная запись отключена'};
    let url=ChatGPTHandoffTitle.chatUrl(record.targetUrl);
    // Goal continuations and native rename dialogs share the same page. The
    // delivery barrier may own preparation; background rename events may not
    // open a modal over an already preparing/sending Goal.
    const goalUrl=ChatGPTHandoffTitle.chatUrl(record.targetUrl);
    const goalKey=goalUrl&&'chatgpt-goal:'+goalUrl;
    const goal=goalKey?(await chrome.storage.local.get(goalKey))[goalKey]:null;
    const goalPreparing=goal?.phase==='preparing'&&goal.operation?.status==='reserved';
    if(goalOperationId&&(!goalPreparing||goal.operation.id!==goalOperationId)||
        !goalOperationId&&goal?.operation&&['preparing','sending','clicked'].includes(goal.phase))
      return {ok:true,waiting:true,retryable:true};
    // Old versions could persist a temporary route. Never infer its server
    // destination from a title or the currently open tab alone.
    let targetAlias='';
    if(!url) {
      try {
        const target=new URL(record.targetUrl);
        const path=target.pathname.match(/^\/c\/([^/]+)\/?$/);
        const alias=path&&decodeURIComponent(path[1]);
        if(target.origin==='https://chatgpt.com'&&/^local-chatgpt:[a-z0-9-]+$/.test(alias||''))targetAlias=alias;
      } catch {}
    }
    if(record.titleStatus==='failed'&&record.titleReason==='title-edited-by-user'&&url&&
        typeof recoverNativeTitle==='string'&&recoverNativeTitle.trim()&&recoverNativeTitle.length<=512&&
        !record.titleNativeBaselineRecoveryUsed&&!Object.hasOwn(record,'previousTitle')&&!Object.hasOwn(record,'titleSaveStartedAt')) {
      const tab=await chrome.tabs.get(tabId);
      if(ChatGPTHandoffTitle.chatUrl(tab.url)!==url)return {ok:true,skipped:true};
      const [checked]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:controlChatTitle,
        args:[{action:'inspect',url,operationId:id,title:record.naming.title}]});
      if(!checked?.result?.ok||checked.result.title!==record.titlePreparationTitle||checked.result.modalOpen!==false)
        return {ok:true,waiting:true,retryable:true};
      const fresh=(await chrome.storage.local.get(key))[key];
      if(JSON.stringify(fresh)!==JSON.stringify(record))return {ok:true,waiting:true,retryable:true};
      const next={...record,titleStatus:'waiting',titleReason:'',titlePreparationVersion:1,titlePrepareAttempts:0,
        titleRetryAfter:0,titleNativeBaselineRecoveryUsed:true,titleExpectedNativeBaseline:recoverNativeTitle};
      record=await commitHandoffTitle(tabId,record,next,{kind:'handoff.title_native_baseline_recovered',operationId:id,sourceUrl:record.sourceUrl,
        targetUrl:record.targetUrl,expectedNativeTitle:recoverNativeTitle});
    }
    // This native refusal happens before save.click(). Allow a bounded fresh
    // preparation after React replaced the form or the generated title changed.
    let preSaveRefusal=false;
    if(record.titleStatus==='failed'&&record.titleReason==='title-or-form-changed'&&url&&
        !Object.hasOwn(record,'previousTitle')&&!Object.hasOwn(record,'titleSaveStartedAt')&&
        typeof record.titlePreparationTitle==='string'&&(record.titleRefusalRetries||0)<2) {
      const tab=await chrome.tabs.get(tabId);
      if(ChatGPTHandoffTitle.chatUrl(tab.url)!==url)return {ok:true,skipped:true};
      const [checked]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:controlChatTitle,
        args:[{action:'inspect',url,operationId:id,title:record.naming.title}]});
      const snapshot=checked?.result;
      // A foreign modal is temporary, but a changed title may be the owner's
      // edit. Never adopt a new title snapshot just to make an old retry pass.
      if(!snapshot?.ok||snapshot.title!==record.titlePreparationTitle)return {ok:true,skipped:true};
      if(snapshot.modalOpen!==false)return {ok:true,waiting:true,retryable:true};
      const fresh=(await chrome.storage.local.get(key))[key];
      if(JSON.stringify(fresh)!==JSON.stringify(record))return {ok:true,waiting:true,retryable:true};
      preSaveRefusal=true;
    }
    if(record.titleStatus==='failed'&&(record.titleReason==='title-form-changed'||preSaveRefusal)&&
        !record.titleInlineSaveIntent&&(record.titleRefusalRetries||0)<2) {
      const next={...record,titleStatus:'waiting',titlePreparationVersion:1,
        titlePrepareAttempts:0,titleRetryAfter:0,titleRefusalRetries:(record.titleRefusalRetries||0)+1};
      delete next.previousTitle;
      delete next.titleSaveStartedAt;
      // Keep the original title baseline: a later owner rename must refuse
      // preparation rather than becoming a new authorized baseline.
      record=await commitHandoffTitle(tabId,record,next,{kind:'handoff.title_no_click_recovered',operationId:id,sourceUrl:record.sourceUrl,
        targetUrl:record.targetUrl});
    }
    const noSaveIntent=!record.titleInlineSaveIntent&&!Object.hasOwn(record,'previousTitle')&&!Object.hasOwn(record,'titleSaveStartedAt');
    // This exact native refusal occurs before opening any rename UI. Older
    // versions made it terminal even when readiness merely remounted.
    if(record.titleStatus==='failed'&&record.titleReason==='chat-not-ready'&&noSaveIntent&&
        typeof record.titlePreparationTitle==='string') {
      const tab=await chrome.tabs.get(tabId);
      if(ChatGPTHandoffTitle.chatUrl(tab.url)!==url)return {ok:true,skipped:true};
      const [checked]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:controlChatTitle,
        args:[{action:'inspect',url,operationId:id,title:record.naming.title}]});
      if(!checked?.result?.ok||checked.result.title!==record.titlePreparationTitle)return {ok:true,skipped:true};
      if(checked.result.modalOpen!==false)return {ok:true,waiting:true,retryable:true};
      if(JSON.stringify((await chrome.storage.local.get(key))[key])!==JSON.stringify(record))
        return {ok:false,reason:'Передача изменилась'};
      record=await commitHandoffTitle(tabId,record,{...record,titleStatus:'waiting',titlePreparationVersion:1,
        titleRetryable:true,titleRetryAfter:0},{kind:'handoff.title_no_click_recovered',operationId:id,
        sourceUrl:record.sourceUrl,targetUrl:record.targetUrl});
    }
    const recoverFailed=record.titleStatus==='failed'&&recoverTemporaryTarget&&targetAlias&&noSaveIntent&&
      record.titleReason==='Открыт другой чат; переименование отменено';
    if(record.titleStatus==='failed'&&!recoverFailed)return {ok:true,skipped:true};
    if(record.titleStatus==='waiting') {
      if(!noSaveIntent||record.titlePreparationVersion!==1)return {ok:false,reason:'Нет подтверждения безопасного продолжения переименования'};
      if(goalOperationId&&record.titleLastGoalProbeOperationId===goalOperationId)
        return {ok:true,waiting:true,retryable:true};
      // A new, already reserved Goal continuation is a fresh opportunity to
      // check native readiness, not a reason to retry a prior title save.
      // Consume each operation once and retain the original title snapshot.
      const completionKey=goal?.phase==='completed'&&typeof goal.lastCompletionKey==='string'&&goal.lastCompletionKey||'';
      const freshGoal=goalOperationId&&goalPreparing&&record.titleRecoveryGoalOperationId!==goalOperationId;
      const freshCompletion=completionKey&&record.titleRecoveryCompletionKey!==completionKey;
      if(record.titlePrepareAttempts>=3&&(freshGoal||freshCompletion)&&
          record.titleReason==='Новый чат ещё не готов к переименованию'&&
          (!goalOperationId||freshGoal)) {
        const next={...record,titlePrepareAttempts:0,titleRetryAfter:0,titleRetryable:true,
          ...(freshGoal?{titleRecoveryGoalOperationId:goalOperationId}:{titleRecoveryCompletionKey:completionKey})};
        try {
          record=await commitHandoffTitle(tabId,record,next,{kind:'handoff.title_preparation_recovered',operationId:id,
            sourceUrl:record.sourceUrl,targetUrl:url,titleGoalOperationId:goalOperationId},{},{[goalKey]:goal});
        } catch(error) {
          if(error.code==='HANDOFF_TITLE_CHANGED')return {ok:false,reason:'Передача или цель изменилась'};
          throw error;
        }
      }
      if(Date.now()<record.titleRetryAfter)return {ok:true,waiting:true,retryable:true};
    }
    if ((!url&&!targetAlias) || url===ChatGPTHandoffTitle.chatUrl(record.sourceUrl)) return {ok:false,reason:'Не сохранён адрес нового чата'};
    if(targetAlias&&!noSaveIntent)return {ok:false,reason:'Предыдущая попытка переименования не подтверждена; повторная запись отключена'};
    const pending={id,url,title:record.naming.title,requestId:null,ack:false,failure:''};
    let deadline=0;
    let previousAttempts=record.titlePrepareAttempts||0;
    const passiveReadiness=record.titleStatus==='waiting'&&previousAttempts>=3;
    const passiveKey=JSON.stringify([record.id,record.targetUrl,record.titlePrepareAttempts,
      record.titleRetryAfter,record.titleReadinessRecoveries,record.titleNativeReadinessUnavailable]);
    const passiveCooldown=titlePassiveCooldowns.get(tabId);
    if(passiveReadiness&&passiveCooldown?.key===passiveKey&&Date.now()<passiveCooldown.until)
      return {ok:true,waiting:true,retryable:true};
    titlePassiveCooldowns.delete(tabId);
    const notReady=reason=>Object.assign(new Error(reason),{titleRetryable:true});
    const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
    async function update(titleStatus,extra={},additionalRecords={},journal=true,seal=null) {
      const next={...record,titleStatus,...extra};
      record=await commitHandoffTitle(tabId,record,next,journal?{kind:`handoff.title_${titleStatus}`,operationId:id,
        sourceUrl:record.sourceUrl,targetUrl:url||next.targetUrl,title:pending.title,...extra}:null,additionalRecords,{},seal);
    }
    async function probe(action,extra={}) {
      const tab=await chrome.tabs.get(tabId);
      if (ChatGPTHandoffTitle.chatUrl(tab.url)!==url) throw new Error('Открыт другой чат; переименование отменено');
      if(JSON.stringify((await chrome.storage.local.get(key))[key])!==JSON.stringify(record))
        throw Object.assign(Error('Передача изменилась'),{code:'HANDOFF_TITLE_CHANGED'});
      const result=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:controlChatTitle,
        args:[{action,url,operationId:id,title:pending.title,expiresAt:deadline,
          expectedNativeTitle:record.titleExpectedNativeBaseline,saveIntent:record.titleStatus==='saving',...extra}]});
      return result[0]?.result||{ok:false,reason:'Страница не ответила'};
    }
    try {
      if(passiveReadiness) {
        // Exhausting a preparation window is not a terminal native outcome.
        // Existing background/focus events may make one read-only observation;
        // an unavailable page never starts another polling/menu job here.
        const snapshot=await probe('inspect');
        if(snapshot.ok&&typeof record.titlePreparationTitle==='string'&&snapshot.title!==record.titlePreparationTitle)
          throw new Error('Название изменилось во время ожидания; переименование отменено');
        const wasUnavailable=record.titleNativeReadinessUnavailable===true||
          ['Новый чат ещё не готов к переименованию','chat-not-ready'].includes(record.titleReason);
        const unavailable=snapshot.ok&&(!snapshot.ready||snapshot.streaming===true);
        if(!snapshot.ok||!snapshot.ready||snapshot.streaming||snapshot.modalOpen!==false||
            !wasUnavailable||(record.titleReadinessRecoveries||0)>=1) {
          const newEvidence=record.titleRetryable!==true||unavailable&&record.titleNativeReadinessUnavailable!==true;
          if(newEvidence)await update('waiting',{titleRetryable:true,titleRetryAfter:Date.now()+300000,
            ...(unavailable?{titleNativeReadinessUnavailable:true}:{})});
          else {
            // No transition, no shared writer and no durable record rewrite.
            titlePassiveCooldowns.set(tabId,{key:passiveKey,until:Date.now()+300000});
          }
          return {ok:true,waiting:true,retryable:true};
        }
        // A still-ready header with a missing Rename item is not a new
        // capability. Permit only one bounded window after observed native
        // unavailability; exact new Goal/completion opportunities stay separate.
        await update('waiting',{titlePrepareAttempts:0,titleRetryable:true,titleRetryAfter:0,titleReason:'',
          titleNativeReadinessUnavailable:false,titleReadinessRecoveries:(record.titleReadinessRecoveries||0)+1});
        previousAttempts=0;
      }
      await update('waiting',{titlePreparationVersion:1,titlePrepareAttempts:(record.titlePrepareAttempts||0)+1,titleRetryable:false,
        ...(goalOperationId?{titleLastGoalProbeOperationId:goalOperationId}:{})});
      // A conversation URL may be allocated before the server exposes actions.
      const notBefore=(record.sentAt||Date.now())+10000;
      if(goalOperationId&&Date.now()<notBefore) {
        await update('waiting',{titleRetryable:true,titlePrepareAttempts:previousAttempts,titleRetryAfter:notBefore});
        return {ok:true,waiting:true,retryable:true};
      }
      while(Date.now()<notBefore) await wait(Math.min(1000,notBefore-Date.now()));
      // Goal delivery must not wait a full minute for an unavailable title
      // menu. A later continuation may retry the readiness probe.
      deadline=Date.now()+(goalOperationId?2000:60000);
      if(targetAlias) {
        const tab=await chrome.tabs.get(tabId);
        const candidate=ChatGPTHandoffTitle.chatUrl(tab.url);
        if(!candidate||candidate===ChatGPTHandoffTitle.chatUrl(record.sourceUrl))throw new Error('Не подтверждён адрес нового чата');
        const results=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:controlChatTitle,
          args:[{action:'inspect',url:candidate,operationId:id,title:pending.title,expiresAt:deadline}]});
        const state=results[0]?.result;
        if(!state?.ok||!state.ready||state.conversationId!==targetAlias||ChatGPTHandoffTitle.chatUrl(state.url)!==candidate) {
          throw new Error('Временный адрес не подтверждён текущим чатом');
        }
        url=candidate;pending.url=url;
        // Transfer lineage follows the destination even if its later title
        // save fails. Persist both bindings together and retain the old key.
        const lineage={...record.naming,targetUrl:url,transferred:true,confirmed:false};
        await update('waiting',{targetUrl:url,titlePreviousTargetUrl:record.targetUrl,titleTargetAlias:targetAlias,titleTargetBoundAt:Date.now()},
          {[`chatgpt-handoff-title:${url}`]:lineage});
      }
      let snapshot;
      while(Date.now()<deadline) {
        snapshot=await probe('inspect');
        if(snapshot.ok&&snapshot.streaming===true) {
          // A long first response is not a failed rename preparation. Let a
          // later completion/focus event try again without spending its budget.
          await update('waiting',{titleRetryable:true,titlePrepareAttempts:previousAttempts,titleRetryAfter:0});
          return {ok:true,waiting:true,retryable:true};
        }
        if(snapshot.ok&&snapshot.ready&&typeof snapshot.title==='string') {
          if(!Object.hasOwn(record,'titlePreparationTitle'))await update('waiting',{titlePreparationTitle:snapshot.title});
          else if(snapshot.title!==record.titlePreparationTitle)throw new Error('Название изменилось во время ожидания; переименование отменено');
        }
        if(snapshot.ok&&snapshot.ready)break;
        if(snapshot.ok===false&&snapshot.reason==='chat-changed')throw new Error(snapshot.reason);
        await wait(1000);
      }
      if(!snapshot?.ready)throw notReady('Новый чат ещё не готов к переименованию');
      if(snapshot.title===pending.title)throw new Error('Название уже изменено без подтверждения журнала');
      const previousTitle=snapshot.title;
      for(const action of ['open','select','fill']) {
        if(Date.now()>=deadline)throw notReady('Истекло время подготовки переименования');
        let result;
        do {if(Date.now()>=deadline)throw notReady('Истекло время подготовки переименования');result=await probe(action,{previousTitle});if(!result.ok&&result.retryable)await wait(250);} while(!result.ok&&result.retryable&&Date.now()<deadline);
        if(!result.ok)throw result.retryable||action==='open'&&result.reason==='chat-not-ready'?notReady(result.reason):new Error(result.reason);
        if(result.saveIntentRequired) {
          deadline=Date.now()+60000;
          await update('saving',{previousTitle,titleSaveStartedAt:Date.now(),titleInlineSaveIntent:true});
          pendingTitles.set(tabId,pending);
          // Only explicit pre-mutation refusals may retry on this same bound
          // inline editor. A missing reply or changed editor is not a refusal.
          do {
            if(Date.now()>=deadline)throw new Error('Истекло время переименования');
            result=await probe(action,{previousTitle});
            if(!result.ok&&result.retryable&&result.reason==='title-model-not-ready'&&pending.requestId===null)await wait(250);
          } while(!result.ok&&result.retryable&&result.reason==='title-model-not-ready'&&pending.requestId===null&&Date.now()<deadline);
          if(!result.ok)throw new Error(result.reason||'Подготовка названия не подтверждена');
        }
        await wait(250);
      }
      // Durable intent before one click. A lost reply never causes a second save.
      if(Date.now()>=deadline)throw notReady('Истекло время подготовки переименования');
      // Menu and form preparation share the short Goal delivery deadline.
      // Once prepared, a native save and its ACK retain their full window.
      if(record.titleStatus!=='saving')deadline=Date.now()+60000;
      if(record.titleStatus!=='saving')await update('saving',{previousTitle,titleSaveStartedAt:Date.now()});
      pendingTitles.set(tabId,pending);
      let saved;
      do {
        if(Date.now()>=deadline)throw new Error('Истекло время переименования');
        if(pending.failure)throw new Error(pending.failure);
        if(pending.requestId!==null){saved={ok:true,awaitingAck:true};break;}
        saved=await probe('save',{previousTitle});
        if(!saved.ok&&saved.retryable&&pending.requestId===null)await wait(250);
      } while(!saved.ok&&saved.retryable&&pending.requestId===null&&Date.now()<deadline);
      if((!saved.ok||!saved.clicked&&!saved.awaitingAck)&&pending.requestId===null)
        throw new Error(saved.reason||'Сохранение названия не подтверждено');
      while(Date.now()<deadline) {
        if(pending.failure)throw new Error(pending.failure);
        let state=await probe('inspect');
        if(pending.failure)throw new Error(pending.failure);
        if(pending.ack&&state.title===previousTitle&&state.sidebarTitle===pending.title) {
          const synced=await probe('sync-title',{previousTitle,serverConfirmed:true});
          if(!synced.ok)throw new Error(synced.reason||'Название вкладки изменилось');
          state=await probe('inspect');
        }
        if(pending.failure)throw new Error(pending.failure);
        if(pending.ack&&state.title===pending.title) {
          const lineage=ChatGPTHandoffTitle.confirm(record.naming,url);
          await update('confirmed',{},{[`chatgpt-handoff-title:${url}`]:lineage},true,()=>{
            if(pending.failure||!pending.ack||pendingTitles.get(tabId)!==pending)throw Error(pending.failure||'Сервер не подтвердил новое название');
            pendingTitles.delete(tabId);
          });
          return {ok:true,title:pending.title};
        }
        await wait(1000);
      }
      throw new Error('Сервер не подтвердил новое название');
    } catch(error) {
      if(error.code==='HANDOFF_TITLE_CHANGED')return {ok:false,reason:String(error.message||error)};
      if(error.titleRetryable&&record.titlePreparationVersion===1&&!Object.hasOwn(record,'previousTitle')&&!Object.hasOwn(record,'titleSaveStartedAt')) {
        if(goalOperationId) {
          await update('waiting',{titleReason:String(error.message||error),titleRetryable:true,
            titlePrepareAttempts:previousAttempts,titleRetryAfter:0});
          return {ok:true,waiting:true,retryable:true,reason:String(error.message||error)};
        }
        await update('waiting',{titleReason:String(error.message||error),titleRetryable:true,
          titleRetryAfter:Date.now()+(record.titlePrepareAttempts>=3?300000:10000)});
        return {ok:true,waiting:true,retryable:true,reason:String(error.message||error)};
      }
      await update('failed',{titleReason:String(error.message||error)});
      return {ok:false,reason:String(error.message||error)};
    } finally {
      try {
        for(let cleanup=0;cleanup<8;cleanup++) {
          const result=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:controlChatTitle,
            args:[{action:'cancel',operationId:id,saveObserved:pending.requestId!==null,finalCleanup:cleanup===7}]});
          if(!result[0]?.result?.pending)break;
          await wait(250);
        }
      }catch{}
      pendingTitles.delete(tabId);
      for(const [requestId,value]of titleRequests)if(value===pending)titleRequests.delete(requestId);
    }
  })();
  titleJobs.set(tabId,job);
  void job.finally(()=>{if(titleJobs.get(tabId)===job)titleJobs.delete(tabId);}).catch(()=>{});
  return job;
}
