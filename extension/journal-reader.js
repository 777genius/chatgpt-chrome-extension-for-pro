'use strict';
// Bounded, read-only access to a fixed journal head. Event keys are immutable.
globalThis.ChatGPTJournalReader = (() => {
  const metaKey='chatgpt-journal:meta',prefix='chatgpt-journal:event:';
  const key=sequence=>`${prefix}${String(sequence).padStart(12,'0')}`;
  async function snapshot(storage) {
    const meta=(await storage.get(metaKey))[metaKey]||null;
    if(!meta||!Number.isSafeInteger(meta.sequence)||meta.sequence<0)throw Error('Метаданные журнала отсутствуют или повреждены');
    return {ok:true,schema:1,exportedAt:Date.now(),meta};
  }
  async function batch(storage,keys) {
    try {return await storage.get(keys);}
    catch(error) {
      if(keys.length<=1)throw error;
      const middle=Math.floor(keys.length/2);
      return {...await batch(storage,keys.slice(0,middle)),...await batch(storage,keys.slice(middle))};
    }
  }
  async function readAvailable(storage,first,last) {
    if(!Number.isSafeInteger(first)||!Number.isSafeInteger(last)||first<1||last<first||last-first>=25)throw Error('Некорректный диапазон журнала');
    const keys=Array.from({length:last-first+1},(_,i)=>key(first+i));
    const values=await batch(storage,keys);
    return keys.map((item,i)=>({expectedSequence:first+i,event:values[item]}));
  }
  async function read(storage,first,last) {
    return (await readAvailable(storage,first,last)).map(({expectedSequence,event})=>{
      if(!event||event.sequence!==expectedSequence)throw Error(`Отсутствует или повреждено событие #${expectedSequence}`);
      return event;
    });
  }
  function chatScope(search) {
    const params=new URLSearchParams(search);
    if(!params.has('chat'))return null;
    const value=params.get('chat')?.toLowerCase();
    if(params.getAll('chat').length!==1||!/^([a-f0-9]{8}-){1}[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value||''))
      throw Error('Некорректный ID чата в ссылке');
    return value;
  }
  function matchesChat(event,id) {
    if(!event||typeof event!=='object')return false;
    if(['sourceChatId','targetChatId'].some(key=>event[key]===id))return true;
    return ['sourceUrl','targetUrl','url','chatUrl','observedTabUrl'].some(key=>{
      try {const url=new URL(event[key]);return url.origin==='https://chatgpt.com'&&url.pathname.replace(/\/$/,'')==='/c/'+id;}catch{return false;}
    });
  }
  async function operationsForChat(storage,head,id) {
    const operations=new Set();
    for(let first=1;first<=head;first+=25)
      for(const {expectedSequence,event} of await readAvailable(storage,first,Math.min(head,first+24)))
        if(event?.sequence===expectedSequence&&matchesChat(event,id)&&typeof event.operationId==='string'&&event.operationId)operations.add(event.operationId);
    return operations;
  }
  function scopedSnapshot(value,id) {
    if(!id)return value;
    const {sequence,startedAt,journalFloor,journalPrunedCount}=value.meta;
    return {...value,meta:{sequence,startedAt,journalFloor,journalPrunedCount},scope:{chatId:id,relatedOperations:true}};
  }
  async function chatState(storage,value,id) {
    if(chatScope('?chat='+encodeURIComponent(id))!==id)throw Error('Invalid chat diagnostics scope');
    const url='https://chatgpt.com/c/'+id,goalKey='chatgpt-goal:'+url;
    const tabs=Object.entries(value.meta?.tabs||{}).filter(([tabId,tab])=>/^\d+$/.test(tabId)&&matchesChat({url:tab?.url},id)).map(([tabId])=>Number(tabId));
    const goal=(await storage.get(goalKey))[goalKey]??null,composers=[];
    if(goal&&!matchesChat({url:goal.url},id))throw Error('Saved Goal scope does not match this chat');
    for(let first=0;first<tabs.length;first+=25) {
      const owners=tabs.slice(first,first+25),keys=owners.map(tabId=>'chatgpt-goal-composer:'+tabId),values=await batch(storage,keys);
      for(const tabId of owners) {
        const composer=values['chatgpt-goal-composer:'+tabId];
        if(composer&&(matchesChat({url:composer.url},id)||composer.url==='https://chatgpt.com/'&&matchesChat({url:composer.binding?.url},id)))composers.push({tabId,record:composer});
      }
    }
    return {ok:true,goal,composers};
  }
  return Object.freeze({snapshot,read,readAvailable,chatScope,matchesChat,operationsForChat,scopedSnapshot,chatState});
})();
