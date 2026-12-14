'use strict';
let journal = null;
let cursor = 0, generation = 0, loading = false;
let chatId=null,scopeError=null,scopeOperations=new Set();
try {chatId=ChatGPTJournalReader.chatScope(location.search);}catch(error){scopeError=error.message;}
const exportSearch=location.search,exportParams=new URLSearchParams(exportSearch);
// Ordinary log links remain manual; this entry can export only one chat.
const backgroundDownload=!!chatId&&!scopeError&&exportParams.getAll('download').length===1&&exportParams.get('download')==='1';
const stateOnly=exportParams.has('state');
if(stateOnly&&(!backgroundDownload||exportParams.getAll('state').length!==1||exportParams.get('state')!=='1'))scopeError='Invalid Goal diagnostics export link.';
const waitSuffix=exportParams.has('proof');
if(waitSuffix&&(!stateOnly||scopeError||exportParams.getAll('proof').length!==1||exportParams.get('proof')!=='1'))scopeError='Invalid Goal proof diagnostics link.';
let exporting=false;
let keepExportOpen=document.visibilityState!=='hidden';
const preserveExportPage=()=>{if(document.visibilityState==='visible')keepExportOpen=true;};
if(backgroundDownload)document.addEventListener('visibilitychange',preserveExportPage);
const inScope=(entry,operations=scopeOperations)=>!chatId||ChatGPTJournalReader.matchesChat(entry,chatId)||operations.has(entry.operationId);
if(chatId) {
  document.querySelector('h1').textContent='Журнал чата '+chatId;
  document.getElementById('export').textContent='Скачать журнал этого чата JSON';
}
if(stateOnly&&!scopeError){document.getElementById('export').textContent='Download Goal diagnostics';for(const id of ['refresh','filter','more'])document.getElementById(id).disabled=true;}
if(scopeError){document.getElementById('status').textContent=scopeError;document.getElementById('export').disabled=true;}
const labels = {
  'tab.snapshot':'Состояние вкладки при запуске', 'watcher.unavailable':'Наблюдение недоступно (вкладка выгружена или недоступна)', 'attachment.status':'Состояние вложения',
  'draft.restore_deferred':'Черновик сохранён; восстановление отложено ради безопасности', 'reasoning.selected':'Установлен уровень «Очень высокий»',
  'send.authorized':'Проверен точный текст автоматической отправки',
  'recovery.stop_intent':'Подготовлена остановка зависшего ожидания', 'recovery.stop_result':'Результат остановки ожидания', 'recovery.stop_refused':'Остановка ожидания отменена',
  'journal.started': 'Начало журнала', 'extension.started': 'Расширение запущено',
  'watcher.started': 'Наблюдение за чатом включено', 'page.changed': 'Открыт другой чат',
  'error.detected': 'Обнаружена ошибка', 'retry.planned': 'Автоповтор запланирован',
  'retry.send_intent': 'Подготовлена отправка автоповтора', 'retry.clicked': 'Нажата отправка',
  'retry.confirmed': 'Отправка автоповтора подтверждена', 'retry.cancelled': 'Автоповтор отменён',
  'retry.failed': 'Автоповтор остановлен', 'retry.blocked': 'Достигнут лимит / автоповтор запрещён',
  'retry.manual_reset': 'Счётчик сброшен ручной отправкой', 'draft.saved': 'Черновик сохранён',
  'draft.restored': 'Черновик восстановлен', 'draft.restore_failed': 'Ошибка восстановления черновика',
  'request.started': 'Замечен запрос отправки', 'request.completed': 'Запрос завершён', 'request.failed': 'Сетевая ошибка',
  'handoff.navigating': 'История сохранена для нового чата', 'handoff.preparing': 'Подготовка нового чата',
  'handoff.sending': 'Подготовлена отправка истории', 'handoff.clicked': 'Нажата отправка истории',
  'handoff.sent': 'Передача истории подтверждена', 'handoff.failed': 'Передача остановлена',
  'handoff.imported': 'Предыдущая передача (сохранённое состояние)', 'notification.requested': 'Запрошено уведомление',
  'notification.result': 'Результат показа уведомления', 'response.complete': 'Ответ завершён',
  'tab.updated': 'Состояние вкладки изменилось', 'tab.closed': 'Вкладка закрыта'
};
function render(entries) {
  const root = document.getElementById('events');
  for (const entry of entries) {
    const article = document.createElement('article'); const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = `#${entry.sequence} · ${new Date(entry.recordedAt).toLocaleString()} · ${labels[entry.kind] || entry.kind} · ${entry.title || 'ChatGPT'}`;
    if (/failed|blocked/.test(entry.kind)) summary.className = 'error';
    details.append(summary);
    const ids = document.createElement('p');
    for (const [label,url,id] of [['Чат',entry.sourceUrl,entry.sourceChatId],['Новый чат',entry.targetUrl,entry.targetChatId]]) {
      if (!id) continue;
      const link = document.createElement('a'); link.textContent = `${label}: ${id}`; link.href = `https://chatgpt.com/c/${encodeURIComponent(id)}`; link.target = '_blank'; link.rel = 'noopener'; ids.append(link, document.createElement('br'));
    }
    details.append(ids);
    // Untrusted page text is always textContent, never HTML.
    const pre = document.createElement('pre'); pre.textContent = JSON.stringify(entry, null, 2); details.append(pre);
    article.append(details); root.append(article);
  }
}
async function loadMore() {
  if(!journal||loading)return;
  const own=generation,query=document.getElementById('filter').value.trim().toLowerCase();
  const entries=[];let position=cursor,invalid=0;
  loading=true;document.getElementById('more').disabled=true;
  try {
    while(position>0&&entries.length<200) {
      const first=Math.max(1,position-24);
      const items=await ChatGPTJournalReader.readAvailable(chrome.storage.local,first,position);
      if(own!==generation)return;
      for(const {expectedSequence,event:entry} of items.reverse()) {
        position=expectedSequence-1;
        if(!entry||entry.sequence!==expectedSequence){invalid++;continue;}
        if(inScope(entry)&&(!query||JSON.stringify(entry).toLowerCase().includes(query)))entries.push(entry);
        if(entries.length===200)break;
      }
    }
    cursor=position;render(entries);
    document.getElementById('more').hidden=cursor===0;
    const start=journal.meta?.startedAt;
    document.getElementById('status').textContent=`Показаны события из ${journal.meta?.sequence||0} · журнал с ${start?new Date(start).toLocaleString():'—'}${cursor?' · доступны более ранние события':''}${invalid?`\n⚠️ Пропущено отсутствующих или повреждённых записей: ${invalid}.`:''}\nПрошлые автоповторы до начала журнала недоступны.`;
  } catch(error) {document.getElementById('status').textContent=`Не удалось прочитать журнал: ${error.message}`;}
  finally {loading=false;document.getElementById('more').disabled=false;if(own!==generation&&journal)void loadMore();}
}
async function refresh() {
  if(stateOnly)return;
  if(scopeError)return;
  const own=++generation;
  try {
    const result=await ChatGPTJournalReader.snapshot(chrome.storage.local);
    if(own!==generation)return;
    const operations=chatId&&!stateOnly?await ChatGPTJournalReader.operationsForChat(chrome.storage.local,result.meta.sequence,chatId):new Set();
    if(own!==generation)return;
    scopeOperations=operations;
    journal=result;cursor=result.meta?.sequence||0;document.getElementById('events').replaceChildren();
    void loadMore();
  }
  catch(error) { document.getElementById('status').textContent = `Не удалось прочитать журнал: ${error.message}`; }
}
document.getElementById('refresh').addEventListener('click', refresh);
document.getElementById('filter').addEventListener('input', () => { if(!journal){void refresh();return;} generation++;cursor=journal?.meta?.sequence||0;document.getElementById('events').replaceChildren();void loadMore(); });
document.getElementById('more').addEventListener('click', loadMore);
async function revealExportFailure() {
  if(!backgroundDownload||location.search!==exportSearch)return;
  keepExportOpen=true;
  try {const tab=await chrome.tabs.getCurrent();if(Number.isInteger(tab?.id)&&location.search===exportSearch)await chrome.tabs.update(tab.id,{active:true});}catch{}
}
async function exportJournal() {
  if(scopeError||exporting)return;
  exporting=true;
  const button=document.getElementById('export');button.disabled=true;
  try {
    const snapshot=await ChatGPTJournalReader.snapshot(chrome.storage.local),head=snapshot.meta?.sequence||0;
    const operations=chatId&&!stateOnly?await ChatGPTJournalReader.operationsForChat(chrome.storage.local,head,chatId):new Set();
    let goalState;
    if(chatId) {
      try {goalState=await ChatGPTJournalReader.chatState(chrome.storage.local,snapshot,chatId,{waitSuffix,sessionStorage:chrome.storage.session||chrome.storage.local,sessionStorageArea:chrome.storage.session?'session':'local-fallback',observeClosedUnspentHandoff:globalThis.ChatGPTGoalRecoveryJournal?.observeClosedUnspentHandoff,readOpenTabIds:async()=>(await chrome.tabs.query({})).map(tab=>tab.id)});}
      catch(error){goalState={ok:false,error:String(error?.message||error)};}
    }
    let extensionVersion=null;try {extensionVersion=chrome.runtime?.getManifest?.()?.version||null;}catch{}
    const parts=[JSON.stringify({...ChatGPTJournalReader.scopedSnapshot(snapshot,chatId),storage:globalThis.ChatGPTStorage?.status()||null,
      extensionVersion,...(chatId?{goalState}:{})}).slice(0,-1)+',"events":['];
    const missing=[],damaged=[];let emitted=0;
    for(let first=1;!stateOnly&&first<=head;first+=25) {
      const entries=await ChatGPTJournalReader.readAvailable(chrome.storage.local,first,Math.min(head,first+24));
      for(const {expectedSequence,event} of entries) {
        if(event===undefined) {
          const last=missing.at(-1);
          if(last&&last[1]===expectedSequence-1)last[1]=expectedSequence;else missing.push([expectedSequence,expectedSequence]);
        } else if(!event||event.sequence!==expectedSequence)damaged.push(chatId?{expectedSequence}:{expectedSequence,value:event});
        else if(inScope(event,operations)){parts.push(emitted?',':'',JSON.stringify(event));emitted++;}
      }
      document.getElementById('status').textContent=`Подготовка экспорта: ${Math.min(head,first+24)} / ${head}`;
    }
    const goalReadFailed=goalState?.ok===false;
    const integrity={coverage:stateOnly?'saved-goal-state-only':chatId?'scoped-events-with-global-journal-gap-check':'full-journal',complete:!stateOnly&&!goalReadFailed&&missing.length===0&&damaged.length===0,...(goalReadFailed?{goalStateReadFailed:true}:{}),...(stateOnly?{journalIncluded:false}:{}),missingRanges:missing,damagedRecords:damaged};
    parts.push('],"integrity":',JSON.stringify(integrity),'}');
    const url=URL.createObjectURL(new Blob(parts,{type:'application/json;charset=utf-8'}));
    const link=document.createElement('a');link.href=url;link.download=`${stateOnly?'chatgpt-goal-state':'chatgpt-journal'}-${chatId?chatId+'-':''}${new Date().toISOString().replace(/[:.]/g,'-')}.json`;link.click();setTimeout(()=>{
      URL.revokeObjectURL(url);
      if(backgroundDownload)document.removeEventListener('visibilitychange',preserveExportPage);
      // Close only this untouched, still-background helper. No working-chat
      // tab ID is ever closed, and an inspected log stays open.
      if(backgroundDownload&&!keepExportOpen&&location.search===exportSearch&&document.visibilityState==='hidden') {
        try {window.close();}catch{}
      }
    },10000);
    document.getElementById('status').textContent=goalReadFailed?'⚠️ Экспорт неполный: не удалось прочитать сохранённую цель.':stateOnly?'Goal diagnostics prepared. Chat history is not included.':integrity.complete?`Экспорт подготовлен: ${emitted} событий.`:`⚠️ Экспорт неполный: сохранено ${emitted} событий; пропуски и повреждённые записи указаны в integrity.`;
    if(goalReadFailed)await revealExportFailure();
  } catch(error) {document.getElementById('status').textContent=`Не удалось экспортировать журнал: ${error.message}`;await revealExportFailure();}
  finally {exporting=false;button.disabled=false;}
}
document.getElementById('export').addEventListener('click',()=>void exportJournal());
if(backgroundDownload)void exportJournal();else void refresh();
