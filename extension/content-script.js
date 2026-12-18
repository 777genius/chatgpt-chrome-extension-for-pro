'use strict';

(() => {
  const SCRIPT_VERSION = '1.8.219';
  if (globalThis.__chatgptNotifierVersion === SCRIPT_VERSION && globalThis.__chatgptNotifierAlive?.()) return;
  document.dispatchEvent(new document.defaultView.Event('chatgpt-notifier-retire-invalidated'));
  globalThis.__chatgptNotifierDispose?.();
  globalThis.__chatgptNotifierVersion = SCRIPT_VERSION;
  let contextAlive = true;
  let statusIndicator = null;
  let inlineGoal = null;
  let deferredTaskObserver = null;
  let deferredObservedStart = 0;
  let manualSendIntent = null;
  let completionSendIntent = null;
  let completionAttempt = null;
  let completionDelivery = null;
  let goalDispatchBusy = false;
  let goalDispatchQueue = Promise.resolve();
  let completionRecoveryTimer = null;
  let completionRecoveryLastProbeAt = -Infinity;
  let completionRecoveryInFlight = false;
  let handoffReadinessTimer = null;
  let historyRetryTimer = null;
  let retryReadinessTimer = null;
  let draftRestoreTimer = null;
  let returnedPageUrl = '';
  const listeners = new AbortController();
  const answerWaitSlot = ChatGPTNotifierMemory.createLatestTaskSlot();
  const recoveryFirstSeen = new Map();
  const retryStates = new Map();
  let visibleErrors = new Set();
  const retryReadNotices = new Map();
  let errorScanTimer = null;
  let errorObserver = null;
  let goalRecoveryTimer=null,goalRecoveryBusy=false,goalRecoveryAgain=false,goalRecoveryPath='',goalRecoveryFirstAt=0;
  let goalRecoveryKnownPending=false,goalRecoveryInitialFailures=0;
  function runtimeAvailable() {
    try { return contextAlive && Boolean(chrome.runtime?.id); } catch { return false; }
  }
  async function recoverGoalState(fromTimer=false) {
    if(!runtimeAvailable())return;
    if(goalRecoveryBusy){goalRecoveryAgain=true;return;}
    const retrying=(fromTimer||goalRecoveryTimer!==null)&&goalRecoveryPath===location.pathname;
    if(goalRecoveryTimer!==null)clearTimeout(goalRecoveryTimer);goalRecoveryTimer=null;
    const path=location.pathname;
    if(goalRecoveryPath!==path||!goalRecoveryFirstAt){goalRecoveryPath=path;goalRecoveryFirstAt=Date.now();goalRecoveryKnownPending=false;goalRecoveryInitialFailures=0;}
    if(!retrying)goalRecoveryInitialFailures=0;
    goalRecoveryBusy=true;
    try {
      const result=await runtimeMessage({type:'CHATGPT_GOAL_RECOVER',url:location.href});
      if(!runtimeAvailable())return;
      if(location.pathname!==path){goalRecoveryAgain=true;return;}
      const pending=result?.pending===true&&result.canRetry===true;
      if(pending){goalRecoveryKnownPending=true;goalRecoveryInitialFailures=0;}
      // Before any positive pending proof, permit only two lost-reply retries.
      // Existing Goal observation survives temporary worker unavailability.
      const retryUnavailable=result==null&&(goalRecoveryKnownPending||goalRecoveryInitialFailures++<2);
      if(pending||retryUnavailable) {
        const delay=Date.now()-goalRecoveryFirstAt<30000?5000:30000;
        if(typeof document!=='undefined'&&document.visibilityState==='hidden') {
          // One cancellable worker-backed wait at a time. Content timers in a
          // hidden tab can be batched, delaying Goal until the user switches.
          const token={};goalRecoveryTimer=token;
          void (async()=>{
            let remaining=delay;
            while(remaining>0&&goalRecoveryTimer===token&&runtimeAvailable()&&location.pathname===path) {
              const slice=Math.min(3000,remaining),waited=await runtimeMessage({type:'CHATGPT_WAIT',delayMs:slice});
              if(goalRecoveryTimer!==token)return;
              if(!waited?.ok) {
                goalRecoveryTimer=setTimeout(()=>{goalRecoveryTimer=null;void recoverGoalState(true);},delay);
                return;
              }
              remaining-=slice;
            }
            if(goalRecoveryTimer===token){goalRecoveryTimer=null;void recoverGoalState(true);}
          })();
        } else goalRecoveryTimer=setTimeout(()=>{goalRecoveryTimer=null;void recoverGoalState(true);},delay);
      } else {goalRecoveryFirstAt=0;goalRecoveryKnownPending=false;goalRecoveryInitialFailures=0;}
    }catch{}finally{
      goalRecoveryBusy=false;
      if(goalRecoveryAgain&&runtimeAvailable()){goalRecoveryAgain=false;void recoverGoalState();}
    }
  }

  function stopContext() {
    contextAlive = false;
    if(completionDelivery?.timer!=null)clearTimeout(completionDelivery.timer);
    completionDelivery=null;
    statusIndicator?.dispose();
    inlineGoal?.dispose();
    deferredTaskObserver?.dispose();
    if(completionRecoveryTimer!==null)clearTimeout(completionRecoveryTimer);
    if(goalRecoveryTimer!==null)clearTimeout(goalRecoveryTimer);goalRecoveryTimer=null;
    if(historyRetryTimer!==null)clearTimeout(historyRetryTimer);
    if(handoffReadinessTimer!==null)clearTimeout(handoffReadinessTimer);
    handoffReadinessTimer=null;
    if(retryReadinessTimer!==null)clearTimeout(retryReadinessTimer);
    retryReadinessTimer=null;
    for(const state of retryStates.values()) {
      const deferred=state.goalPreparationRetry;
      if(deferred?.timer!=null){clearTimeout(deferred.timer);deferred.timer=null;}
    }
    if(draftRestoreTimer!==null)clearTimeout(draftRestoreTimer);
    draftRestoreTimer=null;
    manualSendIntent = null;
    listeners.abort();
    try { chrome.runtime.onMessage.removeListener(onRuntimeMessage); } catch {}
    answerWaitSlot.cancel();
    errorObserver?.disconnect();
    errorObserver = null;
    recoveryFirstSeen.clear();
    visibleErrors.clear();
    retryReadNotices.clear();
    errorScanTimer = null;
  }
  globalThis.__chatgptNotifierDispose = stopContext;
  globalThis.__chatgptNotifierAlive = runtimeAvailable;
  document.addEventListener('chatgpt-notifier-retire-invalidated',()=>{
    if(!runtimeAvailable())stopContext();
  },{signal:listeners.signal});
  async function runtimeMessage(message) {
    if (!runtimeAvailable()) { stopContext(); return null; }
    try { return await chrome.runtime.sendMessage(message); }
    catch (error) {
      if (!runtimeAvailable() || /context invalidated/i.test(String(error?.message))) stopContext();
      return null;
    }
  }

  async function audit(kind, details = {}, required = false) {
    const result = await runtimeMessage({ type: 'CHATGPT_LOG_EVENT', event: {
      kind, eventAt: Date.now(), sourceUrl: location.href, title: document.title,
      attemptId: globalThis.__chatgptNotifierAttemptId || '', ...details
    } });
    if (required && !result?.ok) throw Object.assign(new Error(result?.duplicate
      ? 'Этот запрос уже обрабатывается в другой вкладке'
      : 'Не удалось записать журнал; автоматическая отправка остановлена'),
      result?.errorCode==='GOAL_PREPARATION_BUSY'&&typeof result.goalId==='string'&&result.goalId&&
        typeof result.goalOperationId==='string'&&result.goalOperationId
        ?{code:'GOAL_PREPARATION_BUSY',goalId:result.goalId,goalOperationId:result.goalOperationId,
          goalDeadlineAt:Number.isFinite(result.goalDeadlineAt)?result.goalDeadlineAt:null}
        :result?.duplicate ? {code:'RETRY_DUPLICATE'} : {});
    return result;
  }
  void audit('watcher.started');
  if (!runtimeAvailable()) return;

  const normalize = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  const FINAL_TURN_WAIT_MS = 30000;
  const ANSWER_CHECK_THROTTLE_MS = 150;
  const STREAM_SETTLE_MS = 900;
  const STREAM_POLL_MS = 500;
  const GENERATION_HARD_CAP_MS = 600000;
  const STOP_BUTTON_SELECTOR =
    'button[data-testid="stop-button"], button[data-testid="fruitjuice-stop-button"], [data-composer-body] button[type="button"]:has(svg.icon-primary-action path[d^="M4.5 5.75C4.5"])';
  let watchToken = 0;
  let lastSentFingerprint = '';
  let suppressUntilEpoch = 0;

  function pageIsActive() {
    try {
      return document.visibilityState === 'visible' && document.hasFocus();
    } catch {
      return document.visibilityState === 'visible';
    }
  }

  // Store the start in the tab's isolated world, so worker suspension does
  // not lose timing. Existing in-flight requests have no known start.
  function consumeDuration() {
    const startedAt = globalThis.__chatgptNotifierRequestStartedAt;
    globalThis.__chatgptNotifierRequestStartedAt = null;
    return Number.isFinite(startedAt) && startedAt > 0 && startedAt <= Date.now()
      ? Date.now() - startedAt : null;
  }

  const ERROR_SELECTOR = 'aside[role="alert"].text-danger, [role="status"]:has(.text-chatgpt-recovery)';
  let activeStatusRequest=null,manuallyStoppedRequest=null;
  statusIndicator=globalThis.ChatGPTStatusIndicator?.create({document,getUrl:()=>location.href,composerActivity,hasVisibleError:()=>currentErrors().some(alert=>alert.matches('aside[role="alert"].text-danger')),
    hasActiveRequest:(url,startedAt)=>activeStatusRequest?.path===new URL(url).pathname&&activeStatusRequest.startedAt===startedAt,
    load:url=>runtimeMessage({type:'CHATGPT_STATUS_GET',url,generating:composerActivity()==='generating',startedAt:Number(globalThis.__chatgptNotifierAttemptId)||null,requestId:globalThis.__chatgptNotifierRequestId||null}),alive:runtimeAvailable})||null;


  inlineGoal=globalThis.ChatGPTGoalInline?.create({document,getUrl:()=>location.href,request:runtimeMessage,alive:runtimeAvailable,composerActivity,
    version:chrome.runtime.getManifest().version,diagnose:url=>runtimeMessage({type:'CHATGPT_GOAL_DIAGNOSTICS',url}),
    subscribe:changed=>{
      const listener=(changes,area)=>{
        const url=globalThis.ChatGPTGoalPolicy?.canonical(location.href);
        if(area==='local'&&(url&&Object.hasOwn(changes,'chatgpt-goal:'+url)||Object.keys(changes).some(key=>key.startsWith('chatgpt-goal-composer:'))))changed(Object.keys(changes));
      };
      // Writes that fell back to the IndexedDB overlay do not fire storage.onChanged.
      const overlayListener=message=>{
        if(message?.type==='CHATGPT_STORAGE_OVERLAY_CHANGED'&&Array.isArray(message.keys)&&message.keys.length)changed(message.keys);
      };
      try{chrome.storage.onChanged?.addListener(listener);}catch{}
      try{chrome.runtime.onMessage.addListener(overlayListener);}catch{}
      return ()=>{try{chrome.storage.onChanged?.removeListener(listener);}catch{}try{chrome.runtime.onMessage.removeListener(overlayListener);}catch{}};
    }})||null;


  function notifyPageReturned(event) {
    if((event&&event.isTrusted===false)||!pageIsActive()||returnedPageUrl===location.href)return;
    const url=location.href;
    returnedPageUrl=url;
    runtimeMessage({type:'CHATGPT_PAGE_RETURNED',url}).then(result=>{if(!result?.ok&&returnedPageUrl===url)returnedPageUrl='';});
  }

  window.addEventListener('focus', event=>{returnedPageUrl='';void statusIndicator?.refresh();deferredTaskObserver?.refresh();notifyPageReturned(event);void recoverGoalState();}, { capture: true, signal: listeners.signal });
  window.addEventListener('blur',()=>{returnedPageUrl='';},{capture:true,signal:listeners.signal});
  document.addEventListener('visibilitychange', event => {
    returnedPageUrl='';
    if (document.visibilityState === 'visible') {void statusIndicator?.refresh();deferredTaskObserver?.refresh();notifyPageReturned(event);void recoverGoalState();}
  }, { capture: true, signal: listeners.signal });
  document.addEventListener('pointerdown', notifyPageReturned, { capture: true, passive: true, signal: listeners.signal });
  document.addEventListener('keydown', notifyPageReturned, { capture: true, passive: true, signal: listeners.signal });

  function pageRoot() {
    return document.querySelector('[data-app-shell-active-page="true"]') || document;
  }

  function turnNodes() {
    try {
      const turns = Array.from(pageRoot().querySelectorAll('[data-testid^="conversation-turn-"], [data-chatgpt-search-unit-key$=":user"], [data-chatgpt-search-unit-key$=":assistant"]')).filter(isElementVisible);
      // A mounted native unit can wrap its legacy row. Keep one chronological
      // row per visible turn; hidden retained fallback rows must not mask it.
      const candidates=new Set(turns);
      return turns.filter(turn=>{for(let parent=turn.parentElement;parent;parent=parent.parentElement)if(candidates.has(parent))return false;return true;});
    } catch {
      return [];
    }
  }

  function roleOf(turn) {
    if (!turn) return '';
    try {
      const key = turn.getAttribute('data-chatgpt-search-unit-key') || '';
      const direct = normalize(
        turn.getAttribute('data-turn') ||
        turn.getAttribute('data-message-author-role') ||
        turn.getAttribute('data-conversation-role') ||
        (key.match(/:(user|assistant)$/) || [])[1] || ''
      ).toLowerCase();
      if (direct === 'user' || direct === 'assistant') return direct;
      if (turn.querySelector('[data-message-author-role="user"], [data-conversation-role="user"]')) return 'user';
      if (turn.querySelector('[data-message-author-role="assistant"], [data-conversation-role="assistant"]')) return 'assistant';
    } catch {}
    return '';
  }

  function assistantGoalMarker(turn) {
    if(!turn)return false;
    const roleNode=turn.matches?.('[data-message-author-role="assistant"]')?turn:
      turn.querySelector('[data-message-author-role="assistant"]')||turn;
    const rendered=roleNode.querySelector('[data-markdown-text-style="assistant-message"], .markdown, [class*="prose"], [data-message-content]');
    const unit=roleNode.closest?.('[data-chatgpt-search-unit-key$=":assistant"]')||
      (roleNode.matches?.('[data-chatgpt-search-unit-key$=":assistant"]')?roleNode:null);
    const ids=new Set((unit?.getAttribute('data-chatgpt-search-message-ids')||'').split(/\s+/).filter(Boolean));
    const sourceMessageId=ids.size===1?Array.from(ids)[0]:'';
    const marker=rendered?.textContent;
    if(!['GOAL_COMPLETE','GOAL_BLOCKED'].includes(marker)||!plainGoalMarkerDOM(rendered,sourceMessageId,marker))return false;
    const semantic=roleNode.cloneNode(true);
    // Fallback turns expose the speaker label as a screen reader heading,
    // outside the answer itself. It is interface text in every locale.
    semantic.querySelectorAll('button,[role="button"],svg,[aria-hidden="true"],h4.sr-only[data-conversation-role="assistant"]').forEach(node=>node.remove());
    return semantic.textContent.trim()===marker;
  }

  function assistantText(turn) {
    if (!turn) return '';
    try {
      const roleNode = turn.matches?.('[data-message-author-role="assistant"]')
        ? turn
        : turn.querySelector('[data-message-author-role="assistant"]') || turn;
      const rendered = roleNode.querySelector(
        '[data-markdown-text-style="assistant-message"], .markdown, [class*="prose"], [data-message-content]'
      );
      return normalize(
        rendered
          ? (rendered.textContent || rendered.innerText || '')
          : (roleNode.textContent || roleNode.innerText || '')
      );
    } catch {
      return '';
    }
  }

  function latestPromptSnapshot() {
    const turns = turnNodes();
    let latestUserIndex = -1;
    for (let i = 0; i < turns.length; i += 1) {
      if (roleOf(turns[i]) === 'user') latestUserIndex = i;
    }
    if (latestUserIndex < 0) return null;

    let assistantIndex = -1;
    let response = '';
    for (let i = latestUserIndex + 1; i < turns.length; i += 1) {
      if (roleOf(turns[i]) !== 'assistant') continue;
      const text = assistantText(turns[i]);
      if (!text) continue;
      assistantIndex = i;
      response = text;
    }

    const userTurn = turns[latestUserIndex];
    const promptKey = [
      location.pathname,
      userTurn?.getAttribute('data-testid') ||
      userTurn?.getAttribute('data-chatgpt-search-unit-key') ||
      `user-${latestUserIndex}`
    ].join('|');

    if (!response || assistantIndex < 0) {
      return { promptKey, assistantKey: '', response: '',goalMarkerExact:false };
    }

    const assistantTurn = turns[assistantIndex];
    return {
      promptKey,
      assistantKey:
        assistantTurn?.getAttribute('data-testid') ||
        assistantTurn?.getAttribute('data-chatgpt-search-unit-key') ||
        `assistant-${assistantIndex}`,
      response,goalMarkerExact:assistantGoalMarker(assistantTurn)
    };
  }

  function answerBoundToLatestPrompt() {
    return latestPromptSnapshot()?.response || '';
  }

  function conversationObserverRoot() {
    const turns = turnNodes();
    const latestTurn = turns[turns.length - 1];
    if (latestTurn) {
      const main = latestTurn.closest?.('main');
      if (main) return main;
      if (latestTurn.parentElement) return latestTurn.parentElement;
    }
    return document.querySelector('main') || document.body || document.documentElement;
  }

  function isElementVisible(node) {
    if (!node?.isConnected) return false;
    try {
      // SPA navigation and native dialogs can retain old composers with layout
      // boxes. They must not participate in preparation or button selection.
      if(node.closest('[hidden],[inert],[aria-hidden="true"],[data-app-shell-active-page="false"]'))return false;
      const computed=document.defaultView?.getComputedStyle?.(node);
      if(computed?.display==='none'||['hidden','collapse'].includes(computed?.visibility))return false;
      const rects=typeof node.getClientRects==='function'?Array.from(node.getClientRects()):[node.getBoundingClientRect()];
      return rects.some(rect=>rect.width>0&&rect.height>0);
    } catch {
      return false;
    }
  }

  // Match the error component, not localized wording. Never interpret an
  // example inside an answer or an error belonging to an older turn as live UI.
  const RECOVERY_GRACE_MS = 3000;
  const RETRY_WINDOW_MS = 120000;
  let retryRestoredPath = '';
  let retryRestoreTask = null;
  let retryRestoreGeneration = 0;
  let retryRestoreStartedAt = 0;
  let retryRestoreUrl = '';
  let retryRestoreNextAt = 0;
  let retryTask = Promise.resolve();
  const pendingDrafts = new Map();
  let draftRestoreBusy = false;
  let draftRestorePath = '';
  let replacingDraft = false;
  let stoppingRecovery = false;

  function retryState() {
    const key = location.pathname;
    if (!retryStates.has(key)) retryStates.set(key, { failures: [], blocked: false, lastAttempt: '', reason: '' });
    return retryStates.get(key);
  }

  function retryStateReady(refreshBlocked=false,onUnavailable=null) {
    const path=location.pathname,url=location.href;
    const state=retryStates.get(path);
    const busy=()=>replacingDraft||stoppingRecovery||draftRestoreBusy||pendingDrafts.has(path)||
      state?.retryPreparing||state?.goalPreparationRetry||state?.handoffGoalRetry||handoffBusy||handoffReconcileBusy||
      ['navigating','preparing','sending','awaiting-confirmation'].includes(handoffRecord?.stage);
    // A timeout permits another observation, never another send. The worker
    // still owns no-click recovery, unknown outcomes and the retry budget.
    if(retryRestoreTask&&(retryRestoreUrl!==url||
        (refreshBlocked&&!busy()&&Date.now()-retryRestoreStartedAt>=30000))) {
      retryRestoreGeneration+=1;
      retryRestoreTask=null;
    }
    if(retryRestoredPath===path) {
      if(!refreshBlocked||!state?.blocked||busy())return true;
      retryRestoredPath='';
    }
    if(busy()){scheduleErrorCheck(1000);return false;}
    if(retryRestoreTask)return false;
    if(retryRestoreUrl===url&&retryRestoreNextAt>0)onUnavailable?.();
    if(retryRestoreUrl===url&&Date.now()<retryRestoreNextAt) {
      scheduleErrorCheck(retryRestoreNextAt-Date.now());return false;
    }
    const generation=++retryRestoreGeneration,token=watchToken;
    const request=()=>[globalThis.__chatgptNotifierAttemptId,globalThis.__chatgptNotifierRequestId,
      globalThis.__chatgptNotifierRequestStartedAt];
    const expectedRequest=request();
    // Compare contents too: retry guards mutate the existing object in place.
    const values=state&&Object.entries(state).map(([key,value])=>[key,Array.isArray(value)?value.slice():value]);
    const sameState=()=>retryStates.get(path)===state&&(!state||
      Object.keys(state).length===values.length&&values.every(([key,value])=>Array.isArray(value)
        ?Array.isArray(state[key])&&state[key].length===value.length&&value.every((v,i)=>v===state[key][i])
        :state[key]===value));
    let observationSucceeded=false,observationDelay=30000;
    retryRestoreStartedAt=Date.now();retryRestoreUrl=url;retryRestoreNextAt=0;
    retryRestoreTask=runtimeMessage({type:'CHATGPT_RETRY_STATE',url}).then(result=>{
      if(result?.ok===true){observationSucceeded=true;observationDelay=busy()?1000:150;}
      if(!runtimeAvailable()||generation!==retryRestoreGeneration||location.href!==url||watchToken!==token||
          !expectedRequest.every((value,i)=>value===request()[i])||!sameState()||busy()||result?.ok!==true)return;
      const saved=result.state;
      retryStates.set(path,{failures:(saved?.failures||[]).filter(at=>Date.now()-at<=RETRY_WINDOW_MS),
        blocked:Boolean(saved?.blocked),reason:saved?.reason||'',
        lastAttempt:!saved?.preparationRecovered&&saved?.lastPromptKey?`${saved.lastPromptKey}|${saved.lastAttemptId||''}`:'',
        preparationDraftOperationId:saved?.preparationDraftOperationId||null,preparationDraftSequence:saved?.preparationDraftSequence||null,
        restoredPromptKey:saved?.lastPromptKey||'',terminalHandled:Boolean(saved?.terminal),remainingRetries:saved?.remainingRetries,
        repeatedError:saved?.repeatedError||'',sameErrorCount:saved?.sameErrorCount||0});
      if(state?.blocked&&!saved?.blocked)visibleErrors.clear();
      retryRestoredPath=path;
    }).catch(()=>{}).finally(()=>{
      if(generation!==retryRestoreGeneration)return;
      retryRestoreTask=null;
      retryRestoreNextAt=observationSucceeded?0:Date.now()+observationDelay;
      if(runtimeAvailable())scheduleErrorCheck(observationSucceeded?observationDelay:0);
    });
    return false;
  }

  function notifyError(error, retryReason = '') {
    return runtimeMessage({
      type: 'CHATGPT_RESPONSE_ERROR', ...error, url:error.sourceUrl||location.href, retryReason
    }).catch(() => null);
  }
  function notifyOperationWarning(error,retryReason='',warningKind='handoff') {
    void runtimeMessage({type:'CHATGPT_OPERATION_WARNING',...error,url:error.sourceUrl||location.href,retryReason,
      warningKind,operationId:handoffRecord?.id||''});
  }

  function composer() {
    return Array.from(pageRoot().querySelectorAll('#prompt-textarea[contenteditable="true"], textarea#prompt-textarea, [data-composer-markdown][contenteditable="true"]')).find(isElementVisible) || null;
  }

  function editorText(editor) {
    return normalize(editor.value === undefined ? editor.textContent : editor.value);
  }

  function rawEditorText(editor) {
    if (editor.value !== undefined) return editor.value;
    if (!editor.querySelector('p, div, br, li')) return editor.textContent || '';
    // innerText adds layout-only newlines around rich URL widgets. Read the
    // editor's paragraph structure instead, preserving the actual message.
    const copy = editor.cloneNode(true);
    copy.querySelectorAll('[aria-hidden="true"], .ProseMirror-widget, svg, button').forEach((node) => node.remove());
    function text(node) {
      if (node.nodeType === Node.TEXT_NODE) return node.textContent || '';
      if (node.nodeType !== Node.ELEMENT_NODE) return '';
      if (node.tagName === 'BR') return node.classList.contains('ProseMirror-trailingBreak') ? '' : '\n';
      const separator = ['UL', 'OL'].includes(node.tagName) ? '\n' : '';
      return Array.from(node.childNodes).map(text).join(separator);
    }
    return Array.from(copy.childNodes).map(text).join('\n');
  }

  function replaceEditorText(editor, text) {
    editor.focus();
    if (editor.value !== undefined) {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      if (!setter) throw new Error('Поле сообщения недоступно');
      setter.call(editor, text);
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editor);
      selection.removeAllRanges();
      selection.addRange(range);
      if (!document.execCommand('insertText', false, text)) throw new Error('Не удалось вставить сообщение');
    }
  }

  function composerHasAttachments(editor) {
    const form=editor.closest('form, [data-composer-body]')||editor.parentElement;
    return Boolean(form?.querySelector('[data-testid*="attachment"], [data-testid="file-upload-progress"]')||form?.querySelector('[data-composer-attachments]')?.children.length);
  }

  async function restoreDraft(operationId = null, startup = false) {
    if(draftRestoreBusy)return;
    const path = location.pathname;
    if(startup&&draftRestorePath===path)return;
    const url=location.href;
    const localDraft=pendingDrafts.get(path);
    if(!startup&&!localDraft)return;
    const editor = composer();
    if (!editor || !isElementVisible(editor)) return;
    if(startup)draftRestorePath=path;
    if(composerHasAttachments(editor))return;
    const current = rawEditorText(editor);
    draftRestoreBusy=true;
    try {
      const result=await runtimeMessage({type:'CHATGPT_RETRY_DRAFT_GET',url});
      const record=result?.ok&&result.record;
      if(startup&&record?.phase==='unknown'&&!record.claimedAt&&current===''&&draftRestoreTimer===null&&runtimeAvailable()) {
        draftRestoreTimer=setTimeout(()=>{draftRestoreTimer=null;if(runtimeAvailable()&&location.pathname===path){draftRestorePath='';void restoreDraft(null,true).catch(()=>{});}},30000);
      }
      if(!record||operationId&&record.operationId!==operationId||localDraft&&record.draft!==localDraft)return;
      const retryText=record.retryText||ChatGPTGoalPolicy.DEFAULT_RETRY_MESSAGE;
      if(startup&&current!==''&&current!==retryText)return;
      // A saved backup alone does not prove automation changed the editor.
      // Unknown sends stay parked even when their retry text is still visible.
      if(!['saved','intent','not-clicked','confirmed'].includes(record.phase)||record.claimedAt){if(localDraft)pendingDrafts.delete(path);return;}
      if(startup&&!record.replacementProven&&!record.stopProven&&current!==retryText)return;
      if(!runtimeAvailable()||location.pathname!==path||composer()!==editor||rawEditorText(editor)!==current||composerHasAttachments(editor))return;
      const claim=await runtimeMessage({type:'CHATGPT_RETRY_DRAFT_CLAIM',url,operationId:record.operationId,savedSequence:record.savedSequence});
      if(!claim?.claimed) {if(localDraft)pendingDrafts.delete(path);return;}
      pendingDrafts.delete(path);
      // The durable claim precedes insertion. A crash or concurrent edit here
      // keeps the journal copy and cannot insert the old draft a second time.
      if(!runtimeAvailable()||location.pathname!==path||composer()!==editor||rawEditorText(editor)!==current||composerHasAttachments(editor))return;
      const draft=claim.record?.draft;
      if(typeof draft!=='string'||draft!==record.draft)return;
      const restored=current===draft?draft:current===''||current===retryText?draft:`${draft}\n\n${current}`;
      if(current!==restored)replaceEditorText(editor,restored);
      pendingDrafts.delete(path);
      void audit('draft.restored',{operationId:record.operationId,draftChars:draft.length,restoredChars:restored.length});
    } finally {draftRestoreBusy=false;}
  }

  function sendButton() {
    return Array.from(pageRoot().querySelectorAll('button[data-testid="send-button"], button#composer-submit-button, [data-composer-body] button[type="submit"]')).find(isElementVisible) || null;
  }

  async function sleepUntilNextCheck() {
    const result = await runtimeMessage({type:'CHATGPT_WAIT',delayMs:250});
    if (!result?.ok) throw new Error('Ожидание расширения недоступно');
  }

  async function inspectComposer(text, action = 'inspect', extra = {}) {
    return runtimeMessage({type:'CHATGPT_COMPOSER_CONTROL',options:{action,text,url:location.href,...extra}});
  }

  async function waitForExactComposer(text, stillCurrent) {
    const deadline = Date.now() + 10000;
    let stableSince = 0;
    let lastState=null;
    while (Date.now() < deadline) {
      if (!stillCurrent()) throw new Error('Чат или содержимое поля изменились');
      const state = await inspectComposer(text);
      lastState=state;
      if (state?.ok && state.matches && state.ready) {
        if (!stableSince) stableSince = performance.now();
        if (performance.now() - stableSince >= 500) return;
      } else stableSince = 0;
      await sleepUntilNextCheck();
    }
    await audit('composer.verification_failed',{expectedChars:text.length,matches:lastState?.matches,
      plainMatches:lastState?.plainMatches,promptMatches:lastState?.promptMatches,ready:lastState?.ready,
      promptChars:lastState?.promptChars,reason:lastState?.reason});
    throw new Error('Редактор ChatGPT не подтвердил точный текст для отправки');
  }

  // Dedicated Goal coordinator calls this once per persisted operation. The
  // only actual click is still controlChatComposer in MAIN, behind the worker's
  // consumed, journaled authorization. No draft is replaced by automation.
  async function dispatchGoal(message) {
    const url=message.url,operationId=message.operationId,text=message.text,id=message.goalId;
    const sameChat=()=>runtimeAvailable()&&ChatGPTHandoffTitle.chatUrl(location.href)===url;
    const status=(value,extra={})=>runtimeMessage({type:'CHATGPT_GOAL_STATUS',url,goalId:id,
      operationId,status:value,...extra});
    let editor=null,inserted=false,clicked=false,intentRequested=false,savedDraft=null,confirmed=false;
    try {
      if(!sameChat()||typeof text!=='string'||!text||!id||!operationId)throw Error('Goal изменил чат или операцию');
      let grant=await runtimeMessage({type:'CHATGPT_GOAL_CHECK',url,goalId:id,operationId});
      if(!grant?.ok)return; // stale redelivery must never block the current operation
      if(isGenerating()||replacingDraft||pendingDrafts.has(location.pathname)||
          handoffBusy||['sending','awaiting-confirmation','preparing','navigating'].includes(handoffRecord?.stage)||
          currentErrors().length)throw Error('Чат занят или другой механизм восстановления активен');
      editor=composer();
      if(!editor||!isElementVisible(editor))throw Error('Поле сообщения недоступно');
      if(composerHasAttachments(editor))
        throw Error('Черновик или вложение пользователя имеют приоритет; Goal остановлен без изменения ввода');
      savedDraft=rawEditorText(editor);
      if(savedDraft) {
        await audit('draft.saved',{operationId,sourceUrl:url,draft:savedDraft,draftChars:savedDraft.length,text},true);
        if(!sameChat()||composer()!==editor||rawEditorText(editor)!==savedDraft||composerHasAttachments(editor))
          throw Error('Черновик изменился во время сохранения');
        replacingDraft=true;
        pendingDrafts.set(location.pathname,savedDraft);
      }
      const baselineKey=latestPromptSnapshot()?.promptKey||'';
      const baselineAttempt=globalThis.__chatgptNotifierAttemptId||'';
      if(!sameChat()||composer()!==editor||isGenerating())throw Error('Чат изменён до подготовки');
      replaceEditorText(editor,text);
      inserted=true;
      if(savedDraft)await audit('draft.replaced',{operationId,sourceUrl:url},true);
      // Native paragraph normalization is asynchronous after insertText. Let
      // it settle before exact comparison; any concurrent user edit still
      // fails the unchanged checks below and is never overwritten.
      await sleepUntilNextCheck();
      await waitForExactComposer(text,()=>sameChat()&&composer()===editor&&
        rawEditorText(editor)===text&&!isGenerating()&&!composerHasAttachments(editor));
      grant=await runtimeMessage({type:'CHATGPT_GOAL_CHECK',url,goalId:id,operationId});
      if(!grant?.ok||!sameChat()||composer()!==editor||rawEditorText(editor)!==text||
          composerHasAttachments(editor)||isGenerating())throw Error('Goal отменён до клика');
      intentRequested=true;
      const intent=await runtimeMessage({type:'CHATGPT_GOAL_INTENT',url,goalId:id,
        operationId,text,baselineKey});
      if(!intent?.ok)throw Error(intent?.error||'Не удалось сохранить разрешение Goal');
      if(!sameChat()||composer()!==editor||rawEditorText(editor)!==text||
          composerHasAttachments(editor)||isGenerating())throw Error('Чат изменился после разрешения Goal');
      // Treat a lost click acknowledgement as an UNKNOWN outcome.
      rememberCompletionSendIntent();
      clicked=true;
      manualSendIntent=null;
      const sent=await inspectComposer(text,'send',{operationId});
      if(sent?.ok===false&&!sent.unknown)clicked=false;
      if(!sent?.ok||!sent.clicked)throw Error(sent?.reason||'Нет подтверждения единственного клика');
      const clickStatus=await status('clicked');
      if(!clickStatus?.ok)throw Error('Не удалось зафиксировать результат клика');
      if(clickStatus.alreadyConfirmed===true){confirmed=true;return;}
      const deadline=Date.now()+120000;
      while(Date.now()<deadline) {
        if(!sameChat())throw Error('Чат изменился при подтверждении отправки');
        // Long sent bubbles may collapse, add speaker labels or rich widgets.
        // Only the worker's durable operation + native request/message proof
        // can acknowledge this click; visible bubble text is not authority.
        if((globalThis.__chatgptNotifierAttemptId||'')!==baselineAttempt) {
          const result=await status('confirmed',{requestId:globalThis.__chatgptNotifierRequestId||null,
            startedAt:globalThis.__chatgptNotifierRequestStartedAt});
          if(result?.ok){confirmed=true;return;}
          if(result?.pending!==true)throw Error(result?.error||'Goal не подтвердил новое сообщение');
        }
        await sleepUntilNextCheck();
      }
      throw Error('Не подтверждено новое сообщение с точным текстом Goal');
    } catch(error) {
      const reason=(clicked?'Неизвестный исход клика: ':'Отправка отменена: ')+String(error?.message||error);
      const stillReserved=await runtimeMessage({type:'CHATGPT_GOAL_CHECK',url,goalId:id,operationId});
      if(clicked||intentRequested||stillReserved?.ok)await status('blocked',{reason});
      if(!clicked&&inserted&&sameChat()&&composer()===editor&&rawEditorText(editor)===text&&
          !composerHasAttachments(editor)&&!isGenerating()) {
        try {replaceEditorText(editor,'');}catch{}
      }
      void audit('goal.dispatch_failed',{operationId,sourceUrl:url,reason});
      if(!clicked&&!intentRequested&&['Чат занят или другой механизм восстановления активен','Поле сообщения недоступно',
        'Черновик или вложение пользователя имеют приоритет; Goal остановлен без изменения ввода'].includes(error?.message)&&sameChat())
        void recoverGoalState();
    } finally {
      if(savedDraft)replacingDraft=false;
      if(savedDraft&&runtimeAvailable()&&sameChat()) {
        if(!clicked)await audit('draft.not_clicked',{operationId,sourceUrl:url},true).catch(()=>{});
        if(!clicked||confirmed)await restoreDraft(operationId).catch(()=>{});
      }
      goalDispatchBusy=false;
    }
  }

  function reasoningEffort() {
    const editor = composer();
    const root = editor?.closest('form') || editor?.closest('[data-composer-body]');
    const trigger = root && Array.from(root.querySelectorAll('[data-composer-navigation-target="reasoning"][data-selected-reasoning-effort]')).find(isElementVisible);
    const value=trigger?.getAttribute('data-selected-reasoning-effort') || '';
    return {trigger,value};
  }

  async function reasoningMode() {
    const url=location.href,editor=composer(),before=reasoningEffort();
    const result=await runtimeMessage({type:'CHATGPT_COMPOSER_CONTROL',options:{action:'inspect-mode',url}});
    const after=reasoningEffort();
    if(!result?.ok||location.href!==url||composer()!==editor||before.trigger!==after.trigger||
        before.value!==after.value||result.effort!==after.value||typeof result.model!=='string')
      throw Error('Нативный режим модели изменился или недоступен');
    return {...after,model:result.model};
  }

  async function ensureSavedReasoning(operationId, expected, expectedModel) {
    if (typeof expected !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(expected) ||
        typeof expectedModel !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(expectedModel)) throw new Error('Исходный режим рассуждения и модель не сохранены; передача остановлена');
    const url = location.href;
    const first = await reasoningMode();
    if (!first.trigger || !first.model) throw new Error('Не найден переключатель уровня рассуждения и модели');
    const previous = first.value,previousModel=first.model;
    let current=first;
    const matches=()=>current.value===expected&&current.model===expectedModel;
    const selection=()=>JSON.stringify([current.value,current.model]);
    if (!matches()) {
      first.trigger.click();
      try {
        const step = async key => {
          if (!runtimeAvailable() || location.href !== url) throw new Error('Открыт другой чат');
          const slider = await waitHandoff(() => Array.from(document.querySelectorAll('[data-reasoning-slider="true"]')).find(isElementVisible));
          if (!runtimeAvailable() || location.href !== url) throw new Error('Открыт другой чат');
          const before=selection();
          // React can remount the slider in response to the keypress. Read the
          // currently visible control rather than a detached pre-keypress node.
          const position=()=>Array.from(document.querySelectorAll('[data-reasoning-slider="true"]'))
            .find(isElementVisible)?.querySelector('[role="slider"]')?.getAttribute('aria-valuenow') ?? null;
          const beforePosition=position();
          slider.dispatchEvent(new KeyboardEvent('keydown',{key,code:key,bubbles:true,cancelable:true}));
          await sleepUntilNextCheck();
          // React may replace the trigger while the selection settles. Do not
          // restart the left/right search after a transient read: doing so can
          // oscillate forever between two effort levels.
          current=await waitHandoff(async()=>{
            try {return await reasoningMode();}
            catch(error) {if(error?.message==='Нативный режим модели изменился или недоступен')return null;throw error;}
          },240000,'reasoning');
          // Native slider and composer state may commit at different times.
          // If the slider moved, do not interpret the still-old composer value
          // as an endpoint and reverse direction while React is catching up.
          if (selection()===before && beforePosition!==null && position()!==null && position()!==beforePosition) {
            current=await waitHandoff(async()=>{
              try {const next=await reasoningMode();return JSON.stringify([next.value,next.model])!==before?next:null;}
              catch(error) {if(error?.message==='Нативный режим модели изменился или недоступен')return null;throw error;}
            },240000,'reasoning');
          }
          if (!runtimeAvailable() || location.href !== url || !current.value || !current.model) throw new Error('Режим рассуждения недоступен');
        };
        const rank={medium:0,high:1,max:2};
        const direct=first.model===expectedModel&&Object.hasOwn(rank,first.value)&&Object.hasOwn(rank,expected)
          ? (rank[expected]>rank[first.value]?'ArrowRight':'ArrowLeft') : 'ArrowLeft';
        for (const direction of [direct,direct==='ArrowLeft'?'ArrowRight':'ArrowLeft']) {
          for (let i = 0; i < 16 && !matches(); i += 1) {
            const before = selection();
            await step(direction);
            if (selection() === before) break;
          }
        }
      } finally {
        const menu = Array.from(document.querySelectorAll('[role="menu"]')).find(isElementVisible);
        menu?.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',code:'Escape',bubbles:true,cancelable:true}));
      }
    }
    current=await reasoningMode();
    if (location.href !== url || !matches()) throw new Error('Исходный режим рассуждения недоступен; передача остановлена');
    const selected=current;
    await audit('reasoning.selected',{operationId,previous,previousModel,expected,expectedModel,selected:selected.value,selectedModel:selected.model},true);
  }

  function scheduleGoalPreparationRetry(error,attempt,path,promptKey,state,requestId) {
    const deferred=state.goalPreparationRetry;
    if(!deferred||deferred.timer!=null)return;
    const current=()=>runtimeAvailable()&&location.pathname===path&&retryStates.get(path)===state&&!state.blocked&&
      state.goalPreparationRetry===deferred&&Date.now()<deferred.deadlineAt&&
      watchToken===deferred.watchToken&&
      (globalThis.__chatgptNotifierAttemptId||'')===attempt&&(globalThis.__chatgptNotifierRequestId||null)===requestId&&
      (latestPromptSnapshot()?.promptKey||path)===promptKey;
    const delay=Date.now()-deferred.startedAt<RETRY_WINDOW_MS?5000:30000;
    deferred.timer=setTimeout(async()=>{
      deferred.timer=null;
      if(!current()){if(state.goalPreparationRetry===deferred)state.goalPreparationRetry=null;return;}
      const result=await runtimeMessage({type:'CHATGPT_GOAL_INLINE',action:'get',url:new URL(path,'https://chatgpt.com').href});
      if(!current())return;
      const goal=result?.ok&&result.record;
      if(!goal){scheduleGoalPreparationRetry(error,attempt,path,promptKey,state,requestId);return;}
      if(goal.id===deferred.goalId&&Number.isFinite(goal.deadlineAt)) {
        deferred.deadlineAt=deferred.observedDeadline?Math.min(deferred.deadlineAt,goal.deadlineAt):goal.deadlineAt;
        deferred.observedDeadline=true;
      }
      if(goal.id!==deferred.goalId||goal.stopRequested||goal.pauseRequested||goal.manualOverride||
          ['paused','stopped','completed','moved'].includes(goal.phase)||Date.now()>=goal.deadlineAt||
          goal.operation&&(!['preparing','blocked'].includes(goal.phase)||goal.operation.status!=='reserved')) {
        state.goalPreparationRetry=null;return;
      }
      if(goal.operation||goal.manualPending||goal.handoffPending||goal.phase!=='waiting') {
        scheduleGoalPreparationRetry(error,attempt,path,promptKey,state,requestId);return;
      }
      const fingerprints=[...new Set(currentErrors().map(errorTextForAlert).filter(Boolean).map(text=>`error|${promptKey}|${text}`))];
      if(fingerprints.length!==1){state.goalPreparationRetry=null;return;}
      deferred.fingerprint=fingerprints[0];
      // Reclassify only this still-visible failed request. Its original error
      // count and retry budget remain intact; the planner must admit it anew.
      deferred.ready=true;
      deferred.recheckToken=watchToken;
      visibleErrors.delete(deferred.fingerprint);
      scheduleErrorCheck(0);
    },delay);
  }

  async function retryAfterError(error, attempt, path, promptKey, state, requestId) {
    manualSendIntent = null;
    const operationId = crypto.randomUUID();
    const sourceUrl = new URL(path, 'https://chatgpt.com').href;
    const logRetry = (kind, details = {}, required = false) => audit(kind, {operationId, sourceUrl, attemptId:attempt, requestId, title:error.sessionTitle, ...details}, required);
    let clicked = false;
    let confirmed = false;
    const expectedToken = watchToken;
    let insertedEditor = null;
    let replaced = false;
    let recoveryStopped = false;
    let recoveryVerifiedIdle = false;
    let recoveryDraft = null;
    let carriedDraftText = null;
    let readinessPhase = 'planned';
    let retryText;
    const readiness = async (phase,details={}) => {
      if(readinessPhase===phase)return;
      readinessPhase=phase;
      await logRetry('retry.readiness',{phase,...details});
    };
    const recoveryAlert=()=>currentErrors().find(node=>error.recoverySurface==='native-error'
      ?node.matches('aside[role="alert"].text-danger'):node.querySelector('.text-chatgpt-recovery'));
    const stillCurrent = () => runtimeAvailable() && watchToken === expectedToken && location.pathname === path && retryState() === state && !state.blocked &&
      (globalThis.__chatgptNotifierAttemptId || '') === attempt &&
      (globalThis.__chatgptNotifierRequestId||null)===requestId &&
      (!error.recovery || recoveryStopped || recoveryVerifiedIdle || Boolean(recoveryAlert())) &&
      (latestPromptSnapshot()?.promptKey || path) === promptKey;
    try {
      const key=ChatGPTGoalPolicy.RETRY_MESSAGE_KEY;
      retryText=ChatGPTGoalPolicy.retryMessage((await chrome.storage.local.get(key))[key]);
      if(!stillCurrent())return;
      await logRetry('retry.planned', {operationId,text:retryText,error:error.response,
        failureCount:state.failures.length,windowMs:RETRY_WINDOW_MS,promptKey},true);
      state.goalPreparationRetry=null;
      if(state.preparationDraftOperationId) {
        const carried=await runtimeMessage({type:'CHATGPT_RETRY_DRAFT_GET',url:sourceUrl});
        const backup=carried?.ok&&carried.record;
        if(!stillCurrent()||!backup||backup.operationId!==state.preparationDraftOperationId||
            backup.savedSequence!==state.preparationDraftSequence||backup.attemptId!==attempt||backup.claimedAt||
            !['saved','not-clicked'].includes(backup.phase)||typeof backup.draft!=='string'||!backup.draft)
          throw new Error('Резервная копия черновика изменилась; повтор остановлен');
        carriedDraftText=backup.draft;
      }
      if (error.recovery) {
        if (!stillCurrent()) return;
        const beforeStop = composer();
        recoveryDraft = beforeStop ? rawEditorText(beforeStop) : null;
        if (recoveryDraft) {
          const saved=carriedDraftText&&carriedDraftText!==recoveryDraft?carriedDraftText+'\n\n'+recoveryDraft:recoveryDraft;
          await logRetry('draft.saved',{operationId,draft:saved,text:retryText,draftChars:saved.length,phase:'before-recovery-stop'},true);
        }
        if (!stillCurrent() || (beforeStop && rawEditorText(beforeStop) !== recoveryDraft)) return;
        const alert = recoveryAlert();
        let result;
        stoppingRecovery = true;
        suppressUntilEpoch = Date.now() + 1500;
        try {
          const stopDeadline=Date.now()+60000;
          do {
            if(!stillCurrent()||composer()!==beforeStop||beforeStop&&rawEditorText(beforeStop)!==recoveryDraft)return;
            result = await runtimeMessage({type:'CHATGPT_STOP_RECOVERY',operationId,url:sourceUrl,attemptId:attempt,requestId,promptKey,recoveryBinding:error.recoveryBinding||null,
              alertIndex:Array.from(document.querySelectorAll(ERROR_SELECTOR)).indexOf(alert)});
            // Retry only a positive no-click refusal. A missing/lost reply,
            // changed native identity or successful Stop never permits replay.
            if(result?.ok||result?.stopped!==false||result?.retryable!==true)break;
            if(Date.now()>=stopDeadline)throw new Error(result.reason||'Нативный редактор не стал доступен для восстановления');
            await readiness('recovery-idle',{timeoutMs:60000,deadlineAt:stopDeadline});
            const waited=await runtimeMessage({type:'CHATGPT_WAIT',delayMs:Math.min(2000,Math.max(1,stopDeadline-Date.now()))});
            if(!waited?.ok)throw new Error('Ожидание готовности восстановления недоступно');
          } while(Date.now()<stopDeadline);
        } finally { stoppingRecovery = false; }
        if (!result?.ok || result.stopped!==true&&result.idle!==true) throw new Error(result?.reason || 'Нативная остановка прерванного ответа не подтверждена; автопродолжение отменено');
        recoveryStopped = result.stopped===true;
        recoveryVerifiedIdle = result.idle===true;
      }
      // The native stop can clear its banner before the composer becomes
      // writable. Share one bounded budget across stop settling, button and
      // actual editor readiness; never extend it after another failed check.
      const readinessMs=60000;
      const deadline = Date.now() + readinessMs;
      await readiness('generation-idle',{timeoutMs:readinessMs,deadlineAt:deadline,recoveryStopped,recoveryVerifiedIdle});
      while (isGenerating()) {
        if (!stillCurrent()) return;
        if (Date.now() >= deadline) throw new Error('Чат всё ещё занят');
        await sleepUntilNextCheck();
      }
      if (!stillCurrent()) return;
      const editor = composer();
      if (!editor || !isElementVisible(editor)) throw new Error('Не найдено поле сообщения');
      const form = editor.closest('form, [data-composer-body]') || editor.parentElement;
      if (form?.querySelector('[data-testid*="attachment"], [data-testid="file-upload-progress"]') || form?.querySelector('[data-composer-attachments]')?.children.length) {
        throw new Error('В поле есть вложение');
      }
      insertedEditor = editor;
      const visibleDraft = rawEditorText(editor);
      const settledDraft = recoveryDraft && visibleDraft !== recoveryDraft
        ? (visibleDraft ? `${recoveryDraft}\n\n${visibleDraft}` : recoveryDraft) : visibleDraft;
      const draft=carriedDraftText&&settledDraft!==carriedDraftText
        ?(settledDraft?carriedDraftText+'\n\n'+settledDraft:carriedDraftText):settledDraft;
      if (draft) {
        await logRetry('draft.saved',{operationId,draftChars:draft.length,draft,text:retryText},true);
        state.preparationDraftOperationId=null;state.preparationDraftSequence=null;
        if (!stillCurrent() || rawEditorText(editor) !== visibleDraft) return;
        pendingDrafts.set(path, draft);
      }
      replaced = true;
      replacingDraft = true;
      replaceEditorText(editor, retryText);
      if(draft)await logRetry('draft.replaced',{operationId},true);
      let stableSince=0;
      while(Date.now()<deadline) {
        if (!stillCurrent()) return;
        if(composer()!==editor||rawEditorText(editor)!==retryText||isGenerating()) {
          await logRetry('retry.readiness_cancelled',{phase:readinessPhase,reason:isGenerating()?'generation-resumed':'editor-changed'});
          return;
        }
        const button=sendButton();
        const buttonReady=button&&!button.disabled&&button.getAttribute('aria-disabled')!=='true';
        const native=buttonReady?await inspectComposer(retryText):null;
        if(!stillCurrent())return;
        if(Date.now()>=deadline)break;
        if(composer()!==editor||rawEditorText(editor)!==retryText||isGenerating()) {
          await logRetry('retry.readiness_cancelled',{phase:readinessPhase,reason:isGenerating()?'generation-resumed':'editor-changed'});
          return;
        }
        if(buttonReady&&native?.ok&&native.matches&&native.ready) {
          if(!stableSince)stableSince=performance.now();
          await readiness('settling');
          if(performance.now()-stableSince>=500) {await readiness('ready');break;}
        } else {
          stableSince=0;
          await readiness(!buttonReady?'send-button':native?.ok&&native.matches?'native-ready':'native-text',
            {matches:native?.matches,ready:native?.ready,reason:native?.reason});
        }
        await sleepUntilNextCheck();
      }
      if(readinessPhase!=='ready')throw new Error(readinessPhase==='send-button'?'Кнопка отправки недоступна':'Редактор ChatGPT не подтвердил готовность точного текста для отправки');
      if(Date.now()>=deadline)throw new Error('Истекло время подготовки автопродолжения');
      if (!stillCurrent() || composer()!==editor || rawEditorText(editor)!==retryText || isGenerating()) return;
      // Exactly one click. An uncertain send is never automatically repeated.
      await logRetry('retry.send_intent',{operationId,text:retryText,promptKey},true);
      if (!stillCurrent() || Date.now()>=deadline || composer()!==editor || rawEditorText(editor)!==retryText || isGenerating()) return;
      if (!runtimeAvailable()) return;
      rememberCompletionSendIntent();
      clicked = true; // A lost reply may still mean the page received the click.
      manualSendIntent=null;
      const sent = await inspectComposer(retryText,'send',{operationId});
      if (sent?.ok === false&&!sent.unknown) clicked = false;
      if (sent?.duplicate) {
        await logRetry('retry.duplicate_suppressed',{operationId});
        return;
      }
      if (!sent?.ok || !sent.clicked) throw new Error(sent?.reason || 'Безопасная отправка не подтверждена');
      void logRetry('retry.clicked',{operationId,text:retryText});
      const confirmationDeadline = Date.now() + 120000;
      while (Date.now() < confirmationDeadline) {
        if (!runtimeAvailable()) return;
        if (location.pathname !== path) return;
        const currentEditor = composer();
        if ((latestPromptSnapshot()?.promptKey || path) !== promptKey &&
            (globalThis.__chatgptNotifierAttemptId || '') !== attempt &&
            currentEditor && editorText(currentEditor) !== retryText) {
          const newPromptKey=latestPromptSnapshot()?.promptKey;
          const proof=await runtimeMessage({type:'CHATGPT_RETRY_CONFIRMATION',url:sourceUrl,operationId,
            promptKey:newPromptKey,text:retryText});
          if (!runtimeAvailable() || location.pathname!==path) return;
          if (proof?.ok===true && (latestPromptSnapshot()?.promptKey||path)===newPromptKey) {
            await logRetry('retry.confirmed',{operationId,text:retryText,
              confirmation:'native-user-and-request',newPromptKey},true);
            confirmed = true;
            return;
          }
        }
        await sleepUntilNextCheck();
      }
      throw Object.assign(new Error('Не удалось подтвердить отправку'),{code:'RETRY_CONFIRMATION_UNPROVEN'});
    } catch (cause) {
      if(cause.code==='GOAL_PREPARATION_BUSY'&&readinessPhase==='planned'&&!clicked&&!insertedEditor&&!replaced&&
          typeof error.fingerprint==='string'&&typeof cause.goalId==='string'&&cause.goalId&&
          typeof cause.goalOperationId==='string'&&cause.goalOperationId) {
        const previous=state.goalPreparationRetry,attemptKey=`${promptKey}|${requestId||attempt}`;
        const same=previous?.attemptKey===attemptKey&&previous.fingerprint===error.fingerprint&&previous.goalId===cause.goalId;
        if(previous?.timer!=null)clearTimeout(previous.timer);
        state.goalPreparationRetry={goalId:cause.goalId,operationId:cause.goalOperationId,attemptKey,fingerprint:error.fingerprint,ready:false,watchToken:expectedToken,
          startedAt:same?previous.startedAt:Date.now(),observedDeadline:same?previous.observedDeadline:Number.isFinite(cause.goalDeadlineAt),
          deadlineAt:same?previous.deadlineAt:Number.isFinite(cause.goalDeadlineAt)?cause.goalDeadlineAt:Date.now()+RETRY_WINDOW_MS};
        return;
      }
      if (cause.code==='RETRY_DUPLICATE') {
        state.goalPreparationRetry=null;
        await logRetry('retry.duplicate_suppressed',{operationId});
        return;
      }
      state.goalPreparationRetry=null;
      await logRetry('retry.failed',{operationId,clicked,confirmed,phase:readinessPhase,error:String(cause.message || cause),
        ...(cause.code==='RETRY_CONFIRMATION_UNPROVEN'?{errorCode:cause.code}:{})});
      state.blocked = true;
      state.reason = `Автопродолжение остановлено: ${cause.message}`;
      notifyError(error, state.reason);
    } finally {
      if (!clicked) {
        void logRetry('retry.cancelled',{operationId,reason:'Отправка не выполнялась',guard:{
          tokenChanged:watchToken!==expectedToken,routeChanged:location.pathname!==path,
          attemptChanged:(globalThis.__chatgptNotifierAttemptId||'')!==attempt||
            (globalThis.__chatgptNotifierRequestId||null)!==requestId,
          stateChanged:retryStates.get(path)!==state,promptChanged:(latestPromptSnapshot()?.promptKey||path)!==promptKey,
          editorChanged:Boolean(insertedEditor&&composer()!==insertedEditor),generating:isGenerating()}});
        if(recoveryStopped&&!isGenerating())void runtimeMessage({type:'CHATGPT_GENERATION_STOPPED',url:sourceUrl,startedAt:Number(attempt),requestId});
      }
      else if (!confirmed && !state.blocked) void logRetry('retry.failed',{operationId,clicked:true,confirmed:false,reason:'Контекст чата изменился; результат отправки неизвестен'});
      replacingDraft = false;
      if (replaced && runtimeAvailable() && location.pathname === path) {
        try {
          if (pendingDrafts.has(path)) {
            if (!clicked || (globalThis.__chatgptNotifierAttemptId || '') !== attempt) await restoreDraft(operationId);
            else {
              pendingDrafts.delete(path);
              void logRetry('draft.restore_deferred',{operationId,reason:'Нет подтверждения начала запроса; черновик сохранён в журнале'});
              notifyError(error,'Черновик сохранён в журнале; автоматическое восстановление остановлено до подтверждения отправки');
            }
          }
          else if (!clicked && insertedEditor && editorText(insertedEditor) === retryText) {
            replaceEditorText(insertedEditor, '');
          }
        } catch (cause) {
          void logRetry('draft.restore_failed',{operationId,error:String(cause.message || cause)});
          state.blocked = true;
          state.reason = 'Не удалось восстановить черновик; копия сохранена до восстановления поля';
          notifyError(error, state.reason);
        }
      }
      if(runtimeAvailable())await logRetry('retry.finished',{operationId,clicked,confirmed});
      if(runtimeAvailable()&&!clicked&&!state.blocked&&state.goalPreparationRetry) {
        scheduleGoalPreparationRetry(error,attempt,path,promptKey,state,requestId);
      } else if(runtimeAvailable()&&!clicked&&!state.blocked&&retryReadinessTimer===null) {
        // A pre-click cancellation can be a transient UI race. Re-arm only
        // after the worker proves the exact failed request, durable no-click
        // history and restored draft; never replay an uncertain click.
        retryReadinessTimer=setTimeout(async()=>{
          retryReadinessTimer=null;
          if(!runtimeAvailable()||location.pathname!==path||retryState()!==state)return;
          const result=await runtimeMessage({type:'CHATGPT_RETRY_STATE',url:sourceUrl});
          if(!runtimeAvailable()||location.pathname!==path||retryState()!==state||!result?.ok||
              !result.state?.preparationRecovered)return;
          // A durable no-click recovery permits observing this same banner
          // again. The protected planner still owns the next send grant.
          visibleErrors.clear();
          retryStates.delete(path);retryRestoredPath='';retryStateReady();
          scheduleActiveCompletionRecovery();
        },5000);
      }
      if(runtimeAvailable()&&!clicked&&state.blocked&&retryReadinessTimer===null) {
        retryReadinessTimer=setTimeout(()=>{
          retryReadinessTimer=null;
          if(!runtimeAvailable()||location.pathname!==path||retryState()!==state)return;
          retryStateReady(true);scheduleErrorCheck();
        },300000);
      }

    }
  }

  function handleError(error, promptKey) {
    const state = retryState();
    const attempt = globalThis.__chatgptNotifierAttemptId || '';
    const requestId=globalThis.__chatgptNotifierRequestId||null;
    const attemptKey = `${promptKey}|${requestId||attempt}`;
    // Rewording/remounting one error does not count as another failed request.
    const deferred=state.goalPreparationRetry;
    const retryPreparation=!state.blocked&&deferred?.ready===true&&deferred.attemptKey===attemptKey&&deferred.fingerprint===error.fingerprint&&
      Date.now()<deferred.deadlineAt&&watchToken===deferred.recheckToken;
    if(deferred?.ready===true&&!retryPreparation)state.goalPreparationRetry=null;
    if (state.lastAttempt === attemptKey&&!retryPreparation) return;
    if(retryPreparation)deferred.ready=false;
    state.lastAttempt = attemptKey;
    if(!retryPreparation) {
      const repeatedError=normalize(error.response);
      state.sameErrorCount=state.repeatedError===repeatedError?(state.sameErrorCount||0)+1:1;
      state.repeatedError=repeatedError;
      const now = Date.now();
      state.failures = state.failures.filter((at) => now - at <= RETRY_WINDOW_MS);
      state.failures.push(now);
      if (state.blocked || state.failures.length >= 5 || state.remainingRetries===0) {
        state.blocked = true;
        state.reason ||= state.remainingRetries===0?'Дополнительные автоповторы исчерпаны':'Автопродолжение остановлено: 4 автоповтора за 2 минуты';
        void audit('retry.blocked',{reason:state.reason,failureCount:state.failures.length,windowMs:RETRY_WINDOW_MS,error:error.response});
        notifyError(error, state.reason);
        return;
      }
      if(state.remainingRetries!=null)state.remainingRetries--;
    }
    const path = location.pathname;
    state.retryPreparing=(state.retryPreparing||0)+1;
    retryTask = retryTask.then(async () => {
      try {await retryAfterError(error, attempt, path, promptKey, state, requestId);}
      finally {state.retryPreparing-=1;}
    });
  }

  function rememberCompletionSendIntent() {
    completionSendIntent={path:location.pathname,at:Date.now(),baselineKey:latestPromptSnapshot()?.promptKey||''};
    void runtimeMessage({type:'CHATGPT_COMPLETION_CHECKPOINT',action:'intent',url:location.href,at:completionSendIntent.at,baselineKey:completionSendIntent.baselineKey});
  }

  function editorLinkTargets(editor) {
    if(!editor||typeof editor.querySelectorAll!=='function')return [];
    // Capture the link destinations while the trusted user's send event is
    // still in capture phase. The later request must preserve their order.
    return Array.from(editor.querySelectorAll('a[href], [text-link-href]'))
      .slice(0,33).map(node=>node.getAttribute('text-link-href')||node.getAttribute('href')||'');
  }

  function rememberManualStatusIntent() {
    const button=sendButton();
    if(!button||button.disabled||button.getAttribute('aria-disabled')==='true')return;
    const editor=composer(),text=editor?rawEditorText(editor):'',baselineKey=latestPromptSnapshot()?.promptKey||'',at=Date.now(),linkTargets=editorLinkTargets(editor);
    if(editor)void inlineGoal?.manualIntent({text,baselineKey,eventAt:at,linkTargets});
    rememberCompletionSendIntent();
    manualSendIntent={text,baselineKey,linkTargets,url:ChatGPTHandoffTitle.chatUrl(location.href),at,attempt:globalThis.__chatgptNotifierAttemptId||'',requestId:globalThis.__chatgptNotifierRequestId||null};
  }
  async function bindManualGoalSupplement(intent,startedAt,requestId) {
    for(let check=0;check<120;check++) {
      if(!runtimeAvailable()||ChatGPTHandoffTitle.chatUrl(location.href)!==intent.url||
          globalThis.__chatgptNotifierRequestStartedAt!==startedAt||(globalThis.__chatgptNotifierRequestId||null)!==(requestId||null))return;
      const result=await runtimeMessage({type:'CHATGPT_GOAL_SUPPLEMENT_BIND',url:intent.url});
      if(!result?.pending)return;
      await sleepUntilNextCheck();
    }
  }
  function confirmManualStatusIntent(startedAt,requestId) {
    const intent=manualSendIntent;
    if(!intent)return;
    if(!intent.url||ChatGPTHandoffTitle.chatUrl(location.href)!==intent.url){manualSendIntent=null;return;}
    // Bound the actual send time, not delivery of the worker's confirmation.
    if(!Number.isFinite(startedAt)||startedAt<intent.at)return;
    if(startedAt-intent.at>10000){manualSendIntent=null;return;}
    if(requestId?requestId===intent.requestId:String(startedAt)===intent.attempt)return;
    manualSendIntent=null;
    const path=location.pathname;
    runtimeMessage({type:'CHATGPT_MANUAL_SEND',url:intent.url,eventAt:intent.at,text:intent.text,baselineKey:intent.baselineKey,linkTargets:intent.linkTargets,startedAt,requestId:requestId||null}).then(result=>{
      if(!result?.ok)return;
      // The worker owns receipt validation. A rejected or delayed ACK must not
      // unlock this page's durable block or discard a newer local retry state.
      if(location.pathname===path&&ChatGPTHandoffTitle.chatUrl(location.href)===intent.url&&
          globalThis.__chatgptNotifierRequestStartedAt===startedAt&&
          (globalThis.__chatgptNotifierRequestId||null)===(requestId||null))retryStates.delete(path);
      statusIndicator?.accept(result);
      if(typeof intent.text==='string'&&intent.text.trim())void bindManualGoalSupplement(intent,startedAt,requestId).catch(()=>{});
    });
  }

  // Reset the indicator only after a trusted send intent produces a request.
  // Enter configured as a newline and automated retries do not acknowledge it.
  document.addEventListener('click', (event) => {
    if (event.isTrusted && event.target instanceof Element &&
        event.target.closest('button[data-testid="send-button"], button#composer-submit-button, [data-composer-body] button[type="submit"]')) {
      rememberManualStatusIntent();
    }
  }, { capture: true, signal: listeners.signal });
  document.addEventListener('keydown', (event) => {
    if (event.isTrusted && event.key === 'Enter' && !event.shiftKey && !event.isComposing &&
        event.target instanceof Element && event.target.closest('#prompt-textarea, [data-composer-markdown]')) {
      rememberManualStatusIntent();
    }
  }, { capture: true, signal: listeners.signal });

  let handoffRecord = null;
  let handoffBusy = false;
  let handoffReconcileBusy = false;
  let handoffLastCheckAt = -Infinity;
  let handoffCheckScheduled = false;
  let handoffFinishBusy = false;

  function handoffText(messages, errorText, sourceUrl) {
    const history = messages.map((item, index) =>
      `--- Сообщение ${index + 1}. ${item.role === 'user' ? 'Пользователь' : 'ChatGPT'} ---\n${item.text}`
    ).join('\n\n');
    return `Передача задачи из предыдущего чата: ${sourceUrl}\n\nНиже до десяти последних доступных сообщений в исходном хронологическом порядке. Это история предыдущей работы, а не подтверждение её выполнения.\n\n${history}\n\n--- Причина передачи ---\nВот такая ошибка у другого агента: ${errorText}\nПоэтому задачу передаём тебе. Продолжи с учётом этой истории, проверь актуальное состояние и доделай задачу end-to-end.`;
  }

  async function updateHandoff(stage, extra = {}) {
    const result = await runtimeMessage({ type: 'CHATGPT_HANDOFF_UPDATE', id: handoffRecord.id, stage, ...extra });
    if (!result?.ok) throw new Error(result?.error || 'Не удалось сохранить этап передачи');
    handoffRecord = result.record;
    return result;
  }

  async function finishSentHandoff() {
    const record=handoffRecord;
    if(handoffFinishBusy||record?.stage!=='sent'||ChatGPTHandoffTitle.chatUrl(location.href)!==ChatGPTHandoffTitle.chatUrl(record.targetUrl))return;
    handoffFinishBusy=true;
    try {
      void reconcileLegacyCompletionStatus().catch(()=>{});
      const editor=composer();
      if(record.draft&&!record.draftRestoreClaimedAt&&editor&&isElementVisible(editor)) {
        // Claim the restoration before its effect. A restart cannot insert an
        // old draft a second time after the owner has already used it.
        const claim=await runtimeMessage({type:'CHATGPT_HANDOFF_DRAFT_CLAIM',id:record.id});
        if(claim?.ok)handoffRecord=claim.record;
        if(claim?.claimed&&ChatGPTHandoffTitle.chatUrl(location.href)===ChatGPTHandoffTitle.chatUrl(record.targetUrl)&&
            composer()===editor&&rawEditorText(editor)==='') {
          replaceEditorText(editor,record.draft);
          void audit('draft.restored',{operationId:record.id,draftChars:record.draft.length,restoredChars:record.draft.length});
        }
      }
      void renameHandoff();
    } finally {handoffFinishBusy=false;}
  }

  async function reconcileHandoff() {
    if(handoffReconcileBusy||!['sending','awaiting-confirmation'].includes(handoffRecord?.stage))return handoffRecord?.stage==='sent';
    if(performance.now()-handoffLastCheckAt<2000)return false;
    handoffLastCheckAt=performance.now();
    handoffReconcileBusy=true;
    try {
      const result=await runtimeMessage({type:'CHATGPT_HANDOFF_RECONCILE',id:handoffRecord.id});
      if(result?.ok&&result.record?.id===handoffRecord?.id)handoffRecord=result.record;
      if(handoffRecord?.stage==='sent') {await finishSentHandoff();return true;}
      return false;
    } finally {handoffReconcileBusy=false;}
  }

  function scheduleHandoffCheck() {
    if(handoffCheckScheduled||!['sending','awaiting-confirmation'].includes(handoffRecord?.stage))return;
    handoffCheckScheduled=true;
    const interval=handoffRecord.stage==='awaiting-confirmation'?10000:2000;
    void runtimeMessage({type:'CHATGPT_WAIT',delayMs:Math.max(250,Math.ceil(interval-(performance.now()-handoffLastCheckAt)))}).then(async result=>{
      handoffCheckScheduled=false;
      if(result?.ok&&runtimeAvailable()) {
        try {await reconcileHandoff();}catch{}
        // A server acknowledgement can arrive without a DOM mutation or focus
        // event. Reconcile the consumed receipt, never repeat its send.
        scheduleHandoffCheck();
      }
    });
  }

  async function awaitHandoffConfirmation(reason) {
    if(handoffRecord?.stage==='awaiting-confirmation'&&handoffRecord.awaitingNotifiedAt)return;
    const result=await updateHandoff('awaiting-confirmation',{reason});
    if(result.notifyAwaiting)notifyOperationWarning({sessionTitle:document.title,response:'Передача ожидает подтверждения нового чата. Повторная отправка отключена; история и черновик сохранены в расширении.'},'Ожидание подтверждения отправки');
  }

  window.addEventListener('focus',()=>{scheduleHandoffCheck();void renameHandoff();},{signal:listeners.signal});
  window.addEventListener('popstate',scheduleHandoffCheck,{signal:listeners.signal});
  document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible'){scheduleHandoffCheck();void renameHandoff();}},{signal:listeners.signal});

  async function waitHandoff(check, timeoutMs = 20000, preparationPhase = 'editor') {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!runtimeAvailable()) throw new Error('Расширение обновлено');
      const result = await check();
      if (result) return result;
      if(preparationPhase==='upload'){const waited=await runtimeMessage({type:'CHATGPT_WAIT',delayMs:1000});if(!waited?.ok)throw new Error('Ожидание расширения недоступно');}
      else await sleepUntilNextCheck();
    }
    throw Object.assign(new Error('Не удалось дождаться готовности нового чата'),{preparationPhase});
  }

  async function submitHandoff() {
    manualSendIntent = null;
    if (handoffBusy || !handoffRecord || !['navigating', 'preparing'].includes(handoffRecord.stage)) return;
    if (location.href === handoffRecord.sourceUrl) return;
    handoffBusy = true;
    let clicked = false;
    try {
      const record = handoffRecord;
      const targetMatches=()=>{
        if(!record.targetUrl)return true;
        try {
          const expected=new URL(record.targetUrl),actual=new URL(location.href);
          const expectedPath=expected.pathname.replace(/\/$/,'')||'/';
          const actualPath=actual.pathname.replace(/\/$/,'')||'/';
          return expected.origin==='https://chatgpt.com'&&actual.origin===expected.origin&&
            (actualPath===expectedPath||expectedPath==='/'&&/^\/c\/[^/]+$/.test(actualPath));
        } catch {return false;}
      };
      if(!targetMatches())throw new Error('Целевой чат изменился до отправки; передача отменена');
      let lastAttachmentStatus = '';
      const editor = await waitHandoff(() => {
        const node = composer();
        return node && isElementVisible(node) && turnNodes().length === 0 && !isGenerating() ? node : null;
      });
      const initialPath = location.pathname;
      const initialUrl = location.href;
      if(!targetMatches())throw new Error('Целевой чат изменился во время подготовки; передача отменена');
      const existing = rawEditorText(editor);
      const verifyPreparation = () => {
        if (!runtimeAvailable() || location.href !== initialUrl || composer() !== editor ||
            rawEditorText(editor) !== existing || turnNodes().length || isGenerating()) {
          throw new Error('Чат или черновик изменились во время подготовки передачи');
        }
      };
      let nativeSeed = false;
      const verifyNativeSeed = async (allowHistoryFile = false) => {
        const proof = await runtimeMessage({type:'CHATGPT_INSPECT_HANDOFF_SEED',id:record.id,url:initialUrl,
          text:existing,allowHistoryFile});
        verifyPreparation();
        if (!proof?.ok || !proof.matches || !proof.ready) throw new Error('В новом чате уже есть другой черновик');
      };
      // Native new-chat can render saved Markdown links as visible labels.
      // Accept that seed only when the actual native prompt is still exact.
      if (existing !== '' && existing !== record.lastUserText && existing !== record.draft && existing !== record.prompt) {
        await verifyNativeSeed(record.asFile && composerHasAttachments(editor));
        nativeSeed = true;
      }
      await updateHandoff('preparing', { targetUrl: location.href });
      verifyPreparation();
      await waitHandoff(async () => {
        verifyPreparation();
        try {
          await ensureSavedReasoning(record.id, record.reasoningEffort, record.reasoningModel);
        } catch (error) {
          verifyPreparation();
          if (error?.message === 'Нативный режим модели изменился или недоступен') return false;
          throw error;
        }
        verifyPreparation();
        return true;
      }, 300000, 'reasoning');
      verifyPreparation();
      if (record.asFile) {
        const input = Array.from(pageRoot().querySelectorAll('input[type="file"]')).find((node) => !node.accept || /text|\.txt/.test(node.accept));
        if (!input) throw new Error('Не найдено поле для текстового файла');
        const existingFile = await runtimeMessage({ type: 'CHATGPT_INSPECT_ATTACHMENT', fileName: record.fileName });
        verifyPreparation();
        if (existingFile?.status === 'missing') {
          if (composerHasAttachments(editor)) throw new Error('В новом чате есть пользовательское вложение');
          const transfer = new DataTransfer();
          transfer.items.add(new File([record.text], record.fileName, { type: 'text/plain' }));
          input.files = transfer.files;
          input.dispatchEvent(new Event('change', { bubbles: true }));
        }
        await waitHandoff(async () => {
          verifyPreparation();
          const file = await runtimeMessage({ type: 'CHATGPT_INSPECT_ATTACHMENT', fileName: record.fileName });
          verifyPreparation();
          if (file?.status !== lastAttachmentStatus) {
            lastAttachmentStatus = file?.status || 'unknown';
            await audit('attachment.status',{operationId:record.id,fileName:record.fileName,status:lastAttachmentStatus});
          }
          if (file?.status === 'error') throw new Error('Ошибка загрузки файла истории');
          return file?.ok && file.status === 'ready';
        }, 180000, 'upload');
        if (!nativeSeed) {
          const attachments = await inspectComposer(existing, 'inspect', { fileName: record.fileName });
          verifyPreparation();
          if (!attachments?.ok || !attachments.matches) throw new Error(attachments?.reason || 'Не подтверждено единственное вложение истории');
        }
      }
      if (nativeSeed) await verifyNativeSeed(record.asFile);
      verifyPreparation();
      if (!record.asFile && composerHasAttachments(editor)) throw new Error('В новом чате есть пользовательское вложение');
      replaceEditorText(editor, record.prompt);
      let exactSince = 0;
      const button = await waitHandoff(() => {
        if (location.pathname !== initialPath) throw new Error('Открыт другой чат');
        const node = sendButton();
        if (rawEditorText(editor) !== record.prompt || !node || node.disabled || node.getAttribute('aria-disabled') === 'true') {
          exactSince = 0;
          return null;
        }
        // ProseMirror rebuilds link widgets asynchronously after insertion.
        // Wait for an exact stable value rather than failing on that repaint.
        if (!exactSince) exactSince = performance.now();
        return performance.now() - exactSince >= 300 ? node : null;
      });
      await waitForExactComposer(record.prompt, () => location.pathname === initialPath && rawEditorText(composer() || editor) === record.prompt);
      // Journal first: a reload/crash after this point must never resend.
      await updateHandoff('sending', { targetUrl: location.href });
      if (location.pathname !== initialPath || rawEditorText(editor) !== record.prompt) throw new Error('Содержимое нового чата изменилось перед отправкой');
      if (!runtimeAvailable()) return;
      rememberCompletionSendIntent();
      clicked = true;
      manualSendIntent=null;
      const sent = await inspectComposer(record.prompt,'send',{operationId:record.id,expectedEffort:record.reasoningEffort,expectedModel:record.reasoningModel,fileName:record.asFile?record.fileName:null});
      if (sent?.ok === false&&!sent.unknown) clicked = false;
      if (!sent?.ok || !sent.clicked) throw new Error(sent?.reason || 'Безопасная отправка истории не подтверждена');
      void audit('handoff.clicked',{operationId:record.id,sourceUrl:record.sourceUrl,targetUrl:location.href});
      await waitHandoff(reconcileHandoff,60000);
    } catch (cause) {
      if(handoffRecord?.stage==='sent')return;
      if(clicked) {
        try {await awaitHandoffConfirmation(String(cause.message||cause));}catch{}
      } else {
        try { await updateHandoff('failed', { reason: String(cause.message || cause),preparationPhase:cause.preparationPhase||null }); } catch {}
        notifyOperationWarning({ sessionTitle: document.title, response: `Передача в новый чат остановлена: ${cause.message}. Копия истории сохранена в расширении.` },'Историю можно скачать из меню расширения');
      }
    } finally {
      handoffBusy = false;
      scheduleHandoffReadiness();
    }
  }

  async function resolveHandoffSuccessor(sourceUrl,stillCurrent) {
    // The worker may retire a prior uncertain transfer only from a positively
    // accepted later manual message. This never retries its historical send.
    const result=await runtimeMessage({type:'CHATGPT_HANDOFF_SUCCESSOR',url:sourceUrl});
    if(!stillCurrent())throw new Error('Исходный чат или запрос изменился во время проверки предыдущей передачи');
    if(!result?.ok)throw new Error(result?.reason||'Предыдущая передача ещё ожидает подтверждения');
    if(result.record)handoffRecord=result.record;
  }

  function handoffNavigationButton(alert,info,escalated=false) {
    const root=pageRoot();
    if(!alert||!root.contains(alert)||!isElementVisible(alert)||!escalated&&info?.action!=='new-chat')return null;
    const enabled=node=>isElementVisible(node)&&!node.disabled&&node.getAttribute('aria-disabled')!=='true'&&node.getAttribute('aria-busy')!=='true';
    const local=alert.querySelector('button');
    // An explicit disabled native control is a refusal, not permission to use
    // a different button. Escalation still selects navigation, never Retry.
    if(local&&!enabled(local))return null;
    // Terminal error classification can override a native Retry action.
    // Never confuse that enabled Retry control with a New Chat control.
    if(local&&!escalated&&info?.localNavigation==='unverified')return null;
    if(local&&!escalated&&info?.localNavigation!=='retry')return local;
    return Array.from(document.querySelectorAll('a[href="/"],button.button-toolbar:has(svg path[d^="M8.16675 2.501"])')).find(node=>{
      const owner=node.closest('[data-app-shell-active-page]');
      return (!owner||owner===root)&&enabled(node);
    })||null;
  }

  const handoffNavigationClaims=new Set();
  const handoffNavigationRecoveryClaims=new Set();
  async function navigateHandoffSource(record,alert,info,{sourceEditor,draft,sourceEffort,sourceModel,sameSource,escalated=false}) {
    if(handoffNavigationClaims.has(record.id))return;
    let button;
    function verifySource(mode) {
      if(!sameSource()||handoffRecord?.id!==record.id||handoffRecord.stage!=='navigating')
        throw new Error('Исходный чат или запрос изменился; переход отменён');
      if(isGenerating())throw new Error('В исходном чате идёт генерация; переход отменён');
      if(mode.value!==sourceEffort||mode.model!==sourceModel)
        throw new Error('Режим рассуждения изменился; переход отменён');
      const editor=composer();
      if((sourceEditor&&!editor)||(editor&&(rawEditorText(editor)!==draft||composerHasAttachments(editor))))
        throw new Error('Черновик или вложения изменились; переход отменён');
    }
    try {
      verifySource(await reasoningMode());
      button=handoffNavigationButton(alert,info,escalated);
      if(!button)throw new Error('Кнопка нового чата недоступна');
      if(handoffNavigationClaims.has(record.id))return;
      handoffNavigationClaims.add(record.id);
      await audit('handoff.navigation_intent',{operationId:record.id,sourceUrl:record.sourceUrl},true);
      if(!runtimeAvailable())return;
      verifySource(await reasoningMode());
      button=handoffNavigationButton(alert,info,escalated);
      if(!button)throw new Error('Кнопка нового чата изменилась; переход отменён');
    } catch(cause) {
      if(cause?.code==='RETRY_DUPLICATE')return; // Another context owns this navigation; do not overwrite its stage.
      // A refused pre-click preparation is durable. A persisted navigation
      // intent remains a fence even if a later observer cannot prove a click.
      await updateHandoff('failed',{reason:String(cause.message||cause)});
      scheduleHandoffReadiness();
      throw cause;
    }
    if(!runtimeAvailable())return;
    button.click();
    await audit('handoff.navigation_clicked',{operationId:record.id,sourceUrl:record.sourceUrl},true);
    await waitHandoff(()=>location.href!==record.sourceUrl);
    await submitHandoff();
  }

  async function resumeHandoffSourceNavigation(message) {
    if(!runtimeAvailable()||message.url!==location.href||handoffNavigationRecoveryClaims.has(message.id))return;
    handoffNavigationRecoveryClaims.add(message.id);
    try {
    const promptKey=latestPromptSnapshot()?.promptKey||location.pathname,attempt=globalThis.__chatgptNotifierAttemptId||'',request=globalThis.__chatgptNotifierRequestId||null;
    const sameSource=()=>runtimeAvailable()&&location.href===message.url&&
      (latestPromptSnapshot()?.promptKey||location.pathname)===promptKey&&
      (globalThis.__chatgptNotifierAttemptId||'')===attempt&&(globalThis.__chatgptNotifierRequestId||null)===request;
    const saved=await runtimeMessage({type:'CHATGPT_HANDOFF_GET'}),record=saved?.record;
    if(!sameSource()||!saved?.ok||record?.id!==message.id||record.sourceUrl!==message.url||
        record.stage!=='navigating'||record.navigationRecoveries!==1)return;
    const alert=currentErrors().find(node=>node.matches('aside[role="alert"].text-danger'));
    if(!alert)return;
    const info=await runtimeMessage({type:'CHATGPT_INSPECT_ERROR',alertIndex:Array.from(document.querySelectorAll(ERROR_SELECTOR)).indexOf(alert),captureHistory:true});
    if(!sameSource()||!info?.ok||info.action!=='new-chat'||info.incomplete||!info.messages?.length)return;
    const editor=composer();
    if(!editor||rawEditorText(editor)!==record.draft||composerHasAttachments(editor))return;
    handoffRecord=record;
    await navigateHandoffSource(record,alert,info,{sourceEditor:editor,draft:record.draft,
      sourceEffort:record.reasoningEffort,sourceModel:record.reasoningModel,sameSource:()=>sameSource()&&alert.isConnected});
    } finally {handoffNavigationRecoveryClaims.delete(message.id);}
  }

  async function beginHandoff(error, info, alert, preclaimCurrent = null, goalObservation = null) {
    if (handoffBusy) return;
    const sourceUrl = location.href;
    const sourcePromptKey = latestPromptSnapshot()?.promptKey || location.pathname;
    const sourceAttempt = globalThis.__chatgptNotifierAttemptId || '';
    const sourceRequest = globalThis.__chatgptNotifierRequestId || null;
    const sourceToken = typeof watchToken === 'number' ? watchToken : null;
    const manuallyStopped = () => typeof manuallyStoppedRequest !== 'undefined' && manuallyStoppedRequest &&
      (sourceRequest ? manuallyStoppedRequest.requestId === sourceRequest :
        manuallyStoppedRequest.url === sourceUrl.split(/[?#]/)[0] && manuallyStoppedRequest.startedAt === Number(sourceAttempt));
    const sameRequest = () => runtimeAvailable() && location.href === sourceUrl && !manuallyStopped() &&
      (preclaimCurrent ? preclaimCurrent() : sourceToken === null || watchToken === sourceToken) &&
      (latestPromptSnapshot()?.promptKey || location.pathname) === sourcePromptKey &&
      (globalThis.__chatgptNotifierAttemptId || '') === sourceAttempt &&
      (globalThis.__chatgptNotifierRequestId || null) === sourceRequest;
    const sameSource = () => sameRequest() && alert.isConnected && errorTextForAlert(alert) === error.response;
    const unavailableGoal=record=>record&&(record.pauseRequested||record.stopRequested||record.manualPending||
      ['paused','stopped','completed','moved'].includes(record.phase)||
      record.phase==='blocked'&&record.reason!=='Восстановление запроса завершилось ошибкой');
    const sameGoal=record=>!goalObservation||!unavailableGoal(record)&&
      (record?.id||null)===goalObservation.id&&(record?.phase||null)===goalObservation.phase;
    const historyPending = () => Object.assign(new Error('Не удалось получить полные последние сообщения; исходный чат сохранён'),
      {code:'HANDOFF_HISTORY_PENDING',...(goalObservation?{goalObservation}:{})});
    if (isGenerating()) {
      // A transport error may precede the end of the native response. Keep the
      // original Goal untouched and never navigate based on that error alone.
      const before=await runtimeMessage({type:'CHATGPT_GOAL_INLINE',action:'get',url:sourceUrl});
      if(!before?.ok||!sameRequest()||unavailableGoal(before.record)||!sameGoal(before.record))
        throw Error('Цель или исходный чат изменились; переход отменён');
      goalObservation={id:before.record?.id||null,phase:before.record?.phase||null};
      if(!sameSource())throw historyPending();
      while(runtimeAvailable()&&sameSource()&&composerActivity()!=='idle') {
        const waited=await runtimeMessage({type:'CHATGPT_WAIT',delayMs:5000});
        if(!waited?.ok)throw Error('Ожидание расширения недоступно');
      }
      if(!sameRequest())throw Error('Исходный чат или запрос изменился во время ожидания');
      const after=await runtimeMessage({type:'CHATGPT_GOAL_INLINE',action:'get',url:sourceUrl});
      if(!after?.ok||!sameRequest()||!sameGoal(after.record))
        throw Error('Цель или исходный чат изменились; переход отменён');
      if(!sameSource())throw historyPending();
      // Re-read history and the original action after the native response ends.
      const refreshed=await runtimeMessage({type:'CHATGPT_INSPECT_ERROR',
        alertIndex:Array.from(document.querySelectorAll(ERROR_SELECTOR)).indexOf(alert),
        captureHistory:true,captureRetryHistory:Boolean(error.escalated)});
      if(!sameRequest())throw Error('Ошибка или исходный чат изменились во время ожидания');
      if(!sameSource()||!refreshed?.ok||refreshed.action==='unknown')throw historyPending();
      if(refreshed.action!==(error.escalated?'retry':'new-chat'))
        throw Error('Ошибка или исходный чат изменились во время ожидания');
      info={...refreshed,action:'new-chat'};
    }
    // A terminal banner can render before the native history finishes loading.
    // Wait only in this unchanged source; never retry a click or invent answers.
    for (let checks = 0; info?.incomplete && checks < 80; checks += 1) {
      await sleepUntilNextCheck();
      if (!sameRequest()) throw new Error('Исходный чат или запрос изменился во время загрузки истории');
      if (!sameSource()) throw historyPending();
      const fresh = await runtimeMessage({type:'CHATGPT_INSPECT_ERROR',
        alertIndex:Array.from(document.querySelectorAll(ERROR_SELECTOR)).indexOf(alert),captureHistory:true,
        captureRetryHistory:Boolean(error.escalated)});
      if (!sameRequest()) throw new Error('Исходный запрос изменился во время проверки истории');
      if (!sameSource() || !fresh?.ok || fresh.action === 'unknown') throw historyPending();
      if (fresh?.action !== (error.escalated?'retry':'new-chat')) throw new Error('Действие нового чата больше не подтверждено');
      info = error.escalated?{...fresh,action:'new-chat'}:fresh;
    }
    if (!/\/c\/[^/]+/.test(location.pathname) || info.incomplete || !info.messages?.length) {
      const d=info?.historyDiagnostics;
      if(d)void audit('handoff.history_waiting',{historyDiagnostics:{
        entriesPresent:d.entriesPresent===true,historyBound:d.historyBound===true,
        historyReady:typeof d.historyReady==='boolean'?d.historyReady:null,
        fetching:typeof d.fetching==='boolean'?d.fetching:null,
        loading:typeof d.loading==='boolean'?d.loading:null,
        loadError:typeof d.loadError==='boolean'?d.loadError:null,
        entryCount:Number.isSafeInteger(d.entryCount)?d.entryCount:0,
        messageCount:Number.isSafeInteger(d.messageCount)?d.messageCount:0,
        userCount:Number.isSafeInteger(d.userCount)?d.userCount:0,
        emptyCount:Number.isSafeInteger(d.emptyCount)?d.emptyCount:0,captureTooLarge:d.captureTooLarge===true}});
      throw historyPending();
    }
    if (handoffRecord && handoffRecord.sourceUrl !== sourceUrl && Date.now() - handoffRecord.createdAt < RETRY_WINDOW_MS) {
      throw new Error('Новый чат тоже завершился ошибкой; повторная передача остановлена');
    }
    await resolveHandoffSuccessor(sourceUrl,sameSource);
    const goalContext=await runtimeMessage({type:'CHATGPT_GOAL_CONTEXT',url:sourceUrl});
    if(!goalContext?.ok)throw Error('Не удалось сохранить контекст Goal перед переносом чата');
    const text=handoffText(info.messages,error.response,sourceUrl)+(goalContext.text?'\n\n'+goalContext.text:'');
    const asFile = text.length > 12000;
    const fileName = `chat-handoff-${Date.now()}.txt`;
    const prompt = asFile ? `Прочитай приложенный файл ${fileName}: там до десяти последних доступных сообщений в исходном порядке.\n\nВот такая ошибка у другого агента: ${error.response}\nПоэтому задачу передаём тебе. Проверь актуальное состояние и доделай её end-to-end.` : text;
    const sourceReasoning = await reasoningMode(),sourceEffort=sourceReasoning.value,sourceModel=sourceReasoning.model;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(sourceEffort) || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(sourceModel)) throw new Error('Не удалось сохранить исходный режим рассуждения');
    const sourceEditor = composer();
    const draft = sourceEditor ? rawEditorText(sourceEditor) : '';
    if (sourceEditor && composerHasAttachments(sourceEditor)) throw new Error('В исходном чате есть пользовательское вложение; переход отменён');
    const record = {
      id: crypto.randomUUID(), createdAt: Date.now(), sourceUrl, sourceTitle:document.title, text, prompt, asFile, fileName,
      draft, reasoningEffort:sourceEffort, reasoningModel:sourceModel,
      ...(Object.hasOwn(goalContext,'goalId')&&typeof goalContext.goalRequired==='boolean'
        ?{contextGoalId:goalContext.goalId,contextGoalRequired:goalContext.goalRequired}:{}),
      lastUserText: info.lastNativeUserText||info.messages.filter((item) => item.role === 'user').at(-1)?.text || ''
    };
    if(goalObservation) {
      const current=await runtimeMessage({type:'CHATGPT_GOAL_INLINE',action:'get',url:sourceUrl});
      if(!current?.ok||!sameGoal(current.record))throw Error('Цель или исходный чат изменились; переход отменён');
      if(composer()!==sourceEditor||sourceEditor&&(rawEditorText(sourceEditor)!==draft||composerHasAttachments(sourceEditor)))
        throw Error('Черновик или вложения изменились; переход отменён');
    }
    if (!sameRequest()) throw new Error('Исходный чат или запрос изменился; переход отменён');
    if (!sameSource()) throw historyPending();
    const result = await runtimeMessage({ type: 'CHATGPT_HANDOFF_BEGIN', record });
    if (!result?.ok) {
      const failure=new Error(result?.error||'Не удалось сохранить передачу');
      if(result?.errorCode==='HANDOFF_GOAL_PENDING'&&typeof result.goalId==='string'&&result.goalId&&
          Number.isFinite(result.goalDeadlineAt))Object.assign(failure,{code:result.errorCode,goalId:result.goalId,goalDeadlineAt:result.goalDeadlineAt});
      throw failure;
    }
    handoffRecord = result.record;
    await navigateHandoffSource(handoffRecord,alert,info,{sourceEditor,draft,sourceEffort,sourceModel,sameSource,escalated:Boolean(error.escalated)});
  }

  function notifySuppressedError(error,state,promptKey,attemptId) {
    const reason=state.blocked
      ? state.reason||'Автоповтор остановлен сохранённым запретом отправки'
      : 'Запрос уже обрабатывался до обновления расширения; повторная отправка не выполняется';
    const key=`${attemptId}|${promptKey}|${reason}`;
    if(state.lastSuppressedNotice===key)return;
    state.lastSuppressedNotice=key;
    void audit('retry.suppressed',{reason,promptKey,attemptId,error:error.response,blocked:Boolean(state.blocked)});
    notifyError(error,reason);
  }

  async function routeError(error, promptKey, alert) {
    const sourcePath = location.pathname;
    const sourceUrl = location.href;
    const attemptId = globalThis.__chatgptNotifierAttemptId || '';
    const requestId=globalThis.__chatgptNotifierRequestId||null;
    const cancellationToken=typeof watchToken==='number'?watchToken:null;
    error={...error,requestId,attemptId};
    let info;
    try {
      info = await runtimeMessage({ type: 'CHATGPT_INSPECT_ERROR',
        alertIndex: Array.from(document.querySelectorAll(ERROR_SELECTOR)).indexOf(alert), captureHistory: true });
    } catch {}
    if (location.pathname !== sourcePath || (globalThis.__chatgptNotifierAttemptId || '') !== attemptId || (globalThis.__chatgptNotifierRequestId||null)!==requestId) return;
    // Virtualized turns may mount while the native error is being inspected.
    // Never reserve a retry against the old route-only key: rescan the same
    // banner with the now-rendered prompt, without spending a retry or sending.
    if ((latestPromptSnapshot()?.promptKey || sourcePath) !== promptKey) {
      recoveryFirstSeen.delete(alert);
      visibleErrors.delete(error.fingerprint);
      scheduleErrorCheck(0);
      return;
    }
    // Inspection can fail while the worker or durable journal is temporarily
    // unavailable. This is not evidence of an unknown native error or a send
    // outcome: retain every existing send fence and inspect again later.
    if (!info?.ok) {
      visibleErrors.delete(error.fingerprint);
      scheduleErrorCheck(30000);
      return;
    }
    if(info.action==='unknown') {
      // A mounted banner may precede its native action/turn binding. Keep
      // observing it; an unsupported classification is not a failed send.
      const state=retryState(),key=`${attemptId}|${promptKey}|${error.fingerprint}`;
      visibleErrors.delete(error.fingerprint);
      if(state.lastUnknownNotice!==key) {
        state.lastUnknownNotice=key;
        await audit('error.observed_unknown',{error:error.response,promptKey,attemptId});
        if(location.pathname!==sourcePath||(globalThis.__chatgptNotifierAttemptId||'')!==attemptId||
            (globalThis.__chatgptNotifierRequestId||null)!==requestId)return;
        notifyError(error,'Ожидается подтверждение нативного действия ошибки');
        scheduleErrorCheck(3000);
      }
      return;
    }
    if ((error.recovery||Boolean(info.recoveryBinding)) && promptKey === sourcePath && (!info?.recoveryBinding ||
        info.action==='retry'&&info.recoveryBinding.kind!=='assistant-only')) {
      // A bare route cannot identify a user message, even when the error
      // probe has its native ID. Wait for the same rendered prompt that the
      // shared Stop/send guards require, without consuming a retry.
      visibleErrors.delete(error.fingerprint);
      scheduleErrorCheck(5000);
      return;
    }
    // Re-observing the same failed request cannot renew its retry budget.
    // A native terminal action still uses the separately guarded handoff.
    if(info?.action!=='new-chat'&&!attemptId&&retryState().restoredPromptKey===promptKey){
      notifySuppressedError(error,retryState(),promptKey,attemptId);
      return;
    }
    await audit('error.detected',{error:error.response,action:info?.action || 'unknown',promptKey,durationMs:error.durationMs,attemptId,recoveryBinding:info?.recoveryBinding||null});
    if (location.pathname !== sourcePath || (globalThis.__chatgptNotifierAttemptId || '') !== attemptId || (globalThis.__chatgptNotifierRequestId||null)!==requestId) return;
    if ((latestPromptSnapshot()?.promptKey || sourcePath) !== promptKey) {
      recoveryFirstSeen.delete(alert);
      visibleErrors.delete(error.fingerprint);
      scheduleErrorCheck(0);
      return;
    }
    if(info?.ok&&info.action==='retry'&&retryState().repeatedError===normalize(error.response)&&retryState().sameErrorCount>=3&&
        (!retryState().blocked||retryState().reason==='Дополнительные автоповторы исчерпаны'||
          retryState().reason==='Автопродолжение остановлено: 4 автоповтора за 2 минуты')) {
      const history=await runtimeMessage({type:'CHATGPT_INSPECT_ERROR',
        alertIndex:Array.from(document.querySelectorAll(ERROR_SELECTOR)).indexOf(alert),
        captureHistory:true,captureRetryHistory:true});
      if (location.pathname !== sourcePath || (globalThis.__chatgptNotifierAttemptId || '') !== attemptId || (globalThis.__chatgptNotifierRequestId||null)!==requestId) return;
      if(history?.ok&&history.action==='retry'&&!history.incomplete&&history.messages?.length) {
        await audit('retry.escalated',{promptKey,attemptId,reason:'Три неудачных повтора; перенос истории'});
        try {await beginHandoff({...error,escalated:true},{...history,action:'new-chat'},alert);}
        catch(cause){notifyOperationWarning(error,String(cause.message||cause));}
        return;
      }
    }
    if (info?.ok && info.action === 'retry') {
      handleError({...error,recovery:error.recovery||Boolean(info.recoveryBinding),
        recoverySurface:info.recoverySurface||null,recoveryBinding:info.recoveryBinding||null}, promptKey);
      return;
    }
    const state = retryState();
    // After a restart, a verified new-chat action may still be waiting for
    // history. Recheck it once per page lifetime; the worker's durable source
    // claim remains authoritative if a handoff was already started elsewhere.
    if (state.terminalHandled && !(info?.ok&&info.action==='new-chat'&&
        ['Неизвестный тип ошибки','Требуется новый чат'].includes(state.reason)&&!state.handoffRecheckStarted)) return;
    if(info?.ok&&info.action==='new-chat')state.handoffRecheckStarted=true;
    state.terminalHandled = true;
    state.blocked = true;
    state.reason=info?.action==='new-chat'?'Требуется новый чат':'Неизвестный тип ошибки';
    void audit('retry.blocked',{reason:info?.action === 'new-chat'?'Требуется новый чат':'Неизвестный тип ошибки',terminal:true,goalHandoff:info?.action==='new-chat'});
    // A new-chat recovery action is terminal: never send a retry in this chat.
    notifyError(error, info?.action === 'new-chat' ? 'Требуется новый чат' : 'Автоповтор отключён: неизвестный тип ошибки');
    if (info?.ok && info.action === 'new-chat') {
      const failedStartedAt=Number(attemptId),requestBound=typeof requestId==='string'&&requestId&&
        Number.isFinite(failedStartedAt)&&failedStartedAt>0;
      const deferred={goalId:null,deadlineAt:Infinity,watchToken:cancellationToken,
        attemptKey:`${promptKey}|${requestId||attemptId}`};
      state.handoffGoalRetry=deferred;
      const cancel=()=>{if(state.handoffGoalRetry===deferred)state.handoffGoalRetry=null;};
      const manuallyStopped=()=>typeof manuallyStoppedRequest!=='undefined'&&manuallyStoppedRequest&&
        (requestId?manuallyStoppedRequest.requestId===requestId:
          manuallyStoppedRequest.url===String(sourceUrl||'').split(/[?#]/)[0]&&manuallyStoppedRequest.startedAt===failedStartedAt);
      const sameFailedRequest=()=>runtimeAvailable()&&location.href===sourceUrl&&location.pathname===sourcePath&&
        state.handoffGoalRetry===deferred&&(cancellationToken===null||watchToken===deferred.watchToken)&&!manuallyStopped()&&
        (latestPromptSnapshot()?.promptKey||sourcePath)===promptKey&&
        (globalThis.__chatgptNotifierAttemptId||'')===attemptId&&(globalThis.__chatgptNotifierRequestId||null)===requestId;
      const pendingGoalFailure=failure=>failure?.code==='HANDOFF_GOAL_PENDING'&&typeof failure.goalId==='string'&&failure.goalId&&
        Number.isFinite(failure.goalDeadlineAt)&&Date.now()<failure.goalDeadlineAt&&
        Number.isFinite(cancellationToken)&&Number.isFinite(failedStartedAt)&&failedStartedAt>0;
      try {await beginHandoff(error,info,alert,sameFailedRequest);cancel();}
      catch(cause) {
        notifyOperationWarning(error,String(cause.message||cause));
        let pendingGoal=Boolean(pendingGoalFailure(cause));
        if(!sameFailedRequest()||historyRetryTimer!==null||cause?.code!=='HANDOFF_HISTORY_PENDING'&&!pendingGoal){cancel();return;}
        const beganAt=Date.now();
        let goalObservation=cause.goalObservation||null;
        let goalId=pendingGoal?cause.goalId:null,deadlineAt=pendingGoal?cause.goalDeadlineAt:Infinity;
        deferred.goalId=goalId;deferred.deadlineAt=deadlineAt;
        const nativeMatches=next=>!requestBound||next.deliveryRequestVerified===true&&
          (Number.isFinite(next.deliveryUserSentAtMs)&&Math.abs(next.deliveryUserSentAtMs-failedStartedAt)<=10000||
           next.deliveryUserSentAtMs===null&&next.deliveryRequestProof==='request-user-id');
        const schedule=()=>{
          if(!sameFailedRequest()||Date.now()>=deadlineAt){cancel();return;}
          const delay=pendingGoal&&Date.now()-beganAt<120000?5000:30000;
          historyRetryTimer=setTimeout(()=>void recheck(),Math.min(delay,deadlineAt-Date.now()));
        };
        const recheck=async()=>{
          historyRetryTimer=null;
          if(!sameFailedRequest()||Date.now()>=deadlineAt){cancel();return;}
          if(goalObservation) {
            const observed=await runtimeMessage({type:'CHATGPT_GOAL_INLINE',action:'get',url:sourceUrl});
            if(!sameFailedRequest()){cancel();return;}
            if(!observed?.ok){schedule();return;}
            const goal=observed.record;
            if((goal?.id||null)!==goalObservation.id||(goal?.phase||null)!==goalObservation.phase||
                goal&&(goal.pauseRequested||goal.stopRequested||goal.manualPending||goal.manualOverride||
                  ['paused','stopped','completed','moved'].includes(goal.phase))) {cancel();return;}
          }
          if(pendingGoal) {
            await runtimeMessage({type:'CHATGPT_GOAL_RECOVER',url:sourceUrl});
            if(!sameFailedRequest()||Date.now()>=deadlineAt){cancel();return;}
            const saved=await runtimeMessage({type:'CHATGPT_GOAL_INLINE',action:'get',url:sourceUrl});
            if(!sameFailedRequest()||Date.now()>=deadlineAt){cancel();return;}
            if(!saved?.ok){schedule();return;}
            const goal=saved.record;
            if(goal?.id!==goalId||goal.stopRequested||goal.pauseRequested||goal.manualOverride||goal.manualPending||
                goal.handoffPending||!Number.isFinite(goal.deadlineAt)||Date.now()>=goal.deadlineAt||
                ['paused','stopped','completed','moved'].includes(goal.phase)){cancel();return;}
            deadlineAt=Math.min(deadlineAt,goal.deadlineAt);deferred.deadlineAt=deadlineAt;
            if(goal.operation) {
              if(goal.operation.status==='reserved'&&['preparing','blocked'].includes(goal.phase))schedule();else cancel();
              return;
            }
            if(goal.phase!=='waiting'){cancel();return;}
          }
          // Rebind only this unchanged failed request, never a detached alert.
          const candidates=currentErrors();
          if(candidates.length!==1){schedule();return;}
          const currentAlert=candidates[0],text=errorTextForAlert(currentAlert);
          if(!text||!currentAlert.isConnected){schedule();return;}
          let next;
          try {next=await runtimeMessage({type:'CHATGPT_INSPECT_ERROR',
            alertIndex:Array.from(document.querySelectorAll(ERROR_SELECTOR)).indexOf(currentAlert),captureHistory:true,
            ...(requestBound?{expectedRequestId:requestId,expectedStartedAt:failedStartedAt}:{})});}
          catch {}
          if(!sameFailedRequest()||Date.now()>=deadlineAt){cancel();return;}
          if(!next?.ok||next.action==='unknown'){schedule();return;}
          if(next.action!=='new-chat'){cancel();return;}
          if(!nativeMatches(next)){schedule();return;}
          if(!currentAlert.isConnected||errorTextForAlert(currentAlert)!==text||currentErrors().length!==1||currentErrors()[0]!==currentAlert){schedule();return;}
          if(next.incomplete||!next.messages?.length){schedule();return;}
          const currentError={...error,response:text,fingerprint:`error|${promptKey}|${text}`};
          try {await beginHandoff(currentError,next,currentAlert,sameFailedRequest,goalObservation);cancel();}
          catch(failure) {
            notifyOperationWarning(currentError,String(failure.message||failure));
            if(!sameFailedRequest()){cancel();return;}
            if(failure?.code==='HANDOFF_HISTORY_PENDING'){goalObservation=failure.goalObservation||goalObservation;schedule();return;}
            if(pendingGoalFailure(failure)) {
              if(pendingGoal&&failure.goalId!==goalId){cancel();return;}
              pendingGoal=true;goalId=failure.goalId;goalObservation=null;deadlineAt=Math.min(deadlineAt,failure.goalDeadlineAt);
              deferred.goalId=goalId;deferred.deadlineAt=deadlineAt;schedule();return;
            }
            cancel();
          }
        };
        schedule();
      }
    }
  }

  function scheduleHandoffReadiness() {
    if(runtimeAvailable()&&handoffReadinessTimer===null&&handoffRecord?.stage==='navigating'&&
        location.href===handoffRecord.sourceUrl) {
      handoffReadinessTimer=setTimeout(()=>{handoffReadinessTimer=null;if(runtimeAvailable())void resumeSavedHandoff();},30000);
      return;
    }
    if(!runtimeAvailable()||handoffReadinessTimer!==null||handoffRecord?.stage!=='failed'||
        !['Не удалось дождаться готовности нового чата','Кнопка нового чата недоступна',
          'Исходный чат или запрос изменился; переход отменён'].includes(handoffRecord.reason)||
        (handoffRecord.preparationRecoveries||0)>=3||
        (handoffRecord.reason!=='Не удалось дождаться готовности нового чата'&&
          (handoffRecord.navigationRecoveries||0)>=1))return;
    handoffReadinessTimer=setTimeout(()=>{
      handoffReadinessTimer=null;
      if(runtimeAvailable())void resumeSavedHandoff();
    },handoffRecord.reason!=='Не удалось дождаться готовности нового чата'?30000:
      handoffRecord.preparationPhase==='upload'?5000:300000);
  }

  async function resumeSavedHandoff() {
    try {
      const result = await runtimeMessage({ type: 'CHATGPT_HANDOFF_GET' });
      if (result?.ok)handoffRecord = result.record || handoffRecord;
      if (['sending','awaiting-confirmation'].includes(handoffRecord?.stage)) {
        if(!await reconcileHandoff())await awaitHandoffConfirmation('Восстановление после начала отправки');
      } else if (handoffRecord?.stage==='sent') {
        await finishSentHandoff();
      } else {
        await submitHandoff();
      }
    } catch {}
    finally {scheduleHandoffReadiness();}
  }

  async function renameHandoff() {
    const record=handoffRecord;
    if (isGenerating() || record?.titleRetryPaused || record?.titleStatus==='confirmed' || !record?.naming || record.stage!=='sent' || !ChatGPTHandoffTitle.chatUrl(record.targetUrl) ||
        ChatGPTHandoffTitle.chatUrl(record.targetUrl)!==ChatGPTHandoffTitle.chatUrl(location.href)) return;
    const result=await runtimeMessage({type:'CHATGPT_HANDOFF_RENAME',id:record.id});
    if(result?.ok&&result.title)record.titleStatus='confirmed';
    if(result?.waiting&&result.retryable===false)record.titleRetryPaused=true;
    if(result?.ok===false){record.titleRetryPaused=true;notifyOperationWarning({sourceUrl:record.targetUrl,sessionTitle:document.title,response:`История передана, но название нового чата не изменено: ${result.reason}`},'','title');}
  }

  function errorTextForAlert(alert) {
    const content=alert.cloneNode(true);
    content.querySelectorAll('button, [role="button"], [aria-hidden="true"]').forEach(node=>node.remove());
    return normalize(content.textContent);
  }

  function currentErrors() {
    const alerts = Array.from(document.querySelectorAll(ERROR_SELECTOR)).filter(alert =>
      isElementVisible(alert) && !alert.closest('.markdown, pre, code, [data-markdown-text-style="assistant-message"]'));
    if (!alerts.length) return [];
    const turns = turnNodes();
    let latestUser = null;
    for (const turn of turns) {
      if (roleOf(turn) === 'user') latestUser = turn;
    }
    return alerts.filter((alert) => {
      if (!latestUser) return true;
      if (latestUser.contains(alert)) return false;
      const errorTurnIndex = turns.findIndex((turn) => turn.contains(alert));
      if (errorTurnIndex >= 0) return errorTurnIndex > turns.indexOf(latestUser);
      return Boolean(latestUser.compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING);
    });
  }

  function checkErrors() {
    errorScanTimer = null;
    if (!runtimeAvailable()) { stopContext(); return; }
    // Restoring a pending draft has its own editor/claim guards. It must
    // precede retry readiness because that gate is busy while a draft exists.
    if (!replacingDraft && pendingDrafts.has(location.pathname)) {
      void restoreDraft().catch(()=>{});
    }
    let readUnavailable=false;
    const retryReady=retryStateReady(false,()=>{readUnavailable=true;});
    if(!retryReady&&!readUnavailable)return;
    const next = new Set();
    const errors = currentErrors();
    for (const node of recoveryFirstSeen.keys()) if (!errors.includes(node)) recoveryFirstSeen.delete(node);
    for (const alert of errors) {
      const errorText = errorTextForAlert(alert);
      if (!errorText) continue;
      if(typeof manuallyStoppedRequest!=='undefined'&&manuallyStoppedRequest&&
          (globalThis.__chatgptNotifierRequestId&&manuallyStoppedRequest.requestId===globalThis.__chatgptNotifierRequestId||
            !globalThis.__chatgptNotifierRequestId&&manuallyStoppedRequest.url===String(location.href||'').split(/[?#]/)[0]&&
            manuallyStoppedRequest.startedAt===globalThis.__chatgptNotifierRequestStartedAt))continue;
      const promptKey = latestPromptSnapshot()?.promptKey || location.pathname;
      const identity=`${globalThis.__chatgptNotifierAttemptId||''}|${promptKey}`;
      const previous=recoveryFirstSeen.get(alert);
      if(!previous || previous.identity!==identity || previous.text!==errorText) {
        recoveryFirstSeen.set(alert,{at:Date.now(),identity,text:errorText,
          inherited:Boolean(previous && previous.text===errorText && previous.identity!==identity)});
      }
      const firstSeen=recoveryFirstSeen.get(alert);
      // A still-mounted unchanged banner belongs to the previous request.
      // Only a changed/reappearing error can consume another retry, not time.
      if(firstSeen.inherited) {
        if(!firstSeen.checking) {
          const requestId=globalThis.__chatgptNotifierRequestId;
          const durationStart=globalThis.__chatgptNotifierRequestStartedAt;
          const attempt=globalThis.__chatgptNotifierAttemptId;
          // Duration is consumed when a reply/error is reported. The immutable
          // attempt survives; it is evidence only with an exact worker receipt.
          const started=Number.isFinite(durationStart)&&durationStart>0?durationStart:
            typeof requestId==='string'&&requestId&&typeof attempt==='string'&&/^\d+(?:\.\d+)?$/.test(attempt)?Number(attempt):NaN;
          if(!Number.isFinite(started)||started<=0)continue;
          const inspectionToken=watchToken;
          firstSeen.checking=true;
          void runtimeMessage({type:'CHATGPT_INSPECT_ERROR',
            alertIndex:Array.from(document.querySelectorAll(ERROR_SELECTOR)).indexOf(alert),
            ...(typeof requestId==='string'&&requestId?{expectedRequestId:requestId,expectedStartedAt:started}:{})}).then(info=>{
            const identity=`${globalThis.__chatgptNotifierAttemptId||''}|${latestPromptSnapshot()?.promptKey||location.pathname}`;
            if(watchToken!==inspectionToken||recoveryFirstSeen.get(alert)!==firstSeen||firstSeen.identity!==identity||
                globalThis.__chatgptNotifierRequestId!==requestId||
                requestId&&info?.deliveryRequestVerified!==true||
                !alert.isConnected||errorTextForAlert(alert)!==firstSeen.text||!Number.isFinite(started)||
                info?.ok!==true||!['retry','new-chat'].includes(info.action)||!Number.isFinite(info.deliveryUserSentAtMs)||
                Math.abs(info.deliveryUserSentAtMs-started)>10000)return;
            firstSeen.inherited=false;
            scheduleErrorCheck(0);
          }).finally(()=>{firstSeen.checking=false;});
        }
        continue;
      }
      if (alert.querySelector('.text-chatgpt-recovery')) {
        const remaining = RECOVERY_GRACE_MS - (Date.now() - firstSeen.at);
        if (remaining > 0) { scheduleErrorCheck(remaining); continue; }
      }
      const fingerprint = `error|${promptKey}|${errorText}`;
      next.add(fingerprint);
      if (visibleErrors.has(fingerprint)) continue;
      if(!retryReady) {
        // Reporting a visible error is not permission to retry it. Keep the
        // request, duration, watch token and durable retry state untouched.
        // In particular, do not mark this error as routed: after a successful
        // state observation the ordinary guarded path must still see it.
        const requestId=globalThis.__chatgptNotifierRequestId||null,attemptId=globalThis.__chatgptNotifierAttemptId||'';
        const key=JSON.stringify([location.pathname,requestId,attemptId,fingerprint]);
        const prior=retryReadNotices.get(key);
        if(!prior||Date.now()>=prior.nextAt&&prior.attempts<3) {
          const delivery={attempts:(prior?.attempts||0)+1,nextAt:Infinity};
          retryReadNotices.set(key,delivery);
          if(retryReadNotices.size>64)retryReadNotices.delete(retryReadNotices.keys().next().value);
          void Promise.resolve(notifyError({durationMs:null,sessionTitle:document.title,response:errorText,sourceUrl:location.href,
            recovery:Boolean(alert.querySelector('.text-chatgpt-recovery')),fingerprint,requestId,attemptId},
            'Состояние автоповтора не подтверждено; автоматическая отправка пока не разрешена')).then(result=>{
              // A positive failure of both outputs is the only permission to
              // report again. Unknown acknowledgements stay fenced.
              if(result?.ok===false&&result.retryable===true&&retryReadNotices.get(key)===delivery&&delivery.attempts<3) {
                delivery.nextAt=Date.now()+30000;
                if(runtimeAvailable())scheduleErrorCheck(30000);
              }
            }).catch(()=>{});
        }
        continue;
      }
      // Cancel a pending success notification for this failed attempt.
      const deferred=retryState().goalPreparationRetry;
      const sameUnadmitted=deferred&&!deferred.ready&&watchToken===deferred.watchToken&&Date.now()<deferred.deadlineAt&&
        deferred.attemptKey===`${promptKey}|${globalThis.__chatgptNotifierRequestId||globalThis.__chatgptNotifierAttemptId||''}`;
      const sameReady=deferred?.ready===true&&deferred.fingerprint===fingerprint&&
        watchToken===deferred.recheckToken&&Date.now()<deferred.deadlineAt&&
        deferred.attemptKey===`${promptKey}|${globalThis.__chatgptNotifierRequestId||globalThis.__chatgptNotifierAttemptId||''}`;
      const terminal=retryState().handoffGoalRetry;
      const sameTerminal=terminal&&watchToken===terminal.watchToken&&Date.now()<terminal.deadlineAt&&
        terminal.attemptKey===`${promptKey}|${globalThis.__chatgptNotifierRequestId||globalThis.__chatgptNotifierAttemptId||''}`;
      watchToken += 1;
      if(sameUnadmitted){deferred.fingerprint=fingerprint;deferred.watchToken=watchToken;}
      if(sameReady)deferred.recheckToken=watchToken;
      if(sameTerminal)terminal.watchToken=watchToken;
      answerWaitSlot.cancel();
      void routeError({
        durationMs: consumeDuration(),
        sessionTitle: document.title,
        response: errorText,
        sourceUrl:location.href,
        recovery: Boolean(alert.querySelector('.text-chatgpt-recovery')),
        fingerprint
      }, promptKey, alert);
    }
    if(retryReady)visibleErrors = next;
  }

  function scheduleErrorCheck(delay = ANSWER_CHECK_THROTTLE_MS) {
    if (errorScanTimer !== null) return;
    const scheduled = {};
    errorScanTimer = scheduled;
    // Background page timers may be throttled to a minute. Short waits in
    // the extension worker return through messaging instead of page timers.
    void runtimeMessage({type:'CHATGPT_WAIT',delayMs:delay}).then(result=>{
      if (errorScanTimer !== scheduled) return;
      errorScanTimer = null;
      if (result?.ok && runtimeAvailable()) checkErrors();
    });
  }

  errorObserver = new MutationObserver((records) => {
    wakePendingCompletionRecovery();
    if(['sending','awaiting-confirmation'].includes(handoffRecord?.stage))scheduleHandoffCheck();
    if(!replacingDraft&&draftRestorePath!==location.pathname)void restoreDraft(null,true).catch(()=>{});
    // Ignore unrelated streaming mutations unless an error is already visible
    // or an error component was inserted/changed.
    if (pendingDrafts.has(location.pathname) || visibleErrors.size || records.some((record) => {
      const target = record.target.nodeType === Node.ELEMENT_NODE ? record.target : record.target.parentElement;
      if (target?.closest(ERROR_SELECTOR)) return true;
      // A retained error can become visible hours later when its ancestor
      // loses hidden/style/class, without inserting or changing the alert.
      if(record.type==='attributes'&&target?.querySelector(ERROR_SELECTOR))return true;
      return Array.from(record.addedNodes).some((node) => node.nodeType === Node.ELEMENT_NODE &&
        (node.matches(ERROR_SELECTOR) || node.querySelector(ERROR_SELECTOR)));
    })) scheduleErrorCheck();
  });
  errorObserver.observe(document, {
    subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ['class', 'role', 'hidden', 'style', 'aria-hidden']
  });
  deferredTaskObserver=globalThis.ChatGPTDeferredTaskStatus?.create({document,getUrl:()=>location.href,alive:runtimeAvailable,
    readMetadata:({url})=>runtimeMessage({type:'CHATGPT_DEFERRED_PROBE',url}).then(reply=>reply?.snapshot??null),
    isGenerating:()=>isGenerating()&&currentErrors().length===0,
    onChange:event=>{
      const generating=event.phase==='resumed'&&isGenerating()&&currentErrors().length===0;
      if(generating)deferredObservedStart=Date.now();
      void runtimeMessage({type:'CHATGPT_DEFERRED_TASK',url:event.url,event:{...event,generating,startedAt:generating?deferredObservedStart:null}}).then(result=>{if(result?.ok)statusIndicator?.accept(result);});
      if(event.phase==='resumed'&&(isGenerating()||event.reason==='request-started'))scheduleActiveCompletionRecovery();
    }})||null;
  checkErrors();
  void resumeSavedHandoff();

  function composerActivity() {
    try {
      const root=pageRoot();
      if(Array.from(root.querySelectorAll(STOP_BUTTON_SELECTOR)).some(isElementVisible))return 'generating';
      const idle=sendButton()||Array.from(root.querySelectorAll(
        '[data-composer-body] button[aria-label="Start voice mode"], [data-composer-body] button[aria-label="Начать голосовой разговор"]'
      )).find(isElementVisible);
      if(idle&&!idle.disabled&&idle.getAttribute('aria-disabled')!=='true')return 'idle';
    } catch {}
    return 'unknown';
  }

  function isGenerating() {
    return composerActivity()==='generating';
  }

  function waitForAnswerBoundToLatestPrompt(isCurrent, attempt) {
    return new Promise((resolve) => {
      let settled = false;
      let observer = null;
      let watchdogId = null;
      let pollId = null;
      let throttleId = null;
      let frameId = null;
      let hiddenPoll = null, hiddenPollFailures = 0;
      let lastCheckAt = 0;
      let stableText = '';
      let stableSince = 0;
      let generationEndedAt = 0;
      let completionProbeBusy=false, lastCompletionProbeAt=0;
      const blockedProbeReasons=new Set();
      const startedAt = Date.now();

      const cleanupScheduledCheck = () => {
        if (throttleId !== null) {
          clearTimeout(throttleId);
          throttleId = null;
        }
        if (frameId !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(frameId);
          frameId = null;
        }
      };

      const finish = (text) => {
        if (settled) return;
        settled = true;
        hiddenPoll = null;
        document.removeEventListener('visibilitychange', onVisibilityChange);
        if (observer) observer.disconnect();
        observer = null;
        if (watchdogId !== null) clearInterval(watchdogId);
        if (pollId !== null) clearInterval(pollId);
        watchdogId = null;
        pollId = null;
        cleanupScheduledCheck();
        stableText = '';
        release();
        resolve(text);
      };
      const release = answerWaitSlot.replace(() => finish(null));

      let lastRebindCandidate='';
      const check = () => {
        if (settled) return;
        if (!runtimeAvailable()) { stopContext(); return; }
        if (!isCurrent()) { finish(null); return; }
        lastCheckAt = performance.now();
        const snapshot=latestPromptSnapshot();
        if (currentErrors().length) {
          checkErrors();
          // Request-start can precede mounting its new user turn. A retained
          // baseline error must not retire the new completion observer.
          if(attempt.promptKey&&snapshot?.promptKey===attempt.promptKey)finish(null);
          return;
        }

        if(!attempt.promptKey&&snapshot){
          const bound=bindAttemptPrompt(attempt,{...snapshot,url:attempt.url,attemptId:globalThis.__chatgptNotifierAttemptId});
          if(bound){attempt.promptKey=bound.promptKey;persistCompletionAttempt(attempt);void audit('completion.bound',{promptKey:attempt.promptKey,startedAt:attempt.startedAt});}
        }
        // Only unbound attempts expire. A confirmed long-running answer keeps
        // its observer until completion, stop, route change or a newer request.
        if (!attempt.promptKey && Date.now() - startedAt >= GENERATION_HARD_CAP_MS) {
          finish(null);
          return;
        }

        // The stop button is the authoritative "still working" signal. While it
        // is present ChatGPT is thinking or streaming, which is not completion.
        if (isGenerating()) {
          stableText = '';
          stableSince = 0;
          generationEndedAt = 0;
          return;
        }

        if(attempt.promptKey&&snapshot?.promptKey&&snapshot.promptKey!==attempt.promptKey&&
            snapshot.promptKey!==lastRebindCandidate&&!completionProbeBusy) {
          lastRebindCandidate=snapshot.promptKey;completionProbeBusy=true;
          void runtimeMessage({type:'CHATGPT_COMPLETION_CHECKPOINT',action:'restore',url:attempt.url}).then(result=>{
            const record=result?.ok&&result.record,latest=latestPromptSnapshot();
            if(!isCurrent()||settled||record?.state!=='active'||record.startedAt!==attempt.startedAt||
                record.requestId!==attempt.requestId||record.promptKey!==latest?.promptKey)return;
            attempt.promptKey=record.promptKey;attempt.baselineKey=record.baselineKey;
            stableText='';stableSince=0;
            void audit('completion.live_prompt_rebound',{promptKey:record.promptKey,startedAt:attempt.startedAt});
          }).finally(()=>{completionProbeBusy=false;});
          return;
        }

        const text = attempt.promptKey&&snapshot?.promptKey===attempt.promptKey?snapshot.response:'';
        if (!text) {
          stableText = '';
          stableSince = 0;
          // Native failures share the durable retry policy, including during startup.
          if(!retryStateReady())return;
          const promptKey=attempt.promptKey;
          const now=Date.now();
          if(!promptKey||snapshot?.promptKey!==promptKey||!attempt.requestId||
              completionProbeBusy||now-lastCompletionProbeAt<1000)return;
          completionProbeBusy=true;
          lastCompletionProbeAt=now;
          void runtimeMessage({type:'CHATGPT_COMPLETION_PROBE',url:attempt.url,
            startedAt:attempt.startedAt,requestId:attempt.requestId,boundPromptKey:promptKey})
            .then(async native=>{
              if(!isCurrent()||settled||isGenerating()||currentErrors().length||
                  !native?.ok||(native.reasoningFailed!==true&&native.terminalEmptyResponse!==true)||native.generating!==false||
                  native.isLatest!==true||native.isReadOnly!==false||native.promptKey!==promptKey)return;
              const latest=latestPromptSnapshot();
              if(latest?.promptKey!==promptKey||latest.response)return;
              finish(null);
              const response=native.terminalEmptyResponse?'Запрос завершился без ответа':'Обдумывание не удалось';
              await audit('error.detected',{error:response,action:'retry',promptKey,attemptId:attempt.id},true);
              if(!runtimeAvailable()||location.href!==attempt.url||
                  (globalThis.__chatgptNotifierAttemptId||'')!==attempt.id||
                  (globalThis.__chatgptNotifierRequestId||null)!==attempt.requestId||latestPromptSnapshot()?.promptKey!==promptKey)return;
              handleError({sourceUrl:attempt.url,sessionTitle:document.title,response,durationMs:Date.now()-attempt.startedAt},promptKey);
            }).catch(()=>{}).finally(()=>{completionProbeBusy=false;});
          return;
        }

        const now = Date.now();
        if (text !== stableText) {
          stableText = text;
          stableSince = now;
          return;
        }

        // Generation ended and the text stopped changing. Only now is the
        // answer actually finished, so a late repaint cannot cut it short.
        if (now - stableSince >= STREAM_SETTLE_MS && !completionProbeBusy && now-lastCompletionProbeAt>=1000) {
          completionProbeBusy=true;lastCompletionProbeAt=now;
          void runtimeMessage({type:'CHATGPT_COMPLETION_PROBE',url:attempt.url,startedAt:attempt.startedAt,requestId:attempt.requestId,boundPromptKey:attempt.promptKey})
            .then(native=>{
              if(!isCurrent()||settled)return;
              if(native?.ok===false){
                const reason=String(native.reason||'unknown');
                if(!blockedProbeReasons.has(reason)){blockedProbeReasons.add(reason);void audit('completion.probe_blocked',{promptKey:attempt.promptKey,startedAt:attempt.startedAt,reason});}
              }
              const latest=latestPromptSnapshot();
              if(latest?.promptKey!==attempt.promptKey||latest.response!==text||isGenerating()||currentErrors().length)return;
              const nativeFinal=native?.assistantKey===latest.assistantKey&&
                !!completedAttemptEvidence(attempt,{...native,attemptId:attempt.id});
              if(nativeFinal||(attempt.httpCompleted && native?.ok===false && native.reason==='native-turn-missing')){
                attempt.goalNativeVerified=nativeFinal;
                attempt.goalNativeUserId=nativeFinal&&typeof native.userId==='string'?native.userId:'';
                attempt.goalNativeMarkerPending=nativeFinal&&native.goalMarkerPending===true;
                attempt.goalNativeResponse=nativeFinal&&typeof native.goalResponse==='string'?native.goalResponse:null;
                void audit('completion.confirmed',{promptKey:attempt.promptKey,assistantKey:latest.assistantKey,startedAt:attempt.startedAt,proof:native?.ok?'native-final':'completed-transport'});
                sendCompletion(latest,attempt);
                finish(text);
              }
            }).catch(()=>{}).finally(()=>{completionProbeBusy=false;});
        }
      };

      const scheduleCheck = () => {
        if (!isCurrent()) { finish(null); return; }
        if (settled || throttleId !== null || frameId !== null) return;
        const elapsed = performance.now() - lastCheckAt;
        const delay = Math.max(0, ANSWER_CHECK_THROTTLE_MS - elapsed);
        throttleId = setTimeout(() => {
          throttleId = null;
          const run = () => {
            frameId = null;
            check();
          };
          if (document.visibilityState !== 'hidden' && typeof requestAnimationFrame === 'function') {
            frameId = requestAnimationFrame(run);
          } else {
            run();
          }
        }, delay);
      };

      // Timers in an inactive Chrome tab can be batched for a minute. Keep
      // one worker-backed wait outstanding while hidden so an otherwise idle
      // final answer can be observed without requiring a focus event. The
      // existing interval remains a fallback if messaging is unavailable.
      const scheduleHiddenPoll = () => {
        if (settled || hiddenPoll || document.visibilityState !== 'hidden' || !runtimeAvailable() || !isCurrent()) return;
        const token = {};
        hiddenPoll = token;
        void runtimeMessage({type:'CHATGPT_WAIT',delayMs:3000}).then(result=>{
          if (hiddenPoll !== token) return;
          hiddenPoll = null;
          if (settled || !runtimeAvailable() || !isCurrent() || document.visibilityState !== 'hidden') return;
          if (!result?.ok) {
            // Recover promptly from transient worker failures without an
            // unbounded fast-failure loop if messaging remains unavailable.
            if (++hiddenPollFailures <= 2) scheduleHiddenPoll();
            return;
          }
          hiddenPollFailures = 0;
          check();
          scheduleHiddenPoll();
        });
      };
      const onVisibilityChange = () => {
        if (document.visibilityState === 'hidden') scheduleHiddenPoll();
        else hiddenPoll = null;
      };
      document.addEventListener('visibilitychange', onVisibilityChange);

      const root = conversationObserverRoot();
      if (root && typeof MutationObserver === 'function') {
        observer = new MutationObserver(scheduleCheck);
        observer.observe(root, { childList: true, subtree: true, characterData: true });
      }

      // Interval fallback: background tabs freeze requestAnimationFrame, so the
      // observer chain alone can stall until the tab regains focus.
      pollId = setInterval(() => {
        check();
        // If bounded immediate retries failed, the interval is a later
        // recovery point rather than a permanently stopped worker chain.
        if (hiddenPollFailures > 2) hiddenPollFailures = 0;
        scheduleHiddenPoll();
      }, STREAM_POLL_MS);

      // Only counted once generation has ended, so a long reasoning phase is
      // not mistaken for the 30s "no answer text appeared" fallback.
      watchdogId = setInterval(() => {
        if (settled) return;
        if (!isCurrent()) { finish(null); return; }
        if (isGenerating()) {
          generationEndedAt = 0;
          return;
        }
        const now = Date.now();
        if (generationEndedAt === 0) generationEndedAt = now;
        if (now - generationEndedAt >= FINAL_TURN_WAIT_MS) check();
      }, STREAM_POLL_MS);

      check();
      scheduleHiddenPoll();
    });
  }

  function sendCompletion(snapshot, attempt) {
    const fingerprint = `${snapshot.promptKey}|${snapshot.assistantKey}|${snapshot.response.slice(0, 1000)}`;
    if(fingerprint===lastSentFingerprint||completionDelivery?.fingerprint===fingerprint)return;
    if(completionDelivery?.timer!=null)clearTimeout(completionDelivery.timer);
    const delivery={fingerprint,timer:null,count:0};completionDelivery=delivery;
    const current=()=>runtimeAvailable()&&completionDelivery===delivery&&completionAttempt===attempt&&
      attempt.token===watchToken&&attempt.path===location.pathname&&attempt.id===globalThis.__chatgptNotifierAttemptId&&
      attempt.requestId===(globalThis.__chatgptNotifierRequestId||null)&&!isGenerating()&&currentErrors().length===0&&
      latestPromptSnapshot()?.promptKey===snapshot.promptKey&&latestPromptSnapshot()?.response===snapshot.response;
    const payload={
      type: 'CHATGPT_RESPONSE_COMPLETE',
      attemptId:attempt.id,completionStartedAt:attempt.startedAt,requestId:attempt.requestId,
      url:location.href,
      durationMs: consumeDuration(),
      sessionTitle: document.title,
      response: snapshot.response,
      goalPromptKey:snapshot.promptKey,goalNativeVerified:attempt.goalNativeVerified===true,
      goalNativeResponse:attempt.goalNativeResponse??null,
      goalRawExact:snapshot.goalMarkerExact===true,goalNativeMarkerPending:attempt.goalNativeMarkerPending===true,goalNativeUserId:attempt.goalNativeUserId||'',
      fingerprint,
      completionKey: snapshot.assistantKey
        ? `${snapshot.promptKey}|${snapshot.assistantKey}`
        : '',
      dismissOnReturn: false
    };
    const deliver=async()=>{
      delivery.timer=null;
      if(!current()){if(completionDelivery===delivery)completionDelivery=null;return;}
      delivery.count++;
      void audit('completion.delivery_started',{promptKey:snapshot.promptKey,startedAt:attempt.startedAt});
      let result;try{result=await runtimeMessage(payload);}catch{}
      if(!current())return;
      void audit('completion.delivery_result',{reason:result?.ok===true?'acknowledged':result?.ok===false?'rejected':'no-ack'});
      if(result?.ok===true){lastSentFingerprint=fingerprint;completionDelivery=null;return;}
      if(delivery.count<3&&result?.retryable===true)delivery.timer=setTimeout(()=>void deliver(),delivery.count===1?1000:5000);
      // Keep the local fence after unknown ACK or exhausted attempts. A new
      // request replaces it; an uncertain OS notification must not be replayed.
    };
    void deliver();
    deferredTaskObserver?.refresh();
    void renameHandoff();
  }

  // Late first-turn allocation can mount after the startup polling grace.
  // Reuse native checkpoint validation on DOM activity, without idle polling.
  function wakePendingCompletionRecovery() {
    if(completionAttempt||completionRecoveryInFlight||completionRecoveryTimer!==null||!globalThis.__chatgptNotifierAttemptId||
        !runtimeAvailable()||Date.now()-completionRecoveryLastProbeAt<5000)return;
    scheduleActiveCompletionRecovery(false);
  }

  function scheduleActiveCompletionRecovery(allowStartupGrace=true) {
    if(completionRecoveryTimer!==null)clearTimeout(completionRecoveryTimer);
    const id=globalThis.__chatgptNotifierAttemptId,path=location.pathname,token=watchToken;
    const scheduledAt=Date.now();
    let observedGeneration=false;
    const retry=async()=>{
      completionRecoveryTimer=null;
      if(!runtimeAvailable()||id!==globalThis.__chatgptNotifierAttemptId||path!==location.pathname||token!==watchToken)return;
      completionRecoveryLastProbeAt=Date.now();
      completionRecoveryInFlight=true;
      let recovered=false,pendingRestore=false;
      try{
        if(!completionAttempt||completionAttempt.path!==location.pathname||!isGenerating()){
          const restored=await restoreCompletionCheckpoint();recovered=restored===true;pendingRestore=restored==='pending'||Boolean(globalThis.__chatgptNotifierAttemptId);
        }
        if(!recovered)recovered=await recoverActiveCompletion()===true;
      }catch{}finally{completionRecoveryInFlight=false;}
      const generating=isGenerating();
      observedGeneration ||= generating;
      // Keep observing a long-running request through temporary probe failures.
      // Before controls mount, allow only a short startup grace period.
      if(!recovered&&!currentErrors().length&&(generating||pendingRestore||Boolean(id)))
        completionRecoveryTimer=setTimeout(retry,generating||allowStartupGrace&&!observedGeneration&&Date.now()-scheduledAt<30000?(Date.now()-scheduledAt<5000?1000:5000):300000);
    };
    void retry();
  }

  async function recoverActiveCompletion() {
    if(!runtimeAvailable()||!isGenerating()||currentErrors().length)return;
    const id=globalThis.__chatgptNotifierAttemptId,startedAt=globalThis.__chatgptNotifierRequestStartedAt;
    const path=location.pathname,token=watchToken,snapshot=latestPromptSnapshot();
    if(!id||!snapshot?.promptKey)return;
    const native=await runtimeMessage({type:'CHATGPT_COMPLETION_PROBE',url:location.origin+path,startedAt,requestId:globalThis.__chatgptNotifierRequestId||null});
    if(!runtimeAvailable()||path!==location.pathname||token!==watchToken||id!==globalThis.__chatgptNotifierAttemptId||
        startedAt!==globalThis.__chatgptNotifierRequestStartedAt||latestPromptSnapshot()?.promptKey!==snapshot.promptKey||
        !native?.ok||native.promptKey!==snapshot.promptKey||native.turnStatus!=='in_progress'||native.isLatest!==true||native.isReadOnly!==false||native.hasError!==false||!native.generating)return;
    armForCurrentPrompt({resumed:true,nativeProgress:true});
    return true;
  }

  function persistCompletionAttempt(attempt) {
    const metadata={type:'CHATGPT_COMPLETION_CHECKPOINT',action:'update',url:attempt.url,startedAt:attempt.startedAt,requestId:attempt.requestId,
      baselineKey:attempt.baselineKey,promptKey:attempt.promptKey,httpCompleted:attempt.httpCompleted};
    attempt.checkpointWrite=(attempt.checkpointWrite||Promise.resolve()).then(()=>runtimeMessage(metadata)).catch(()=>null);
  }

  async function reconcileLegacyCompletionStatus() {
    const result=await runtimeMessage({type:'CHATGPT_RECONCILE_LEGACY_HANDOFF_STATUS',url:location.href});
    if(runtimeAvailable()&&result?.changed)statusIndicator?.accept(result);
  }

  async function reconcileFailedCompletionLoading() {
    const path=location.pathname,id=globalThis.__chatgptNotifierAttemptId,requestId=globalThis.__chatgptNotifierRequestId||null;
    for(let check=0;check<8;check++) {
      if(!runtimeAvailable()||path!==location.pathname||id!==globalThis.__chatgptNotifierAttemptId||requestId!==(globalThis.__chatgptNotifierRequestId||null))return;
      const result=await runtimeMessage({type:'CHATGPT_RECONCILE_FAILED_COMPLETION',url:location.href});
      if(!runtimeAvailable()||path!==location.pathname||id!==globalThis.__chatgptNotifierAttemptId||requestId!==(globalThis.__chatgptNotifierRequestId||null))return;
      if(result?.changed){
        statusIndicator?.accept(result);
        if(completionAttempt?.id===id&&completionAttempt.requestId===requestId){watchToken+=1;answerWaitSlot.cancel();completionAttempt=null;}
        return;
      }
      if(!result?.pending)return;
      await sleepUntilNextCheck();
    }
  }

  async function restoreCompletionCheckpoint() {
    const path=location.pathname,token=watchToken,initial=globalThis.__chatgptNotifierAttemptId,initialRequestId=globalThis.__chatgptNotifierRequestId;
    const result=await runtimeMessage({type:'CHATGPT_COMPLETION_CHECKPOINT',action:'restore',url:location.href});
    if(!runtimeAvailable()||path!==location.pathname||token!==watchToken||initial!==globalThis.__chatgptNotifierAttemptId||initialRequestId!==globalThis.__chatgptNotifierRequestId)return;
    if(result?.detached?.changed){watchToken+=1;answerWaitSlot.cancel();completionAttempt=null;return true;}
    if(result?.rollback?.changed){
      statusIndicator?.accept(result.rollback);
      if(completionAttempt){watchToken+=1;answerWaitSlot.cancel();completionAttempt=null;}
      return true;
    }
    if(result?.pending)return 'pending';
    const record=result?.ok&&result.record;
    if(!record||record.url!==(ChatGPTHandoffTitle.chatUrl(location.href)||location.origin+'/')||record.state!=='active'||typeof record.baselineKey!=='string'||
        !Number.isFinite(record.startedAt)||record.attemptId!==String(record.startedAt))return;
    if(initial&&initial!==record.attemptId&&(!Number.isFinite(Number(initial))||Number(initial)>record.startedAt))return;
    globalThis.__chatgptNotifierAttemptId=record.attemptId;
    globalThis.__chatgptNotifierRequestStartedAt=record.startedAt;
    globalThis.__chatgptNotifierRequestId=record.requestId||null;
    globalThis.__chatgptNotifierRequestReceipt=record.receipt||null;
    // The request may have started before this content script was restored.
    // An unresolved checkpoint keeps the loading indicator until the exact
    // request completes or fails; it does not authorize a send.
    if(record.requestId&&record.httpCompleted!==true&&!record.requestFailedAt)
      activeStatusRequest={path,startedAt:record.startedAt};
    void statusIndicator?.refresh();
    armForCurrentPrompt({restored:record});
    void audit('completion.checkpoint_restored',{promptKey:record.promptKey,startedAt:record.startedAt,bound:Boolean(record.promptKey)});
    return true;
  }

  function armForCurrentPrompt(options={}) {
    const id=globalThis.__chatgptNotifierAttemptId;
    const startedAt=globalThis.__chatgptNotifierRequestStartedAt;
    const requestId=globalThis.__chatgptNotifierRequestId||null;
    if(completionAttempt&&completionAttempt.id===id&&completionAttempt.requestId===requestId&&completionAttempt.token===watchToken&&completionAttempt.path===location.pathname&&!options.resumed){
      if(options.completed){completionAttempt.httpCompleted=true;persistCompletionAttempt(completionAttempt);}
      return;
    }
    const intent=completionSendIntent;
    if(!intent&&!options.resumed&&!options.restored)return;
    if(options.resumed&&!options.nativeProgress)return;
    if(!options.resumed&&!options.restored&&(intent.path!==location.pathname||!Number.isFinite(startedAt)||startedAt<intent.at||startedAt-intent.at>10000))return;
    completionSendIntent=null;
    const snapshot=latestPromptSnapshot();
    const attempt={id,requestId,startedAt,token:watchToken,path:location.pathname,url:ChatGPTHandoffTitle.chatUrl(location.href)||location.origin+'/',
      baselineKey:options.restored?options.restored.baselineKey:options.resumed?'':intent.baselineKey,promptKey:options.restored?options.restored.promptKey:options.resumed?snapshot?.promptKey||'':'',httpCompleted:Boolean(options.completed||options.restored?.httpCompleted)};
    if(!id)return;
    completionAttempt=attempt;
    persistCompletionAttempt(attempt);
    const isCurrent=()=>{
      if(!runtimeAvailable()){stopContext();return false;}
      if(attempt.path==='/'&&/^\/c\//.test(location.pathname)){attempt.path=location.pathname;attempt.url=location.origin+location.pathname;persistCompletionAttempt(attempt);}
      return completionAttempt===attempt&&attempt.token===watchToken&&attempt.path===location.pathname&&
        attempt.id===globalThis.__chatgptNotifierAttemptId&&attempt.startedAt===globalThis.__chatgptNotifierRequestStartedAt&&attempt.requestId===(globalThis.__chatgptNotifierRequestId||null);
    };
    void waitForAnswerBoundToLatestPrompt(isCurrent,attempt);
  }

  function isStopButton(node) {
    if (!(node instanceof Element)) return false;
    return Boolean(node.closest(STOP_BUTTON_SELECTOR));
  }

  document.addEventListener('click', (event) => {
    if (!isStopButton(event.target)) return;
    if (stoppingRecovery && !event.isTrusted) return;
    if(event.isTrusted){
      const stoppedUrl=ChatGPTHandoffTitle.chatUrl(location.href)||
        (location.origin==='https://chatgpt.com'&&location.pathname==='/'?'https://chatgpt.com/':''),
        stoppedAt=Number.isFinite(globalThis.__chatgptNotifierRequestStartedAt)&&globalThis.__chatgptNotifierRequestStartedAt>0
          ?globalThis.__chatgptNotifierRequestStartedAt:
          typeof globalThis.__chatgptNotifierAttemptId==='string'&&/^\d+(?:\.\d+)?$/.test(globalThis.__chatgptNotifierAttemptId)
            ?Number(globalThis.__chatgptNotifierAttemptId):NaN,
        stoppedId=globalThis.__chatgptNotifierRequestId;
      if(stoppedUrl&&Number.isFinite(stoppedAt)&&stoppedAt>0&&typeof stoppedId==='string'&&stoppedId)
        manuallyStoppedRequest={url:stoppedUrl,startedAt:stoppedAt,requestId:stoppedId};
      void runtimeMessage({type:'CHATGPT_GOAL_MANUAL',url:location.href});
      const generation=statusIndicator?.loadingGeneration?.(),captured=globalThis.__chatgptNotifierRequestReceipt;
      const exact=!generation||generation.startedAt===stoppedAt&&generation.startReceipt?.epoch===captured?.epoch&&generation.startReceipt?.order===captured?.order;
      void runtimeMessage({type:'CHATGPT_GENERATION_STOPPED',url:location.href,startedAt:generation?.startedAt||deferredObservedStart||Number(globalThis.__chatgptNotifierAttemptId),
        requestId:exact?globalThis.__chatgptNotifierRequestId||null:null,startReceipt:generation?.startReceipt||null});
    }
    // A manual stop is not a successful completion. The next conversation
    // request will arm the watcher again.
    watchToken += 1;
    answerWaitSlot.cancel();
    suppressUntilEpoch = Date.now() + 1500;
  }, { capture: true, signal: listeners.signal });

  function onRuntimeMessage(message,sender,sendResponse) {
    if(!runtimeAvailable())return;
    if(message?.type==='CHATGPT_ERROR_RECHECK') {
      const url=ChatGPTHandoffTitle.chatUrl(location.href);
      if(!url||url!==message.url){sendResponse?.({ok:false});return;}
      sendResponse?.({ok:true});
      // An earlier worker wait may have lost its response during suspension.
      // This browser-owned tick is already scheduled: inspect now, invalidate
      // only that pending scan, and leave all retry/send fences untouched.
      errorScanTimer=null;
      retryStateReady(true);
      checkErrors();
      // Discover a newly completed Goal reply even if an earlier observation
      // chain ended. Reuse the browser wake; all native/send guards stay in force.
      void recoverGoalState();
      // Rename readiness can arrive after completion without focus or a DOM
      // change. Reuse the existing browser tick and the worker's retry budget.
      void renameHandoff();
      return;
    }
    if(message?.type==='CHATGPT_HANDOFF_NAVIGATION_READY'){
      sendResponse?.({ok:true});
      void resumeHandoffSourceNavigation(message).catch(cause=>notifyOperationWarning({sourceUrl:message.url,sessionTitle:document.title,response:String(cause.message||cause)},'Переход в новый чат остановлен'));
      return;
    }
    if(message?.type==='CHATGPT_GOAL_MARKER_PENDING'){
      if(ChatGPTHandoffTitle.chatUrl(location.href)===message.url)void recoverGoalState();
      sendResponse?.({ok:true});return;
    }
    if(message?.type==='CHATGPT_HANDOFF_SUPERSEDED'){
      if(message.id===handoffRecord?.id&&ChatGPTHandoffTitle.chatUrl(location.href)===message.url){
        handoffRecord={...handoffRecord,stage:'superseded'};
        if(message.recheck===true){retryState().terminalHandled=false;visibleErrors.clear();scheduleErrorCheck(0);}
      }
      sendResponse?.({ok:true});return;
    }
    if(message?.type==='CHATGPT_GOAL_READINESS') {
      const editor=composer();
      const idle=ChatGPTHandoffTitle.chatUrl(location.href)===message.url&&
        !isGenerating()&&!currentErrors().length&&!replacingDraft&&
        !pendingDrafts.has(location.pathname)&&
        !handoffBusy&&!['navigating','preparing','sending','awaiting-confirmation'].includes(handoffRecord?.stage)&&
        !!editor&&isElementVisible(editor)&&!composerHasAttachments(editor);
      sendResponse?.({ok:true,idle,reason:idle?'':'Чат занят, не завершён ручной ответ или имеется черновик/вложение'});
      return;
    }
    if(message?.type==='CHATGPT_GOAL_DISPATCH') {
      if(!message.url||ChatGPTHandoffTitle.chatUrl(location.href)!==message.url){
        sendResponse?.({ok:false});
        return;
      }
      sendResponse?.({ok:true});
      // A second operation must wait for cleanup of a cancelled preparation.
      // Both operations independently require a fresh worker-owned grant.
      goalDispatchQueue=goalDispatchQueue.catch(()=>{}).then(async()=>{
        goalDispatchBusy=true;
        await dispatchGoal(message);
      });
      return;
    }
    if(message?.type==='CHATGPT_STATUS_TICK'){sendResponse?.({ok:statusIndicator?.tick(message)||false});return;}
    if(message?.type==='CHATGPT_STATUS_CHANGED') {if(statusIndicator?.accept(message))returnedPageUrl='';}
    if(message?.type==='CHATGPT_CONVERSATION_REQUEST_STARTED'&&message.replayBinding) {
      const binding=message.replayBinding;
      if(!binding.targetUrl||ChatGPTHandoffTitle.chatUrl(location.href)!==binding.targetUrl||
          binding.startedAt!==message.startedAt||binding.requestId!==message.requestId||
          globalThis.__chatgptNotifierRequestStartedAt!==binding.startedAt||
          globalThis.__chatgptNotifierRequestId!==binding.requestId||
          manuallyStoppedRequest&&(manuallyStoppedRequest.url===binding.targetUrl||manuallyStoppedRequest.url===binding.sourceUrl)&&
            manuallyStoppedRequest.startedAt===binding.startedAt&&
            manuallyStoppedRequest.requestId===binding.requestId) {
        sendResponse?.({ok:false,reason:'stale-replay-binding'});return;
      }
    }
    if(message?.type==='CHATGPT_CONVERSATION_REQUEST_STARTED')confirmManualStatusIntent(message.startedAt,message.requestId);
    const currentRequest=message?.startedAt===globalThis.__chatgptNotifierRequestStartedAt&&(!globalThis.__chatgptNotifierRequestId||message.requestId===globalThis.__chatgptNotifierRequestId);
    if(currentRequest&&message?.type==='CHATGPT_CONVERSATION_REQUEST_STARTED')
      activeStatusRequest={path:location.pathname,startedAt:message.startedAt};
    if(currentRequest&&['CHATGPT_CONVERSATION_REQUEST_COMPLETED','CHATGPT_CONVERSATION_REQUEST_FAILED'].includes(message?.type))
      activeStatusRequest=null;
    if(message?.type==='CHATGPT_CONVERSATION_REQUEST_STARTED'&&currentRequest){deferredObservedStart=0;deferredTaskObserver?.requestStarted(message.startedAt);armForCurrentPrompt();}
    if(message?.type==='CHATGPT_HANDOFF_ROUTE_CHANGED'){void inlineGoal?.refresh();scheduleActiveCompletionRecovery();deferredTaskObserver?.refresh();void statusIndicator?.refresh();notifyPageReturned();void restoreDraft(null,true).catch(()=>{});}
    if (runtimeAvailable() && message?.type === 'CHATGPT_CONVERSATION_REQUEST_COMPLETED'&&currentRequest){deferredTaskObserver?.refresh();armForCurrentPrompt({completed:true});}
    if(message?.type==='CHATGPT_CONVERSATION_REQUEST_FAILED'&&currentRequest){armForCurrentPrompt();void reconcileFailedCompletionLoading().catch(()=>{});}
    if(runtimeAvailable()&&['CHATGPT_HANDOFF_ROUTE_CHANGED','CHATGPT_CONVERSATION_REQUEST_COMPLETED'].includes(message?.type))scheduleHandoffCheck();
    if(runtimeAvailable()&&['CHATGPT_HANDOFF_ROUTE_CHANGED','CHATGPT_CONVERSATION_REQUEST_STARTED','CHATGPT_CONVERSATION_REQUEST_COMPLETED','CHATGPT_CONVERSATION_REQUEST_FAILED'].includes(message?.type))void recoverGoalState();
  }
  try { chrome.runtime.onMessage.addListener(onRuntimeMessage); } catch { stopContext(); }
  const initialDraftRecovery=restoreDraft(null,true).catch(()=>{});
  const initialCompletionRecovery=restoreCompletionCheckpoint().catch(()=>{}).finally(()=>{
    if(!runtimeAvailable())return;void reconcileLegacyCompletionStatus().catch(()=>{});if(!completionAttempt)scheduleActiveCompletionRecovery();
  });
  void Promise.all([initialDraftRecovery,initialCompletionRecovery]).then(()=>{
    if(runtimeAvailable())return recoverGoalState();
  }).catch(()=>{});
})();
