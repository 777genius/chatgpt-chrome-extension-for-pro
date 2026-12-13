'use strict';

// Evidence for one Goal operation, not a complete journal export. The writer
// commits immutable event keys and meta together. A fixed head needs no writer
// barrier. Pending ingress and writer failures are outside this proof; callers
// check those fences and the current Goal/native state before any effect.
globalThis.ChatGPTGoalRecoveryJournal = (() => {
  const metaKey='chatgpt-journal:meta',prefix='chatgpt-journal:event:',batchSize=50;
  const creations=new Set(['goal.started','goal.answer_continue','goal.preparation_retried','goal.resumed','goal.wait_elapsed']);
  const snapshots=new WeakMap();
  const key=sequence=>prefix+String(sequence).padStart(12,'0');
  const fail=(code,message)=>{throw Object.assign(Error(message),{code});};
  const nonempty=value=>typeof value==='string'&&value.length>0;
  function page(value) {
    try {
      const url=new URL(value);
      if(url.origin!=='https://chatgpt.com'||url.search||url.hash)return null;
      const path=url.pathname.replace(/\/$/,'');
      return !path?'https://chatgpt.com/':/^\/c\/[a-z0-9-]+$/.test(path)?url.origin+path:null;
    }catch{return null;}
  }
  const chat=value=>{const url=page(value);return url==='https://chatgpt.com/'?null:url;};
  // Copy only retained evidence. Freezing never changes objects supplied by an
  // injected storage adapter, and a caller cannot alter a refresh's prior proof.
  function immutable(value) {
    if(!value||typeof value!=='object')return value;
    return Object.freeze(Array.isArray(value)?value.map(immutable):
      Object.fromEntries(Object.entries(value).map(([name,item])=>[name,immutable(item)])));
  }
  function scopeFor(input) {
    const url=chat(input?.url),goalId=input?.goalId,operationId=input?.operationId;
    if(!url||!nonempty(goalId)||!nonempty(operationId))fail('GOAL_JOURNAL_SCOPE','Invalid Goal journal scope');
    const baselineOperationId=input.baselineOperationId??null;
    if(baselineOperationId!==null&&(!nonempty(baselineOperationId)||baselineOperationId===operationId))
      fail('GOAL_JOURNAL_SCOPE','Invalid baseline operation');
    let baselineHandoff=null;
    if(input.baselineHandoff!=null) {
      const value=input.baselineHandoff,sourceUrl=chat(value.sourceUrl);
      if(baselineOperationId!==null||input.manualStart!=null||!nonempty(value.id)||value.id===operationId||!sourceUrl||sourceUrl===url)
        fail('GOAL_JOURNAL_SCOPE','Invalid baseline handoff');
      baselineHandoff={id:value.id,sourceUrl};
    }
    let manualStart=null;
    if(input.manualStart!=null) {
      const value=input.manualStart;
      if(baselineOperationId||!Number.isInteger(value.tabId)||value.tabId<0||!nonempty(value.requestId)||
          !Number.isFinite(value.startedAt)||value.startedAt<=0||!page(value.sourceUrl))
        fail('GOAL_JOURNAL_SCOPE','Invalid original manual request binding');
      manualStart={tabId:value.tabId,requestId:value.requestId,startedAt:value.startedAt,sourceUrl:page(value.sourceUrl)};
    }
    const tabIds=input.tabIds??[];
    if(!Array.isArray(tabIds)||tabIds.some(id=>!Number.isInteger(id)||id<0))fail('GOAL_JOURNAL_SCOPE','Invalid Goal owner tabs');
    return immutable({url,goalId,operationId,baselineOperationId,baselineHandoff,manualStart,tabIds:[...new Set(tabIds)]});
  }
  async function header(storage) {
    const value=await storage.get(metaKey),meta=value?.[metaKey];
    if(!meta||typeof meta!=='object'||Array.isArray(meta)||!Number.isSafeInteger(meta.sequence)||meta.sequence<0)
      fail('GOAL_JOURNAL_META','Journal head is missing or corrupt');
    return immutable(meta);
  }
  async function rows(storage,first,last,consume) {
    // Splitting oversized responses still releases each small response before
    // reading the next. No recursive merge retains a large foreign payload.
    const keys=Array.from({length:last-first+1},(_,index)=>key(first+index));
    let values;
    try {values=await storage.get(keys);}
    catch(error) {
      if(first===last)throw error;
      const middle=Math.floor((first+last)/2);
      if(await rows(storage,middle+1,last,consume)===false)return false;
      return rows(storage,first,middle,consume);
    }
    if(!values||typeof values!=='object')fail('GOAL_JOURNAL_EVENT','Invalid journal storage response');
    // Descending order lets the caller stop precisely at its earliest anchor.
    for(let sequence=last;sequence>=first;sequence--) {
      const event=values[key(sequence)];
      if(consume(event,sequence)===false)return false;
    }
    return true;
  }
  function validate(event,sequence) {
    if(!event||typeof event!=='object'||Array.isArray(event)||event.sequence!==sequence||!nonempty(event.kind)||
        event.schema!==undefined&&event.schema!==1||event.previousWriteError)
      fail('GOAL_JOURNAL_EVENT',`Journal event #${sequence} is missing or corrupt`);
  }
  function onChat(event,scope) {
    return ['sourceUrl','observedTabUrl','url','chatUrl','targetUrl'].some(name=>chat(event[name])===scope.url)||
      chat(event.changes?.url)===scope.url||
      ['sourceChatId','targetChatId','observedChatId'].some(name=>event[name]===scope.url.split('/').at(-1));
  }
  function ingress(event,owners,scope) {
    if(event.kind!=='request.started')return false;
    const source=chat(event.sourceUrl),observed=chat(event.observedTabUrl);
    return owners.has(event.tabId)||onChat(event,scope)||!source&&!observed;
  }
  function retained(event,scope,owners) {
    return event.operationId===scope.operationId||event.operationId===scope.baselineOperationId&&scope.baselineOperationId!==null||
      scope.baselineHandoff&&event.operationId===scope.baselineHandoff.id||
      event.goalId===scope.goalId||onChat(event,scope)||ingress(event,owners,scope)||
      scope.manualStart&&event.tabId===scope.manualStart.tabId&&event.requestId===scope.manualStart.requestId;
  }
  function anchorsFor(scope) {
    return {operations:new Map([[scope.operationId,null],...(scope.baselineOperationId?[[scope.baselineOperationId,null]]:[])]),manual:null,handoff:null};
  }
  function anchor(event,scope,anchors,owners) {
    if(anchors.operations.has(event.operationId)&&creations.has(event.kind)) {
      if(event.goalId!==scope.goalId||chat(event.sourceUrl)!==scope.url||event.phase!=='preparing'||
          !Number.isInteger(event.tabId)||event.tabId<0)
        fail('GOAL_JOURNAL_ANCHOR','Operation creation is corrupt or belongs to another Goal');
      if(anchors.operations.get(event.operationId))fail('GOAL_JOURNAL_ANCHOR','Operation creation is ambiguous');
      anchors.operations.set(event.operationId,immutable({kind:'operation-creation',operationId:event.operationId,
        sequence:event.sequence,tabId:event.tabId,eventKind:event.kind}));
      owners.add(event.tabId);
    }
    const handoff=scope.baselineHandoff;
    if(handoff&&event.operationId===handoff.id&&event.kind==='handoff.navigating') {
      if(event.goalId!==scope.goalId||chat(event.sourceUrl)!==handoff.sourceUrl||!Number.isInteger(event.tabId)||event.tabId<0)
        fail('GOAL_JOURNAL_ANCHOR','Handoff navigation is corrupt or belongs to another Goal');
      // Uniqueness covers the verified suffix and later refreshes. The older
      // prefix is outside this bounded proof, just as for operation creations.
      if(anchors.handoff)fail('GOAL_JOURNAL_ANCHOR','Handoff navigation is ambiguous');
      anchors.handoff=immutable({kind:'handoff-navigation',operationId:handoff.id,sourceUrl:handoff.sourceUrl,
        sequence:event.sequence,tabId:event.tabId,eventKind:event.kind});
      owners.add(event.tabId);
    }
    const manual=scope.manualStart;
    if(manual&&event.kind==='request.started'&&event.tabId===manual.tabId&&event.requestId===manual.requestId&&
        event.eventAt===manual.startedAt&&page(event.sourceUrl)===manual.sourceUrl) {
      if(event.operationId||anchors.manual)fail('GOAL_JOURNAL_ANCHOR','Original manual request is automatic or ambiguous');
      anchors.manual=immutable({kind:'manual-request',sequence:event.sequence,tabId:event.tabId,requestId:manual.requestId});
    }
    if((anchors.operations.has(event.operationId)||handoff&&event.operationId===handoff.id)&&Number.isInteger(event.tabId)&&event.tabId>=0)owners.add(event.tabId);
  }
  const complete=(scope,anchors)=>[...anchors.operations.values()].every(Boolean)&&(!scope.manualStart||anchors.manual)&&(!scope.baselineHandoff||anchors.handoff);
  function finish(meta,scope,events,firstSequence,anchors,owners) {
    const head=meta.sequence;
    const verification=immutable({kind:'goal-operation-suffix',contiguous:true,firstSequence,head,
      anchors:[...anchors.operations.values(),...(anchors.manual?[anchors.manual]:[]),...(anchors.handoff?[anchors.handoff]:[])]});
    const snapshot=Object.freeze({ok:true,schema:1,meta,events:Object.freeze(events.sort((a,b)=>a.sequence-b.sequence)),
      firstSequence,head,scope,verification,storageError:''});
    snapshots.set(snapshot,{scope,anchors,owners:new Set(owners)});
    return snapshot;
  }
  async function read(storage,input) {
    const scope=scopeFor(input),meta=await header(storage),anchors=anchorsFor(scope),events=[];
    const owners=new Set([...scope.tabIds,...(scope.manualStart?[scope.manualStart.tabId]:[])]);
    const initialOwners=new Set(owners),sequences=new Set();
    let firstSequence=0;
    for(let last=meta.sequence;last>=1&&!firstSequence;last-=batchSize) {
      await rows(storage,Math.max(1,last-batchSize+1),last,(event,sequence)=>{
        validate(event,sequence);anchor(event,scope,anchors,owners);
        if(retained(event,scope,owners)){events.push(immutable(event));sequences.add(sequence);}
        if(complete(scope,anchors)){firstSequence=sequence;return false;}
      });
    }
    if(!firstSequence)fail('GOAL_JOURNAL_ANCHOR','Required Goal operation, manual request or handoff navigation is missing');
    // An owner's request from another source can precede discovery of that
    // owner's creation anchor in the backwards scan. Catch up in small batches
    // instead of buffering request payloads from every other chat.
    if([...owners].some(id=>!initialOwners.has(id))) {
      for(let first=firstSequence;first<=meta.sequence;first+=batchSize)
        await rows(storage,first,Math.min(meta.sequence,first+batchSize-1),(event,sequence)=>{
          validate(event,sequence);
          if(!sequences.has(sequence)&&ingress(event,owners,scope)){events.push(immutable(event));sequences.add(sequence);}
        });
    }
    return finish(meta,scope,events,firstSequence,anchors,owners);
  }
  async function refresh(storage,snapshot) {
    const prior=snapshots.get(snapshot);
    if(!prior)fail('GOAL_JOURNAL_SNAPSHOT','Refresh requires an original Goal journal snapshot');
    const meta=await header(storage);
    if(meta.sequence<snapshot.head||meta.startedAt!==snapshot.meta.startedAt)
      fail('GOAL_JOURNAL_HEAD','Journal head regressed or its identity changed');
    const anchors={operations:new Map(prior.anchors.operations),manual:prior.anchors.manual,handoff:prior.anchors.handoff},owners=new Set(prior.owners);
    const events=[...snapshot.events];
    for(let first=snapshot.head+1;first<=meta.sequence;first+=batchSize)
      await rows(storage,first,Math.min(meta.sequence,first+batchSize-1),(event,sequence)=>{
        validate(event,sequence);anchor(event,prior.scope,anchors,owners);
        if(retained(event,prior.scope,owners))events.push(immutable(event));
      });
    if([...owners].some(id=>!prior.owners.has(id))) {
      const sequences=new Set(events.map(event=>event.sequence));
      // A newly discovered owner may have ingress anywhere in the verified suffix.
      for(let first=snapshot.firstSequence;first<=meta.sequence;first+=batchSize)
        await rows(storage,first,Math.min(meta.sequence,first+batchSize-1),(event,sequence)=>{
          validate(event,sequence);
          if(!sequences.has(sequence)&&ingress(event,owners,prior.scope)){events.push(immutable(event));sequences.add(sequence);}
        });
    }
    return finish(meta,prior.scope,events,snapshot.firstSequence,anchors,owners);
  }
  return Object.freeze({read,refresh});
})();
