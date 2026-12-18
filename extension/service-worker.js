'use strict';
importScripts('resilient-storage.js');
importScripts('page-probe.js');
importScripts('handoff-history.js');
importScripts('completion-probe.js');
importScripts('reply-probe.js');
importScripts('completion-checkpoint.js');
importScripts('legacy-handoff-status.js');
importScripts('request-receipts.js');
importScripts('watcher-bootstrap.js');
importScripts('journal-store.js');
importScripts('handoff-title.js');
importScripts('status-store.js');
importScripts('status-animation.js');
importScripts('deferred-task-status.js');
importScripts('chat-title-probe.js');
importScripts('handoff-renamer.js');
importScripts('goal-policy.js');
importScripts('goal-lineage.js');
importScripts('goal-store.js');
importScripts('goal-request-proof.js');
importScripts('goal-recovery-journal.js');
importScripts('handoff-acceptance-proof.js');
let journalStartupRecovery=null,journalStartupRecovered=false,journalStartupStage='not-started';
function ensureJournalStartupRecovery() {
  if(journalStartupRecovered)return Promise.resolve();
  if(!journalStartupRecovery) {
    journalStartupStage='recovering-saved-state';
    journalStartupRecovery=recoverProvisionalGoalCAS().then(()=>{
      journalStartupStage='initializing-journal';return initializeJournal('worker-start');
    }).then(()=>{journalStartupRecovered=true;journalStartupStage='ready';})
      .catch(error=>{journalStartupRecovery=null;journalStartupStage='failed';throw error;});
  }
  return journalStartupRecovery;
}
async function ensureGoalCoordinatorRecovery() {
  await ensureJournalStartupRecovery();
  // The Goal coordinator serializes its mutations. A clean read must not join
  // the unrelated journal backlog again after startup recovery has succeeded.
  // A provisional/invalid receipt still requires the existing fenced recovery;
  // no timeout, optimistic state, or send authority is introduced here.
  const keys=[GOAL_CAS_RECEIPT,RETRY_CAS_RECEIPT];
  const pending=await chrome.storage.local.get(keys);
  if(keys.some(key=>pending[key]!==null&&pending[key]!==undefined))await recoverProvisionalGoalCAS();
}
const goalController=withTaskWaitCompletion(ChatGPTGoalStore.create({storage:chrome.storage.local,tabs:chrome.tabs,
  ready:ensureGoalCoordinatorRecovery,appendJournal:async(event,tab,options)=>{
  const result=await appendJournal(event,tab,options);
  if(event.kind==='goal.marker_pending'&&Number.isInteger(tab?.id))void chrome.tabs.sendMessage(tab.id,{type:'CHATGPT_GOAL_MARKER_PENDING',url:event.sourceUrl}).catch(()=>{});
  return result;
},
  beforeDispatch:async goal=>{
    const tabId=goal.operation?.tabId;
    if(!Number.isInteger(tabId)||!goal.handoffId)return;
    const key=handoffKey(tabId),handoff=(await chrome.storage.local.get(key))[key];
    if(handoff?.id===goal.handoffId&&handoff.stage==='sent'&&
        ChatGPTHandoffTitle.chatUrl(handoff.targetUrl)===goal.url)
      await renameSavedHandoff(tabId,handoff.id,{goalOperationId:goal.operation.id});
  }}));

void ensureJournalStartupRecovery().then(async()=>{
  await revokeClosedHandoffTokens();
  return pumpTaskWaits();
}).catch(console.error);

const OFFSCREEN_DOCUMENT = 'offscreen.html';
const RESPONSE_PREVIEW_MAX_CHARS = 260;
const CHATGPT_REQUEST_FILTER = {
  urls: [
    'https://chatgpt.com/backend-api/f/conversation*',
    'https://chatgpt.com/backend-api/f/steer_turn*',
    'https://chatgpt.com/backend-api/conversation*'
  ]
};

let creatingOffscreen = null;
const lastNotificationFingerprintByTab = new Map();
const pendingCompletionNotifications = new Map();
const statusAnimation=ChatGPTStatusAnimation.create({send:(tabId,message)=>chrome.tabs.sendMessage(tabId,message),setTimeout,clearTimeout});
let statusFocusEventSeen=false;
if(chrome.windows?.getLastFocused)void chrome.windows.getLastFocused().then(window=>{if(!statusFocusEventSeen)statusAnimation.setEnabled(window.focused===true);}).catch(()=>{});
const manualRequestReceiptsByTab=new Map();
async function latestRequestReceipt(tabId) {
  if(manualRequestReceiptsByTab.has(tabId))return manualRequestReceiptsByTab.get(tabId);
  const saved=await readRequestReceipt(tabId);
  if(saved&&!manualRequestReceiptsByTab.has(tabId))manualRequestReceiptsByTab.set(tabId,saved);
  if(!saved&&!manualRequestReceiptsByTab.has(tabId)) {
    // Extension reload clears the session cache. An unfinished journal request
    // plus its exact durable loading generation preserves observation only.
    const checkpoint=await completionCheckpointRead(tabId);
    if(checkpoint?.state==='active'&&checkpoint.requestId&&Number.isFinite(checkpoint.startedAt)) {
      const meta=(await chrome.storage.local.get(JOURNAL_META))[JOURNAL_META];
      const observed=meta?.requests?.[checkpoint.requestId],url=ChatGPTHandoffTitle.chatUrl(observed?.sourceUrl);
      if(url&&ChatGPTHandoffTitle.chatUrl(meta.tabs?.[tabId]?.url)===url) {
        const view=await readChatStatus(url),current=await completionCheckpointRead(tabId);
        if(view.status?.kind==='loading'&&view.status.eventAt===checkpoint.startedAt&&
            JSON.stringify(current)===JSON.stringify(checkpoint)&&!manualRequestReceiptsByTab.has(tabId))
          manualRequestReceiptsByTab.set(tabId,{startedAt:checkpoint.startedAt,requestId:checkpoint.requestId,
            receipt:view.status.receipt,url,consumed:true,operationId:observed.operationId||null});
      }
    }
  }
  return manualRequestReceiptsByTab.get(tabId)||null;
}

async function reconcileFailedCompletionLoading(tabId,url) {
  let record=await completionCheckpointRead(tabId);
  const view=await readChatStatus(url),request=await latestRequestReceipt(tabId);
  const matches=(current,status,known)=>current?.state==='active'&&current.url===url&&current.startedAt===record?.startedAt&&
    current.requestId===record?.requestId&&current.baselineKey===record?.baselineKey&&current.promptKey===record?.promptKey&&
    known?.startedAt===record?.startedAt&&known.requestId===record?.requestId&&
    (!known.url||ChatGPTHandoffTitle.chatUrl(known.url)===url)&&
    typeof known.receipt?.epoch==='string'&&Number.isSafeInteger(known.receipt?.order)&&known.receipt.order>0&&
    status.status?.kind==='loading'&&status.status.eventAt===record?.startedAt&&
    status.status.receipt?.epoch===known.receipt?.epoch&&status.status.receipt?.order===known.receipt?.order;
  if(!record?.baselineKey||!record.promptKey||!matches(record,view,request)||ChatGPTHandoffTitle.chatUrl((await chrome.tabs.get(tabId)).url)!==url)return {changed:false};
  const [result]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,false,record.promptKey]});
  const native=result?.result;
  // Already-stuck pre-upgrade requests lack the marker. Read only a bounded
  // journal tail after positive native rollback proof, never the whole history.
  if(!record.requestFailedAt&&failedAttemptRollbackEvidence({...record,requestFailedAt:record.startedAt},native)) {
    const meta=(await chrome.storage.local.get(JOURNAL_META))[JOURNAL_META],through=meta?.sequence||0;
    const keys=Array.from({length:Math.min(300,through)},(_,i)=>`${JOURNAL_PREFIX}${String(through-i).padStart(12,'0')}`);
    const rows=await chrome.storage.local.get(keys);
    const failure=Object.values(rows).find(row=>row?.kind==='request.failed'&&row.tabId===tabId&&row.requestId===record.requestId&&
      ChatGPTHandoffTitle.chatUrl(row.sourceUrl)===url&&Number.isFinite(row.recordedAt)&&row.recordedAt>=record.startedAt);
    if(failure&&await completionCheckpointFailure(tabId,{startedAt:record.startedAt,requestId:record.requestId,failedAt:failure.recordedAt}))record=await completionCheckpointRead(tabId);
  }
  if(!failedAttemptRollbackEvidence(record,native))return {changed:false,pending:Boolean(record?.requestFailedAt)};
  const current=await completionCheckpointRead(tabId),status=await readChatStatus(url),known=await latestRequestReceipt(tabId);
  if(status.revision!==view.revision||!matches(current,status,known)||ChatGPTHandoffTitle.chatUrl((await chrome.tabs.get(tabId)).url)!==url)return {changed:false};
  if(!await completionCheckpointFinish(tabId,record.startedAt,'failed',record.requestId))return {changed:false};
  const stopped=await stopChatLoading(url,record.startedAt,statusReceipt(),request.receipt);
  await appendJournal({kind:'completion.failed_rollback',sourceUrl:url,requestId:record.requestId,startedAt:record.startedAt,
    promptKey:record.promptKey,baselineKey:record.baselineKey},{id:tabId});
  void broadcastChatStatus(stopped).catch(()=>{});
  return {changed:true,...stopped};
}

function normalizePathname(url) {
  try {
    return new URL(url).pathname.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function isAnswerStreamRequest(details) {
  if (details.tabId < 0 || details.method !== 'POST') return false;
  const path = normalizePathname(details.url);
  return path === '/backend-api/f/conversation' || path === '/backend-api/conversation' || path === '/backend-api/f/steer_turn';
}

async function ensureOffscreenDocument() {
  const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_DOCUMENT);
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [offscreenUrl]
  });
  if (contexts.length > 0) return;

  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen.createDocument({
      url: OFFSCREEN_DOCUMENT,
      reasons: ['AUDIO_PLAYBACK'],
      justification: 'Play an audible alert after a ChatGPT response completes.'
    }).finally(() => {
      creatingOffscreen = null;
    });
  }
  await creatingOffscreen;
}

async function playCompletionSound() {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {await ensureOffscreenDocument();}
    catch(error) {throw Object.assign(Error('Audio document could not be prepared'),{code:'AUDIO_PLAYBACK_FAILED',cause:error});}
    try {
      let timer,result;
      try {
        result=await Promise.race([chrome.runtime.sendMessage({type:'PLAY_COMPLETION_SOUND'}),
          new Promise((_resolve,reject)=>{timer=setTimeout(()=>reject(Object.assign(Error('Audio acknowledgement timed out'),
            {code:'AUDIO_DELIVERY_UNKNOWN'})),5000);})]);
      } finally {clearTimeout(timer);}
      if(result?.ok!==true)throw Object.assign(Error('Audio playback was not acknowledged'),
        {code:result?.ok===false?'AUDIO_PLAYBACK_FAILED':'AUDIO_DELIVERY_UNKNOWN'});
      return;
    } catch (error) {
      // The offscreen document can exist before its listener is ready after
      // an extension update. Retry only when no receiver handled the message.
      const missingReceiver=/receiving end does not exist|could not establish connection/i.test(String(error?.message || error));
      if (attempt === 3 || !missingReceiver)throw Object.assign(Error('Audio playback failed'),
        {code:missingReceiver?'AUDIO_PLAYBACK_FAILED':error?.code||'AUDIO_DELIVERY_UNKNOWN',cause:error});
      await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
    }
  }
}


function cleanSessionTitle(rawTitle) {
  const raw = String(rawTitle || '').replace(/\s+/g, ' ').trim();
  if (!raw) return 'ChatGPT';
  const cleaned = raw
    .replace(/\s*[-|–—]\s*ChatGPT\s*$/i, '')
    .replace(/^ChatGPT\s*[-|–—]\s*/i, '')
    .trim();
  return cleaned && cleaned.toLowerCase() !== 'chatgpt' ? cleaned : 'ChatGPT';
}

function truncateResponse(text, maxChars = RESPONSE_PREVIEW_MAX_CHARS) {
  const normalized = String(text || '').replace(/\s+/g, ' ').trim();
  if (!normalized) return 'Response finished.';
  if (normalized.length <= maxChars) return normalized;
  const slice = normalized.slice(0, Math.max(1, maxChars - 3));
  const lastSpace = slice.lastIndexOf(' ');
  const safeCut = lastSpace >= Math.floor(maxChars * 0.7) ? slice.slice(0, lastSpace) : slice;
  return `${safeCut.trimEnd()}...`;
}

function formatDuration(durationMs, isError) {
  if (!Number.isFinite(durationMs) || durationMs < 0) return '';
  const seconds = Math.floor(durationMs / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainingSeconds = seconds % 60;
  const parts = [];
  if (hours) parts.push(`${hours} ч`);
  if (minutes) parts.push(`${minutes} мин`);
  if (remainingSeconds || !parts.length) parts.push(`${remainingSeconds} с`);
  return `${isError ? 'Ошибка через' : 'Ответ за'} ${parts.join(' ')}`;
}

async function emitBoth({ tabId = null, title = 'ChatGPT', message = 'Response finished.', isTest = false, isError = false, isWarning = false, durationMs = null, retryReason = '', ticket = null } = {}) {
  const id = ticket?.id || (isTest
    ? `chatgpt-prompt-bound-test:${Date.now()}`
    : `chatgpt-prompt-bound:${tabId}:${Date.now()}`);

  const [soundResult, notificationResult] = await Promise.allSettled([
    playCompletionSound(),
    chrome.notifications.create(id, {
      type: 'basic',
      iconUrl: isTest||isWarning?'icons/icon128.png':isError?'icons/status-error.png':'icons/status-success.png',
      title: isTest ? 'Background alert test' : title,
      message,
      contextMessage: isTest
        ? 'Sound + desktop notification dispatched by the extension'
        : [isWarning?'':formatDuration(durationMs, isError), retryReason].filter(Boolean).join(' · '),
      priority: 2,
      requireInteraction: false,
      silent: true
    }).then(async result=>{
      // A failed bookkeeping write cannot undo a notice already created by
      // Chrome, or authorize replaying that successful output channel.
      if(ticket)await completeChatNotification(ticket,true).catch(error=>console.error('Notification receipt failed',error));
      return result;
    },async error=>{
      if(ticket)await completeChatNotification(ticket,false).catch(failure=>console.error('Notification failure receipt failed',failure));
      throw error;
    })
  ]);

  if (soundResult.status === 'rejected') console.error('Prompt-Bound Alert: sound failed', soundResult.reason);
  if (notificationResult.status === 'rejected') console.error('Prompt-Bound Alert: notification failed', notificationResult.reason);
  journalInBackground({ kind: 'notification.result', tabId, notificationId: id, title, message, isError, warning:isWarning, durationMs,
    sound: soundResult.status, notification: notificationResult.status,
    soundError: soundResult.status === 'rejected' ? String(soundResult.reason) : '',
    notificationError: notificationResult.status === 'rejected' ? String(notificationResult.reason) : '' });
  if (soundResult.status === 'rejected' && notificationResult.status === 'rejected') {
    throw Object.assign(Error('Both sound and desktop notification failed.'),
      {code:soundResult.reason?.code==='AUDIO_PLAYBACK_FAILED'?'NOTIFICATION_DELIVERY_FAILED':'NOTIFICATION_DELIVERY_UNKNOWN'});
  }
  return id;
}

async function broadcastChatStatus(view) {
  const tabs=await chrome.tabs.query({url:'https://chatgpt.com/*'});
  // Querying tabs may finish after a newer generation has changed the status.
  // The animation subscription must obey the same revision guard as the icon.
  if((await readChatStatus(view.url)).revision!==view.revision)return;
  await Promise.allSettled(tabs.filter(tab=>ChatGPTHandoffTitle.chatUrl(tab.url)===view.url).map(tab=>{
    statusAnimation.set(tab.id,view.url,view.status?.kind==='loading');
    return chrome.tabs.sendMessage(tab.id,{type:'CHATGPT_STATUS_CHANGED',...view});
  }));
}

function messageChatUrl(message,sender) {
  if(sender.frameId>0||typeof sender.tab?.id!=='number')return '';
  const url=ChatGPTHandoffTitle.chatUrl(sender.tab.url);
  return url&&(!message.url||ChatGPTHandoffTitle.chatUrl(message.url)===url)?url:'';
}

async function visibleChatTab(tabId,url) {
  const tab=await chrome.tabs.get(tabId);
  if(!tab.active||ChatGPTHandoffTitle.chatUrl(tab.url)!==url||typeof tab.windowId!=='number')return false;
  if((await chrome.windows.get(tab.windowId)).focused!==true)return false;
  const current=await chrome.tabs.get(tabId);
  return current.active&&current.windowId===tab.windowId&&ChatGPTHandoffTitle.chatUrl(current.url)===url;
}

async function visitVisibleChat(tabId,url,receipt) {
  if(!url||!await visibleChatTab(tabId,url))return;
  const view=await visitChatNotifications(url,receipt);
  if(view.seenChanged)void broadcastChatStatus(view).catch(()=>{});
  return view;
}

async function seeVisibleResult(url,receipt) {
  const tabs=await chrome.tabs.query({url:'https://chatgpt.com/*',active:true});
  for(const tab of tabs) {
    if(!tab.active||ChatGPTHandoffTitle.chatUrl(tab.url)!==url||!await visibleChatTab(tab.id,url))continue;
    const view=await markChatViewed(url,receipt);
    if(view.seenChanged)void broadcastChatStatus(view).catch(()=>{});
    return;
  }
}

const PENDING_REQUEST_STARTS='chatgpt-pending-request-start-signals';
const requestStartStorage=chrome.storage.session||chrome.storage.local;
const pendingRequestStartWrites=new Map();
let requestStartWrites=Promise.resolve(),requestStartFlush=null,requestStartRetryTimer=null,requestStartRetries=0;
function requestStartKey(item) {return JSON.stringify([item.tabId,item.message.requestId,item.message.startedAt]);}
function changePendingRequestStarts(change) {
  const work=requestStartWrites.catch(()=>{}).then(async()=>{
    const saved=(await requestStartStorage.get(PENDING_REQUEST_STARTS))[PENDING_REQUEST_STARTS];
    const pending=Array.isArray(saved)?saved:[];
    if(change(pending))await requestStartStorage.set({[PENDING_REQUEST_STARTS]:pending});
    return pending;
  });
  requestStartWrites=work;return work;
}
async function persistPendingRequestStarts() {
  const captured=[...pendingRequestStartWrites];
  const rows=await changePendingRequestStarts(pending=>{
    let changed=false;
    for(const [key,item]of captured)if(!pending.some(row=>requestStartKey(row)===key)){pending.push(item);changed=true;}
    return changed;
  });
  for(const [key,item]of captured)if(pendingRequestStartWrites.get(key)===item)pendingRequestStartWrites.delete(key);
  return rows;
}
function forgetPendingRequestStarts(tabId) {
  for(const [key,item]of pendingRequestStartWrites)if(item.tabId===tabId)pendingRequestStartWrites.delete(key);
  return changePendingRequestStarts(rows=>{
    const kept=rows.filter(row=>row.tabId!==tabId);
    if(kept.length===rows.length)return false;
    rows.splice(0,rows.length,...kept);return true;
  }).then(rows=>{
    if(!rows.length&&requestStartRetryTimer!==null){clearTimeout(requestStartRetryTimer);requestStartRetryTimer=null;}
  });
}
function resumePendingRequestStarts() {
  return persistPendingRequestStarts().then(pending=>{
    if(pending.length)return ensureJournalStartupRecovery().then(flushPendingRequestStarts);
  }).catch(error=>{
    scheduleRequestStartRetry();
    console.warn('Prompt-Bound Alert: could not restore request observations',error);
  });
}
function scheduleRequestStartRetry() {
  if(requestStartRetryTimer!==null||requestStartRetries>=3)return;
  requestStartRetryTimer=setTimeout(()=>{
    requestStartRetryTimer=null;requestStartRetries++;void resumePendingRequestStarts();
  },5000);
}
async function stoppedGoalBlocksRequest(goal,startedAt) {
  if(!goal||(goal.phase!=='stopped'&&!goal.stopRequested))return false;
  if(!Number.isFinite(startedAt))return true;
  if(Number.isFinite(goal.stoppedAt))return startedAt<=goal.stoppedAt;
  // Pre-timestamp saved Goals need their exact durable Stop record; only
  // this legacy fallback reads the full journal.
  const journal=await readJournal();
  if(!journal?.ok||journal.storageError||!Array.isArray(journal.events))return true;
  const stop=journal.events.filter(row=>row.goalId===goal.id&&
    ['goal.stopped','goal.stop_requested'].includes(row.kind)).at(-1);
  if(!stop||!Number.isFinite(stop.recordedAt)||
      journal.events.some(row=>row.sequence>stop.sequence&&row.previousWriteError))return true;
  return startedAt<=stop.recordedAt;
}
async function requestStartIsCurrent(item) {
  const {tabId,sourceUrl,message}=item,root='https://chatgpt.com/';
  if(!Number.isInteger(tabId)||!sourceUrl||sourceUrl!==root&&ChatGPTHandoffTitle.chatUrl(sourceUrl)!==sourceUrl||
      message?.type!=='CHATGPT_CONVERSATION_REQUEST_STARTED'||!message.requestId||!Number.isFinite(message.startedAt))return false;
  const tab=await chrome.tabs.get(tabId).catch(()=>null),checkpoint=await completionCheckpointRead(tabId),request=await latestRequestReceipt(tabId);
  if(!tab||checkpoint?.state!=='active'||checkpoint.requestId!==message.requestId||checkpoint.startedAt!==message.startedAt||
      request?.requestId!==message.requestId||request.startedAt!==message.startedAt||
      request.tabId!==undefined&&request.tabId!==tabId)return false;
  const target=ChatGPTHandoffTitle.chatUrl(tab.url);
  if(sourceUrl!==root&&(target!==sourceUrl||checkpoint.url!==sourceUrl))return false;
  if(request.url&&request.url!==root&&ChatGPTHandoffTitle.chatUrl(request.url)!==(target||sourceUrl))return false;
  if(target) {
    const goalKey='chatgpt-goal:'+target,goal=(await chrome.storage.local.get(goalKey))[goalKey];
    if(await stoppedGoalBlocksRequest(goal,message.startedAt))return false;
  }
  if(sourceUrl!==root)return {ok:true,sourceUrl,targetUrl:sourceUrl};
  const requestSnapshot={requestId:request.requestId,startedAt:request.startedAt,url:request.url,tabId:request.tabId,operationId:request.operationId};
  if(requestSnapshot.operationId)return false;
  // A root route is not a destination. Retain its observation until one exact
  // manual request and durable native URL allocation prove the current chat.
  const journal=await readJournal(),events=journal?.events,meta=journal?.meta;
  if(!journal?.ok||journal.storageError||!Array.isArray(events)||!Number.isSafeInteger(meta?.sequence))return 'pending';
  const starts=events.filter(e=>e.kind==='request.started'&&e.tabId===tabId&&e.sourceUrl===root&&
    e.requestId===message.requestId&&e.eventAt===message.startedAt&&!e.operationId);
  if(starts.length!==1)return 'pending';
  const tail=events.filter(e=>e.sequence>=starts[0].sequence);
  if(!Number.isSafeInteger(starts[0].sequence)||tail.length!==meta.sequence-starts[0].sequence+1||
      tail.some((e,i)=>e.sequence!==starts[0].sequence+i||e.previousWriteError))return 'pending';
  if(tail.some(e=>e.kind==='request.started'&&e.sequence>starts[0].sequence&&
      (e.tabId===tabId||target&&(ChatGPTHandoffTitle.chatUrl(e.sourceUrl)===target||ChatGPTHandoffTitle.chatUrl(e.observedTabUrl)===target)||
        !ChatGPTHandoffTitle.chatUrl(e.sourceUrl)&&!ChatGPTHandoffTitle.chatUrl(e.observedTabUrl))))return false;
  if(tail.some(e=>['goal.stopped','goal.stop_requested'].includes(e.kind)&&
      (e.tabId===tabId||target&&ChatGPTHandoffTitle.chatUrl(e.sourceUrl)===target)))return false;
  const allocations=tail.filter(e=>e.kind==='completion.url_allocated'&&e.tabId===tabId);
  if(!allocations.length)return 'pending';
  const identities=allocations.map(e=>({requestId:e.requestId,attemptId:e.attemptId,
    targetUrl:ChatGPTHandoffTitle.chatUrl(e.sourceUrl),promptKey:e.promptKey}));
  const identity=identities[0],allocatedUrl=identity.targetUrl;
  if(!allocatedUrl||identities.some(value=>JSON.stringify(value)!==JSON.stringify(identity))||
      identity.requestId!==message.requestId||identity.attemptId!==String(message.startedAt)||
      allocations.some(e=>e.sequence<=starts[0].sequence||e.targetUrl&&ChatGPTHandoffTitle.chatUrl(e.targetUrl)!==allocatedUrl)||
      checkpoint.baselineKey!==''||typeof identity.promptKey!=='string'||!identity.promptKey.startsWith(new URL(allocatedUrl).pathname+'|'))return 'pending';
  if(target!==allocatedUrl)return false;
  if(checkpoint.url!==allocatedUrl||checkpoint.promptKey!==identity.promptKey)return 'pending';
  // Reading the durable allocation can yield to SPA navigation or a new send.
  // Do not deliver an observation using the pre-journal page/request snapshot.
  const finalTab=await chrome.tabs.get(tabId).catch(()=>null),finalCheckpoint=await completionCheckpointRead(tabId),finalRequest=await latestRequestReceipt(tabId);
  if(!finalTab||ChatGPTHandoffTitle.chatUrl(finalTab.url)!==allocatedUrl||
      JSON.stringify(finalCheckpoint)!==JSON.stringify(checkpoint)||
      !finalRequest||Object.keys(requestSnapshot).some(key=>finalRequest[key]!==requestSnapshot[key]))return false;
  const goalKey='chatgpt-goal:'+allocatedUrl,finalGoal=(await chrome.storage.local.get(goalKey))[goalKey];
  if(await stoppedGoalBlocksRequest(finalGoal,message.startedAt))return false;
  if(ChatGPTHandoffTitle.chatUrl((await chrome.tabs.get(tabId).catch(()=>null))?.url)!==allocatedUrl)return false;
  return {ok:true,sourceUrl,targetUrl:allocatedUrl};
}
async function flushPendingRequestStarts() {
  if(!journalStartupRecovered)return;
  if(requestStartFlush)return requestStartFlush;
  const work=(async()=>{
    const pending=await persistPendingRequestStarts();
    for(const item of pending) {
      const delivered=await deliverConversationRequestEvent(item.tabId,item.message,()=>requestStartIsCurrent(item));
      if(delivered!==true&&delivered!=='stale'){scheduleRequestStartRetry();continue;}
      // Stale and terminal observations are retired without page effects.
      await changePendingRequestStarts(rows=>{
        const index=rows.findIndex(row=>requestStartKey(row)===requestStartKey(item));
        if(index<0)return false;
        rows.splice(index,1);return true;
      });
    }
  })();
  requestStartFlush=work;
  try{return await work;}finally{
    if(requestStartFlush===work)requestStartFlush=null;
    try {
      const remaining=await persistPendingRequestStarts();
      if(remaining.length)scheduleRequestStartRetry();
      else {requestStartRetries=0;if(requestStartRetryTimer!==null){clearTimeout(requestStartRetryTimer);requestStartRetryTimer=null;}}
    } catch {scheduleRequestStartRetry();}
  }
}
// Persist exact request/source observations before waiting for startup. A later
// delivery still requires the same live request, active checkpoint and route.
async function signalConversationRequestEvent(tabId,message) {
  const start=message.type==='CHATGPT_CONVERSATION_REQUEST_STARTED';
  try {
    if(start) {
      const checkpoint=await completionCheckpointRead(tabId);
      const observedSource=message.sourceUrl===undefined?checkpoint?.url:message.sourceUrl;
      const sourceUrl=observedSource==='https://chatgpt.com/'?observedSource:ChatGPTHandoffTitle.chatUrl(observedSource);
      if(!sourceUrl)return; // Unknown source has no replay authority.
      const item={tabId,sourceUrl,message};requestStartRetries=0;
      pendingRequestStartWrites.set(requestStartKey(item),item);
      await persistPendingRequestStarts();
    }
    await ensureJournalStartupRecovery();
    try {await flushPendingRequestStarts();}
    catch(error) {
      // Terminal notices do not live in the start queue. A transient queue
      // read failure must not swallow this exact completion/failure signal.
      scheduleRequestStartRetry();
      if(start)throw error;
    }
    if(!start)await deliverConversationRequestEvent(tabId,message);
  } catch(error) {scheduleRequestStartRetry();}
}
async function deliverConversationRequestEvent(tabId,message,current=null) {
  let replayBinding;
  const validate=async()=>{
    if(!current)return true;
    const state=await current();
    if(state?.ok!==true)return state==='pending'?'pending':'stale';
    replayBinding={sourceUrl:state.sourceUrl,targetUrl:state.targetUrl,requestId:message.requestId,startedAt:message.startedAt};
    return true;
  };
  const deliver=async()=>{
    const acknowledgement=await chrome.tabs.sendMessage(tabId,replayBinding?{...message,replayBinding}:message);
    if(replayBinding&&acknowledgement?.ok===false){
      try {const state=await validate();return state===true?false:state;}
      catch {return false;} // A failed recheck is not permission to reinject.
    }
    return true;
  };
  let state=await validate();if(state!==true)return state;
  try {return await deliver();}catch{}
  // Startup and exact replay binding still precede content-script attachment.
  try {
    state=await validate();if(state!==true)return state;
    await chrome.scripting.executeScript({
      target:{tabId},
      files:['memory-maintenance.js','handoff-title.js','status-indicator.js','deferred-task-status.js','completion-state.js','goal-policy.js','goal-inline.js','content-script.js']
    });
    state=await validate();if(state!==true)return state;
    return await deliver();
  } catch(error) {
    console.warn('Prompt-Bound Alert: could not notify tab request watcher',error);
    return false;
  }
}
// A worker restart resumes exact undelivered observations from session storage.
void resumePendingRequestStarts();

// Activate DOM error observation in existing tabs without reloading pages.
async function installErrorWatchers() {
  const tabs = await chrome.tabs.query({ url: 'https://chatgpt.com/*' });
  await Promise.allSettled(tabs.map(async (tab) => {
    journalInBackground({kind:'tab.snapshot',discarded:tab.discarded,frozen:tab.frozen,status:tab.status},tab);
    try {await chrome.scripting.executeScript({target:{tabId:tab.id},world:'MAIN',files:['model-request-override.js']});}
    catch(error) {journalInBackground({kind:'model.override.unavailable',reason:String(error.message||error)},tab);}
    try {
      // This pass runs once per full extension load. A same-version reload
      // must replace invalidated listeners, even if its isolated global remains.
      await chrome.scripting.executeScript({target:{tabId:tab.id},func:()=>{try{globalThis.__chatgptNotifierDispose?.();}catch{}globalThis.__chatgptNotifierDispose=null;globalThis.__chatgptNotifierVersion=null;}});
      await chrome.scripting.executeScript({target:{tabId:tab.id},files:['memory-maintenance.js','handoff-title.js','status-indicator.js','deferred-task-status.js','completion-state.js','goal-policy.js','goal-inline.js','content-script.js']}); }
    catch (error) { journalInBackground({kind:'watcher.unavailable',reason:String(error.message || error)},tab); }
  }));
}
const watcherBootstrap=chrome.storage.session?ChatGPTWatcherBootstrap.create({session:chrome.storage.session,version:chrome.runtime.getManifest().version,install:installErrorWatchers}):null;
function activateErrorWatchers(){return ensureJournalStartupRecovery().then(()=>watcherBootstrap?watcherBootstrap.ensure():installErrorWatchers());}
let watcherRetryTimer=null;
function scheduleErrorWatchers(){
  void activateErrorWatchers().then(()=>{if(watcherRetryTimer!==null){clearTimeout(watcherRetryTimer);watcherRetryTimer=null;}}).catch(error=>{
    console.warn(error);
    if(watcherRetryTimer===null)watcherRetryTimer=setTimeout(()=>{watcherRetryTimer=null;scheduleErrorWatchers();},5000);
  });
}
chrome.runtime.onInstalled.addListener(scheduleErrorWatchers);
chrome.runtime.onStartup.addListener(scheduleErrorWatchers);
if(watcherBootstrap)scheduleErrorWatchers();

// One browser-owned alarm survives worker suspension and does not require
// opening, focusing, reloading or reinjecting any chat page. It asks the same
// content-side scanner to observe; all retry grants and budgets stay there.
// A wait carries one exact request fence and a digest, never a second sender.
const TASK_WAIT_ALARM='chatgpt-goal-task-wait';
let taskWaitPump=null,taskWaitPumpAgain=false,closedHandoffSweep=null;
// A missed tab-close event must not leave an unused, unrouteable send token
// blocking every Goal. This cancels only that current capability; it does not
// declare the historical transfer unsent, delete its context or replay it.
function revokeClosedHandoffTokens() {
  if(closedHandoffSweep)return closedHandoffSweep;
  closedHandoffSweep=(async()=>{
    if(typeof revokeClosedUnspentHandoff!=='function')return;
    await ensureJournalStartupRecovery();
    const meta=(await chrome.storage.local.get(JOURNAL_META))[JOURNAL_META];
    for(const [owner,token] of Object.entries(meta?.active||{})) {
      if(!/^\d+$/.test(owner)||!Number.isSafeInteger(Number(owner))||token?.kind!=='handoff.sending'||
          token.consumed!==undefined&&token.consumed!==false||
          [token.chatUrl,token.sourceUrl,meta.tabs?.[owner]?.url].some(url=>ChatGPTGoalPolicy.canonical(url)))continue;
      try {await revokeClosedUnspentHandoff(Number(owner),token.operationId,token);}
      catch(error) {console.warn('Closed handoff token retained',error?.code||'HANDOFF_TOKEN_UNPROVEN');}
    }
  })().finally(()=>{closedHandoffSweep=null;});
  return closedHandoffSweep;
}
async function taskWaitDigest(text) {
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes),x=>x.toString(16).padStart(2,'0')).join('');
}
function withTaskWaitCompletion(store) {
  return Object.freeze({...store,observeNativeTaskWait:async input=>{
    const goal=await store.get(input.url);
    if(!goal||goal.taskWait||goal.operation||goal.phase!=='waiting')return {ok:false};
    const prepared=await prepareTaskWait(store,input.url,input.tabId,null,null,goal.expectedPromptKey);
    if(!prepared?.nativeWaitOnly)return {ok:false};
    const evidence=prepared.evidence;
    const result=await store.acceptNativeTaskWait({...input,completionKey:evidence.completionKey,promptKey:evidence.promptKey,
      userId:evidence.userId,response:'TASK_WAIT '+evidence.minutes,rawExact:false,nativeMarkerPending:false,
      taskWaitEvidence:evidence,nativeTaskWaitRecord:prepared.goal,verifiedQueuedResumeFence:prepared.goal.queuedResumeFence||null,proofStillCurrent:prepared.proof});
    void pumpTaskWaits().catch(console.error);return result;
  },report:async input=>{const result=await store.report(input);
    if(input.status==='confirmed')void reconcileStagedTaskWait(store,input.url,input.tabId).catch(console.error);return result;},recoverTab:async tab=>{const result=await store.recoverTab(tab);const url=ChatGPTGoalPolicy.canonical(tab.url);if(url&&result?.replayed)await reconcileWaitingGoalAnswer(tab.id,url);void pumpTaskWaits().catch(console.error);return result;},control:async input=>{const result=await store.control(input);void pumpTaskWaits().catch(console.error);return result;},completion:async input=>{
    const minutes=ChatGPTGoalPolicy.taskWaitMinutes(input.response);
    if(minutes===null||ChatGPTGoalPolicy.terminalMarker(input.response,input.rawExact,input.nativeVerified))return store.completion(input);
    const current=await store.get(input.url);
    if(current?.manualPending||['sending','clicked'].includes(current?.phase))
      return store.completion({...input,response:'TASK_WAIT '+minutes});
    // A terminal budget decision does not authorize a wait or a send. Do not
    // strand an exhausted Goal on missing wait-specific evidence. Existing
    // queued and handoff fences still require their normal reconciliation.
    const boundHandoff=current?.handoffPending&&typeof input.handoffBinding?.id==='string'&&
      input.handoffBinding.id===current.handoffId&&input.handoffBinding.acceptedUserId===current.handoffAcceptedUserId&&
      input.tabId===current.handoffTabId;
    if(current&&!current.queuedResumeFence&&(!current.handoffPending||boundHandoff)&&
        ChatGPTGoalPolicy.decision(current,input.response,input.rawExact,input.nativeVerified,Date.now())==='budget')
      return store.completion(input);
    const prepared=await prepareTaskWait(store,input.url,input.tabId,minutes,input.completionKey,input.promptKey);
    if(!prepared)return {ok:false,pendingWait:true,errorCode:'TASK_WAIT_REQUEST_UNPROVEN',record:await store.get(input.url)};
    const prior=input.proofStillCurrent;
    const accept=prepared.nativeWaitOnly?store.acceptNativeTaskWait:store.completion;
    const result=await accept({...input,...(prepared.nativeWaitOnly?{response:'TASK_WAIT '+minutes,rawExact:false,nativeMarkerPending:false,nativeTaskWaitRecord:prepared.goal}:{}),userId:prepared.evidence.userId,taskWaitEvidence:prepared.evidence,
      verifiedQueuedResumeFence:prepared.goal.queuedResumeFence||null,
      proofStillCurrent:()=>prepared.proof()&&(!prior||prior())});
    void pumpTaskWaits().catch(console.error);return result;
  }});
}
async function reconcileStagedTaskWait(store,url,tabId) {
  const goal=await store.get(url);
  if(!goal||!['waiting','paused'].includes(goal.phase)||goal.operation||goal.taskWait||goal.manualPending||goal.handoffPending)return;
  const staged=goal.earlyCompletion;
  if(!staged||ChatGPTGoalPolicy.taskWaitMinutes(staged.response)===null)return;
  // The compact staged marker is only a wake-up hint; acceptance probes the
  // same current native answer and journal fence again before setting dueAt.
  await goalController.completion({...staged,url,tabId,verifiedQueuedResumeFence:goal.queuedResumeFence||null});
}
// Reload may lose the session receipt for the last positively confirmed
// automatic send. Recover observation only from its exact durable operation.
async function taskWaitConfirmedAutomatic(goal,checkpoint,n,url,tabId,promptKey) {
  const op=goal.lastConfirmedOperation;
  if(!op?.id||op.tabId!==tabId||!['waiting','paused'].includes(goal.phase)||goal.operation||goal.handoffPending||goal.expectedPromptKey!==promptKey||
      checkpoint?.schema!==1||checkpoint.state!=='complete'||checkpoint.url!==url||checkpoint.promptKey!==promptKey||
      checkpoint.nativeUserId!==n.userId||checkpoint.submittedUserId!==n.userId||
      typeof checkpoint.submittedUserId!=='string'||!/^[a-z0-9-]{16,64}$/i.test(checkpoint.submittedUserId)||checkpoint.nativeUserSentAtMs!==n.userSentAtMs||
      n.nativeUserRequestIdentity!==true||n.lastUserSentAtMs!==n.userSentAtMs||!Number.isFinite(checkpoint.startedAt)||
      checkpoint.startedAt<=0||!ChatGPTGoalPolicy.nativeTimeMatches(n.userSentAtMs,checkpoint.startedAt)||!checkpoint.requestId||
      !Number.isSafeInteger(checkpoint.requestSequence)||checkpoint.requestSequence<1||typeof n.userText!=='string')return null;
  return taskWaitAutomaticJournal(goal,checkpoint,n,url,tabId,promptKey);
}
async function taskWaitAutomaticJournal(goal,checkpoint,n,url,tabId,promptKey,nativeAnchor=null) {
  const op=goal.lastConfirmedOperation;
  let journal;try{journal=await ChatGPTGoalRecoveryJournal.read(chrome.storage.local,{url,goalId:goal.id,operationId:op.id,tabIds:[tabId]});}catch{return null;}
  const own=journal.events.filter(e=>e.operationId===op.id),one=kind=>own.filter(e=>e.kind===kind),
    grants=one('send.authorized'),sends=one('send.dispatched'),requests=one('request.started'),confirmed=one('goal.confirmed');
  if(grants.length!==1||sends.length!==1||requests.length!==1||confirmed.length!==1||
      own.some(e=>e.tabId!==tabId||!(e.sourceUrl===url||e.kind==='request.started'&&
        (!e.sourceUrl||e.sourceUrl==='https://chatgpt.com/')&&e.observedTabUrl===url)||e.goalId&&e.goalId!==goal.id)||
      confirmed[0].goalId!==goal.id||confirmed[0].promptKey!==promptKey||
      confirmed[0].userId&&confirmed[0].userId!==n.userId||confirmed[0].requestId&&confirmed[0].requestId!==checkpoint.requestId||
      requests[0].sequence!==checkpoint.requestSequence||requests[0].requestId!==checkpoint.requestId||requests[0].eventAt!==checkpoint.startedAt||
      !(grants[0].sequence<sends[0].sequence&&grants[0].sequence<requests[0].sequence&&
        sends[0].sequence<confirmed[0].sequence&&requests[0].sequence<confirmed[0].sequence)||
      !Number.isFinite(grants[0].recordedAt)||!Number.isFinite(sends[0].recordedAt)||sends[0].recordedAt<grants[0].recordedAt||
      typeof grants[0].text!=='string'||!grants[0].text||grants[0].text!==(sends[0].requestedText===undefined?sends[0].text:sends[0].requestedText)||
      typeof sends[0].text!=='string'||!sends[0].text||![sends[0].text,sends[0].requestedText].includes(n.userText))return null;
  const request=requests[0],wire=typeof requestWireSource==='function'?requestWireSource(request):null;
  if(wire&&(wire!==url||request.wireUserId!==n.userId))return null;
  const typed=journal.events.find(e=>e.sequence===checkpoint.sourceBindingSequence),
    typedSource=Number.isSafeInteger(checkpoint.sourceBindingSequence)&&checkpoint.sourceBindingSequence>request.sequence&&
      checkpoint.sourceBindingSequence<=journal.head&&typed?.schema===1&&typed.kind==='request.source_bound'&&typed.tabId===tabId&&typed.operationId===op.id&&
      typed.requestSequence===request.sequence&&typed.requestId===request.requestId&&typed.startedAt===request.eventAt&&
      typed.sourceUrl===url&&typed.userId===n.userId&&typed.promptKey===promptKey&&typed.proof==='captured-native-user'&&
      (typed.nativeUserSentAtMs===n.userSentAtMs||nativeAnchor&&nativeTaskWaitClockMatches(nativeAnchor,typed.nativeUserSentAtMs,n.userSentAtMs,checkpoint.startedAt));
  // A native local alias is not a route. It additionally needs an immutable
  // captured wire or typed source proof, independent of the tab URL snapshot.
  if(n.nativeConversationId!==new URL(url).pathname.split('/').at(-1)&&
      !(/^local-chatgpt:[a-z0-9-]+$/.test(n.nativeConversationId||'')&&(wire===url&&request.wireUserId===n.userId||typedSource)))return null;
  return journal;
}
// The saved-chat steering binder already proved the captured request against
// the unique mounted server user without a clock. Reuse only that exact
// durable binding and checkpoint; never turn a missing time into zero.
function taskWaitCapturedManual(goal,checkpoint,n,url,tabId,receipt,promptKey) {
  const binding=goal?.manualStart;
  return n?.userSentAtMs===null&&n.lastUserSentAtMs===null&&n.nativeUserRequestIdentity===true&&
    n.url===url&&n.isLatest===true&&n.isReadOnly===false&&n.promptKey===promptKey&&goal.expectedPromptKey===promptKey&&
    binding?.bindingProof==='request-user-id'&&binding.userSentAtMs===null&&binding.tabId===tabId&&
    binding.url===url&&binding.sourceUrl===url&&binding.promptKey===promptKey&&
    typeof n.userId==='string'&&n.userId&&binding.userId===n.userId&&typeof n.userText==='string'&&binding.userText===n.userText&&
    checkpoint?.schema===1&&['active','complete'].includes(checkpoint.state)&&checkpoint.url===url&&
    checkpoint.requestSourceUrl===url&&checkpoint.promptKey===promptKey&&checkpoint.submittedUserId===n.userId&&
    (checkpoint.nativeUserId==null||checkpoint.nativeUserId===n.userId)&&checkpoint.nativeUserSentAtMs==null&&
    typeof checkpoint.requestId==='string'&&checkpoint.requestId&&Number.isFinite(checkpoint.startedAt)&&checkpoint.startedAt>0&&
    Number.isSafeInteger(checkpoint.requestSequence)&&checkpoint.requestSequence>0&&
    binding.requestId===checkpoint.requestId&&binding.startedAt===checkpoint.startedAt&&
    (n.nativeConversationId==null||n.nativeConversationId===new URL(url).pathname.split('/').at(-1)||
      /^local-chatgpt:[a-z0-9-]+$/.test(n.nativeConversationId||''))&&
    (receipt?receipt.url===url&&receipt.requestId===checkpoint.requestId&&receipt.startedAt===checkpoint.startedAt&&
      receipt.submittedUserId===n.userId&&!receipt.operationId:checkpoint.state==='complete');
}
async function nativeTaskWaitAnchor(goal,checkpoint,receipt,url,tabId) {
  const cp=checkpoint;
  if(typeof inspectNativeTaskWait!=='function'||cp?.schema!==1||!['active','complete'].includes(cp.state)||cp.url!==url||
      !Number.isSafeInteger(cp.requestSequence)||cp.requestSequence<1||typeof cp.requestId!=='string'||!cp.requestId||
      !Number.isFinite(cp.startedAt)||!goal.expectedPromptKey||cp.promptKey&&cp.promptKey!==goal.expectedPromptKey||
      typeof cp.submittedUserId!=='string'||!/^[a-z0-9-]{16,64}$/i.test(cp.submittedUserId)||
      cp.nativeUserId&&cp.nativeUserId!==cp.submittedUserId||receipt&&(receipt.requestId!==cp.requestId||receipt.startedAt!==cp.startedAt||
        receipt.submittedUserId!==undefined&&receipt.submittedUserId!==cp.submittedUserId||receipt.url&&ChatGPTGoalPolicy.canonical(receipt.url)!==url))return null;
  const requestKey=JOURNAL_PREFIX+String(cp.requestSequence).padStart(12,'0'),typedKey=Number.isSafeInteger(cp.sourceBindingSequence)?JOURNAL_PREFIX+String(cp.sourceBindingSequence).padStart(12,'0'):null;
  const rows=await chrome.storage.local.get([requestKey,...(typedKey?[typedKey]:[])]),request=rows[requestKey],typed=typedKey&&rows[typedKey];
  const source=ChatGPTGoalPolicy.canonical(request?.sourceUrl),observed=ChatGPTGoalPolicy.canonical(request?.observedTabUrl);
  if(request?.kind!=='request.started'||request.sequence!==cp.requestSequence||request.tabId!==tabId||request.requestId!==cp.requestId||
      request.eventAt!==cp.startedAt||!(source===url||!source&&observed===url&&[undefined,null,'','https://chatgpt.com/'].includes(request.sourceUrl)))return null;
  const wire=typeof requestWireSource==='function'?requestWireSource(request):null;
  if(wire&&(wire!==url||request.wireUserId!==cp.submittedUserId))return null;
  const typedSource=typed?.schema===1&&typed.kind==='request.source_bound'&&typed.sequence===cp.sourceBindingSequence&&typed.sequence>request.sequence&&
    typed.tabId===tabId&&typed.operationId===(request.operationId||null)&&typed.requestSequence===request.sequence&&typed.requestId===request.requestId&&
    typed.startedAt===request.eventAt&&typed.userId===cp.submittedUserId&&typed.sourceUrl===url&&typed.promptKey===goal.expectedPromptKey&&typed.proof==='captured-native-user';
  const binding=goal.manualSupplementBinding?.promptKey===goal.expectedPromptKey?goal.manualSupplementBinding:goal.manualStart;
  const manualBase=binding?.tabId===tabId&&binding.requestId===cp.requestId&&binding.startedAt===cp.startedAt&&
    binding.promptKey===goal.expectedPromptKey&&binding.userId===cp.submittedUserId&&ChatGPTGoalPolicy.canonical(binding.sourceUrl)===url&&
    typeof binding.userText==='string'&&!request.operationId;
  const capturedNull=manualBase&&binding===goal.manualStart&&binding.bindingProof==='request-user-id'&&binding.userSentAtMs===null&&
    binding.url===url&&cp.requestSourceUrl===url&&cp.nativeUserSentAtMs==null&&(wire===url||typedSource)&&
    (receipt?receipt.url===url&&receipt.submittedUserId===binding.userId&&!receipt.operationId:cp.state==='complete');
  const manual=manualBase&&(Number.isFinite(binding.userSentAtMs)&&ChatGPTGoalPolicy.nativeTimeMatches(binding.userSentAtMs,cp.startedAt)||capturedNull);
  let userTexts=manual?[binding.userText]:null;
  if(!manual) {
    const op=goal.lastConfirmedOperation;
    if(!op?.id||op.tabId!==tabId||request.operationId!==op.id)return null;
    let journal;try {journal=await ChatGPTGoalRecoveryJournal.read(chrome.storage.local,{url,goalId:goal.id,operationId:op.id,tabIds:[tabId]});}catch{return null;}
    const sends=journal.events.filter(e=>e.kind==='send.dispatched'&&e.operationId===op.id&&e.tabId===tabId&&e.sourceUrl===url);
    if(sends.length!==1)return null;
    userTexts=[...new Set([sends[0].text,sends[0].requestedText].filter(text=>typeof text==='string'&&text.length>0))];
  }
  if(!userTexts?.length||userTexts.some(text=>text.length>(manual?10000:2000000)))return null;
  const expected={userId:cp.submittedUserId,userTexts,promptKey:goal.expectedPromptKey,requestId:cp.requestId,
    requestSequence:cp.requestSequence,startedAt:cp.startedAt,
    ...(manual?{userSentAtMs:binding.userSentAtMs}:Number.isFinite(cp.nativeUserSentAtMs)?{userSentAtMs:cp.nativeUserSentAtMs}:
      typedSource&&Number.isFinite(typed.nativeUserSentAtMs)?{userSentAtMs:typed.nativeUserSentAtMs}:{}),
    ...(wire===url&&request.wireUserId===cp.submittedUserId||typedSource?{sourceProof:{kind:wire?'wire':'typed',url,userId:cp.submittedUserId,
      requestId:cp.requestId,requestSequence:cp.requestSequence,startedAt:cp.startedAt}}:{})};
  if(expected.sourceProof&&Number.isFinite(expected.userSentAtMs)&&ChatGPTGoalPolicy.nativeTimeMatches(expected.userSentAtMs,cp.startedAt))
    expected.allowClockHydration=true;
  return {expected,manual,typedSource,typed,binding};
}
function nativeTaskWaitClockMatches(anchor,captured,actual,startedAt) {
  return captured===actual||anchor.expected.allowClockHydration===true&&Number.isFinite(captured)&&Number.isFinite(actual)&&
    ChatGPTGoalPolicy.nativeTimeMatches(captured,startedAt)&&ChatGPTGoalPolicy.nativeTimeMatches(actual,startedAt)&&Math.abs(actual-captured)<=10000;
}
async function prepareTaskWait(store,url,tabId,minutes,completionKey,promptKey,live=()=>true) {
  const proof=goalRecoveryProof([journalIngressSnapshot(tabId,url)],url);
  const observing=goalRequestObservations.get(tabId);if(observing)await observing;
  await journalQueue;
  const goal=await store.get(url);
  if(!live()||!proof()||!goal||goal.stopRequested||goal.pauseRequested&&goal.phase!=='paused'||goal.manualPending||goal.manualOverride||Date.now()>=goal.deadlineAt)return null;
  const snapshot=JSON.stringify(goal),receipt=await latestRequestReceipt(tabId),checkpoint=await completionCheckpointRead(tabId);
  let nativeAnchor=null,nativeWaitOnly=goal.taskWait?.nativeOnly===true;
  const inspect=async()=>{
    if(!nativeWaitOnly) {
      const [value]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true]});
      if(value?.result?.ok)return value.result;
      nativeAnchor=await nativeTaskWaitAnchor(goal,checkpoint,receipt,url,tabId);if(!nativeAnchor)return value?.result;
      nativeWaitOnly=true;
    }
    nativeAnchor ||= await nativeTaskWaitAnchor(goal,checkpoint,receipt,url,tabId);if(!nativeAnchor)return {ok:false};
    const [value]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectNativeTaskWait,args:[url,nativeAnchor.expected]});
    const n=value?.result;
    if(n?.ok!==true||n.taskWaitNativeOnly!==true||!Number.isInteger(n.minutes)||n.minutes<1||n.minutes>1440||
        typeof n.taskWaitResponse!=='string'||ChatGPTGoalPolicy.taskWaitMinutes(n.taskWaitResponse)!==n.minutes)return {ok:false};
    return {...n,nativeUserRequestIdentity:true,goalResponse:n.taskWaitResponse,goalRawExact:false,goalMarkerPending:false,
      isLatest:true,isReadOnly:false,generating:false,hasError:false,turnStatus:'complete',assistantCompleted:true,assistantPhase:'final_answer'};
  };
  const n=await inspect();
  const complete=value=>value?.ok&&value.url===url&&value.isLatest===true&&value.isReadOnly===false&&value.generating===false&&
    value.hasError===false&&value.turnStatus==='complete'&&value.assistantCompleted===true&&value.assistantPhase==='final_answer'&&value.userId&&value.assistantKey;
  if(nativeWaitOnly&&minutes===null){minutes=n?.minutes;completionKey=n?.promptKey+'|'+n?.assistantKey;}
  if(!complete(n)||n.promptKey!==promptKey||n.promptKey+'|'+n.assistantKey!==completionKey||ChatGPTGoalPolicy.taskWaitMinutes(n.goalResponse)!==minutes)return null;
  const capturedManual=taskWaitCapturedManual(goal,checkpoint,n,url,tabId,receipt,promptKey);
  let fence=goal.queuedResumeFence,durableManual=false,durableAutomatic=null;
  if(nativeWaitOnly) {
    durableManual=nativeAnchor.manual;
    if(!durableManual) {
      durableAutomatic=await taskWaitAutomaticJournal(goal,checkpoint,n,url,tabId,promptKey,nativeAnchor);
      if(!durableAutomatic)return null;
    }
    if(/^local-chatgpt:/.test(n.nativeConversationId||''))nativeAnchor.expected.conversationAlias=n.nativeConversationId;
  }
  if(!fence) {
    const binding=goal.manualSupplementBinding?.promptKey===promptKey?goal.manualSupplementBinding:goal.manualStart;
    // Extension reload clears the session cache. A completed checkpoint and
    // the exact durable manual binding can recover observation of this saved
    // chat; they do not authorize a send or replace a conflicting receipt.
    durableManual=nativeWaitOnly?nativeAnchor.manual:
      (receipt===null||receipt===undefined)&&(capturedManual||checkpoint?.schema===1&&checkpoint.state==='complete'&&
      ChatGPTGoalPolicy.canonical(checkpoint.url)===url&&checkpoint.nativeUserId===n.userId&&
      typeof checkpoint.requestId==='string'&&checkpoint.requestId&&Number.isFinite(checkpoint.startedAt)&&checkpoint.startedAt>0&&
      n.nativeUserRequestIdentity===true&&n.nativeConversationId===new URL(url).pathname.split('/').at(-1)&&
      binding?.tabId===tabId&&binding.requestId===checkpoint.requestId&&binding.startedAt===checkpoint.startedAt&&
      binding.promptKey===promptKey&&binding.userId===n.userId&&ChatGPTGoalPolicy.canonical(binding.sourceUrl)===url);
    if(!nativeWaitOnly&&(receipt===null||receipt===undefined)&&!durableManual)durableAutomatic=await taskWaitConfirmedAutomatic(goal,checkpoint,n,url,tabId,promptKey);
    if((!nativeWaitOnly&&checkpoint?.promptKey!==promptKey)||!Number.isSafeInteger(checkpoint.requestSequence)||checkpoint.requestSequence<1||
        (!durableManual&&!durableAutomatic&&(!receipt||receipt.requestId!==checkpoint.requestId||receipt.startedAt!==checkpoint.startedAt)))return null;
    if(!nativeWaitOnly&&checkpoint.nativeUserId!==n.userId&&receipt?.submittedUserId!==n.userId&&binding?.userId!==n.userId)return null;
    fence={requestId:checkpoint.requestId,startedAt:checkpoint.startedAt,requestSequence:checkpoint.requestSequence,userId:n.userId};
  }
  const capturedFence=capturedManual&&checkpoint.requestSequence===fence.requestSequence&&
    checkpoint.requestId===fence.requestId&&checkpoint.startedAt===fence.startedAt;
  if(fence.userId!==n.userId||!ChatGPTGoalPolicy.nativeTimeMatches(n.userSentAtMs,fence.startedAt)&&!capturedFence||
      receipt&&(receipt.requestId!==fence.requestId||receipt.startedAt!==fence.startedAt))return null;
  if(nativeWaitOnly&&(n.userId!==checkpoint.submittedUserId||checkpoint.nativeUserId&&checkpoint.nativeUserId!==n.userId||
      checkpoint.nativeUserSentAtMs!==undefined&&!nativeTaskWaitClockMatches(nativeAnchor,checkpoint.nativeUserSentAtMs,n.userSentAtMs,checkpoint.startedAt)||
      n.userSentAtMs!==n.lastUserSentAtMs||nativeAnchor.manual&&!nativeTaskWaitClockMatches(nativeAnchor,nativeAnchor.binding.userSentAtMs,n.userSentAtMs,checkpoint.startedAt)||
      nativeAnchor.typedSource&&!nativeTaskWaitClockMatches(nativeAnchor,nativeAnchor.typed.nativeUserSentAtMs,n.userSentAtMs,checkpoint.startedAt)))return null;
  const meta=(await chrome.storage.local.get(JOURNAL_META))[JOURNAL_META],head=meta?.sequence;
  if(!Number.isSafeInteger(head)||head<fence.requestSequence||Object.entries(meta.active||{}).some(([owner,value])=>value&&
      (Number(owner)===tabId||[value.chatUrl,value.sourceUrl,meta.tabs?.[owner]?.url].some(x=>ChatGPTGoalPolicy.canonical(x)===url)||
        ![value.chatUrl,value.sourceUrl,meta.tabs?.[owner]?.url].some(x=>ChatGPTGoalPolicy.canonical(x)))))return null;
  let foreign={requestSequences:[],writeErrorSequences:[]};
  try {if(globalThis.ChatGPTGoalRecoveryJournal?.foreignSuffixEvents)foreign=await ChatGPTGoalRecoveryJournal.foreignSuffixEvents({
    storage:chrome.storage.local,url,tabId,fence,meta,goalId:goal.id,operationId:goal.operation?.id});}catch{return null;}
  const foreignRequests=new Set(foreign.requestSequences),foreignErrors=new Set(foreign.writeErrorSequences);
  const rootProof=goal.restoredOriginal;
  const restoredAnchor=goal.restoredIntent?.confirmation==='explicit-root-user'&&goal.url===url&&goal.originUrl===url&&
    rootProof?.sourceUrl==='https://chatgpt.com/'&&rootProof.allocationUrl===url&&rootProof.tabId===tabId&&
    rootProof.requestId===goal.restoredIntent.requestId&&rootProof.startedAt===goal.restoredIntent.startedAt&&
    rootProof.requestSequence===fence.requestSequence&&rootProof.requestId===fence.requestId&&
    rootProof.startedAt===fence.startedAt&&rootProof.submittedUserId===fence.userId&&
    Number.isSafeInteger(rootProof.allocationSequence)&&rootProof.allocationSequence>fence.requestSequence;
  // An unsaved ROOT request without the established explicit allocation proof
  // remains pending with a concrete diagnostic; it never becomes a continuation.
  let capturedManualWitnesses=0;
  for(let first=fence.requestSequence;first<=head;first+=50) {
    const keys=Array.from({length:Math.min(50,head-first+1)},(_,i)=>JOURNAL_PREFIX+String(first+i).padStart(12,'0'));
    const rows=await chrome.storage.local.get(keys);
    for(let i=0;i<keys.length;i++) {
      const row=rows[keys[i]],sequence=first+i;
      if(!row||row.sequence!==sequence||row.previousWriteError&&!foreignErrors.has(sequence)&&!(restoredAnchor&&sequence===fence.requestSequence))return null;
      const source=ChatGPTGoalPolicy.canonical(row.sourceUrl),observed=ChatGPTGoalPolicy.canonical(row.observedTabUrl),wire=typeof requestWireSource==='function'?requestWireSource(row):null;
      if(sequence===fence.requestSequence) {
        if(wire&&(wire!==url||row.wireUserId!==fence.userId))return null;
        const root=restoredAnchor;
        if(row.kind!=='request.started'||row.tabId!==tabId||row.requestId!==fence.requestId||row.eventAt!==fence.startedAt||
            !(source===url||!source&&observed===url||root&&row.sourceUrl==='https://chatgpt.com/')||
            durableManual&&row.operationId!==null&&row.operationId!==undefined||
            capturedFence&&(row.operationId!=null||source!==url||observed&&observed!==url))return null;
      } else if(row.kind==='request.started'&&(row.tabId===tabId||source===url||observed===url||wire===url||!source&&!observed&&!foreignRequests.has(sequence)))return null;
      if(capturedFence&&row.kind==='goal.manual_started'&&row.requestId===fence.requestId) {
        if(sequence===fence.requestSequence||row.goalId!==goal.id||row.operationId!==goal.id||row.tabId!==tabId||
            row.sourceUrl!==url||row.composerSourceUrl!==url||row.startedAt!==fence.startedAt||row.userId!==fence.userId||
            row.promptKey!==promptKey||row.userSentAtMs!==null||row.bindingProof!=='request-user-id'||row.text!==n.userText)return null;
        capturedManualWitnesses++;
      }
      if(goal.operation?.waitId&&row.operationId===goal.operation.id&&['goal.send_intent','send.authorized','send.dispatched'].includes(row.kind))return null;
    }
  }
  if(capturedFence&&capturedManualWitnesses!==1)return null;
  const digest=await taskWaitDigest(n.goalResponse),fresh=await inspect();
  if(!complete(fresh)||fresh.promptKey!==n.promptKey||fresh.userId!==n.userId||fresh.assistantKey!==n.assistantKey||
      fresh.goalResponse!==n.goalResponse||fresh.goalRawExact!==n.goalRawExact||fresh.goalMarkerPending!==n.goalMarkerPending||
      nativeWaitOnly&&fresh.assistantId!==n.assistantId||
      (nativeWaitOnly||durableManual||durableAutomatic||capturedFence)&&(fresh.nativeUserRequestIdentity!==true||fresh.userSentAtMs!==n.userSentAtMs||fresh.nativeConversationId!==n.nativeConversationId)||
      (nativeWaitOnly||durableAutomatic||capturedFence)&&(fresh.userText!==n.userText||fresh.lastUserSentAtMs!==n.lastUserSentAtMs)||
      goal.taskWait&&(goal.taskWait.replyDigest!==digest||goal.taskWait.tabId!==tabId)||!live()||!proof()||
      nativeWaitOnly&&goal.taskWait&&goal.taskWait.nativeAssistantId!==n.assistantId||
      ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url||
      (nativeWaitOnly||durableManual||durableAutomatic||capturedFence)&&JSON.stringify(await completionCheckpointRead(tabId))!==JSON.stringify(checkpoint)||
      JSON.stringify(await store.get(url))!==snapshot||JSON.stringify(await latestRequestReceipt(tabId))!==JSON.stringify(receipt))return null;
  if(durableAutomatic) {
    let refreshed;try{refreshed=await ChatGPTGoalRecoveryJournal.refresh(chrome.storage.local,durableAutomatic);}catch{return null;}
    if(JSON.stringify(refreshed.events)!==JSON.stringify(durableAutomatic.events)||
        JSON.stringify(await completionCheckpointRead(tabId))!==JSON.stringify(checkpoint)||
        JSON.stringify(await store.get(url))!==snapshot||JSON.stringify(await latestRequestReceipt(tabId))!==JSON.stringify(receipt)||!live()||!proof())return null;
  }
  // The atomic writer revalidates the entire exact suffix before acceptance,
  // maturity and intent. Unrelated appended rows do not invalidate native proof.
  return {goal,nativeWaitOnly,proof:()=>live()&&proof(),evidence:{minutes,completionKey,promptKey,userId:n.userId,assistantKey:n.assistantKey,replyDigest:digest,tabId,fence,
    ...(nativeWaitOnly?{nativeOnly:true,assistantId:n.assistantId,nativeUserSentAtMs:n.userSentAtMs}:{})}};
}
async function boundedTaskWaitProof(goal,tabId) {
  let live=true,timer;
  try{return await Promise.race([prepareTaskWait(goalController,goal.url,tabId,goal.taskWait.minutes,
    goal.taskWait.completionKey,goal.taskWait.promptKey,()=>live),new Promise(resolve=>{timer=setTimeout(()=>{live=false;resolve(null);},3000);})]);}
  finally{clearTimeout(timer);}
}
async function pumpTaskWaits() {
  if(!chrome.alarms?.create||!chrome.alarms?.clear)return;
  if(taskWaitPump){taskWaitPumpAgain=true;return taskWaitPump;}
  taskWaitPump=(async()=>{
    do {
    taskWaitPumpAgain=false;
    await ensureGoalCoordinatorRecovery();
    const groups=new Map();
    for(const tab of await chrome.tabs.query({url:'https://chatgpt.com/*'})) {
      const url=ChatGPTGoalPolicy.canonical(tab.url);if(!url)continue;
      if(!groups.has(url))groups.set(url,[]);groups.get(url).push(tab);
    }
    let wake=Infinity;
    for(const [url,tabs] of groups) {
      try {
        const goal=await goalController.get(url),wait=goal?.taskWait;if(!wait)continue;
        const now=Date.now(),owner=tabs.find(tab=>tab.id===wait.tabId);
        if(now>=goal.deadlineAt)continue;
        wake=Math.min(wake,Math.max(now+1000,Math.min(goal.deadlineAt,wait.dueAt>now?wait.dueAt:now+300000)));
        if(!owner||owner.discarded||owner.frozen||owner.status!=='complete'||goal.phase==='paused'||
            wait.dueAt>now||goal.stopRequested||goal.pauseRequested||goal.manualPending||goal.manualOverride)continue;
        const reserved=goal.operation?.waitId===wait.id&&goal.operation.status==='reserved'&&['preparing','blocked'].includes(goal.phase);
        if(!reserved&&(goal.phase!=='waiting'||goal.operation))continue;
        if(!reserved) {
          let timer;
          try {await Promise.race([reconcileWaitingGoalAnswer(owner.id,url),new Promise(resolve=>{timer=setTimeout(()=>resolve(null),3000);})]);}
          finally {clearTimeout(timer);}
          if(JSON.stringify(await goalController.get(url))!==JSON.stringify(goal))continue;
        }
        const prepared=await boundedTaskWaitProof(goal,owner.id);if(!prepared)continue;
        let timer;
        const input={url,tabId:owner.id,id:goal.id,waitId:wait.id,expectedRecord:prepared.goal,
          proofStillCurrent:prepared.proof};
        const delivery=reserved?goalController.reproveTaskWait({...input,operationId:goal.operation.id,noGrantVerified:true}):goalController.matureTaskWait(input);
        try {await Promise.race([delivery,new Promise(resolve=>{timer=setTimeout(()=>resolve(null),3000);})]);}
        finally {clearTimeout(timer);}
      }catch(error){console.warn('TASK_WAIT proof pending',String(error).slice(0,180));}
    }
    try {
      if(Number.isFinite(wake))await chrome.alarms.create(TASK_WAIT_ALARM,{when:wake});
      else await chrome.alarms.clear(TASK_WAIT_ALARM);
    }catch(error){console.warn('TASK_WAIT alarm pending',String(error).slice(0,180));}
    }while(taskWaitPumpAgain);
  })().finally(()=>{
    taskWaitPump=null;
    if(taskWaitPumpAgain)void pumpTaskWaits().catch(console.error);
  });
  return taskWaitPump;
}

const ERROR_RECHECK_ALARM='chatgpt-periodic-error-recheck';
let errorRecheckRunning=false;
async function recheckOpenChatErrors() {
  if(errorRecheckRunning)return;
  errorRecheckRunning=true;
  try {
    const tabs=await chrome.tabs.query({url:'https://chatgpt.com/*'});
    await Promise.allSettled(tabs.filter(tab=>Number.isInteger(tab.id)&&tab.id>=0&&
      tab.status==='complete'&&!tab.discarded&&!tab.frozen&&ChatGPTGoalPolicy.canonical(tab.url)).map(tab=>
      (async()=>{
        let timer;
        try {
          // Observation only: one unresponsive renderer must not hold the
          // browser-wide scan forever. A late acknowledgement grants no send.
          await Promise.race([
            chrome.tabs.sendMessage(tab.id,{type:'CHATGPT_ERROR_RECHECK',url:ChatGPTGoalPolicy.canonical(tab.url)}),
            new Promise(resolve=>{timer=setTimeout(resolve,3000);})
          ]);
        } finally {if(timer!==undefined)clearTimeout(timer);}
      })()));
  } finally {errorRecheckRunning=false;}
}
function installPeriodicErrorRechecks() {
  if(!chrome.alarms?.onAlarm?.addListener)return;
  chrome.alarms.onAlarm.addListener(alarm=>{
    if(alarm.name===TASK_WAIT_ALARM)void pumpTaskWaits().catch(console.error);
    if(alarm.name===ERROR_RECHECK_ALARM)void revokeClosedHandoffTokens().then(()=>pumpTaskWaits()).catch(console.error);
    if(alarm.name===ERROR_RECHECK_ALARM)void recheckOpenChatErrors().catch(()=>{});
  });
  void chrome.alarms.get(ERROR_RECHECK_ALARM).then(alarm=>{
    if(!alarm||alarm.periodInMinutes!==5)return chrome.alarms.create(ERROR_RECHECK_ALARM,{delayInMinutes:5,periodInMinutes:5});
  }).catch(()=>{});
}
installPeriodicErrorRechecks();

chrome.webRequest.onBeforeRequest.addListener((details) => {
  if (!isAnswerStreamRequest(details)) return;
  const receipt=statusReceipt();
  const identity=ChatGPTGoalRequestProof.readUserIdentity(details);
  const capturedWireSource=identity?.conversationId?{url:'https://chatgpt.com/c/'+identity.conversationId,userId:identity.userId}:undefined;
  const requestUrl=ChatGPTHandoffTitle.chatUrl(details.documentUrl)||'https://chatgpt.com/';
  const submission=ChatGPTGoalRequestProof.read(details);
  const handoffSubmission=ChatGPTGoalRequestProof.readHandoff?.(details)||null;
  const request={startedAt:details.timeStamp,requestId:details.requestId||null,receipt,url:ChatGPTHandoffTitle.chatUrl(details.documentUrl),
    ...(submission?.userId?{submittedUserId:submission.userId}:{})};
  manualRequestReceiptsByTab.set(details.tabId,request);
  void rememberRequestReceipt(details.tabId,request).catch(()=>{});
  const checkpointStarted=completionCheckpointStart(details.tabId,{startedAt:details.timeStamp,requestId:details.requestId,url:requestUrl,
    requestSourceUrl:requestUrl,submittedUserId:identity?.userId,wireSourceUrl:capturedWireSource?.url});
  void checkpointStarted.catch(()=>{});
  // Use the source captured by the serialized journal, never a later tab URL.
  const observedRequest=journalRequest('request.started',details,capturedWireSource);
  void observeSubmittedGoalRequest(details.tabId,observedRequest,request,submission,handoffSubmission).catch(()=>{});
  void observedRequest.then(async event=>{
    await checkpointStarted;
    await completionCheckpointJournalAnchor(details.tabId,{requestId:details.requestId,startedAt:details.timeStamp,sequence:event.sequence});
    const url=ChatGPTHandoffTitle.chatUrl(event.sourceUrl);
    if(url)await broadcastChatStatus(await markChatLoading(url,details.timeStamp,receipt));
  }).catch(()=>{});
  chrome.scripting.executeScript({
    target: { tabId: details.tabId },
    func: (startedAt,requestId,receipt) => { const prior=globalThis.__chatgptNotifierRequestReceipt;if(!(globalThis.__chatgptNotifierRequestStartedAt>startedAt)&&!(prior?.epoch===receipt.epoch&&prior.order>receipt.order)){globalThis.__chatgptNotifierRequestStartedAt = startedAt; globalThis.__chatgptNotifierAttemptId = `${startedAt}`;globalThis.__chatgptNotifierRequestId=requestId;globalThis.__chatgptNotifierRequestReceipt=receipt;} },
    args: [details.timeStamp,request.requestId,receipt]
  }).then(async()=>{
    const event=await observedRequest;
    await signalConversationRequestEvent(details.tabId,{type:'CHATGPT_CONVERSATION_REQUEST_STARTED',startedAt:details.timeStamp,requestId:request.requestId,sourceUrl:event.sourceUrl});
  }).catch(() => {});
}, CHATGPT_REQUEST_FILTER, ['requestBody']);

chrome.webRequest.onCompleted.addListener((details) => {
  if (!isAnswerStreamRequest(details)) return;
  void journalRequest('request.completed',details).catch(()=>{});
  if (details.statusCode < 200 || details.statusCode >= 300) return;
  void readRequestReceipt(details.tabId,{requestId:details.requestId}).then(async known=>{
    if(!known)return;
    const checkpoint=await completionCheckpointRead(details.tabId);
    if(checkpoint?.requestId===known.requestId)await completionCheckpointUpdate(details.tabId,{startedAt:known.startedAt,requestId:known.requestId,url:checkpoint.url,httpCompleted:true});
    await signalConversationRequestEvent(details.tabId,{type:'CHATGPT_CONVERSATION_REQUEST_COMPLETED',startedAt:known.startedAt,requestId:known.requestId});
  }).catch(()=>{});
}, CHATGPT_REQUEST_FILTER);

chrome.webRequest.onErrorOccurred?.addListener((details) => {
  if (!isAnswerStreamRequest(details))return;
  void journalRequest('request.failed',details).catch(()=>{});
  void readRequestReceipt(details.tabId,{requestId:details.requestId}).then(async known=>{
    if(known)await completionCheckpointFailure(details.tabId,{startedAt:known.startedAt,requestId:known.requestId,failedAt:details.timeStamp});
    if(known)return signalConversationRequestEvent(details.tabId,{type:'CHATGPT_CONVERSATION_REQUEST_FAILED',startedAt:known.startedAt,requestId:known.requestId});
  }).catch(()=>{});
}, CHATGPT_REQUEST_FILTER);

const handoffWrites = new Map();
function handoffKey(tabId) { return `chatgpt-handoff:${tabId}`; }
// Recover pre-send readiness/upload timeouts only into an empty native root.
// Send intents and unknown clicks remain terminal; reuse the original sender.
async function recoverHandoffReadiness(tabId, expected) {
  const prior=handoffWrites.get(tabId)||Promise.resolve();
  const write=prior.catch(()=>{}).then(async()=>{
    const key=handoffKey(tabId),current=(await chrome.storage.local.get(key))[key];
    if(current?.id!==expected.id||current.stage!=='failed'||
        current.reason!=='Не удалось дождаться готовности нового чата'||current.sendReceipt||
        (current.preparationRecoveries||0)>=3)return current;
    const ingressAtStart=journalIngressSnapshot(tabId,current.sourceUrl);
    const tab=await chrome.tabs.get(tabId);
    if(tab.url!=='https://chatgpt.com/'||tab.status!=='complete'||(current.targetUrl&&current.targetUrl!==tab.url))return current;
    const journal=await readJournal();
    if(!journal.ok||journal.storageError)return current;
    const events=journal.events.filter(e=>e.operationId===current.id);
    if(!events.some(e=>e.kind==='handoff.navigating'&&e.sourceUrl===current.sourceUrl)||
        events.some(e=>e.kind==='handoff.sending'||e.kind==='handoff.sent'||e.kind==='handoff.awaiting-confirmation'||
          e.kind==='handoff.clicked'||e.kind.startsWith('send.')||e.kind==='request.started')||
        journal.events.some(e=>e.tabId===tabId&&e.kind==='request.started'&&e.recordedAt>=current.createdAt))return current;
    let [probe]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',
      func:controlChatComposer,args:[{action:'inspect-empty-handoff',text:'',url:tab.url,fileName:current.asFile?current.fileName:null}]});
    let preservedDraft='';
    if(probe?.result?.ok!==true&&typeof current.lastUserText==='string'&&current.lastUserText&&
        (!current.draft||current.draft===current.lastUserText)) {
      // ChatGPT may seed the new editor with the last submitted message. It
      // could also be an owner's draft: preserve it before replacing the field.
      [probe]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:controlChatComposer,
        args:[{action:'inspect-resumable-handoff',text:current.lastUserText,url:tab.url,fileName:current.asFile?current.fileName:null}]});
      if(probe?.result?.ok===true)preservedDraft=current.lastUserText;
    }
    if(probe?.result?.ok!==true)return current;
    // Storage, URL and Goal fences are checked again after the native probe.
    const latest=(await chrome.storage.local.get(key))[key];
    if(latest?.id!==current.id||latest.stage!=='failed'||(await chrome.tabs.get(tabId)).url!==tab.url)return latest;
    const goal=await goalController.handoffPreparationReady({sourceUrl:current.sourceUrl,handoffId:current.id,tabId});
    if(!goal.ok||(await chrome.tabs.get(tabId)).url!==tab.url)return current;
    const record={...current,...(preservedDraft?{draft:preservedDraft}:{}),stage:'navigating',reason:'',preparationRecoveries:(current.preparationRecoveries||0)+1};
    await appendJournal({kind:'handoff.preparation_recovered',operationId:current.id,
      sourceUrl:current.sourceUrl,targetUrl:tab.url,recoveries:record.preparationRecoveries},{id:tabId});
    // Journal I/O can yield while the user changes tabs, the saved handoff is
    // replaced, or Goal is paused/stopped. Revalidate every owner after it.
    const [latestAfterJournal,finalTab,latestGoal]=await Promise.all([
      chrome.storage.local.get(key).then(value=>value[key]),
      chrome.tabs.get(tabId).catch(()=>null),
      goalController.get(current.sourceUrl).catch(()=>null)
    ]);
    const activeGoalBound=latestGoal?.phase==='handoff'&&latestGoal.handoffId===current.id&&
      latestGoal.handoffTabId===tabId&&!latestGoal.operation&&!latestGoal.pauseRequested&&!latestGoal.stopRequested&&
      !latestGoal.manualPending&&!(latestGoal.manualPendingQueue||[]).length&&!latestGoal.manualOverride&&
      latestGoal.preHandoffPhase!=='paused';
    const terminalGoalBound=!!latestGoal&&['completed','stopped','moved'].includes(latestGoal.phase)&&!latestGoal.operation;
    const goalStillBound=current.goalId
      ?latestGoal?.id===current.goalId&&(current.goalRequired!==false&&activeGoalBound||
        current.goalRequired!==true&&terminalGoalBound)
      :!latestGoal;
    if(JSON.stringify(latestAfterJournal)!==JSON.stringify(current)||finalTab?.url!==tab.url||finalTab?.status!=='complete'||
        !goalStillBound||journalIngressChanged(ingressAtStart,tabId,current.sourceUrl,{}))
      return latestAfterJournal||current;
    await chrome.storage.local.set({[key]:record});
    return record;
  });
  handoffWrites.set(tabId,write);
  try{return await write;}finally{if(handoffWrites.get(tabId)===write)handoffWrites.delete(tabId);}
}

// A positively refused pre-navigation action may retry its native navigation,
// never its message send. The same handoff and durable one-click claim survive.
async function recoverHandoffNavigation(tabId,expected) {
  const previous=handoffWrites.get(tabId)||Promise.resolve();
  const work=previous.catch(()=>{}).then(async()=>{
    const key=handoffKey(tabId),h=(await chrome.storage.local.get(key))[key];
    if(h?.id!==expected.id||h.stage!=='failed'||!['Кнопка нового чата недоступна',
        'Исходный чат или запрос изменился; переход отменён'].includes(h.reason)||
        h.sendReceipt||(h.navigationRecoveries||0)>=1)return {ok:false,record:h};
    const t=await chrome.tabs.get(tabId),u=ChatGPTGoalPolicy.canonical(t.url);
    if(u!==h.sourceUrl||t.status!=='complete')return {ok:false,record:h};
    const j=await readJournal();
    if(!j.ok||j.storageError)return {ok:false,record:h};
    if(j.meta?.active?.[tabId]||j.meta?.retryPreparingByChat?.[u]||
        Object.values(j.meta?.active||{}).some(a=>a.chatUrl===u||a.sourceUrl===u))return {ok:false,record:h};
    const own=j.events.filter(e=>e.operationId===h.id),request=await latestRequestReceipt(tabId);
    if(!own.some(e=>e.kind==='handoff.navigating'&&e.sourceUrl===u)||
        !own.some(e=>e.kind==='handoff.failed'&&e.reason===h.reason)||
        own.some(e=>e.kind==='handoff.sending'||e.kind==='handoff.sent'||e.kind==='handoff.awaiting-confirmation'||
          e.kind==='handoff.navigation_intent'||e.kind==='handoff.navigation_clicked'||e.kind==='handoff.clicked'||e.kind.startsWith('send.')||e.kind==='request.started')||
        j.events.some(e=>e.kind==='request.started'&&e.recordedAt>=h.createdAt&&
          (e.tabId===tabId||e.sourceUrl===u)))return {ok:false,record:h};
    const [a]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[u,true]});
    const n=a?.result;
    const [b]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectChatError,args:[0,true]});
    const [c]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:controlChatComposer,
      args:[{action:'inspect-plain-retry-draft',url:u,text:h.draft||''}]});
    const p=c?.result;
    if(!n?.ok||n.isLatest!==true||n.isReadOnly!==false||n.generating!==false||!n.hasError||
        b?.result?.action!=='new-chat'||b.result.incomplete||!n.userId||n.userText!==h.lastUserText||
        !p?.ok||!p.matches||p.effort!==h.reasoningEffort||p.model!==h.reasoningModel)return {ok:false,record:h};
    const [fresh]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[u,true]});
    if(JSON.stringify((await chrome.storage.local.get(key))[key])!==JSON.stringify(h)||
        (await chrome.tabs.get(tabId)).url!==u||JSON.stringify(await latestRequestReceipt(tabId))!==JSON.stringify(request)||
        !fresh?.result?.ok||fresh.result.isLatest!==true||fresh.result.isReadOnly!==false||
        fresh.result.userId!==n.userId||fresh.result.userText!==n.userText||fresh.result.promptKey!==n.promptKey||
        fresh.result.userSentAtMs!==n.userSentAtMs||fresh.result.generating!==false||!fresh.result.hasError)return {ok:false,record:h};
    const ready=await goalController.handoffPreparationReady({sourceUrl:u,handoffId:h.id,tabId,reason:h.reason});
    if(!ready.ok)return {ok:false,record:h};
    const record={...h,stage:'navigating',reason:'',navigationRecoveries:1,
      navigationRecovery:{url:u,promptKey:n.promptKey,userId:n.userId,requestId:request?.requestId||null,startedAt:request?.startedAt||null}};
    await appendJournal({kind:'handoff.navigation_recovered',operationId:h.id,sourceUrl:u,
      promptKey:n.promptKey,userId:n.userId,reason:'Подтверждён отказ до перехода; отправка сообщения не повторяется'},{id:tabId});
    await chrome.storage.local.set({[key]:record});
    return {ok:true,record};
  });
  handoffWrites.set(tabId,work);
  let result;try{result=await work;}finally{if(handoffWrites.get(tabId)===work)handoffWrites.delete(tabId);}
  if(result.ok)void chrome.tabs.sendMessage(tabId,{type:'CHATGPT_HANDOFF_NAVIGATION_READY',id:result.record.id,url:result.record.sourceUrl}).catch(()=>{});
  return result;
}

// Reconcile a stranded source handoff only when the old Goal intent never
// acquired a send grant and a later manual request is bound to the native turn.
async function recoverHandoffAfterUnsentGoal(tabId,expected) {
  const prior=handoffWrites.get(tabId)||Promise.resolve();
  const work=prior.catch(()=>{}).then(async()=>{
    const key=handoffKey(tabId),h=(await chrome.storage.local.get(key))[key],u=ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url);
    if(!h||h.id!==expected.id||h.stage!=='navigating'||h.sourceUrl!==u||h.navigationRecoveries||h.sendReceipt)return {ok:false,record:h};
    const goalKey='chatgpt-goal:'+u,g=(await chrome.storage.local.get(goalKey))[goalKey],op=g?.operation;
    if(g?.phase!=='blocked'||g.reason!=='Отправка отменена: Нет сохранённого разрешения на эту автоматическую отправку'||
        op?.status!=='intent'||op.tabId!==tabId||g.stopRequested||g.pauseRequested||g.manualPending||g.manualOverride)return {ok:false,record:h};
    const j=await readJournal();
    if(!j.ok||j.storageError||j.events.length!==j.meta?.sequence||j.events.some((e,i)=>e.sequence!==i+1))return {ok:false,record:h};
    const own=j.events.filter(e=>e.operationId===op.id&&e.tabId===tabId&&e.sourceUrl===u),intents=own.filter(e=>e.kind==='goal.send_intent'),
      release=own.filter(e=>e.kind==='goal.unsent_release'),active=j.meta.active?.[tabId];
    if(intents.length!==1||release.length>1||!own.some(e=>e.kind==='goal.blocked')||
        own.some(e=>['send.authorized','send.dispatched','request.started','goal.clicked','goal.confirmed'].includes(e.kind))||
        release.length===0&&!(active?.kind==='goal.send_intent'&&active.operationId===op.id&&active.goalId===g.id&&active.chatUrl===u&&active.consumed!==true)||
        release.length===1&&active||Object.entries(j.meta.active||{}).some(([owner,a])=>Number(owner)!==tabId&&(a.chatUrl===u||a.sourceUrl===u)))return {ok:false,record:h};
    const events=j.events.filter(e=>e.operationId===h.id),nav=events.filter(e=>e.kind==='handoff.navigating');
    if(nav.length!==1||events.some(e=>['handoff.navigation_intent','handoff.navigation_clicked','handoff.sending','handoff.clicked','handoff.sent'].includes(e.kind)||e.kind.startsWith('send.')))return {ok:false,record:h};
    const [a]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[u,true]});
    const n=a?.result;
    const [b]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectChatError,args:[0,true]});
    const [c]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:controlChatComposer,args:[{action:'inspect-plain-retry-draft',url:u,text:h.draft||''}]});
    const p=c?.result;
    if(!n?.ok||n.isLatest!==true||n.isReadOnly!==false||n.generating!==false||!n.hasError||!n.userId||
        !n.userText||n.userText!==h.lastUserText||b?.result?.action!=='new-chat'||b.result.incomplete||
        !p?.ok||!p.matches||p.effort!==h.reasoningEffort||p.model!==h.reasoningModel)return {ok:false,record:h};
    const requests=j.events.filter(e=>e.kind==='request.started'&&e.tabId===tabId&&e.sourceUrl===u&&!e.operationId&&
      e.sequence>intents[0].sequence&&e.sequence<nav[0].sequence&&Number.isFinite(e.eventAt)&&Math.abs(e.eventAt-n.userSentAtMs)<=10000);
    if(requests.length!==1)return {ok:false,record:h};
    const request=requests[0];
    if(!request.requestId||!j.events.some(e=>e.kind==='request.completed'&&e.tabId===tabId&&e.requestId===request.requestId&&e.sequence>request.sequence&&e.sequence<nav[0].sequence)||
      j.events.some(e=>e.kind==='request.started'&&(e.tabId===tabId||e.sourceUrl===u)&&e.sequence>request.sequence))return {ok:false,record:h};
    const [fresh]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[u,true]});
    const z=fresh?.result,last=await readJournal();
    const freshOwn=last.events?.filter(e=>e.operationId===op.id&&e.tabId===tabId&&e.sourceUrl===u)||[],freshActive=last.meta?.active?.[tabId];
    if(!z?.ok||z.isLatest!==true||z.isReadOnly!==false||z.generating!==false||!z.hasError||z.userId!==n.userId||z.userText!==n.userText||
      z.userSentAtMs!==n.userSentAtMs||z.promptKey!==n.promptKey||!last.ok||last.storageError||last.events.length!==last.meta?.sequence||
      last.events.some((e,i)=>e.sequence!==i+1)||freshOwn.some(e=>['send.authorized','send.dispatched','request.started','goal.clicked','goal.confirmed'].includes(e.kind))||
      last.events.some(e=>e.kind==='request.started'&&(e.tabId===tabId||e.sourceUrl===u)&&e.sequence>request.sequence)||
      last.events.some(e=>e.operationId===h.id&&['handoff.navigation_intent','handoff.navigation_clicked','handoff.sending','handoff.sent'].includes(e.kind))||
      (release.length===0&&!(freshActive?.kind==='goal.send_intent'&&freshActive.operationId===op.id&&freshActive.goalId===g.id&&freshActive.consumed!==true))||
      (release.length===1&&freshActive)||Object.entries(last.meta.active||{}).some(([owner,a])=>Number(owner)!==tabId&&(a.chatUrl===u||a.sourceUrl===u))||
      JSON.stringify((await chrome.storage.local.get(key))[key])!==JSON.stringify(h)||
      JSON.stringify((await chrome.storage.local.get(goalKey))[goalKey])!==JSON.stringify(g)||
      ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==u)return {ok:false,record:h};
    if(!release.length)await appendJournal({kind:'goal.unsent_release',sourceUrl:u,goalId:g.id,operationId:op.id},{id:tabId,url:u});
    if(!events.some(e=>e.kind==='handoff.navigation_recovered'))
      await appendJournal({kind:'handoff.navigation_recovered',operationId:h.id,sourceUrl:u,promptKey:n.promptKey,userId:n.userId,reason:'Непотраченная отправка Goal и последующий ручной запрос подтверждены'},{id:tabId});
    const restored=await goalController.handoffAfterUnsent({sourceUrl:u,handoffId:h.id,tabId,goalId:g.id,operationId:op.id,nativeVerified:true,handoff:h,
      witness:{requestId:request.requestId,startedAt:request.eventAt,userId:n.userId,userText:n.userText,userSentAtMs:n.userSentAtMs,promptKey:n.promptKey}});
    if(!restored.ok||!restored.handoff)return {ok:false,record:h};
    return {ok:true,record:restored.handoff};
  });
  handoffWrites.set(tabId,work);let result;try{result=await work;}finally{if(handoffWrites.get(tabId)===work)handoffWrites.delete(tabId);}
  if(result.ok)void chrome.tabs.sendMessage(tabId,{type:'CHATGPT_HANDOFF_NAVIGATION_READY',id:result.record.id,url:result.record.sourceUrl}).catch(()=>{});
  return result;
}

async function handleHandoffMessage(message, tabId) {
  const key = handoffKey(tabId);
  const readGoal=async record=>{
    const parsed=new URL(record.sourceUrl),source=parsed.origin+parsed.pathname.replace(/\/$/,''),name='chatgpt-goal:'+source;
    return (await chrome.storage.local.get(name))[name]||null;
  };
  const claimGoal=async record=>{
    const before=await readGoal(record),expectedGoalId=record.goalId===undefined?(before?.id||null):record.goalId;
    await goalController.handoffBegin({sourceUrl:record.sourceUrl,handoffId:record.id,tabId,expectedGoalId});
    const after=await readGoal(record);
    if((after?.id||null)!==expectedGoalId)throw Error('Goal изменился во время подготовки handoff');
    const terminal=after&&['completed','stopped','moved'].includes(after.phase)&&!after.operation;
    if(record.goalRequired===true||after&&!terminal) {
      if(after?.phase!=='handoff'||after.handoffId!==record.id||after.handoffTabId!==tabId)
        throw Error('Активный Goal не привязан к этой передаче');
    }
  };
  if (message.type === 'CHATGPT_HANDOFF_GET') {
    // A persisted navigating/sending handoff may precede the Goal's phase
    // write if MV3 suspended the worker between durable storage operations.
    // Complete the exact same transition before allowing the content script
    // to resume its native handoff. Never redeliver a send intent.
    const pending=handoffWrites.get(tabId);
    if(pending)await pending.catch(()=>{});
    let saved=(await chrome.storage.local.get(key))[key]||null;
    if(saved?.id&&saved.goalId!==undefined&&['navigating','preparing','sending','awaiting-confirmation'].includes(saved.stage)&&
        ((await readGoal(saved))?.id||null)!==saved.goalId)throw Error('Goal этой передачи уже изменился');
    if(saved?.stage==='navigating'&&!saved.navigationRecoveries&&
        ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)===saved.sourceUrl) {
      const recovered=await recoverHandoffAfterUnsentGoal(tabId,saved);
      if(recovered?.record)saved=recovered.record;
    }
    if(saved?.stage==='failed'&&saved.reason==='Не удалось дождаться готовности нового чата')
      saved=await recoverHandoffReadiness(tabId,saved);
    if(saved?.stage==='failed'&&['Кнопка нового чата недоступна',
        'Исходный чат или запрос изменился; переход отменён'].includes(saved.reason)) {
      const recovered=await recoverHandoffNavigation(tabId,saved);
      if(recovered?.record)saved=recovered.record;
    }

    if(saved?.id&&['navigating','preparing','sending','awaiting-confirmation'].includes(saved.stage))
      await claimGoal(saved);
    // If MV3 stopped after the atomic Goal/handoff write but before notifying
    // the content script, replay only the navigation readiness notification.
    // The journal's one-use navigation claim remains the click authority.
    if(saved?.stage==='navigating'&&saved.navigationRecoveries===1&&saved.navigationRecovery&&
        ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)===saved.sourceUrl) {
      const goal=await goalController.get(saved.sourceUrl);
      if(goal?.phase==='handoff'&&goal.handoffId===saved.id&&goal.recoveredUnsentOperationId) {
        const j=await readJournal();
        if(j.ok&&!j.storageError&&!j.events.some(e=>e.operationId===saved.id&&
            ['handoff.navigation_intent','handoff.navigation_clicked','handoff.sending','handoff.sent'].includes(e.kind)))
          void chrome.tabs.sendMessage(tabId,{type:'CHATGPT_HANDOFF_NAVIGATION_READY',id:saved.id,url:saved.sourceUrl}).catch(()=>{});
      }
    }
    if(saved?.id&&['sent','failed'].includes(saved.stage)) {
      // A terminal historical recovery copy must not enroll a newer Goal in its
      // transfer. Only an existing exact binding may need the legacy tab fill.
      const goal=await goalController.get(saved.sourceUrl);
      if(goal?.phase==='handoff'&&goal.handoffId===saved.id)
        await goalController.handoffBegin({sourceUrl:saved.sourceUrl,handoffId:saved.id,tabId});
    }
    if(saved?.stage==='sent'&&saved.targetUrl)
      await goalController.handoffConfirm({deferEarlyCompletion:true,sourceUrl:saved.sourceUrl,targetUrl:saved.targetUrl,handoffId:saved.id,tabId,acceptedUserId:saved.acceptance?.messageId});
    if(saved?.stage==='failed')await goalController.handoffFailed({sourceUrl:saved.sourceUrl,handoffId:saved.id,tabId,reason:saved.reason});
    return {ok:true,record:saved};
  }
  const previous = handoffWrites.get(tabId) || Promise.resolve();
  const write = previous.catch(() => {}).then(async () => {
    const current = (await chrome.storage.local.get(key))[key];
    if (message.type === 'CHATGPT_HANDOFF_BEGIN') {
      if(['sending','awaiting-confirmation'].includes(current?.stage))throw new Error('Предыдущая передача ещё ожидает подтверждения');
      let record = message.record;
      if (!record || typeof record.id !== 'string' || !record.sourceUrl?.startsWith('https://chatgpt.com/c/') || typeof record.text !== 'string' || typeof record.reasoningEffort !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(record.reasoningEffort) || typeof record.reasoningModel !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(record.reasoningModel)) throw new Error('Invalid handoff');
      const marker = `${key}:source:${record.sourceUrl}`;
      if ((await chrome.storage.local.get(marker))[marker]) return { ok: false, error: 'Передача этого чата уже запускалась' };
      const goalBefore=await readGoal(record);
      const goalRequired=!!goalBefore&&(!['completed','stopped','moved'].includes(goalBefore.phase)||!!goalBefore.operation);
      if(record.contextGoalId!==undefined&&(record.contextGoalId!==(goalBefore?.id||null)||
          record.contextGoalRequired!==goalRequired))throw Error('Контекст Goal изменился до подготовки handoff');
      if(goalBefore)await goalController.handoffBegin({sourceUrl:record.sourceUrl,handoffId:record.id,tabId,
        preflight:true,expectedGoalId:goalBefore.id});
      const lineageKey=`chatgpt-handoff-title:${ChatGPTHandoffTitle.chatUrl(record.sourceUrl)}`;
      const lineage=(await chrome.storage.local.get(lineageKey))[lineageKey];
      const naming=ChatGPTHandoffTitle.planNext({sourceUrl:record.sourceUrl,sourceTitle:record.sourceTitle,lineage});
      record={...record,naming,goalId:goalBefore?.id||null,goalRequired};
      // Persist the full handoff and its idempotent marker before moving the
      // Goal into the handoff phase. A failed journal/storage write must not
      // strand the Goal waiting on a transfer that never started.
      await appendJournal({kind:'handoff.navigating', operationId:record.id, sourceUrl:record.sourceUrl,goalId:record.goalId,
        text:record.text, prompt:record.prompt, asFile:record.asFile, fileName:record.fileName,
        draftChars:record.draft?.length || 0,sourceTitle:record.sourceTitle,reasoningEffort:record.reasoningEffort,reasoningModel:record.reasoningModel,naming}, {id:tabId});
      // Save the full text BEFORE navigating away from the source page.
      await chrome.storage.local.set({ [key]: { ...record, stage: 'navigating' }, [marker]: record.id });
      try {
        await claimGoal(record);
      } catch(error) {
        // No native navigation has been issued yet. Mark the saved handoff
        // failed and keep the user-facing recovery copy instead of a phantom
        // handoff that the Goal cannot follow.
        // Both cleanup steps must be attempted. Neither cleanup failure may
        // replace the original preparation error with a misleading exception.
        const [failedRecordSaved]=await Promise.allSettled([
          chrome.storage.local.set({[key]:{...record,stage:'failed',
            reason:'Goal handoff could not be prepared: '+String(error?.message||error)}}),
          chrome.storage.local.remove(marker)
        ]);
        // Only after the terminal failed record is durable can we drop the
        // shared source claim: no native navigation/click was attempted.
        // If the failed-record write was uncertain, leave the claim fenced.
        if(failedRecordSaved.status==='fulfilled') {
          try {
            await appendJournal({kind:'handoff.pre_navigation_cancelled',
              operationId:record.id,sourceUrl:record.sourceUrl},{id:tabId,url:record.sourceUrl});
          } catch {}
        }
        throw error;
      }
      return { ok: true, record: { ...record, stage: 'navigating' } };
    }
    if (!current || current.id !== message.id) throw new Error('Handoff changed');
    if(message.type==='HANDOFF_NATIVE_SEED') {
      const seed=message.seed,meta=(await chrome.storage.local.get(JOURNAL_META))[JOURNAL_META],active=meta?.active?.[tabId];
      if(current.stage!=='sending'||!seed||seed.operationId!==current.id||seed.requestedText!==current.prompt||
          typeof seed.submittedText!=='string'||!seed.submittedText||seed.submittedText.length>48000||
          !Number.isFinite(seed.preparedAt)||active?.kind!=='handoff.sending'||active.operationId!==current.id||active.consumed===true)
        throw Error('Handoff native serialization seed refused');
      if(current.nativeSubmissionSeed) {
        if(JSON.stringify(current.nativeSubmissionSeed)!==JSON.stringify(seed))throw Error('Handoff native seed changed');
        return {ok:true};
      }
      await appendJournal({kind:'handoff.native_seed',operationId:current.id,sourceUrl:seed.sendUrl,
        text:seed.submittedText,requestedText:seed.requestedText,preparedAt:seed.preparedAt},{id:tabId});
      await chrome.storage.local.set({[key]:{...current,nativeSubmissionSeed:seed}});return {ok:true};
    }
    if(message.type==='HANDOFF_REQUEST_WITNESS') {
      const witness=message.witness;
      if(!['sending','awaiting-confirmation'].includes(current.stage)||!witness||witness.operationId!==current.id||
          witness.tabId!==tabId||typeof witness.requestId!=='string'||!witness.requestId||
          !Number.isFinite(witness.startedAt)||typeof witness.submittedUserId!=='string'||!witness.submittedUserId||
          message.submittedText!==(current.nativeSubmissionSeed?.submittedText||current.prompt)||
          witness.submittedText!==message.submittedText||witness.exactPrompt!==true)return {ok:false};
      const previous=current.requestWitnesses||[],same=previous.find(row=>row.requestId===witness.requestId);
      if(same)return {ok:JSON.stringify(same)===JSON.stringify(witness)};
      const record=previous.length>=2?{...current,requestWitnessOverflow:true}:{...current,requestWitnesses:[...previous,witness]};
      await chrome.storage.local.set({[key]:record});return {ok:previous.length<2};
    }
    if(message.type==='HANDOFF_CLICK_RECEIPT') {
      if(!['sending','awaiting-confirmation'].includes(current.stage)||current.sendReceipt)throw new Error('Handoff click receipt refused');
      const record={...current,sendReceipt:message.receipt};
      await chrome.storage.local.set({[key]:record});
      return {ok:true,record};
    }
    if(message.type==='CHATGPT_HANDOFF_DRAFT_CLAIM') {
      if(current.stage!=='sent'||ChatGPTHandoffTitle.chatUrl((await chrome.tabs.get(tabId)).url)!==ChatGPTHandoffTitle.chatUrl(current.targetUrl))throw new Error('Handoff draft destination changed');
      if(current.draftRestoreClaimedAt)return {ok:true,claimed:false,record:current};
      const record={...current,draftRestoreClaimedAt:Date.now()};
      await appendJournal({kind:'handoff.draft_restore_intent',operationId:record.id,targetUrl:record.targetUrl,draftChars:record.draft?.length||0},{id:tabId});
      await chrome.storage.local.set({[key]:record});
      return {ok:true,claimed:true,record};
    }
    let acceptance=null,observedAcceptance=null,observedCommit=null;
    if(message.type==='CHATGPT_HANDOFF_RECONCILE'||message.stage==='sent') {
      if(current.stage==='sent'){
        await goalController.handoffConfirm({deferEarlyCompletion:true,sourceUrl:current.sourceUrl,targetUrl:current.targetUrl,handoffId:current.id,tabId,acceptedUserId:current.acceptance?.messageId});
        return {ok:true,record:current,confirmed:true};
      }
      if(!['sending','awaiting-confirmation'].includes(current.stage))return {ok:true,record:current,confirmed:false};
      const receipt=current.sendReceipt;
      if(receipt?.operationId===current.id&&typeof receipt.submittedText==='string'&&receipt.submittedText&&Number.isFinite(receipt.clickedAt)) {
        const results=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectHandoffAcceptance,args:[{
          sourceUrl:current.sourceUrl,targetUrl:current.targetUrl,submittedText:receipt.submittedText,conversationAlias:receipt.conversationAlias||''}]});
        const proof=results[0]?.result;
        if(proof?.accepted&&ChatGPTHandoffTitle.chatUrl(proof.targetUrl)&&ChatGPTHandoffTitle.chatUrl(proof.targetUrl)!==ChatGPTHandoffTitle.chatUrl(current.sourceUrl)&&proof.messageId&&
            ChatGPTHandoffTitle.chatUrl((await chrome.tabs.get(tabId)).url)===ChatGPTHandoffTitle.chatUrl(proof.targetUrl))acceptance=proof;
      }
      if(!acceptance&&!receipt&&typeof ChatGPTHandoffAcceptanceProof!=='undefined') {
        const goal=await readGoal(current),targetUrl=ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url);
        const sourceProof=goalRecoveryProof([journalIngressSnapshot(tabId,current.sourceUrl)],current.sourceUrl);
        const targetProof=goalRecoveryProof([journalIngressSnapshot(tabId,targetUrl)],targetUrl);
        const proofStillCurrent=()=>sourceProof()&&targetProof();
        const observed=await ChatGPTHandoffAcceptanceProof.observe({storage:chrome.storage.local,handoff:current,goal,tabId,targetUrl,
          readReceipt:async selection=>{
            const witness=!current.requestWitnessOverflow&&current.requestWitnesses?.find(row=>row.exactPrompt===true&&
              row.requestId===selection.requestId&&row.startedAt===selection.startedAt);
            if(current.nativeSubmissionSeed)return witness||null;
            const cached=await readRequestReceipt(tabId,selection);return cached?.submittedUserId?cached:witness||null;
          },proofStillCurrent,
          probe:async selection=>(await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,
            args:[targetUrl,true,null,selection.startedAt,null,selection.submittedText]}))[0]?.result,
          getCurrent:async()=>({handoff:(await chrome.storage.local.get(key))[key],goal:await readGoal(current),
            targetUrl:ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)})});
        if(observed?.acceptance&&proofStillCurrent()) {
          acceptance=observed.acceptance;observedAcceptance=observed.observedAcceptance;
          observedCommit={expected:current,goal,meta:observed.journal.meta,proofStillCurrent};
        }
      }
      if(!acceptance) {
        if(message.type==='CHATGPT_HANDOFF_RECONCILE')return {ok:true,record:current,confirmed:false};
        throw new Error('Handoff native payload acceptance is not confirmed');
      }
      message={...message,stage:'sent',targetUrl:acceptance.targetUrl};
    }
    const allowed = {
      navigating: ['preparing', 'failed'], preparing: ['preparing', 'sending', 'failed'],
      sending: ['sent', 'awaiting-confirmation', 'failed'], 'awaiting-confirmation':['sent','awaiting-confirmation'], sent: [], failed: []
    };
    if (!allowed[current.stage]?.includes(message.stage)) throw new Error('Handoff transition refused');
    if(message.stage==='sent'&&(!ChatGPTHandoffTitle.chatUrl(message.targetUrl)||
        ChatGPTHandoffTitle.chatUrl(message.targetUrl)===ChatGPTHandoffTitle.chatUrl(current.sourceUrl)))throw new Error('Handoff destination is not a new permanent chat');
    const record = { ...current, stage: message.stage, targetUrl: message.targetUrl || current.targetUrl, reason: message.reason || '',
      ...(['editor','upload','reasoning'].includes(message.preparationPhase)?{preparationPhase:message.preparationPhase}:{}),
      ...(message.stage==='awaiting-confirmation'?{awaitingNotifiedAt:current.awaitingNotifiedAt||Date.now()}:{}),
      ...(acceptance?{acceptance:{messageId:acceptance.messageId,entryId:acceptance.entryId,targetUrl:acceptance.targetUrl,confirmedAt:Date.now()}}:{}),
      ...(observedAcceptance?{observedAcceptance}:{}),
      ...(message.stage==='sent'?{sentAt:Date.now()}: {}) };
    const terminalEvent={kind:`handoff.${message.stage}`,operationId:record.id,sourceUrl:record.sourceUrl,
      targetUrl:record.targetUrl,reason:record.reason,...(record.preparationPhase?{preparationPhase:record.preparationPhase}:{})};
    if(observedCommit) {
      try {await appendJournal(terminalEvent,{id:tabId},{handoffAcceptanceCAS:{...observedCommit,next:record}});}
      catch(error) {
        if(error?.code==='HANDOFF_ACCEPTANCE_CHANGED'&&message.type==='CHATGPT_HANDOFF_RECONCILE')
          return {ok:true,record:current,confirmed:false};
        throw error;
      }
    } else {
      await appendJournal(terminalEvent,{id:tabId});
      const lineageUrl=message.stage==='sent'&&record.naming?ChatGPTHandoffTitle.chatUrl(record.targetUrl):'';
      await chrome.storage.local.set({ [key]: record,
        ...(lineageUrl?{[`chatgpt-handoff-title:${lineageUrl}`]:{...record.naming,targetUrl:lineageUrl,transferred:true,confirmed:false}}:{}) });
    }
    if(message.stage==='sent')
      await goalController.handoffConfirm({deferEarlyCompletion:true,sourceUrl:record.sourceUrl,targetUrl:record.targetUrl,handoffId:record.id,tabId,acceptedUserId:record.acceptance?.messageId});
    if(message.stage==='failed')await goalController.handoffFailed({sourceUrl:record.sourceUrl,handoffId:record.id,tabId,reason:record.reason});
    return { ok: true, record, notifyAwaiting:message.stage==='awaiting-confirmation'&&!current.awaitingNotifiedAt };
  });
  handoffWrites.set(tabId, write);
  try { return await write; } finally { if (handoffWrites.get(tabId) === write) handoffWrites.delete(tabId); }
}

// Adopt only a user-submitted native message. This path never clicks or edits
// the composer, and does not infer a new chat from its URL alone.
async function recoverCapturedComposerGoal(tabId,url,pending,priorSnapshot=null) {
  const wait=()=>({ok:true,pending:true,url,composer:pending}),request=pending.request,original=request?.submission;
  if(pending.phase!=='intent'||pending.url!==url||!pending.intent?.baselineKey?.startsWith(new URL(url).pathname+'|')||
      pending.requestCandidateAmbiguous||pending.followupOverflow||request?.url!==url||request.operationId||!request.requestId||!Number.isFinite(request.startedAt)||
      !original?.userId||typeof original.userText!=='string'||request.submittedUserId&&request.submittedUserId!==original.userId||
      !Array.isArray(pending.sentFollowups)||!pending.sentFollowups.length||pending.sentFollowups.length>100)return wait();
  if(priorSnapshot&&(!priorSnapshot.journal||typeof priorSnapshot.proof!=='function'))return wait();
  const proof=priorSnapshot?priorSnapshot.proof:goalRecoveryProof([journalIngressSnapshot(tabId,url)],url);
  const observing=goalRequestObservations.get(tabId);if(observing){try{await observing;}catch{return wait();}}
  const expectedGoal=await goalController.get(url),captures=[{...original,...request,url},...pending.sentFollowups];
  if(!proof()||expectedGoal&&(expectedGoal.operation||!['completed','stopped','moved'].includes(expectedGoal.phase))||
      JSON.stringify(await goalController.composerGet({tabId}))!==JSON.stringify(pending))return wait();
  const ids=new Set(),requests=new Set();let previous=pending.intent.eventAt-1;
  for(const item of captures) {
    if(item.url!==url||typeof item.userId!=='string'||!item.userId||ids.has(item.userId)||typeof item.userText!=='string'||!item.userText.trim()||
        item.userText.length>10000||typeof item.requestId!=='string'||!item.requestId||requests.has(item.requestId)||
        !Number.isFinite(item.startedAt)||item.startedAt<=previous)return wait();
    ids.add(item.userId);requests.add(item.requestId);previous=item.startedAt;
  }
  const last=captures.at(-1),receipt=await latestRequestReceipt(tabId);
  const receiptMatches=value=>value?.url===url&&value.requestId===last.requestId&&value.startedAt===last.startedAt&&
    value.submittedUserId===last.userId&&!value.operationId;
  if(!receiptMatches(receipt))return wait();
  const journalProof=j=>{
    const events=j?.events,head=j?.meta?.sequence;
    if(!j?.ok||j.storageError||!Array.isArray(events)||!Number.isSafeInteger(head)||head<1||
        events.some((e,i)=>!Number.isSafeInteger(e.sequence)||e.sequence<1||e.sequence>head||i>0&&e.sequence<=events[i-1].sequence))return null;
    const anchors=events.filter(e=>e.kind==='request.started'&&e.tabId===tabId&&e.sourceUrl===url&&
      e.requestId===request.requestId&&e.eventAt===request.startedAt);
    if(anchors.length!==1)return null;
    const suffix=events.filter(e=>e.sequence>=anchors[0].sequence);
    if(suffix.length!==head-anchors[0].sequence+1||suffix.some((e,i)=>e.sequence!==anchors[0].sequence+i||e.previousWriteError))return null;
    const scoped=suffix.filter(e=>{if(e.kind!=='request.started')return false;const source=ChatGPTGoalPolicy.canonical(e.sourceUrl),observed=ChatGPTGoalPolicy.canonical(e.observedTabUrl);
      return e.tabId===tabId||source===url||observed===url||!source&&!observed;});
    if(scoped.length!==captures.length||scoped.some((e,i)=>e.tabId!==tabId||e.sourceUrl!==url||e.operationId||
        e.requestId!==captures[i].requestId||e.eventAt!==captures[i].startedAt)||
        Object.entries(j.meta.active||{}).some(([owner,a])=>a&&(Number(owner)===tabId||a.chatUrl===url||a.sourceUrl===url||
          !ChatGPTGoalPolicy.canonical(a.chatUrl)&&!ChatGPTGoalPolicy.canonical(a.sourceUrl))))return null;
    return scoped;
  };
  const journal=priorSnapshot?priorSnapshot.journal:await readJournal(),scoped=journalProof(journal);if(!scoped||!proof())return wait();
  const probe=async args=>(await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args}))[0]?.result;
  const args=[url,true,null,null,null,null,false,{userId:original.userId,userText:original.userText}];
  const selected=await probe(args),timeline=selected?.identityTimeline;
  if(!selected?.ok||selected.url!==url||selected.isReadOnly!==false||selected.userId!==original.userId||
      !ChatGPTGoalPolicy.submittedTextMatches(pending.intent.text,selected.userText,selected.userVisibleText,pending.intent.linkTargets)||
      !Array.isArray(timeline)||timeline.length!==captures.length||timeline.some((u,i)=>u.userId!==captures[i].userId||u.userText!==captures[i].userText||
        typeof u.promptKey!=='string'||!u.promptKey.startsWith(new URL(url).pathname+'|')||
        (u.userSentAtMs===null?u.nativeUserRequestIdentity!==true:!ChatGPTGoalPolicy.nativeTimeMatches(u.userSentAtMs,captures[i].startedAt))))return wait();
  const latest=await probe([url,true]),matchesLatest=n=>n?.ok&&n.url===url&&n.isLatest===true&&n.isReadOnly===false&&
    n.nativeConversationId===selected.nativeConversationId&&n.userId===last.userId&&n.userText===last.userText&&
    n.promptKey===timeline.at(-1).promptKey&&n.userSentAtMs===timeline.at(-1).userSentAtMs&&
    (n.userSentAtMs!==null||n.nativeUserRequestIdentity===true);
  if(!matchesLatest(latest)||!(selected.nativeConversationId===new URL(url).pathname.split('/').at(-1)||
      /^local-chatgpt:[a-z0-9-]+$/.test(selected.nativeConversationId||'')))return wait();
  const again=await probe(args),fresh=await probe([url,true]),final=await readJournal();
  if(!again?.ok||again.url!==url||again.isReadOnly!==false||again.nativeConversationId!==selected.nativeConversationId||
      JSON.stringify(again.identityTimeline)!==JSON.stringify(timeline)||!matchesLatest(fresh)||
      JSON.stringify(journalProof(final))!==JSON.stringify(scoped)||final.meta?.startedAt!==journal.meta?.startedAt||
      JSON.stringify(await latestRequestReceipt(tabId))!==JSON.stringify(receipt)||!proof()||
      JSON.stringify(await goalController.composerGet({tabId}))!==JSON.stringify(pending)||
      JSON.stringify(await goalController.get(url))!==JSON.stringify(expectedGoal)||ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url)return wait();
  const current=()=>proof()&&receiptMatches(manualRequestReceiptsByTab.get(tabId));
  const result=await goalController.composerBind({tabId,armId:pending.id,url,requestId:request.requestId,startedAt:request.startedAt,
    promptKey:timeline[0].promptKey,userId:original.userId,userText:original.userText,userVisibleText:selected.userVisibleText,
    userSentAtMs:timeline[0].userSentAtMs,firstTurn:false,nativeVerified:true,capturedManualRecovery:true,
    expectedComposer:pending,expectedGoal,proofStillCurrent:current,
    recovery:{nativeVerified:true,firstUserId:original.userId,originalNativeRequestIdentity:timeline[0].nativeUserRequestIdentity,
      supplements:timeline.slice(1).map((u,i)=>({...u,requestId:captures[i+1].requestId,startedAt:captures[i+1].startedAt}))}});
  if(result.ok&&current()&&fresh.turnStatus==='complete'&&fresh.generating===false&&!fresh.hasError&&fresh.assistantCompleted===true&&
      fresh.assistantPhase==='final_answer'&&fresh.assistantKey)
    await goalController.completion({url,tabId,completionKey:fresh.promptKey+'|'+fresh.assistantKey,promptKey:fresh.promptKey,
      userId:fresh.userId,response:fresh.goalResponse||'',rawExact:fresh.goalRawExact===true,nativeMarkerPending:fresh.goalMarkerPending===true,
      nativeVerified:true,proofStillCurrent:current});
  return {ok:result.ok,url,tabId,composer:result.record,record:await goalController.get(url)};
}
async function recoverNativeComposerGoal(tabId,url,pending,userConfirmed=false) {
  const waiting=()=>({ok:true,pending:true,url,composer:pending});
  const sameChatRestore=userConfirmed===true&&pending.url===url&&
    typeof pending.intent?.baselineKey==='string'&&pending.intent.baselineKey.startsWith(new URL(url).pathname+'|');
  if(!ChatGPTGoalPolicy.canonical(url)||(pending.url!=='https://chatgpt.com/'&&pending.url!==url)||
      !Number.isFinite(pending.intent?.eventAt)||!sameChatRestore&&Date.now()-pending.intent.eventAt<30000)return waiting();
  let expectedGoal=null,proofStillCurrent=null,queuedResumeFence=null;
  if(userConfirmed===true) {
    if(!sameChatRestore)return waiting();
    const observing=goalRequestObservations.get(tabId);
    if(observing){try{await observing;}catch{return waiting();}}
    proofStillCurrent=goalRecoveryProof([journalIngressSnapshot(tabId,url)],url);
    expectedGoal=await goalController.get(url);
    if(!proofStillCurrent()||expectedGoal&&(expectedGoal.operation||
        !['stopped','completed','moved'].includes(expectedGoal.phase))||
        JSON.stringify(await goalController.composerGet({tabId}))!==JSON.stringify(pending))return waiting();
  }
  const originalIdentity=pending.request?.submittedUserId||pending.request?.submission?.userId;
  const capturedOriginal=sameChatRestore&&pending.request?.url===url&&typeof pending.request.requestId==='string'&&
    pending.request.requestId&&Number.isFinite(pending.request.startedAt)&&typeof originalIdentity==='string'&&originalIdentity.length>0;
  const completeJournal=(j,first=1,anchored=false)=>{
    if(!j?.ok||j.storageError||!Array.isArray(j.events)||!Number.isSafeInteger(j.meta?.sequence)||
        !Number.isSafeInteger(first)||first<1||j.meta.sequence<first)return false;
    const suffix=j.events.filter(e=>Number.isSafeInteger(e?.sequence)&&e.sequence>=first);
    return (first!==1||suffix.length===j.events.length)&&suffix.length===j.meta.sequence-first+1&&
      suffix.every((e,i)=>e.sequence===first+i&&(!e.previousWriteError||anchored&&i===0));
  };
  const capturedProof=!userConfirmed&&pending.url===url&&pending.request?.submission&&pending.sentFollowups?.length?
    goalRecoveryProof([journalIngressSnapshot(tabId,url)],url):null;
  const journal=await readJournal();
  if(!journal.ok||journal.storageError)return waiting();
  const requests=journal.events.filter(e=>e.kind==='request.started'&&e.tabId===tabId&&!e.operationId&&
    typeof e.requestId==='string'&&e.requestId&&Number.isFinite(e.eventAt));
  const candidates=requests.filter(e=>e.sourceUrl===pending.url&&e.eventAt>=pending.intent.eventAt&&e.eventAt-pending.intent.eventAt<=10000&&
    (!capturedOriginal||e.requestId===pending.request.requestId&&e.eventAt===pending.request.startedAt));
  if(candidates.length!==1)return waiting();
  const request=candidates[0];
  const firstSequence=capturedOriginal?request.sequence:1;
  if(sameChatRestore&&(!completeJournal(journal,firstSequence,capturedOriginal)||capturedOriginal&&
      journal.events.filter(e=>e.kind==='request.started'&&e.tabId===tabId&&e.sourceUrl===url&&
        e.requestId===request.requestId&&e.eventAt===request.eventAt).length!==1))return waiting();
  const onChat=e=>{
    const source=ChatGPTGoalPolicy.canonical(e.sourceUrl),observed=ChatGPTGoalPolicy.canonical(e.observedTabUrl);
    return e.tabId===tabId||source===url||observed===url||!source&&!observed;
  };
  if(sameChatRestore&&(pending.request&&(pending.request.requestId!==request.requestId||pending.request.startedAt!==request.eventAt)||
      journal.events.some(e=>e.kind==='request.started'&&e.sequence>request.sequence&&onChat(e)&&
        (e.tabId!==tabId||e.sourceUrl!==url||!Number.isFinite(e.eventAt)||e.eventAt<=request.eventAt))))return waiting();
  const originalMatches=n=>ChatGPTGoalPolicy.submittedTextMatches(pending.intent.text,n.userText,n.userVisibleText,pending.intent.linkTargets)||
    sameChatRestore&&ChatGPTGoalPolicy.richGoalHistoryMatches(pending.intent.text,n.userText,pending.intent.linkTargets);
  if(sameChatRestore&&pending.request?.submittedUserId&&pending.request?.submission?.userId&&
      pending.request.submittedUserId!==pending.request.submission.userId)return waiting();
  const lineage=pending.url==='https://chatgpt.com/'&&pending.intent.baselineKey===''&&
    ChatGPTGoalLineage.trace(journal.events,tabId,{requestId:request.requestId,startedAt:request.eventAt});
  const scheduledRecovery=lineage?.originUrl===url&&lineage.targetUrl===url&&lineage.handoffs.length===0;
  const [checked]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',
    func:inspectCompletedTurn,args:[url,true,null,request.eventAt,null,pending.request?.submission?.userText||pending.intent.text,scheduledRecovery]});
  let native=checked?.result,virtualizedCurrent=null;
  // Explicit Restore can observe the original native user through the complete
  // timeline of the mounted current user. It never certifies an old answer.
  if(sameChatRestore&&native?.reason==='historical-user-not-rendered') {
    const [currentResult]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true]});
    const current=currentResult?.result;
    if(current?.ok&&current.url===url&&current.isLatest===true&&current.isReadOnly===false&&Number.isFinite(current.userSentAtMs)) {
      const [historyResult]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,
        args:[url,true,null,current.userSentAtMs,null,current.userText]});
      const history=historyResult?.result;
      if(history?.ok&&history.isLatest===true&&history.isReadOnly===false&&history.url===url&&
          ['nativeConversationId','userId','promptKey','userText','userSentAtMs'].every(key=>history[key]===current[key])&&
          Array.isArray(history.recoveryTimeline)) {
        const originals=history.recoveryTimeline.filter(u=>ChatGPTGoalPolicy.nativeTimeMatches(u.userSentAtMs,request.eventAt)&&
          originalMatches(u)&&(!originalIdentity||u.userId===originalIdentity));
        if(originals.length===1) {
          native={ok:true,url,isReadOnly:false,firstTurn:false,nativeConversationId:history.nativeConversationId,
            ...originals[0],recoveryTimeline:history.recoveryTimeline};
          virtualizedCurrent=history;
        }
      }
    }
  }
  const allUsers=native?.recoveryTimeline;
  const start=Array.isArray(allUsers)?allUsers.findIndex(item=>item.userId===native.userId):-1;
  const timeline=start>=0?allUsers.slice(start):null;
  if(native?.ok&&pending.request?.submission&&native.firstTurnMessageIds?.includes(pending.request.submission.userId)) {
    await goalController.composerObserveOrigin({tabId,armId:pending.id,url,requestId:request.requestId,startedAt:request.eventAt,
      userId:native.userId,userText:native.userText,userSentAtMs:native.userSentAtMs,firstMessageVerified:true,nativeVerified:true});
    pending=await goalController.composerGet({tabId});
  }
  if(!native?.ok||native.url!==url||native.isReadOnly!==false||!Array.isArray(timeline)||!timeline.length||
      timeline[0].userId!==native.userId||!originalMatches(native)||sameChatRestore&&originalIdentity&&native.userId!==originalIdentity||
      !Number.isFinite(native.userSentAtMs)||Math.abs(native.userSentAtMs-request.eventAt)>10000) {
    if(!userConfirmed&&pending.url===url&&pending.request?.submission&&pending.sentFollowups?.length)
      return recoverCapturedComposerGoal(tabId,url,pending,{journal,proof:capturedProof});
    return pending.request?.submission&&typeof restoreMissingComposerGoal==='function'?
      restoreMissingComposerGoal(tabId,url,pending.id):waiting();
  }
  const supplements=[],allRequests=journal.events.filter(e=>e.kind==='request.started'&&e.tabId===tabId&&e.requestId&&Number.isFinite(e.eventAt));
  const following=allRequests.filter(e=>e.sourceUrl===url&&e.eventAt>request.eventAt)
    .sort((a,b)=>a.eventAt-b.eventAt||a.sequence-b.sequence);
  // Exact ordered one-to-one adoption: overlapping 10-second windows are not identities.
  if(following.length!==timeline.length-1||new Set(following.map(e=>e.requestId)).size!==following.length)return waiting();
  if(sameChatRestore&&(pending.followupOverflow||!Array.isArray(pending.sentFollowups||[])||
      (pending.sentFollowups||[]).length!==following.filter(e=>!e.operationId).length))return waiting();
  let anchor=null;
  for(const [index,user] of timeline.slice(1).entries()) {
    const found=following[index];
    if(index&&found.eventAt<=following[index-1].eventAt||Math.abs(found.eventAt-user.userSentAtMs)>10000)return waiting();
    const item={...user,requestId:found.requestId,startedAt:found.eventAt};
    if(found.operationId) {
      const sent=journal.events.filter(e=>e.tabId===tabId&&e.operationId===found.operationId&&e.kind==='send.dispatched');
      if(sent.length!==1||sent[0].text!==user.userText)return waiting();
      // A later real user message supersedes the automatic turn as the
      // completion anchor; keep that message as a supplement, not the retry.
      if(index===following.length-1)anchor={...item,operationId:found.operationId};
    } else supplements.push(item);
    if(sameChatRestore&&!found.operationId) {
      const captured=(pending.sentFollowups||[]).filter(s=>s.requestId===found.requestId);
      if(captured.length!==1||captured[0].startedAt!==found.eventAt||captured[0].url!==url||
          captured[0].userId!==user.userId||captured[0].userText!==user.userText)return waiting();
    }
  }
  const [currentNative]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:scheduledRecovery?[url,true,null,null,null,null,true]:[url,true]});
  let latest=currentNative?.result;
  const last=timeline.at(-1),current=await goalController.composerGet({tabId});
  if(ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url||current?.id!==pending.id||
      current.phase!=='intent'||JSON.stringify(current)!==JSON.stringify(pending)||
      !latest?.ok||latest.isLatest!==true||latest.isReadOnly!==false||latest.userId!==last.userId||
      latest.promptKey!==last.promptKey||latest.userText!==last.userText||latest.userSentAtMs!==last.userSentAtMs)return waiting();
  if(sameChatRestore) {
    if(!proofStillCurrent()||latest.nativeConversationId!==native.nativeConversationId||
        !(latest.nativeConversationId===new URL(url).pathname.split('/').at(-1)||/^local-chatgpt:[a-z0-9-]+$/.test(latest.nativeConversationId||'')))return waiting();
    const [freshResult]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,
      args:[url,true,null,latest.userSentAtMs,null,latest.userText]});
    const fresh=freshResult?.result;
    if(!fresh?.ok||fresh.isLatest!==true||fresh.isReadOnly!==false||fresh.url!==url||
        ['nativeConversationId','userId','promptKey','userText','userSentAtMs'].some(key=>fresh[key]!==latest[key])||
        JSON.stringify(fresh.recoveryTimeline)!==JSON.stringify(virtualizedCurrent?.recoveryTimeline||allUsers))return waiting();
    const finalJournal=await readJournal(),relevant=j=>j.events.filter(e=>e.kind==='request.started'&&e.sequence>=request.sequence&&onChat(e));
    if(!completeJournal(finalJournal,firstSequence,capturedOriginal)||finalJournal.meta?.startedAt!==journal.meta?.startedAt||
        JSON.stringify(relevant(finalJournal))!==JSON.stringify(relevant(journal))||
        !proofStillCurrent()||JSON.stringify(await goalController.composerGet({tabId}))!==JSON.stringify(pending)||
        JSON.stringify(await goalController.get(url))!==JSON.stringify(expectedGoal)||
        ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url)return waiting();
    latest=fresh;
    const lastRequest=following.at(-1)||request;
    queuedResumeFence={requestId:lastRequest.requestId,startedAt:lastRequest.eventAt,userId:latest.userId,requestSequence:lastRequest.sequence};
  }
  const result=await goalController.composerBind({tabId,armId:pending.id,url,requestId:request.requestId,startedAt:request.eventAt,
    promptKey:native.promptKey,userId:native.userId,userText:native.userText,userVisibleText:native.userVisibleText,
    userSentAtMs:native.userSentAtMs,firstTurn:native.firstTurn,nativeVerified:true,
    recovery:{nativeVerified:true,firstUserId:timeline[0].userId,supplements,...(anchor?{anchor}: {})},
    ...(sameChatRestore?{sameChatRestore:true,userConfirmed:true,expectedComposer:pending,expectedGoal,proofStillCurrent,queuedResumeFence}:{})});
  // Only the latest fully completed answer may continue a recovered Goal.
  // Earlier answers are historical context, never independent send triggers.
  if(result.ok&&latest.turnStatus==='complete'&&latest.generating===false&&!latest.hasError&&
      latest.assistantCompleted===true&&latest.assistantPhase==='final_answer'&&latest.assistantKey)
    await goalController.completion({url,tabId,completionKey:latest.promptKey+'|'+latest.assistantKey,
      promptKey:latest.promptKey,userId:latest.userId,response:latest.goalResponse||'',
      rawExact:latest.goalRawExact===true,nativeMarkerPending:latest.goalMarkerPending===true,nativeVerified:true,
      ...(sameChatRestore?{proofStillCurrent,verifiedQueuedResumeFence:queuedResumeFence}:{})});
  return {ok:result.ok,url,tabId,composer:result.record,record:await goalController.get(url)};
}
// Restoring a legacy intent is a fresh explicit user action. A captured exact
// request body plus the native server message ID can provide automatic consent.
async function restoreMissingComposerGoal(tabId,url,armId,userConfirmed=false) {
  const ingress=userConfirmed&&typeof journalIngressSnapshot==='function'?journalIngressSnapshot(tabId,url):null;
  const pending=await goalController.composerGet({tabId}),wait=()=>({ok:!(userConfirmed&&pending?.id===armId&&pending.phase==='intent'&&pending.url==='https://chatgpt.com/'),pending:true,url,composer:pending,
    ...(userConfirmed&&pending?.id===armId&&pending.phase==='intent'&&pending.url==='https://chatgpt.com/'?
      {errorCode:'GOAL_RESTORE_ORIGINAL_UNPROVEN',error:'Не удалось безопасно подтвердить исходную отправку Goal. Сохранённая цель не изменена.'}:{})});
  if(userConfirmed&&pending?.id===armId&&pending.phase==='armed')return restoreArmedComposerGoal(tabId,url,armId);
  if(userConfirmed&&pending?.id===armId&&pending.phase==='intent'&&pending.url===url&&ChatGPTGoalPolicy.canonical(url)&&
      pending.intent?.baselineKey?.startsWith(new URL(url).pathname+'|'))return recoverNativeComposerGoal(tabId,url,pending,true);
  const request=pending?.request||(userConfirmed&&!pending?.requestCandidateAmbiguous?pending?.requestCandidate:null);
  if(pending?.id!==armId||pending.phase!=='intent'||pending.url!=='https://chatgpt.com/'||
      pending.intent?.baselineKey!==''||!request||!ChatGPTGoalPolicy.canonical(url))return wait();
  const witness=request.submission;
  if(!userConfirmed&&!witness)return wait();
  let proofStillCurrent=null,originalReceipt=null,identity=null,observedBody=null;
  if(userConfirmed&&ingress&&typeof goalRecoveryProof==='function') {
    const observing=goalRequestObservations.get(tabId);if(observing){try{await observing;}catch{return wait();}}
    proofStillCurrent=goalRecoveryProof([ingress],url);
    if(typeof readRequestReceipt==='function')originalReceipt=await readRequestReceipt(tabId,{requestId:request.requestId,startedAt:request.startedAt});
    const candidate=pending.requestCandidate;
    const captured=[request.submission,candidate?.requestId===request.requestId&&candidate.startedAt===request.startedAt?candidate.submission:null].filter(Boolean);
    if(pending.requestCandidateAmbiguous||captured.some(value=>value.userId!==captured[0].userId||value.userText!==captured[0].userText)||
        originalReceipt&&(originalReceipt.requestId!==request.requestId||originalReceipt.startedAt!==request.startedAt||originalReceipt.operationId||
          originalReceipt.tabId!==undefined&&originalReceipt.tabId!==tabId||
          !['',pending.url,url].includes(originalReceipt.url||'')))return wait();
    identity=captured[0]?.userId||request.submittedUserId||originalReceipt?.submittedUserId;
    observedBody=captured[0]?.userText??null;
    if(identity&&(request.submittedUserId&&request.submittedUserId!==identity||originalReceipt?.submittedUserId&&originalReceipt.submittedUserId!==identity))return wait();
  }
  let freshRootRestore=userConfirmed===true&&typeof identity==='string'&&identity.length>0&&typeof proofStillCurrent==='function';
  if(freshRootRestore&&(!proofStillCurrent()||await goalController.get(url)||
      JSON.stringify(await goalController.composerGet({tabId}))!==JSON.stringify(pending)))return wait();
  const j=await readJournal();
  if(!j.ok||j.storageError||!Array.isArray(j.events))return wait();
  const requests=j.events.filter(e=>e.kind==='request.started'&&e.tabId===tabId);
  const initial=requests.filter(e=>!e.operationId&&e.sourceUrl===pending.url&&e.requestId===request.requestId&&
    e.eventAt===request.startedAt&&e.eventAt>=pending.intent.eventAt&&e.eventAt-pending.intent.eventAt<=10000);
  if(initial.length!==1)return wait();
  const lineage=ChatGPTGoalLineage.trace(j.events,tabId,request)||
    (userConfirmed?ChatGPTGoalLineage.traceExplicitManualBridge(j.events,tabId,request):null);
  if(!lineage||lineage.targetUrl!==url||pending.followupOverflow)return wait();
  // Existing cross-chat recovery retains its established consent/lineage path.
  if(freshRootRestore&&lineage.handoffs.length)freshRootRestore=false;
  const first=freshRootRestore?initial[0].sequence:1;
  const completeSuffix=value=>{
    const events=value?.events?.filter(e=>Number.isSafeInteger(e.sequence)&&e.sequence>=first);
    return value?.ok&&!value.storageError&&Number.isSafeInteger(value.meta?.sequence)&&Number.isSafeInteger(first)&&first>0&&
      Array.isArray(events)&&events.length===value.meta.sequence-first+1&&
      events.every((e,i)=>e.sequence===first+i&&(!e.previousWriteError||freshRootRestore&&i===0));
  };
  if(!completeSuffix(j))return wait();
  const scopedRequest=e=>e.kind==='request.started'&&(e.tabId===tabId||
    [e.sourceUrl,e.observedTabUrl].some(value=>ChatGPTGoalPolicy.canonical(value)===url)||
    !ChatGPTGoalPolicy.canonical(e.sourceUrl)&&!ChatGPTGoalPolicy.canonical(e.observedTabUrl));
  const suffixRequests=j.events.filter(e=>e.sequence>initial[0].sequence&&scopedRequest(e));
  const allocations=j.events.filter(e=>e.sequence>initial[0].sequence&&e.kind==='tab.updated'&&e.tabId===tabId&&ChatGPTGoalPolicy.canonical(e.changes?.url));
  if(freshRootRestore&&(lineage.handoffs.length||lineage.originUrl!==url||allocations.length!==1||
      ChatGPTGoalPolicy.canonical(allocations[0].changes.url)!==url||allocations[0].operationId||j.meta.active?.[tabId]||
      ChatGPTGoalPolicy.canonical(initial[0].observedTabUrl)&&ChatGPTGoalPolicy.canonical(initial[0].observedTabUrl)!==url||
      suffixRequests.some(e=>e.tabId!==tabId||e.sourceUrl!==url||!e.requestId||!Number.isFinite(e.eventAt)||e.eventAt<=request.startedAt)))return wait();
  if(!userConfirmed&&lineage.handoffs.length&&(!pending.originProof||pending.originProof.url!==lineage.originUrl||
      pending.originProof.requestId!==pending.request.requestId||pending.originProof.userId!==witness.userId))return wait();
  const priorManual=requests.filter(e=>!e.operationId&&e.eventAt>initial[0].eventAt&&e.sourceUrl!==url&&
    [lineage.originUrl,...lineage.handoffs.map(h=>h.sourceUrl)].includes(e.sourceUrl)),priorSupplements=[];
  const sourceContexts=lineage.handoffs.map(h=>{const e=j.events.find(e=>e.kind==='handoff.navigating'&&e.operationId===h.id&&e.tabId===tabId);return {url:h.sourceUrl,operationId:h.id,text:e?.text||''};});
  for(const r of priorManual) {
    const saved=(pending.sentFollowups||[]).filter(x=>x.requestId===r.requestId&&x.startedAt===r.eventAt&&x.url===r.sourceUrl);
    if(saved.length===1)priorSupplements.push(saved[0]);
    else if(!userConfirmed||!sourceContexts.some(c=>c.url===r.sourceUrl&&c.text))return wait();
  }
  const probe=async args=>(await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args}))[0]?.result;
  const latest=await probe([url,true]);
  if(!latest?.ok||latest.isLatest!==true||latest.isReadOnly!==false||latest.url!==url||!latest.userId||
      !Number.isFinite(latest.userSentAtMs)||!latest.promptKey||
      !userConfirmed&&!lineage.handoffs.length&&(!latest.firstTurnMessageIds?.includes(witness.userId)||latest.firstTurnResponseConfirmed!==true))return wait();
  const history=await probe(freshRootRestore?[url,true,null,{notBefore:latest.userSentAtMs,notAfter:latest.userSentAtMs,userText:latest.userText}]:
    [url,true,null,latest.userSentAtMs]),timeline=history?.recoveryTimeline;
  if(!history?.ok||history.url!==url||history.isReadOnly!==false||!Array.isArray(timeline)||!timeline.length||history.userId!==latest.userId)return wait();
  const original=timeline[0];
  if(freshRootRestore&&(history.nativeConversationId!==latest.nativeConversationId||history.promptKey!==latest.promptKey||history.userText!==latest.userText||
      history.userSentAtMs!==latest.userSentAtMs||!(history.nativeConversationId===new URL(url).pathname.split('/').at(-1)||/^local-chatgpt:[a-z0-9-]+$/.test(history.nativeConversationId||''))||
      original.userId!==identity||!ChatGPTGoalPolicy.nativeTimeMatches(original.userSentAtMs,request.startedAt)||
      typeof original.userText!=='string'||!original.userText.trim()||original.userText.length>10000||observedBody!==null&&original.userText!==observedBody||
      latest.firstTurnMessageIds?.length&&!latest.firstTurnMessageIds.includes(identity)||suffixRequests.length!==timeline.length-1))return wait();
  const later=requests.filter(e=>e.sourceUrl===url&&e.eventAt>initial[0].eventAt),supplements=[];
  let anchor=null,originalUserText=null;const consumed=new Set();
  for(const [index,u] of timeline.entries()) {
    if(freshRootRestore&&index===0)continue; // Observed body is evidence, never the freshly authorized objective.
    if(!freshRootRestore&&Math.abs(u.userSentAtMs-initial[0].eventAt)<=10000) {
      if(ChatGPTGoalPolicy.submittedTextMatches(pending.intent.text,u.userText,null)){originalUserText=u.userText;continue;}
      // With an explicit restore request, a virtualized rich first message can
      // still be tied to the saved intent by consistent allocation receipts,
      // native first-user ID, exact text and ordered links captured at send.
      // This is not proof for an automatic restore or an unknown handoff.
      const allocations=j.events.filter(e=>e.kind==='completion.url_allocated'&&e.tabId===tabId&&
        e.requestId===initial[0].requestId&&e.attemptId===String(initial[0].eventAt));
      const sameAllocation=allocations.length>0&&allocations.every(e=>e.promptKey===u.promptKey&&
        e.sourceUrl===allocations[0].sourceUrl&&e.targetUrl===allocations[0].targetUrl);
      const targets=pending.intent.linkTargets;
      if(userConfirmed&&!lineage.handoffs.length&&timeline[0]===u&&sameAllocation&&
          Array.isArray(latest.firstTurnMessageIds)&&latest.firstTurnMessageIds[0]===u.userId&&
          Array.isArray(targets)&&targets.length>0&&targets.length<=32&&
          targets.every(x=>typeof x==='string'&&/^https?:\/\//.test(x))&&
          ChatGPTGoalPolicy.richGoalHistoryMatches(pending.intent.text,u.userText,targets)){originalUserText=u.userText;continue;}
    }
    const matches=freshRootRestore?[suffixRequests[index-1]].filter(e=>e&&ChatGPTGoalPolicy.nativeTimeMatches(e.eventAt,u.userSentAtMs)):
      requests.filter(e=>(e.sourceUrl===url||lineage.handoffs.some(h=>h.requestId===e.requestId&&h.targetUrl===url))&&Math.abs(e.eventAt-u.userSentAtMs)<=10000);
    if(matches.length!==1)return wait();
    const request=matches[0],item={...u,requestId:request.requestId,startedAt:request.eventAt};
    if(freshRootRestore) {
      const captured=(pending.sentFollowups||[]).filter(value=>value.requestId===request.requestId);
      if(index>1&&request.eventAt<=suffixRequests[index-2].eventAt||captured.length>1||captured.length&&
          (captured[0].userId!==u.userId||captured[0].userText!==u.userText||captured[0].startedAt!==request.eventAt))return wait();
    }
    consumed.add(request.sequence);
    if(request.operationId) {
      const sent=j.events.filter(e=>e.tabId===tabId&&e.operationId===request.operationId&&e.kind==='send.dispatched');
      if(sent.length!==1||sent[0].text!==u.userText)return wait();
      if(u.userId===latest.userId)anchor={...item,automatic:true,operationId:request.operationId};
    }else supplements.push(item);
  }
  const originalAnchor=freshRootRestore?{userId:original.userId,promptKey:original.promptKey,userSentAtMs:original.userSentAtMs,
    requestId:request.requestId,startedAt:request.startedAt}:null;
  const last=anchor||supplements.at(-1)||originalAnchor;
  if(!last||later.some(e=>!consumed.has(e.sequence))||last.userId!==latest.userId||last.promptKey!==latest.promptKey)return wait();
  let fresh=await probe([url,true]);
  if(!fresh?.ok||fresh.url!==url||fresh.isLatest!==true||fresh.isReadOnly!==false||fresh.userId!==latest.userId||fresh.userText!==latest.userText||fresh.promptKey!==latest.promptKey||
      fresh.userSentAtMs!==latest.userSentAtMs||ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url||
      JSON.stringify(await goalController.composerGet({tabId}))!==JSON.stringify(pending))return wait();
  let originalRequestProof=null,queuedResumeFence=null;
  if(freshRootRestore) {
    const again=await probe([url,true,null,{notBefore:fresh.userSentAtMs,notAfter:fresh.userSentAtMs,userText:fresh.userText}]),finalJournal=await readJournal();
    const ownedOperations=new Set(suffixRequests.map(e=>e.operationId).filter(Boolean));
    const relevant=value=>value.events.filter(e=>e.sequence>=first&&(e.sequence===first||scopedRequest(e)||
      e.kind==='tab.updated'&&e.tabId===tabId&&ChatGPTGoalPolicy.canonical(e.changes?.url)||
      e.tabId===tabId&&ownedOperations.has(e.operationId)));
    const receipt=originalReceipt&&await readRequestReceipt(tabId,{requestId:request.requestId,startedAt:request.startedAt});
    if(!again?.ok||again.isLatest!==true||again.isReadOnly!==false||again.nativeConversationId!==history.nativeConversationId||
        again.userId!==fresh.userId||again.promptKey!==fresh.promptKey||again.userText!==fresh.userText||again.userSentAtMs!==fresh.userSentAtMs||
        JSON.stringify(again.recoveryTimeline)!==JSON.stringify(timeline)||!completeSuffix(finalJournal)||finalJournal.meta?.startedAt!==j.meta?.startedAt||
        JSON.stringify(relevant(finalJournal))!==JSON.stringify(relevant(j))||JSON.stringify(receipt)!==JSON.stringify(originalReceipt)||
        Object.entries(finalJournal.meta.active||{}).some(([owner,value])=>value&&(Number(owner)===tabId||value.chatUrl===url||value.sourceUrl===url||
          !ChatGPTGoalPolicy.canonical(value.chatUrl)&&!ChatGPTGoalPolicy.canonical(value.sourceUrl)))||
        !proofStillCurrent()||await goalController.get(url)||JSON.stringify(await goalController.composerGet({tabId}))!==JSON.stringify(pending)||
        ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url)return wait();
    fresh=again; // Completion and exact-marker decisions use the final native observation.
    originalRequestProof={requestId:request.requestId,startedAt:request.startedAt,sourceUrl:pending.url,tabId,submittedUserId:original.userId,
      submittedText:original.userText,userSentAtMs:original.userSentAtMs,promptKey:original.promptKey,
      requestSequence:initial[0].sequence,allocationSequence:allocations[0].sequence,allocationUrl:url,
      ...(originalReceipt?{receiptWitness:{requestId:originalReceipt.requestId,startedAt:originalReceipt.startedAt,submittedUserId:originalReceipt.submittedUserId,
        url:originalReceipt.url||'',operationId:originalReceipt.operationId||null,tabId}}:{})};
    const lastRequest=suffixRequests.at(-1)||initial[0];
    queuedResumeFence={requestId:lastRequest.requestId,startedAt:lastRequest.eventAt,userId:last.userId,requestSequence:lastRequest.sequence};
  }
  if(lineage.handoffs.length&&anchor){
    const reconciled=await handleHandoffMessage({type:'CHATGPT_HANDOFF_RECONCILE',id:lineage.handoffs.at(-1).id},tabId);
    if(!reconciled?.confirmed)return wait();
  }
  if(lineage.handoffs.length&&!await supersedeHandoffBySuccessor(tabId,url,lineage,last,anchor,j.events,fresh,userConfirmed))return wait();
  const result=await goalController.composerRestore({tabId,armId,url,expectedComposer:pending,
    requestId:initial[0].requestId,startedAt:initial[0].eventAt,supplements,anchor,originUrl:lineage.originUrl,priorSupplements,sourceContexts,nativeVerified:true,
    userConfirmed,requestBodyConfirmed:!userConfirmed,originalUserText,
    ...(freshRootRestore?{freshRootRestore:true,originalAnchor,originalRequestProof,expectedGoal:null,proofStillCurrent,queuedResumeFence}:{})});
  if(result.ok){
    await chrome.tabs.sendMessage(tabId,{type:'CHATGPT_HANDOFF_ROUTE_CHANGED'}).catch(()=>{});
    const h=(await chrome.storage.local.get(handoffKey(tabId)))[handoffKey(tabId)];
    if(h?.stage==='superseded')await chrome.tabs.sendMessage(tabId,{type:'CHATGPT_HANDOFF_SUPERSEDED',id:h.id,url,recheck:true}).catch(()=>{});
  }
  if(result.ok&&fresh.turnStatus==='complete'&&fresh.generating===false&&!fresh.hasError&&fresh.assistantCompleted===true&&
      fresh.assistantPhase==='final_answer'&&fresh.assistantKey)
    await goalController.completion({url,tabId,completionKey:fresh.promptKey+'|'+fresh.assistantKey,promptKey:fresh.promptKey,
      userId:fresh.userId,response:fresh.goalResponse||'',rawExact:fresh.goalRawExact===true,nativeMarkerPending:fresh.goalMarkerPending===true,nativeVerified:true,
      ...(freshRootRestore?{proofStillCurrent,verifiedQueuedResumeFence:queuedResumeFence}:{})});
  return {...result,url,tabId,record:await goalController.get(url)};
}
// A positively accepted later manual message supersedes an old uncertain
// handoff grant without declaring that handoff sent or ever replaying it.
async function supersedeHandoffBySuccessor(tabId,url,lineage,last,anchor,events,native,userConfirmed=false,acceptedManuals=null,recheck=false) {
  const hop=lineage.handoffs.at(-1),key=handoffKey(tabId),previous=handoffWrites.get(tabId)||Promise.resolve();
  const task=previous.catch(()=>{}).then(async()=>{
    const h=(await chrome.storage.local.get(key))[key];
    if(!h||h.id!==hop.id||h.sourceUrl!==hop.sourceUrl)return false;
    if(h.stage==='sent')return h.targetUrl===url&&h.acceptance?.targetUrl===url&&Boolean(h.acceptance.messageId);
    if(h.stage==='superseded'&&h.successorGoalBoundAt)return h.supersededBy?.url===url;
    if(!userConfirmed)return false; // No exact acceptance: only a fresh explicit owner restore may supersede this legacy send.
    if(ChatGPTGoalPolicy.canonical(h.targetUrl)&&ChatGPTGoalPolicy.canonical(h.targetUrl)!==url)return false;
    const sourceGoal=await goalController.get(h.sourceUrl),targetGoal=await goalController.get(url);
    const movingGoal=sourceGoal&&sourceGoal.handoffId===h.id&&['handoff','moved'].includes(sourceGoal.phase);
    const manualBridge=hop.manualBridge===true;
    let bridgeJournal;
    if(manualBridge) {
      const journal=await readJournal();
      bridgeJournal=journal;
      if(h.stage!=='failed'||h.reason!=='Не удалось дождаться готовности нового чата'||h.sendReceipt||anchor||
          sourceGoal&&!['completed','stopped'].includes(sourceGoal.phase)||targetGoal||
          !journal.ok||journal.storageError||journal.events.length!==journal.meta?.sequence||
          journal.events.some((e,i)=>e.sequence!==i+1))return false;
      const bridge=ChatGPTGoalLineage.traceManualSuccessor(journal.events,tabId,h.sourceUrl,h.id);
      const own=journal.events.filter(e=>e.operationId===h.id);
      if(!bridge||bridge.handoffs.length||bridge.firstTargetUrl!==url||bridge.manualRequestId!==hop.requestId||
          own.some(e=>e.kind.startsWith('send.')||['handoff.sending','handoff.clicked','handoff.sent',
            'handoff.awaiting-confirmation','request.started'].includes(e.kind))||
          Object.values(journal.meta.active||{}).some(a=>a.operationId===h.id||a.chatUrl===url))return false;
    } else if(!['sending','awaiting-confirmation','superseded'].includes(h.stage)||h.sendReceipt?.operationId!==h.id||
        !Number.isFinite(h.sendReceipt.clickedAt)||sourceGoal&&!movingGoal&&!['completed','stopped'].includes(sourceGoal.phase)||
        movingGoal&&targetGoal&&targetGoal.id!==sourceGoal.id)return false;
    if(anchor)return false; // Its own receipt must use ordinary native acceptance.
    const manual=events.filter(e=>e.kind==='request.started'&&e.tabId===tabId&&!e.operationId&&
      (e.sourceUrl===url||manualBridge&&e.sourceUrl==='https://chatgpt.com/'&&e.requestId===hop.requestId)&&
      e.requestId===last.requestId&&e.eventAt===last.startedAt);
    if(manual.length!==1||!manualBridge&&last.startedAt<=h.sendReceipt.clickedAt||native.userId!==last.userId||
        native.promptKey!==last.promptKey||native.userText!==last.userText||
        native.userSentAtMs!==last.userSentAtMs||ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url)return false;
    const [fresh]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true]});
    if(!fresh?.result?.ok||fresh.result.userId!==last.userId||fresh.result.userText!==last.userText||
        fresh.result.userSentAtMs!==last.userSentAtMs||fresh.result.promptKey!==last.promptKey||
        fresh.result.isLatest!==true||fresh.result.isReadOnly!==false)return false;
    if(manualBridge) {
      const journal=await readJournal();
      if(!journal.ok||journal.storageError||JSON.stringify(journal.events)!==JSON.stringify(bridgeJournal.events)||
          JSON.stringify(journal.meta)!==JSON.stringify(bridgeJournal.meta))return false;
    }
    const successor={url,tabId,requestId:last.requestId,startedAt:last.startedAt,userId:last.userId,promptKey:last.promptKey,userText:last.userText,userSentAtMs:last.userSentAtMs};
    await appendJournal({kind:'handoff.superseded',sourceUrl:h.sourceUrl,targetUrl:url,operationId:h.id,
      manualRequestId:last.requestId,manualStartedAt:last.startedAt,userId:last.userId,promptKey:last.promptKey,nativeVerified:true},{id:tabId});
    const record={...h,stage:'superseded',supersededBy:successor,...(manualBridge?{successorGoalBoundAt:Date.now()}:{}),
      reason:'Подтверждено последующее ручное сообщение; исходная отправка переноса не повторяется'};
    const archiveKey='chatgpt-handoff-archive:'+h.id,archived=(await chrome.storage.local.get(archiveKey))[archiveKey];
    await chrome.storage.local.set({[key]:record,...(!archived?{[archiveKey]:h}:{})});
    await chrome.tabs.sendMessage(tabId,{type:'CHATGPT_HANDOFF_SUPERSEDED',id:h.id,url}).catch(()=>{});
    if(movingGoal) {
      // The verified successor may recover a pre-owner-binding Goal record.
      // Fill only its exact existing handoff; a different owner still refuses.
      await goalController.handoffBegin({sourceUrl:h.sourceUrl,handoffId:h.id,tabId,expectedGoalId:sourceGoal.id});
      await goalController.handoffConfirm({deferEarlyCompletion:true,sourceUrl:h.sourceUrl,targetUrl:url,handoffId:h.id,tabId,acceptedUserId:last.userId});
      const carried=await goalController.get(url);
      if(carried?.id!==sourceGoal.id)return false;
      const manuals=acceptedManuals||[successor];
      if(!manuals.length||manuals.at(-1).userId!==successor.userId)return false;
      for(const u of manuals) {
        const saved=(await goalController.get(url))?.supplements||[],same=saved.find(s=>s.requestId===u.requestId||s.userId===u.userId);
        if(same){
          if(same.requestId!==u.requestId||same.userId!==u.userId||same.startedAt!==u.startedAt||same.userSentAtMs!==u.userSentAtMs||same.userText!==u.userText||same.promptKey!==u.promptKey)return false;
          continue;
        }
        const eventAt=Math.min(u.startedAt,u.userSentAtMs);
        const staged=await goalController.manual({url,tabId,requestId:u.requestId,startedAt:u.startedAt,eventAt,text:u.userText,baselineKey:''});
        if(!staged?.ok)return false;
        const bound=await goalController.manualBind({url,tabId,id:carried.id,requestId:u.requestId,startedAt:u.startedAt,
          promptKey:u.promptKey,userId:u.userId,userText:u.userText,userSentAtMs:u.userSentAtMs,nativeVerified:true});
        if(!bound?.ok)return false;
      }
    }
    await chrome.storage.local.set({[key]:{...record,successorGoalBoundAt:Date.now()}});
    if(recheck)await chrome.tabs.sendMessage(tabId,{type:'CHATGPT_HANDOFF_SUPERSEDED',id:h.id,url,recheck:true}).catch(()=>{});
    return true;
  });
  handoffWrites.set(tabId,task);
  try{return await task;}finally{if(handoffWrites.get(tabId)===task)handoffWrites.delete(tabId);}
}

async function recoverHandoffSuccessor(tabId,url,userConfirmed=false) {
  const key=handoffKey(tabId),h=(await chrome.storage.local.get(key))[key];
  if(!h||!['sending','awaiting-confirmation','superseded'].includes(h.stage))return {ok:true,record:h||null};
  if(h.stage==='superseded'&&h.successorGoalBoundAt)return {ok:true,record:h};
  const j=await readJournal(),hop=ChatGPTGoalLineage.handoffTarget(j.events,tabId,h.id,h.sourceUrl);
  if(!j.ok||j.storageError||!hop||hop.targetUrl!==url)return {ok:false,reason:'Цепочка предыдущего переноса не подтверждена'};
  const [r]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true]});
  const n=r?.result;
  if(!n?.ok||n.isLatest!==true||n.isReadOnly!==false||n.url!==url||!n.userId||!n.promptKey||!Number.isFinite(n.userSentAtMs)||typeof n.userText!=='string')
    return {ok:false,reason:'Последующее отправленное сообщение не подтверждено'};
  const matches=j.events.filter(e=>e.kind==='request.started'&&e.tabId===tabId&&!e.operationId&&e.sourceUrl===url&&Math.abs(e.eventAt-n.userSentAtMs)<=10000);
  if(matches.length!==1||j.events.some(e=>e.kind==='request.started'&&e.tabId===tabId&&e.sequence>matches[0].sequence))return {ok:false,reason:'Последующий запрос изменился'};
  const last={userId:n.userId,userText:n.userText,userSentAtMs:n.userSentAtMs,promptKey:n.promptKey,requestId:matches[0].requestId,startedAt:matches[0].eventAt};
  const [history]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true,null,n.userSentAtMs]});
  const timeline=history?.result?.recoveryTimeline,manuals=[];
  if(!Array.isArray(timeline))return {ok:false,reason:'История отправленных дополнений недоступна'};
  for(const u of timeline) {
    const found=j.events.filter(e=>e.kind==='request.started'&&e.tabId===tabId&&e.sourceUrl===url&&!e.operationId&&Math.abs(e.eventAt-u.userSentAtMs)<=10000);
    if(found.length===1)manuals.push({...u,url,tabId,requestId:found[0].requestId,startedAt:found[0].eventAt});
    else if(!j.events.some(e=>e.kind==='request.started'&&e.tabId===tabId&&e.requestId===hop.requestId&&Math.abs(e.eventAt-u.userSentAtMs)<=10000))return {ok:false,reason:'Дополнение пользователя не подтверждено'};
  }
  const sentManuals=j.events.filter(e=>e.kind==='request.started'&&e.tabId===tabId&&!e.operationId&&e.sourceUrl===url);
  if(manuals.length!==sentManuals.length)return {ok:false,reason:'Не все отправленные дополнения доступны'};
  const ok=await supersedeHandoffBySuccessor(tabId,url,{handoffs:[hop]},last,null,j.events,n,userConfirmed,manuals,true);
  return {ok,record:(await chrome.storage.local.get(key))[key],...(!ok?{reason:'Предыдущая передача ожидает подтверждения'}:{})};
}

// Restore a previously bound Goal only when every manual request after a
// failed no-click handoff has a durable submitted-body witness and the live
// latest native turn is the same request. Never replay the handoff itself.
async function reconcileBlockedManualHandoff(tabId,url) {
  const target=ChatGPTGoalPolicy.canonical(url),composer=await goalController.composerGet({tabId});
  const source=ChatGPTGoalPolicy.canonical(composer?.binding?.url);
  if(!target||!source||source===target||composer?.phase!=='bound'||composer.blockedFollowupOverflow)return {ok:false};
  const goalKey='chatgpt-goal:'+source,old=(await chrome.storage.local.get(goalKey))[goalKey];
  if(!old||old.id!==composer.id||old.phase!=='blocked'||old.handoffTabId!==tabId||!old.handoffId||
      old.reason!=='Передача Goal остановлена: Не удалось дождаться готовности нового чата'||
      old.operation||old.manualPending||old.stopRequested||old.pauseRequested||old.preHandoffPhase==='paused'||Date.now()>=old.deadlineAt)return {ok:false};
  const journal=await readJournal();
  if(!journal.ok||journal.storageError||!Array.isArray(journal.events)||journal.events.length!==journal.meta?.sequence||
      journal.events.some((e,i)=>e.sequence!==i+1))return {ok:false};
  const path=ChatGPTGoalLineage.traceManualSuccessor(journal.events,tabId,source,old.handoffId);
  if(!path||path.targetUrl!==target||path.handoffs.length>19)return {ok:false};
  const sourceContexts=[{url:source,id:old.handoffId},...path.handoffs.map(h=>({url:h.sourceUrl,id:h.id}))].map(h=>{
    const event=journal.events.find(e=>e.kind==='handoff.navigating'&&e.tabId===tabId&&e.operationId===h.id&&e.sourceUrl===h.url);
    return {url:h.url,text:event?.text||''};
  });
  if(sourceContexts.some(c=>!c.text||c.text.length>200000))return {ok:false};
  const first=journal.events.find(e=>e.kind==='request.started'&&e.tabId===tabId&&!e.operationId&&
    e.requestId===path.manualRequestId&&e.eventAt===path.manualStartedAt);
  if(!first)return {ok:false};
  const rows=journal.events.filter(e=>e.tabId===tabId&&e.sequence>=first.sequence),manual=rows.filter(e=>
    e.kind==='request.started'&&!e.operationId&&[path.firstTargetUrl,...path.handoffs.map(h=>h.targetUrl),'https://chatgpt.com/'].includes(e.sourceUrl));
  if(rows.some(e=>e.kind==='request.started'&&!e.operationId&&!manual.includes(e))||
      manual.some(e=>e.sourceUrl==='https://chatgpt.com/'&&e.requestId!==path.manualRequestId))return {ok:false};
  const witnesses=composer.blockedFollowups||[];
  if(!manual.length||manual.length>100||manual.some(e=>witnesses.filter(w=>w.requestId===e.requestId&&w.startedAt===e.eventAt&&w.url===e.sourceUrl).length!==1))return {ok:false};
  const last=manual.at(-1),witness=witnesses.find(w=>w.requestId===last.requestId&&w.startedAt===last.eventAt);
  if(!(last.sourceUrl===target||last.requestId===path.manualRequestId&&path.firstTargetUrl===target)||
      rows.some(e=>e.kind==='request.started'&&e.sequence>last.sequence))return {ok:false};
  const probe=async()=>(await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[target,true]}))[0]?.result;
  const native=await probe();
  if(!native?.ok||native.url!==target||native.isLatest!==true||native.isReadOnly!==false||native.userId!==witness.userId||
      native.userText!==witness.userText||!Number.isFinite(native.userSentAtMs)||Math.abs(native.userSentAtMs-last.eventAt)>10000||!native.promptKey)return {ok:false};
  // Prior submissions must also occur in the actual saved native history.
  // Otherwise retain the blocked Goal and its copies for explicit recovery.
  const currentSupplements=[];
  for(const e of manual.slice(0,-1)) {
    const w=witnesses.find(x=>x.requestId===e.requestId&&x.startedAt===e.eventAt);
    const chat=e.requestId===path.manualRequestId?path.firstTargetUrl:e.sourceUrl;
    if(chat===target) {
      const history=(await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[target,true,null,e.eventAt]}))[0]?.result;
      if(!history?.ok||history.userId!==w.userId||history.userText!==w.userText||!history.promptKey||
          !Number.isFinite(history.userSentAtMs)||Math.abs(history.userSentAtMs-e.eventAt)>10000)return {ok:false};
      currentSupplements.push({url:target,userId:history.userId,userText:history.userText,userSentAtMs:history.userSentAtMs,
        promptKey:history.promptKey,requestId:e.requestId,startedAt:e.eventAt});
    } else if(!sourceContexts.some(c=>c.url===chat&&c.text.includes(w.userText)))return {ok:false};
  }
  const fresh=await probe();
  if(!fresh?.ok||fresh.url!==target||fresh.isLatest!==true||fresh.isReadOnly!==false||fresh.userId!==native.userId||
      fresh.userText!==native.userText||fresh.userSentAtMs!==native.userSentAtMs||fresh.promptKey!==native.promptKey||
      ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==target)return {ok:false};
  const finalJournal=await readJournal();
  if(!finalJournal.ok||finalJournal.storageError||finalJournal.meta?.sequence!==journal.meta.sequence||
      finalJournal.events.length!==journal.events.length)return {ok:false};
  const latest={url:target,userId:native.userId,userText:native.userText,userSentAtMs:native.userSentAtMs,
    promptKey:native.promptKey,requestId:last.requestId,startedAt:last.eventAt};
  const result=await goalController.restoreBoundHandoff({tabId,sourceUrl:source,targetUrl:target,handoffId:old.handoffId,
    expectedGoal:old,expectedComposer:composer,sourceContexts,supplements:[...currentSupplements,latest],latest,nativeVerified:true});
  if(result.ok&&fresh.turnStatus==='complete'&&fresh.generating===false&&!fresh.hasError&&fresh.assistantCompleted===true&&
      fresh.assistantPhase==='final_answer'&&fresh.assistantKey)
    await goalController.completion({url:target,tabId,completionKey:fresh.promptKey+'|'+fresh.assistantKey,promptKey:fresh.promptKey,
      userId:fresh.userId,response:fresh.goalResponse||'',rawExact:fresh.goalRawExact===true,nativeMarkerPending:fresh.goalMarkerPending===true,nativeVerified:true});
  return result;
}

async function restoreArmedComposerGoal(tabId,currentUrl,armId) {
  const pending=await goalController.composerGet({tabId}),url=ChatGPTGoalPolicy.canonical(currentUrl);
  const wait=()=>({ok:true,pending:true,url:currentUrl,composer:pending});
  const candidate=pending?.requestCandidate;
  if(!url||pending?.id!==armId||pending.phase!=='armed'||pending.url!=='https://chatgpt.com/'||
      pending.requestCandidateAmbiguous||!candidate||candidate.url!==pending.url||!candidate.submission)return wait();
  const receiptMatches=value=>!value||value.requestId===candidate.requestId&&value.startedAt===candidate.startedAt;
  if(!receiptMatches(await latestRequestReceipt(tabId)))return wait();
  const probe=async()=>(await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true]}))[0]?.result;
  const matches=value=>value?.ok&&value.url===url&&value.isLatest===true&&value.isReadOnly===false&&value.firstTurn===true&&
    value.userId===candidate.submission.userId&&value.userText===candidate.submission.userText&&
    Number.isFinite(value.userSentAtMs)&&Math.abs(value.userSentAtMs-candidate.startedAt)<=10000&&
    typeof value.promptKey==='string'&&value.promptKey.startsWith(new URL(url).pathname+'|');
  const native=await probe();if(!matches(native))return wait();
  const fresh=await probe();
  if(!matches(fresh)||fresh.promptKey!==native.promptKey||fresh.userSentAtMs!==native.userSentAtMs||
      ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url||
      !receiptMatches(await latestRequestReceipt(tabId)))return wait();
  const result=await goalController.composerBind({tabId,armId,url,requestId:candidate.requestId,startedAt:candidate.startedAt,
    promptKey:fresh.promptKey,userId:fresh.userId,userText:fresh.userText,userVisibleText:fresh.userVisibleText,
    userSentAtMs:fresh.userSentAtMs,firstTurn:true,nativeVerified:true,
    restoreArmed:true,userConfirmed:true,expectedComposer:pending});
  if(result.ok&&fresh.turnStatus==='complete'&&fresh.generating===false&&!fresh.hasError&&fresh.assistantCompleted===true&&
      fresh.assistantPhase==='final_answer'&&fresh.assistantKey)
    await goalController.completion({url,tabId,completionKey:fresh.promptKey+'|'+fresh.assistantKey,promptKey:fresh.promptKey,
      userId:fresh.userId,response:fresh.goalResponse||'',rawExact:fresh.goalRawExact===true,
      nativeMarkerPending:fresh.goalMarkerPending===true,nativeVerified:true});
  return {ok:result.ok,url,tabId,composer:result.record,record:await goalController.get(url)};
}
// A queued steering user can have no per-message time. Correlate its exact
// parser-observed ID with a committed manual request; this grants no send.
async function verifySteeringGoalRequest(tabId,url,pending,request,native) {
  if(pending.url!==url||!pending.intent?.baselineKey||request.operationId||
      typeof request.submittedUserId!=='string'||native?.userId!==request.submittedUserId||
      native.nativeUserRequestIdentity!==true||native.userSentAtMs!==null)return false;
  const saved=pending.request;
  if(saved?.url!==url||saved.requestId!==request.requestId||saved.startedAt!==request.startedAt||
      saved.submittedUserId&&saved.submittedUserId!==request.submittedUserId||
      saved.submission?.userId&&saved.submission.userId!==request.submittedUserId)return false;
  const proof=goalRecoveryProof([journalIngressSnapshot(tabId,url)],url);
  const observation=goalRequestObservations.get(tabId);
  if(observation){try{await observation;}catch{return false;}}
  const journal=await readJournal();
  const events=journal?.events,head=journal?.meta?.sequence;
  if(!journal?.ok||journal.storageError||!proof()||!Array.isArray(events)||!Number.isSafeInteger(head)||head<1||
      events.some((e,i)=>!Number.isSafeInteger(e.sequence)||e.sequence<1||e.sequence>head||i>0&&e.sequence<=events[i-1].sequence))return false;
  const exact=events.filter(e=>e.kind==='request.started'&&e.tabId===tabId&&e.sourceUrl===url&&
    e.requestId===saved.requestId&&e.eventAt===saved.startedAt);
  if(exact.length!==1||exact[0].operationId)return false;
  // The persisted submitted request anchors this proof; missing older history
  // cannot hide a later request inside its complete, ordered suffix.
  const suffix=events.filter(e=>e.sequence>=exact[0].sequence);
  if(suffix.length!==head-exact[0].sequence+1||suffix.some((e,i)=>e.sequence!==exact[0].sequence+i||e.previousWriteError||
      i>0&&e.kind==='request.started'&&(()=>{const source=ChatGPTGoalPolicy.canonical(e.sourceUrl),observed=ChatGPTGoalPolicy.canonical(e.observedTabUrl);
        return e.tabId===tabId||source===url||observed===url||!source&&!observed;})()))return false;
  return proof;
}
async function bindNativeComposerGoal(tabId,currentUrl,armId) {
  const pending=await goalController.composerGet({tabId});
  const canonical=ChatGPTGoalPolicy.canonical(currentUrl);
  if(!pending||pending.id!==armId||!['intent','bound'].includes(pending.phase))
    return {ok:false,error:'Goal больше не ожидает эту отправку'};
  if(pending.phase==='bound') {
    if(pending.binding?.url!==canonical)return {ok:false,error:'Чат цели изменился'};
    return {ok:true,url:canonical,record:await goalController.get(canonical),composer:pending};
  }
  const waiting=()=>({ok:true,pending:true,url:currentUrl,composer:pending});
  const latest=await latestRequestReceipt(tabId);
  if(latest&&pending.request&&latest.requestId!==pending.request.requestId)
    return recoverNativeComposerGoal(tabId,canonical||currentUrl,pending);
  const request=latest||pending.request;
  if(!Number.isFinite(pending.intent?.eventAt)||!request||request.startedAt<pending.intent?.eventAt||request.startedAt-pending.intent?.eventAt>10000)
    return typeof recoverNativeComposerGoal==='function'?recoverNativeComposerGoal(tabId,canonical||currentUrl,pending):waiting();
  if(!pending.request)await goalController.composerRequest({tabId,armId,requestId:request.requestId,
    startedAt:request.startedAt,url:request.url});
  if(!canonical)return waiting();
  const [checked]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[canonical,true]});
  let native=checked?.result;
  let requestUserIdProof=false,steeringProof=null;
  if(native?.ok&&native.isLatest===true&&native.isReadOnly===false&&
      native.userSentAtMs===null&&native.nativeUserRequestIdentity===true&&
      ChatGPTGoalPolicy.submittedTextMatches(pending.intent.text,native.userText,native.userVisibleText,pending.intent.linkTargets)&&
      (steeringProof=await verifySteeringGoalRequest(tabId,canonical,pending,request,native))) {
    const [again]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[canonical,true]});
    const fresh=again?.result;
    if(!steeringProof()||!fresh?.ok||fresh.isLatest!==true||fresh.isReadOnly!==false||fresh.nativeUserRequestIdentity!==true||
        fresh.userId!==native.userId||fresh.promptKey!==native.promptKey||fresh.userText!==native.userText||fresh.userSentAtMs!==null)return waiting();
    const saved=await goalController.composerRequest({tabId,armId,requestId:request.requestId,startedAt:request.startedAt,
      url:canonical,submittedUserId:request.submittedUserId});
    if(!saved.ok)return waiting();
    native=fresh;requestUserIdProof=true;
  }
  if(!native?.ok&&native?.reason==='bound-messages-missing'&&pending.url==='https://chatgpt.com/'&&pending.intent?.baselineKey==='')
    return recoverNativeComposerGoal(tabId,canonical,pending);
  if(!native?.ok||native.isLatest!==true||native.isReadOnly!==false||!native.userId||
      typeof native.userText!=='string'||!native.promptKey||!requestUserIdProof&&!Number.isFinite(native.userSentAtMs))return waiting();
  // An existing chat can advance to another user turn while its volatile
  // receipt still names the original request. Recover the saved intent from
  // the ordered native timeline instead of passing a different turn to bind.
  if(!requestUserIdProof&&Math.abs(native.userSentAtMs-request.startedAt)>10000||native.promptKey===pending.intent.baselineKey||
      !ChatGPTGoalPolicy.submittedTextMatches(pending.intent.text,native.userText,native.userVisibleText,pending.intent.linkTargets))
    return typeof recoverNativeComposerGoal==='function'?recoverNativeComposerGoal(tabId,canonical,pending):waiting();
  const live=ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url),
    fresh=await latestRequestReceipt(tabId)||(await goalController.composerGet({tabId}))?.request;
  if(live!==canonical||fresh?.requestId!==request.requestId||fresh?.startedAt!==request.startedAt)
    return {ok:false,error:'Отправка или чат изменились до подтверждения Goal'};
  if(request.url&&request.url!=='https://chatgpt.com/'&&ChatGPTGoalPolicy.canonical(request.url)!==canonical)
    return {ok:false,error:'Запрос отправлен в другой чат'};
  const result=await goalController.composerBind({tabId,armId,url:canonical,requestId:request.requestId,
    startedAt:request.startedAt,promptKey:native.promptKey,userId:native.userId,userText:native.userText,
    userSentAtMs:native.userSentAtMs,userVisibleText:native.userVisibleText,firstTurn:native.firstTurn,nativeVerified:true,
    ...(requestUserIdProof?{requestUserIdProof:true,proofStillCurrent:()=>{const value=manualRequestReceiptsByTab.get(tabId);
      return steeringProof()&&value?.requestId===request.requestId&&value.startedAt===request.startedAt&&value.url===canonical&&value.submittedUserId===native.userId&&!value.operationId;}}:{} )});
  // The first answer may have completed before the root chat received its
  // permanent URL. Replay that exact native completion through the coordinator.
  if(result.ok&&native.turnStatus==='complete'&&native.generating===false&&!native.hasError&&
      native.assistantCompleted===true&&native.assistantPhase==='final_answer'&&native.assistantKey) {
    await goalController.completion({url:canonical,tabId,
      completionKey:native.promptKey+'|'+native.assistantKey,promptKey:native.promptKey,
      userId:native.userId,response:native.goalResponse||'',rawExact:native.goalRawExact===true,nativeMarkerPending:native.goalMarkerPending===true,nativeVerified:true});
  }
  return {ok:result.ok,url:canonical,tabId,composer:result.record,record:await goalController.get(canonical)};
}

// An initial native conversation may retain its local alias after receiving a
// permanent URL. Only the persisted, accepted first Goal message can bind it.
async function inspectBoundNativeTurn(tabId,url) {
  const [first]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true]});
  const native=first?.result||{ok:false,reason:'native-turn-missing'};
  if(!native.ok||native.nativeConversationInactive||native.nativeTurnStatus!=='complete'||native.assistantId||
      native.hasError||native.generating!==false||native.isLatest!==true||native.isReadOnly!==false||
      !/^local-chatgpt:[a-z0-9-]+$/.test(native.nativeConversationId||''))return native;
  const goal=await goalController.get(url),binding=goal?.manualStart,checkpoint=await completionCheckpointRead(tabId);
  if(!binding||binding.url!==url||binding.tabId!==tabId||binding.userId!==native.userId||
      binding.userText!==native.userText||binding.userSentAtMs!==native.userSentAtMs||
      checkpoint?.state!=='active'||checkpoint.url!==url||checkpoint.promptKey!==native.promptKey||
      checkpoint.requestId!==binding.requestId||checkpoint.startedAt!==binding.startedAt||checkpoint.httpCompleted!==true)return native;
  const proof={url,alias:native.nativeConversationId,userId:binding.userId,userText:binding.userText,userSentAtMs:binding.userSentAtMs};
  const [checked]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true,null,null,proof]});
  if(JSON.stringify(await completionCheckpointRead(tabId))!==JSON.stringify(checkpoint)||
      ChatGPTHandoffTitle.chatUrl((await chrome.tabs.get(tabId)).url)!==url||checked?.result?.userId!==native.userId)return native;
  return checked.result;
}

// A completed native reply can remain after ChatGPT drops its user item.
// Observe that reply against one exact request; never turn this into a missing
// payload acceptance, a handoff confirmation, or permission to replay a send.
const detachedReplyRecoveries=new Map();
function reconcileDetachedReply(tabId,url) {
  if(detachedReplyRecoveries.has(tabId))return detachedReplyRecoveries.get(tabId);
  const task=(async()=>{
    const checkpoint=await completionCheckpointRead(tabId),view=await readChatStatus(url);
    if(checkpoint?.state!=='active'||view.status?.kind!=='loading'||view.status.eventAt!==checkpoint.startedAt||
        ![url,'https://chatgpt.com/'].includes(checkpoint.url))return {changed:false};
    const [initial]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url]});
    if(initial?.result?.reason!=='bound-messages-missing')return {changed:false};
    const journal=await readJournal();
    const requests=journal.events.filter(e=>e.kind==='request.started'&&e.tabId===tabId&&e.requestId===checkpoint.requestId&&e.eventAt===checkpoint.startedAt);
    if(!journal.ok||journal.storageError||requests.length!==1||journal.events.some(e=>e.kind==='request.started'&&
        (e.tabId===tabId||e.sourceUrl===url)&&e.sequence>requests[0].sequence))return {changed:false};
    const [observed]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectDetachedUserReply,args:[url,checkpoint.startedAt]});
    const reply=observed?.result;
    if(!reply?.ok||reply.url!==url||JSON.stringify(await completionCheckpointRead(tabId))!==JSON.stringify(checkpoint)||
        ChatGPTHandoffTitle.chatUrl((await chrome.tabs.get(tabId)).url)!==url)return {changed:false};
    const live=await readChatStatus(url);
    if(live.revision!==view.revision)return {changed:false};
    const goal=await goalController.get(url),binding=goal?.manualStart;
    const known=await latestRequestReceipt(tabId);
    if(known&&(known.requestId!==checkpoint.requestId||known.startedAt!==checkpoint.startedAt)||
        JSON.stringify(await completionCheckpointRead(tabId))!==JSON.stringify(checkpoint)||
        (await readChatStatus(url)).revision!==view.revision)return {changed:false};
    let continued=false,blocked=false,goalTerminal=false;
    // A saved native first-message binding remains authoritative after its DOM
    // item disappears. Do not invent a native user ID for an unknown handoff.
    if(goal?.phase==='waiting'&&!goal.operation&&binding?.url===url&&binding.tabId===tabId&&
        binding.requestId===checkpoint.requestId&&binding.startedAt===checkpoint.startedAt&&
        binding.userId&&binding.promptKey===goal.expectedPromptKey) {
      const result=await goalController.completion({url,tabId,promptKey:binding.promptKey,userId:binding.userId,
        completionKey:binding.promptKey+'|'+reply.assistantKey,response:reply.goalResponse,
        rawExact:reply.goalRawExact===true,nativeMarkerPending:reply.goalMarkerPending===true,nativeVerified:true});
      if(result.pendingMarker)return {changed:false,pendingMarker:true};
      if(result.ok){goalTerminal=['completed','blocked','stopped'].includes(result.record?.phase);continued=!goalTerminal;blocked=['blocked','stopped'].includes(result.record?.phase);}
    }
    const handoff=(await chrome.storage.local.get(handoffKey(tabId)))[handoffKey(tabId)],uncertain=handoff&&['sending','awaiting-confirmation'].includes(handoff.stage);
    const receipt=statusReceipt(),reserved=await reserveChatNotification(url,tabId,blocked||uncertain?'error':'success',Date.now(),receipt,
      {revision:view.revision,startedAt:checkpoint.startedAt,receipt:view.status.receipt});
    if(!reserved)return {changed:continued}; // A continuation/new manual send won the generation race.
    await completionCheckpointFinish(tabId,checkpoint.startedAt,'complete',checkpoint.requestId);
    await appendJournal({kind:'completion.detached_user_reconciled',sourceUrl:url,requestId:checkpoint.requestId,
      operationId:requests[0].operationId||null,assistantId:reply.assistantId,proof:reply.proof,
      handoffUnconfirmed:Boolean(uncertain),goalContinued:continued},{id:tabId});
    await broadcastChatStatus(reserved.view);
    if(continued||goal&&!['completed','stopped','blocked','moved'].includes(goal.phase)&&!goalTerminal&&!uncertain)await completeChatNotification(reserved.ticket,false);
    else await emitBoth({tabId,title:(blocked||uncertain?'❌ ':'')+cleanSessionTitle((await chrome.tabs.get(tabId)).title),
      message:uncertain?'Ответ получен. Подтверждение исходного сообщения переноса недоступно; повторная отправка заблокирована.':truncateResponse(reply.response),
      isError:Boolean(blocked||uncertain),ticket:reserved.ticket,durationMs:null});
    return {changed:true};
  })().finally(()=>detachedReplyRecoveries.delete(tabId));
  detachedReplyRecoveries.set(tabId,task);return task;
}

// Re-read the exact already-finished answer while its terminal marker settles.
// A candidate is never interpreted as permission to request another answer.
async function reconcileGoalMarker(tabId,url) {
  const goal=await goalController.get(url),p=goal?.markerPending;
  if(!p||!['waiting','paused'].includes(goal.phase)||goal.operation||p.tabId!==tabId)return null;
  const pending=()=>({ok:true,pending:true,canRetry:true});
  const checkpoint=await completionCheckpointRead(tabId),view=await readChatStatus(url),request=await latestRequestReceipt(tabId);
  let n;try{n=await inspectBoundNativeTurn(tabId,url);}catch{return pending();}
  if(n?.reason==='bound-messages-missing'){
    await reconcileDetachedReply(tabId,url);
    return (await goalController.get(url))?.markerPending?pending():{ok:true,pending:false};
  }
  if(!n?.ok||n.isLatest!==true||n.isReadOnly!==false||n.generating!==false||n.hasError||
      n.turnStatus!=='complete'||!n.assistantCompleted||n.assistantPhase!=='final_answer'||n.userId!==p.userId||
      n.promptKey!==p.promptKey||n.promptKey+'|'+n.assistantKey!==p.completionKey||
      ChatGPTHandoffTitle.chatUrl((await chrome.tabs.get(tabId)).url)!==url)return pending();
  const currentGoal=await goalController.get(url),currentRequest=await latestRequestReceipt(tabId);
  if(currentGoal?.id!==goal.id||currentGoal.expectedPromptKey!==goal.expectedPromptKey||
      JSON.stringify(currentGoal.markerPending)!==JSON.stringify(p)||
      JSON.stringify(await completionCheckpointRead(tabId))!==JSON.stringify(checkpoint)||
      JSON.stringify(currentRequest)!==JSON.stringify(request)||
      ChatGPTHandoffTitle.chatUrl((await chrome.tabs.get(tabId)).url)!==url)return pending();
  // A queued-resume fence requires a fresh contiguous journal and receipt
  // check before completion. Reuse the waiting-goal verifier rather than
  // bypassing that durable fence when a terminal marker finishes rendering.
  const result=goal.queuedResumeFence?await reconcileWaitingGoalAnswer(tabId,url):
    await goalController.completion({url,tabId,completionKey:p.completionKey,promptKey:p.promptKey,userId:p.userId,
      response:n.goalResponse||'',rawExact:n.goalRawExact===true,nativeVerified:true,nativeMarkerPending:n.goalMarkerPending===true});
  if(!result)return pending();
  if(result.pendingMarker)return pending();
  if(!result.ok)return (await goalController.get(url))?.markerPending?pending():{ok:true,pending:false};
  if(result.ok&&['completed','blocked','stopped'].includes(result.record?.phase)&&view.status) {
    const receipt=statusReceipt(),error=result.record.phase!=='completed';
    const reserved=await reserveChatNotification(url,tabId,error?'error':'success',Date.now(),receipt,
      {kind:view.status.kind,revision:view.revision,startedAt:view.status.eventAt,receipt:view.status.receipt});
    if(reserved){
      if(checkpoint?.state==='active')await completionCheckpointFinish(tabId,checkpoint.startedAt,'complete',checkpoint.requestId);
      await appendJournal({kind:'goal.marker_reconciled',sourceUrl:url,goalId:goal.id,operationId:goal.id,
        promptKey:p.promptKey,completionKey:p.completionKey,phase:result.record.phase},{id:tabId});
      await broadcastChatStatus(reserved.view);void seeVisibleResult(url,receipt).catch(()=>{});
      await emitBoth({tabId,title:(error?'❌ ':'')+cleanSessionTitle((await chrome.tabs.get(tabId)).title),
        message:error&&result.record.phase==='stopped'?result.record.reason:n.goalResponse,isError:error,ticket:reserved.ticket,durationMs:null});
    }
  }
  return {ok:true,pending:false};
}

// Stable native identity is observation metadata; it never authorizes a send.
async function bindCompletionNativeIdentity(tabId,url,record) {
  const rootSource=record?.requestSourceUrl==='https://chatgpt.com/'&&!record.sourceBindingSequence&&
    typeof record.submittedUserId==='string'&&/^[a-z0-9-]{16,64}$/i.test(record.submittedUserId);
  if(!record||record.nativeUserId&&!rootSource||!(record.state==='active'||rootSource&&record.state==='complete')||record.url!==url||!record.promptKey||
      record.promptKey===record.baselineKey)return false;
  const ingress=rootSource?goalRecoveryProof([journalIngressSnapshot(tabId,url)],url):null;
  const receipt=rootSource?await latestRequestReceipt(tabId):null;
  if(rootSource&&receipt&&(receipt.requestId!==record.requestId||receipt.startedAt!==record.startedAt||
      ChatGPTGoalPolicy.canonical(receipt.url)&&ChatGPTGoalPolicy.canonical(receipt.url)!==url||
      receipt.submittedUserId&&receipt.submittedUserId!==record.submittedUserId))return false;
  const receiptSnapshot=JSON.stringify(receipt);
  const proofStillCurrent=()=>!rootSource||ingress()&&JSON.stringify(manualRequestReceiptsByTab.get(tabId)||null)===receiptSnapshot;
  const [checked]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:rootSource?[url,true]:[url]});
  const n=checked?.result;
  if(!n?.ok||n.isLatest!==true||n.isReadOnly!==false||n.promptKey!==record.promptKey||!n.userId||
      !Number.isFinite(n.lastUserSentAtMs)||Math.abs(n.lastUserSentAtMs-record.startedAt)>10000)return false;
  if(rootSource&&(n.url!==url||ChatGPTGoalPolicy.canonical(url)!==url||n.nativeUserRequestIdentity!==true||
      !(n.nativeConversationId===new URL(url).pathname.split('/').at(-1)||/^local-chatgpt:[a-z0-9-]+$/.test(n.nativeConversationId||''))||n.userId!==record.submittedUserId||
      !ChatGPTGoalPolicy.nativeTimeMatches(n.lastUserSentAtMs,record.startedAt)||n.userSentAtMs!==n.lastUserSentAtMs||
      record.nativeUserId&&(record.nativeUserId!==n.userId||record.nativeUserSentAtMs!==n.lastUserSentAtMs)||
      ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url||!proofStillCurrent()))return false;
  if(rootSource&&/^local-chatgpt:[a-z0-9-]+$/.test(n.nativeConversationId||'')) {
    // An alias is source observation only. Re-observe the same mounted raw-ID
    // user; it proves neither a historical request nor assistant completion.
    const [again]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true]});
    const fresh=again?.result;
    if(!fresh||['ok','url','isLatest','isReadOnly','promptKey','userId','lastUserSentAtMs','userSentAtMs',
      'nativeUserRequestIdentity','nativeConversationId'].some(field=>fresh[field]!==n[field])||!proofStillCurrent()||
      ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url)return false;
  }
  const bound=await completionCheckpointChange(tabId,async current=>{
    if(JSON.stringify(current)!==JSON.stringify(record)||!proofStillCurrent())return {value:false};
    const next={...current,nativeUserId:n.userId,nativeUserSentAtMs:n.lastUserSentAtMs};
    if(!rootSource)return {record:next,value:true};
    // The journal writer commits event + CP atomically while this queue stays
    // owned. Returning value only avoids overwriting its sourceBindingSequence.
    const result=await recordCanonicalRequestSource({tabId,url,expectedCheckpoint:current,nextCheckpoint:next,
      submittedUserId:current.submittedUserId,proofStillCurrent});
    return {value:result?.ok===true};
  }).catch(error=>{if(error?.code==='REQUEST_SOURCE_UNPROVEN')return false;throw error;});
  // Wake only after the CP queue has released; the coalesced pump rechecks all
  // existing wait/native/journal guards and grants no authority on this hint.
  if(bound&&rootSource)void pumpTaskWaits().catch(console.error);
  return bound;
}

// A ROOT checkpoint may have lost only its document route. Classify its
// captured request source without binding this chat's reply or Goal consent.
async function bindCompletionRequestSource(tabId,url,record) {
  if(record?.schema!==1||!['active','complete'].includes(record.state)||record.url!=='https://chatgpt.com/'||
      record.requestSourceUrl!=='https://chatgpt.com/'||record.sourceBindingSequence||
      typeof record.submittedUserId!=='string'||!/^[a-z0-9-]{16,64}$/i.test(record.submittedUserId)||
      !/^https:\/\/chatgpt\.com\/c\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(url))return false;
  const expiresAt=Date.now()+3000,ingress=goalRecoveryProof([journalIngressSnapshot(tabId,url)],url),
    receipt=await latestRequestReceipt(tabId),signature=JSON.stringify(receipt);
  if(receipt&&(receipt.requestId!==record.requestId||receipt.startedAt!==record.startedAt||
      ChatGPTGoalPolicy.canonical(receipt.url)&&ChatGPTGoalPolicy.canonical(receipt.url)!==url||
      receipt.submittedUserId&&receipt.submittedUserId!==record.submittedUserId))return false;
  const live=()=>Date.now()<=expiresAt&&ingress()&&JSON.stringify(manualRequestReceiptsByTab.get(tabId)||null)===signature;
  const inspect=async()=>(await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true]}))[0]?.result;
  const native=await inspect(),valid=n=>n?.ok===true&&n.url===url&&n.isLatest===true&&n.isReadOnly===false&&
    n.nativeUserRequestIdentity===true&&n.nativeConversationId===new URL(url).pathname.split('/').at(-1)&&
    n.userId===record.submittedUserId&&typeof n.promptKey==='string'&&n.promptKey.startsWith(new URL(url).pathname+'|')&&
    Number.isFinite(n.userSentAtMs)&&n.userSentAtMs===n.lastUserSentAtMs&&Math.abs(n.userSentAtMs-record.startedAt)<=10000;
  if(!valid(native)||!live())return false;
  const fresh=await inspect();
  if(!valid(fresh)||['userId','promptKey','userSentAtMs','nativeConversationId'].some(field=>fresh[field]!==native[field])||
      ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url||!live())return false;
  const bound=await completionCheckpointChange(tabId,async current=>{
    if(JSON.stringify(current)!==JSON.stringify(record)||!live())return {value:false};
    const result=await recordCanonicalRequestSource({tabId,url,expectedCheckpoint:current,nextCheckpoint:current,
      submittedUserId:record.submittedUserId,proofStillCurrent:live,sourceObservation:{promptKey:native.promptKey,userId:native.userId,
        nativeUserSentAtMs:native.userSentAtMs,nativeUserRequestIdentity:true,nativeConversationId:native.nativeConversationId}});
    return {value:result?.ok===true};
  }).catch(error=>{if(error?.code==='REQUEST_SOURCE_UNPROVEN')return false;throw error;});
  if(bound)void pumpTaskWaits().catch(console.error);
  return bound;
}

// Legacy checkpoints need an independently accepted sender payload before a
// reused numeric DOM key can be rebound to a different visual row number.
async function recoverCompletionSenderIdentity(tabId,url,record,native) {
  if(!record||!native?.ok||record.nativeUserId||native.promptKey!==record.baselineKey)return null;
  const j=await readJournal(),requests=j.events.filter(e=>e.kind==='request.started'&&e.tabId===tabId&&e.sourceUrl===url&&
    e.requestId===record.requestId&&e.eventAt===record.startedAt);
  if(!j.ok||j.storageError||requests.length!==1||!requests[0].operationId)return null;
  const request=requests[0],own=j.events.filter(e=>e.operationId===request.operationId&&e.tabId===tabId&&e.sourceUrl===url),
    sends=own.filter(e=>e.kind==='send.dispatched'),started=own.filter(e=>e.kind==='request.started');
  if(sends.length!==1||started.length!==1||typeof sends[0].text!=='string'||
      j.events.some(e=>e.kind==='request.started'&&(e.tabId===tabId||e.sourceUrl===url)&&e.sequence>request.sequence))return null;
  const [checked]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,
    args:[url,true,null,record.startedAt]});
  const n=checked?.result;
  if(!n?.ok||n.isLatest!==true||n.isReadOnly!==false||n.userId!==native.userId||n.promptKey!==native.promptKey||
      n.userText!==sends[0].text||!Number.isFinite(n.userSentAtMs)||n.userSentAtMs!==native.lastUserSentAtMs||
      JSON.stringify(await completionCheckpointRead(tabId))!==JSON.stringify(record)||(await chrome.tabs.get(tabId)).url!==url)return null;
  return {nativeUserId:n.userId,nativeUserSentAtMs:n.userSentAtMs};
}

// Notification-only recovery. A lost MV3 receipt must not suppress a proven
// terminal error, but this proof never releases any retry or unknown-send lock.
async function readRestartErrorReceipt(tabId,url,message) {
  if(!url||ChatGPTHandoffTitle.chatUrl(url)!==url||!message.requestId||typeof message.attemptId!=='string')return null;
  const checkpoint=await completionCheckpointRead(tabId),before=await readChatStatus(url);
  if(checkpoint?.state!=='active'||checkpoint.url!==url||!checkpoint.promptKey||
      checkpoint.requestId!==message.requestId||String(checkpoint.startedAt)!==message.attemptId||
      before.status?.kind!=='loading'||before.status.eventAt!==checkpoint.startedAt)return null;
  const native=await inspectBoundNativeTurn(tabId,url);
  if(!native?.ok||native.isLatest!==true||native.isReadOnly!==false||!(native.hasError===true||
        checkpoint.httpCompleted===true&&native.terminalEmptyResponse===true&&native.nativeConversationInactive===true)||
      native.generating!==false||native.turnStatus!=='complete'||!native.userId||native.promptKey!==checkpoint.promptKey||
      !Number.isFinite(native.lastUserSentAtMs)||Math.abs(native.lastUserSentAtMs-checkpoint.startedAt)>10000)return null;
  const current=await completionCheckpointRead(tabId),view=await readChatStatus(url);
  if(JSON.stringify(current)!==JSON.stringify(checkpoint)||view.revision!==before.revision||
      view.status?.kind!=='loading'||view.status.eventAt!==checkpoint.startedAt||
      ChatGPTHandoffTitle.chatUrl((await chrome.tabs.get(tabId)).url)!==url||await latestRequestReceipt(tabId))return null;
  return {url,startedAt:checkpoint.startedAt,requestId:checkpoint.requestId,receipt:view.status.receipt,
    notificationOnly:true};
}

async function reconcileGoalPromptBinding(tabId,url) {
  const goal=await goalController.get(url);
  if(goal?.phase!=='waiting'||goal.operation||goal.manualPending||goal.pauseRequested||goal.stopRequested)return {ok:false};
  const [checked]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true]});
  const native=checked?.result;
  if(!native?.ok||native.isLatest!==true||native.isReadOnly!==false||native.hasError||!native.userId||
      !native.promptKey||native.promptKey===goal.expectedPromptKey||!Number.isFinite(native.userSentAtMs))return {ok:false};
  const journal=await readJournal();
  if(!journal.ok||journal.storageError)return {ok:false};

  let operationId='',requestAt=0;
  // A manually submitted Goal (or verified follow-up) has a durable native
  // message ID and exact request receipt, but no goal.confirmed auto-send.
  const manual=[goal.manualSupplementBinding,goal.manualStart].find(value=>value?.requestId&&
    value.userId===native.userId&&value.userText===native.userText&&
    Number.isFinite(value.startedAt)&&Number.isFinite(value.userSentAtMs)&&
    (value.promptKey===goal.expectedPromptKey||
      goal.confirmedPromptBinding?.operationId==='manual:'+value.requestId&&
      goal.confirmedPromptBinding.userId===native.userId));
  if(manual) {
    // The server can replace a local timestamp when the same immutable
    // message ID is committed. Accept that shift only if the original
    // request and its earlier native identity were durably bound together.
    if(manual.userSentAtMs!==native.userSentAtMs) {
      const checkpoint=await completionCheckpointRead(tabId);
      if(checkpoint?.state!=='active'||checkpoint.url!==url||checkpoint.requestId!==manual.requestId||
          checkpoint.startedAt!==manual.startedAt||checkpoint.promptKey!==goal.expectedPromptKey||
          checkpoint.nativeUserId!==manual.userId||checkpoint.nativeUserSentAtMs!==manual.userSentAtMs)return {ok:false};
    }
    const requests=journal.events.filter(e=>e.kind==='request.started'&&!e.operationId&&e.tabId===tabId&&
      e.requestId===manual.requestId&&e.eventAt===manual.startedAt&&e.sourceUrl===(manual.sourceUrl||url));
    if(manual.tabId!==tabId||Math.abs(manual.startedAt-manual.userSentAtMs)>10000||requests.length!==1||
        journal.events.some(e=>e.kind==='request.started'&&(e.tabId===tabId||e.sourceUrl===url)&&
          e.sequence>requests[0].sequence)||ChatGPTHandoffTitle.chatUrl((await chrome.tabs.get(tabId)).url)!==url)return {ok:false};
    operationId='manual:'+manual.requestId;
    requestAt=manual.startedAt;
  } else {
    let confirmed=journal.events.filter(e=>e.sourceUrl===url&&e.goalId===goal.id&&e.kind==='goal.confirmed').at(-1);
    // A guarded retry can become the prompt Goal is waiting for. Its durable
    // request and bound checkpoint establish the old key across a DOM remount.
    if(!confirmed) {
      const bound=journal.events.filter(e=>e.kind==='completion.bound'&&e.tabId===tabId&&e.sourceUrl===url&&
        e.promptKey===goal.expectedPromptKey);
      if(bound.length===1) {
        const requests=journal.events.filter(e=>e.kind==='request.started'&&e.tabId===tabId&&e.sourceUrl===url&&
          e.operationId&&String(e.eventAt)===String(bound[0].attemptId));
        if(requests.length===1) {
          const retry=journal.events.filter(e=>e.kind==='retry.confirmed'&&e.tabId===tabId&&
            e.sourceUrl===url&&e.operationId===requests[0].operationId);
          if(retry.length===1)confirmed={...retry[0],promptKey:bound[0].promptKey};
        }
      }
    }
    if(!confirmed||confirmed.tabId!==tabId||confirmed.promptKey!==goal.expectedPromptKey&&
        (goal.confirmedPromptBinding?.operationId!==confirmed.operationId||goal.confirmedPromptBinding.userId!==native.userId))return {ok:false};
    const own=journal.events.filter(e=>e.operationId===confirmed.operationId&&e.tabId===tabId&&e.sourceUrl===url);
    const sends=own.filter(e=>e.kind==='send.dispatched'),requests=own.filter(e=>e.kind==='request.started');
    if(sends.length!==1||requests.length!==1||!requests[0].requestId||
        !Number.isFinite(requests[0].eventAt)||Math.abs(requests[0].eventAt-native.userSentAtMs)>10000||
        sends[0].text!==native.userText||
        journal.events.filter(e=>e.kind==='request.started'&&(e.tabId===tabId||e.sourceUrl===url)&&
          Number.isFinite(e.eventAt)&&Math.abs(e.eventAt-native.userSentAtMs)<=10000).length!==1||
        journal.events.some(e=>(e.tabId===tabId||e.sourceUrl===url)&&e.kind==='request.started'&&e.sequence>requests[0].sequence)||
        ChatGPTHandoffTitle.chatUrl((await chrome.tabs.get(tabId)).url)!==url)return {ok:false};
    operationId=confirmed.operationId;
    requestAt=requests[0].eventAt;
  }

  const result=await goalController.rebindPrompt({url,tabId,id:goal.id,oldPromptKey:goal.expectedPromptKey,
    promptKey:native.promptKey,userId:native.userId,operationId});
  if(!result.ok)return result;
  await completionCheckpointChange(tabId,current=>current?.url===url&&current.state==='active'&&
    current.promptKey===goal.expectedPromptKey&&current.startedAt===requestAt
      ?{record:{...current,promptKey:native.promptKey},value:true}:{value:false});
  const receipt=manualRequestReceiptsByTab.get(tabId);
  if(receipt?.url===url&&receipt.startedAt===requestAt&&receipt.recoveredPromptKey===goal.expectedPromptKey)
    manualRequestReceiptsByTab.set(tabId,{...receipt,recoveredPromptKey:native.promptKey});
  // Rebinding alone never authorizes a send; a completed native answer is
  // reconciled through the same guarded Goal coordinator as before.
  if(native.turnStatus==='complete'&&native.generating===false&&native.assistantCompleted===true&&
      native.assistantPhase==='final_answer'&&native.assistantKey)
    await goalController.completion({url,tabId,promptKey:native.promptKey,
      completionKey:native.promptKey+'|'+native.assistantKey,userId:native.userId,
      response:native.goalResponse||'',rawExact:native.goalRawExact===true,nativeMarkerPending:native.goalMarkerPending===true,nativeVerified:true});
  return {ok:true,promptKey:native.promptKey,userId:native.userId};
}

// A route-only key from a virtualized first turn is not itself an identity.
// This proof is read-only: it does not clear a retry fence or authorize a send.
function proveHandoffRetryIdentity({url,tabId,planned,native,checkpoint,handoff,journal}) {
  const events=journal?.events;
  if(!url||!planned||planned.promptKey!==new URL(url).pathname||!planned.requestId||
      !native?.ok||native.isLatest!==true||native.isReadOnly!==false||!native.hasError||
      native.generating!==false||!native.userId||!native.promptKey?.startsWith(new URL(url).pathname+'|')||
      !Number.isFinite(native.lastUserSentAtMs)||Math.abs(native.lastUserSentAtMs-Number(planned.attemptId))>10000||
      checkpoint?.state!=='active'||![url,'https://chatgpt.com/'].includes(checkpoint.url)||checkpoint.requestId!==planned.requestId||
      String(checkpoint.startedAt)!==planned.attemptId||!Number.isFinite(checkpoint.requestFailedAt)||
      handoff?.stage!=='sent'||handoff.targetUrl!==url||handoff.acceptance?.messageId!==native.userId||
      handoff.acceptance?.targetUrl!==url||!handoff.id||journal?.ok!==true||journal.storageError||
      !Array.isArray(events)||events.length!==journal.meta?.sequence||
      events.some((e,i)=>e.sequence!==i+1))return false;
  const requests=events.filter(e=>e.kind==='request.started'&&e.tabId===tabId&&e.requestId===planned.requestId&&e.operationId===handoff.id);
  const sends=events.filter(e=>e.kind==='send.dispatched'&&e.tabId===tabId&&e.operationId===handoff.id);
  return requests.length===1&&sends.length===1&&Number(requests[0].eventAt)===Number(planned.attemptId)&&
    typeof native.userText==='string'&&native.userText!==''&&sends[0].text===native.userText&&
    !events.some(e=>e.kind==='request.started'&&(e.tabId===tabId||e.sourceUrl===url)&&e.sequence>requests[0].sequence);
}

// A previously refused route-only attempt may be rebound only to the exact
// observed manual request. This grants no send: the retry coordinator still
// needs a fresh reservation, and the journal checks the snapshot atomically.
function proveLegacyNoClickRoute({url,tabId,planned,native,checkpoint,receipt,journal,state,delivery,goal}) {
  const events=journal?.events,sequence=journal?.meta?.sequence,path=new URL(url).pathname;
  if(!planned||planned.promptKey!==path||!planned.requestId||!native?.ok||native.isLatest!==true||
      native.isReadOnly!==false||native.generating!==false||native.hasError!==true||!native.userId||
      !native.promptKey?.startsWith(path+'|')||delivery?.action!=='retry'||
      !Number.isFinite(delivery.deliveryUserSentAtMs)||delivery.deliveryUserSentAtMs!==native.lastUserSentAtMs||
      !receipt?.requestId||receipt.requestId!==planned.requestId||String(receipt.startedAt)!==planned.attemptId||
      receipt.submittedUserId!==native.userId||![url,''].includes(receipt.url)||(receipt.tabId!==undefined&&receipt.tabId!==tabId)||
      checkpoint?.state!=='active'||checkpoint.url!==url||checkpoint.requestId!==planned.requestId||
      checkpoint.startedAt!==receipt.startedAt||checkpoint.promptKey!==native.promptKey||
      !Number.isFinite(checkpoint.requestFailedAt)||!state?.blocked||state.terminal||
      state.blockedAttemptId!==planned.attemptId||![path,native.promptKey].includes(state.lastPromptKey)||
      journal?.ok!==true||journal.storageError||!Number.isSafeInteger(sequence)||!Array.isArray(events))return null;
  const root=receipt.url!==url;
  const started=events.filter(e=>e.kind==='request.started'&&e.tabId===tabId&&e.sourceUrl===(root?'https://chatgpt.com/':url)&&
    e.requestId===receipt.requestId&&e.eventAt===receipt.startedAt&&!e.operationId);
  if(started.length!==1||!Number.isSafeInteger(started[0].sequence))return null;
  const suffix=events.filter(e=>e.sequence>=started[0].sequence);
  if(suffix.length!==sequence-started[0].sequence+1||suffix.some((e,i)=>e.sequence!==started[0].sequence+i)||
      suffix.some(e=>e.kind==='request.started'&&(e.tabId===tabId||e.sourceUrl===url)&&e.sequence>started[0].sequence))return null;
  const failures=suffix.filter(e=>e.kind==='request.failed'&&e.tabId===tabId&&e.requestId===receipt.requestId&&
    e.eventAt===checkpoint.requestFailedAt);
  if(failures.length!==1||failures[0].sequence<=started[0].sequence)return null;
  if(root) {
    const own=suffix.filter(e=>e.kind==='goal.manual_started'&&e.tabId===tabId&&e.sourceUrl===url&&
      e.requestId===receipt.requestId&&e.startedAt===receipt.startedAt&&e.goalId===goal?.id&&
      e.userId===native.userId&&e.promptKey===native.promptKey&&e.composerSourceUrl==='https://chatgpt.com/');
    const allocated=suffix.filter(e=>e.kind==='completion.url_allocated'&&e.tabId===tabId&&e.sourceUrl===url&&
      e.requestId===receipt.requestId&&e.promptKey===native.promptKey&&e.attemptId===planned.attemptId);
    const initial=goal?.manualStart;
    if(!goal?.id||goal.expectedPromptKey!==native.promptKey||own.length!==1||allocated.length!==1||
        initial?.tabId!==tabId||initial.sourceUrl!=='https://chatgpt.com/'||initial.url!==url||
        initial.requestId!==receipt.requestId||initial.startedAt!==receipt.startedAt||initial.promptKey!==native.promptKey||
        initial.userId!==native.userId||own[0].sequence<=started[0].sequence||allocated[0].sequence<=started[0].sequence||
        failures[0].sequence<=started[0].sequence)return null;
  }
  return {expectedSequence:sequence,oldPromptKey:state.lastPromptKey,newPromptKey:native.promptKey};
}

// A late native message can prove an earlier retry was sent even after its
// UI confirmation timed out. This is observation only until all request,
// terminal-error, stream and user-stop fences agree.
function retryConfirmationUnproven(state) {
  return state?.reasonCode==='RETRY_CONFIRMATION_UNPROVEN'||!state?.reasonCode&&
    state?.reason==='Автопродолжение остановлено: Не удалось подтвердить отправку';
}
function proveLateRetry({url,tabId,state,goal,journal,native,error,checkpoint,receipt,stream,empty,runtime}) {
  const all=journal?.events,meta=journal?.meta;
  if(!url||!state?.blocked||state.terminal||state.remainingRetries===0||
      !retryConfirmationUnproven(state)||
      !Array.isArray(all)||!journal.ok||journal.storageError||all.length!==meta?.sequence||
      all.some((e,i)=>e.sequence!==i+1)||meta.active?.[tabId]||meta.retryPreparingByChat?.[url]||
      meta.retryDraftByChat?.[url]||meta.handoffSourceClaims?.[url]||
      !native?.ok||native.isLatest!==true||native.isReadOnly!==false||native.generating!==false||
      native.turnStatus!=='complete'||native.hasError!==true||!native.userId||!native.promptKey||
      !Number.isFinite(native.userSentAtMs)||error?.action!=='retry'||error.deliveryUserSentAtMs!==native.userSentAtMs||
      stream?.ok!==true||empty?.ok!==true||!receipt?.requestId||!receipt.operationId||
      !Number.isFinite(receipt.startedAt)||state.blockedAttemptId!==String(receipt.startedAt)||
      state.lastPromptKey!==native.promptKey||runtime?.attemptId!==String(receipt.startedAt)||runtime?.requestId!==receipt.requestId||
      checkpoint?.state!=='active'||checkpoint.url!==url||checkpoint.requestId!==receipt.requestId||
      checkpoint.startedAt!==receipt.startedAt||checkpoint.httpCompleted!==true||
      checkpoint.promptKey&&checkpoint.promptKey!==native.promptKey||
      receipt.submittedUserId&&receipt.submittedUserId!==native.userId)return null;
  if(goal&&(goal.operation||goal.manualPending||goal.manualOverride||goal.stopRequested||goal.pauseRequested||
      Date.now()>=goal.deadlineAt||!(goal.phase==='blocked'&&goal.reason==='Восстановление запроса завершилось ошибкой'||
      goal.phase==='waiting'&&goal.expectedPromptKey===native.promptKey)))return null;
  const own=all.filter(e=>e.tabId===tabId&&e.sourceUrl===url&&e.operationId===receipt.operationId);
  const one=kind=>{const x=own.filter(e=>e.kind===kind);return x.length===1?x[0]:null;};
  const planned=one('retry.planned'),authorized=one('send.authorized'),dispatched=one('send.dispatched'),
    clicked=one('retry.clicked'),started=one('request.started'),completed=one('request.completed'),
    failed=one('retry.failed'),finished=one('retry.finished');
  const claims=Object.values(meta.retrySendClaims||{}).filter(c=>c.operationId===receipt.operationId&&
    c.tabId===tabId&&c.sourceUrl===url&&c.phase==='consumed');
  if(!planned||!authorized||!dispatched||!clicked||!started||!completed||!failed||!finished||claims.length!==1||
      !(planned.sequence<authorized.sequence&&authorized.sequence<dispatched.sequence&&authorized.sequence<started.sequence&&
        dispatched.sequence<failed.sequence&&started.sequence<completed.sequence&&completed.sequence<failed.sequence&&failed.sequence<finished.sequence)||
      started.requestId!==receipt.requestId||started.eventAt!==receipt.startedAt||completed.requestId!==receipt.requestId||
      completed.statusCode!==200||failed.clicked!==true||failed.confirmed!==false||
      !(failed.errorCode==='RETRY_CONFIRMATION_UNPROVEN'||!failed.errorCode&&failed.error==='Не удалось подтвердить отправку')||
      finished.clicked!==true||finished.confirmed!==false||!planned.retryUserId||planned.retryUserId===native.userId||
      claims[0].retryUserId!==planned.retryUserId||typeof dispatched.text!=='string'||dispatched.text!==native.userText||
      !Number.isFinite(dispatched.recordedAt)||Math.abs(native.userSentAtMs-dispatched.recordedAt)>10000||
      all.some(e=>e.kind==='request.started'&&(e.tabId===tabId||e.sourceUrl===url)&&e.sequence>started.sequence))return null;
  return {operationId:receipt.operationId,requestId:receipt.requestId,attemptId:String(receipt.startedAt),promptKey:native.promptKey};
}
const lateRetryRecoveries=new Map();
async function recoverLateRetry(tabId,url) {
  if(lateRetryRecoveries.has(url))return lateRetryRecoveries.get(url);
  const work=(async()=>{
    const state=await readRetryState(url);
    if(!state?.blocked||state.terminal||state.remainingRetries===0||!retryConfirmationUnproven(state))return state;
    const tab=await chrome.tabs.get(tabId);if(tab.url!==url||tab.status!=='complete')return state;
    const probe=async()=>{
      const [n]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true]});
      const [e]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectChatError,args:[0,false]});
      const [c]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:controlChatComposer,args:[{action:'inspect-empty-retry',text:'',url}]});
      const [r]=await chrome.scripting.executeScript({target:{tabId},world:'ISOLATED',func:()=>({attemptId:globalThis.__chatgptNotifierAttemptId||'',requestId:globalThis.__chatgptNotifierRequestId||null})});
      return {native:n?.result,error:e?.result,empty:c?.result,runtime:r?.result};
    };
    const [s]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectObservedStreamStatus,args:[url]});
    const snapshot=async()=>({...await probe(),url,tabId,state:await readRetryState(url),goal:await goalController.get(url),
      journal:await readJournal(),checkpoint:await completionCheckpointRead(tabId),receipt:await latestRequestReceipt(tabId),stream:s?.result});
    const first=await snapshot(),proof=proveLateRetry(first);if(!proof)return state;
    const fresh=await snapshot(),again=proveLateRetry(fresh);
    if(!again||JSON.stringify(proof)!==JSON.stringify(again)||JSON.stringify(first.goal)!==JSON.stringify(fresh.goal)||
        (await chrome.tabs.get(tabId)).url!==url)return state;
    if(fresh.goal) {
      // The legacy late-retry proof does not replace an immutable restored
      // request fence. Keep that Goal fenced until a fully proved callback.
      if(fresh.goal.queuedResumeFence)return state;
      await goalController.retry({url,tabId,kind:'retry.confirmed',promptKey:proof.promptKey,attemptId:proof.attemptId});
      const goal=await goalController.get(url);
      if(goal?.phase!=='waiting'||goal.expectedPromptKey!==proof.promptKey||goal.stopRequested||goal.pauseRequested||goal.manualPending||goal.operation)return state;
    }
    for(let attempt=0;attempt<3;attempt++) {
      const current=await snapshot(),verified=proveLateRetry(current);
      if(!verified||JSON.stringify(proof)!==JSON.stringify(verified)||(await chrome.tabs.get(tabId)).url!==url)return state;
      try {
        await appendJournal({kind:'retry.late_recovered',sourceUrl:url,...proof,expectedSequence:current.journal.meta.sequence},tab);
        return readRetryState(url);
      } catch(error) {if(error?.code!=='RETRY_LATE_RACE')throw error;}
    }
    return state;
  })();
  lateRetryRecoveries.set(url,work);
  try{return await work;}finally{if(lateRetryRecoveries.get(url)===work)lateRetryRecoveries.delete(url);}
}

// A native final answer can prove delivery after the retry confirmation UI
// timed out, even when the transport itself ended in ERR_ABORTED. Restore only
// the saved draft; the consumed send stays fenced and is never re-sent.
async function restoreAcceptedRetryDraft(tabId,url) {
  if(journalFailure)return false;
  const draft=await readRetryDraft(url);
  if(!draft||draft.phase!=='unknown'||draft.claimedAt||!draft.replacementProven||
      typeof draft.retryText!=='string'||!draft.retryText||typeof draft.draft!=='string'||!draft.draft)return false;
  const meta=(await chrome.storage.local.get(JOURNAL_META))[JOURNAL_META],prep=meta?.retryPreparingByChat?.[url];
  const claim=meta?.retrySendClaims?.[prep?.claimKey],start=prep?.plannedSequence;
  if(prep?.operationId!==draft.operationId||prep.tabId!==tabId||claim?.operationId!==draft.operationId||
      claim.tabId!==tabId||claim.sourceUrl!==url||claim.phase!=='consumed'||!meta.retryConsumedOperations?.[draft.operationId]||
      meta.active?.[tabId]||!Number.isSafeInteger(start)||start<1||!Number.isSafeInteger(meta.sequence)||
      meta.sequence<start||meta.sequence-start>1000)return false;
  const events=[];
  for(let first=start;first<=meta.sequence;first+=RETRY_MIGRATION_BATCH_SIZE) {
    const keys=Array.from({length:Math.min(RETRY_MIGRATION_BATCH_SIZE,meta.sequence-first+1)},(_,i)=>
      `${JOURNAL_PREFIX}${String(first+i).padStart(12,'0')}`);
    const rows=await chrome.storage.local.get(keys);
    for(let i=0;i<keys.length;i++) {
      const row=rows[keys[i]];
      if(!row||row.sequence!==first+i||row.previousWriteError)return false;
      events.push(row);
    }
  }
  // An initially root-bound request from another tab is unrelated only when
  // its own durable allocation unambiguously identifies a different chat.
  // Repeated allocation observations are allowed solely when identical.
  function allocatedElsewhere(row) {
    if(row.tabId===tabId||!Number.isInteger(row.tabId)||row.sourceUrl!=='https://chatgpt.com/'||
        row.observedTabUrl!=='https://chatgpt.com/'||typeof row.requestId!=='string'||!row.requestId||
        !Number.isFinite(row.eventAt))return false;
    const starts=events.filter(e=>e.kind==='request.started'&&e.tabId===row.tabId&&e.requestId===row.requestId);
    if(starts.length!==1||starts[0].sequence!==row.sequence)return false;
    const next=events.find(e=>e.kind==='request.started'&&e.tabId===row.tabId&&e.sequence>row.sequence);
    const allocations=events.filter(e=>e.kind==='completion.url_allocated'&&e.tabId===row.tabId&&
      e.sequence>row.sequence&&(!next||e.sequence<next.sequence));
    if(!allocations.length||allocations.some(e=>e.requestId!==row.requestId))return false;
    let identity=null;
    for(const item of allocations) {
      const observed=retryDraftUrl(item.observedTabUrl),explicit=retryDraftUrl(item.targetUrl),target=observed||explicit;
      if(item.attemptId!==String(row.eventAt)||!target||target===url||observed&&explicit&&observed!==explicit||
          item.sourceUrl!=='https://chatgpt.com/'&&retryDraftUrl(item.sourceUrl)!==target||
          item.targetUrl&&!explicit||typeof item.promptKey!=='string'||
          !item.promptKey.startsWith(new URL(target).pathname+'|')||item.promptKey===new URL(target).pathname+'|')return false;
      const key=JSON.stringify([item.tabId,item.requestId,item.attemptId,target,item.promptKey]);
      if(identity&&identity!==key)return false;
      identity=key;
      if(events.some(e=>e.kind==='request.started'&&e.tabId===row.tabId&&
          e.sequence>row.sequence&&e.sequence<item.sequence))return false;
    }
    return true;
  }
  const own=events.filter(e=>e.operationId===draft.operationId&&e.tabId===tabId&&e.sourceUrl===url);
  const one=kind=>{const found=own.filter(e=>e.kind===kind);return found.length===1?found[0]:null;};
  const planned=one('retry.planned'),saved=own.find(e=>e.kind==='draft.saved'&&e.sequence===draft.savedSequence),
    replaced=one('draft.replaced'),grant=one('send.authorized'),sent=one('send.dispatched'),clicked=one('retry.clicked'),
    request=one('request.started'),failed=one('retry.failed'),finished=one('retry.finished');
  if(!planned||planned.sequence!==start||!saved||saved.draft!==draft.draft||saved.text!==draft.retryText||
      own.some(e=>e.kind==='draft.saved'&&e.sequence>saved.sequence)||!replaced||!grant||!sent||!clicked||
      !request||!failed||!finished||!request.requestId||!Number.isFinite(request.eventAt)||
      !(planned.sequence<saved.sequence&&saved.sequence<replaced.sequence&&replaced.sequence<grant.sequence&&
        grant.sequence<sent.sequence&&grant.sequence<request.sequence&&sent.sequence<clicked.sequence&&
        clicked.sequence<failed.sequence&&failed.sequence<finished.sequence)||
      sent.text!==draft.retryText||failed.clicked!==true||failed.confirmed!==false||
      failed.errorCode!=='RETRY_CONFIRMATION_UNPROVEN'||finished.clicked!==true||finished.confirmed!==false||
      events.some(e=>e.kind==='request.started'&&e.sequence>request.sequence&&
        (e.tabId===tabId||retryDraftUrl(e.sourceUrl)===url||retryDraftUrl(e.observedTabUrl)===url||
          !retryDraftUrl(e.sourceUrl)&&!retryDraftUrl(e.observedTabUrl)&&!allocatedElsewhere(e))))return false;
  const receipt=await latestRequestReceipt(tabId);
  if(receipt&&(receipt.operationId!==draft.operationId||receipt.requestId!==request.requestId||
      receipt.startedAt!==request.eventAt||![url,''].includes(receipt.url)||typeof receipt.submittedUserId!=='string'||!receipt.submittedUserId))return false;
  const checkpoint=receipt?null:await completionCheckpointRead(tabId);
  const goal=receipt?null:(await chrome.storage.local.get('chatgpt-goal:'+url))['chatgpt-goal:'+url];
  let confirmation=null;
  if(!receipt) {
    const bound=events.filter(e=>e.kind==='completion.bound'&&e.tabId===tabId&&e.sourceUrl===url&&
      e.startedAt===request.eventAt&&e.promptKey===checkpoint?.promptKey);
    const confirmed=events.filter(e=>e.kind==='completion.confirmed'&&e.tabId===tabId&&e.sourceUrl===url&&
      e.startedAt===request.eventAt&&e.promptKey===checkpoint?.promptKey&&e.proof==='native-final');
    if(checkpoint?.state!=='complete'||checkpoint.url!==url||checkpoint.requestId!==request.requestId||
        checkpoint.startedAt!==request.eventAt||typeof checkpoint.nativeUserId!=='string'||!checkpoint.nativeUserId||
        !Number.isFinite(checkpoint.nativeUserSentAtMs)||typeof checkpoint.promptKey!=='string'||!checkpoint.promptKey||
        goal&&(goal.stopRequested||goal.pauseRequested||['stopped','paused'].includes(goal.phase))||
        bound.length!==1||confirmed.length!==1||!(request.sequence<bound[0].sequence&&bound[0].sequence<confirmed[0].sequence)||
        events.some(e=>e.sequence>request.sequence&&(e.tabId===tabId||retryDraftUrl(e.sourceUrl)===url||retryDraftUrl(e.observedTabUrl)===url)&&
          ['goal.stopped','goal.stop_requested','goal.paused','retry.manual_reset'].includes(e.kind)))return false;
    confirmation=confirmed[0];
  }
  const [checked]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true]});
  const native=checked?.result;
  if(!native?.ok||native.isLatest!==true||native.isReadOnly!==false||native.hasError!==false||native.generating!==false||
      native.turnStatus!=='complete'||native.assistantCompleted!==true||native.assistantPhase!=='final_answer'||!native.assistantId||
      native.userId!==(receipt?receipt.submittedUserId:checkpoint.nativeUserId)||
      !receipt&&(native.promptKey!==checkpoint.promptKey||native.userSentAtMs!==checkpoint.nativeUserSentAtMs||native.assistantKey!==confirmation.assistantKey)||
      native.userText!==draft.retryText&&native.userVisibleText!==draft.retryText)return false;
  const tab=await chrome.tabs.get(tabId);if(retryDraftUrl(tab.url)!==url)return false;
  const [editor]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:controlChatComposer,
    args:[{action:'inspect-plain-retry-draft',url:tab.url,text:''}]});
  if(editor?.result?.ok!==true||editor.result.matches!==true||JSON.stringify(await latestRequestReceipt(tabId))!==JSON.stringify(receipt)||
      JSON.stringify(await readRetryDraft(url))!==JSON.stringify(draft))return false;
  const [fresh]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true]});
  if(journalFailure||JSON.stringify(fresh?.result)!==JSON.stringify(native)||JSON.stringify(await latestRequestReceipt(tabId))!==JSON.stringify(receipt)||
      !receipt&&(JSON.stringify(await completionCheckpointRead(tabId))!==JSON.stringify(checkpoint)||
        JSON.stringify((await chrome.storage.local.get('chatgpt-goal:'+url))['chatgpt-goal:'+url])!==JSON.stringify(goal))||
      retryDraftUrl((await chrome.tabs.get(tabId)).url)!==url)return false;
  try {
    await appendJournal({kind:'draft.restore_intent',sourceUrl:url,operationId:draft.operationId,
      savedSequence:draft.savedSequence,allowUnknown:true,originalTabId:tabId,expectedSequence:meta.sequence},tab);
  } catch{return false;}
  const [result]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:controlChatComposer,
    args:[{action:'restore-unknown-retry-draft',url:tab.url,draft:draft.draft,retryText:draft.retryText}]});
  if(result?.result?.ok!==true)return false;
  await appendJournal({kind:'draft.restored',sourceUrl:url,operationId:draft.operationId,draftChars:draft.draft.length,unknownOutcome:true},tab);
  return true;
}

const retryReadinessRecoveries=new Map();
// Restore only the editor, never an uncertain send. The durable consumed
// retry and preparation claims remain in place until independent evidence
// resolves that send. A failed or interrupted restoration is never replayed.
async function restoreUnknownRetryDraft(tabId,url) {
  const draft=await readRetryDraft(url);
  if(!draft||draft.phase!=='unknown'||draft.claimedAt||!draft.replacementProven||typeof draft.retryText!=='string'||!draft.retryText)return false;
  const journal=await readJournal(),meta=journal?.meta;
  if(!journal?.ok||journal.storageError||!meta||journal.events.length!==meta.sequence||
      journal.events.some((e,i)=>e.sequence!==i+1)||meta.active?.[tabId])return false;
  const preparation=meta.retryPreparingByChat?.[url],claim=meta.retrySendClaims?.[preparation?.claimKey];
  const ownerTabId=preparation?.tabId;
  if(preparation?.operationId!==draft.operationId||!Number.isInteger(ownerTabId)||claim?.operationId!==draft.operationId||claim.tabId!==ownerTabId||
      claim.phase!=='consumed'||!meta.retryConsumedOperations?.[draft.operationId])return false;
  if(ownerTabId!==tabId){const tabs=await chrome.tabs.query({});if(!Array.isArray(tabs)||tabs.some(t=>t.id===ownerTabId))return false;}
  const own=journal.events.filter(e=>e.sourceUrl===url&&e.tabId===ownerTabId&&e.operationId===draft.operationId);
  const one=kind=>{const found=own.filter(e=>e.kind===kind);return found.length===1?found[0]:null;};
  const saved=one('draft.saved'),replaced=one('draft.replaced'),authorized=one('send.authorized'),
    dispatched=one('send.dispatched'),clicked=one('retry.clicked'),failed=one('retry.failed'),finished=one('retry.finished');
  if(!saved||!replaced||!authorized||!dispatched||!clicked||!failed||!finished||saved.sequence!==draft.savedSequence||
      !(saved.sequence<replaced.sequence&&replaced.sequence<authorized.sequence&&authorized.sequence<dispatched.sequence&&
        dispatched.sequence<clicked.sequence&&clicked.sequence<failed.sequence&&failed.sequence<finished.sequence)||
      failed.clicked!==true||failed.confirmed!==false||failed.errorCode!=='RETRY_CONFIRMATION_UNPROVEN'||
      finished.clicked!==true||finished.confirmed!==false||dispatched.text!==draft.retryText||
      journal.events.some(e=>e.sourceUrl===url&&e.kind==='request.started'&&e.sequence>dispatched.sequence))return false;
  const tab=await chrome.tabs.get(tabId);
  if(retryDraftUrl(tab.url)!==url)return false;
  const [editor]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:controlChatComposer,
    args:[{action:'inspect-plain-retry-draft',url:tab.url,text:''}]});
  if(editor?.result?.ok!==true||editor.result.matches!==true)return false;
  try {
    await appendJournal({kind:'draft.restore_intent',sourceUrl:url,operationId:draft.operationId,
      savedSequence:draft.savedSequence,allowUnknown:true,originalTabId:ownerTabId,expectedSequence:meta.sequence},tab);
  } catch{return false;}
  const [result]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:controlChatComposer,
    args:[{action:'restore-unknown-retry-draft',url:tab.url,draft:draft.draft,retryText:draft.retryText}]});
  if(result?.result?.ok!==true)return false;
  await appendJournal({kind:'draft.restored',sourceUrl:url,operationId:draft.operationId,draftChars:draft.draft.length,unknownOutcome:true},tab);
  return true;
}
// Re-arm only a positively unclicked retry against the same failed native
// reasoning turn. This records permission to observe again; the ordinary
// retry coordinator still owns the next draft backup and the only send.
async function prepareConfirmedGoalRetryEvent(event,tabId,url) {
  const ingress=journalIngressSnapshot(tabId,url);
  if(await latestRequestReceipt(tabId))return null;
  const checkpoint=await completionCheckpointRead(tabId),goal=await goalController.get(url),observedAt=Date.now();
  const live=()=>Date.now()-observedAt<=3000&&ingress&&goalRecoveryProof([ingress],url)();
  const probe=async()=>{
    const [turn]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true]});
    const [error]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectChatError,args:[0,false]});
    return {turn:turn?.result,error:error?.result};
  };
  const native=await probe(),n=native.turn;
  if(!n?.ok||n.isLatest!==true||n.isReadOnly!==false||n.nativeUserRequestIdentity!==true||n.hasError!==true||
      n.promptKey!==event.promptKey||n.userSentAtMs!==n.lastUserSentAtMs||native.error?.action!=='retry'||
      native.error.deliveryUserSentAtMs!==n.userSentAtMs||!live())return null;
  const proof={kind:'confirmed-goal',goalId:goal?.id,priorOperationId:goal?.lastConfirmedOperation?.id,
    requestId:event.requestId,startedAt:checkpoint?.startedAt,requestSequence:checkpoint?.requestSequence,
    promptKey:n.promptKey,userId:n.userId,userText:n.userText,userSentAtMs:n.userSentAtMs,
    nativeConversationId:n.nativeConversationId,checkpoint,observedAt,
    ...(event.kind==='retry.cancelled_recovered'?{cancelledOperationId:event.operationId}:{})};
  if(!await proveConfirmedGoalRetry(url,tabId,proof,event))return null;
  const fresh=await probe();
  if(['userId','promptKey','userText','userSentAtMs','lastUserSentAtMs','nativeConversationId','nativeUserRequestIdentity','hasError','isLatest','isReadOnly']
      .some(field=>fresh.turn?.[field]!==n[field])||fresh.turn?.ok!==true||fresh.error?.action!=='retry'||
      fresh.error.deliveryUserSentAtMs!==n.userSentAtMs||!live()||await latestRequestReceipt(tabId)||
      JSON.stringify(await completionCheckpointRead(tabId))!==JSON.stringify(checkpoint)||
      JSON.stringify(await goalController.get(url))!==JSON.stringify(goal)||ChatGPTHandoffTitle.chatUrl((await chrome.tabs.get(tabId)).url)!==url)return null;
  return {...event,retryUserId:n.userId,legacyRetryProof:proof};
}

async function recoverCancelledReasoningRetry(tabId,url,recheck=0) {
  const state=await readRetryState(url);
  if(!state||state.blocked||state.terminal||state.remainingRetries===0||
      state.preparationRecovered||(state.cancelledRecoveries||0)>=2||!state.lastAttemptId||!state.lastPromptKey)return state;
  const checkpoint=await completionCheckpointRead(tabId),goal=await goalController.get(url);
  if(checkpoint?.state==='active'&&checkpoint.url===url&&checkpoint.promptKey===state.lastPromptKey&&
      String(checkpoint.startedAt)===state.lastAttemptId&&goal?.lastConfirmedOperation?.tabId===tabId) {
    let bounded;try {bounded=await ChatGPTGoalRecoveryJournal.read(chrome.storage.local,
      {url,tabIds:[tabId],goalId:goal.id,operationId:goal.lastConfirmedOperation.id});}catch{}
    const duplicates=bounded?.events.filter(e=>e.kind==='retry.duplicate_suppressed'&&e.tabId===tabId&&e.sourceUrl===url&&
      e.requestId===checkpoint.requestId&&String(e.attemptId)===state.lastAttemptId);
    const duplicate=duplicates?.at(-1);
    if(typeof duplicate?.operationId==='string'&&duplicate.operationId) {
      const binding={kind:'retry.cancelled_recovered',operationId:duplicate.operationId,sourceUrl:url,
        requestId:checkpoint.requestId,attemptId:state.lastAttemptId,promptKey:state.lastPromptKey,expectedSequence:bounded.head};
      const prepared=await prepareConfirmedGoalRetryEvent(binding,tabId,url);
      if(prepared) {
        try {await appendJournal(prepared,await chrome.tabs.get(tabId));return readRetryState(url);}
        catch(error) {if(!error?.journalPolicy)throw error;}
      }
    }
  }
  const journal=await readJournal();
  if(!journal.ok||journal.storageError||!journal.meta||journal.events.length!==journal.meta.sequence||
      journal.events.some((e,i)=>e.sequence!==i+1))return state;
  const relevant=journal.events.filter(e=>e.sourceUrl===url),planned=relevant.filter(e=>e.kind==='retry.planned'&&
    e.tabId===tabId&&e.attemptId===state.lastAttemptId&&e.promptKey===state.lastPromptKey).at(-1);
  if(!planned?.operationId||!planned.requestId||!planned.retryUserId)return state;
  const own=relevant.filter(e=>e.operationId===planned.operationId&&e.tabId===tabId),one=kind=>{
    const matches=own.filter(e=>e.kind===kind);return matches.length===1?matches[0]:null;
  };
  const cancelled=one('retry.cancelled'),finished=one('retry.finished'),saved=one('draft.saved'),restored=one('draft.restored');
  if(!cancelled||!finished||finished.clicked!==false||finished.confirmed!==false||
      cancelled.sequence>=finished.sequence||own.some(e=>['send.authorized','send.dispatched','retry.clicked','retry.confirmed'].includes(e.kind))||
      Boolean(saved)!==Boolean(restored)||saved&&(!(saved.sequence<restored.sequence&&restored.sequence<finished.sequence)||typeof saved.draft!=='string')||
      relevant.some(e=>e.kind==='request.started'&&e.sequence>planned.sequence))return state;
  const request=relevant.filter(e=>e.kind==='request.started'&&e.tabId===tabId&&e.requestId===planned.requestId&&String(e.eventAt)===planned.attemptId);
  const failed=relevant.filter(e=>e.kind==='request.failed'&&e.tabId===tabId&&e.requestId===planned.requestId);
  if(request.length!==1||failed.length!==1||request[0].sequence>=failed[0].sequence||failed[0].sequence>=planned.sequence)return state;
  const tab=await chrome.tabs.get(tabId),native=await inspectBoundNativeTurn(tabId,url);
  if(tab.url!==url||tab.status!=='complete'||checkpoint?.state!=='active'||checkpoint.url!==url||
      checkpoint.promptKey!==planned.promptKey||checkpoint.requestId!==planned.requestId||
      String(checkpoint.startedAt)!==planned.attemptId||checkpoint.requestFailedAt!==failed[0].eventAt||
      goal&&(goal.stopRequested||goal.pauseRequested||goal.manualPending||goal.manualOverride||goal.operation||
        !['waiting','recovering'].includes(goal.phase)||Date.now()>=goal.deadlineAt)||
      !native?.ok||native.isLatest!==true||native.isReadOnly!==false||native.reasoningFailed!==true||native.generating!==false||
      native.promptKey!==planned.promptKey||native.userId!==planned.retryUserId||
      !Number.isFinite(native.lastUserSentAtMs)||Math.abs(native.lastUserSentAtMs-checkpoint.startedAt)>10000)return state;
  const [editor]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:controlChatComposer,
    args:[{action:'inspect-plain-retry-draft',text:saved?.draft||'',url}]});
  // The restored draft may have been edited since the cancellation. The
  // normal retry coordinator snapshots its current plain text again before
  // touching the composer; do not replace it with an older backup here.
  if(!editor?.result?.ok)return state;
  if(JSON.stringify(await completionCheckpointRead(tabId))!==JSON.stringify(checkpoint)||
      JSON.stringify(await goalController.get(url))!==JSON.stringify(goal)||(await chrome.tabs.get(tabId)).url!==url)return state;
  try {
    await appendJournal({kind:'retry.cancelled_recovered',operationId:planned.operationId,sourceUrl:url,
      attemptId:planned.attemptId,promptKey:planned.promptKey,requestId:planned.requestId,expectedSequence:journal.meta.sequence},tab);
  } catch(error) {
    if(error?.code==='RETRY_CANCELLED_RACE'&&recheck<2)return recoverCancelledReasoningRetry(tabId,url,recheck+1);
    throw error;
  }
  return readRetryState(url);
}
async function recoverNoClickRetry(tabId,url) {
  if(retryReadinessRecoveries.has(url))return retryReadinessRecoveries.get(url);
  const work=(async()=>{
    const state=await readRetryState(url);
    if(!state?.blocked||state.terminal||(state.preparationRecoveries||0)>=2||state.remainingRetries===0||
        !state.lastPromptKey||!state.blockedAttemptId)return state;
    const carriedDraft=await readRetryDraft(url);
    const journal=await readJournal();
    if(!journal.ok||journal.storageError)return state;
    const failures=journal.events.filter(e=>e.sourceUrl===url&&['retry.failed','draft.restore_failed'].includes(e.kind));
    const failed=failures.at(-1);
    if(!['retry.failed','draft.restore_failed'].includes(failed?.kind)||failed.tabId!==tabId||!failed.operationId||failed.kind==='retry.failed'&&failed.clicked!==false||failed.attemptId!==state.blockedAttemptId||
        (failed.error||failed.reason)!==state.reason)return state;
    const events=journal.events.filter(e=>e.operationId===failed.operationId);
    if(carriedDraft&&(carriedDraft.operationId!==failed.operationId||carriedDraft.claimedAt||
        !['saved','not-clicked'].includes(carriedDraft.phase)||typeof carriedDraft.draft!=='string'||
        !carriedDraft.draft||carriedDraft.attemptId!==failed.attemptId))return state;
    const plans=events.filter(e=>e.kind==='retry.planned'),finishes=events.filter(e=>e.kind==='retry.finished');
    const planned=plans.length===1?plans[0]:null;
    const intents=events.filter(e=>e.kind==='retry.send_intent'),grants=events.filter(e=>e.kind==='send.authorized'),
      refusals=events.filter(e=>e.kind==='send.not_clicked');
    // A refusal proves only its preceding, unique admission. It cannot release
    // a later grant or an operation with repeated/ambiguous send admissions.
    const admissionRefused=!(intents.length||grants.length)||intents.length===1&&grants.length<=1&&refusals.length===1&&
      [...intents,...grants,...refusals].every(e=>e.tabId===tabId&&e.sourceUrl===url)&&
      refusals[0].promptKey===planned?.promptKey&&planned?.sequence<intents[0].sequence&&intents[0].sequence<refusals[0].sequence&&
      (!grants.length||intents[0].sequence<grants[0].sequence&&grants[0].sequence<refusals[0].sequence)&&
      refusals[0].sequence<failed.sequence;
    const cleanupOnly=failed.kind==='draft.restore_failed'&&!events.some(e=>e.kind==='draft.saved');
    if(failed.kind==='draft.restore_failed'&&!cleanupOnly||planned?.attemptId!==failed.attemptId||
        finishes.length!==1||finishes[0].clicked!==false||finishes[0].confirmed===true||
        !(planned?.sequence<failed.sequence&&failed.sequence<finishes[0].sequence)||
        events.some(e=>e.kind==='send.dispatched'||e.kind==='retry.clicked'||e.kind==='request.started')||
        !admissionRefused||events.some(e=>e.clicked===true||e.confirmed===true)||
        journal.events.some(e=>(e.tabId===tabId||e.sourceUrl===url)&&e.kind==='request.started'&&e.recordedAt>planned.recordedAt))return state;
    const tab=await chrome.tabs.get(tabId);
    if(tab.url!==url||tab.status!=='complete')return state;
    const native=await inspectBoundNativeTurn(tabId,url);
    const failedRequest=await completionCheckpointRead(tabId);
    const handoff=(await chrome.storage.local.get(handoffKey(tabId)))[handoffKey(tabId)];
    const [delivery]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectChatError,args:[0,false]});
    const receipt=await latestRequestReceipt(tabId);
    const goal=await goalController.get(url);
    const completedSuccessor=goal?.phase==='completed'?
      await proveCompletedGoalSuccessor(tabId,url,goal,receipt,native,journal):null;
    if(goal?.phase==='completed'&&!completedSuccessor)return state;
    let unboundIdle=null;
    const unboundMessage={url,operationId:planned.operationId,alertIndex:0,attemptId:planned.attemptId,
      requestId:planned.requestId,promptKey:native?.promptKey,
      recoveryBinding:events.filter(e=>e.kind==='recovery.stop_intent').at(-1)?.recoveryBinding};
    async function proveUnboundIdle() {
      const [surface]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectChatError,
        args:[0,false,'inspect-recovery',url,unboundMessage.promptKey,unboundMessage.recoveryBinding]});
      return proveInactiveRecoveryIdle(tabId,url,unboundMessage,receipt,surface?.result||{});
    }
    if(failedRequest?.url===url&&failedRequest.promptKey==='') {
      unboundIdle=await proveUnboundIdle();
      if(!unboundIdle?.requestProof)return state;
    }
    const boundTerminal=(saved,turn)=>saved?.state==='active'&&saved.url===url&&
      saved.promptKey===turn?.promptKey&&saved.requestId===planned.requestId&&String(saved.startedAt)===planned.attemptId&&
      (saved.httpCompleted===true||Number.isFinite(saved.requestFailedAt)&&saved.requestFailedAt>=saved.startedAt)&&
      turn?.generating===false&&turn.nativeConversationInactive===true;
    const completedBoundIdle=Boolean(completedSuccessor&&!unboundIdle&&boundTerminal(failedRequest,native));
    if(completedSuccessor&&!unboundIdle&&!completedBoundIdle)return state;
    const requestFence=expectedSequence=>({expectedSequence,
      oldPromptKey:state.lastPromptKey,newPromptKey:native.promptKey});
    let legacy=unboundIdle?requestFence(unboundIdle.requestProof.expectedSequence):completedSuccessor?requestFence(completedSuccessor.expectedSequence):
      proveLegacyNoClickRoute({url,tabId,planned,native,checkpoint:failedRequest,receipt,journal,state,delivery:delivery?.result,goal});
    const handoffRebound=planned.promptKey!==state.lastPromptKey&&native?.promptKey===state.lastPromptKey&&
      proveHandoffRetryIdentity({url,tabId,planned,native,checkpoint:failedRequest,handoff,journal});
    const rebound=Boolean(legacy||handoffRebound);
    if(planned.promptKey!==state.lastPromptKey&&!rebound)return state;
    if(legacy&&!unboundIdle&&!completedSuccessor&&goal&&goal.expectedPromptKey!==native.promptKey)return state;
    if(goal&&!completedSuccessor&&(goal.operation||goal.pauseRequested||goal.stopRequested||goal.manualPending||Date.now()>=goal.deadlineAt||
        !(goal.phase==='blocked'&&goal.reason==='Восстановление запроса завершилось ошибкой'||
          rebound&&goal.phase==='waiting'&&!goal.expectedPromptKey)))return state;
    const checkpoint=native?.hasError?null:await completionCheckpointRead(tabId);
    const terminalEmpty=checkpoint?.state==='active'&&checkpoint.url===url&&checkpoint.promptKey===planned.promptKey&&
      checkpoint.startedAt===Number(planned.attemptId)&&checkpoint.requestId===planned.requestId&&checkpoint.httpCompleted===true&&
      native?.terminalEmptyResponse===true&&native.nativeConversationInactive===true;
    if(cleanupOnly&&!terminalEmpty)return state;
    const deliveryIdle=delivery?.result?.action==='retry'&&Number.isFinite(delivery.result.deliveryUserSentAtMs)&&
      delivery.result.deliveryUserSentAtMs===native?.lastUserSentAtMs&&native?.hasError===true&&
      failedRequest?.state==='active'&&(rebound||failedRequest.url===url&&failedRequest.promptKey===planned.promptKey)&&
      failedRequest.requestId===planned.requestId&&String(failedRequest.startedAt)===planned.attemptId&&
      (failedRequest.httpCompleted===true||Number.isFinite(failedRequest.requestFailedAt));
    let verifiedIdle=Boolean(unboundIdle)||native?.generating===false&&(native.nativeConversationInactive===true||deliveryIdle);
    if(rebound&&!unboundIdle&&!completedBoundIdle&&!deliveryIdle)return state;
    if(carriedDraft&&!verifiedIdle) {
      const bound=events.filter(e=>e.kind==='recovery.stop_intent').at(-1)?.recoveryBinding;
      if(bound?.kind!=='user'||bound.userId!==native?.userId)return state;
      const message={url,operationId:planned.operationId,alertIndex:0,attemptId:planned.attemptId,requestId:planned.requestId,promptKey:planned.promptKey,recoveryBinding:bound};
      const [surface]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectChatError,
        args:[0,false,'inspect-recovery',url,planned.promptKey,bound]});
      verifiedIdle=Boolean(await proveInactiveRecoveryIdle(tabId,url,message,await latestRequestReceipt(tabId),surface?.result||{}));
    }
    if(carriedDraft&&!verifiedIdle)return state;
    if(!native?.ok||native.isLatest!==true||native.isReadOnly!==false||(!native.hasError&&!terminalEmpty)||!native.userId||
        native.promptKey!==(legacy?legacy.newPromptKey:rebound?state.lastPromptKey:planned.promptKey)||planned.retryUserId&&native.userId!==planned.retryUserId||Math.abs(native.lastUserSentAtMs-Number(planned.attemptId))>10000||
        !Number.isFinite(native.lastUserSentAtMs))return state;
    const [error]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectChatError,args:[0,false]});
    if(!terminalEmpty&&error?.result?.action!=='retry')return state;
    const [empty]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:controlChatComposer,
      args:[{action:carriedDraft||terminalEmpty&&cleanupOnly?'inspect-plain-retry-draft':'inspect-empty-retry',text:'',url}]});
    if(empty?.result?.ok!==true)return state;
    const [runtime]=await chrome.scripting.executeScript({target:{tabId},world:'ISOLATED',
      func:()=>({attemptId:globalThis.__chatgptNotifierAttemptId||'',requestId:globalThis.__chatgptNotifierRequestId||null})});
    const runtimeMatches=runtime?.result?.attemptId===planned.attemptId&&(runtime.result.requestId||null)===(planned.requestId||null);
    if(!runtimeMatches) {
      const saved=await completionCheckpointRead(tabId);
      if(runtime?.result?.attemptId||runtime?.result?.requestId||!verifiedIdle||
          saved?.state!=='active'||!rebound&&(saved.url!==url||saved.promptKey!==planned.promptKey)||
          saved.requestId!==planned.requestId||String(saved.startedAt)!==planned.attemptId||!Number.isFinite(saved.requestFailedAt))return state;
      const [bound]=await chrome.scripting.executeScript({target:{tabId},world:'ISOLATED',
        func:function restoreNoClickAttemptBinding(binding) {
          if(location.origin+location.pathname!==binding.url||globalThis.__chatgptNotifierAttemptId||globalThis.__chatgptNotifierRequestId)return false;
          globalThis.__chatgptNotifierAttemptId=binding.attemptId;
          globalThis.__chatgptNotifierRequestStartedAt=binding.startedAt;
          globalThis.__chatgptNotifierRequestId=binding.requestId;
          return true;
        },args:[{url,attemptId:planned.attemptId,startedAt:saved.startedAt,requestId:planned.requestId}]});
      if(bound?.result!==true||JSON.stringify(await completionCheckpointRead(tabId))!==JSON.stringify(saved))return state;
    }
    if((await chrome.tabs.get(tabId)).url!==url)return state;
    if(deliveryIdle) {
      const [fresh]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectChatError,args:[0,false]});
      if(fresh?.result?.action!=='retry'||fresh.result.deliveryUserSentAtMs!==delivery.result.deliveryUserSentAtMs||
          JSON.stringify(await completionCheckpointRead(tabId))!==JSON.stringify(failedRequest))return state;
    }
    if(JSON.stringify(await readRetryDraft(url))!==JSON.stringify(carriedDraft))return state;
    if(handoffRebound&&!legacy) {
      const freshJournal=await readJournal(),freshNative=await inspectBoundNativeTurn(tabId,url),freshCheckpoint=await completionCheckpointRead(tabId);
      const freshHandoff=(await chrome.storage.local.get(handoffKey(tabId)))[handoffKey(tabId)];
      if(!proveHandoffRetryIdentity({url,tabId,planned,native:freshNative,checkpoint:freshCheckpoint,handoff:freshHandoff,journal:freshJournal})||
          freshNative.promptKey!==state.lastPromptKey||JSON.stringify(await goalController.get(url))!==JSON.stringify(goal))return state;
    }
    if(legacy) {
      const freshJournal=await readJournal(),freshNative=await inspectBoundNativeTurn(tabId,url),freshCheckpoint=await completionCheckpointRead(tabId),freshReceipt=await latestRequestReceipt(tabId);
      const [freshDelivery]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectChatError,args:[0,false]});
      if(unboundIdle) {
        const idle=await proveUnboundIdle();
        if(!idle?.requestProof||JSON.stringify(freshNative)!==JSON.stringify(native)||
            JSON.stringify(freshCheckpoint)!==JSON.stringify(failedRequest))return state;
        legacy=requestFence(idle.requestProof.expectedSequence);
      } else if(completedSuccessor) {
        const proof=await proveCompletedGoalSuccessor(tabId,url,goal,freshReceipt,freshNative,freshJournal);
        if(!proof||!boundTerminal(freshCheckpoint,freshNative)||JSON.stringify(freshNative)!==JSON.stringify(native)||
            JSON.stringify(freshCheckpoint)!==JSON.stringify(failedRequest)||
            JSON.stringify(await completionCheckpointRead(tabId))!==JSON.stringify(failedRequest))return state;
        legacy=requestFence(proof.expectedSequence);
      } else legacy=proveLegacyNoClickRoute({url,tabId,planned,native:freshNative,checkpoint:freshCheckpoint,receipt:freshReceipt,journal:freshJournal,state,delivery:freshDelivery?.result,goal});
      if(!legacy||JSON.stringify(await goalController.get(url))!==JSON.stringify(goal)||
          JSON.stringify(await readRetryState(url))!==JSON.stringify(state)||JSON.stringify(await readRetryDraft(url))!==JSON.stringify(carriedDraft)||
          JSON.stringify(await latestRequestReceipt(tabId))!==JSON.stringify(freshReceipt)||
          ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url)return state;
    }
    const finalJournal=await readJournal();
    if(!finalJournal.ok||finalJournal.storageError||
        JSON.stringify(finalJournal.events.filter(e=>e.operationId===failed.operationId))!==JSON.stringify(events))return state;
    await appendJournal({kind:'retry.preparation_recovered',operationId:failed.operationId,sourceUrl:url,
      attemptId:planned.attemptId,promptKey:rebound?state.lastPromptKey:planned.promptKey,requestId:planned.requestId,
      ...(legacy?{legacyNoClick:legacy}:{}),
      preparationDraftOperationId:carriedDraft?.operationId||null,preparationDraftSequence:carriedDraft?.savedSequence||null},tab);
    await goalController.retry({url,tabId,kind:'retry.preparation_recovered',promptKey:legacy?legacy.newPromptKey:rebound?state.lastPromptKey:planned.promptKey,attemptId:planned.attemptId});
    return readRetryState(url);
  })();
  retryReadinessRecoveries.set(url,work);
  try{return await work;}finally{if(retryReadinessRecoveries.get(url)===work)retryReadinessRecoveries.delete(url);}
}

// Missing voice controls can mean a draft is present, not an active response.
// Reuse exact native request/controller proof; this never clicks Stop or Send.
async function proveInactiveRecoveryIdle(tabId,url,message,initial,surfaceProof={}) {
  if(message.recoveryBinding?.kind!=='user'||!message.recoveryBinding.userId)return null;
  const checkpoint=await completionCheckpointRead(tabId),native=await inspectBoundNativeTurn(tabId,url);
  const voiceIdle=value=>value?.ok===true&&value.idle===true&&value.stopped===false&&value.proof==='native-voice-idle'&&
    message.recoveryBinding.url===url&&typeof message.recoveryBinding.entryId==='string'&&message.recoveryBinding.entryId&&
    ['kind','url','entryId','userId'].every(key=>value.recoveryBinding?.[key]===message.recoveryBinding[key]);
  const unbound=checkpoint?.promptKey==='';
  if(checkpoint?.state!=='active'||checkpoint.url!==url||!unbound&&checkpoint.promptKey!==message.promptKey||
      String(checkpoint.startedAt)!==message.attemptId||checkpoint.requestId!==message.requestId||
      !checkpoint.httpCompleted&&!Number.isFinite(checkpoint.requestFailedAt)||
      !native?.ok||native.isLatest!==true||native.isReadOnly!==false||native.hasError!==true||
      native.generating!==false||native.nativeConversationInactive!==true&&surfaceProof.editorSubmitIdle!==true&&!voiceIdle(surfaceProof)||native.promptKey!==message.promptKey||
      native.userId!==message.recoveryBinding.userId||!Number.isFinite(native.lastUserSentAtMs)||
      Math.abs(native.lastUserSentAtMs-checkpoint.startedAt)>10000)return null;
  // A transport failure can precede prompt binding. Only the captured native
  // manual submission and its complete failed-request history replace that key;
  // an empty checkpoint never proves an automatic click was not delivered.
  const receiptSnapshot=JSON.stringify(initial);
  async function unboundProof(turn) {
    if(!initial||initial.operationId||initial.requestId!==checkpoint.requestId||initial.startedAt!==checkpoint.startedAt||
        initial.submittedUserId!==turn.userId||![url,''].includes(initial.url)||
        initial.tabId!==undefined&&initial.tabId!==tabId||!message.operationId||
        turn.url!==url||!turn.promptKey?.startsWith(new URL(url).pathname+'|')||
        !Number.isFinite(checkpoint.requestFailedAt))return null;
    const journal=await readJournal(),events=journal?.events,meta=journal?.meta;
    if(!journal?.ok||journal.storageError||!Array.isArray(events)||!Number.isSafeInteger(meta?.sequence))return null;
    const started=events.filter(e=>e.kind==='request.started'&&e.tabId===tabId&&e.sourceUrl===url&&
      e.requestId===initial.requestId&&e.eventAt===initial.startedAt&&!e.operationId);
    if(started.length!==1||!Number.isSafeInteger(started[0].sequence)||started[0].sequence<1)return null;
    const tail=events.filter(e=>e.sequence>=started[0].sequence);
    if(tail.length!==meta.sequence-started[0].sequence+1||tail.some((e,i)=>e.sequence!==started[0].sequence+i||e.previousWriteError))return null;
    const failed=tail.filter(e=>e.kind==='request.failed'&&e.tabId===tabId&&e.sourceUrl===url&&
      e.requestId===initial.requestId&&e.eventAt===checkpoint.requestFailedAt&&!e.operationId);
    const relevant=tail.filter(e=>{
      const source=ChatGPTGoalPolicy.canonical(e.sourceUrl),observed=ChatGPTGoalPolicy.canonical(e.observedTabUrl);
      return e.tabId===tabId||source===url||observed===url||e.kind==='request.started'&&!source&&!observed;
    });
    if(failed.length!==1||failed[0].sequence<=started[0].sequence||checkpoint.requestFailedAt<checkpoint.startedAt||
        relevant.some(e=>e.kind==='request.started'&&e.sequence>started[0].sequence||
          e.operationId&&e.operationId!==message.operationId||e.clicked===true||e.confirmed===true||
          ['goal.paused','goal.stopped','goal.stop_requested','goal.send_intent','handoff.navigating','handoff.sending',
            'send.authorized','send.dispatched','retry.clicked','retry.confirmed','goal.clicked','handoff.clicked'].includes(e.kind)))return null;
    if(Object.entries(meta.active||{}).some(([owner,e])=>Number(owner)===tabId||e.chatUrl===url||e.sourceUrl===url)||
        meta.retryPreparingByChat?.[url]&&meta.retryPreparingByChat[url].operationId!==message.operationId||
        meta.handoffSourceClaims?.[url]||Object.values(meta.retrySendClaims||{}).some(e=>e.sourceUrl===url&&
          (e.operationId!==message.operationId||e.phase==='consumed')))return null;
    const goal=await goalController.get(url);
    const completedSuccessor=goal?.phase==='completed'?
      await proveCompletedGoalSuccessor(tabId,url,goal,initial,turn,journal):null;
    if(goal&&(goal.operation||goal.stopRequested||goal.pauseRequested||goal.manualPending||goal.manualOverride||
        ['paused','stopped','handoff','moved'].includes(goal.phase)||
        (goal.phase==='completed'?!completedSuccessor:Date.now()>=goal.deadlineAt)))return null;
    return {sequence:meta.sequence,requestSequence:started[0].sequence,failedSequence:failed[0].sequence,goal,completedSuccessor};
  }
  let proof=unbound?await unboundProof(native):null;
  if(unbound&&!proof)return null;
  const [editor]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:controlChatComposer,
    args:[{action:'inspect-plain-retry-draft',text:'',url}]});
  if(editor?.result?.ok!==true)return null;
  const [fresh]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectChatError,
    args:[message.alertIndex,false,'inspect-recovery',url,message.promptKey,message.recoveryBinding]});
  const freshVoiceIdle=voiceIdle(fresh?.result);
  if(!freshVoiceIdle&&(fresh?.result?.needsIdleProof!==true||native.nativeConversationInactive!==true&&fresh.result.editorSubmitIdle!==true)||JSON.stringify(await completionCheckpointRead(tabId))!==JSON.stringify(checkpoint)||
      await latestRequestReceipt(tabId)!==initial||(await chrome.tabs.get(tabId)).url!==url)return null;
  if(unbound) {
    const current=await inspectBoundNativeTurn(tabId,url);
    const currentProof=await unboundProof(current);
    // Global tail growth from other chats is not an identity change. Keep the
    // commit fence at the last fully checked head, including its complete suffix.
    const correlation=value=>value&&({...value,sequence:undefined,
      completedSuccessor:value.completedSuccessor&&{...value.completedSuccessor,expectedSequence:undefined}});
    if(!currentProof||JSON.stringify(current)!==JSON.stringify(native)||JSON.stringify(initial)!==receiptSnapshot||
        JSON.stringify(correlation(currentProof))!==JSON.stringify(correlation(proof))||
        JSON.stringify(await completionCheckpointRead(tabId))!==JSON.stringify(checkpoint)||
        await latestRequestReceipt(tabId)!==initial||(await chrome.tabs.get(tabId)).url!==url)return null;
    proof=currentProof;
  }
  return {ok:true,stopped:false,idle:true,proof:freshVoiceIdle?'native-voice-idle':'native-inactive-error-editor',recoveryBinding:message.recoveryBinding,
    ...(proof?{requestProof:{expectedSequence:proof.sequence,requestSequence:proof.requestSequence}}:{})};
}


// Rendered keys can alias one native user. A completed Goal is independent
// only when its final submitted native user and a later manual request are
// both durably identified. Missing historical receipts stay fail-closed.
async function proveCompletedGoalSuccessor(tabId,url,goal,request,native,journal) {
  if(goal?.phase!=='completed'||!goal.id||!goal.lastCompletionKey||goal.operation||goal.stopRequested||goal.pauseRequested||
      goal.manualPending||goal.manualOverride||!request?.requestId||request.operationId||
      !Number.isFinite(request.startedAt)||![url,''].includes(request.url)||request.tabId!==undefined&&request.tabId!==tabId||
      !native?.ok||native.url!==url||native.isLatest!==true||native.isReadOnly!==false||native.generating!==false||native.hasError!==true||
      typeof native.userId!=='string'||!native.userId||request.submittedUserId!==native.userId||
      !Number.isFinite(native.lastUserSentAtMs)||Math.abs(native.lastUserSentAtMs-request.startedAt)>10000)return null;
  journal ||= await readJournal();
  const events=journal?.events,meta=journal?.meta;
  if(!journal?.ok||journal.storageError||!Array.isArray(events)||!Number.isSafeInteger(meta?.sequence))return null;
  const current=events.filter(e=>e.kind==='request.started'&&e.tabId===tabId&&e.sourceUrl===url&&
    e.requestId===request.requestId&&e.eventAt===request.startedAt&&!e.operationId);
  const completed=events.filter(e=>e.kind==='goal.answer_complete'&&e.goalId===goal.id&&e.completionKey===goal.lastCompletionKey);
  if(current.length!==1||completed.length!==1||completed[0].sourceUrl!==url||completed[0].nativeVerified!==true||
      completed[0].exactMarker!==true||!(completed[0].sequence<current[0].sequence))return null;
  let previous,previousUserId,owner;
  if(goal.lastConfirmedOperation?.id) {
    const operationId=goal.lastConfirmedOperation.id;owner=goal.lastConfirmedOperation.tabId;
    if(!Number.isInteger(owner))return null;
    const confirmed=events.filter(e=>e.kind==='goal.confirmed'&&e.goalId===goal.id&&e.operationId===operationId);
    const started=events.filter(e=>e.kind==='request.started'&&e.operationId===operationId);
    if(confirmed.length!==1||started.length!==1||confirmed[0].sourceUrl!==url||confirmed[0].tabId!==owner||
        started[0].sourceUrl!==url||started[0].tabId!==owner||!started[0].requestId||!Number.isFinite(started[0].eventAt)||
        !(started[0].sequence<confirmed[0].sequence&&confirmed[0].sequence<completed[0].sequence)||
        confirmed[0].requestId&&confirmed[0].requestId!==started[0].requestId)return null;
    previous=started[0];
    const receipt=await readRequestReceipt(owner,{requestId:previous.requestId,startedAt:previous.eventAt});
    if(!receipt||receipt.requestId!==previous.requestId||receipt.startedAt!==previous.eventAt||
        receipt.operationId!==operationId||![url,''].includes(receipt.url)||receipt.tabId!==undefined&&receipt.tabId!==owner||
        typeof receipt.submittedUserId!=='string'||!receipt.submittedUserId)return null;
    previousUserId=receipt.submittedUserId;
  } else {
    const binding=goal.manualStart;owner=binding?.tabId;
    if(!Number.isInteger(owner)||!binding.requestId||typeof binding.userId!=='string'||!binding.userId||
        !Number.isFinite(binding.startedAt)||binding.url!==url||goal.manualSupplementBinding)return null;
    const started=events.filter(e=>e.kind==='request.started'&&e.tabId===owner&&!e.operationId&&
      e.sourceUrl===(binding.sourceUrl||url)&&e.requestId===binding.requestId&&e.eventAt===binding.startedAt);
    const bound=events.filter(e=>e.kind==='goal.manual_started'&&e.sourceUrl===url&&e.goalId===goal.id&&
      e.tabId===owner&&e.requestId===binding.requestId&&e.startedAt===binding.startedAt&&e.userId===binding.userId);
    if(started.length!==1||bound.length!==1||!(started[0].sequence<bound[0].sequence&&bound[0].sequence<completed[0].sequence))return null;
    previous=started[0];previousUserId=binding.userId;
  }
  if(previousUserId===native.userId||previous.requestId===request.requestId||previous.eventAt>=request.startedAt)return null;
  const tail=events.filter(e=>e.sequence>=previous.sequence);
  if(!Number.isSafeInteger(previous.sequence)||previous.sequence<1||tail.length!==meta.sequence-previous.sequence+1||
      tail.some((e,i)=>e.sequence!==previous.sequence+i||e.previousWriteError)||
      tail.some(e=>e.kind==='request.started'&&e.sequence>previous.sequence&&e.sequence<completed[0].sequence&&
        (e.tabId===owner||e.sourceUrl===url||e.observedTabUrl===url))||
      tail.some(e=>e.kind==='request.started'&&e.sequence>current[0].sequence&&
        (e.tabId===tabId||e.sourceUrl===url||e.observedTabUrl===url))||
      tail.some(e=>e.sequence>completed[0].sequence&&(e.tabId===tabId||e.sourceUrl===url||e.observedTabUrl===url)&&
        ['goal.paused','goal.stopped','goal.stop_requested'].includes(e.kind)))return null;
  return {expectedSequence:meta.sequence,completedSequence:completed[0].sequence,currentSequence:current[0].sequence,
    previousRequestId:previous.requestId,previousUserId,currentUserId:native.userId};
}

// Long-lived reservation guards retain only ingress counters and owner IDs,
// never native text or the scoped journal retained during reconciliation.
function goalRecoveryProof(ingress,url,owners=[]) {
  return ()=>{
    if(journalFailure||ingress.some(snapshot=>journalIngressChanged(snapshot,snapshot.tabId,url)))return false;
    if(!ingress.length)return true;
    const fresh=journalIngressSnapshot(ingress[0].tabId,url);
    return [...owners].every(id=>(ingress[0].tabs.get(id)||0)===(fresh.tabs.get(id)||0));
  };
}

// Observation only: a stopped pre-click intent must not disable Goal forever.
async function reconcileStoppedGoalPreparation(tabId,url,expectedQueuedGoal=null) {
  const key='chatgpt-goal:'+url,goal=(await chrome.storage.local.get(key))[key],op=goal?.operation;
  const queuedBlocked=goal?.phase==='blocked'&&goal.resumeRequested===true;
  if(expectedQueuedGoal&&(!queuedBlocked||goal.id!==expectedQueuedGoal.id||op?.id!==expectedQueuedGoal.operation?.id))return;
  if(goal?.phase!=='stopped'&&!queuedBlocked||!Number.isInteger(op?.tabId)||!['intent','reserved'].includes(op.status)||
      goal.stopRequested||goal.pauseRequested||goal.manualPending||(goal.manualPendingQueue||[]).length||goal.manualOverride||!op.baselineKey||
      op.baselineKey!==goal.expectedPromptKey||journalFailure)return;
  const owner=op.tabId,ownerClosed=owner!==tabId;
  if(ownerClosed){const open=await chrome.tabs.query({});if(!Array.isArray(open)||open.some(t=>t.id===owner))return;}
  const selected=goal.manualSupplementBinding?.promptKey===op.baselineKey?goal.manualSupplementBinding:
    goal.manualStart?.promptKey===op.baselineKey?goal.manualStart:null;
  const manual=selected?{...selected,sourceUrl:selected.sourceUrl||url}:null;
  const baselineOperationId=manual?null:goal.lastConfirmedOperation?.id;
  // A transferred first turn is a handoff send, not a manual Goal or a
  // Goal continuation. Recover only its exact persisted native acceptance.
  const handoffKeyName=!manual&&!baselineOperationId?handoffKey(owner):null;
  const candidate=!manual&&!baselineOperationId?(await chrome.storage.local.get(handoffKeyName))[handoffKeyName]:null;
  const handoff=candidate?.stage==='sent'&&candidate.id===goal.handoffId&&candidate.targetUrl===url&&
    candidate.acceptance?.messageId===goal.handoffAcceptedUserId&&goal.handoffAcceptedUserId&&
    (candidate.sendReceipt?.operationId===candidate.id&&typeof candidate.sendReceipt.submittedText==='string'&&
      candidate.sendReceipt.submittedText&&Number.isFinite(candidate.sendReceipt.clickedAt)||
      !candidate.sendReceipt&&candidate.observedAcceptance?.kind==='request-native'&&
      candidate.observedAcceptance.operationId===candidate.id&&candidate.observedAcceptance.submittedUserId===goal.handoffAcceptedUserId&&
      typeof candidate.observedAcceptance.submittedText==='string'&&candidate.observedAcceptance.submittedText&&
      typeof candidate.observedAcceptance.requestId==='string'&&candidate.observedAcceptance.requestId&&Number.isFinite(candidate.observedAcceptance.startedAt))&&
    ChatGPTGoalPolicy.canonical(candidate.sourceUrl)&&candidate.sourceUrl!==url?candidate:null;
  if(!manual&&!baselineOperationId&&!handoff)return;
  const owners=[...new Set([owner,tabId,manual?.tabId,goal.lastConfirmedOperation?.tabId].filter(Number.isInteger))];
  const ingress=owners.map(id=>journalIngressSnapshot(id,url));
  const proofStillCurrent=goalRecoveryProof(ingress,url),ingressChanged=()=>!proofStillCurrent();
  const scope={url,goalId:goal.id,operationId:op.id,tabIds:owners,
    ...(manual?{manualStart:manual}:handoff?{baselineHandoff:{id:handoff.id,sourceUrl:handoff.sourceUrl}}:{baselineOperationId})};
  const proof=j=>{
    if(journalFailure||!j?.ok||j.storageError||j.verification?.kind!=='goal-operation-suffix'||j.verification.contiguous!==true)return null;
    const own=j.events.filter(e=>e.operationId===op.id),active=j.meta.active?.[owner];
    const intents=own.filter(e=>e.kind==='goal.send_intent'),releases=own.filter(e=>e.kind==='goal.unsent_release');
    const ownGrant=a=>a?.kind==='goal.send_intent'&&a.operationId===op.id&&a.goalId===goal.id&&a.chatUrl===url&&a.consumed!==true;
    if(own.some(e=>e.tabId!==owner||e.sourceUrl!==url||e.goalId&&e.goalId!==goal.id)||
        !own.some(e=>e.kind==='goal.blocked')||
        !queuedBlocked&&!own.some(e=>['goal.stopped','goal.stop_requested'].includes(e.kind))||
        own.some(e=>['send.authorized','send.dispatched','request.started','goal.clicked','goal.confirmed'].includes(e.kind))||
        intents.length>1||releases.length>1||releases.length&&(!intents.length||releases[0].sequence<=intents[0].sequence)||
        ownGrant(active)&&intents.length!==1||active&&!ownGrant(active)||
        Object.entries(j.meta.active||{}).some(([owner,a])=>Number(owner)!==op.tabId&&(a.operationId===op.id||a.chatUrl===url||a.sourceUrl===url)))return null;
    return {own,release:ownGrant(active)};
  };
  const writer=journalQueue;await writer.catch(()=>{});
  if(journalFailure||ingressChanged())return;
  let journal;try{journal=await ChatGPTGoalRecoveryJournal.read(chrome.storage.local,scope);}catch(error){await goalController.recordJournalRecoveryFailure?.({url,tabId,expectedRecord:goal,errorCode:error?.code});return;}
  const p=proof(journal);if(!p||ingressChanged())return;
  const probe=async args=>(await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args}))[0]?.result;
  const requests=journal.events.filter(e=>e.kind==='request.started');
  const anchors=requests.filter(e=>e.requestId&&Number.isFinite(e.eventAt)&&(manual?
    e.sourceUrl===manual.sourceUrl&&e.tabId===manual.tabId&&e.requestId===manual.requestId&&e.eventAt===manual.startedAt:
    handoff?e.tabId===owner&&e.operationId===handoff.id:
    e.sourceUrl===url&&e.tabId===goal.lastConfirmedOperation?.tabId&&e.operationId===baselineOperationId));
  if(anchors.length!==1)return;
  const request=anchors[0],receipt=manual?null:await readRequestReceipt(request.tabId,{requestId:request.requestId,startedAt:request.eventAt});
  const bodies=journal.events.filter(e=>e.kind==='send.dispatched'&&e.operationId===request.operationId&&
    e.tabId===request.tabId&&e.sourceUrl===(handoff?request.sourceUrl:url)&&typeof e.text==='string');
  const text=manual?.userText||(handoff?(handoff.sendReceipt||handoff.observedAcceptance).submittedText:bodies.length===1?bodies[0].text:null),userId=manual?.userId||(handoff?handoff.acceptance.messageId:receipt?.submittedUserId);
  let selection=request.eventAt;
  if(!text||manual&&!userId)return;
  if(handoff) {
    const sent=journal.events.filter(e=>e.kind==='handoff.sent'&&e.operationId===handoff.id&&e.tabId===owner&&
      e.sourceUrl===handoff.sourceUrl&&e.targetUrl===url);
    const grants=journal.events.filter(e=>e.kind==='send.authorized'&&e.operationId===handoff.id&&e.tabId===owner&&e.sourceUrl===request.sourceUrl);
    if(handoff.observedAcceptance&&!handoff.sendReceipt) {
      const accepted=handoff.observedAcceptance,seed=handoff.nativeSubmissionSeed;
      const seeds=journal.events.filter(e=>e.kind==='handoff.native_seed'&&e.operationId===handoff.id);
      if(sent.length!==1||grants.length!==1||bodies.length>1||bodies.some(e=>e.text!==text||e.sequence<=grants[0].sequence||e.sequence>=sent[0].sequence)||
          accepted.requestId!==request.requestId||accepted.startedAt!==request.eventAt||
          !['https://chatgpt.com/',url].includes(ChatGPTGoalPolicy.pageUrl(request.sourceUrl))||
          grants[0].text!==handoff.prompt||!Number.isFinite(grants[0].recordedAt)||
          request.eventAt<grants[0].recordedAt||request.eventAt-grants[0].recordedAt>15000||
          grants[0].sequence>=request.sequence||request.sequence>=sent[0].sequence||
          sent[0].sequence>=Math.min(...p.own.map(e=>e.sequence)))return;
      if(seed!==undefined) {
        const audit=seeds[0];
        if(!seed||seed.operationId!==handoff.id||seed.requestedText!==handoff.prompt||seed.submittedText!==text||
            ChatGPTGoalPolicy.pageUrl(seed.sendUrl)!==ChatGPTGoalPolicy.pageUrl(request.sourceUrl)||
            !Number.isFinite(seed.preparedAt)||seed.preparedAt<=0||seed.preparedAt>grants[0].recordedAt||
            seeds.length!==1||audit.tabId!==owner||audit.sourceUrl!==request.sourceUrl||audit.text!==text||
            audit.requestedText!==handoff.prompt||audit.preparedAt!==seed.preparedAt||audit.sequence>=grants[0].sequence||grants[0].nativeText!==text)return;
      } else if(text!==handoff.prompt||seeds.length||grants[0].nativeText!==undefined&&grants[0].nativeText!==text)return;
    } else {
    if(sent.length!==1||grants.length!==1||bodies.length!==1||bodies[0].text!==text||
        ChatGPTGoalPolicy.pageUrl(handoff.sendReceipt.sendUrl)!==ChatGPTGoalPolicy.pageUrl(request.sourceUrl)||
        !['https://chatgpt.com/',url].includes(ChatGPTGoalPolicy.pageUrl(request.sourceUrl))||
        !Number.isFinite(grants[0].recordedAt)||!Number.isFinite(bodies[0].recordedAt)||
        grants[0].recordedAt>handoff.sendReceipt.clickedAt||bodies[0].recordedAt<handoff.sendReceipt.clickedAt||
        grants[0].sequence>=request.sequence||grants[0].sequence>=bodies[0].sequence||
        request.sequence>=sent[0].sequence||bodies[0].sequence>=sent[0].sequence||
        sent[0].sequence>=Math.min(...p.own.map(e=>e.sequence)))return;
    selection={notBefore:grants[0].recordedAt,notAfter:bodies[0].recordedAt,userText:text,submittedText:text};
    }
  }
  if(!manual&&!handoff&&receipt&&(receipt.requestId!==request.requestId||receipt.startedAt!==request.eventAt||
      receipt.operationId!==request.operationId||ChatGPTGoalPolicy.canonical(receipt.url)!==url||!userId))return;
  if(!manual&&!handoff&&!receipt) {
    // Tab closure, extension reload or eviction can remove cached receipts. An already
    // confirmed baseline still needs its unique durable grant/dispatch window.
    const grants=journal.events.filter(e=>e.kind==='send.authorized'&&e.operationId===request.operationId&&e.tabId===request.tabId&&e.sourceUrl===url);
    const confirmed=journal.events.filter(e=>e.kind==='goal.confirmed'&&e.operationId===request.operationId&&e.tabId===request.tabId&&
      e.sourceUrl===url&&e.goalId===goal.id&&e.promptKey===op.baselineKey);
    if(grants.length!==1||confirmed.length!==1||bodies.length!==1||
        !Number.isFinite(grants[0].recordedAt)||!Number.isFinite(bodies[0].recordedAt)||
        bodies[0].recordedAt<grants[0].recordedAt||confirmed[0].sequence<=request.sequence)return;
    selection={notBefore:grants[0].recordedAt,notAfter:bodies[0].recordedAt,userText:text,submittedText:bodies[0].requestedText};
  }
  const baseline=await probe([url,true,null,selection,null,text]),timeline=baseline?.recoveryTimeline;
  if(!baseline?.ok||baseline.url!==url||baseline.isReadOnly!==false||baseline.historicalUserBound!==true||
      baseline.promptKey!==op.baselineKey||userId&&baseline.userId!==userId||typeof baseline.userText!=='string'||![text,bodies[0]?.requestedText].includes(baseline.userText)||
      Math.abs(baseline.userSentAtMs-request.eventAt)>10000||!Array.isArray(timeline))return;
  const at=timeline.findIndex(x=>x.userId===baseline.userId);if(at<0)return;
  const later=requests.filter(e=>e.sequence>request.sequence),suffix=timeline.slice(at+1),supplements=[];
  if(later.length!==suffix.length||new Set(later.map(e=>e.requestId)).size!==later.length)return;
  for(let i=0;i<suffix.length;i++) {
    const u=suffix[i],r=later[i];
    if(r.sourceUrl!==url||r.operationId||!r.requestId||!Number.isFinite(r.eventAt)||Math.abs(r.eventAt-u.userSentAtMs)>10000||
        i&&r.eventAt<=later[i-1].eventAt||typeof u.userText!=='string'||!u.userText.trim())return;
    supplements.push({...u,requestId:r.requestId,startedAt:r.eventAt,tabId:r.tabId});
  }
  const latest=await probe([url,true]),last=timeline.at(-1);
  if(!latest?.ok||latest.url!==url||latest.isLatest!==true||latest.isReadOnly!==false||latest.userId!==last?.userId||
      latest.promptKey!==last.promptKey||latest.userText!==last.userText||latest.userSentAtMs!==last.userSentAtMs)return;
  const fresh=await probe([url,true]);
  let final;try{final=await ChatGPTGoalRecoveryJournal.refresh(chrome.storage.local,journal);}catch(error){await goalController.recordJournalRecoveryFailure?.({url,tabId,expectedRecord:goal,errorCode:error?.code});return;}
  const q=proof(final),relevant=x=>x.events.filter(e=>e.operationId===op.id||handoff&&e.operationId===handoff.id||e.kind==='request.started');
  if(!q||q.release!==p.release||JSON.stringify(relevant(final))!==JSON.stringify(relevant(journal))||
      !fresh?.ok||fresh.isLatest!==true||fresh.isReadOnly!==false||fresh.userId!==latest.userId||fresh.userText!==latest.userText||
      fresh.promptKey!==latest.promptKey||fresh.userSentAtMs!==latest.userSentAtMs||
      JSON.stringify((await chrome.storage.local.get(key))[key])!==JSON.stringify(goal)||
      handoff&&JSON.stringify((await chrome.storage.local.get(handoffKeyName))[handoffKeyName])!==JSON.stringify(handoff)||
      ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url||journalFailure||ingressChanged())return;
  if(q.release)await appendJournal({kind:'goal.unsent_release',sourceUrl:url,goalId:goal.id,operationId:op.id},{id:owner,url});
  // A request may already be enqueued while the immutable scan/release awaits.
  // It cannot clear Stop or authorize a replacement operation.
  if(journalFailure||ingressChanged())return;
  return goalController.clearStoppedPreparation({url,tabId,expectedRecord:goal,operationId:op.id,supplements,
    latest:{userId:latest.userId,promptKey:latest.promptKey,userText:latest.userText,userSentAtMs:latest.userSentAtMs},nativeVerified:true,noGrantVerified:true,ownerClosedVerified:ownerClosed,proofStillCurrent});
}
async function resumeReconciledStoppedGoal(tabId,url,record) {
  const [checked]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true]});
  const n=checked?.result,b=record.stoppedReconciliation;
  if(!n?.ok||n.url!==url||n.isLatest!==true||n.isReadOnly!==false||n.hasError!==false||
      n.userId!==b?.userId||n.promptKey!==b.promptKey||n.userText!==b.userText||n.userSentAtMs!==b.userSentAtMs||ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url)
    return {ok:false,error:'Current turn changed. Goal and its saved history were kept.'};
  const result=await goalController.control({action:'resume',url,tabId,id:record.id,verifiedResumeRecord:record});
  if(result.ok&&n.turnStatus==='complete'&&n.generating===false&&n.assistantCompleted===true&&n.assistantPhase==='final_answer'&&n.assistantKey)
    await goalController.completion({url,tabId,completionKey:n.promptKey+'|'+n.assistantKey,promptKey:n.promptKey,userId:n.userId,
      response:n.goalResponse||'',rawExact:n.goalRawExact===true,nativeMarkerPending:n.goalMarkerPending===true,nativeVerified:true});
  return {...result,tabId,url,record:await goalController.get(url)};
}

const goalAckProofs=new Map();
async function readGoalAckProof(tabId,url,op,suppliedJournal=null) {
  const cached=goalAckProofs.get(op.id);
  if(!suppliedJournal&&cached&&cached.tabId===tabId&&cached.url===url&&cached.text===op.text&&cached.createdAt===op.createdAt)return cached;
  if(suppliedJournal&&(journalFailure||!suppliedJournal.ok||suppliedJournal.storageError||
      suppliedJournal.verification?.kind!=='goal-operation-suffix'||suppliedJournal.verification.contiguous!==true||
      suppliedJournal.scope?.operationId!==op.id||suppliedJournal.scope.url!==url))return null;
  const journal=suppliedJournal||await readJournal();
  const own=e=>e.operationId===op.id&&e.tabId===tabId&&e.sourceUrl===url;
  const sends=journal.events.filter(e=>own(e)&&e.kind==='send.dispatched'&&e.requestedText===op.text&&typeof e.text==='string'&&e.text);
  const requests=journal.events.filter(e=>own(e)&&e.kind==='request.started'&&typeof e.requestId==='string'&&
    e.requestId&&Number.isFinite(e.eventAt)&&e.eventAt>=op.createdAt);
  if(sends.length!==1||requests.length!==1)return null;
  const grants=journal.events.filter(e=>own(e)&&e.kind==='send.authorized');
  const grantAt=grants.length===1?grants[0].recordedAt:null,dispatchAt=sends[0].recordedAt;
  const sendWindow=Number.isFinite(grantAt)&&Number.isFinite(dispatchAt)&&grantAt>=op.createdAt&&
    dispatchAt>=grantAt?{notBefore:grantAt,notAfter:dispatchAt}:null;
  const proof={tabId,url,text:op.text,createdAt:op.createdAt,submittedText:sends[0].text,sendWindow,
    request:{requestId:requests[0].requestId,startedAt:requests[0].eventAt,url,operationId:op.id,sequence:requests[0].sequence}};
  goalAckProofs.set(op.id,proof);
  if(goalAckProofs.size>16)goalAckProofs.delete(goalAckProofs.keys().next().value);
  return proof;
}
async function reconcileNativeGoalAcknowledgement(tabId,url,allowStopped=false) {
  // Background observation keeps its existing quiet/no-result contract.
  // Explicit Resume receives a small refusal result; no text, journal rows or
  // authorization is exposed or changed by these diagnostics.
  const refuse=(errorCode,detailCode)=>allowStopped?{ok:false,errorCode,
    ...(/^[a-z-]{1,80}$/.test(detailCode||'')?{detailCode}:{})}:undefined;
  const key='chatgpt-goal:'+url,record=(await chrome.storage.local.get(key))[key],op=record?.operation;
  if(!['sending','clicked','blocked','stopped'].includes(record?.phase)||!op||!['intent','clicked'].includes(op.status)||
      record.pauseRequested||record.stopRequested||record.manualOverride||record.manualPending)return refuse('GOAL_ACK_STATE_CHANGED');
  const stopped=record.phase==='stopped',parked=stopped||record.phase==='blocked';
  if(stopped&&!allowStopped)return;
  if(stopped&&typeof reconcileStoppedGoalPreparation==='function') {const cleared=await reconcileStoppedGoalPreparation(tabId,url);if(cleared?.ok)return cleared;}
  let currentChecked=false;
  if(!stopped&&op.tabId===tabId) {
    const request=await latestRequestReceipt(tabId);
    if(request?.operationId===op.id&&request.requestId&&Number.isFinite(request.startedAt)) {
      currentChecked=true;
      const result=await confirmNativeGoalSend({url,tabId,id:record.id,operationId:op.id,
        requestId:request.requestId,startedAt:request.startedAt});
      if(result?.ok)return result;
      if(record.phase!=='blocked')return;
    }
  }
  let stoppedJournal=null,stoppedIngress=[],stoppedProof=null;
  const stoppedIngressChanged=()=>stoppedIngress.some(snapshot=>journalIngressChanged(snapshot,snapshot.tabId,url));
  if(parked) {
    if(journalFailure)return refuse('GOAL_ACK_JOURNAL_UNAVAILABLE');
    stoppedIngress=[...new Set([op.tabId,tabId])].map(id=>journalIngressSnapshot(id,url));
    stoppedProof=goalRecoveryProof(stoppedIngress,url);
    const writer=journalQueue;await writer.catch(()=>{});
    if(journalFailure||stoppedIngressChanged())return refuse('GOAL_ACK_STATE_CHANGED');
    try{stoppedJournal=await ChatGPTGoalRecoveryJournal.read(chrome.storage.local,{url,goalId:record.id,operationId:op.id,tabIds:[op.tabId,tabId]});}catch(error){await goalController.recordJournalRecoveryFailure?.({url,tabId,expectedRecord:record,errorCode:error?.code});return refuse('GOAL_ACK_JOURNAL_UNAVAILABLE');}
    if(journalFailure||stoppedIngressChanged())return refuse('GOAL_ACK_STATE_CHANGED');
  }
  const proof=await readGoalAckProof(op.tabId,url,op,stoppedJournal);
  if(!proof)return refuse('GOAL_ACK_REQUEST_UNPROVEN');
  if(!stopped&&op.tabId===tabId&&!currentChecked) {
    const result=await confirmNativeGoalSend({url,tabId,id:record.id,operationId:op.id,
      requestId:proof.request.requestId,startedAt:proof.request.startedAt});
    if(result?.ok)return result;
  }
  // Historical recovery is only needed once an uncertain operation is parked.
  // While a send is in flight, use the normal exact-request/native-turn ACK
  // above as soon as it is observable instead of waiting for the timeout.
  if(!['blocked','stopped'].includes(record.phase))return;
  if(!proof.sendWindow)return refuse('GOAL_ACK_CLICK_UNPROVEN');
  // A later manual send or a reopened tab does not erase a server-accepted
  // operation. Prove the historical turn and every later sent message first.
  const probe=async args=>(await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args}))[0]?.result;
  // Journal dispatch time records the click receipt, not server acceptance.
  // Use the same bounded request/native clock tolerance as live ACK, while
  // retaining the immutable grant, exact payload and unique-request proof.
  const historicalWindow={notBefore:Math.max(proof.sendWindow.notBefore,proof.request.startedAt-ChatGPTGoalPolicy.NATIVE_CLOCK_SKEW_MS),
    notAfter:proof.request.startedAt+ChatGPTGoalPolicy.NATIVE_CLOCK_SKEW_MS};
  if(historicalWindow.notAfter<historicalWindow.notBefore)return refuse('GOAL_ACK_CLOCK_MISMATCH');
  let virtualizedCurrent=null;
  let historical=await probe([url,true,null,{...historicalWindow,userText:op.text,submittedText:proof.submittedText}]);
  // Explicit Resume may observe an accepted older send after its row was
  // virtualized. Keep ordinary DOM/completion probes strict: select metadata
  // from the complete native timeline anchored to the mounted current user.
  // This does not certify an old answer or grant a replay of that send.
  if(stopped&&allowStopped&&historical?.reason==='historical-user-not-rendered') {
    const current=await probe([url,true]);
    if(current?.ok&&current.url===url&&current.isLatest===true&&current.isReadOnly===false&&
        Number.isFinite(current.userSentAtMs)&&typeof current.userText==='string') {
      const history=await probe([url,true,null,current.userSentAtMs,null,current.userText]);
      if(history?.ok&&history.url===url&&history.isLatest===true&&history.isReadOnly===false&&
          history.nativeConversationId===current.nativeConversationId&&history.userId===current.userId&&
          history.promptKey===current.promptKey&&history.userText===current.userText&&
          history.userSentAtMs===current.userSentAtMs&&Array.isArray(history.recoveryTimeline)) {
        const candidates=history.recoveryTimeline.filter(u=>Number.isFinite(u.userSentAtMs)&&
          u.userSentAtMs>=historicalWindow.notBefore&&u.userSentAtMs<=historicalWindow.notAfter&&
          [op.text,proof.submittedText].includes(u.userText));
        if(candidates.length===1) {
          historical={ok:true,url,isReadOnly:false,historicalUserBound:true,
            nativeConversationId:history.nativeConversationId,...candidates[0],recoveryTimeline:history.recoveryTimeline};
          virtualizedCurrent=history;
        }
      }
    }
  }
  if(!historical?.ok)return refuse('GOAL_ACK_HISTORY_UNAVAILABLE',historical?.reason);
  const timeline=historical?.recoveryTimeline;
  if(historical.url!==url||!(historical.nativeConversationId===new URL(url).pathname.split('/').at(-1)||
        /^local-chatgpt:[a-z0-9-]+$/.test(historical.nativeConversationId||'')&&historical.historicalUserBound===true)||historical.isReadOnly!==false||
      !historical.userId||historical.promptKey===op.baselineKey||
      !ChatGPTGoalPolicy.nativeTimeMatches(historical.userSentAtMs,proof.request.startedAt)||
      ![op.text,proof.submittedText].includes(historical.userText)||!Array.isArray(timeline))return refuse('GOAL_ACK_HISTORY_MISMATCH');
  const index=timeline.findIndex(u=>u.userId===historical.userId);
  if(index<0||timeline.filter(u=>u.userId===historical.userId).length!==1)return refuse('GOAL_ACK_HISTORY_MISMATCH');
  const latest=await probe([url,true]);
  if(virtualizedCurrent&&['nativeConversationId','userId','promptKey','userText','userSentAtMs']
      .some(key=>latest?.[key]!==virtualizedCurrent[key]))return refuse('GOAL_ACK_CHAT_CHANGED');
  if(!latest?.ok||latest.url!==url||latest.nativeConversationId!==historical.nativeConversationId||latest.isLatest!==true||latest.isReadOnly!==false||
      timeline.at(-1)?.userId!==latest.userId||timeline.at(-1)?.promptKey!==latest.promptKey)return refuse('GOAL_ACK_CHAT_CHANGED');
  let journal;
  if(parked){try{journal=await ChatGPTGoalRecoveryJournal.refresh(chrome.storage.local,stoppedJournal);}catch(error){await goalController.recordJournalRecoveryFailure?.({url,tabId,expectedRecord:record,errorCode:error?.code});return refuse('GOAL_ACK_JOURNAL_UNAVAILABLE');}}
  else journal=await readJournal();
  const later=journal.events.filter(e=>e.kind==='request.started'&&(parked?
    e.sequence>proof.request.sequence:e.sourceUrl===url&&e.eventAt>proof.request.startedAt));
  const suffix=timeline.slice(index+1),supplements=[];
  if(later.length!==suffix.length)return refuse('GOAL_ACK_FOLLOWUPS_UNPROVEN');
  for(let i=0;i<suffix.length;i++) {
    const u=suffix[i],matches=later.filter(e=>(!parked||e.sourceUrl===url)&&!e.operationId&&typeof e.requestId==='string'&&e.requestId&&
      Number.isFinite(e.eventAt)&&Number.isFinite(u.userSentAtMs)&&ChatGPTGoalPolicy.nativeTimeMatches(u.userSentAtMs,e.eventAt));
    if(matches.length!==1||later.filter(e=>e.requestId===matches[0].requestId).length!==1)return refuse('GOAL_ACK_FOLLOWUPS_UNPROVEN');
    const request=matches[0];
    if(i&&request.eventAt<=supplements.at(-1).startedAt||typeof u.userText!=='string'||!u.userText.trim())return refuse('GOAL_ACK_FOLLOWUPS_UNPROVEN');
    supplements.push({...u,text:u.userText,tabId:request.tabId,requestId:request.requestId,startedAt:request.eventAt});
  }
  const fresh=await probe(virtualizedCurrent?[url,true,null,virtualizedCurrent.userSentAtMs,null,virtualizedCurrent.userText]:[url,true]);
  if(virtualizedCurrent&&JSON.stringify(fresh?.recoveryTimeline)!==JSON.stringify(historical.recoveryTimeline))return refuse('GOAL_ACK_CHAT_CHANGED');
  if(!fresh?.ok||fresh.userId!==latest.userId||fresh.promptKey!==latest.promptKey||fresh.userText!==latest.userText||
      fresh.userSentAtMs!==latest.userSentAtMs||ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url)return refuse('GOAL_ACK_CHAT_CHANGED');
  if(parked) {
    let final;try{final=await ChatGPTGoalRecoveryJournal.refresh(chrome.storage.local,journal);}catch(error){await goalController.recordJournalRecoveryFailure?.({url,tabId,expectedRecord:record,errorCode:error?.code});return refuse('GOAL_ACK_JOURNAL_UNAVAILABLE');}
    const relevant=value=>value.events.filter(e=>e.operationId===op.id||e.kind==='request.started');
    if(JSON.stringify(relevant(final))!==JSON.stringify(relevant(journal))||
        JSON.stringify(await readGoalAckProof(op.tabId,url,op,final))!==JSON.stringify(proof)||
        journalFailure||stoppedIngressChanged())return refuse('GOAL_ACK_STATE_CHANGED');
  }
  const result=await goalController.recoverAcknowledgement({url,tabId,expectedRecord:record,operationId:op.id,
    promptKey:historical.promptKey,userId:historical.userId,supplements,nativeVerified:true,
    latest:{userId:fresh.userId,promptKey:fresh.promptKey,userText:fresh.userText,userSentAtMs:fresh.userSentAtMs},
    ...(parked?{proofStillCurrent:stoppedProof}: {})});
  if(result?.ok&&fresh.turnStatus==='complete'&&fresh.generating===false&&!fresh.hasError&&fresh.assistantCompleted===true&&
      fresh.assistantPhase==='final_answer'&&fresh.assistantKey)
    await goalController.completion({url,tabId,completionKey:fresh.promptKey+'|'+fresh.assistantKey,promptKey:fresh.promptKey,
      userId:fresh.userId,response:fresh.goalResponse||'',rawExact:fresh.goalRawExact===true,nativeMarkerPending:fresh.goalMarkerPending===true,nativeVerified:true});
  return result?.ok||!allowStopped?result:refuse('GOAL_ACK_STATE_CHANGED');
}

// Resume requested during an answer is an observation request, not a send
// grant. Only the latest completed native turn and its durable request may
// release it; unknown or still-running turns remain queued.
async function reconcileQueuedGoalResume(tabId,url) {
  const pending=()=>({ok:true,pending:true,canRetry:true});
  let goal=await goalController.get(url);
  if(!goal?.resumeRequested||goal.stopRequested||goal.pauseRequested||goal.manualOverride)return null;
  if(Date.now()>=goal.deadlineAt||goal.continuations>=goal.maxContinuations) {
    if(goal.phase==='blocked'&&Date.now()>=goal.deadlineAt)await goalController.expireQueuedResume({url,tabId});
    return {ok:true,pending:false,canRetry:false};
  }
  // Explicit Resume is observation authority only. Resolve the saved operation
  // through the same no-grant/native-ACK proofs before considering a new send.
  if(goal.phase==='blocked'&&goal.operation) {
    if(goal.manualPending||(goal.manualPendingQueue||[]).length)return pending();
    const id=goal.id;
    const cleared=await reconcileStoppedGoalPreparation(tabId,url,goal);
    // Clearing retires the old Resume flag. Only this successful proof can
    // carry that authorization forward, using the exact saved record for CAS.
    // A concurrent Stop changes the record and invalidates this resume.
    if(cleared?.ok&&cleared.record?.id===id&&cleared.record.stoppedReconciliation?.operationId===goal.operation.id)
      return resumeReconciledStoppedGoal(tabId,url,cleared.record);
    let current=await goalController.get(url);
    if(current?.id!==id||!current.resumeRequested||current.stopRequested||current.pauseRequested)return null;
    await reconcileNativeGoalAcknowledgement(tabId,url);
    current=await goalController.get(url);
    if(current?.id!==id||current.stopRequested||current.pauseRequested)return null;
    return !current.resumeRequested||current.phase==='waiting'&&!current.operation?{ok:true,pending:false}:pending();
  }
  if(goal.phase==='stopped'&&!goal.operation&&goal.stoppedReconciliation)
    return resumeReconciledStoppedGoal(tabId,url,goal);
  if(goal.phase!=='blocked'||goal.operation)return null;
  if(goal.manualPending) {
    await bindNativeManualSupplement(tabId,url).catch(()=>({ok:false,pending:true}));
    goal=await goalController.get(url);
    if(goal?.manualPending)return pending();
    if(!goal?.resumeRequested||goal.phase!=='blocked'||goal.operation||goal.stopRequested||goal.pauseRequested)return null;
  }
  if(Date.now()>=goal.deadlineAt){await goalController.expireQueuedResume({url,tabId});return {ok:true,pending:false};}
  const ready=await chrome.tabs.sendMessage(tabId,{type:'CHATGPT_GOAL_READINESS',url}).catch(()=>null);
  if(!ready?.ok||ready.idle!==true)return pending();
  const receipt=await latestRequestReceipt(tabId),journal=await readJournal();
  const [checked]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true]});
  const n=checked?.result,requests=journal?.events?.filter(e=>e.kind==='request.started'&&e.tabId===tabId&&e.sourceUrl===url&&e.requestId===receipt?.requestId&&e.eventAt===receipt?.startedAt)||[];
  // Older entries may be unavailable. Recovery only needs an unbroken,
  // ordered history from this exact request through the current journal tail.
  // Missing or duplicated entries in that interval still make the outcome
  // ambiguous and must never authorize a continuation.
  const events=journal?.events,sequence=journal?.meta?.sequence,requestSequence=requests[0]?.sequence;
  const suffix=Array.isArray(events)&&Number.isSafeInteger(requestSequence)
    ?events.filter(e=>e.sequence>=requestSequence):[];
  const completeSuffix=Number.isSafeInteger(sequence)&&Number.isSafeInteger(requestSequence)&&requestSequence>0&&
    Array.isArray(events)&&events.every((e,i)=>Number.isSafeInteger(e.sequence)&&e.sequence<=sequence&&
      (i===0||e.sequence>events[i-1].sequence))&&suffix.length===sequence-requestSequence+1&&
    suffix.every((e,i)=>e.sequence===requestSequence+i);
  if(typeof receipt?.requestId!=='string'||!receipt.requestId||!Number.isFinite(receipt.startedAt)||
      !journal?.ok||journal.storageError||!completeSuffix||
      requests.length!==1||journal.events.some(e=>e.kind==='request.started'&&(e.tabId===tabId||e.sourceUrl===url)&&e.sequence>requests[0].sequence)||
      !n?.ok||n.isLatest!==true||n.isReadOnly!==false||n.turnStatus!=='complete'||n.generating!==false||n.hasError!==false||
      n.assistantCompleted!==true||n.assistantPhase!=='final_answer'||!n.assistantKey||!n.userId||!n.promptKey||
      !Number.isFinite(n.userSentAtMs)||Math.abs(n.userSentAtMs-receipt.startedAt)>10000||
      receipt.submittedUserId&&receipt.submittedUserId!==n.userId)return pending();
  const queuedResumeFence={requestId:receipt.requestId,startedAt:receipt.startedAt,userId:n.userId,requestSequence};
  const [fresh]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true]});
  if(JSON.stringify(await goalController.get(url))!==JSON.stringify(goal)||JSON.stringify(await latestRequestReceipt(tabId))!==JSON.stringify(receipt)||
      fresh?.result?.userId!==n.userId||fresh.result.userText!==n.userText||fresh.result.userSentAtMs!==n.userSentAtMs||fresh.result.promptKey!==n.promptKey||fresh.result.assistantKey!==n.assistantKey||
      fresh.result.goalResponse!==n.goalResponse||fresh.result.goalRawExact!==n.goalRawExact||fresh.result.goalMarkerPending!==n.goalMarkerPending||
      fresh.result.isLatest!==true||fresh.result.isReadOnly!==false||fresh.result.hasError!==false||
      fresh.result.turnStatus!=='complete'||fresh.result.generating!==false||ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url)return pending();
  if(goal.reason==='Модель ответила точным маркером GOAL_BLOCKED'&&n.promptKey===goal.expectedPromptKey&&
      goal.lastCompletionKey===n.promptKey+'|'+n.assistantKey) {
    const current=await readJournal(),tail=current?.events?.filter(e=>e.sequence>=requestSequence)||[];
    if(!current?.ok||current.storageError||tail.length!==current.meta?.sequence-requestSequence+1||
        tail.some((e,i)=>e.sequence!==requestSequence+i)||tail.some(e=>e.kind==='request.started'&&
          (e.tabId===tabId||e.sourceUrl===url)&&e.sequence>requestSequence)||
        JSON.stringify(await goalController.get(url))!==JSON.stringify(goal)||
        JSON.stringify(await latestRequestReceipt(tabId))!==JSON.stringify(receipt))return pending();
    return goalController.control({action:'resume',url,tabId,verifiedResumeRecord:goal});
  }
  if(!['Восстановление запроса завершилось ошибкой','Модель ответила точным маркером GOAL_BLOCKED'].includes(goal.reason))return pending();
  if(n.promptKey!==goal.expectedPromptKey&&goal.reason==='Модель ответила точным маркером GOAL_BLOCKED') {
    // The latest turn alone cannot prove that earlier manual additions were
    // saved. Anchor at the exact blocked completion and witness the complete
    // ordered suffix before adopting every later user turn atomically.
    const anchors=journal.events.filter(e=>e.kind==='goal.answer_blocked'&&e.tabId===tabId&&e.goalId===goal.id&&
      e.completionKey===goal.lastCompletionKey&&e.promptKey===goal.expectedPromptKey);
    const anchor=anchors.length===1?anchors[0]:null;
    const interval=anchor?journal.events.filter(e=>e.sequence>=anchor.sequence):[];
    if(!anchor||interval.length!==journal.meta.sequence-anchor.sequence+1||
        interval.some((e,i)=>e.sequence!==anchor.sequence+i))return pending();
    const turns=interval.filter(e=>e.kind==='request.started'&&(e.tabId===tabId||e.sourceUrl===url));
    if(!turns.length||turns.length>100||turns.at(-1).requestId!==receipt.requestId||
        turns.some((e,i)=>e.tabId!==tabId||e.sourceUrl!==url||e.operationId||typeof e.requestId!=='string'||!e.requestId||
          !Number.isFinite(e.eventAt)||i&&e.eventAt<=turns[i-1].eventAt||
          interval.filter(x=>x.kind==='retry.preparation_superseded'&&x.tabId===tabId&&x.sourceUrl===url&&
            x.requestId===e.requestId&&x.startedAt===e.eventAt).length!==1)||
        new Set(turns.map(e=>e.requestId)).size!==turns.length)return pending();
    const [history]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true,null,turns[0].eventAt]});
    const h=history?.result,timeline=h?.recoveryTimeline,first=Array.isArray(timeline)?timeline.findIndex(x=>x.userId===h.userId):-1;
    const tail=first>=0?timeline.slice(first):[];
    if(!h?.ok||h.isReadOnly!==false||tail.length!==turns.length||tail.at(-1)?.userId!==n.userId||
        tail.at(-1)?.promptKey!==n.promptKey||tail.at(-1)?.userText!==n.userText||tail.at(-1)?.userSentAtMs!==n.userSentAtMs||
        tail.some((u,i)=>typeof u.userId!=='string'||!u.userId||typeof u.userText!=='string'||!u.userText.trim()||
          !Number.isFinite(u.userSentAtMs)||Math.abs(u.userSentAtMs-turns[i].eventAt)>10000||
          turns.filter(r=>Math.abs(r.eventAt-u.userSentAtMs)<=10000).length!==1))return pending();
    const [again]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true]});
    const currentJournal=await readJournal(),currentInterval=currentJournal?.events?.filter(e=>e.sequence>=anchor.sequence)||[];
    if(!currentJournal?.ok||currentJournal.storageError||currentInterval.length!==currentJournal.meta?.sequence-anchor.sequence+1||
        currentInterval.some((e,i)=>e.sequence!==anchor.sequence+i)||
        currentInterval.some(e=>e.kind==='request.started'&&(e.tabId===tabId||e.sourceUrl===url)&&e.sequence>turns.at(-1).sequence)||
        JSON.stringify(await goalController.get(url))!==JSON.stringify(goal)||JSON.stringify(await latestRequestReceipt(tabId))!==JSON.stringify(receipt)||
        again?.result?.ok!==true||again.result.isLatest!==true||again.result.isReadOnly!==false||
        again.result.userId!==n.userId||again.result.promptKey!==n.promptKey||again.result.userText!==n.userText||
        again.result.userSentAtMs!==n.userSentAtMs||again.result.assistantKey!==n.assistantKey||again.result.hasError!==false||
        again.result.goalResponse!==n.goalResponse||again.result.goalRawExact!==n.goalRawExact||
        again.result.goalMarkerPending!==n.goalMarkerPending||again.result.turnStatus!=='complete'||again.result.generating!==false||
        ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url)return pending();
    const additions=tail.map((u,i)=>({...u,requestId:turns[i].requestId,startedAt:turns[i].eventAt}));
    const adopted=await goalController.resumeWithSupplements({url,tabId,expectedRecord:goal,supplements:additions,nativeVerified:true,queuedResumeFence});
    if(!adopted?.ok)return pending();
  } else if(n.promptKey!==goal.expectedPromptKey) {
    const superseded=journal.events.filter(e=>e.kind==='retry.preparation_superseded'&&e.tabId===tabId&&e.sourceUrl===url&&e.requestId===receipt.requestId&&e.startedAt===receipt.startedAt);
    if(requests[0].operationId||superseded.length!==1||typeof n.userText!=='string'||!n.userText.trim()||n.userText.length>10000)return pending();
    const staged=await goalController.manual({url,tabId,requestId:receipt.requestId,startedAt:receipt.startedAt,eventAt:receipt.startedAt,text:n.userText,baselineKey:goal.expectedPromptKey});
    if(!staged?.ok)return pending();
    const bound=await goalController.manualBind({url,tabId,id:goal.id,requestId:receipt.requestId,startedAt:receipt.startedAt,promptKey:n.promptKey,userId:n.userId,userText:n.userText,userVisibleText:n.userVisibleText,userSentAtMs:n.userSentAtMs,nativeVerified:true,queuedResumeFence});
    if(!bound?.ok)return pending();
  } else if(!(await goalController.resumeObserved({url,tabId,expectedRecord:goal,promptKey:n.promptKey,nativeVerified:true,queuedResumeFence}))?.ok)return pending();
  const [last]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true]});
  if(last?.result?.userId!==n.userId||last.result.userText!==n.userText||last.result.userSentAtMs!==n.userSentAtMs||last.result.promptKey!==n.promptKey||last.result.assistantKey!==n.assistantKey||
      last.result.goalResponse!==n.goalResponse||last.result.goalRawExact!==n.goalRawExact||last.result.goalMarkerPending!==n.goalMarkerPending||
      last.result.isLatest!==true||last.result.isReadOnly!==false||last.result.hasError!==false||
      last.result.turnStatus!=='complete'||last.result.generating!==false||JSON.stringify(await latestRequestReceipt(tabId))!==JSON.stringify(receipt)||
      ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url)return pending();
  const finalJournal=await readJournal(),finalSuffix=finalJournal?.events?.filter(e=>e.sequence>=requestSequence)||[];
  if(!finalJournal?.ok||finalJournal.storageError||finalSuffix.length!==finalJournal.meta?.sequence-requestSequence+1||
      finalSuffix.some((e,i)=>e.sequence!==requestSequence+i)||finalSuffix.some(e=>e.kind==='request.started'&&
        (e.tabId===tabId||e.sourceUrl===url)&&e.sequence>requestSequence)||
      JSON.stringify(await latestRequestReceipt(tabId))!==JSON.stringify(receipt))return pending();
  const completed=await goalController.completion({url,tabId,completionKey:n.promptKey+'|'+n.assistantKey,promptKey:n.promptKey,userId:n.userId,
    response:n.goalResponse||'',rawExact:n.goalRawExact===true,nativeMarkerPending:n.goalMarkerPending===true,nativeVerified:true,verifiedQueuedResumeFence:queuedResumeFence});
  return completed.pendingMarker?pending():completed;
}
// Resume only the existing durable handoff state machine. This never replays
// navigation or sends a payload; a late native acknowledgement may still bind
// the original Goal after the content script stopped observing the transfer.
async function reconcileHandoffGoalTransfer(tabId,url) {
  const current=(await chrome.storage.local.get(handoffKey(tabId)))[handoffKey(tabId)];
  if(!current?.id||!['sending','awaiting-confirmation','sent'].includes(current.stage)||
      current.sourceUrl===url||!ChatGPTGoalPolicy.canonical(url))return null;
  const known=ChatGPTGoalPolicy.canonical(current.targetUrl);
  if(known&&known!==url)return null;
  const loaded=await handleHandoffMessage({type:'CHATGPT_HANDOFF_GET'},tabId);
  if(loaded?.record?.id!==current.id)return null;
  if(['sending','awaiting-confirmation'].includes(loaded.record.stage))
    await handleHandoffMessage({type:'CHATGPT_HANDOFF_RECONCILE',id:current.id},tabId);
  return goalController.get(url);
}

async function reconcileHandoffManuals(tabId,url,goal,handoff) {
  if(typeof ChatGPTHandoffAcceptanceProof==='undefined'||goal.phase!=='waiting'||!goal.handoffPending||
      goal.operation||goal.manualPending||(goal.manualPendingQueue||[]).length||goal.manualOverride||
      goal.pauseRequested||goal.stopRequested||Date.now()>=goal.deadlineAt)return null;
  const text=handoff.sendReceipt?.submittedText||handoff.observedAcceptance?.submittedText;
  if(!text||handoff.stage!=='sent'||handoff.id!==goal.handoffId||handoff.targetUrl!==url||
      handoff.acceptance?.messageId!==goal.handoffAcceptedUserId)return null;
  const proofStillCurrent=goalRecoveryProof([journalIngressSnapshot(tabId,url)],url);
  if(!proofStillCurrent())return null;
  const journal=await ChatGPTHandoffAcceptanceProof.readOperation(chrome.storage.local,handoff,tabId);
  if(!journal||!proofStillCurrent())return null;
  const requests=journal.events.filter(e=>e.kind==='request.started');
  const accepted=handoff.observedAcceptance;
  const first=requests.filter(e=>e.tabId===tabId&&e.operationId===handoff.id&&e.requestId&&Number.isFinite(e.eventAt)&&
    (accepted?.kind==='request-native'?e.requestId===accepted.requestId&&e.eventAt===accepted.startedAt:
      Number.isFinite(handoff.sendReceipt?.clickedAt)&&Math.abs(e.eventAt-handoff.sendReceipt.clickedAt)<=10000));
  if(first.length!==1)return null;
  const probe=async selection=>(await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,
    args:selection?[url,true,null,selection,null,text]:[url,true]}))[0]?.result;
  const baseline=await probe(first[0].eventAt),timeline=baseline?.recoveryTimeline;
  if(!baseline?.ok||baseline.url!==url||baseline.isReadOnly!==false||baseline.historicalUserBound!==true||
      baseline.userId!==goal.handoffAcceptedUserId||baseline.userText!==text||
      Math.abs(baseline.userSentAtMs-first[0].eventAt)>10000||
      !baseline.firstTurnMessageIds?.includes(baseline.userId)||!Array.isArray(timeline))return null;
  const at=timeline.findIndex(u=>u.userId===baseline.userId),suffix=at>=0?timeline.slice(at+1):[];
  const later=requests.filter(e=>e.sequence>first[0].sequence);
  if(!suffix.length||suffix.length>100||later.length!==suffix.length||
      timeline.filter(u=>u.userId===baseline.userId).length!==1||new Set(suffix.map(u=>u.userId)).size!==suffix.length||
      new Set(later.map(e=>e.requestId)).size!==later.length)return null;
  const supplements=[];
  for(let i=0;i<suffix.length;i++) {
    const user=suffix[i],request=later[i];
    if(request.tabId!==tabId||request.sourceUrl!==url||request.operationId||!request.requestId||
        !Number.isFinite(request.eventAt)||Math.abs(request.eventAt-user.userSentAtMs)>10000||
        i&&request.eventAt<=later[i-1].eventAt||typeof user.userText!=='string'||!user.userText.trim())return null;
    supplements.push({...user,tabId,requestId:request.requestId,startedAt:request.eventAt,text:user.userText});
  }
  const latest=await probe(),last=supplements.at(-1),request=later.at(-1),receipt=await readRequestReceipt(tabId,{requestId:request.requestId,startedAt:request.eventAt});
  const matches=n=>n?.ok===true&&n.url===url&&n.isLatest===true&&n.isReadOnly===false&&
    n.userId===last.userId&&n.promptKey===last.promptKey&&n.userText===last.userText&&n.userSentAtMs===last.userSentAtMs;
  const currentReceipt=await latestRequestReceipt(tabId);
  if(!matches(latest)||receipt?.submittedUserId!==latest.userId||receipt.operationId||
      currentReceipt?.requestId!==request.requestId||currentReceipt.startedAt!==request.eventAt)return null;
  const fresh=await probe(),values=await chrome.storage.local.get(['chatgpt-goal:'+url,handoffKey(tabId)]);
  const tail=await ChatGPTHandoffAcceptanceProof.readOperation(chrome.storage.local,handoff,tabId);
  if(!matches(fresh)||!ChatGPTHandoffAcceptanceProof.sameOperation(journal,tail)||
      JSON.stringify(values['chatgpt-goal:'+url])!==JSON.stringify(goal)||
      JSON.stringify(values[handoffKey(tabId)])!==JSON.stringify(handoff)||
      JSON.stringify(await readRequestReceipt(tabId,{requestId:request.requestId,startedAt:request.eventAt}))!==JSON.stringify(receipt)||
      JSON.stringify(await latestRequestReceipt(tabId))!==JSON.stringify(currentReceipt)||
      ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url||!proofStillCurrent())return null;
  const result=await goalController.adoptObservedManuals({url,tabId,expectedRecord:goal,supplements,
    latest:{userId:last.userId,promptKey:last.promptKey,userText:last.userText,userSentAtMs:last.userSentAtMs},
    handoffBinding:{id:handoff.id,acceptedUserId:goal.handoffAcceptedUserId},nativeVerified:true,proofStillCurrent,
    queuedResumeFence:{requestId:request.requestId,startedAt:request.eventAt,userId:last.userId,requestSequence:request.sequence}});
  if(result?.ok)return reconcileWaitingGoalAnswer(tabId,url);
  return result;
}

async function reconcileAcceptedHandoffGoal(tabId,url) {
  const key='chatgpt-goal:'+url,values=await chrome.storage.local.get([key,handoffKey(tabId)]);
  const goal=values[key],handoff=values[handoffKey(tabId)];
  const proofStillCurrent=goalRecoveryProof([journalIngressSnapshot(tabId,url)],url);
  if(!['waiting','paused'].includes(goal?.phase)||goal.operation||goal.handoffPending!==true||handoff?.stage!=='sent'||
      goal.handoffId!==handoff.id||handoff.targetUrl!==url||!goal.handoffAcceptedUserId||
      handoff.acceptance?.messageId!==goal.handoffAcceptedUserId||!(handoff.sendReceipt?.submittedText||handoff.observedAcceptance?.submittedText))return;
  const [checked]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true]});
  const native=checked?.result;
  if(native?.ok&&native.url===url&&native.isLatest===true&&native.isReadOnly===false&&
      native.userId&&native.userId!==goal.handoffAcceptedUserId) {
    const followed=await reconcileHandoffManuals(tabId,url,goal,handoff);
    if(followed?.ok)return followed;
  }
  if(!native?.ok||native.url!==url||native.isLatest!==true||native.isReadOnly!==false||native.generating!==false||
      native.turnStatus!=='complete'||native.hasError||native.assistantCompleted!==true||native.assistantPhase!=='final_answer'||
      !native.assistantKey||!native.userId)return;
  if(native.userId!==goal.handoffAcceptedUserId) {
    // A retry may have followed the transferred message before its answer.
    // Link it only to the exact accepted user, a single confirmed retry and
    // its exact native payload; never infer delivery from an idle UI alone.
    const journal=await readJournal();
    if(!journal.ok||journal.storageError||!Array.isArray(journal.events)||
        journal.events.length!==journal.meta?.sequence||journal.events.some((e,i)=>e.sequence!==i+1))return;
    const events=journal.events,planned=events.filter(e=>e.kind==='retry.planned'&&e.tabId===tabId&&
      e.sourceUrl===url&&e.retryUserId===goal.handoffAcceptedUserId&&e.operationId);
    const proven=planned.filter(p=>{
      const own=events.filter(e=>e.tabId===tabId&&e.sourceUrl===url&&e.operationId===p.operationId),
        sends=own.filter(e=>e.kind==='send.dispatched'),requests=own.filter(e=>e.kind==='request.started'),
        grants=own.filter(e=>e.kind==='send.authorized'),clicks=own.filter(e=>e.kind==='retry.clicked'&&e.requestId===p.requestId),
        confirmed=own.filter(e=>e.kind==='retry.confirmed'&&e.requestId===p.requestId&&e.newPromptKey===native.promptKey);
      if(sends.length!==1||requests.length!==1||grants.length!==1||clicks.length!==1||confirmed.length!==1||!requests[0].requestId||
          sends[0].text!==native.userText||!Number.isFinite(native.userSentAtMs)||!Number.isFinite(requests[0].eventAt)||
          Math.abs(requests[0].eventAt-native.userSentAtMs)>10000||
          !(p.sequence<grants[0].sequence&&grants[0].sequence<requests[0].sequence&&
            grants[0].sequence<sends[0].sequence&&sends[0].sequence<clicks[0].sequence&&
            requests[0].sequence<confirmed[0].sequence&&clicks[0].sequence<confirmed[0].sequence)||
          events.some(e=>e.kind==='request.started'&&(e.tabId===tabId||e.sourceUrl===url)&&e.sequence>requests[0].sequence))return false;
      return true;
    });
    if(proven.length!==1)return;
    const p=proven[0],requests=events.filter(e=>e.tabId===tabId&&e.sourceUrl===url&&e.operationId===p.operationId&&e.kind==='request.started');
    const again=await chrome.storage.local.get([key,handoffKey(tabId)]);
    const [last]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true]});
    const latest=await readJournal();
    if(JSON.stringify(again[key])!==JSON.stringify(goal)||JSON.stringify(again[handoffKey(tabId)])!==JSON.stringify(handoff)||
        !latest.ok||latest.storageError||latest.events.length!==latest.meta?.sequence||
        latest.events.some((e,i)=>e.sequence!==i+1)||latest.events.some(e=>e.kind==='request.started'&&
          (e.tabId===tabId||e.sourceUrl===url)&&e.sequence>requests[0].sequence)||
        JSON.stringify(last?.result)!==JSON.stringify(native)||ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url)return;
    const bound=await goalController.handoffRetryBind({url,tabId,id:goal.id,handoffId:handoff.id,
      acceptedUserId:goal.handoffAcceptedUserId,promptKey:native.promptKey,userId:native.userId,
      operationId:p.operationId,nativeVerified:true});
    if(!bound?.ok)return;
    return reconcileWaitingGoalAnswer(tabId,url);
  }
  if(native.userText!==(handoff.sendReceipt?.submittedText||handoff.observedAcceptance?.submittedText))return;
  const [again]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true]});
  const current=await chrome.storage.local.get([key,handoffKey(tabId)]);
  if(JSON.stringify(again?.result)!==JSON.stringify(native)||!proofStillCurrent()||
      JSON.stringify(current[key])!==JSON.stringify(goal)||JSON.stringify(current[handoffKey(tabId)])!==JSON.stringify(handoff)||
      ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url||!proofStillCurrent())return;
  return goalController.completion({url,tabId,completionKey:native.promptKey+'|'+native.assistantKey,
    promptKey:native.promptKey,userId:native.userId,response:native.goalResponse||'',
    handoffBinding:{id:handoff.id,acceptedUserId:goal.handoffAcceptedUserId},proofStillCurrent,
    rawExact:native.goalRawExact===true,nativeMarkerPending:native.goalMarkerPending===true,nativeVerified:true});
}
// A restored request fence may advance only to the exact accepted automatic
// retry. A callback or a different latest request cannot retire the old fence.
async function reconcileConfirmedGoalRetry(tabId,url,event) {
  const ingress=journalIngressSnapshot(tabId,url),proofStillCurrent=goalRecoveryProof([ingress],url);
  const goal=await goalController.get(url),receipt=await latestRequestReceipt(tabId);
  if(!goal?.queuedResumeFence||!['waiting','recovering','paused'].includes(goal.phase)||goal.operation||goal.manualPending||
      goal.stopRequested||goal.pauseRequested||goal.manualOverride||Date.now()>=goal.deadlineAt||
      event.kind!=='retry.confirmed'||event.confirmation!=='native-user-and-request'||!event.operationId||
      !receipt||receipt.operationId!==event.operationId||receipt.tabId!==undefined&&receipt.tabId!==tabId||
      receipt.url&&receipt.url!==url||!receipt.submittedUserId||!receipt.requestId||!Number.isFinite(receipt.startedAt))return {ok:false};
  const probe=async()=>(await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true]}))[0]?.result;
  const native=await probe(),j=await readJournal();
  if(!native?.ok||native.url!==url||native.isLatest!==true||native.isReadOnly!==false||native.userId!==receipt.submittedUserId||
      native.userId===goal.queuedResumeFence.userId||native.promptKey!==event.newPromptKey||
      !ChatGPTGoalPolicy.nativeTimeMatches(native.userSentAtMs,receipt.startedAt)||
      typeof native.userText!=='string'||!native.userText.trim()||native.userText.length>10000||!j.ok||j.storageError)return {ok:false};
  const boundSource=e=>e.sourceUrl===url||e.sourceUrl==='https://chatgpt.com/'&&e.observedTabUrl===url&&
    goal.restoredIntent?.confirmation==='explicit-root-user'&&goal.restoredOriginal?.allocationUrl===url&&
    e.requestId===goal.restoredOriginal.requestId;
  const own=j.events.filter(e=>e.tabId===tabId&&boundSource(e)&&e.operationId===event.operationId);
  const one=kind=>{const rows=own.filter(e=>e.kind===kind);return rows.length===1?rows[0]:null;};
  const plan=one('retry.planned'),intent=one('retry.send_intent'),grant=one('send.authorized'),sent=one('send.dispatched'),
    clicked=one('retry.clicked'),request=one('request.started'),confirmed=one('retry.confirmed');
  const scopedRequest=(e,foreign)=>{
    if(e.kind!=='request.started')return false;
    const source=ChatGPTGoalPolicy.canonical(e.sourceUrl),observed=ChatGPTGoalPolicy.canonical(e.observedTabUrl),
      wire=requestWireSource(e);
    return e.tabId===tabId||source===url||observed===url||wire===url||
      e.requestId===receipt.requestId||wire&&e.wireUserId===receipt.submittedUserId||
      !source&&!observed&&!foreign.has(e.sequence);
  };
  // Use the same immutable foreign evidence as the wait writer on BOTH
  // snapshots. A ROOT document alone is not a foreign-chat proof.
  const checkedSuffix=async value=>{
    const suffix=value?.events?.filter(e=>e.sequence>=plan?.sequence);
    if(!value?.ok||value.storageError||!Number.isSafeInteger(plan?.sequence)||plan.sequence<=goal.queuedResumeFence.requestSequence||
      !Number.isSafeInteger(value.meta?.sequence)||suffix?.length!==value.meta.sequence-plan.sequence+1||
      !suffix.every((e,i)=>e.sequence===plan.sequence+i&&(!e.previousWriteError||i===0))||
      Object.entries(value.meta.active||{}).some(([owner,a])=>a&&(Number(owner)===tabId||a.chatUrl===url||a.sourceUrl===url||!a.chatUrl&&!a.sourceUrl)))return null;
    let foreign;
    try {foreign=new Set((await ChatGPTGoalRecoveryJournal.foreignSuffixEvents({
      storage:chrome.storage.local,url,tabId,fence:goal.queuedResumeFence,meta:value.meta,firstSequence:plan.sequence,
      goalId:goal.id,operationId:event.operationId})).requestSequences);}catch{return null;}
    if(suffix.some(e=>scopedRequest(e,foreign)&&(e.sequence!==request.sequence||e.requestId!==receipt.requestId)))return null;
    return suffix.filter(e=>scopedRequest(e,foreign)||e.tabId===tabId&&e.operationId===event.operationId);
  };
  const claims=Object.values(j.meta.retrySendClaims||{}).filter(c=>c.operationId===event.operationId&&c.tabId===tabId&&
    c.sourceUrl===url&&c.phase==='consumed'&&c.retryUserId===goal.queuedResumeFence.userId);
  if(claims.length!==1||!plan||!intent||!grant||!sent||!clicked||!request||!confirmed||
      plan.promptKey!==goal.expectedPromptKey||plan.retryUserId!==goal.queuedResumeFence.userId||
      request.requestId!==receipt.requestId||request.eventAt!==receipt.startedAt||
      confirmed.confirmation!=='native-user-and-request'||confirmed.newPromptKey!==native.promptKey||
      confirmed.requestId!==plan.requestId||clicked.requestId!==plan.requestId||
      typeof grant.text!=='string'||!grant.text||grant.text!==(sent.requestedText===undefined?sent.text:sent.requestedText)||
      sent.text!==native.userText||!(plan.sequence<intent.sequence&&intent.sequence<grant.sequence&&grant.sequence<request.sequence&&
        grant.sequence<sent.sequence&&sent.sequence<clicked.sequence&&clicked.sequence<confirmed.sequence&&request.sequence<confirmed.sequence)||
      requestWireSource(request)&&(requestWireSource(request)!==url||request.wireUserId!==native.userId))return {ok:false};
  const firstSuffix=await checkedSuffix(j);if(!firstSuffix)return {ok:false};
  const again=await probe(),finalJournal=await readJournal(),lastSuffix=await checkedSuffix(finalJournal);
  // Assistant streaming/completion is not user/request identity. Require the
  // same exact writable native user and prompt while allowing its answer to
  // progress between observation and commit.
  const sameUser=again?.ok===true&&['url','isLatest','isReadOnly','userId','promptKey','userSentAtMs','userText',
    'lastUserSentAtMs','nativeUserRequestIdentity','nativeConversationId'].every(key=>again[key]===native[key]);
  if(!lastSuffix||finalJournal.meta.startedAt!==j.meta.startedAt||
      JSON.stringify(lastSuffix)!==JSON.stringify(firstSuffix)||!sameUser||
      JSON.stringify(await latestRequestReceipt(tabId))!==JSON.stringify(receipt)||
      JSON.stringify(await goalController.get(url))!==JSON.stringify(goal)||
      ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url||!proofStillCurrent())return {ok:false};
  const queuedResumeFence={requestId:receipt.requestId,startedAt:receipt.startedAt,userId:native.userId,requestSequence:request.sequence};
  return goalController.retry({url,tabId,kind:'retry.confirmed',promptKey:native.promptKey,attemptId:String(receipt.startedAt),
    expectedRecord:goal,nativeVerified:true,proofStillCurrent,queuedResumeFence,
    retryProof:{...queuedResumeFence,operationId:event.operationId,userText:native.userText,userSentAtMs:native.userSentAtMs,
      promptKey:native.promptKey,priorFence:goal.queuedResumeFence,priorPromptKey:goal.expectedPromptKey,
      priorUserId:plan.retryUserId,planSequence:plan.sequence,confirmedSequence:confirmed.sequence}});
}

async function reconcileWaitingGoalAnswer(tabId,url) {
  const ingress=typeof journalIngressSnapshot==='function'?journalIngressSnapshot(tabId,url):null;
  const goal=await goalController.get(url);
  if(goal?.phase!=='waiting'||goal.operation||goal.manualPending||goal.manualOverride||
      goal.stopRequested||goal.pauseRequested||!goal.expectedPromptKey||goal.handoffPending)return;
  const [checked]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true]});
  const n=checked?.result;
  if(!n?.ok||n.url!==url||n.promptKey!==goal.expectedPromptKey||n.isLatest!==true||n.isReadOnly!==false||
      n.generating!==false||n.hasError||n.turnStatus!=='complete'||n.assistantCompleted!==true||
      n.assistantPhase!=='final_answer'||!n.assistantKey||!n.userId)
    return typeof goalController.observeNativeTaskWait==='function'?goalController.observeNativeTaskWait({url,tabId}):undefined;
  const completionKey=n.promptKey+'|'+n.assistantKey;
  if(goal.taskWait&&!ChatGPTGoalPolicy.terminalMarker(n.goalResponse,n.goalRawExact===true,true))return;
  if(goal.lastCompletionKey===completionKey||ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url||
      JSON.stringify(await goalController.get(url))!==JSON.stringify(goal))return;
  const fence=goal.queuedResumeFence;
  let completionProof=null;
  if(fence) {
    if(n.hasError!==false)return;
    if(!Number.isSafeInteger(fence.requestSequence)||fence.requestSequence<1)return;
    const rootProof=goal.restoredOriginal;
    const restoredRoot=goal.restoredIntent?.confirmation==='explicit-root-user'&&goal.url===url&&goal.originUrl===url&&
      rootProof?.sourceUrl==='https://chatgpt.com/'&&rootProof.allocationUrl===url&&rootProof.tabId===tabId&&
      rootProof.requestId===goal.restoredIntent.requestId&&rootProof.startedAt===goal.restoredIntent.startedAt;
    const rootAnchor=restoredRoot&&rootProof.requestSequence===fence.requestSequence&&rootProof.requestId===fence.requestId&&
      rootProof.startedAt===fence.startedAt&&rootProof.submittedUserId===fence.userId&&
      Number.isSafeInteger(rootProof.allocationSequence)&&rootProof.allocationSequence>fence.requestSequence;
    const restoredObservation=restoredRoot||goal.manualStart?.bindingProof==='explicit-native-timeline'&&goal.manualStart.sourceUrl===url||
      goal.taskWait?.tabId===tabId&&goal.taskWait.userId===fence.userId&&goal.taskWait.promptKey===goal.expectedPromptKey;
    // The persisted request sequence is the authoritative first anchor. Read
    // its complete suffix, then only new rows after the second native probe.
    // Full-history export must never sit on this background completion path.
    const readRange=async(first,minimumHead)=>{
      const meta=(await chrome.storage.local.get(JOURNAL_META))[JOURNAL_META],head=meta?.sequence;
      if(journalFailure||!Number.isSafeInteger(head)||head<minimumHead)return null;
      let foreign={requestSequences:[],writeErrorSequences:[]};
      try {if(globalThis.ChatGPTGoalRecoveryJournal?.foreignSuffixEvents)foreign=await ChatGPTGoalRecoveryJournal.foreignSuffixEvents({
        storage:chrome.storage.local,url,tabId,fence,meta,goalId:goal.id,operationId:goal.operation?.id,firstSequence:first});}catch{return null;}
      const foreignRequests=new Set(foreign.requestSequences),foreignErrors=new Set(foreign.writeErrorSequences);
      let allocationSeen=!rootAnchor||first>rootProof.allocationSequence;
      for(let start=first;start<=head;start+=RETRY_MIGRATION_BATCH_SIZE) {
        const keys=Array.from({length:Math.min(RETRY_MIGRATION_BATCH_SIZE,head-start+1)},(_,i)=>
          `${JOURNAL_PREFIX}${String(start+i).padStart(12,'0')}`);
        const values=await chrome.storage.local.get(keys);
        for(let i=0;i<keys.length;i++) {
          const row=values[keys[i]],sequence=start+i;
          if(!row||row.sequence!==sequence||row.previousWriteError&&!foreignErrors.has(sequence)&&!(restoredObservation&&sequence===fence.requestSequence))return null;
          if(sequence===fence.requestSequence) {
            const source=ChatGPTGoalPolicy.canonical(row.sourceUrl),observed=ChatGPTGoalPolicy.canonical(row.observedTabUrl),wire=typeof requestWireSource==='function'?requestWireSource(row):null;
            if(wire&&(wire!==url||row.wireUserId!==fence.userId))return null;
            const boundSource=source===url||!source&&(!row.sourceUrl||row.sourceUrl==='https://chatgpt.com/')&&observed===url||
              rootAnchor&&row.sourceUrl==='https://chatgpt.com/'&&!row.operationId;
            if(row.kind!=='request.started'||row.tabId!==tabId||!boundSource||
                row.requestId!==fence.requestId||row.eventAt!==fence.startedAt)return null;
          } else if(row.kind==='request.started') {
            const source=ChatGPTGoalPolicy.canonical(row.sourceUrl),observed=ChatGPTGoalPolicy.canonical(row.observedTabUrl),wire=typeof requestWireSource==='function'?requestWireSource(row):null;
            if(row.tabId===tabId||source===url||observed===url||wire===url||!source&&!observed&&!foreignRequests.has(sequence))return null;
          }
          if(rootAnchor&&sequence===rootProof.allocationSequence) {
            if(row.kind!=='tab.updated'||row.tabId!==tabId||row.operationId||ChatGPTGoalPolicy.canonical(row.changes?.url)!==url)return null;
            allocationSeen=true;
          }
        }
      }
      if(!allocationSeen||journalFailure||(await chrome.storage.local.get(JOURNAL_META))[JOURNAL_META]?.sequence!==head)return null;
      return head;
    };
    const receipt=await latestRequestReceipt(tabId),head=await readRange(fence.requestSequence,fence.requestSequence);
    const missingReceipt=receipt===null||receipt===undefined;
    const capturedCheckpoint=missingReceipt&&goal.taskWait&&n.userSentAtMs===null&&typeof taskWaitCapturedManual==='function'?
      await completionCheckpointRead(tabId):null;
    const capturedWait=!!capturedCheckpoint&&taskWaitCapturedManual(goal,capturedCheckpoint,n,url,tabId,receipt,n.promptKey)&&
      capturedCheckpoint.requestId===fence.requestId&&capturedCheckpoint.startedAt===fence.startedAt&&
      capturedCheckpoint.requestSequence===fence.requestSequence&&goal.taskWait.userId===fence.userId;
    if(missingReceipt) {
      // Explicit Restore persisted this exact native/request fence. A lost
      // worker cache may observe it again; a conflicting receipt never may.
      if(!restoredObservation||!ingress||typeof goalRecoveryProof!=='function'||
          !capturedWait&&(!ChatGPTGoalPolicy.nativeTimeMatches(n.userSentAtMs,fence.startedAt)||
          !(n.nativeConversationId===new URL(url).pathname.split('/').at(-1)||/^local-chatgpt:[a-z0-9-]+$/.test(n.nativeConversationId||''))))return;
      completionProof=goalRecoveryProof([ingress],url);
      if(!completionProof())return;
    }
    if(head===null||!missingReceipt&&(receipt.requestId!==fence.requestId||receipt.startedAt!==fence.startedAt)||n.userId!==fence.userId||
        JSON.stringify(await latestRequestReceipt(tabId))!==JSON.stringify(receipt)||
        JSON.stringify(await goalController.get(url))!==JSON.stringify(goal))return;
    const [last]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true]});
    const check=last?.result,finalHead=await readRange(head+1,head);
    if(!check?.ok||check.url!==url||check.isLatest!==true||check.isReadOnly!==false||check.generating!==false||
        check.hasError!==false||check.turnStatus!=='complete'||check.assistantCompleted!==true||check.assistantPhase!=='final_answer'||
        check.promptKey!==n.promptKey||check.userId!==n.userId||check.assistantKey!==n.assistantKey||
        check.goalResponse!==n.goalResponse||check.goalRawExact!==n.goalRawExact||check.goalMarkerPending!==n.goalMarkerPending||
        completionProof&&(!completionProof()||check.userSentAtMs!==n.userSentAtMs||check.nativeConversationId!==n.nativeConversationId)||
        capturedWait&&(check.nativeUserRequestIdentity!==true||check.lastUserSentAtMs!==null||check.userText!==n.userText||
          JSON.stringify(await completionCheckpointRead(tabId))!==JSON.stringify(capturedCheckpoint))||
        finalHead===null||JSON.stringify(await latestRequestReceipt(tabId))!==JSON.stringify(receipt)||
        JSON.stringify(await goalController.get(url))!==JSON.stringify(goal)||
        ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url||journalFailure||
        (await chrome.storage.local.get(JOURNAL_META))[JOURNAL_META]?.sequence!==finalHead)return;
  }
  return goalController.completion({url,tabId,completionKey,promptKey:n.promptKey,userId:n.userId,
    response:n.goalResponse||'',rawExact:n.goalRawExact===true,nativeMarkerPending:n.goalMarkerPending===true,nativeVerified:true,verifiedQueuedResumeFence:fence||null,
    ...(completionProof?{proofStillCurrent:completionProof}:{})});
}

// Recover only the old pre-navigation false block, and only after the exact
// previously submitted native turn has a final answer. A transport failure
// by itself is never evidence that the server stopped or completed the turn.
async function reconcileCompletedSourceHandoff(tabId,url) {
  const goalKey='chatgpt-goal:'+url,key=handoffKey(tabId),values=await chrome.storage.local.get([goalKey,key]);
  const goal=values[goalKey],handoff=values[key];
  if(goal?.phase!=='blocked'||goal.handoffTabId!==tabId||goal.handoffId!==handoff?.id||
      goal.preHandoffPhase!=='waiting'||goal.reason!=='Передача Goal остановлена: В исходном чате идёт генерация; переход отменён'||
      goal.operation||goal.manualPending||goal.manualOverride||goal.pauseRequested||goal.stopRequested||Date.now()>=goal.deadlineAt||
      handoff?.stage!=='failed'||handoff.reason!=='В исходном чате идёт генерация; переход отменён'||
      handoff.sourceUrl!==url||handoff.sendReceipt||!handoff.lastUserText)return {ok:false};
  const probe=async()=>(await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true]}))[0]?.result;
  const native=await probe();
  if(!native?.ok||native.url!==url||native.isLatest!==true||native.isReadOnly!==false||native.generating!==false||native.hasError||
      native.turnStatus!=='complete'||native.assistantCompleted!==true||native.assistantPhase!=='final_answer'||
      !native.assistantKey||!native.promptKey||!native.userId||native.userText!==handoff.lastUserText||
      !Number.isFinite(native.userSentAtMs))return {ok:false};
  const journal=await readJournal();
  if(!journal.ok||journal.storageError||journal.events.length!==journal.meta?.sequence||
      journal.events.some((event,index)=>event.sequence!==index+1))return {ok:false};
  const own=journal.events.filter(e=>e.tabId===tabId&&e.operationId===handoff.id),
    navigation=own.filter(e=>e.kind==='handoff.navigating'&&e.sourceUrl===url),
    failed=own.filter(e=>e.kind==='handoff.failed'&&e.reason===handoff.reason);
  if(navigation.length!==1||failed.length!==1||failed[0].sequence<=navigation[0].sequence||
      own.some(e=>['handoff.navigation_intent','handoff.navigation_clicked','handoff.sending','handoff.clicked',
        'handoff.sent','handoff.awaiting-confirmation','request.started'].includes(e.kind)||e.kind.startsWith('send.')))return {ok:false};
  const requests=journal.events.filter(e=>e.tabId===tabId&&e.sourceUrl===url&&e.kind==='request.started'&&
    e.operationId&&Number.isFinite(e.eventAt)&&Math.abs(e.eventAt-native.userSentAtMs)<=10000);
  if(requests.length!==1)return {ok:false};
  const request=requests[0],operation=journal.events.filter(e=>e.tabId===tabId&&e.operationId===request.operationId),
    sends=operation.filter(e=>e.kind==='send.dispatched'),confirmed=operation.filter(e=>e.kind==='retry.confirmed');
  if(!request.requestId||sends.length!==1||sends[0].text!==native.userText||confirmed.length!==1||
      !operation.some(e=>e.kind==='request.failed'&&e.requestId===request.requestId&&e.sequence>request.sequence&&e.sequence<navigation[0].sequence)||
      journal.events.some(e=>e.kind==='request.started'&&(e.tabId===tabId||e.sourceUrl===url)&&e.sequence>request.sequence))return {ok:false};
  const fresh=await probe(),current=await chrome.storage.local.get([goalKey,key]);
  if(!fresh?.ok||fresh.url!==url||fresh.isLatest!==true||fresh.isReadOnly!==false||fresh.generating!==false||fresh.hasError||fresh.turnStatus!=='complete'||
      fresh.assistantCompleted!==true||fresh.assistantPhase!=='final_answer'||fresh.userId!==native.userId||
      fresh.userText!==native.userText||fresh.userSentAtMs!==native.userSentAtMs||fresh.promptKey!==native.promptKey||
      fresh.assistantKey!==native.assistantKey||JSON.stringify(current[goalKey])!==JSON.stringify(goal)||
      JSON.stringify(current[key])!==JSON.stringify(handoff)||ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url)return {ok:false};
  // Recheck the journal after the native probe; any new source request wins.
  const last=await readJournal();
  if(!last.ok||last.storageError||last.events.length!==last.meta?.sequence||
      last.events.some((event,index)=>event.sequence!==index+1)||
      last.events.some(e=>e.kind==='request.started'&&(e.tabId===tabId||e.sourceUrl===url)&&e.sequence>request.sequence))return {ok:false};
  const restored=await goalController.handoffSourceCompleted({sourceUrl:url,handoffId:handoff.id,tabId,goalId:goal.id,
    oldPromptKey:goal.expectedPromptKey,promptKey:native.promptKey,userId:native.userId});
  if(!restored.ok)return restored;
  return await reconcileWaitingGoalAnswer(tabId,url)||{ok:true};
}

async function reconcileGoalPreparation(tabId,url) {
  const key='chatgpt-goal:'+url,goal=(await chrome.storage.local.get(key))[key],op=goal?.operation;
  if(goal?.phase!=='blocked'||!['reserved','intent'].includes(op?.status)||op.tabId!==tabId||goal.pauseRequested||goal.stopRequested||journalFailure)return;
  const ingress=journalIngressSnapshot(tabId,url);
  const proofStillCurrent=goalRecoveryProof([ingress],url),ingressChanged=()=>!proofStillCurrent();
  const scope={url,goalId:goal.id,operationId:op.id,tabIds:[tabId]};
  const ownGrant=entry=>entry?.kind==='goal.send_intent'&&entry.operationId===op.id&&
    entry.goalId===goal.id&&entry.chatUrl===url&&entry.consumed!==true;
  const foreignGrant=m=>Object.entries(m.active||{}).some(([owner,a])=>
    (a.operationId===op.id||a.chatUrl===url)&&!(Number(owner)===tabId&&ownGrant(a)));
  let restartBeforeGrant=false;
  // Only the verified operation suffix is retained; a missing best-effort
  // dispatch-failure audit cannot substitute for the no-grant proof.
  const proof=j=>{
    if(journalFailure||!j?.ok||j.storageError||j.verification?.kind!=='goal-operation-suffix'||j.verification.contiguous!==true||
        j.meta.active?.[tabId]&&!ownGrant(j.meta.active[tabId])||foreignGrant(j.meta))return false;
    const own=j.events.filter(e=>e.operationId===op.id),intents=own.filter(e=>e.kind==='goal.send_intent');
    const releases=own.filter(e=>e.kind==='goal.unsent_release');
    const released=intents.length===1&&releases.length===1&&!j.meta.active?.[tabId]&&
      releases[0].goalId===goal.id&&releases[0].tabId===tabId&&releases[0].sourceUrl===url&&
      releases[0].sequence>intents[0].sequence&&!foreignGrant(j.meta);
    const releaseSafe=!intents.length&&!releases.length||intents.length===1&&!releases.length&&ownGrant(j.meta.active?.[tabId])&&
      (restartBeforeGrant||own.some(e=>e.kind==='draft.not_clicked'&&e.sequence>intents[0].sequence))||released;
    return releaseSafe&&own.some(e=>e.kind==='goal.blocked')&&
      !own.some(e=>['send.authorized','send.dispatched','request.started'].includes(e.kind))&&
      !j.events.some(e=>e.kind==='request.started'&&(e.tabId===tabId||e.sourceUrl===url||e.observedTabUrl===url||
        !ChatGPTGoalPolicy.canonical(e.sourceUrl)&&!ChatGPTGoalPolicy.canonical(e.observedTabUrl)));
  };
  const noGrant=async j=>{
    const own=j.events.filter(e=>e.operationId===op.id),intents=own.filter(e=>e.kind==='goal.send_intent');
    restartBeforeGrant=false;
    if(intents.length===1&&ownGrant(j.meta.active?.[tabId])&&op.status==='intent'&&
        goal.reason==='Неподтверждённая отправка пережила перезапуск; автоматический повтор запрещён'&&
        op.baselineKey&&op.baselineKey===goal.expectedPromptKey&&
        !own.some(e=>['draft.saved','draft.replaced','goal.clicked','goal.confirmed'].includes(e.kind))) {
      // A worker restart can leave a journaled but unconsumed intent before
      // any draft was touched. Reconcile only the exact completed previous
      // turn and an empty composer; a timeout alone is never evidence.
      const [turn,editor]=await Promise.all([
        chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true]}),
        chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:controlChatComposer,args:[{action:'inspect-empty-retry',text:'',url}]})
      ]);
      const n=turn[0]?.result;
      restartBeforeGrant=n?.ok===true&&n.isLatest===true&&n.isReadOnly===false&&n.promptKey===op.baselineKey&&
        !!n.userId&&n.turnStatus==='complete'&&n.generating===false&&n.hasError===false&&
        n.assistantCompleted===true&&n.assistantPhase==='final_answer'&&editor[0]?.result?.ok===true;
    }
    return proof(j);
  };
  const writer=journalQueue;await writer.catch(()=>{});
  if(journalFailure||ingressChanged())return;
  let journal;try{journal=await ChatGPTGoalRecoveryJournal.read(chrome.storage.local,scope);}catch(error){await goalController.recordJournalRecoveryFailure?.({url,tabId,expectedRecord:goal,errorCode:error?.code});return;}
  if(!await noGrant(journal)||ingressChanged())return;
  const ready=await chrome.tabs.sendMessage(tabId,{type:'CHATGPT_GOAL_READINESS',url});
  if(!ready?.ok||ready.idle!==true||ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url)return;
  let refreshed;try{refreshed=await ChatGPTGoalRecoveryJournal.refresh(chrome.storage.local,journal);}catch(error){await goalController.recordJournalRecoveryFailure?.({url,tabId,expectedRecord:goal,errorCode:error?.code});return;}
  if(!await noGrant(refreshed))return;
  let final;try{final=await ChatGPTGoalRecoveryJournal.refresh(chrome.storage.local,refreshed);}catch(error){await goalController.recordJournalRecoveryFailure?.({url,tabId,expectedRecord:goal,errorCode:error?.code});return;}
  if(!proof(final)||JSON.stringify((await chrome.storage.local.get(key))[key])!==JSON.stringify(goal)||
      ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url||journalFailure||ingressChanged())return;
  if(ownGrant(final.meta.active?.[tabId])) {
    await appendJournal({kind:'goal.unsent_release',sourceUrl:url,goalId:goal.id,operationId:op.id}, {id:tabId,url});
  }
  if(journalFailure||ingressChanged())return;
  return goalController.retryPreparation({url,tabId,id:goal.id,operationId:op.id,noGrantVerified:op.status==='intent',
    proofStillCurrent});
}
// Identity-only observation acknowledges this single consumed WAIT send;
// it supplies no assistant completion, checkpoint or notification evidence.
async function nativeTaskWaitSendAck(record,request,url,tabId) {
  const op=record?.operation,wait=record?.taskWait;
  if(typeof inspectNativeTaskWait!=='function'||wait?.nativeOnly!==true||op?.waitId!==wait.id||
      !['intent','clicked'].includes(op.status)||op.tabId!==tabId||request?.operationId!==op.id)return null;
  const ingress=goalRecoveryProof([journalIngressSnapshot(tabId,url)],url),expiresAt=Date.now()+3000;
  const cp=await completionCheckpointRead(tabId),signature=JSON.stringify(request),userId=cp?.submittedUserId;
  if(cp?.schema!==1||cp.state!=='active'||cp.url!==url||cp.requestId!==request.requestId||cp.startedAt!==request.startedAt||
      typeof userId!=='string'||!/^[a-z0-9-]{16,64}$/i.test(userId)||request.submittedUserId!==undefined&&request.submittedUserId!==userId||cp.nativeUserId&&cp.nativeUserId!==userId||
      !Number.isSafeInteger(cp.requestSequence)||cp.requestSequence<1)return null;
  let journal;try {journal=await ChatGPTGoalRecoveryJournal.read(chrome.storage.local,{url,goalId:record.id,operationId:op.id,tabIds:[tabId]});}catch{return null;}
  const own=journal.events.filter(e=>e.operationId===op.id),one=kind=>{const rows=own.filter(e=>e.kind===kind);return rows.length===1?rows[0]:null;};
  const intent=one('goal.send_intent'),grant=one('send.authorized'),sent=one('send.dispatched'),post=one('request.started'),active=journal.meta.active?.[tabId];
  if(!intent||!grant||!sent||!post||active?.operationId!==op.id||active.consumed!==true||
      own.some(e=>e.tabId!==tabId||!(e.sourceUrl===url||e.kind==='request.started'&&
        [undefined,null,'','https://chatgpt.com/'].includes(e.sourceUrl)&&e.observedTabUrl===url)||e.goalId&&e.goalId!==record.id)||
      intent.goalId!==record.id||intent.text!==op.text||grant.text!==op.text||
      grant.text!==(sent.requestedText===undefined?sent.text:sent.requestedText)||
      post.requestId!==request.requestId||post.eventAt!==request.startedAt||post.sequence!==cp.requestSequence||
      !(intent.sequence<grant.sequence&&grant.sequence<sent.sequence&&grant.sequence<post.sequence)||
      typeof sent.text!=='string'||!sent.text)return null;
  const wire=typeof requestWireSource==='function'?requestWireSource(post):null,typed=journal.events.find(e=>e.sequence===cp.sourceBindingSequence);
  if(wire&&(wire!==url||post.wireUserId!==userId))return null;
  const typedSource=typed?.kind==='request.source_bound'&&typed.schema===1&&typed.tabId===tabId&&typed.operationId===op.id&&
    typed.sequence>post.sequence&&typed.requestSequence===post.sequence&&typed.requestId===post.requestId&&typed.startedAt===post.eventAt&&
    typed.sourceUrl===url&&typed.userId===userId&&typed.proof==='captured-native-user';
  const expected={mode:'user-identity',userId:userId,userTexts:[...new Set([sent.text,op.text])],
    requestId:request.requestId,requestSequence:post.sequence,startedAt:request.startedAt,
    ...(wire===url&&post.wireUserId===userId||typedSource?{sourceProof:{kind:wire?'wire':'typed',url,userId:userId,
      requestId:request.requestId,requestSequence:post.sequence,startedAt:request.startedAt}}:{})};
  const probe=async()=>(await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectNativeTaskWait,args:[url,expected]}))[0]?.result;
  const n=await probe();
  const valid=value=>value?.ok===true&&value.nativeRequestIdentityOnly===true&&value.url===url&&value.isLatest===true&&value.isReadOnly===false&&
    value.nativeUserRequestIdentity===true&&value.userId===userId&&expected.userTexts.includes(value.userText)&&
    Number.isFinite(value.userSentAtMs)&&value.userSentAtMs===value.lastUserSentAtMs&&ChatGPTGoalPolicy.nativeTimeMatches(value.userSentAtMs,request.startedAt)&&
    typeof value.promptKey==='string'&&value.promptKey.startsWith(new URL(url).pathname+'|')&&value.promptKey!==op.baselineKey;
  if(!valid(n)||cp.promptKey&&cp.promptKey!==n.promptKey||cp.nativeUserSentAtMs!==undefined&&cp.nativeUserSentAtMs!==n.userSentAtMs||
      typedSource&&typed.nativeUserSentAtMs!==n.userSentAtMs||n.nativeConversationId!==new URL(url).pathname.split('/').at(-1)&&
      !(/^local-chatgpt:[a-z0-9-]+$/.test(n.nativeConversationId||'')&&expected.sourceProof))return null;
  if(/^local-chatgpt:/.test(n.nativeConversationId||''))expected.conversationAlias=n.nativeConversationId;
  const fresh=await probe();
  if(!valid(fresh)||['userId','userText','promptKey','userSentAtMs','nativeConversationId'].some(field=>fresh[field]!==n[field]))return null;
  let refreshed;try {refreshed=await ChatGPTGoalRecoveryJournal.refresh(chrome.storage.local,journal);}catch{return null;}
  if(JSON.stringify(refreshed.events)!==JSON.stringify(journal.events))return null;
  const meta=(await chrome.storage.local.get(JOURNAL_META))[JOURNAL_META],foreign=await ChatGPTGoalRecoveryJournal.foreignSuffixEvents({storage:chrome.storage.local,url,tabId,
    fence:{requestSequence:post.sequence,requestId:post.requestId,startedAt:post.eventAt,userId:n.userId},meta,goalId:record.id,operationId:op.id});
  const excluded=new Set(foreign.requestSequences);
  for(let first=post.sequence+1;first<=meta.sequence;first+=50) {
    const keys=Array.from({length:Math.min(50,meta.sequence-first+1)},(_,i)=>JOURNAL_PREFIX+String(first+i).padStart(12,'0')),rows=await chrome.storage.local.get(keys);
    for(let i=0;i<keys.length;i++) {
      const e=rows[keys[i]],source=ChatGPTGoalPolicy.canonical(e?.sourceUrl),observed=ChatGPTGoalPolicy.canonical(e?.observedTabUrl);
      if(!e||e.sequence!==first+i||e.previousWriteError||e.kind==='request.started'&&(e.tabId===tabId||source===url||observed===url||
          requestWireSource(e)===url||!source&&!observed&&!excluded.has(e.sequence)))return null;
    }
  }
  const live=()=>Date.now()<=expiresAt&&ingress()&&JSON.stringify(manualRequestReceiptsByTab.get(tabId)||null)===signature;
  if(!live()||JSON.stringify(await completionCheckpointRead(tabId))!==JSON.stringify(cp)||
      JSON.stringify((await chrome.storage.local.get('chatgpt-goal:'+url))['chatgpt-goal:'+url])!==JSON.stringify(record)||ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url)return null;
  return {native:n,checkpoint:cp,proof:live};
}
async function confirmNativeGoalSend({url,tabId,id,operationId,requestId,startedAt}) {
  const key='chatgpt-goal:'+url,record=(await chrome.storage.local.get(key))[key],op=record?.operation;
  // Another observer may already have committed this exact ACK while the
  // sender was waiting. Acknowledge it idempotently without another report,
  // click or completion; the sender can safely restore its saved draft.
  const alreadyConfirmed=value=>value?.id===id&&value.url===url&&value.lastConfirmedOperation?.id===operationId&&
    value.lastConfirmedOperation.tabId===tabId;
  if(alreadyConfirmed(record))return {ok:true,alreadyConfirmed:true};
  const sameOperation=value=>value?.id===id&&value.url===url&&value.operation?.id===operationId&&value.operation.tabId===tabId&&
    ['sending','clicked','blocked'].includes(value.phase)&&['intent','clicked'].includes(value.operation.status)&&
    value.operation.text===op?.text&&value.operation.baselineKey===op?.baselineKey&&!value.manualPending&&
    !(value.manualStartedAt>value.operation.createdAt);
  if(!sameOperation(record))return {ok:false,pending:false,error:'Операция Goal изменилась'};
  const known=await latestRequestReceipt(tabId);
  const historicalProof=()=>typeof readGoalAckProof==='function'?readGoalAckProof(tabId,url,op):null;
  let proof=known?null:await historicalProof();
  const request=known||proof?.request;
  const matches=known=>known?.operationId===operationId&&known.requestId===requestId&&known.startedAt===startedAt&&typeof requestId==='string'&&requestId&&
    Number.isFinite(startedAt)&&startedAt>=op.createdAt&&(!known.url||ChatGPTGoalPolicy.canonical(known.url)===url);
  if(!matches(request))return {ok:false,pending:true};
  const probe=async()=>(await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true]}))[0]?.result;
  let native=await probe();
  const waitAck=!native?.ok?await nativeTaskWaitSendAck(record,request,url,tabId):null;
  if(waitAck)native=waitAck.native;
  if(alreadyConfirmed((await chrome.storage.local.get(key))[key]))return {ok:true,alreadyConfirmed:true};
  // Exact live receipt/text/time already proves this ACK. Load the historical
  // serialization or click window only when that existing fallback is needed.
  if(!proof&&native?.ok&&native.url===url&&native.isLatest===true&&native.isReadOnly===false&&
      (!ChatGPTGoalPolicy.nativeTimeMatches(native.userSentAtMs,startedAt)||native.userText!==op.text&&native.userVisibleText!==op.text)) {
    proof=await historicalProof();
    if(proof)native=await probe(); // A slow history read must not reuse an earlier native snapshot.
    if(alreadyConfirmed((await chrome.storage.local.get(key))[key]))return {ok:true,alreadyConfirmed:true};
  }
  if(!native?.ok||native.url!==url||native.isLatest!==true||native.isReadOnly!==false||
      typeof native.userId!=='string'||!native.userId||typeof native.promptKey!=='string'||
      !native.promptKey.startsWith(new URL(url).pathname+'|')||native.promptKey===op.baselineKey||
      !Number.isFinite(native.userSentAtMs)||!(ChatGPTGoalPolicy.nativeTimeMatches(native.userSentAtMs,startedAt)||
        proof?.sendWindow&&native.userSentAtMs>=proof.sendWindow.notBefore&&native.userSentAtMs<=proof.sendWindow.notAfter)||
      (native.userText!==op.text&&native.userVisibleText!==op.text&&native.userText!==proof?.submittedText))return {ok:false,pending:true};
  const current=(await chrome.storage.local.get(key))[key],fresh=await latestRequestReceipt(tabId)||proof?.request;
  if(alreadyConfirmed(current))return {ok:true,alreadyConfirmed:true};
  if(!sameOperation(current)||current.phase!==record.phase||!matches(fresh)||ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url)
    return {ok:false,pending:false,error:'Goal или запрос изменились при подтверждении'};
  const result=await goalController.report({url,tabId,id,operationId,status:'confirmed',newPromptKey:native.promptKey,nativeConfirmed:true,
    ...(waitAck?{nativeWaitAckRecord:record,nativeWaitAckCheckpoint:waitAck.checkpoint,proofStillCurrent:waitAck.proof}:{})});
  if(result.ok&&typeof goalAckProofs!=='undefined')goalAckProofs.delete(operationId);
  if(result.ok&&!result.alreadyConfirmed&&native.turnStatus==='complete'&&native.generating===false&&!native.hasError&&
      native.assistantCompleted===true&&native.assistantPhase==='final_answer'&&native.assistantKey)
    await goalController.completion({url,tabId,completionKey:native.promptKey+'|'+native.assistantKey,
      promptKey:native.promptKey,userId:native.userId,response:native.goalResponse||'',
      rawExact:native.goalRawExact===true,nativeMarkerPending:native.goalMarkerPending===true,nativeVerified:true});
  return result;
}

// Process native submissions in ingress order so a slow first observation
// cannot lose an earlier clarification to a newer volatile request receipt.
const goalRequestObservations=new Map();
function observeSubmittedGoalRequest(tabId,observedRequest,request,submission,handoffSubmission) {
  const previous=goalRequestObservations.get(tabId)||Promise.resolve();
  const work=previous.catch(()=>{}).then(async()=>{
    const event=await observedRequest;
    if(event.operationId) {
      request.operationId=event.operationId;
      await bindRequestOperationReceipt(tabId,request.requestId,request.startedAt,event.operationId);
      const transfer=(await chrome.storage.local.get(handoffKey(tabId)))[handoffKey(tabId)];
      const posted=handoffSubmission===undefined?submission:handoffSubmission;
      if(transfer?.id===event.operationId&&posted?.userId&&
          posted.userText===(transfer.nativeSubmissionSeed?.submittedText||transfer.prompt)&&
          request.requestId===event.requestId&&request.startedAt===event.eventAt)
        await handleHandoffMessage({type:'HANDOFF_REQUEST_WITNESS',id:transfer.id,submittedText:posted.userText,
          witness:{tabId,operationId:transfer.id,requestId:request.requestId,startedAt:request.startedAt,
            submittedUserId:posted.userId,submittedText:posted.userText,url:event.sourceUrl,exactPrompt:true}},tabId);
    } else {
      const pending=await goalController.composerGet({tabId:tabId});
      if(pending?.phase==='intent'&&pending.request&&pending.request.requestId!==request.requestId)
        await goalController.composerFollowup({tabId:tabId,requestId:request.requestId,startedAt:request.startedAt,url:event.sourceUrl,submission:submission});
      else if(['armed','intent'].includes(pending?.phase))await goalController.composerRequest({tabId:tabId,armId:pending.id,
        requestId:request.requestId,startedAt:request.startedAt,url:event.sourceUrl,submission:submission});
      else if(pending?.phase==='bound'&&typeof goalController.composerObserveBlockedRequest==='function')await goalController.composerObserveBlockedRequest({tabId:tabId,
        requestId:request.requestId,startedAt:request.startedAt,url:event.sourceUrl,submission:submission});
    }
    if(!event.operationId)await stageObservedGoalFollowup(tabId,event,request,submission);
  });
  goalRequestObservations.set(tabId,work);
  return work.finally(()=>{if(goalRequestObservations.get(tabId)===work)goalRequestObservations.delete(tabId);});
}

// Submitted-body evidence survives a missed UI click. It can stage an update
// to an existing Goal only; the normal native binding still gates completion.
async function reconcileUnstagedGoalFollowups(tabId,url) {
  const observed=await goalController.get(url),key='chatgpt-goal:'+url;
  const goal=(await chrome.storage.local.get(key))[key],op=goal?.operation,baseline=goal?.lastConfirmedOperation;
  if(!observed||observed.id!==goal?.id)return;
  const blocked=goal?.phase==='blocked'&&op?.status==='reserved'&&op.tabId===tabId;
  if(!goal||!(goal.phase==='waiting'&&!op||blocked)||goal.manualPending||goal.manualOverride||
      goal.stopRequested||goal.pauseRequested||goal.handoffPending||!goal.expectedPromptKey||
      !baseline?.id||!Number.isInteger(baseline.tabId)||Date.now()>=goal.deadlineAt||journalFailure)return;
  const receipt=await latestRequestReceipt(tabId),receiptSignature=JSON.stringify(receipt);
  if(!receipt?.requestId||receipt.operationId||!receipt.submittedUserId||!Number.isFinite(receipt.startedAt)||
      receipt.url&&ChatGPTGoalPolicy.canonical(receipt.url)!==url)return;
  const owners=new Set([tabId,baseline.tabId,...(blocked?[op.tabId]:[])]);
  const ingress=journalIngressSnapshot(tabId,url);
  const proofStillCurrent=goalRecoveryProof([ingress],url,owners);
  const writer=journalQueue;await writer.catch(()=>{});
  if(!proofStillCurrent())return;
  const scope={url,goalId:goal.id,operationId:blocked?op.id:baseline.id,
    ...(blocked?{baselineOperationId:baseline.id}:{}),tabIds:[...owners]};
  let journal;try{journal=await ChatGPTGoalRecoveryJournal.read(chrome.storage.local,scope);}catch(error){await goalController.recordJournalRecoveryFailure?.({url,tabId,expectedRecord:goal,errorCode:error?.code});return;}
  const noGrant=j=>{
    if(Object.entries(j.meta.active||{}).some(([owner,a])=>owners.has(Number(owner))||
        a.operationId===baseline.id||blocked&&a.operationId===op.id||a.chatUrl===url||a.sourceUrl===url))return false;
    if(!blocked)return true;
    const own=j.events.filter(e=>e.operationId===op.id);
    return own.some(e=>e.kind==='goal.blocked')&&
      !own.some(e=>e.tabId!==op.tabId||e.sourceUrl!==url||e.goalId&&e.goalId!==goal.id||
        ['goal.send_intent','send.authorized','send.dispatched','request.started','goal.clicked','goal.confirmed'].includes(e.kind))&&
      !Object.entries(j.meta.active||{}).some(([owner,a])=>Number(owner)===tabId||
        a.operationId===op.id||a.chatUrl===url||a.sourceUrl===url);
  };
  if(!noGrant(journal)||!proofStillCurrent())return;
  const own=journal.events.filter(e=>e.operationId===baseline.id&&e.tabId===baseline.tabId&&e.sourceUrl===url);
  const grants=own.filter(e=>e.kind==='send.authorized'),sends=own.filter(e=>e.kind==='send.dispatched'),
    requests=own.filter(e=>e.kind==='request.started'),confirmed=own.filter(e=>e.kind==='goal.confirmed'&&e.goalId===goal.id);
  if(grants.length!==1||sends.length!==1||requests.length!==1||confirmed.length!==1||
      typeof sends[0].text!=='string'||!sends[0].text||!requests[0].requestId||!Number.isFinite(requests[0].eventAt)||
      !Number.isFinite(grants[0].recordedAt)||!Number.isFinite(sends[0].recordedAt)||sends[0].recordedAt<grants[0].recordedAt||
      !(grants[0].sequence<sends[0].sequence&&grants[0].sequence<requests[0].sequence&&
        sends[0].sequence<confirmed[0].sequence&&requests[0].sequence<confirmed[0].sequence)||
      !(confirmed[0].promptKey===goal.expectedPromptKey||goal.confirmedPromptBinding?.operationId===baseline.id||
        goal.manualSupplementBinding?.promptKey===goal.expectedPromptKey))return;
  const probe=async args=>(await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args}))[0]?.result;
  const baselineReceipt=await readRequestReceipt(baseline.tabId,{requestId:requests[0].requestId,startedAt:requests[0].eventAt});
  if(baselineReceipt&&(baselineReceipt.requestId!==requests[0].requestId||baselineReceipt.startedAt!==requests[0].eventAt||
      baselineReceipt.operationId!==baseline.id||!baselineReceipt.submittedUserId||
      baselineReceipt.url&&ChatGPTGoalPolicy.canonical(baselineReceipt.url)!==url))return;
  let historical=baselineReceipt?await probe([url,true,null,baselineReceipt.startedAt,null,sends[0].text]):null;
  if(!historical?.ok)historical=await probe([url,true,null,{notBefore:grants[0].recordedAt,notAfter:sends[0].recordedAt,
    userText:sends[0].text,submittedText:sends[0].requestedText},null,sends[0].text]);
  if(!historical?.ok&&['historical-user-not-rendered','historical-user-ambiguous'].includes(historical?.reason)) {
    // This operation is already durably confirmed, never an unknown send ACK.
    // Bind the mounted current user before reading a virtualized prior baseline.
    const current=await probe([url,true]);
    if(!current?.ok||current.url!==url||current.isLatest!==true||current.isReadOnly!==false||
        current.userId!==receipt.submittedUserId||typeof current.userText!=='string'||!current.userText.trim()||
        !Number.isFinite(current.userSentAtMs)||Math.abs(current.userSentAtMs-receipt.startedAt)>10000)return;
    const bound=await probe([url,true,null,receipt.startedAt,null,current.userText]);
    if(!bound?.ok||bound.url!==url||bound.isLatest!==true||bound.isReadOnly!==false||bound.historicalUserBound!==true||
        bound.nativeConversationId!==current.nativeConversationId||bound.userId!==current.userId||
        bound.promptKey!==current.promptKey||bound.userText!==current.userText||bound.userSentAtMs!==current.userSentAtMs||
        !Array.isArray(bound.recoveryTimeline))return;
    const candidates=bound.recoveryTimeline.filter(user=>[sends[0].text,sends[0].requestedText].includes(user.userText)&&
      Number.isFinite(user.userSentAtMs)&&Math.abs(user.userSentAtMs-requests[0].eventAt)<=10000&&
      (!baselineReceipt||user.userId===baselineReceipt.submittedUserId));
    if(candidates.length!==1)return;
    historical={...bound,...candidates[0]};
  }
  const timeline=historical?.recoveryTimeline;
  if(!historical?.ok||historical.url!==url||historical.historicalUserBound!==true||historical.isReadOnly!==false||
      !(historical.nativeConversationId===new URL(url).pathname.split('/').at(-1)||
        /^local-chatgpt:[a-z0-9-]+$/.test(historical.nativeConversationId||''))||
      !historical.userId||baselineReceipt&&historical.userId!==baselineReceipt.submittedUserId||
      ![sends[0].text,sends[0].requestedText].includes(historical.userText)||!Array.isArray(timeline))return;
  const index=timeline.findIndex(item=>item.userId===historical.userId);
  if(index<0||timeline.filter(item=>item.userId===historical.userId).length!==1)return;
  const tail=timeline.slice(index+1),later=journal.events.filter(e=>e.kind==='request.started'&&e.sequence>requests[0].sequence);
  if(!tail.length||tail.length!==later.length||tail.length>100||new Set(later.map(e=>e.requestId)).size!==later.length)return;
  const supplements=[];
  for(let i=0;i<tail.length;i++) {
    const user=tail[i],request=later[i],source=ChatGPTGoalPolicy.canonical(request.sourceUrl),observed=ChatGPTGoalPolicy.canonical(request.observedTabUrl);
    const knownSource=source===url||!source&&(!request.sourceUrl||request.sourceUrl==='https://chatgpt.com/')&&observed===url;
    if(!knownSource||request.operationId||!Number.isInteger(request.tabId)||!request.requestId||!Number.isFinite(request.eventAt)||
        request.eventAt<=(i?later[i-1].eventAt:requests[0].eventAt)||!user.userId||typeof user.userText!=='string'||
        !user.userText.trim()||user.userText.length>10000||!Number.isFinite(user.userSentAtMs)||
        Math.abs(user.userSentAtMs-request.eventAt)>10000||typeof user.promptKey!=='string'||
        !user.promptKey.startsWith(new URL(url).pathname+'|')||tail.filter(item=>item.userId===user.userId).length!==1)return;
    owners.add(request.tabId);
    const known=(goal.supplements||[]).find(item=>item.userId===user.userId||item.requestId===request.requestId);
    if(known) {
      if(known.userId!==user.userId||known.requestId!==request.requestId||known.startedAt!==request.eventAt||
          known.userSentAtMs!==user.userSentAtMs||(known.userText||known.text)!==user.userText)return;
    } else supplements.push({...user,text:user.userText,tabId:request.tabId,requestId:request.requestId,
      startedAt:request.eventAt,eventAt:request.eventAt});
  }
  if(!supplements.length||!proofStillCurrent())return;
  const latest=await probe([url,true]),last=tail.at(-1),lastRequest=later.at(-1);
  const sameLatest=n=>n?.ok===true&&n.url===url&&n.isLatest===true&&n.isReadOnly===false&&
    typeof n.hasError==='boolean'&&
    n.userId===last.userId&&n.promptKey===last.promptKey&&n.userText===last.userText&&n.userSentAtMs===last.userSentAtMs;
  if(!sameLatest(latest)||receipt.requestId!==lastRequest.requestId||receipt.startedAt!==lastRequest.eventAt||
      receipt.submittedUserId!==latest.userId||Math.abs(receipt.startedAt-latest.userSentAtMs)>10000)return;
  // Adopting already-sent work never touches the editor. Even an errored
  // final answer can release a positively unspent reservation for recovery.
  if(blocked&&(latest.generating!==false||latest.turnStatus!=='complete'||
      latest.assistantCompleted!==true||latest.assistantPhase!=='final_answer'))return;
  const fresh=await probe([url,true]);
  let final;try{final=await ChatGPTGoalRecoveryJournal.refresh(chrome.storage.local,journal);}catch(error){await goalController.recordJournalRecoveryFailure?.({url,tabId,expectedRecord:goal,errorCode:error?.code});return;}
  const relevant=value=>value.events.filter(e=>e.operationId===baseline.id||blocked&&e.operationId===op.id||e.kind==='request.started');
  if(!sameLatest(fresh)||!noGrant(final)||JSON.stringify(relevant(final))!==JSON.stringify(relevant(journal))||
      JSON.stringify(await latestRequestReceipt(tabId))!==receiptSignature||JSON.stringify((await chrome.storage.local.get(key))[key])!==JSON.stringify(goal)||
      ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url||!proofStillCurrent())return;
  return goalController.adoptObservedManuals({url,tabId,expectedRecord:goal,supplements,
    latest:{userId:fresh.userId,promptKey:fresh.promptKey,userText:fresh.userText,userSentAtMs:fresh.userSentAtMs},
    queuedResumeFence:{requestSequence:lastRequest.sequence,requestId:lastRequest.requestId,startedAt:lastRequest.eventAt,userId:last.userId},
    nativeVerified:true,noGrantVerified:blocked,proofStillCurrent});
}

async function stageObservedGoalFollowup(tabId,event,request,submission) {
  const url=ChatGPTGoalPolicy.canonical(event?.sourceUrl);
  if(!url||event.kind!=='request.started'||event.tabId!==tabId||event.requestId!==request.requestId||
      event.eventAt!==request.startedAt||!Number.isSafeInteger(event.sequence)||event.sequence<1||
      event.operationId||request.submittedUserId!==submission?.userId||!submission?.userId||typeof submission.userText!=='string'||
      !submission.userText.trim()||submission.userText.length>10000)return {ok:false};
  const goal=await goalController.get(url);
  if(!goal||!['waiting','paused','recovering'].includes(goal.phase)||goal.operation||goal.manualOverride||
      goal.stopRequested||goal.pauseRequested||goal.handoffPending||Date.now()>=goal.deadlineAt)return {ok:false};
  const known=[goal.manualStart,goal.manualSupplementBinding,goal.manualPending,...(goal.manualPendingQueue||[])];
  if(known.some(item=>item?.requestId===request.requestId&&item.startedAt===request.startedAt))return {ok:true,alreadyObserved:true};
  const result=await goalController.manual({url,tabId,requestId:request.requestId,startedAt:request.startedAt,
    eventAt:request.startedAt,text:submission.userText,baselineKey:goal.expectedPromptKey||'',
    submittedUserId:submission.userId,observedRecord:goal});
  if(result?.ok)void bindNativeManualSupplement(tabId,url).catch(()=>{});
  return result;
}

async function bindNativeManualSupplement(tabId,url) {
  // Drain persisted requests chronologically; never drop an older unbound
  // clarification when a newer request supersedes the volatile receipt.
  for(let count=0;count<100;count++) {
    const result=await bindNextNativeManualSupplement(tabId,url);
    if(result.pending||result.ok===false)return result;
    if(!(await goalController.get(url))?.manualPending)return result;
  }
  return {ok:true,pending:true};
}
async function bindNextNativeManualSupplement(tabId,url) {
  const record=await goalController.get(url),pending=record?.manualPending;
  if(!pending)return {ok:true,pending:false};
  if(pending.tabId!==tabId)return {ok:false,pending:true};
  const request=await latestRequestReceipt(tabId);
  if(request?.requestId!==pending.requestId||request.startedAt!==pending.startedAt||
      request.url&&ChatGPTGoalPolicy.canonical(request.url)!==url) {
    // A later automatic retry may supersede the request cache while a sent
    // user clarification still awaits adoption. Recover only its exact native
    // timestamp and rendered sent text, never the current composer draft.
    const [checked]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',
      func:inspectCompletedTurn,args:[url,true,null,pending.startedAt,null,pending.text]});
    const native=checked?.result,current=await goalController.get(url);
    if(!native?.ok||native.historicalUserBound!==true||native.isReadOnly!==false||native.url!==url||!native.userId||!native.promptKey||
        !Number.isFinite(native.userSentAtMs)||Math.abs(native.userSentAtMs-pending.startedAt)>10000||
        !ChatGPTGoalPolicy.submittedTextMatches(pending.text,native.userText,native.userVisibleText,pending.linkTargets)||
        current?.id!==record.id||JSON.stringify(current.manualPending)!==JSON.stringify(pending)||
        ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url)return {ok:false,pending:true};
    const bound=await goalController.manualBind({url,tabId,id:record.id,requestId:pending.requestId,
      startedAt:pending.startedAt,promptKey:native.promptKey,userId:native.userId,
      userText:native.userText,userVisibleText:native.userVisibleText,userSentAtMs:native.userSentAtMs,nativeVerified:true});
    return {ok:bound.ok,pending:!bound.ok};
  }
  const waiting=()=>({ok:true,pending:true});
  const [checked]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true]});
  const native=checked?.result;
  if(!native?.ok||native.isLatest!==true||native.isReadOnly!==false||!native.userId||
      !native.promptKey||!Number.isFinite(native.userSentAtMs)||typeof native.userText!=='string')return waiting();
  const fresh=await latestRequestReceipt(tabId);
  if(ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url||fresh?.requestId!==pending.requestId||fresh.startedAt!==pending.startedAt)return {ok:false,pending:true};
  const bound=await goalController.manualBind({url,tabId,id:record.id,requestId:pending.requestId,startedAt:pending.startedAt,
    promptKey:native.promptKey,userId:native.userId,userText:native.userText,userVisibleText:native.userVisibleText,
    userSentAtMs:native.userSentAtMs,nativeVerified:true});
  if(!bound.ok)return waiting();
  if(native.turnStatus==='complete'&&native.generating===false&&!native.hasError&&native.assistantCompleted===true&&native.assistantPhase==='final_answer'&&native.assistantKey)
    await goalController.completion({url,tabId,completionKey:native.promptKey+'|'+native.assistantKey,promptKey:native.promptKey,
      userId:native.userId,response:native.goalResponse||'',rawExact:native.goalRawExact===true,nativeMarkerPending:native.goalMarkerPending===true,nativeVerified:true});
  return {ok:true,pending:false};
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if(message?.type==='CHATGPT_JOURNAL_DOWNLOAD') {
    const source=ChatGPTGoalPolicy.canonical(sender.tab?.url),requested=ChatGPTGoalPolicy.canonical(message.url);
    const refuse=()=>{sendResponse?.({ok:false,error:'The chat changed. Open Goal settings in the chat whose log you need.'});return false;};
    if(sender.id!==chrome.runtime.id||sender.frameId!==0||!Number.isInteger(sender.tab?.id)||!source||source!==requested)return refuse();
    (async()=>{
      const live=await chrome.tabs.get(sender.tab.id);
      if(ChatGPTGoalPolicy.canonical(live.url)!==source)throw Error('The chat changed before preparing its log.');
      const chatId=new URL(source).pathname.split('/').at(-1);
      if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(chatId))throw Error('A saved chat is required to download its log.');
      // The existing extension page reads bounded storage batches directly;
      // journal payloads never cross runtime messaging or the ChatGPT page.
      await chrome.tabs.create({url:chrome.runtime.getURL('journal.html')+'?chat='+encodeURIComponent(chatId)+'&download=1',active:false,
        ...(Number.isInteger(live.windowId)?{windowId:live.windowId}:{})});
      return {ok:true};
    })().then(sendResponse).catch(error=>sendResponse?.({ok:false,error:String(error?.message||error)}));
    return true;
  }
  if(message?.type==='CHATGPT_GOAL_DIAGNOSTICS') {
    const source=ChatGPTGoalPolicy.pageUrl(sender.tab?.url);
    if(sender.frameId>0||!source||source!==ChatGPTGoalPolicy.pageUrl(message.url))return false;
    const storage=globalThis.ChatGPTStorage?.status?.();
    sendResponse({ok:true,version:chrome.runtime.getManifest().version,startupRecovered:journalStartupRecovered,startupStage:journalStartupStage,
      queue:goalController.diagnostics(),storage:{degraded:storage?.degraded===true,unknown:storage?.unknown===true}});
    return false; // Liveness only: no journal reads, stored records or send authority.
  }

  if(message?.type==='CHATGPT_HANDOFF_SUCCESSOR') {
    const url=messageChatUrl(message,sender);
    if(!url){sendResponse?.({ok:false});return false;}
    recoverHandoffSuccessor(sender.tab.id,url).then(sendResponse).catch(e=>sendResponse?.({ok:false,reason:String(e?.message||e)}));return true;
  }
  if(message?.type==='CHATGPT_GOAL_SUPPLEMENT_BIND') {
    const url=messageChatUrl(message,sender);
    if(!url){sendResponse?.({ok:false});return false;}
    bindNativeManualSupplement(sender.tab.id,url).then(sendResponse).catch(()=>sendResponse?.({ok:false,pending:true}));return true;
  }
  if(message?.type==='CHATGPT_GOAL_INLINE') {
    const receivedAt=Date.now();
    const tabId=sender.tab?.id,source=ChatGPTGoalPolicy.pageUrl(sender.tab?.url);
    const requested=ChatGPTGoalPolicy.pageUrl(message.url);
    const actions=['get','arm','disarm','intent','bind','restore','start','pause','resume','stop'];
    const temporarySource=ChatGPTGoalPolicy.temporaryPageUrl(sender.tab?.url);
    if(sender.frameId>0||typeof tabId!=='number'||!source&&!temporarySource||!requested||!actions.includes(message.action)) {
      sendResponse?.({ok:false,error:'Goal chat binding mismatch'});return false;
    }
    (async()=>{
      const liveTab=await chrome.tabs.get(tabId).catch(()=>null);
      // An explicit switch-off may already be in flight as its tab closes.
      // Its exact arm ID can still stop that same saved Goal; all other
      // actions require a live tab and route as before.
      if(!liveTab) {
        if(message.action==='disarm'&&typeof message.armId==='string'&&message.armId)
          return goalController.composerDisarm({tabId,armId:message.armId});
        if(message.action==='stop'&&source===requested&&ChatGPTGoalPolicy.canonical(requested)&&
            typeof message.goalId==='string'&&message.goalId)
          return goalController.control({action:'stop',url:requested,tabId,id:message.goalId});
        throw Error('Вкладка Goal закрыта');
      }
      const liveUrl=liveTab.url,live=ChatGPTGoalPolicy.pageUrl(liveUrl);
      // The unsaved root has no durable chat Goal. Its panel only observes
      // one persisted composer key; unrelated Goal journal writes must not
      // keep this read in the global mutation queue. This is never a send grant.
      if(message.action==='get'&&requested==='https://chatgpt.com/') {
        if(source!==requested||live!==requested)throw Error('Чат изменился');
        const composer=await goalController.composerObserve({tabId});
        const current=await chrome.tabs.get(tabId);
        if(ChatGPTGoalPolicy.pageUrl(current.url)!==requested)throw Error('Чат изменился');
        return {ok:true,tabId,url:live,record:null,composer};
      }
      const pending=await goalController.composerGet({tabId});
      const temporaryLive=ChatGPTGoalPolicy.temporaryPageUrl(liveUrl);
      const temporaryIntent=message.action==='intent'&&requested==='https://chatgpt.com/'&&pending?.url===requested&&
        pending?.id===message.armId&&pending?.phase==='armed'&&
        (source===requested||temporarySource)&&temporaryLive&&(!temporarySource||temporarySource===temporaryLive);
      const temporaryDisarm=message.action==='disarm'&&requested==='https://chatgpt.com/'&&pending?.url===requested&&
        pending?.id===message.armId&&['armed','intent'].includes(pending?.phase)&&
        (source===requested||temporarySource)&&temporaryLive&&(!temporarySource||temporarySource===temporaryLive);
      const allocatedIntent=['intent','bind'].includes(message.action)&&requested==='https://chatgpt.com/'&&
        pending?.url===requested&&Boolean(ChatGPTGoalPolicy.canonical(live));
      // Off belongs to the exact saved arm, even if the first send allocated
      // its permanent URL while the trusted click was already in flight.
      const allocatedDisarm=message.action==='disarm'&&requested==='https://chatgpt.com/'&&
        pending?.url===requested&&typeof message.armId==='string'&&message.armId&&pending.id===message.armId&&
        ['armed','intent','bound'].includes(pending.phase)&&Boolean(ChatGPTGoalPolicy.canonical(live))&&
        [requested,live].includes(source)&&(pending.phase!=='bound'||ChatGPTGoalPolicy.canonical(pending.binding?.url)===live);
      if((source!==requested||live!==requested)&&!allocatedIntent&&!allocatedDisarm&&!temporaryIntent&&!temporaryDisarm)throw Error('Чат изменился');
      let result;
      if(message.action==='bind')return bindNativeComposerGoal(tabId,live,message.armId);
      if(message.action==='restore')return restoreMissingComposerGoal(tabId,live,message.armId,true);
      if(message.action==='arm')result=await goalController.composerArm({tabId,url:live,rules:message.rules,
        maxContinuations:message.maxContinuations,maxMinutes:message.maxMinutes,armActionAt:message.armActionAt});
      else if(message.action==='disarm')result=await goalController.composerDisarm({tabId,armId:message.armId});
      else if(message.action==='intent')result=await goalController.composerIntent({tabId,url:requested,
        armId:message.armId,eventAt:message.eventAt,receivedAt,text:message.text,baselineKey:message.baselineKey,linkTargets:message.linkTargets});
      else if(message.action==='start') {
        if(!ChatGPTGoalPolicy.canonical(live))throw Error('Используйте Goal рядом с полем нового сообщения');
        return {...await goalController.start({url:live,tabId,goal:message.goal,rules:message.rules,
          maxContinuations:message.maxContinuations,maxMinutes:message.maxMinutes}),tabId,url:live};
      } else if(message.action!=='get') {
        if(!ChatGPTGoalPolicy.canonical(live))throw Error('Goal ещё ожидает первое сообщение');
        if(message.action==='resume') {
          let current=await goalController.get(live);
          if(message.goalId&&message.goalId!==current?.id)throw Error('Цель уже изменилась');
          if(current?.phase==='stopped'&&current.operation) {
            const id=current.id;
            const checked=current.operation.status==='reserved'?await reconcileStoppedGoalPreparation(tabId,live):
              await reconcileNativeGoalAcknowledgement(tabId,live,true);
            current=await goalController.get(live);
            if(current?.id!==id)throw Error('Цель уже изменилась');
            if(current.operation) {
              const messages={
                GOAL_ACK_HISTORY_UNAVAILABLE:'ChatGPT has not provided the earlier sent message needed for verification.',
                GOAL_ACK_HISTORY_MISMATCH:'The earlier sent message does not yet match the saved request.',
                GOAL_ACK_FOLLOWUPS_UNPROVEN:'Not all sent follow-ups could be verified.',
                GOAL_ACK_CHAT_CHANGED:'The chat changed during verification. Try Resume again.',
                GOAL_ACK_STATE_CHANGED:'The saved Goal or request changed during verification. Try Resume again.',
                GOAL_ACK_JOURNAL_UNAVAILABLE:'The activity log could not be verified.',
                GOAL_ACK_REQUEST_UNPROVEN:'The saved request could not be verified.',
                GOAL_ACK_CLICK_UNPROVEN:'The saved send receipt could not be verified.',
                GOAL_ACK_CLOCK_MISMATCH:'The saved request timing could not be verified.'
              };
              const errorCode=Object.hasOwn(messages,checked?.errorCode)?checked.errorCode:'GOAL_ACK_UNCONFIRMED';
              return {ok:false,errorCode,...(checked?.detailCode?{detailCode:checked.detailCode}:{}),
                error:(messages[errorCode]||'Previous send is still unconfirmed.')+' Goal and history were kept.'};
            }
          }
          if(current?.phase==='stopped'&&current.stoppedReconciliation&&!current.operation)return resumeReconciledStoppedGoal(tabId,live,current);
        }
        const controlled=await goalController.control({action:message.action,url:live,tabId,
          ...(['stop','resume'].includes(message.action)&&typeof message.goalId==='string'&&message.goalId?{id:message.goalId}:{})});
        if(controlled.record?.resumeRequested)void chrome.tabs.sendMessage(tabId,{type:'CHATGPT_HANDOFF_ROUTE_CHANGED'}).catch(()=>{});
        return {...controlled,tabId,url:live};
      }
      if(result?.ok===false)return result;
      const url=ChatGPTGoalPolicy.canonical(live);
      if(message.action==='get'&&url) {
        const record=await goalController.get(url);
        // The panel needs a current snapshot immediately. Slow page probes and
        // recovery keep running separately and publish changes through storage.
        setTimeout(async()=>{
          try {
            if(pending?.phase==='intent')await bindNativeComposerGoal(tabId,url,pending.id);
            if(typeof reconcileHandoffGoalTransfer==='function')await reconcileHandoffGoalTransfer(tabId,url);
            if(typeof reconcileBlockedManualHandoff==='function')await reconcileBlockedManualHandoff(tabId,url);
            if(typeof reconcileCompletedSourceHandoff==='function')await reconcileCompletedSourceHandoff(tabId,url);
            if(typeof reconcileNativeGoalAcknowledgement==='function')await reconcileNativeGoalAcknowledgement(tabId,url);
            if(typeof reconcileAcceptedHandoffGoal==='function')await reconcileAcceptedHandoffGoal(tabId,url);
            if(typeof reconcileGoalPreparation==='function')await reconcileGoalPreparation(tabId,url);
          } catch {}
        },0);
        return {ok:true,tabId,url:live,record,composer:pending};
      }
      return {ok:true,tabId,url:live,record:url?await goalController.get(url):null,
        composer:result?.record||await goalController.composerGet({tabId})};
    })().then(sendResponse).catch(error=>sendResponse({ok:false,error:String(error?.message||error)}));return true;
  }
  if(message?.type==='CHATGPT_GOAL_CONTROL') {
    if(sender.id!==chrome.runtime.id||sender.url!==chrome.runtime.getURL('popup.html')) {
      sendResponse?.({ok:false,error:'Goal управляется только из popup расширения'});
      return false;
    }
    (async()=>{
      const [tab]=await chrome.tabs.query({active:true,currentWindow:true});
      const url=ChatGPTGoalPolicy.canonical(tab?.url);
      if(typeof tab?.id!=='number'||!url)throw Error('Откройте сохранённый чат ChatGPT');
      if(message.action==='get')return {ok:true,record:await goalController.get(url),tabId:tab.id,url};
      if(message.expectedTabId!==tab.id||message.expectedUrl!==url)
        throw Error('Активный чат изменился после открытия popup; откройте меню расширения ещё раз');
      if(message.action==='start')return goalController.start({url,tabId:tab.id,goal:message.goal,rules:message.rules,
        maxContinuations:message.maxContinuations,maxMinutes:message.maxMinutes});
      return goalController.control({action:message.action,url,tabId:tab.id});
    })().then(sendResponse).catch(error=>sendResponse({ok:false,error:String(error?.message||error)}));
    return true;
  }
  if(['CHATGPT_GOAL_CONTEXT','CHATGPT_GOAL_CHECK','CHATGPT_GOAL_INTENT',
      'CHATGPT_GOAL_STATUS','CHATGPT_GOAL_MANUAL','CHATGPT_GOAL_RECOVER'].includes(message?.type)) {
    const tabId=sender.tab?.id,url=ChatGPTGoalPolicy.canonical(sender.tab?.url);
    if(sender.frameId>0||typeof tabId!=='number'||!url||
        ChatGPTGoalPolicy.canonical(message.url)!==url) {
      sendResponse?.({ok:false,error:'Goal chat binding mismatch'});
      return false;
    }
    const observeWaitingGoal=async(allowManualPending=false)=>{
      if(ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url)return false;
      const waiting=await goalController.get(url);
      return waiting?.phase==='waiting'&&!waiting.operation&&!waiting.manualOverride&&
        (!waiting.manualPending||allowManualPending&&waiting.manualPending.tabId===tabId)&&
        !waiting.pauseRequested&&!waiting.stopRequested&&Date.now()<waiting.deadlineAt;
    };
    (async()=>{
      if(ChatGPTGoalPolicy.canonical((await chrome.tabs.get(tabId)).url)!==url)return {ok:false};
      if(message.type==='CHATGPT_GOAL_RECOVER'){
        if(typeof reconcileHandoffGoalTransfer==='function')await reconcileHandoffGoalTransfer(tabId,url);
        const pending=await goalController.composerGet({tabId});
        if(pending?.phase==='intent') {
          if(ChatGPTGoalPolicy.canonical(url)){try{await bindNativeComposerGoal(tabId,url,pending.id);}catch{/* Keep a readable exact-body intent observable; never replay its original send. */}}
          const current=await goalController.composerGet({tabId});
          if(current?.phase==='bound'){const marker=await reconcileGoalMarker(tabId,url);if(marker)return marker;}
          return {ok:true,pending:current?.phase==='intent',armId:current?.id,
            canRetry:current?.phase==='intent'&&!current.requestCandidateAmbiguous&&Boolean(current.request?.requestId)&&
              Date.now()<current.request.startedAt+current.config.maxMinutes*60000};
        }
        if(typeof reconcileBlockedManualHandoff==='function')await reconcileBlockedManualHandoff(tabId,url);
        if(typeof reconcileCompletedSourceHandoff==='function')await reconcileCompletedSourceHandoff(tabId,url);
        const queued=typeof reconcileQueuedGoalResume==='function'?await reconcileQueuedGoalResume(tabId,url).catch(()=>({ok:true,pending:true,canRetry:true})):null;if(queued)return queued;
        if(typeof reconcileNativeGoalAcknowledgement==='function')await reconcileNativeGoalAcknowledgement(tabId,url);
        const marker=await reconcileGoalMarker(tabId,url);
        if(marker?.pending===true) {
          const current=await goalController.get(url);
          if(current?.phase==='paused'||current?.phase==='stopped'||current?.pauseRequested||current?.stopRequested)
            return {ok:true,pending:false,canRetry:false};
        }
        if(marker)return marker;
        // Accepted transfers have no expected prompt until their first answer
        // is consumed. Reuse their exact acceptance proof on every poll.
        const handoffAnswer=typeof reconcileAcceptedHandoffGoal==='function'?await reconcileAcceptedHandoffGoal(tabId,url):null;
        if(handoffAnswer?.pendingMarker)return {...handoffAnswer,pending:true,canRetry:true};
        if(handoffAnswer?.ok)return handoffAnswer;
        if(typeof reconcileUnstagedGoalFollowups==='function')await reconcileUnstagedGoalFollowups(tabId,url);
        const answer=await reconcileWaitingGoalAnswer(tabId,url);
        if(answer?.pendingMarker)return {...answer,pending:true,canRetry:true};
        if(answer?.ok)return answer;
        const goal=await goalController.get(url);
        const recoverableReservation=goal?.operation?.status==='reserved';
        const recoverableRestartIntent=goal?.operation?.status==='intent'&&
          goal.reason==='Неподтверждённая отправка пережила перезапуск; автоматический повтор запрещён';
        if(goal?.phase==='blocked'&&(recoverableReservation||recoverableRestartIntent)&&
            !goal.pauseRequested&&!goal.stopRequested&&!goal.manualPending&&!goal.manualOverride&&Date.now()<goal.deadlineAt) {
          const recovered=await reconcileGoalPreparation(tabId,url);
          if(!recovered?.ok)return {ok:true,pending:true,canRetry:true};
          return {ok:true};
        }
        // Unavailable native probes must not hide a persisted Goal. The
        // coordinator still enforces pending and unknown-send fences.
        const supplement=await bindNativeManualSupplement(tabId,url).catch(()=>({ok:false,pending:true}));
        // Retain observation of this tab's already-sent clarification. Pending
        // binding is never permission to release its send or manual fences.
        if(supplement?.pending===true&&await observeWaitingGoal(true))
          return {ok:true,pending:true,canRetry:true};
        await reconcileGoalPromptBinding(tabId,url).catch(()=>({ok:false}));
        const boundAnswer=await reconcileWaitingGoalAnswer(tabId,url);
        if(boundAnswer?.pendingMarker)return {...boundAnswer,pending:true,canRetry:true};
        if(boundAnswer?.ok)return boundAnswer;
        const recovered=await goalController.recoverTab({id:tabId,url});
        if(recovered?.ok&&(await goalController.get(url))?.taskWait)return recovered;
        // No native final answer yet is not a terminal recovery result. Keep
        // observing only the same active, unpaused waiting Goal; each future
        // pass repeats the native, journal and one-use send checks above.
        if(await observeWaitingGoal())
          return {ok:true,pending:true,canRetry:true};
        return recovered;
      }
      if(message.type==='CHATGPT_GOAL_CONTEXT'){
        await bindNativeManualSupplement(tabId,url);
        // Handoff may precede the next Goal poll. Observe already-sent manual
        // requests before copying its context; this path never dispatches.
        await reconcileUnstagedGoalFollowups(tabId,url);
        return {ok:true,...await goalController.contextSnapshot(url)};
      }
      if(message.type==='CHATGPT_GOAL_CHECK')return goalController.check({
        url,tabId,id:message.goalId,operationId:message.operationId});
      if(message.type==='CHATGPT_GOAL_INTENT')return goalController.intent({
        url,tabId,id:message.goalId,operationId:message.operationId,text:message.text,baselineKey:message.baselineKey});
      if(message.type==='CHATGPT_GOAL_STATUS'&&message.status==='confirmed')return confirmNativeGoalSend({
        url,tabId,id:message.goalId,operationId:message.operationId,requestId:message.requestId,startedAt:message.startedAt});
      if(message.type==='CHATGPT_GOAL_STATUS')return goalController.report({
        url,tabId,id:message.goalId,operationId:message.operationId,status:message.status,
        reason:message.reason,newPromptKey:message.newPromptKey});
      return goalController.manual({url,tabId});
    })().then(sendResponse).catch(async error=>{
      // A temporary native-probe failure must not silently turn off an
      // otherwise active Goal's bounded observation loop.
      if(message.type==='CHATGPT_GOAL_RECOVER'){
        try{if(await observeWaitingGoal()){sendResponse({ok:true,pending:true,canRetry:true});return;}}catch{}
      }
      sendResponse({ok:false,error:String(error?.message||error)});
    });
    return true;
  }
  if (['CHATGPT_HANDOFF_TITLE_INFO','CHATGPT_HANDOFF_RENAME_RECOVER'].includes(message?.type)) {
    if (sender.id!==chrome.runtime.id || sender.url!==chrome.runtime.getURL('popup.html')) {
      sendResponse({ok:false,reason:'Восстановление доступно только из меню расширения'});
      return false;
    }
    (async()=>{
      const unavailable=()=>message.type==='CHATGPT_HANDOFF_TITLE_INFO'?{ok:true,available:false}:
        {ok:false,reason:'Восстановление больше недоступно; откройте меню расширения заново'};
      const [tab]=await chrome.tabs.query({active:true,currentWindow:true});
      const targetUrl=ChatGPTHandoffTitle.chatUrl(tab?.url);
      if(typeof tab?.id!=='number'||!targetUrl)return unavailable();
      const record=(await chrome.storage.local.get(handoffKey(tab.id)))[handoffKey(tab.id)];
      let alias='';
      try {
        const oldTarget=new URL(record?.targetUrl);
        const match=oldTarget.pathname.match(/^\/c\/([^/]+)\/?$/);
        const value=match&&decodeURIComponent(match[1]);
        if(oldTarget.origin==='https://chatgpt.com'&&/^local-chatgpt:[a-z0-9-]+$/.test(value||''))alias=value;
      } catch {}
      if(typeof record?.id!=='string'||!record.id||record.stage!=='sent'||record.titleStatus!=='failed'||!alias||
          record.titleReason!=='Открыт другой чат; переименование отменено'||
          Object.hasOwn(record,'previousTitle')||Object.hasOwn(record,'titleSaveStartedAt'))return unavailable();
      try {ChatGPTHandoffTitle.confirm(record.naming,targetUrl);} catch {return unavailable();}
      const info={ok:true,available:true,operationId:record.id,tabId:tab.id,targetUrl,desiredTitle:record.naming.title};
      if(message.type==='CHATGPT_HANDOFF_TITLE_INFO')return info;
      // Bind the explicit click to the title and destination shown by this
      // popup. A switched tab or replaced handoff needs a fresh user action.
      if(message.operationId!==info.operationId||message.tabId!==info.tabId||message.targetUrl!==info.targetUrl||message.desiredTitle!==info.desiredTitle) {
        return {ok:false,reason:'Чат или название изменились; откройте меню расширения заново'};
      }
      return renameSavedHandoff(tab.id,record.id,{recoverTemporaryTarget:true});
    })().then(sendResponse).catch(error=>sendResponse({ok:false,reason:String(error.message||error)}));
    return true;
  }
  if (message?.type==='CHATGPT_RETRY_STATE') {
    if (!sender.tab?.url?.startsWith('https://chatgpt.com/') || sender.frameId>0 || !message.url?.startsWith('https://chatgpt.com/')) return;
    const url=retryDraftUrl(message.url);
    if(!url||retryDraftUrl(sender.tab.url)!==url)return;
    recoverNoClickRetry(sender.tab.id,url).then(state=>state?.blocked?recoverLateRetry(sender.tab.id,url):recoverCancelledReasoningRetry(sender.tab.id,url)).then(state=>sendResponse({ok:true,state})).catch(error=>sendResponse({ok:false,error:String(error.message||error)}));
    return true;
  }
  if(['CHATGPT_RETRY_DRAFT_GET','CHATGPT_RETRY_DRAFT_CLAIM'].includes(message?.type)) {
    const url=retryDraftUrl(message.url),tabId=sender.tab?.id;
    if(sender.frameId>0||typeof tabId!=='number'||!url||retryDraftUrl(sender.tab.url)!==url){sendResponse?.({ok:false});return false;}
    (async()=>{
      if(retryDraftUrl((await chrome.tabs.get(tabId)).url)!==url)return {ok:false};
      if(message.type==='CHATGPT_RETRY_DRAFT_GET'){
        if(!await restoreAcceptedRetryDraft(tabId,url).catch(()=>false))
          await restoreUnknownRetryDraft(tabId,url).catch(()=>false);
        return {ok:true,record:await readRetryDraft(url)};
      }
      return claimRetryDraft(url,message.operationId,message.savedSequence,sender.tab);
    })().then(sendResponse).catch(()=>sendResponse?.({ok:false,claimed:false}));
    return true;
  }
  if (message?.type==='CHATGPT_HANDOFF_RENAME') {
    if (!sender.tab?.url?.startsWith('https://chatgpt.com/') || sender.frameId>0) return;
    renameSavedHandoff(sender.tab.id,message.id).then(sendResponse).catch(error=>sendResponse({ok:false,reason:String(error.message||error)}));
    return true;
  }
  if (message?.type === 'CHATGPT_WAIT') {
    if (!sender.tab?.url?.startsWith('https://chatgpt.com/') || sender.frameId > 0) return;
    const delay = Number.isFinite(message.delayMs) ? Math.max(20,Math.min(3000,message.delayMs)) : 250;
    setTimeout(()=>sendResponse({ok:true}),delay);
    return true;
  }
  if (message?.type === 'CHATGPT_STOP_RECOVERY') {
    const url=messageChatUrl(message,sender);
    if(!url||!message.operationId||typeof message.promptKey!=='string'||!message.promptKey||typeof message.attemptId!=='string'){
      sendResponse?.({ok:false,reason:'Не подтверждён запрос для остановки'});return false;
    }
    const refuse=async reason=>{await appendJournal({kind:'recovery.stop_refused',operationId:message.operationId,sourceUrl:url,attemptId:message.attemptId,requestId:message.requestId,reason},sender.tab);return {ok:false,reason};};
    const matches=request=>!request||String(request.startedAt)===message.attemptId&&(!request.requestId||request.requestId===message.requestId)&&(!request.url||request.url===url);
    (async()=>{
      const initial=await latestRequestReceipt(sender.tab.id);
      if(!matches(initial))return refuse('Запрос перед остановкой изменился');
      await appendJournal({kind:'recovery.stop_intent',operationId:message.operationId,sourceUrl:url,attemptId:message.attemptId,requestId:message.requestId,promptKey:message.promptKey,recoveryBinding:message.recoveryBinding||null},sender.tab);
      const [runtime]=await chrome.scripting.executeScript({target:{tabId:sender.tab.id},world:'ISOLATED',func:()=>({attemptId:globalThis.__chatgptNotifierAttemptId||'',requestId:globalThis.__chatgptNotifierRequestId||null})});
      const tab=await chrome.tabs.get(sender.tab.id),current=manualRequestReceiptsByTab.get(sender.tab.id)||null;
      if(ChatGPTHandoffTitle.chatUrl(tab.url)!==url||current!==initial||!matches(current)||
          runtime?.result?.attemptId!==message.attemptId||(runtime.result.requestId||null)!==(message.requestId||null))return refuse('Запрос перед остановкой изменился');
      const results=await chrome.scripting.executeScript({target:{tabId:sender.tab.id},world:'MAIN',func:inspectChatError,
        args:[message.alertIndex,false,'stop-recovery',message.url,message.promptKey,message.recoveryBinding||null]});
      let result=results[0]?.result || {ok:false,reason:'Нет подтверждения остановки'};
      if(result.needsIdleProof===true)result=await proveInactiveRecoveryIdle(sender.tab.id,url,message,initial,result)||result;
      await appendJournal({kind:result.ok&&(result.stopped===true||result.idle===true)?'recovery.stop_result':'recovery.stop_refused',operationId:message.operationId,attemptId:message.attemptId,requestId:message.requestId,stopped:result.stopped,idle:result.idle,proof:result.proof,recoveryBinding:result.recoveryBinding,reason:result.reason},sender.tab);
      return result;
    })().then(sendResponse).catch(error=>sendResponse({ok:false,reason:String(error.message || error)}));
    return true;
  }
  if (message?.type === 'CHATGPT_COMPOSER_CONTROL') {
    if (!sender.tab?.url?.startsWith('https://chatgpt.com/') || sender.frameId > 0) return;
    let pageDispatchStarted=false;
    let retryBinding=null;
    (async () => {
      const options = {...message.options};
      delete options.expectedNativeText;
      let nativeSeedText=null;
      if (!['inspect','inspect-mode','send'].includes(options?.action)) throw new Error('Неизвестное действие редактора');
      if (options.action === 'send') {
        const meta = (await chrome.storage.local.get(JOURNAL_META))[JOURNAL_META];
        const active = meta?.active?.[sender.tab.id];
        if (!active || active.operationId !== options.operationId || Date.now() - active.at > 15000) throw new Error('Нет сохранённого разрешения на эту автоматическую отправку');
        if (active.kind === 'retry.send_intent') {
          const key=ChatGPTGoalPolicy.RETRY_MESSAGE_KEY;
          const configured=ChatGPTGoalPolicy.retryMessage((await chrome.storage.local.get(key))[key]);
          if (options.text !== configured || options.text !== ChatGPTGoalPolicy.retryMessage(active.retryText) || options.fileName || options.requireMax || options.expectedEffort !== undefined || options.expectedModel !== undefined) throw new Error('The retry message changed or does not match the authorized text');
          if(!active.sourceUrl||active.sourceUrl!==retryDraftUrl(options.url)||typeof active.promptKey!=='string'||!active.promptKey)throw new Error('Исходный запрос автоповтора не подтверждён');
          retryBinding={sourceUrl:active.sourceUrl,promptKey:active.promptKey};
        } else if (active.kind === 'goal.send_intent') {
          if(options.requireMax||options.expectedEffort!==undefined||options.expectedModel!==undefined||options.fileName)throw new Error('Goal не разрешает вложения или смену уровня модели');
          const grant=await goalController.authorize({url:options.url,tabId:sender.tab.id,
            id:active.goalId,operationId:options.operationId,text:options.text});
          if(!grant?.ok)throw new Error('Goal более не разрешает отправку');
        } else if (active.kind === 'handoff.sending') {
          const key = handoffKey(sender.tab.id);
          const record = (await chrome.storage.local.get(key))[key];
          if (!record || record.stage !== 'sending' || record.id !== options.operationId || record.prompt !== options.text || typeof record.reasoningEffort !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(record.reasoningEffort) || options.expectedEffort !== record.reasoningEffort || typeof record.reasoningModel !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(record.reasoningModel) || options.expectedModel !== record.reasoningModel || options.requireMax ||
              (options.fileName || null) !== (record.asFile ? record.fileName : null)) throw new Error('Текст не совпадает с сохранённой передачей');
          let seed=record.nativeSubmissionSeed;
          if(!seed) {
            const [prepared]=await chrome.scripting.executeScript({target:{tabId:sender.tab.id},world:'MAIN',func:controlChatComposer,
              args:[{...options,action:'inspect-handoff-seed'}]});
            if(prepared?.result?.ok!==true||typeof prepared.result.submittedText!=='string'||!prepared.result.submittedText)
              throw Error('Нативная сериализация истории не подтверждена до отправки');
            seed={operationId:record.id,requestedText:record.prompt,submittedText:prepared.result.submittedText,
              sendUrl:options.url,preparedAt:Date.now()};
            await handleHandoffMessage({type:'HANDOFF_NATIVE_SEED',id:record.id,seed},sender.tab.id);
          }
          if(seed.operationId!==record.id||seed.requestedText!==record.prompt||seed.sendUrl!==options.url||typeof seed.submittedText!=='string')
            throw Error('Сохранённая сериализация истории изменилась');
          const freshMeta=(await chrome.storage.local.get(JOURNAL_META))[JOURNAL_META],freshActive=freshMeta?.active?.[sender.tab.id];
          if(freshActive?.kind!=='handoff.sending'||freshActive.operationId!==record.id||freshActive.consumed===true||
              Date.now()-freshActive.at>15000)throw Error('Разрешение передачи изменилось до отправки');
          if(record.goalRequired===true) {
            const g=await goalController.get(record.sourceUrl);
            if(g?.id!==record.goalId||g.phase!=='handoff'||g.handoffId!==record.id||g.stopRequested||g.pauseRequested||
                g.operation||g.manualPending||(g.manualPendingQueue||[]).length||Date.now()>=g.deadlineAt)
              throw Error('Goal изменился перед отправкой истории');
          }
          options.expectedNativeText=seed.submittedText;nativeSeedText=seed.submittedText;
        } else throw new Error('Отправка пользовательского черновика запрещена');
        await appendJournal({kind:'send.authorized',operationId:options.operationId,text:options.text,sourceUrl:options.url,
          ...(nativeSeedText!==null?{nativeText:nativeSeedText}:{})},sender.tab);
        if(active.kind==='retry.send_intent'){
          const currentGoal=await goalController.get(options.url);
          if(currentGoal&&(currentGoal.stopRequested||currentGoal.pauseRequested||['stopped','paused'].includes(currentGoal.phase)))
            throw new Error('Goal остановлен или приостановлен перед повторной отправкой');
        }
        if(active.kind==='goal.send_intent'){
          const fresh=await goalController.authorize({url:options.url,tabId:sender.tab.id,
            id:active.goalId,operationId:options.operationId,text:options.text});
          if(!fresh?.ok)throw new Error('Goal приостановлен перед отправкой');
        }
      }
      pageDispatchStarted=options.action==='send';
      return chrome.scripting.executeScript({target:{tabId:sender.tab.id},world:'MAIN',func:controlChatComposer,args:[options]});
    })()
      .then(async results=>{
        const result=results[0]?.result || {ok:false,unknown:pageDispatchStarted,reason:'Редактор недоступен'};
        if(pageDispatchStarted&&retryBinding&&result.ok===false&&!result.clicked&&!result.unknown) {
          await appendJournal({kind:'send.not_clicked',operationId:message.options.operationId,...retryBinding},sender.tab);
        }
        if(result.clicked) {
          // Preserve the actual native serialization, independently of the
          // content-script lifetime. A missing reply never authorizes a resend.
          try {
            const stored=(await chrome.storage.local.get(handoffKey(sender.tab.id)))[handoffKey(sender.tab.id)];
            if(stored?.id===message.options.operationId&&['sending','awaiting-confirmation'].includes(stored.stage)) {
              await handleHandoffMessage({type:'HANDOFF_CLICK_RECEIPT',id:stored.id,receipt:{operationId:stored.id,
                submittedText:result.submittedText,clickedAt:result.clickedAt,sendUrl:message.options.url,conversationAlias:result.conversationAlias||''}},sender.tab.id);
            }
          } catch {result.receiptError=true;}
          try {await appendJournal({kind:'send.dispatched',operationId:message.options.operationId,sourceUrl:message.options.url,
            text:result.submittedText,requestedText:message.options.text,promptChars:result.promptChars},sender.tab);}
          catch {result.auditError=true;}
        }
        sendResponse(result);
      })
      .catch(error=>sendResponse({ok:false,unknown:pageDispatchStarted,...(error.code==='RETRY_DUPLICATE'?{duplicate:true}:{}),reason:String(error.message || error)}));
    return true;
  }
  if (message?.type === 'CHATGPT_JOURNAL_READ') {
    if (sender.tab?.url?.startsWith('https://chatgpt.com/')) return;
    readJournal().then(sendResponse).catch(error=>sendResponse({ok:false,error:String(error.message || error)}));
    return true;
  }
  if (message?.type === 'CHATGPT_LOG_EVENT') {
    if (!sender.tab?.url?.startsWith('https://chatgpt.com/') || sender.frameId > 0) return;
    if (!message.event || typeof message.event.kind !== 'string') return;
    const {retryUserId:untrustedRetryUserId,legacyRetryProof:untrustedLegacyRetryProof,wireSourceUrl:untrustedWireSourceUrl,wireUserId:untrustedWireUserId,wireSourceProof:untrustedWireSourceProof,...event}=message.event;
    if(['draft.restore_intent','retry.manual_reset','retry.preparation_superseded','retry.preparation_recovered','retry.cancelled_recovered','retry.late_recovered','handoff.superseded','handoff.unspent_token_revoked','request.source_bound','goal.unsent_release'].includes(event.kind)) {
      sendResponse({ok:false,error:'Сброс требует подтверждённой ручной отправки'});return false;
    }
    const prepareEvent=async()=>{
      if(event.kind!=='retry.planned')return event;
      // The content script cannot assert a native identity or a legacy-claim
      // exception. Derive both from the observed POST and latest native turn.
      const {retryUserId:ignoredUser,legacyRetryProof:ignoredProof,...untrusted}=event;
      if(!chrome.scripting?.executeScript||typeof inspectCompletedTurn!=='function')return untrusted;
      const url=ChatGPTHandoffTitle.chatUrl(event.sourceUrl||sender.tab.url);
      const ingress=typeof journalIngressSnapshot==='function'?journalIngressSnapshot(sender.tab.id,url):null;
      const receipt=await latestRequestReceipt(sender.tab.id);
      if(!receipt&&url&&typeof proveConfirmedGoalRetry==='function')return await prepareConfirmedGoalRetryEvent(untrusted,sender.tab.id,url)||untrusted;
      // The request observer canonicalizes the unsaved ROOT page to ''. Its
      // URL alone proves nothing; only the stored original allocation below
      // may bind that receipt to this restored Goal.
      const rootGoal=receipt&&['https://chatgpt.com/','',null,undefined].includes(receipt.url)&&url?await goalController.get(url):null;
      const rootProof=rootGoal?.restoredOriginal;
      const rootReceipt=rootGoal?.restoredIntent?.confirmation==='explicit-root-user'&&rootGoal.url===url&&rootGoal.originUrl===url&&
        rootProof?.allocationUrl===url&&rootProof.tabId===sender.tab.id&&rootProof.requestId===receipt.requestId&&
        rootProof.startedAt===receipt.startedAt&&rootProof.submittedUserId===receipt.submittedUserId&&!receipt.operationId;
      const [checked]=await chrome.scripting.executeScript({target:{tabId:sender.tab.id},world:'MAIN',
        func:inspectCompletedTurn,args:rootReceipt?[url,true]:[url]});
      const native=checked?.result;
      if(!native?.ok||native.isLatest!==true||native.isReadOnly!==false||
          !native.userId||native.promptKey!==event.promptKey||
          !receipt?.requestId||receipt.requestId!==event.requestId||String(receipt.startedAt)!==String(event.attemptId)||
          receipt.submittedUserId!==native.userId||(receipt.tabId!==undefined&&receipt.tabId!==sender.tab.id)||receipt.url!==url&&!rootReceipt||
          ChatGPTHandoffTitle.chatUrl((await chrome.tabs.get(sender.tab.id)).url)!==url)
        return untrusted; // Missing proof cannot weaken any existing claim.
      const journal=await readJournal(),events=journal?.events;
      if(rootReceipt) {
        const suffix=events?.filter(e=>e.sequence>=rootProof.requestSequence),first=suffix?.[0];
        const allocations=suffix?.filter(e=>e.kind==='tab.updated'&&e.tabId===sender.tab.id&&ChatGPTGoalPolicy.canonical(e.changes?.url));
        if(!ingress||!journal?.ok||journal.storageError||!Number.isSafeInteger(rootProof.requestSequence)||
            !Number.isSafeInteger(journal.meta?.sequence)||suffix?.length!==journal.meta.sequence-rootProof.requestSequence+1||
            suffix.some((e,i)=>e.sequence!==rootProof.requestSequence+i||i>0&&e.previousWriteError)||
            first?.kind!=='request.started'||first.tabId!==sender.tab.id||first.sourceUrl!=='https://chatgpt.com/'||first.operationId||
            first.requestId!==receipt.requestId||first.eventAt!==receipt.startedAt||allocations?.length!==1||
            allocations[0].sequence!==rootProof.allocationSequence||allocations[0].operationId||ChatGPTGoalPolicy.canonical(allocations[0].changes.url)!==url||
            suffix.some(e=>e.sequence>first.sequence&&e.kind==='request.started'&&(e.tabId===sender.tab.id||e.sourceUrl===url||e.observedTabUrl===url||
              !ChatGPTGoalPolicy.canonical(e.sourceUrl)&&!ChatGPTGoalPolicy.canonical(e.observedTabUrl)))||
            native.userId!==rootProof.submittedUserId||native.userText!==rootProof.submittedText||native.promptKey!==rootGoal.expectedPromptKey||
            !ChatGPTGoalPolicy.nativeTimeMatches(native.userSentAtMs,receipt.startedAt)||
            JSON.stringify(await goalController.get(url))!==JSON.stringify(rootGoal)||
            JSON.stringify(await latestRequestReceipt(sender.tab.id))!==JSON.stringify(receipt)||!goalRecoveryProof([ingress],url)())return untrusted;
      }
      const matches=Array.isArray(events)?events.filter(e=>e.kind==='request.started'&&e.tabId===sender.tab.id&&
        e.sourceUrl===url&&e.requestId===receipt.requestId&&e.eventAt===receipt.startedAt):[];
      let legacyRetryProof=journal?.ok&&!journal.storageError&&matches.length===1&&!matches[0].operationId&&Number.isSafeInteger(matches[0].sequence)&&
        JSON.stringify(await latestRequestReceipt(sender.tab.id))===JSON.stringify(receipt)&&
        ChatGPTHandoffTitle.chatUrl((await chrome.tabs.get(sender.tab.id)).url)===url
        ?{requestId:receipt.requestId,startedAt:receipt.startedAt,userId:native.userId,requestSequence:matches[0].sequence}:null;
      // A confirmed automatic retry creates a new user turn too. For legacy
      // claims without a user ID, bind that turn to its own exact request and
      // the previous confirmed operation; the journal writer rechecks the
      // entire interval before granting a new send.
      if(!legacyRetryProof&&journal?.ok&&!journal.storageError&&matches.length===1&&matches[0].operationId) {
        const request=matches[0],op=request.operationId;
        const own=events.filter(e=>e.operationId===op&&e.tabId===sender.tab.id&&e.sourceUrl===url);
        const plans=own.filter(e=>e.kind==='retry.planned'),confirmed=own.filter(e=>e.kind==='retry.confirmed'&&
          e.confirmation==='native-user-and-request'&&e.newPromptKey===native.promptKey);
        if(plans.length===1&&confirmed.length===1&&plans[0].promptKey!==native.promptKey&&
            Number.isSafeInteger(plans[0].sequence)&&Number.isSafeInteger(request.sequence)&&
            (!receipt.operationId||receipt.operationId===op)&&
            JSON.stringify(await latestRequestReceipt(sender.tab.id))===JSON.stringify(receipt)&&
            ChatGPTHandoffTitle.chatUrl((await chrome.tabs.get(sender.tab.id)).url)===url)
          legacyRetryProof={kind:'confirmed-retry',priorOperationId:op,planSequence:plans[0].sequence,
            requestId:receipt.requestId,startedAt:receipt.startedAt,userId:native.userId,requestSequence:request.sequence};
      }
      return {...untrusted,retryUserId:native.userId,...(legacyRetryProof?{legacyRetryProof}:{})};
    };
    prepareEvent().catch(()=>{
      if(event.kind!=='retry.planned')return event;
      const {retryUserId,legacyRetryProof,...untrusted}=event;return untrusted;
    }).then(verified=>appendJournal(verified,sender.tab)).then(async result=>{
      if(!result.superseded&&['retry.planned','retry.confirmed','retry.failed','retry.blocked','draft.restore_failed'].includes(event.kind)) {
        const observed=event.kind==='retry.confirmed'?await latestRequestReceipt(sender.tab.id):null;
        const confirmedAttempt=observed?.operationId===event.operationId&&Number.isFinite(observed.startedAt)
          ?String(observed.startedAt):event.attemptId;
        const retryUrl=event.sourceUrl||sender.tab.url;
        if(event.kind==='retry.confirmed'&&ChatGPTGoalPolicy.canonical(retryUrl)&&(await goalController.get(retryUrl))?.queuedResumeFence)
          await reconcileConfirmedGoalRetry(sender.tab.id,retryUrl,event);
        else await goalController.retry({url:retryUrl,tabId:sender.tab.id,kind:event.kind,
          promptKey:event.newPromptKey,attemptId:confirmedAttempt,goalHandoff:event.goalHandoff===true});
      }
      sendResponse(result);
    }).catch(error=>sendResponse({ok:false,...(error.code==='RETRY_DUPLICATE'?{duplicate:true}:{}),
      ...(error.code==='GOAL_PREPARATION_BUSY'?{errorCode:'GOAL_PREPARATION_BUSY',
        goalId:error.goalId,goalOperationId:error.goalOperationId,goalDeadlineAt:error.goalDeadlineAt}:{}),error:String(error.message || error)}));
    return true;
  }
  if (message?.type === 'CHATGPT_INSPECT_HANDOFF_SEED') {
    const tabId=sender.tab?.id;
    if(sender.frameId>0||typeof tabId!=='number'||typeof message.url!=='string'||typeof message.text!=='string') {
      sendResponse?.({ok:false});return false;
    }
    (async()=>{
      const live=(await chrome.tabs.get(tabId)).url;
      const record=(await chrome.storage.local.get(handoffKey(tabId)))[handoffKey(tabId)];
      if(live!==message.url||sender.tab.url!==live||!live.startsWith('https://chatgpt.com/')||
          !record||record.id!==message.id||!['navigating','preparing'].includes(record.stage)||
          live===record.sourceUrl||typeof record.lastUserText!=='string'||!record.lastUserText||
          record.targetUrl&&record.targetUrl!==live)return {ok:false};
      const fileName=message.allowHistoryFile===true&&record.asFile?record.fileName:null;
      const [result]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:controlChatComposer,
        args:[{action:'inspect-seed',url:live,text:message.text,nativeText:record.lastUserText,fileName}]});
      const current=(await chrome.storage.local.get(handoffKey(tabId)))[handoffKey(tabId)];
      if((await chrome.tabs.get(tabId)).url!==live||current?.id!==record.id||
          !['navigating','preparing'].includes(current.stage))return {ok:false};
      return result?.result||{ok:false};
    })().then(sendResponse).catch(()=>sendResponse({ok:false}));
    return true;
  }
  if (message?.type === 'CHATGPT_INSPECT_ATTACHMENT') {
    if (!sender.tab?.url?.startsWith('https://chatgpt.com/') || sender.frameId > 0) return;
    chrome.scripting.executeScript({ target: { tabId: sender.tab.id }, world: 'MAIN',
      func: controlChatComposer, args: [{action:'inspect-attachment',fileName:message.fileName,url:sender.tab.url}]
    }).then((results) => sendResponse({ ok: true, ...results[0]?.result }))
      .catch(() => sendResponse({ ok: false, status: 'unknown' }));
    return true;
  }
  if (message?.type === 'CHATGPT_INSPECT_ERROR') {
    if (!sender.tab?.url?.startsWith('https://chatgpt.com/') || sender.frameId > 0) return;
    (async()=>{
      const bindRequest=Object.hasOwn(message,'expectedRequestId')||Object.hasOwn(message,'expectedStartedAt');
      let receipt,receiptSignature,bindingUrl;
      if(bindRequest) {
        bindingUrl=ChatGPTHandoffTitle.chatUrl(sender.tab.url);
        if(!bindingUrl||typeof message.expectedRequestId!=='string'||!message.expectedRequestId||!Number.isFinite(message.expectedStartedAt))
          return {ok:false,action:'unknown'};
        receipt=await latestRequestReceipt(sender.tab.id);receiptSignature=JSON.stringify(receipt);
        if(receipt?.requestId!==message.expectedRequestId||receipt.startedAt!==message.expectedStartedAt||
            typeof receipt.submittedUserId!=='string'||!receipt.submittedUserId||receipt.tabId!==undefined&&receipt.tabId!==sender.tab.id||
            receipt.url&&ChatGPTHandoffTitle.chatUrl(receipt.url)!==bindingUrl||
            ChatGPTHandoffTitle.chatUrl((await chrome.tabs.get(sender.tab.id)).url)!==bindingUrl)return {ok:false,action:'unknown'};
      }
      const results=await chrome.scripting.executeScript({
        target: { tabId: sender.tab.id }, world: 'MAIN', func: inspectChatError,
        args: [message.alertIndex, Boolean(message.captureHistory),null,'','',null,Boolean(message.captureRetryHistory)]
      });
      let result=results[0]?.result;
      if(bindRequest) {
        const [checked]=await chrome.scripting.executeScript({target:{tabId:sender.tab.id},world:'MAIN',
          func:inspectCompletedTurn,args:[bindingUrl,true]});
        const native=checked?.result;
        const timed=Number.isFinite(native?.userSentAtMs)&&Math.abs(native.userSentAtMs-receipt.startedAt)<=10000;
        // A deferred terminal handoff may have an exact captured user and
        // mounted server message but no native clock. Use the independent
        // error-row witness too; never borrow a timestamp or accept an alias
        // without the matching captured destination.
        const boundUser=message.captureHistory===true&&result?.action==='new-chat'&&
          native?.userSentAtMs===null&&native.lastUserSentAtMs===null&&native.nativeUserRequestIdentity===true&&
          result.deliveryUserSentAtMs===null&&result.recoveryBinding?.kind==='user'&&
          ChatGPTHandoffTitle.chatUrl(result.recoveryBinding.url)===bindingUrl&&
          typeof result.recoveryBinding.entryId==='string'&&result.recoveryBinding.entryId&&
          result.recoveryBinding.userId===receipt.submittedUserId&&
          (native.nativeConversationId===new URL(bindingUrl).pathname.split('/').at(-1)||
            ChatGPTHandoffTitle.chatUrl(receipt.url)===bindingUrl&&/^local-chatgpt:[a-z0-9-]+$/.test(native.nativeConversationId||''));
        if(!native?.ok||native.url!==bindingUrl||native.isLatest!==true||native.isReadOnly!==false||
            native.hasError!==true||native.generating!==false||native.userId!==receipt.submittedUserId||
            !timed&&!boundUser||result?.deliveryUserSentAtMs!==native.userSentAtMs||!['retry','new-chat'].includes(result?.action)||
            JSON.stringify(await latestRequestReceipt(sender.tab.id))!==receiptSignature||
            ChatGPTHandoffTitle.chatUrl((await chrome.tabs.get(sender.tab.id)).url)!==bindingUrl)return {ok:false,action:'unknown'};
        result={...result,deliveryRequestVerified:true,...(boundUser?{deliveryRequestProof:'request-user-id'}:{})};
      }
      const {historyCandidates,...visibleResult}=result||{};
      const boundedFallback=message.captureHistory&&result?.historyDiagnostics?.captureTooLarge===true&&Array.isArray(historyCandidates);
      const candidates=boundedFallback?historyCandidates:result?.messages;
      if(!message.captureHistory||!Array.isArray(candidates)||!candidates.length)return {ok:true,...visibleResult};
      const url=ChatGPTHandoffTitle.chatUrl(sender.tab.url),journal=await readJournal();
      if(!url||!journal.ok||journal.storageError||
          !ChatGPTHandoffHistory.canFilter(candidates,journal.events,journal.meta)||
          ChatGPTHandoffTitle.chatUrl((await chrome.tabs.get(sender.tab.id)).url)!==url)
        return {ok:false,action:'unknown'};
      const lastNativeUserText=candidates.filter(item=>item.role==='user').at(-1)?.text||'';
      const messages=ChatGPTHandoffHistory.select(candidates,journal.events,url);
      const requiredIncomplete=messages.some(item=>item.bodyOmitted===true||!item.text.trim())||
        messages.reduce((size,item)=>size+item.text.length,0)>2000000;
      if(requiredIncomplete||boundedFallback&&(!result.historyLoaded||!lastNativeUserText.trim()))
        return {ok:true,...visibleResult,messages:[],incomplete:true};
      const short=messages.filter(item=>item.role==='user').length<50||messages.filter(item=>item.role==='assistant').length<50;
      return {ok:true,...visibleResult,messages,lastNativeUserText,incomplete:(!boundedFallback&&result.incomplete)||!messages.some(item=>item.role==='user')||short&&!result.historyLoaded};
    })().then(sendResponse)
      .catch(() => sendResponse({ ok: false, action: 'unknown' }));
    return true;
  }
  if (['CHATGPT_HANDOFF_GET', 'CHATGPT_HANDOFF_BEGIN', 'CHATGPT_HANDOFF_UPDATE','CHATGPT_HANDOFF_RECONCILE','CHATGPT_HANDOFF_DRAFT_CLAIM'].includes(message?.type)) {
    if (!sender.tab?.url?.startsWith('https://chatgpt.com/') || sender.frameId > 0) return;
    handleHandoffMessage(message, sender.tab.id).then(sendResponse)
      .catch((error) => sendResponse({ ok: false,error: String(error.message || error),
        ...(error.code==='HANDOFF_GOAL_PENDING'?{errorCode:'HANDOFF_GOAL_PENDING',goalId:error.goalId,goalDeadlineAt:error.goalDeadlineAt}:{}) }));
    return true;
  }
  if (message?.type === 'CHATGPT_HANDOFF_DOWNLOAD') {
    chrome.tabs.query({ active: true, currentWindow: true }).then(async ([tab]) => {
      const record = (await chrome.storage.local.get(handoffKey(tab.id)))[handoffKey(tab.id)];
      sendResponse({ ok: Boolean(record), text: record?.text || '', draft: record?.draft || '' });
    }).catch(() => sendResponse({ ok: false }));
    return true;
  }

  if(message?.type==='CHATGPT_RECONCILE_LEGACY_HANDOFF_STATUS') {
    const url=messageChatUrl(message,sender);
    if(!url){sendResponse?.({ok:false});return false;}
    reconcileLegacyHandoffStatus(sender.tab.id,url).then(view=>sendResponse?.({ok:true,changed:Boolean(view),...(view||{})})).catch(()=>sendResponse?.({ok:false}));
    return true;
  }
  if(message?.type==='CHATGPT_RECONCILE_FAILED_COMPLETION') {
    const url=messageChatUrl(message,sender);
    if(!url){sendResponse?.({ok:false});return false;}
    reconcileFailedCompletionLoading(sender.tab.id,url).then(value=>sendResponse?.({ok:true,...value})).catch(()=>sendResponse?.({ok:false}));
    return true;
  }
  if(message?.type==='CHATGPT_COMPLETION_CHECKPOINT') {
    const tabId=sender.tab?.id,url=completionCheckpointUrl(sender.tab?.url);
    if(sender.frameId>0||typeof tabId!=='number'||!url||completionCheckpointUrl(message.url)!==url){sendResponse?.({ok:false});return false;}
    (async()=>{
      if(message.action==='intent')return {ok:await completionCheckpointIntent(tabId,{url,baselineKey:message.baselineKey,at:message.at})};
      if(message.action==='update') {
        const ok=await completionCheckpointUpdate(tabId,{url,startedAt:message.startedAt,requestId:message.requestId,baselineKey:message.baselineKey,promptKey:message.promptKey,httpCompleted:message.httpCompleted});
        const current=await completionCheckpointRead(tabId);
        if(current?.startedAt===message.startedAt&&(current.requestId||null)===(message.requestId||null)&&
            (ok||current.state==='complete'&&current.promptKey===message.promptKey))
          await bindCompletionNativeIdentity(tabId,url,current);
        return {ok};
      }
      const detached=await reconcileDetachedReply(tabId,url);
      if(detached.changed)return {ok:false,detached};
      const rollback=await reconcileFailedCompletionLoading(tabId,url);
      if(rollback.changed)return {ok:false,rollback};
      let record=await completionCheckpointRead(tabId);
      if(record?.state==='complete') {
        await bindCompletionNativeIdentity(tabId,url,record);
        record=await completionCheckpointRead(tabId);
      }
      if(record?.url==='https://chatgpt.com/'&&!record.sourceBindingSequence) {
        await bindCompletionRequestSource(tabId,url,record);
        record=await completionCheckpointRead(tabId);
      }
      if(record?.state==='active'&&record.baselineKey===null) {
        const view=await readChatStatus(url),known=await latestRequestReceipt(tabId);
        if(view.status?.kind!=='loading'||view.status.eventAt!==record.startedAt||
            !known||known.startedAt!==record.startedAt||known.requestId!==record.requestId||
            completionCheckpointUrl((await chrome.tabs.get(tabId)).url)!==url)return {ok:false};
        const [checked]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',
          func:inspectCompletedTurn,args:[url]});
        const native=checked?.result;
        if(!native?.ok||native.url!==url||native.isLatest!==true||native.isReadOnly!==false||
            native.turnStatus!=='in_progress'||native.generating!==true||native.hasError||
            !native.promptKey||!native.userId||!Number.isFinite(native.lastUserSentAtMs)||
            Math.abs(native.lastUserSentAtMs-record.startedAt)>10000)return {ok:false};
        const fresh=await latestRequestReceipt(tabId),status=await readChatStatus(url);
        if(fresh?.requestId!==known.requestId||fresh.startedAt!==known.startedAt||
            status.status?.kind!=='loading'||status.status.eventAt!==record.startedAt||
            completionCheckpointUrl((await chrome.tabs.get(tabId)).url)!==url)return {ok:false};
        const rebound={...record,url,baselineKey:'',promptKey:native.promptKey};
        if(!await completionCheckpointChange(tabId,current=>JSON.stringify(current)===JSON.stringify(record)?
            {record:rebound,value:true}:{value:false}))return {ok:false};
        record=rebound;
      }
      if(!record||record.state!=='active'||typeof record.baselineKey!=='string')return {ok:false};
      const view=await readChatStatus(url),tab=await chrome.tabs.get(tabId);
      const request=await latestRequestReceipt(tabId);
      const notificationRetry=completionNotificationRetryEvidence(record,view);
      if(completionCheckpointUrl(tab.url)!==url||
          !(view.status?.kind==='loading'&&view.status.eventAt===record.startedAt||notificationRetry)||
          request&&(request.startedAt!==record.startedAt||request.requestId!==record.requestId))return {ok:false};
      if(record.url!==url){
        const initial=manualRequestReceiptsByTab.get(tabId);
        const [checked]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url]});
        const allocation=completionAllocationEvidence(record,url,checked?.result);
        if(!allocation)return {ok:false,pending:record.url==='https://chatgpt.com/'&&record.baselineKey===''&&!record.promptKey&&
          ['turn-missing','native-turn-missing','bound-messages-missing'].includes(checked?.result?.reason)};
        const live=await readChatStatus(url),current=await completionCheckpointRead(tabId);
        if(manualRequestReceiptsByTab.get(tabId)!==initial||
            live.revision!==view.revision||live.status?.kind!=='loading'||live.status.eventAt!==record.startedAt||
            completionCheckpointUrl((await chrome.tabs.get(tabId)).url)!==url||JSON.stringify(current)!==JSON.stringify(record))return {ok:false};
        if(!await completionCheckpointUpdate(tabId,{...allocation,startedAt:record.startedAt,requestId:record.requestId}))return {ok:false};
        record=await completionCheckpointRead(tabId);
        await bindCompletionNativeIdentity(tabId,url,record);
        record=await completionCheckpointRead(tabId);
        if(record?.state!=='active'||record.startedAt!==current.startedAt||record.requestId!==current.requestId||record.url!==url)return {ok:false};
        void appendJournal({kind:'completion.url_allocated',sourceUrl:url,requestId:record.requestId,attemptId:record.attemptId,promptKey:record.promptKey},{id:tabId,url})
          .then(resumePendingRequestStarts).catch(()=>{});
      }
      if(record.promptKey?.includes('|fallback-turn-')) {
        const [checked]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',
          func:inspectCompletedTurn,args:[url]});
        const identity=await recoverCompletionSenderIdentity(tabId,url,record,checked?.result);
        const rebound=completionPromptRebindEvidence({...record,...identity},url,checked?.result);
        if(rebound) {
          const latest=await latestRequestReceipt(tabId),live=await readChatStatus(url);
          if(latest&&(latest.startedAt!==record.startedAt||latest.requestId!==record.requestId)||
              live.status?.kind!=='loading'||live.status.eventAt!==record.startedAt||
              completionCheckpointUrl((await chrome.tabs.get(tabId)).url)!==url)return {ok:false};
          const changed=await completionCheckpointChange(tabId,current=>
            JSON.stringify(current)===JSON.stringify(record)?
              {record:{...current,...identity,...rebound},value:true}:{value:false});
          if(!changed)return {ok:false};
          record={...record,...identity,...rebound};
          journalInBackground({kind:'completion.prompt_rebound',sourceUrl:url,attemptId:record.attemptId,
            promptKey:record.promptKey,proof:'native-user-time'}, {id:tabId,url});
        }
      }
      const current=await completionCheckpointRead(tabId);
      if(current?.state!=='active'||current.startedAt!==record.startedAt||current.requestId!==record.requestId||current.url!==url)return {ok:false};
      if(notificationRetry&&!completionNotificationRetryEvidence(current,await readChatStatus(url)))return {ok:false};
      return {ok:true,record:{...record,receipt:request?.receipt||view.status.receipt}};
    })().then(sendResponse).catch(()=>sendResponse?.({ok:false}));return true;
  }
  if(message?.type==='CHATGPT_RETRY_CONFIRMATION') {
    const url=messageChatUrl(message,sender),tabId=sender.tab?.id;
    if(!url||sender.frameId>0||!Number.isInteger(tabId)||typeof message.operationId!=='string'||
        !message.operationId||typeof message.promptKey!=='string'||!message.promptKey||
        typeof message.text!=='string'||!message.text.trim()||message.text.length>10000) {
      sendResponse?.({ok:false});return false;
    }
    (async()=>{
      const receipt=await latestRequestReceipt(tabId);
      if(!receipt||receipt.operationId!==message.operationId||receipt.url&&receipt.url!==url||
          !receipt.requestId||!Number.isFinite(receipt.startedAt))return {ok:false};
      let journalSequence=null;
      if(!receipt.url) {
        // Some native request receipts lack documentUrl. Accept only an exact
        // durable request-start binding in this tab and chat; an empty URL is
        // not itself evidence and may never bypass a later request or a gap.
        const journalMeta=(await chrome.storage.local.get(JOURNAL_META))[JOURNAL_META],preparation=journalMeta?.retryPreparingByChat?.[url];
        const first=preparation?.plannedSequence,through=journalMeta?.sequence;
        if(journalFailure||preparation?.operationId!==message.operationId||preparation.tabId!==tabId||!Number.isSafeInteger(first)||first<1||
            !Number.isSafeInteger(through)||through<first||through-first>1000)return {ok:false};
        const events=[];
        for(let start=first;start<=through;start+=RETRY_MIGRATION_BATCH_SIZE) {
          const keys=Array.from({length:Math.min(RETRY_MIGRATION_BATCH_SIZE,through-start+1)},(_,i)=>
            `${JOURNAL_PREFIX}${String(start+i).padStart(12,'0')}`);
          const values=await chrome.storage.local.get(keys);
          for(let i=0;i<keys.length;i++){const row=values[keys[i]];if(!row||row.sequence!==start+i||row.previousWriteError)return {ok:false};events.push(row);}
        }
        const started=events.filter(e=>e.kind==='request.started'&&e.tabId===tabId&&
          e.operationId===message.operationId&&e.requestId===receipt.requestId&&e.eventAt===receipt.startedAt&&e.sourceUrl===url);
        if(started.length!==1||events.some(e=>e.kind==='request.started'&&e.sequence>started[0].sequence&&
            (e.tabId===tabId||retryDraftUrl(e.sourceUrl)===url||retryDraftUrl(e.observedTabUrl)===url||
              !retryDraftUrl(e.sourceUrl)&&!retryDraftUrl(e.observedTabUrl))))return {ok:false};
        journalSequence=through;
      }
      const meta=(await chrome.storage.local.get(JOURNAL_META))[JOURNAL_META];
      const claims=Object.values(meta?.retrySendClaims||{}).filter(claim=>
        claim.operationId===message.operationId&&claim.tabId===tabId&&claim.sourceUrl===url&&claim.phase==='consumed');
      if(claims.length!==1)return {ok:false};
      const [checked]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[url,true]});
      const native=checked?.result;
      if(!native?.ok||native.isLatest!==true||native.isReadOnly!==false||!native.userId||
          claims[0].retryUserId&&claims[0].retryUserId===native.userId||
          native.promptKey!==message.promptKey||!Number.isFinite(native.userSentAtMs)||
          !Number.isFinite(claims[0].at)||receipt.startedAt<claims[0].at||receipt.startedAt-claims[0].at>600000||
          native.userSentAtMs<claims[0].at-1000||native.userSentAtMs>receipt.startedAt+10000||
          receipt.submittedUserId&&receipt.submittedUserId!==native.userId||
          native.userText!==message.text&&native.userVisibleText!==message.text)return {ok:false};
      const fresh=await latestRequestReceipt(tabId),tab=await chrome.tabs.get(tabId);
      if(journalSequence!==null&&((await chrome.storage.local.get(JOURNAL_META))[JOURNAL_META])?.sequence!==journalSequence)
        return {ok:false};
      return {ok:ChatGPTHandoffTitle.chatUrl(tab.url)===url&&fresh?.operationId===receipt.operationId&&
        fresh.requestId===receipt.requestId&&fresh.startedAt===receipt.startedAt&&fresh.url===receipt.url};
    })().then(sendResponse).catch(()=>sendResponse?.({ok:false}));return true;
  }
  if(message?.type==='CHATGPT_COMPLETION_PROBE') {
    const url=messageChatUrl(message,sender),initial=manualRequestReceiptsByTab.get(sender.tab?.id);
    if(!url||!Number.isFinite(message.startedAt)||message.startedAt<=0||initial&&(initial.startedAt!==message.startedAt||initial.requestId&&initial.requestId!==message.requestId||initial.url&&initial.url!==url&&initial.url!=='https://chatgpt.com/')){
      sendResponse?.({ok:false,reason:'attempt-changed'});return false;
    }
    (async()=>{
      // A worker upgrade loses the in-memory request map. Recover UI observation
      // from the same durable loading generation and live native progress. An
      // already-bound content watcher may also prove its exact final answer.
      const before=initial?null:await readChatStatus(url);
      const checkpoint=await completionCheckpointRead(sender.tab.id);
      if(checkpoint&&(checkpoint.state!=='active'||checkpoint.startedAt!==message.startedAt||checkpoint.requestId&&checkpoint.requestId!==message.requestId||checkpoint.url!==url))return {ok:false,reason:'checkpoint-changed'};
      if(initial?.url==='https://chatgpt.com/'&&(!checkpoint?.promptKey||
          checkpoint.promptKey!==message.boundPromptKey||checkpoint.baselineKey!==''))return {ok:false,reason:'allocation-unbound'};
      const notificationRetry=!initial&&completionNotificationRetryEvidence(checkpoint,before)&&message.boundPromptKey===checkpoint.promptKey;
      if(!initial&&!(before.status?.kind==='loading'&&before.status.eventAt===message.startedAt||notificationRetry))return {ok:false,reason:'attempt-changed'};
      const native=await inspectBoundNativeTurn(sender.tab.id,url);
      const tab=await chrome.tabs.get(sender.tab.id);
      if(manualRequestReceiptsByTab.get(sender.tab.id)!==initial||ChatGPTHandoffTitle.chatUrl(tab.url)!==url)return {ok:false,reason:'attempt-changed'};
      if(!initial){
        if(notificationRetry&&native.promptKey+'|'+native.assistantKey!==checkpoint.notificationDelivery.completionKey)
          return {ok:false,reason:'notification-completion-changed'};
        const liveProgress=native.turnStatus==='in_progress'&&native.generating===true;
        const boundFinal=typeof message.boundPromptKey==='string'&&message.boundPromptKey&&message.boundPromptKey===native.promptKey&&
          native.turnStatus==='complete'&&native.generating===false&&native.assistantCompleted===true&&
          native.assistantPhase==='final_answer'&&Boolean(native.assistantId)&&Boolean(native.assistantKey);
        const boundReasoningFailure=checkpoint?.state==='active'&&checkpoint.promptKey===message.boundPromptKey&&
          native.promptKey===checkpoint.promptKey&&native.reasoningFailed===true&&native.generating===false;
        const boundEmptyFailure=checkpoint?.httpCompleted===true&&checkpoint.promptKey===message.boundPromptKey&&
          native.promptKey===checkpoint.promptKey&&native.terminalEmptyResponse===true&&native.nativeConversationInactive===true&&native.generating===false;
        if(!native.ok||(!liveProgress&&!boundFinal&&!boundReasoningFailure&&!boundEmptyFailure)||native.isLatest!==true||native.isReadOnly!==false||native.hasError!==false||!native.promptKey||!native.userId)return {ok:false,reason:'unbound-existing-request'};
        const runtime=await chrome.scripting.executeScript({target:{tabId:sender.tab.id},world:'ISOLATED',func:()=>({attempt:globalThis.__chatgptNotifierAttemptId,startedAt:globalThis.__chatgptNotifierRequestStartedAt})});
        const current=await readChatStatus(url);
        const retryCurrent=notificationRetry&&completionNotificationRetryEvidence(await completionCheckpointRead(sender.tab.id),current);
        if(runtime[0]?.result?.attempt!==String(message.startedAt)||runtime[0]?.result?.startedAt!==message.startedAt||
            current.revision!==before.revision||!(current.status?.kind==='loading'&&current.status.eventAt===message.startedAt||retryCurrent)||
            manualRequestReceiptsByTab.has(sender.tab.id)||ChatGPTHandoffTitle.chatUrl((await chrome.tabs.get(sender.tab.id)).url)!==url)return {ok:false,reason:'attempt-changed'};
        if(manualRequestReceiptsByTab.has(sender.tab.id))return {ok:false,reason:'attempt-changed'};
        manualRequestReceiptsByTab.set(sender.tab.id,{startedAt:message.startedAt,requestId:checkpoint?.requestId||null,receipt:current.status.receipt,url,consumed:true,recoveredPromptKey:native.promptKey});
        journalInBackground({kind:'completion.request_recovered',attemptId:String(message.startedAt),sourceUrl:url,promptKey:native.promptKey,proof:boundFinal?'bound-native-final':'native-progress'},sender.tab);
      }
      const bound=manualRequestReceiptsByTab.get(sender.tab.id);
      if(message.boundPromptKey&&message.boundPromptKey!==native.promptKey)return {ok:false,reason:'prompt-changed'};
      if(bound?.recoveredPromptKey&&bound.recoveredPromptKey!==native.promptKey)return {ok:false,reason:'prompt-changed'};
      if(!checkpoint&&native.ok&&native.turnStatus==='in_progress'&&native.generating===true&&native.isLatest===true&&native.isReadOnly===false&&!native.hasError&&native.promptKey){
        const view=await readChatStatus(url),request=manualRequestReceiptsByTab.get(sender.tab.id);
        if(view.status?.kind==='loading'&&view.status.eventAt===message.startedAt&&request?.startedAt===message.startedAt){
          await completionCheckpointChange(sender.tab.id,current=>current?{value:false}:{record:{schema:1,state:'active',url,startedAt:message.startedAt,attemptId:String(message.startedAt),requestId:request.requestId||null,baselineKey:'',promptKey:native.promptKey,httpCompleted:false},value:true});
        }
      }
      return native;
    })().then(sendResponse).catch(()=>sendResponse?.({ok:false,reason:'probe-unavailable'}));
    return true;
  }
  if (['CHATGPT_RESPONSE_COMPLETE','CHATGPT_RESPONSE_ERROR','CHATGPT_OPERATION_WARNING'].includes(message?.type)) {
    const isWarning=message.type==='CHATGPT_OPERATION_WARNING';
    const isError = message.type === 'CHATGPT_RESPONSE_ERROR';
    if (!sender.tab?.url?.startsWith('https://chatgpt.com/')||sender.frameId>0) return;
    const tabId = sender.tab?.id;
    if (typeof tabId !== 'number') return;
    // Capture the conversation before any notification or sound awaits. A
    // later SPA route must not reattribute this event to another chat.
    const receipt=statusReceipt(),eventAt=Date.now();
    let ownedFlightKey='',ownedFlight=null,ownedCompletionEntry=null,resolveFlight=null,deliveryBinding=null,deliveryStatus=null;
    const finishFlight=outcome=>{
      if(ownedFlight&&pendingCompletionNotifications.get(ownedFlightKey)===ownedFlight)
        pendingCompletionNotifications.delete(ownedFlightKey);
      if(ownedCompletionEntry&&lastNotificationFingerprintByTab.get(tabId)===ownedCompletionEntry)
        ownedCompletionEntry.outcome=outcome;
      resolveFlight?.(outcome);
    };
    void (async()=>{
    let sourceUrl=ChatGPTHandoffTitle.chatUrl(sender.tab.url),movedWarning=false;
    if(message.url&&ChatGPTHandoffTitle.chatUrl(message.url)!==sourceUrl){
      if(!isWarning)return;
      const target=ChatGPTHandoffTitle.chatUrl(message.url);
      const saved=(await chrome.storage.local.get(handoffKey(tabId)))[handoffKey(tabId)];
      if(!target||!message.operationId||saved?.id!==message.operationId||ChatGPTHandoffTitle.chatUrl(saved.targetUrl)!==target)return;
      sourceUrl=target;movedWarning=true;
    }
    let completionRequest=isWarning?manualRequestReceiptsByTab.get(tabId)||null:await latestRequestReceipt(tabId);
    if(isError&&!completionRequest)completionRequest=await readRestartErrorReceipt(tabId,sourceUrl,message);
    if(isError&&message.requestId&&completionRequest?.requestId!==message.requestId)return;
    if(!isError&&!isWarning&&(!completionRequest||completionRequest.startedAt!==message.completionStartedAt||
        String(completionRequest.startedAt)!==message.attemptId||
        completionRequest.requestId&&message.requestId!==completionRequest.requestId)){
      journalInBackground({kind:'completion.delivery_refused',sourceUrl,attemptId:message.attemptId,
        reason:!completionRequest?'missing-request':completionRequest.startedAt!==message.completionStartedAt?'request-time-changed':
          String(completionRequest.startedAt)!==message.attemptId?'attempt-changed':'request-id-changed'},sender.tab);
      return;
    }

    if(!isError&&!isWarning&&completionRequest.url&&completionRequest.url!==sourceUrl) {
      // The first request can start on the empty composer. Its durable
      // checkpoint adopts the permanent URL only after native turn binding.
      if(completionRequest.url!=='https://chatgpt.com/'||!sourceUrl||message.goalNativeVerified!==true)return;
      const allocated=await completionCheckpointRead(tabId);
      if(allocated?.state!=='active'||allocated.url!==sourceUrl||allocated.baselineKey!==''||
          allocated.startedAt!==message.completionStartedAt||allocated.requestId!==message.requestId||
          !allocated.promptKey||allocated.promptKey!==message.goalPromptKey||
          ChatGPTHandoffTitle.chatUrl((await chrome.tabs.get(tabId)).url)!==sourceUrl||
          await latestRequestReceipt(tabId)!==completionRequest)return;
    }

    const fingerprint = String(message.fingerprint || '');
    const rawCompletionKey=String(message.completionKey||fingerprint);
    const completionKey = rawCompletionKey?`${sourceUrl}|${rawCompletionKey}`:'';
    if(!isError&&!isWarning&&completionKey) {
      const flightKey=tabId+'|'+completionKey,pending=pendingCompletionNotifications.get(flightKey);
      if(pending)return pending;
      ownedFlightKey=flightKey;
    }
    const lastDelivery=lastNotificationFingerprintByTab.get(tabId);
    if (!isError&&!isWarning && completionKey && lastDelivery?.key===completionKey)
      return lastDelivery.outcome||{ok:false,retryable:false};
    if (!isError&&!isWarning && completionKey) {
      ownedFlight=new Promise(resolve=>{resolveFlight=resolve;});
      pendingCompletionNotifications.set(ownedFlightKey,ownedFlight);
      ownedCompletionEntry={key:completionKey,outcome:null};
      lastNotificationFingerprintByTab.set(tabId,ownedCompletionEntry);
    }

    let suppressGoalNotice=false,acceptedGoalMarker=false,goalAnswerIncomplete=false,goalBlocked=false;
    if(!isError&&!isWarning) {
      const goalAnswer={url:sourceUrl,tabId,completionKey:rawCompletionKey,
        promptKey:message.goalPromptKey,response:message.goalNativeVerified===true&&typeof message.goalNativeResponse==='string'?
          message.goalNativeResponse:message.response,nativeVerified:message.goalNativeVerified,
        rawExact:message.goalRawExact,userId:message.goalNativeUserId,nativeMarkerPending:message.goalNativeMarkerPending===true};
      try {
        await reconcileNativeGoalAcknowledgement(tabId,sourceUrl).catch(()=>null);
        await bindNativeManualSupplement(tabId,sourceUrl).catch(()=>({ok:false,pending:true}));
        const armed=await goalController.composerGet({tabId});
        if(armed?.phase==='intent')await bindNativeComposerGoal(tabId,sourceUrl,armed.id);
        const possibleWait=ChatGPTGoalPolicy.taskWaitMinutes(goalAnswer.response)!==null||
          ChatGPTGoalPolicy.taskWaitMinutes(message.response)!==null;
        if(goalAnswer.nativeVerified===true&&
            (possibleWait||[ChatGPTGoalPolicy.MARKER,ChatGPTGoalPolicy.BLOCKED_MARKER].some(m=>
              typeof goalAnswer.response==='string'&&goalAnswer.response.startsWith(m)||typeof message.response==='string'&&message.response.startsWith(m))||goalAnswer.nativeMarkerPending)) {
          const [checked]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:inspectCompletedTurn,args:[sourceUrl,true]});
          const native=checked?.result;
          goalAnswer.rawExact=false;goalAnswer.nativeMarkerPending=true;
          if(possibleWait)goalAnswer.nativeVerified=false;
          if(native?.ok&&native.isLatest===true&&native.isReadOnly===false&&!native.hasError&&!native.generating&&
              native.turnStatus==='complete'&&native.assistantCompleted===true&&native.assistantPhase==='final_answer'&&
              native.userId===goalAnswer.userId&&native.promptKey===goalAnswer.promptKey&&
              native.promptKey+'|'+native.assistantKey===rawCompletionKey) {
            goalAnswer.nativeMarkerPending=native.goalMarkerPending===true;
            if(typeof native.goalResponse==='string'){
              goalAnswer.response=native.goalResponse;
              goalAnswer.nativeVerified=true;
            }
            if(native.goalRawExact===true&&ChatGPTGoalPolicy.terminalMarker(native.goalResponse,true,true)) {
              goalAnswer.response=native.goalResponse;goalAnswer.rawExact=true;
            }
          }
        }
        const handoff=(await chrome.storage.local.get(handoffKey(tabId)))[handoffKey(tabId)];
        if(handoff?.id&&['sending','awaiting-confirmation','sent'].includes(handoff.stage)&&
            ChatGPTGoalPolicy.canonical(handoff.sourceUrl)!==sourceUrl&&
            ChatGPTGoalPolicy.canonical(sourceUrl)) {
          await goalController.stageHandoffCompletion({sourceUrl:handoff.sourceUrl,
            targetUrl:sourceUrl,handoffId:handoff.id,...goalAnswer});
          if(handoff.stage==='sent')await goalController.handoffConfirm({deferEarlyCompletion:true,sourceUrl:handoff.sourceUrl,
            targetUrl:sourceUrl,handoffId:handoff.id,tabId,acceptedUserId:handoff.acceptance?.messageId});
        }
        const goalResult=await goalController.completion(goalAnswer);
        if(goalResult?.pendingMarker){
          if(lastNotificationFingerprintByTab.get(tabId)===ownedCompletionEntry)lastNotificationFingerprintByTab.delete(tabId);
          return; // The durable marker witness wakes shared Goal observation; no success notice or continuation yet.
        }
        goalAnswerIncomplete=goalResult?.ok===true&&goalResult.record?.phase!=='completed';
        acceptedGoalMarker=goalResult?.ok===true&&ChatGPTGoalPolicy.terminalMarker(goalAnswer.response,goalAnswer.rawExact,goalAnswer.nativeVerified);
        goalBlocked=goalResult?.ok===true&&ChatGPTGoalPolicy.exactBlockedMarker(goalAnswer.response,goalAnswer.rawExact,goalAnswer.nativeVerified);
      } catch(error) { console.error('Goal completion reconciliation failed',error); }
      const currentGoal=sourceUrl?await goalController.get(sourceUrl):null;
      // handoffConfirm may already have consumed this exact terminal answer.
      // Reuse its persisted result, never a different previously blocked Goal.
      if(currentGoal&&currentGoal.lastCompletionKey===rawCompletionKey&&currentGoal.expectedPromptKey===goalAnswer.promptKey&&
          ['completed','blocked'].includes(currentGoal.phase)&&ChatGPTGoalPolicy.terminalMarker(goalAnswer.response,goalAnswer.rawExact,goalAnswer.nativeVerified)) {
        acceptedGoalMarker=true;
        goalBlocked=currentGoal.phase==='blocked'&&ChatGPTGoalPolicy.exactBlockedMarker(goalAnswer.response,goalAnswer.rawExact,goalAnswer.nativeVerified);
      }
      // Silence an intermediate answer only when this Goal actually consumed
      // that exact completion. A stale/unbound Goal must not hide a ready answer
      // while its continuation is stranded or reconciliation has failed.
      suppressGoalNotice=Boolean(currentGoal&&(goalAnswerIncomplete||!['completed','stopped'].includes(currentGoal.phase)&&
        currentGoal.lastCompletionKey===rawCompletionKey&&currentGoal.expectedPromptKey===goalAnswer.promptKey)&&!acceptedGoalMarker);
      if(suppressGoalNotice)journalInBackground({kind:'goal.notification_suppressed',sourceUrl,goalId:currentGoal.id,reason:'goal-incomplete'},sender.tab);
    }
    journalInBackground({kind:isWarning?'operation.warning':isError?'notification.requested':'response.complete', response:message.response,
      sourceUrl,warningKind:message.warningKind,operationId:message.operationId,durationMs:message.durationMs,retryReason:message.retryReason,attemptId:message.attemptId},sender.tab);
    const notification={tabId,title:`${isWarning?'⚠️ ':isError||goalBlocked?'❌ ':''}${cleanSessionTitle(message.sessionTitle)}`,
      message:truncateResponse(message.response),isError:isError||goalBlocked,isWarning,durationMs:message.durationMs,retryReason:message.retryReason||''};
    if(movedWarning){await emitBoth(notification);return;}
    if(!isWarning&&!isError&&!suppressGoalNotice) {
      const checkpoint=await completionCheckpointRead(tabId),view=checkpoint?await readChatStatus(sourceUrl):null;
      const binding={url:sourceUrl,startedAt:message.completionStartedAt,requestId:completionRequest?.requestId,completionKey:rawCompletionKey};
      const claimed=await completionCheckpointNotificationStart(tabId,binding,view);
      if(!claimed.ok)return {ok:false,retryable:false};
      deliveryBinding={...binding,...claimed};
    }
    const reserve=(!isWarning&&!isError?completionCheckpointRead(tabId).then(record=>!record||record.state==='active'&&record.startedAt===message.completionStartedAt&&(!record.requestId||record.requestId===message.requestId)):Promise.resolve(true))
      .then(accepted=>accepted&&sourceUrl?reserveChatNotification(sourceUrl,tabId,isWarning?'warning':isError||goalBlocked?'error':'success',eventAt,receipt):null);

    let deliveryAccepted=false;
    await reserve.then(async reserved=>{
      if(!reserved)return;
      if(!isWarning&&!isError){
        const current=reserved.view.status?.receipt;
        if(current?.epoch!==receipt.epoch||current.order!==receipt.order){void completeChatNotification(reserved.ticket,false);return;}
      }
      if(reserved&&!isWarning)void broadcastChatStatus(reserved.view).catch(()=>{});
      // A foreground result is already visible. Only its captured generation
      // is acknowledged; OS dismissal still follows an actual visit event.
      if(reserved&&!isWarning)void seeVisibleResult(sourceUrl,receipt).catch(()=>{});
      if(suppressGoalNotice)await completeChatNotification(reserved.ticket,false);
      else {deliveryStatus=reserved.view;await emitBoth({...notification,ticket:reserved.ticket});}
      deliveryAccepted=true;
    },async error=>{
      console.error('Prompt-Bound Alert: status reservation failed',error);
      // Storage failure must not silence the only alert. Keep this unbound:
      // no invented status or notification receipt, and no fallback resend.
      const tab=await chrome.tabs.get(tabId);
      if(ChatGPTHandoffTitle.chatUrl(tab.url)!==sourceUrl||!isWarning&&(manualRequestReceiptsByTab.get(tabId)||null)!==completionRequest)return;
      if(!suppressGoalNotice)await emitBoth(notification);
      deliveryAccepted=true;
    });
    // Only a delivered output or intentional Goal silence retires this live
    // observation. A positive failure of both channels may retry this notice.
    if(!isWarning&&!isError){
      if(!deliveryAccepted)return {ok:false,retryable:false,stale:true};
      const current=await completionCheckpointRead(tabId);
      if(current?.startedAt===message.completionStartedAt&&(current.requestId||null)===(completionRequest?.requestId||null))
        await bindCompletionNativeIdentity(tabId,sourceUrl,current).catch(()=>false);
      await completionCheckpointFinish(tabId,message.completionStartedAt,'complete',completionRequest?.requestId).catch(()=>{});
    }
    })().then(result=>{
      const outcome=result?.ok===false?result:{ok:true};finishFlight(outcome);sendResponse?.(outcome);
    }).catch(async error=>{
      console.error('Prompt-Bound Alert: completion alert failed', error);
      let retryable=error?.code==='NOTIFICATION_DELIVERY_FAILED';
      if(retryable&&deliveryBinding)
        retryable=await completionCheckpointNotificationFailed(tabId,deliveryBinding,deliveryStatus).catch(()=>false);
      if(retryable&&ownedFlight&&lastNotificationFingerprintByTab.get(tabId)===ownedCompletionEntry)
        lastNotificationFingerprintByTab.delete(tabId);
      const outcome={ok:false,retryable};finishFlight(outcome);sendResponse?.(outcome);
    });
    return true;
  }

  if(message?.type==='CHATGPT_DEFERRED_PROBE') {
    const url=messageChatUrl(message,sender);
    if(!url){sendResponse?.({ok:false});return false;}
    (async()=>{
      if(ChatGPTHandoffTitle.chatUrl((await chrome.tabs.get(sender.tab.id)).url)!==url)return {ok:false};
      const [result]=await chrome.scripting.executeScript({target:{tabId:sender.tab.id},world:'MAIN',func:ChatGPTDeferredTaskStatus.inspect,args:[]});
      const snapshot=result?.result;
      if(!snapshot||ChatGPTHandoffTitle.chatUrl(snapshot.url)!==url||ChatGPTHandoffTitle.chatUrl((await chrome.tabs.get(sender.tab.id)).url)!==url)return {ok:false};
      return {ok:true,snapshot};
    })().then(sendResponse).catch(()=>sendResponse?.({ok:false}));return true;
  }
  if(message?.type==='CHATGPT_DEFERRED_TASK') {
    const url=messageChatUrl(message,sender),receipt=statusReceipt();
    if(!url){sendResponse?.({ok:false});return false;}
    (async()=>{
      const tab=await chrome.tabs.get(sender.tab.id);
      if(ChatGPTHandoffTitle.chatUrl(tab.url)!==url)return {ok:false};
      const view=await updateDeferredChat(url,message.event||{},receipt);
      journalInBackground({kind:'deferred.'+String(message.event?.phase||'unknown'),sourceUrl:url,cardKey:message.event?.cardKey,anchorKey:message.event?.anchorKey,taskId:message.event?.taskId,reason:message.event?.reason},sender.tab);
      void broadcastChatStatus(view).catch(()=>{});return {ok:true,...view};
    })().then(sendResponse).catch(()=>sendResponse?.({ok:false}));return true;
  }

  if (['CHATGPT_PAGE_RETURNED','CHATGPT_STATUS_GET','CHATGPT_MANUAL_SEND','CHATGPT_GENERATION_STOPPED'].includes(message?.type)) {
    const url=messageChatUrl(message,sender);
    let receipt=statusReceipt();
    if(!url){sendResponse?.({ok:false,reason:'Чат изменился'});return false;}
    if(message.type==='CHATGPT_GENERATION_STOPPED')cancelLegacyHandoffStatus(sender.tab.id);
    (async()=>{
      const tab=await chrome.tabs.get(sender.tab.id);
      if(ChatGPTHandoffTitle.chatUrl(tab.url)!==url)return {ok:false,reason:'Чат изменился'};
      if(message.type==='CHATGPT_MANUAL_SEND') {
        if(!Number.isFinite(message.startedAt))return {ok:false};
        const request=await readRequestReceipt(sender.tab.id,{requestId:message.requestId,startedAt:message.startedAt,url,consume:true});
        if(!request)return {ok:false,reason:'Ручная отправка не подтверждена запросом'};
        receipt=request.receipt;
        await appendJournal({kind:'retry.preparation_superseded',sourceUrl:url,requestId:message.requestId,startedAt:message.startedAt},sender.tab);
        await goalController.manual({url,tabId:sender.tab.id,startedAt:message.startedAt,requestId:message.requestId,
          eventAt:message.eventAt,text:message.text,baselineKey:message.baselineKey,linkTargets:message.linkTargets});
        void bindNativeManualSupplement(sender.tab.id,url).catch(()=>{});
      }
      if(message.type==='CHATGPT_STATUS_GET'){
        let view=await readChatStatus(url);
        if(message.generating===true&&!view.status&&view.revision===0){
          const request=await latestRequestReceipt(sender.tab.id);
          const known=request?.startedAt===message.startedAt&&(!request.requestId||request.requestId===message.requestId);
          view=await observeChatLoading(url,Number.isFinite(message.startedAt)&&message.startedAt>0?message.startedAt:Date.now(),known?request.receipt:receipt);
        }
        statusAnimation.set(sender.tab.id,url,view.status?.kind==='loading');
        return {ok:true,...view};
      }
      if(message.type==='CHATGPT_GENERATION_STOPPED'){
        const request=await readRequestReceipt(sender.tab.id,{requestId:message.requestId,startedAt:message.startedAt,url});
        const current=await readChatStatus(url);
        const supplied=message.startReceipt;
        const nativeReceipt=!message.requestId&&supplied&&current.status?.kind==='loading'&&current.status.eventAt===message.startedAt&&
          supplied.epoch===current.status.receipt?.epoch&&supplied.order===current.status.receipt?.order?supplied:null;
        const startReceipt=request?.receipt||nativeReceipt;
        if(startReceipt)await completionCheckpointFinish(sender.tab.id,message.startedAt,'stopped',request?.requestId);
        const view=await stopChatLoading(url,message.startedAt,receipt,startReceipt);
        void broadcastChatStatus(view).catch(()=>{});
        return {ok:true,...view};
      }
      if(message.type==='CHATGPT_MANUAL_SEND') {
        const view=await visitChatNotifications(url,receipt,{manual:true,startedAt:message.startedAt});
        void broadcastChatStatus(view).catch(()=>{});
        return {ok:true,...view};
      }
      await visitVisibleChat(sender.tab.id,url,receipt);
      return {ok:true,...await readChatStatus(url)};
    })().then(result=>sendResponse?.(result)).catch(error=>sendResponse?.({ok:false,reason:String(error.message||error)}));
    return true;
  }

  if (message?.type === 'TEST_BOTH') {
    emitBoth({
      isTest: true,
      message: 'If you heard the chime and saw this notification, both output channels work.'
    }).then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }));
    return true;
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void goalController.composerDisarm({tabId,preserveBoundGoal:true}).catch(()=>{});
  journalInBackground({kind:'tab.closed',tabId});
  lastNotificationFingerprintByTab.delete(tabId);
  legacyHandoffStatusFences.delete(tabId);
  manualRequestReceiptsByTab.delete(tabId);
  void forgetRequestReceipts(tabId).catch(()=>{});
  void forgetPendingRequestStarts(tabId).catch(()=>{});
  statusAnimation.remove(tabId);
});

async function restoreStatusAnimation() {
  const tabs=await chrome.tabs.query({url:'https://chatgpt.com/*'});
  await Promise.allSettled(tabs.map(async tab=>{
    const url=ChatGPTHandoffTitle.chatUrl(tab.url);
    if(!url)return;
    const current=await chrome.tabs.get(tab.id);
    if(ChatGPTHandoffTitle.chatUrl(current.url)!==url)return;
    const view=await readChatStatus(url);
    statusAnimation.set(tab.id,url,view.status?.kind==='loading');
  }));
}
void restoreStatusAnimation().catch(error=>console.warn('Prompt-Bound Alert: animation recovery failed',error));

chrome.tabs.onActivated?.addListener(({tabId})=>{
  const receipt=statusReceipt();
  void chrome.tabs.get(tabId).then(tab=>visitVisibleChat(tabId,ChatGPTHandoffTitle.chatUrl(tab.url),receipt)).catch(()=>{});
});
chrome.windows?.onFocusChanged?.addListener(windowId=>{
  statusFocusEventSeen=true;
  statusAnimation.setEnabled(windowId>=0);
  if(windowId<0)return;
  const receipt=statusReceipt();
  void chrome.tabs.query({active:true,windowId}).then(([tab])=>tab&&visitVisibleChat(tab.id,ChatGPTHandoffTitle.chatUrl(tab.url),receipt)).catch(()=>{});
});

chrome.tabs.onUpdated?.addListener((tabId, change, tab) => {
  if (!tab.url?.startsWith('https://chatgpt.com/')) return;
  if(change.status==='complete'||change.frozen===false||change.discarded===false)void pumpTaskWaits().catch(console.error);
  if (change.url || change.discarded !== undefined || change.frozen !== undefined) {
    journalInBackground({kind:'tab.updated',changes:change},tab);
  }
  if(change.url)statusAnimation.remove(tabId);
  if(change.url)void chrome.tabs.sendMessage(tabId,{type:'CHATGPT_HANDOFF_ROUTE_CHANGED'}).catch(()=>{});
  if(change.url)void visitVisibleChat(tabId,ChatGPTHandoffTitle.chatUrl(tab.url),statusReceipt()).catch(()=>{});
});

chrome.notifications.onClicked.addListener(async (notificationId) => {
  const match = /^chatgpt-prompt-bound:(\d+):/.exec(notificationId);
  if (!match) return;
  const tabId = Number(match[1]);
  try {
    const tab = await chrome.tabs.get(tabId);
    const url=ChatGPTHandoffTitle.chatUrl(tab.url);
    if(!url)return;
    await migrateChatStatuses();
    const record=(await chrome.storage.local.get(statusKey(url)))[statusKey(url)];
    if(!record?.notifications?.some(item=>item.id===notificationId))return;
    await chrome.tabs.update(tabId, { active: true });
    if (typeof tab.windowId === 'number') await chrome.windows.update(tab.windowId, { focused: true });
    await visitVisibleChat(tabId,url,statusReceipt());
  } catch (error) {
    console.warn('Prompt-Bound Alert: source tab no longer exists', error);
  } finally {
    chrome.notifications.clear(notificationId).catch(() => {});
  }
});

chrome.notifications.onClosed?.addListener(notificationId=>{
  const match=/^chatgpt-prompt-bound:\d+:\d+:\d+:(.+)$/.exec(notificationId);
  if(!match)return;
  let url;
  try {url=decodeURIComponent(match[1]);}catch{return;}
  if(ChatGPTHandoffTitle.chatUrl(url)!==url)return;
  void closeChatNotification(url,notificationId).catch(()=>{});
});
