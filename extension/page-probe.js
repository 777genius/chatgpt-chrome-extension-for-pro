'use strict';

// Read an endpoint already used by this page; never start or resume a stream.
async function inspectObservedStreamStatus(expectedUrl) {
  try {
    if(location.origin+location.pathname!==expectedUrl)return {ok:false};
    const id=location.pathname.match(/^\/c\/([a-z0-9-]+)$/)?.[1];
    if(!id)return {ok:false};
    const path='/backend-api/conversation/'+id+'/stream_status';
    const observed=performance.getEntriesByType('resource').map(x=>x.name).findLast(value=>{
      try {const u=new URL(value);return u.origin===location.origin&&u.pathname===path;}catch{return false;}
    });
    if(!observed)return {ok:false};
    const response=await fetch(observed,{method:'GET',credentials:'same-origin',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(10000)});
    if(!response.ok)return {ok:false};
    const value=await response.json();
    return {ok:location.origin+location.pathname===expectedUrl&&value?.status==='COMPLETE'};
  } catch {return {ok:false};}
}

// Serialized into ChatGPT's MAIN world by chrome.scripting. No closure state,
// cookies or network requests. Rendered native action identities take priority.
function inspectChatError(alertIndex = 0, captureHistory = false, recoveryAction = null, expectedUrl = '', expectedPromptKey = '', expectedRecoveryBinding = null, captureRetryHistory = false) {
  const alert = document.querySelectorAll('aside[role="alert"].text-danger, [role="status"]:has(.text-chatgpt-recovery)')[alertIndex];
  const button = alert?.querySelector('button');
  const origin = button || alert;
  if (!origin) return { action: 'unknown', messages: [] };
  const fiberKey = Object.keys(origin).find((key) => key.startsWith('__reactFiber$'));
  let fiber = fiberKey && origin[fiberKey];
  const messageIds = new Set();
  const visited = new Set();
  function inspectElement(value, depth = 0) {
    if (!value || typeof value !== 'object' || depth > 12 || visited.has(value)) return;
    visited.add(value);
    if (Array.isArray(value)) {
      value.forEach((item) => inspectElement(item, depth + 1));
    } else {
      if (typeof value.props?.id === 'string') messageIds.add(value.props.id);
      inspectElement(value.props?.children, depth + 1);
    }
  }
  let entries = null;
  let historyReady = null;
  let historyBound = false;
  let historyNativeState = null;
  let recoveryEntry = null;
  let inputDeliveryError = false,inputDeliveryEntry=null;
  const redEntries=new Map(),boundRedIds=new Set();
  const rowKey=node=>node?.getAttribute('data-content-search-turn-key')||node?.getAttribute('data-testid');
  function visibleNative(node) {
    if(!node?.isConnected||!node.getClientRects?.().length||node.closest('[hidden],[inert],[aria-hidden="true"],[data-app-shell-active-page="false"]'))return false;
    if(typeof getComputedStyle==='function')for(let current=node;current;current=current.parentElement){
      const style=getComputedStyle(current);
      if(style.display==='none'||style.visibility==='hidden'||style.visibility==='collapse')return false;
    }
    return true;
  }
  function boundRow(candidate) {
    if(!candidate?.id)return null;
    const first=candidate.turn?.items?.[0],firstId=first?.type==='user-message'?first.messageId:null;
    const scope=document.querySelector('[data-app-shell-active-page="true"]')||document;
    const rows=Array.from(scope.querySelectorAll('[data-content-search-turn-key],[data-testid^="conversation-turn-"]')).filter(node=>
      visibleNative(node)&&(rowKey(node)===candidate.id||Boolean(firstId)&&rowKey(node)===firstId));
    // A malformed alias is still a conflicting visible candidate. Validate
    // native identity only after establishing a unique row key.
    if(rows.length!==1)return null;
    const row=rows[0];
    if(rowKey(row)===candidate.id)return row;
    const unit=row.querySelector('[data-chatgpt-search-unit-key$=":user"]');
    const ids=new Set((unit?.getAttribute('data-chatgpt-search-message-ids')||'').split(/\s+/).filter(Boolean));
    return unit?.getAttribute('data-chatgpt-search-unit-key')===firstId+':0:user'&&ids.size===1&&ids.has(firstId)?row:null;
  }
  function userTime(candidate,index=null) {
    const users=(candidate?.turn?.items||[]).filter(item=>item.type==='user-message');
    const at=index===null?users.length-1:index,times=(candidate?.timestampTurns||[]).filter(item=>item.role==='user');
    return Number.isFinite(users[at]?.sentAtMs)?users[at].sentAtMs:
      users.length===times.length&&Number.isFinite(times[at]?.sentAtMs)?times[at].sentAtMs:null;
  }
  const alertContainer=alert.closest('[data-content-search-turn-key],[data-testid^="conversation-turn-"]');
  const errorCopy=alert.cloneNode(true);
  errorCopy.querySelectorAll('button,[role="button"],[aria-hidden="true"]').forEach(node=>node.remove());
  const visibleError=String(errorCopy.textContent||'').replace(/\s+/g,' ').trim();
  // Inspect the rendered button subtree only: scanning the component source
  // would match all possible error actions, including inactive branches.
  for (let i = 0; fiber && i < 80; i += 1, fiber = fiber.return) {
    const props = fiber.memoizedProps || {};
    if (i < 9) inspectElement(props.children);
    if (captureHistory && Array.isArray(props.entries)) {
      entries = props.entries;
      historyReady = null;
      // ChatGPT has two observed native contracts. An absent error field is
      // unknown; only explicit false (legacy) or null (modern) proves no error.
      // Conflicting contracts must never release a partial history capture.
      const legacyErrorKnown=Object.hasOwn(props,'hasLoadError');
      const modernErrorKnown=Object.hasOwn(props,'loadError');
      const noLoadError=legacyErrorKnown
        ? props.hasLoadError===false&&(!modernErrorKnown||props.loadError===null)
        : modernErrorKnown&&props.loadError===null;
      historyNativeState={fetching:typeof props.isConversationFetching==='boolean'?props.isConversationFetching:null,
        loading:typeof props.isConversationLoading==='boolean'?props.isConversationLoading:null,
        loadError:noLoadError?false:props.hasLoadError===true||modernErrorKnown&&props.loadError!=null?true:null};
      const pageId=typeof location==='object'?location.pathname.split('/').at(-1):'';
      const boundHistory=props.conversationId===pageId ||
        /^local-chatgpt:[a-z0-9-]+$/.test(props.conversationId||'') &&
        props.composerConversationId===props.conversationId && props.scrollStateConversationId===pageId;
      historyBound=props.isChatConversation===true&&boundHistory;
      if (props.isChatConversation === true && boundHistory &&
          typeof props.isConversationFetching === 'boolean' && typeof props.isConversationLoading === 'boolean') {
        historyReady = !props.isConversationFetching && !props.isConversationLoading && noLoadError;
      }
    }
    const entry=props.entry;
    const candidate=entry?.isMostRecentTurn===true?entry:Array.isArray(props.entries)?props.entries.at(-1):null;
    if(candidate?.isMostRecentTurn===true&&candidate.isReadOnly===false)recoveryEntry=candidate;
    for(const redCandidate of [entry,Array.isArray(props.entries)?props.entries.at(-1):null]) {
      if(!redCandidate?.id)continue;
      if(alertContainer&&boundRow(redCandidate)===alertContainer)boundRedIds.add(redCandidate.id);
      // Retain every copy of the bound native aggregate, including a copy
      // whose first-message alias changed. Ignoring it would hide a conflict.
      const items=redCandidate.turn?.items||[];
      const users=items.filter(item=>item.type==='user-message').map(item=>item.messageId??null);
      const assistant=items.filter(item=>item.type==='assistant-message'&&typeof item.messageId==='string'&&item.messageId).at(-1)?.messageId||null;
      const signature=JSON.stringify([redCandidate.id,redCandidate.isMostRecentTurn,redCandidate.isReadOnly,
        redCandidate.turn?.status,users,assistant,userTime(redCandidate)]);
      redEntries.set(signature,redCandidate);
    }
    // Active-turn input delivery errors may omit the retry button altogether.
    // Bind to the native latest writable turn and its exact rendered error;
    // Visible wording without this native binding never authorizes recovery.
    if(i<16 && entry?.id&&alertContainer&&boundRow(entry)===alertContainer && entry.isMostRecentTurn===true && entry.isReadOnly===false &&
        entry.showRequestUserInputStatus===true && entry.showPendingLoadingMessage===false &&
        ['in_progress','complete'].includes(entry.turn?.status) && typeof entry.errorMessage==='string' &&
        entry.errorMessage.replace(/\s+/g,' ').trim()===visibleError && visibleError) {inputDeliveryError=true;inputDeliveryEntry=entry;}
  }
  // Preserve this exact observed terminal server message even when the native
  // container also offers Retry. Other wording never establishes a length limit.
  const knownButtonlessLengthError='Вы достигли максимальной длины этого обсуждения, но можете продолжить обсуждение, начав новый чат.';
  const root=document.querySelector('[data-app-shell-active-page="true"]')||document;
  const newerUser=Array.from(root.querySelectorAll('[data-chatgpt-search-unit-key$=":user"], [data-message-author-role="user"], [data-turn="user"]'))
    .some(node=>visibleNative(node)&&(alert.contains(node)||Boolean(alert.compareDocumentPosition(node)&4)));
  const matchingRedEntries=[...redEntries.values()].filter(candidate=>boundRedIds.has(candidate.id));
  const nativeRedEntry=boundRedIds.size===1&&matchingRedEntries.length===1?matchingRedEntries[0]:null;
  if(inputDeliveryError&&(!nativeRedEntry||!root.contains(alert)||!visibleNative(alert)||newerUser||
      alert.closest('.markdown,pre,code,[data-markdown-text-style="assistant-message"]'))){inputDeliveryError=false;inputDeliveryEntry=null;}
  const nativeRedSurface=Boolean(alert.matches('aside[role="alert"].text-danger')&&root.contains(alert)&&visibleNative(alert)&&
    !alert.closest('.markdown,pre,code,[data-markdown-text-style="assistant-message"]')&&!newerUser&&
    nativeRedEntry?.isMostRecentTurn===true&&nativeRedEntry.isReadOnly===false&&['in_progress','complete'].includes(nativeRedEntry.turn?.status)&&
    // A user-less red banner needs the exact input-delivery flags. Scheduled
    // assistant-only reconnect surfaces keep their separate native contract.
    (inputDeliveryError||(nativeRedEntry.turn?.items||[]).some(item=>item.type==='user-message'&&item.messageId)));
  const knownLengthLimit=(inputDeliveryError||nativeRedSurface)&&visibleError===knownButtonlessLengthError;
  const recoverySurface = alert.matches('[role="status"]:has(.text-chatgpt-recovery)');
  const action = messageIds.has('chatgptConversations.responseError.startNewChat') ? 'new-chat'
    : knownLengthLimit ? 'new-chat'
    : messageIds.has('chatgptConversations.responseError.retry') ? 'retry'
    : recoverySurface || inputDeliveryError || nativeRedSurface ? 'retry' : 'unknown';
  // A terminal classification is not proof that its local button navigates.
  // An explicit Retry must not be clicked as New Chat; ambiguous controls
  // are refused instead of guessing from their label.
  const localNavigation=action==='new-chat'&&button&&
    (!messageIds.has('chatgptConversations.responseError.startNewChat')||messageIds.has('chatgptConversations.responseError.retry'))
    ?{localNavigation:messageIds.has('chatgptConversations.responseError.retry')&&!messageIds.has('chatgptConversations.responseError.startNewChat')?'retry':'unverified'}:{};
  if(nativeRedSurface)recoveryEntry=nativeRedEntry;
  const deliveryTimestamp=userTime(nativeRedSurface?nativeRedEntry:inputDeliveryEntry);
  const deliveryUserSentAtMs=Number.isFinite(deliveryTimestamp)?deliveryTimestamp:null;
  const nativeUsers=(recoveryEntry?.turn?.items||[]).filter(item=>item.type==='user-message');
  const nativeAssistant=(recoveryEntry?.turn?.items||[]).filter(item=>item.type==='assistant-message'&&typeof item.messageId==='string'&&item.messageId).at(-1);
  const nativeUser=nativeUsers.at(-1);
  const recoveryContainer=alert.closest('[data-content-search-turn-key],[data-testid^="conversation-turn-"]');
  const recoveryBinding=(recoverySurface||nativeRedSurface)&&recoveryContainer&&boundRow(recoveryEntry)===recoveryContainer&&recoveryEntry?.id&&(nativeUser?.messageId||nativeAssistant)&&(!nativeUser||nativeUser.messageId)?{
    kind:nativeUsers.length?'user':'assistant-only',url:location.origin+location.pathname,entryId:recoveryEntry.id,
    assistantId:nativeAssistant?.messageId||null,userId:nativeUser?.messageId||null}:null;
  if (recoveryAction === 'stop-recovery'||recoveryAction==='inspect-recovery') {
    const root = document.querySelector('[data-app-shell-active-page="true"]') || document;
    const chatRoute=value=>{try{const u=new URL(value);return u.origin==='https://chatgpt.com'?u.origin+(u.pathname==='/'?'/':u.pathname.replace(/\/$/,'')):'';}catch{return '';}};
    if (!chatRoute(expectedUrl)||chatRoute(location.href)!==chatRoute(expectedUrl) || !root.contains(alert) || !alert.getClientRects().length ||
        !(recoverySurface||nativeRedSurface&&action==='retry'&&recoveryBinding&&expectedRecoveryBinding)) {
      return {ok:false,reason:'Статус прерванного соединения не подтверждён'};
    }
    const visibleRecoveryNode=node=>Boolean(node?.isConnected&&node.getClientRects().length&&!node.closest('[inert],[aria-hidden="true"],[data-app-shell-active-page="false"]'));
    const latestUser = Array.from(root.querySelectorAll('[data-chatgpt-search-unit-key$=":user"], [data-message-author-role="user"], [data-turn="user"]')).filter(visibleRecoveryNode).at(-1);
    const latestUserKey=latestUser?.getAttribute('data-testid')||latestUser?.getAttribute('data-chatgpt-search-unit-key');
    const sameRecovery=Boolean(recoveryBinding&&expectedRecoveryBinding&&
      ['kind','url','entryId','userId'].every(key=>(recoveryBinding[key]??null)===(expectedRecoveryBinding[key]??null))&&
      (recoveryBinding.kind==='user'&&Boolean(recoveryBinding.userId)||
        recoveryBinding.assistantId===expectedRecoveryBinding.assistantId));
    const assistantOnly=sameRecovery&&recoveryBinding.kind==='assistant-only'&&!latestUser&&expectedPromptKey===location.pathname;
    if(expectedRecoveryBinding&&!sameRecovery)return {ok:false,reason:'Нативный ответ перед восстановлением изменился'};
    if(expectedPromptKey&&!assistantOnly&&(!latestUserKey||location.pathname+'|'+latestUserKey!==expectedPromptKey))return {ok:false,reason:'Запрос пользователя перед остановкой изменился'};
    if (latestUser && (alert.contains(latestUser) || (alert.compareDocumentPosition(latestUser) & 4))) return {ok:false,reason:'Обнаружен более новый запрос пользователя'};
    // This stop icon was verified in the real composer. Exact SVG structure
    // avoids translated labels; unknown future icons fail closed.
    const stop = Array.from(root.querySelectorAll('button[data-testid="stop-button"], button[data-testid="fruitjuice-stop-button"], [data-composer-body] button[type="button"]:has(svg.icon-primary-action path[d^="M4.5 5.75C4.5"])')).find(node=>node.getClientRects().length);
    if (!stop) {
      // A stale turn can remain in_progress after streaming ended. Require the
      // native voice control's explicit idle flags and the real editor controller,
      // never the absence of a Stop selector or a translated label alone.
      const visible=node=>Boolean(node?.isConnected&&node.getClientRects().length&&!node.closest('[inert],[aria-hidden="true"],[data-app-shell-active-page="false"]'));
      const voice=Array.from(root.querySelectorAll('[data-composer-body] button')).find(node=>visible(node)&&!node.disabled&&node.getAttribute('aria-disabled')!=='true'&&node.getAttribute('aria-busy')!=='true'&&node.querySelector('use[href$="#codex-icon-voice-regular-20"]'));
      let nativeVoiceIdle=false;
      const voiceFiber=voice&&Object.keys(voice).find(key=>key.startsWith('__reactFiber$'));
      for(let current=voiceFiber&&voice[voiceFiber],i=0;current&&i<16;i++,current=current.return){
        const props=current.memoizedProps;
        if(props?.isLoading===false&&props.isStartButtonAllowed===true)nativeVoiceIdle=true;
      }
      const editor=Array.from(root.querySelectorAll('#prompt-textarea[contenteditable="true"],textarea#prompt-textarea,[data-composer-markdown][contenteditable="true"]')).find(visible);
      let controller=null;
      for(let node=editor;node&&!controller;node=node.parentElement){
        const key=Object.keys(node).find(name=>name.startsWith('__reactFiber$'));
        for(let current=key&&node[key],i=0;current&&i<16;i++,current=current.return){
          const candidate=current.memoizedProps?.composerController;
          if(candidate?.view?.dom===editor&&typeof candidate.getChatGptPrompt==='function'){controller=candidate;break;}
        }
      }
      if(sameRecovery&&voice&&nativeVoiceIdle&&controller&&controller.pendingSubmit==null&&controller.pendingBrowserAutocompleteSubmission==null&&typeof controller.submitReady==='boolean')return {ok:true,stopped:false,idle:true,proof:'native-voice-idle',recoveryBinding};
      const send=Array.from(root.querySelectorAll('button[data-testid="send-button"],button#composer-submit-button,[data-composer-body] button[type="submit"]')).find(node=>visible(node)&&!node.disabled&&node.getAttribute('aria-disabled')!=='true');
      let nativeSendIdle=false;
      const sendFiber=send&&Object.keys(send).find(key=>key.startsWith('__reactFiber$'));
      for(let current=sendFiber&&send[sendFiber],i=0;current&&i<12;i++,current=current.return){
        const props=current.memoizedProps;
        if(props?.isLoading===false&&props.disabled===false&&props.isStartButtonAllowed===false)nativeSendIdle=true;
      }
      const sameComposer=send&&editor&&send.closest('form,[data-composer-body]')===editor.closest('form,[data-composer-body]');
      const editorSubmitIdle=Boolean(sameRecovery&&sameComposer&&nativeSendIdle&&controller&&controller.submitReady===true&&
        controller.pendingSubmit==null&&controller.pendingBrowserAutocompleteSubmission==null);
      // A draft replaces Voice with Send. This is only a candidate: the worker
      // must additionally prove this exact request's terminal transport failure.
      return {ok:false,stopped:false,retryable:true,needsIdleProof:sameRecovery,editorSubmitIdle,reason:'Нативная остановка или свободный редактор пока не подтверждены'};
    }
    if(recoveryAction==='inspect-recovery')return {ok:true,stopped:false,idle:false,needsStop:true,recoveryBinding};
    if (stop.disabled || stop.getAttribute('aria-disabled') === 'true') return {ok:false,reason:'Остановка временно недоступна'};
    stop.click();
    return {ok:true,stopped:true};
  }
  if (!captureHistory || action !== 'new-chat'&&!(captureRetryHistory&&action==='retry')) return { action, ...localNavigation, messages: [], recoveryBinding,
    recoverySurface:nativeRedSurface?'native-error':recoverySurface?'recovery':null,
    deliveryUserSentAtMs };
  if (!entries||!historyBound) return { action, ...localNavigation, messages: [], incomplete: true, recoveryBinding,deliveryUserSentAtMs,
    historyDiagnostics:{entriesPresent:Boolean(entries),historyBound,historyReady,entryCount:entries?.length||0,...historyNativeState} };
  let captureTooLarge=false;
  function assistantParts(item) {
    const fallbacks = (item.contentReferences || []).map((ref) => ref.model_dil_v2?.fallbackMarkdown).filter((text) => typeof text === 'string' && text.trim());
    if (fallbacks.length) return fallbacks;
    const text = typeof item.content === 'string' ? item.content : '';
    // Never forward a placeholder as if it were the full assistant response.
    return [/::chatgpt-content-reference\{/.test(text) ? '' : text];
  }
  const eligiblePreamble=part=>part.type==='reasoning'&&part.presentation==='preamble'&&part.completed===true&&
    part.isTransient!==true&&typeof part.content==='string'&&Boolean(part.content.trim());
  const eligibleAssistant=item=>item.type==='assistant-message'&&(!item.phase||item.phase==='final_answer');
  function historyCounts(entry) {
    let users=0,assistants=0;
    for(const item of entry.turn?.items||[]) {
      if(item.type==='user-message')users++;
      else if(eligibleAssistant(item))assistants++;
      else if(item.type==='chatgpt-reasoning-group'&&Array.isArray(item.items))
        for(const part of item.items)if(eligiblePreamble(part))assistants++;
    }
    return {users,assistants};
  }
  // Pick the candidate window before joining native Markdown fragments. A
  // long conversation's discarded bodies must never become temporary copies.
  let captureStart=entries.length,usersNeeded=0,assistantTurnsNeeded=0;
  for(let i=entries.length-1;i>=0;i--) {
    const count=historyCounts(entries[i]);
    if(usersNeeded<150&&count.users||assistantTurnsNeeded<150&&count.assistants)captureStart=i;
    usersNeeded+=count.users;if(count.assistants)assistantTurnsNeeded++;
    if(usersNeeded>=150&&assistantTurnsNeeded>=150)break;
  }
  let historyOffset=0;
  for(let i=0;i<captureStart;i++){const count=historyCounts(entries[i]);historyOffset+=count.users+count.assistants;}
  const all = [];
  for (let entryIndex=captureStart;entryIndex<entries.length;entryIndex++) {
    const entry=entries[entryIndex];
    const turnId=`native-turn:${entryIndex}`;
    let userIndex=0;
    for (const [itemIndex,item] of (entry.turn?.items || []).entries()) {
      // Agent turns can expose user-facing progress as completed preambles
      // inside a reasoning group, with no final assistant-message at all.
      // Never export transient thoughts, tool calls, or internal reasoning.
      if (item.type === 'chatgpt-reasoning-group' && Array.isArray(item.items)) {
        for (const [groupIndex,part] of item.items.entries()) {
          if (eligiblePreamble(part)) {
            all.push({role:'assistant',text:part.content,id:`${entry.id}:${itemIndex}:preamble:${groupIndex}`,turnId});
          }
        }
      }
      const role = item.type === 'user-message' ? 'user'
        : eligibleAssistant(item) ? 'assistant' : null;
      if (role) {
        const sentAtMs=role==='user'?userTime(entry,userIndex++):undefined;
        all.push({ role, text:role==='user'&&typeof item.message==='string'?item.message:'',...(role==='assistant'?{nativeAssistant:item}:{}), id: item.messageId || `${entry.id}:${historyOffset+all.length}`,turnId,
          ...(role==='user'?{promptKey:location.pathname+'|'+(rowKey(boundRow(entry))||entry.id)+':'+itemIndex+':user'}:{}),
          ...(Number.isFinite(sentAtMs)?{sentAtMs}:{}) });
      }
    }
  }
  const selected = new Set();
  all.map((item,index)=>({item,index})).filter(({item})=>item.role==='user').slice(-150)
    .forEach(({index})=>selected.add(index));
  const assistantTurns=new Set([...new Set(all.filter(item=>item.role==='assistant').map(item=>item.turnId))].slice(-150));
  // The 150-turn budget must not cut a long agent response in the middle.
  // Its progress fragments are grouped as one message by the history filter.
  for(const [index,item] of all.entries())if(item.role==='assistant'&&assistantTurns.has(item.turnId))selected.add(index);
  const messages=[];let captureSize=0;
  // Reserve the body budget newest first. Keep metadata for omitted bodies
  // so the worker can still apply the exact journal filter and detect whether
  // any omitted message belongs to the required ten-message handoff.
  for(let index=all.length-1;index>=0;index--) {
    if(!selected.has(index))continue;
    const {nativeAssistant,...message}=all[index];
    const parts=nativeAssistant?assistantParts(nativeAssistant):[message.text];
    const textLength=parts.reduce((size,text)=>size+text.length,2*(parts.length-1));
    if(captureSize+textLength>2000000) {
      captureTooLarge=true;
      messages.push({...message,text:'',bodyOmitted:true,textLength,
        ...(message.role==='assistant'&&parts.length===1&&/^\s*GOAL\\?_(?:COMPLETE|BLOCKED)\s*$/.test(parts[0])?{terminalMarker:true}:{})});
      continue;
    }
    captureSize+=textLength;
    messages.push({...message,text:parts.join('\n\n')});
  }
  messages.reverse();
  if(captureTooLarge)return {action,...localNavigation,messages:[],historyCandidates:messages,incomplete:true,recoveryBinding,deliveryUserSentAtMs,
    historyLoaded:historyReady===true,historyDiagnostics:{entriesPresent:true,historyBound,historyReady,entryCount:entries.length,captureTooLarge:true,...historyNativeState}};
  const shortHistory = messages.filter((item) => item.role === 'user').length < 50 ||
    messages.filter((item) => item.role === 'assistant').length < 50;
  return { action, ...localNavigation, messages, recoveryBinding,deliveryUserSentAtMs, historyLoaded:historyReady===true,
    historyDiagnostics:{entriesPresent:true,historyBound,historyReady,entryCount:entries.length,...historyNativeState,
      messageCount:messages.length,userCount:messages.filter(item=>item.role==='user').length,
      emptyCount:messages.filter(item=>!item.text.trim()).length},
    incomplete: historyReady === false || !messages.some((item) => item.role === 'user') ||
    messages.some((item) => !item.text.trim()) || shortHistory && historyReady !== true };

}

// Read-only acknowledgement of an already clicked handoff. The composer being
// empty or a route changing is insufficient: require the exact native payload
// in the active conversation's React entries and a permanent destination.
function inspectHandoffAcceptance(options) {
  function canonical(value) {
    try {const url=new URL(value);return url.origin==='https://chatgpt.com'&&/^\/c\/[a-z0-9-]+\/?$/.test(url.pathname)
      ? `${url.origin}${url.pathname.replace(/\/$/,'')}`:'';} catch {return '';}
  }
  const targetUrl=canonical(location.href);
  if(!targetUrl||targetUrl===canonical(options.sourceUrl)||typeof options.submittedText!=='string'||!options.submittedText) return {ok:true,accepted:false};
  const previousTarget=canonical(options.targetUrl);
  if(previousTarget&&previousTarget!==targetUrl)return {ok:true,accepted:false};
  const root=document.querySelector('[data-app-shell-active-page="true"]')||document;
  const visible=node=>Boolean(node?.isConnected&&node.getClientRects().length&&!node.closest('[inert], [aria-hidden="true"], [data-app-shell-active-page="false"]'));
  const aliases=new Set();
  const chatId=new URL(targetUrl).pathname.split('/').at(-1);
  let nativeMismatch=false;
  for(const node of root.querySelectorAll('header button')) {
    if(!visible(node))continue;
    const key=Object.keys(node).find(name=>name.startsWith('__reactFiber$'));
    for(let fiber=key&&node[key],i=0;fiber&&i<20;i++,fiber=fiber.return) {
      const id=fiber.memoizedProps?.conversationId;
      if(typeof id==='string'&&id.startsWith('local-chatgpt:'))aliases.add(id);
      else if(typeof id==='string'&&id&&id!==chatId)nativeMismatch=true;
    }
  }
  if(nativeMismatch||(options.conversationAlias&&aliases.size&&(!aliases.has(options.conversationAlias)||aliases.size!==1)))return {ok:true,accepted:false};
  const anchors=Array.from(root.querySelectorAll('[data-composer-body], [data-turn-key], [data-testid^="conversation-turn-"], [data-message-author-role], [data-chatgpt-search-unit-key]')).filter(visible).slice(0,24);
  const inspected=new Set();
  for(const node of anchors) {
    const key=Object.keys(node).find(name=>name.startsWith('__reactFiber$'));
    for(let fiber=key&&node[key],i=0;fiber&&i<50;i++,fiber=fiber.return) {
      if(inspected.has(fiber))continue;inspected.add(fiber);
      const entries=fiber.memoizedProps?.entries;
      if(!Array.isArray(entries))continue;
      for(const entry of entries)for(const item of entry.turn?.items||[]) {
        if(item.type==='user-message'&&item.message===options.submittedText&&typeof item.messageId==='string'&&item.messageId) {
          return {ok:true,accepted:true,targetUrl,messageId:item.messageId,entryId:entry.id||null};
        }
      }
    }
  }
  return {ok:true,accepted:false};
}

// Atomic validation + one click in the page's world. DOM text alone can be
// ahead of React/ProseMirror and must never authorize sending a user's draft.
function controlChatComposer(options) {
  const root = document.querySelector('[data-app-shell-active-page="true"]') || document;
  const visible = (node) => {
    if(!node?.isConnected||node.closest('[hidden],[inert],[aria-hidden="true"],[data-app-shell-active-page="false"]'))return false;
    const computed=document.defaultView?.getComputedStyle?.(node);
    if(computed?.display==='none'||['hidden','collapse'].includes(computed?.visibility))return false;
    const rects=typeof node.getClientRects==='function'?Array.from(node.getClientRects()):[node.getBoundingClientRect()];
    return rects.some(rect=>rect.width>0&&rect.height>0);
  };
  // Host fibers can retain an old uploading object after their owner committed
  // the ready file. Correlate snapshots by uploadId, never by filename alone.
  function nativeFiles(container) {
    const snapshots=new Set();
    for(const node of container?.querySelectorAll('*')||[]) {
      const key=Object.keys(node).find(name=>name.startsWith('__reactFiber$'));
      for(let f=key&&node[key],i=0;f&&i<20;i++,f=f.return) {
        const a=f.memoizedProps?.attachment;if(typeof a?.name==='string')snapshots.add(a);
      }
    }
    const groups=new Map();
    for(const a of snapshots){const key=typeof a.uploadId==='string'&&a.uploadId?'upload:'+a.uploadId:a;
      if(!groups.has(key))groups.set(key,[]);groups.get(key).push(a);}
    const files=[];
    for(const items of groups.values()) {
      const first=items[0];
      if(items.some(a=>a.name!==first.name||Number.isFinite(a.size)&&Number.isFinite(first.size)&&a.size!==first.size))return null;
      if(items.length===1){files.push(first);continue;}
      if(items.some(a=>!['uploading','ready'].includes(a.status)))return null;
      const ready=items.filter(a=>a.status==='ready'&&typeof a.id==='string'&&a.id);
      if(ready.length&&new Set(ready.map(a=>a.id)).size===1)files.push(ready[0]);
      else if(items.every(a=>a.status==='uploading'))files.push(first);
      else return null;
    }
    return files;
  }
  if(options.action==='inspect-attachment') {
    if(location.href!==options.url)return {ok:false,status:'unknown'};
    const container=root.querySelector('[data-composer-attachments]'),files=nativeFiles(container);
    if(!container||!container.children.length)return {ok:true,status:'missing'};
    if(!files||files.length!==1||files[0].name!==options.fileName)return {ok:true,status:'unknown'};
    return {ok:true,status:files[0].status||'unknown'};
  }
  const editor = Array.from(root.querySelectorAll('#prompt-textarea[contenteditable="true"], textarea#prompt-textarea, [data-composer-markdown][contenteditable="true"]')).find(visible);
  if (!editor || location.href !== options.url) return { ok: false, reason: 'Чат или поле сообщения изменились' };
  const composer=editor.closest('form')||editor.closest('[data-composer-body]');
  if(!composer)return {ok:false,reason:'Не удалось связать редактор с его формой отправки'};
  let controller = null;
  for (let node = editor; node && !controller; node = node.parentElement) {
    const key = Object.keys(node).find((name) => name.startsWith('__reactFiber$'));
    for (let fiber = key && node[key], depth = 0; fiber && depth < 16; fiber = fiber.return, depth += 1) {
      const candidate = fiber.memoizedProps?.composerController;
      if (candidate?.view?.dom === editor && typeof candidate.getChatGptPrompt === 'function') { controller = candidate; break; }
    }
  }
  if (!controller) return { ok: false, reason: 'Не удалось проверить состояние редактора ChatGPT' };
  function selectedMode() {
    const reasoning=Array.from(composer.querySelectorAll('[data-composer-navigation-target="reasoning"][data-selected-reasoning-effort]')).find(visible);
    const effort=reasoning?.getAttribute('data-selected-reasoning-effort')||null;
    const key=reasoning&&Object.keys(reasoning).find(name=>name.startsWith('__reactFiber$')),models=new Set();
    for(let fiber=key&&reasoning[key],i=0;fiber&&i<24;i++,fiber=fiber.return){
      // React alternates the current and work-in-progress fibers. The DOM node
      // can retain the prior fiber even after the rendered effort has changed.
      // Match both snapshots against the visible DOM and reject disagreement
      // about the model for the same effort rather than guessing a model.
      for(const candidate of [fiber.memoizedProps?.selectedLabelCandidate,fiber.alternate?.memoizedProps?.selectedLabelCandidate])
        if(candidate?.reasoningEffort===effort&&typeof candidate.model==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(candidate.model))models.add(candidate.model);
    }
    return {effort,model:models.size===1?Array.from(models)[0]:null};
  }
  if(options.action==='inspect-mode') {
    const mode=selectedMode();return {ok:Boolean(mode.effort&&mode.model),...mode};
  }
  function visibleText() {
    if (editor.value !== undefined) return editor.value;
    if (!editor.querySelector('p, div, br, li')) return editor.textContent || '';
    const copy = editor.cloneNode(true);
    copy.querySelectorAll('[aria-hidden="true"], .ProseMirror-widget, svg, button').forEach(node=>node.remove());
    function text(node) {
      if (node.nodeType === 3) return node.textContent || '';
      if (node.nodeType !== 1) return '';
      if (node.tagName === 'BR') return node.classList.contains('ProseMirror-trailingBreak') ? '' : '\n';
      return Array.from(node.childNodes).map(text).join(['UL','OL'].includes(node.tagName) ? '\n' : '');
    }
    return Array.from(copy.childNodes).map(text).join('\n');
  }
  const actualPrompt = controller.getChatGptPrompt();
  const prompt = actualPrompt?.prompt;
  const systemHints = actualPrompt?.systemHints;
  const noSystemHints = systemHints === undefined || (Array.isArray(systemHints) && systemHints.length === 0);
  const plainMatches = controller.getPlainText() === options.text && visibleText() === options.text;
  function literalSerializationMatches() {
    // Native Markdown mode escapes punctuation and wraps generated URL links.
    // Permit the native serialization only for an independently checked plain
    // document: no mentions, hidden nodes, custom links, formatting or hints.
    const doc = controller.view.state?.doc;
    if (!doc?.toJSON || typeof controller.markdownEditor?.serialize !== 'function') return false;
    const value = doc.toJSON();
    if (value.type !== 'doc' || value.marks?.length || !Array.isArray(value.content)) return false;
    const lines = [];
    for (const paragraph of value.content) {
      if (paragraph.type !== 'paragraph' || paragraph.marks?.length) return false;
      let line = '';
      for (const node of paragraph.content || []) {
        if (node.type !== 'text' || typeof node.text !== 'string') return false;
        for (const mark of node.marks || []) {
          const attrs = mark.attrs || {};
          if (mark.type !== 'link' || attrs.isAutolink !== true || attrs.isGeneratedAutolink !== true ||
              attrs.href !== node.text || !/^https?:\/\//.test(attrs.href) || attrs.title || attrs.disabled ||
              attrs.literalMarkdownSource || attrs.literalMarkdownOccurrenceId || attrs.sourceAppId) return false;
        }
        line += node.text;
      }
      lines.push(line);
    }
    return lines.join('\n') === options.text && controller.markdownEditor.serialize(doc) === prompt;
  }
  // Native hints can carry context beyond the independently checked text,
  // including when Markdown serialization leaves that text unchanged.
  const inspectingSeed = options.action === 'inspect-seed';
  const promptMatches = noSystemHints && typeof prompt === 'string' && (inspectingSeed
    ? typeof options.nativeText === 'string' && options.nativeText !== '' && prompt === options.nativeText
    : prompt === options.text || (plainMatches && literalSerializationMatches()));
  const matches = plainMatches && promptMatches;
  const ready = controller.submitReady === true && controller.pendingSubmit == null;
  const {effort,model}=selectedMode();
  const savedMode=options.expectedEffort!==undefined||options.expectedModel!==undefined;
  const modeMatches=!savedMode || typeof options.expectedEffort==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(options.expectedEffort)&&
    typeof options.expectedModel==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(options.expectedModel)&&
    effort===options.expectedEffort&&model===options.expectedModel;
  const inspection = {ok:true,matches,plainMatches,promptMatches,ready,effort,model,promptChars:typeof prompt==='string'?prompt.length:null};
  if(options.action==='restore-unknown-retry-draft') {
    const attachments=composer.querySelector('[data-composer-attachments]');
    const plain=typeof controller.getPlainText==='function'?controller.getPlainText():null;
    if(editor.tagName==='TEXTAREA'||!noSystemHints||typeof options.draft!=='string'||!options.draft||typeof options.retryText!=='string'||
        typeof prompt!=='string'||plain!==prompt||visibleText()!==prompt||
        prompt!==''||controller.pendingSubmit!=null||
        controller.pendingBrowserAutocompleteSubmission!=null||attachments?.children.length||
        composer.querySelector('[data-testid*="attachment"], [data-testid="file-upload-progress"]'))return {ok:false};
    // Keep all checks and insertion in the same task. This changes only the
    // editor; the uncertain retry remains fenced in the durable journal.
    editor.focus();
    const selection=window.getSelection(),range=document.createRange();
    if(!selection||!range)return {ok:false};
    range.selectNodeContents(editor);selection.removeAllRanges();selection.addRange(range);
    if(!document.execCommand('insertText',false,options.draft))return {ok:false};
    return {ok:true};
  }
  if(options.action==='inspect-plain-retry-draft') {
    const attachments=composer.querySelector('[data-composer-attachments]');
    const plain=typeof controller.getPlainText==='function'?controller.getPlainText():null;
    return {...inspection,ok:noSystemHints&&typeof prompt==='string'&&plain===prompt&&visibleText()===prompt&&
      controller.pendingSubmit==null&&controller.pendingBrowserAutocompleteSubmission==null&&(ready||prompt==='')&&!attachments?.children.length};
  }
  if(options.action==='inspect-empty-retry') {
    const attachments=composer.querySelector('[data-composer-attachments]');
    return {...inspection,ok:matches&&prompt===''&&!attachments?.children.length};
  }
  const inspectingEmptyHandoff=options.action==='inspect-empty-handoff'||options.action==='inspect-resumable-handoff';
  if(inspectingEmptyHandoff) {
    const emptyRoot=location.pathname==='/'&&!root.querySelector('[data-message-author-role], [data-testid^="conversation-turn-"], [data-chatgpt-search-unit-key]');
    const attachments=composer.querySelector('[data-composer-attachments]');
    const expected=options.action==='inspect-empty-handoff'?'':options.text;
    const idleEmpty=expected===''&&controller.pendingSubmit==null&&
      !Array.from(composer.querySelectorAll('[data-testid="stop-button"],button[aria-label="Stop streaming"]')).some(visible);
    if(!emptyRoot||typeof expected!=='string'||!matches||(!ready&&!idleEmpty)||prompt!==expected||controller.pendingBrowserAutocompleteSubmission!=null)return {...inspection,ok:false};
    if(options.action==='inspect-resumable-handoff') {
      // Restoring plain text must never discard rich formatting, links or
      // inline nodes from an owner's draft, even when its visible text matches.
      const doc=controller.view.state?.doc?.toJSON?.();
      if(doc?.type!=='doc'||doc.marks?.length||!Array.isArray(doc.content)||!doc.content.every(p=>
          p.type==='paragraph'&&!p.marks?.length&&(p.content||[]).every(n=>n.type==='text'&&typeof n.text==='string'&&
            (!n.marks?.length||n.marks.every(m=>m.type==='literalPaste'&&Object.keys(m).length===1)&&/^[\p{L}\p{N}\s]+$/u.test(n.text))))||
          doc.content.map(p=>(p.content||[]).map(n=>n.text).join('')).join('\n')!==expected)return {...inspection,ok:false};
    }
    if(!attachments?.children.length)return inspection;
    // Reuse the exact one-ready-file proof below; never accept user files.
    if(!options.fileName)return {...inspection,ok:false};
  }
  if (options.action === 'inspect' && !options.fileName) return inspection;
  const inspectingHandoffSeed=options.action==='inspect-handoff-seed';
  const nativeTextMatches=options.expectedNativeText===undefined||
    typeof options.expectedNativeText==='string'&&options.expectedNativeText!==''&&prompt===options.expectedNativeText;
  if (options.action !== 'inspect' && !inspectingSeed && !inspectingEmptyHandoff &&
      (options.action !== 'send' && !inspectingHandoffSeed || !matches || !ready ||
        (options.requireMax && effort !== 'max') || !modeMatches ||
        inspectingHandoffSeed&&(!savedMode||typeof options.text!=='string'||!options.text||!prompt)||
        options.action==='send'&&!nativeTextMatches)) {
    return {ok:false,reason:'Текст, готовность редактора или уровень рассуждения не подтверждены',matches,ready,effort,model};
  }
  const attachments = composer.querySelector('[data-composer-attachments]');
  if (attachments?.children.length && !options.fileName) return {ok:false,reason:'В поле есть пользовательское вложение'};
  if (options.fileName) {
    const files=nativeFiles(attachments);
    if(!files||files.length!==1||files[0].name!==options.fileName||files[0].status!=='ready') return {ok:false,reason:'Вложение истории не подтверждено или есть лишние файлы'};
  }
  // Native serialization attestation only: this is not a click/acceptance
  // receipt or permission to reuse the operation. The worker persists it
  // before granting a send, which checks the same exact native text atomically.
  if(inspectingHandoffSeed)return {...inspection,submittedText:prompt};
  if (options.action === 'inspect' || inspectingSeed || inspectingEmptyHandoff) return inspection;
  const button = Array.from(composer.querySelectorAll('button[data-testid="send-button"], button#composer-submit-button, [data-composer-body] button[type="submit"]')).find(visible);
  if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') return {ok:false,reason:'Кнопка отправки недоступна'};
  // No await between checking the actual prompt and clicking its own button.
  const clickedAt=Date.now();
  button.click();
  let conversationAlias='';
  try {const id=decodeURIComponent(new URL(location.href).pathname.split('/').at(-1)||'');if(/^local-chatgpt:[a-z0-9-]+$/.test(id))conversationAlias=id;}catch{}
  return {ok:true,clicked:true,effort,promptChars:prompt.length,submittedText:prompt,clickedAt,conversationAlias};
}
