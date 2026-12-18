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
  async function chatState(storage,value,id,{sessionStorage=storage,sessionStorageArea='local-fallback',now=()=>Date.now(),observeClosedUnspentHandoff=null,readOpenTabIds=null,waitSuffix=false}={}) {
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
    // Bounded metadata only. Session cache is not the worker's volatile RAM.
    let proofMetadata;
    try {
      const proofMeta=value.meta||(await storage.get(metaKey))[metaKey];
      if(!proofMeta||typeof proofMeta!=='object')throw Error('Missing journal metadata');
      const proofTabs=Object.entries(proofMeta.tabs||{}).filter(([tabId,tab])=>/^\d+$/.test(tabId)&&matchesChat({url:tab?.url},id)).map(([tabId])=>Number(tabId));
      const saved=(await sessionStorage.get('chatgpt-request-receipts'))['chatgpt-request-receipts'];
      const receipts=(Array.isArray(saved)?saved:[]).filter(entry=>Number.isFinite(entry?.cachedAt)&&now()-entry.cachedAt<86400000);
      const pick=(entry,keys)=>Object.fromEntries(keys.filter(key=>typeof entry[key]==='string'||Number.isFinite(entry[key])).map(key=>[key,entry[key]]));
      const canonical=source=>{try {const parsed=new URL(source);return parsed.origin==='https://chatgpt.com'&&/^\/c\/[a-z0-9-]+\/?$/.test(parsed.pathname)?parsed.origin+parsed.pathname.replace(/\/$/,''):'';}catch{return '';}};
      const wireRoute=row=>row?.kind==='request.started'&&row.wireSourceProof==='captured-conversation-id'&&typeof row.wireSourceUrl==='string'&&/^https:\/\/chatgpt\.com\/c\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(row.wireSourceUrl)&&typeof row.wireUserId==='string'&&/^[a-z0-9-]{16,64}$/i.test(row.wireUserId)?row.wireSourceUrl:'';
      const suffixDeadline=Date.now()+30000;
      let suffixMeta=proofMeta;
      if(waitSuffix){let timer;try{suffixMeta=await Promise.race([storage.get(metaKey).then(saved=>saved[metaKey]),new Promise((_,reject)=>{timer=setTimeout(()=>reject({code:'WAIT_SUFFIX_TIMEOUT'}),Math.max(0,suffixDeadline-Date.now()));})]);}finally{clearTimeout(timer);}}
      const suffix=async(checkpoint,tabId)=>{
        const firstSequence=checkpoint?.requestSequence,head=suffixMeta?.sequence;
        const out={status:'refused',code:'WAIT_SUFFIX_CHECKPOINT',firstSequence:Number.isSafeInteger(firstSequence)?firstSequence:null,head:Number.isSafeInteger(head)?head:null,
          counts:{missing:0,corrupt:0,writeError:0,sameTabRequests:0,sameChatRequests:0,unknownSourceRequests:0},anchor:{matchesCP:false,manual:false},firstConflict:null,firstWriteError:null,unknownRootManualBindings:{foreignResolved:0,currentResolved:0,unresolved:0,conflicting:0}};
        if(canonical(checkpoint?.url)!==url||!Number.isSafeInteger(firstSequence)||firstSequence<1||!Number.isSafeInteger(head)||head<firstSequence)return out;
        if(head-firstSequence+1>4096)return {...out,code:'WAIT_SUFFIX_LIMIT'};
        const category=source=>canonical(source)===url?'same':canonical(source)?'foreign':source===undefined||source===null||source===''?'missing':(()=>{try{return new URL(source).origin==='https://chatgpt.com'&&new URL(source).pathname==='/'?'root':'noncanonical';}catch{return 'noncanonical';}})();
        const check=()=>{if(Date.now()>=suffixDeadline)throw {code:'WAIT_SUFFIX_TIMEOUT'};};
        const boundedStorage={get:async keys=>{check();const values=await storage.get(keys);check();return values;}};
        const unknownRoots=[],unknownSequences=[],writeErrorSequences=[];
        const descriptor=(row,sequence,kind)=>({sequence,kind,ownerCategory:Number.isSafeInteger(row?.tabId)&&row.tabId>=0?(row.tabId===tabId?'same':'other'):'invalid',sourceCategory:category(row?.sourceUrl),observedCategory:category(row?.observedTabUrl),...(wireRoute(row)?{wireCategory:category(wireRoute(row))}:{}),recordedCurrentRouteCategory:category(suffixMeta?.tabs?.[row?.tabId]?.url)});
        const conflict=(row,sequence,kind)=>{out.firstConflict||=descriptor(row,sequence,kind);};
        try {
          for(let first=firstSequence;first<=head;first+=25) {
            check();let timer;
            const rows=await Promise.race([readAvailable(boundedStorage,first,Math.min(head,first+24)),new Promise((_,reject)=>{timer=setTimeout(()=>reject({code:'WAIT_SUFFIX_TIMEOUT'}),Math.max(0,suffixDeadline-Date.now()));})]).finally(()=>clearTimeout(timer));
            for(const {expectedSequence:sequence,event:row} of rows) {
              if(row===undefined){out.counts.missing++;conflict(null,sequence,'missing');continue;}
              if(!row||row.sequence!==sequence){out.counts.corrupt++;conflict(null,sequence,'corrupt');continue;}
              const source=canonical(row.sourceUrl),observed=canonical(row.observedTabUrl),kind=['request.started','goal.send_intent','send.authorized','send.dispatched'].includes(row.kind)?row.kind:'other';
              if(row.previousWriteError){
                writeErrorSequences.push(sequence);
                out.counts.writeError++;conflict(row,sequence,kind);
                if(!out.firstWriteError)out.firstWriteError={...descriptor(row,sequence,kind),
                  previousWriteErrorCategory:/\bNoSW\b|no service worker/i.test(String(row.previousWriteError))?'NoSW':/\bIO\b|I\/O|leveldb|ENOSPC|disk is full/i.test(String(row.previousWriteError))?'IO':'other',
                  previousWriteContextPresent:row.previousWriteContext!=null||Array.isArray(row.previousWriteContexts)&&row.previousWriteContexts.length>0,
                  ...(['queued','read-meta','read-receipts','validate-event','commit-event','cleanup-retry','cleanup-goal'].includes(row.journalStage)?{journalStage:row.journalStage}:{})};
              }
              if(row.kind==='goal.manual_started'&&source&&typeof row.userId==='string'&&row.userId.trim()&&
                  typeof row.promptKey==='string'&&row.promptKey.startsWith(new URL(source).pathname+'|')&&
                  (row.bindingProof==='request-user-id'||Number.isFinite(row.userSentAtMs)&&Number.isFinite(row.startedAt)&&Math.abs(row.userSentAtMs-row.startedAt)<=10000))
                for(const request of unknownRoots)if(Number.isSafeInteger(request.owner)&&request.owner>=0&&request.owner===row.tabId&&typeof request.requestId==='string'&&request.requestId&&request.requestId===row.requestId&&Number.isFinite(request.eventAt)&&request.eventAt===row.startedAt&&sequence>request.sequence)
                  request.bindings.add(JSON.stringify([source,row.userId,row.promptKey]));
              if(sequence===firstSequence) {
                out.anchor.matchesCP=row.kind==='request.started'&&row.tabId===tabId&&row.requestId===checkpoint.requestId&&row.eventAt===checkpoint.startedAt&&(source===url||!source&&observed===url);
                out.anchor.manual=row.operationId===null||row.operationId===undefined;
                if(!out.anchor.matchesCP)conflict(row,sequence,kind);
              } else if(row.kind==='request.started') {
                const sameTab=row.tabId===tabId,sameChat=source===url||observed===url||wireRoute(row)===url,unknown=!source&&!observed;
                if(unknown&&(category(row.sourceUrl)==='root'||category(row.observedTabUrl)==='root'))unknownRoots.push({owner:row.tabId,requestId:row.requestId,eventAt:row.eventAt,sequence,bindings:new Set()});
                if(sameTab)out.counts.sameTabRequests++;if(sameChat)out.counts.sameChatRequests++;if(unknown){out.counts.unknownSourceRequests++;unknownSequences.push(sequence);}
                if(sameTab||sameChat||unknown)conflict(row,sequence,kind);
              }
            }
          }
          for(const request of unknownRoots){const bindings=[...request.bindings];if(bindings.length>1)out.unknownRootManualBindings.conflicting++;else if(!bindings.length)out.unknownRootManualBindings.unresolved++;else if(JSON.parse(bindings[0])[0]===url)out.unknownRootManualBindings.currentResolved++;else out.unknownRootManualBindings.foreignResolved++;}
          // Raw ROOT/error counts are not authorization failures by themselves:
          // the production reader may have exact immutable foreign evidence.
          // Export only aggregate classifications and sequence numbers.
          out.classification={status:'unavailable'};
          const binding=goal?.manualSupplementBinding?.promptKey===checkpoint.promptKey?goal.manualSupplementBinding:goal?.manualStart;
          const fence=goal?.queuedResumeFence||{requestId:checkpoint.requestId,startedAt:checkpoint.startedAt,requestSequence:firstSequence,userId:binding?.userId};
          if(!out.counts.missing&&!out.counts.corrupt&&goal?.expectedPromptKey===checkpoint.promptKey&&
              fence.requestId===checkpoint.requestId&&fence.startedAt===checkpoint.startedAt&&fence.requestSequence===firstSequence&&
              typeof fence.userId==='string'&&typeof globalThis.ChatGPTGoalRecoveryJournal?.foreignSuffixEvents==='function') {
            let timer;
            try {
              const classified=await Promise.race([globalThis.ChatGPTGoalRecoveryJournal.foreignSuffixEvents({storage:boundedStorage,url,tabId,fence,meta:suffixMeta,goalId:goal.id,operationId:goal.operation?.id}),
                new Promise((_,reject)=>{timer=setTimeout(()=>reject({code:'WAIT_SUFFIX_TIMEOUT'}),Math.max(0,suffixDeadline-Date.now()));})]);
              const requests=new Set(classified.requestSequences),errors=new Set(classified.writeErrorSequences);
              const unresolvedRequests=unknownSequences.filter(sequence=>!requests.has(sequence)),unresolvedErrors=writeErrorSequences.filter(sequence=>!errors.has(sequence));
              out.classification={status:'observed',resolvedForeignRequests:unknownSequences.length-unresolvedRequests.length,
                unresolvedUnknownRequests:unresolvedRequests.length,resolvedForeignWriteErrors:writeErrorSequences.length-unresolvedErrors.length,
                unresolvedWriteErrors:unresolvedErrors.length,firstUnresolvedRequestSequence:unresolvedRequests[0]??null,firstUnresolvedWriteErrorSequence:unresolvedErrors[0]??null};
            }catch(error){out.classification={status:'unavailable',code:error?.code==='WAIT_SUFFIX_TIMEOUT'?error.code:'WAIT_SUFFIX_CLASSIFICATION_UNAVAILABLE'};}
            finally{clearTimeout(timer);}
          }
          return {...out,status:'observed',code:out.firstConflict?'WAIT_SUFFIX_CONFLICT':'WAIT_SUFFIX_CLEAR'};
        }catch(error){return {...out,status:'unavailable',code:error?.code==='WAIT_SUFFIX_TIMEOUT'?error.code:'WAIT_SUFFIX_READ_UNAVAILABLE'};}
      };
      const sourceCategory=source=>{
        if(source===undefined||source===null||source==='')return 'missing';
        try {const parsed=new URL(source);if(parsed.origin==='https://chatgpt.com'&&parsed.pathname==='/')return 'root';}catch{}
        return 'noncanonical';
      };
      const unknownGrants=Object.entries(proofMeta.active||{}).filter(([owner,grant])=>grant&&
        ![grant.chatUrl,grant.sourceUrl,proofMeta.tabs?.[owner]?.url].some(canonical));
      const evidence=new Map(unknownGrants.filter(([,grant])=>typeof grant.operationId==='string'&&grant.operationId).map(([,grant])=>
        [grant.operationId,{candidates:new Set(),indexHits:{retrySendClaims:0,retryPreparingByChat:0,requests:0,handoffSourceClaims:0,handoffNavigationClaims:0}}]));
      // Join only exact operation IDs from existing trusted journal indexes.
      // Candidate URLs remain internal; the export exposes counts, not routes.
      for(const index of ['retrySendClaims','retryPreparingByChat','requests','handoffSourceClaims','handoffNavigationClaims'])
        for(const [key,entry] of Object.entries(proofMeta[index]||{})) {
          const operationId=index==='handoffNavigationClaims'?key:entry?.operationId,joined=evidence.get(operationId);
          if(!joined)continue;
          joined.indexHits[index]++;
          for(const source of [entry?.sourceUrl,entry?.chatUrl,
              ...(['retryPreparingByChat','handoffSourceClaims'].includes(index)?[key]:[])]) {
            const candidate=canonical(source);if(candidate)joined.candidates.add(candidate);
          }
        }
      const preflights=new Map();
      const candidates=unknownGrants.slice(0,25).filter(([,grant])=>grant.kind==='handoff.sending'&&(grant.consumed===undefined||grant.consumed===false));
      if(candidates.length) {
        const deadline=Date.now()+30000;
        const bounded=async run=>{
          const remaining=deadline-Date.now();
          if(remaining<=0)throw {code:'HANDOFF_UNSPENT_OBSERVATION_TIMEOUT'};
          let timer;
          try {return await Promise.race([Promise.resolve().then(run),new Promise((_,reject)=>{
            timer=setTimeout(()=>reject({code:'HANDOFF_UNSPENT_OBSERVATION_TIMEOUT'}),remaining);
          })]);}finally {if(timer!==undefined)clearTimeout(timer);}
        };
        let openTabIds=null,openCode='HANDOFF_UNSPENT_OBSERVER_UNAVAILABLE';
        if(typeof readOpenTabIds==='function')try {openTabIds=await bounded(readOpenTabIds);}catch(error){
          openCode=error?.code==='HANDOFF_UNSPENT_OBSERVATION_TIMEOUT'?error.code:'HANDOFF_UNSPENT_TABS_UNAVAILABLE';
        }
        for(const [owner] of candidates) {
          let result={ok:false,code:openCode};
          if(typeof observeClosedUnspentHandoff==='function'&&openTabIds!==null) {
            let observationActive=true;
            try {
              const observed=await bounded(()=>observeClosedUnspentHandoff({storage,owner:Number(owner),openTabIds,live:()=>observationActive&&Date.now()<deadline}));
              result={ok:observed?.ok===true&&observed.code==='HANDOFF_UNSPENT_TOKEN_OBSERVED',code:/^HANDOFF_UNSPENT_[A-Z_]{1,64}$/.test(observed?.code||'')?observed.code:'HANDOFF_UNSPENT_OBSERVATION_UNKNOWN'};
            } catch(error) {
              result={ok:false,code:/^HANDOFF_UNSPENT_[A-Z_]{1,64}$/.test(error?.code||'')?error.code:'HANDOFF_UNSPENT_OBSERVATION_UNAVAILABLE'};
            } finally {observationActive=false;}
          }
          preflights.set(owner,result);
        }
      }
      const tabMetadata=[];
      for(let first=0;first<proofTabs.length;first+=25) {
        const owners=proofTabs.slice(first,first+25),keys=owners.map(tabId=>'chatgpt-completion-checkpoint:'+tabId),records=await batch(storage,keys);
        for(const tabId of owners) {
          const checkpoint=records['chatgpt-completion-checkpoint:'+tabId];
          const completionCheckpoint=!checkpoint?{status:'missing'}:canonical(checkpoint.url)!==url?{status:'foreign'}:
            {status:'matching',...pick(checkpoint,['schema','state','url','startedAt','requestId','requestSequence','nativeUserId']),
              ...(typeof checkpoint.promptKey==='string'&&checkpoint.promptKey.startsWith('/c/'+id+'|')?{promptKey:checkpoint.promptKey}:{})};
          // Select latest eligible tab record before route filtering: a newer
          // foreign request must not be hidden by an older matching receipt.
          const latest=receipts.filter(entry=>entry.tabId===tabId).at(-1);
          const sessionReceipt={storageArea:sessionStorageArea,ttlMs:86400000,
            ...(!latest?{status:'missing'}:!latest.url?{status:'unknown-source'}:canonical(latest.url)!==url?{status:'foreign'}:
              {status:'matching',...pick(latest,['tabId','url','requestId','startedAt','submittedUserId','operationId','cachedAt'])})};
          const activeGrantCounts={sameTab:0,sameChat:0,unknownSource:0,blocking:0};
          for(const [owner,grant] of Object.entries(proofMeta.active||{})) {
            if(!grant)continue;
            const sources=[grant.chatUrl,grant.sourceUrl,proofMeta.tabs?.[owner]?.url].map(canonical);
            const sameTab=Number(owner)===tabId,sameChat=sources.includes(url),unknownSource=!sources.some(Boolean);
            if(sameTab)activeGrantCounts.sameTab++;if(sameChat)activeGrantCounts.sameChat++;if(unknownSource)activeGrantCounts.unknownSource++;
            if(sameTab||sameChat||unknownSource)activeGrantCounts.blocking++;
          }
          const unknownSourceBlockers=unknownGrants.slice(0,25).map(([owner,grant])=>{
            const joined=evidence.get(grant.operationId),candidates=joined?[...joined.candidates]:[];
            return {...(preflights.has(owner)?{preflight:preflights.get(owner)}:{}),kind:typeof grant.kind==='string'&&/^[a-z][a-z0-9_.-]{0,63}$/.test(grant.kind)?grant.kind:'unknown',
              requestBindingSchema:!Object.hasOwn(grant,'requestBindingSchema')?'absent':grant.requestBindingSchema===1?1:'malformed',
              consumed:grant.consumed===true,consumedState:!Object.hasOwn(grant,'consumed')?'absent':grant.consumed===true?'true':grant.consumed===false?'false':'malformed',
              ownerTabIdValid:/^\d+$/.test(owner)&&Number.isSafeInteger(Number(owner))&&Number(owner)>=0,
              ...(Number.isFinite(grant.at)?{at:grant.at}:{}),
              ownerIsCurrentTab:Number(owner)===tabId,ownerHasRecordedTab:!!proofMeta.tabs?.[owner],
              sources:{chatUrl:sourceCategory(grant.chatUrl),sourceUrl:sourceCategory(grant.sourceUrl),recordedTabUrl:sourceCategory(proofMeta.tabs?.[owner]?.url)},
              indexEvidence:{uniqueCanonicalCandidates:candidates.length,currentChatCandidates:candidates.filter(candidate=>candidate===url).length,
                foreignChatCandidates:candidates.filter(candidate=>candidate!==url).length,
                hits:joined?.indexHits||{retrySendClaims:0,retryPreparingByChat:0,requests:0,handoffSourceClaims:0,handoffNavigationClaims:0},
                consumedOperationIndexed:typeof grant.operationId==='string'&&Object.hasOwn(proofMeta.retryConsumedOperations||{},grant.operationId)}};
          });
          tabMetadata.push({tabId,completionCheckpoint,sessionReceipt,activeGrantCounts,unknownSourceBlockers,...(waitSuffix?{waitSuffix:await suffix(checkpoint,tabId)}:{}),
            unknownSourceBlockersTruncated:unknownGrants.length>25});
        }
      }
      proofMetadata={ok:true,tabs:tabMetadata};
    } catch {proofMetadata={ok:false,errorCode:'PROOF_METADATA_READ_UNAVAILABLE'};}
    return {ok:true,goal,composers,proofMetadataVersion:1,proofMetadata};
  }
  return Object.freeze({snapshot,read,readAvailable,chatScope,matchesChat,operationsForChat,scopedSnapshot,chatState});
})();
