'use strict';

// Evidence for one Goal operation, not a complete journal export. The writer
// commits immutable event keys and meta together. A fixed head needs no writer
// barrier. Pending ingress and writer failures are outside this proof; callers
// check those fences and the current Goal/native state before any effect.
globalThis.ChatGPTGoalRecoveryJournal = (() => {
  const metaKey='chatgpt-journal:meta',prefix='chatgpt-journal:event:',batchSize=50;
  const creations=new Set(['goal.started','goal.answer_continue','goal.preparation_retried','goal.resumed','goal.wait_elapsed']);
  const snapshots=new WeakMap();
  const closedHandoffs=new WeakMap();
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
  async function foreignSuffixEvents({storage,url,tabId,fence,meta,goalId=null,operationId=null,firstSequence=fence?.requestSequence}) {
    const head=meta?.sequence,start=fence?.requestSequence,root='https://chatgpt.com/',limit=64;
    if(!nonempty(url)||chat(url)!==url||!validOwner(tabId)||!Number.isSafeInteger(start)||start<1||!Number.isSafeInteger(head)||head<start||
        !Number.isSafeInteger(firstSequence)||firstSequence<start||firstSequence>head+1||
        goalId!==null&&!nonempty(goalId)||operationId!==null&&!nonempty(operationId))fail('GOAL_JOURNAL_SCOPE','Invalid foreign suffix scope');
    const current=await header(storage);
    if(current.startedAt!==meta.startedAt||current.sequence<head)fail('GOAL_JOURNAL_HEAD','Foreign suffix journal identity changed');
    const requests=[],errors=[],resolved=[];let unresolved=0;
    const excluded=value=>goalId!==null&&value.goalId===goalId||operationId!==null&&value.operationId===operationId;
    const foreignError=contexts=>Array.isArray(contexts)&&contexts.length>0&&contexts.length<=16&&contexts.every(c=>
      c?.schema===1&&c.unknown===false&&validOwner(c.tabId)&&c.tabId!==tabId&&nonempty(c.kind)&&c.kind.length<=80&&
      (!c.kind.startsWith('goal.')||nonempty(c.goalId))&&
      (c.goalId===undefined||nonempty(c.goalId))&&(c.operationId===undefined||nonempty(c.operationId))&&!excluded(c)&&
      Array.isArray(c.routes)&&c.routes.length>0&&c.routes.length<=16&&c.routes.every(route=>nonempty(route)&&chat(route)===route&&route!==url));
    const scan=async(consume,afterBatch=null)=>{
      for(let last=head;last>=firstSequence;last-=batchSize) {
        await rows(storage,Math.max(firstSequence,last-batchSize+1),last,(event,sequence)=>{
          validate(event?.previousWriteError?{...event,previousWriteError:undefined}:event,sequence);consume(event,sequence);
        });
        if(afterBatch)await afterBatch();
      }
    };
    // Resolve each bounded batch against the entire fixed suffix, including
    // duplicate IDs and later conflicting witnesses outside that batch.
    const resolveBatch=async requests=>{
      const proofs=[],counts=new Map(),bindings=new Map(),byId=new Map(requests.map(e=>[e.requestId,e]));
      const requestIds=new Set(byId.keys()),proofCounts=new Map(),before=resolved.length;
      if(requests.length)await scan((e,sequence)=>{
        if(e.kind==='request.started'&&requestIds.has(e.requestId))counts.set(e.requestId,(counts.get(e.requestId)||0)+1);
        if(['goal.manual_started','request.source_bound'].includes(e.kind)&&requestIds.has(e.requestId)&&sequence>byId.get(e.requestId).sequence) {
          // At most two distinct proof types can agree. A third candidate is
          // sufficient to reject a duplicate; never retain the entire payload.
          const count=proofCounts.get(e.requestId)||0;if(count>=3)return;proofCounts.set(e.requestId,count+1);
          proofs.push({sequence,kind:e.kind,tabId:e.tabId,requestSequence:e.requestSequence,requestId:e.requestId,startedAt:e.startedAt,
            sourceUrl:e.sourceUrl,observedTabUrl:e.observedTabUrl,nativeUserSentAtMs:e.nativeUserSentAtMs,proof:e.proof,
            composerSourceUrl:e.composerSourceUrl,goalId:e.goalId,operationId:e.operationId,promptKey:e.promptKey,userId:e.userId,
            userSentAtMs:e.userSentAtMs,bindingProof:e.bindingProof,text:typeof e.text==='string'&&e.text.length<=10000?e.text:null});
        }
      });
      const names=[...new Set(proofs.filter(p=>p.kind==='goal.manual_started'&&nonempty(p.goalId)&&!excluded(p)).map(p=>'chatgpt-goal-composer-binding:'+p.goalId))];
      for(let first=0;first<names.length;first+=batchSize) {
        const values=await storage.get(names.slice(first,first+batchSize));
        if(!values||typeof values!=='object')fail('GOAL_JOURNAL_EVENT','Invalid persisted binding response');
        for(const name of names.slice(first,first+batchSize))bindings.set(name,values[name]);
      }
      for(const request of requests) {
        const candidates=proofs.filter(p=>p.sequence>request.sequence&&p.requestId===request.requestId);
        const wire=request.wire;
        if(wire&&(wire.url===url||wire.userId===fence.userId)||counts.get(request.requestId)!==1||!candidates.length&&!wire||candidates.some(p=>p.tabId!==request.tabId||p.startedAt!==request.eventAt)||
            ['goal.manual_started','request.source_bound'].some(kind=>candidates.filter(p=>p.kind===kind).length>1))continue;
        const typed=candidates.find(p=>p.kind==='request.source_bound');
        const destinations=[...(wire?[wire.url]:[]),...candidates.map(p=>{
          const binding=p.kind==='goal.manual_started'?bindings.get('chatgpt-goal-composer-binding:'+p.goalId):null;
          const route=chat(p.kind==='goal.manual_started'&&(typed||wire)?(p.sourceUrl===root?p.observedTabUrl:p.sourceUrl):binding?binding.url:p.sourceUrl),boundSource=p.sourceUrl===route||
            p.kind==='goal.manual_started'&&p.sourceUrl===root&&p.observedTabUrl===route;
          if(!route||!boundSource||route===url||excluded(p)||!nonempty(p.userId)||p.userId===fence.userId||wire&&p.userId!==wire.userId||
              chat(p.observedTabUrl)&&chat(p.observedTabUrl)!==route||typeof p.promptKey!=='string'||!p.promptKey.startsWith(new URL(route).pathname+'|'))return null;
          if(p.kind==='request.source_bound')return p.requestSequence===request.sequence&&p.proof==='captured-native-user'&&
            (p.operationId??null)===request.operationId&&Number.isFinite(p.nativeUserSentAtMs)&&Math.abs(p.nativeUserSentAtMs-p.startedAt)<=10000?route:null;
          const clock=Number.isFinite(p.userSentAtMs)&&Math.abs(p.userSentAtMs-p.startedAt)<=10000||
            p.userSentAtMs===null&&p.bindingProof==='request-user-id';
          const manual=goalId!==null&&nonempty(p.goalId)&&request.operationId===null&&p.operationId===p.goalId&&p.composerSourceUrl===root&&p.text!==null&&clock;
          // Captured immutable source proof outlives the mutable composer index.
          // Its matching immutable manual witness may not contradict identity.
          if(typed||wire)return manual&&p.userId===(typed?typed.userId:wire.userId)&&(!typed||p.promptKey===typed.promptKey)&&
            (!typed||p.userSentAtMs===null||p.userSentAtMs===typed.nativeUserSentAtMs)?route:null;
          return manual&&binding?.url===route&&
            binding.tabId===p.tabId&&binding.requestId===p.requestId&&binding.startedAt===p.startedAt&&binding.userId===p.userId&&
            binding.promptKey===p.promptKey&&binding.userSentAtMs===p.userSentAtMs&&binding.userText===p.text&&binding.bindingProof===p.bindingProof?route:null;
        })];
        if(destinations.every(route=>route&&route===destinations[0]))resolved.push(request.sequence);
      }
      unresolved+=requests.length-(resolved.length-before);
      if(unresolved>limit)fail('GOAL_JOURNAL_OVERFLOW','Too many unproven ROOT requests in the fixed suffix');
    };
    await scan((e,sequence)=>{
      if(e.previousWriteError&&foreignError(e.previousWriteContexts))errors.push(sequence);
      if(e.kind==='request.started'&&page(e.sourceUrl)===root&&page(e.observedTabUrl)===root&&validOwner(e.tabId)&&e.tabId!==tabId&&
          (e.operationId==null||nonempty(e.operationId))&&!excluded(e)&&nonempty(e.requestId)&&e.requestId!==fence.requestId&&Number.isFinite(e.eventAt)&&e.eventAt>0) {
        const wire=e.schema===1&&e.wireSourceProof==='captured-conversation-id'&&typeof e.wireSourceUrl==='string'&&
          /^https:\/\/chatgpt\.com\/c\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(e.wireSourceUrl||'')&&
          typeof e.wireUserId==='string'&&/^[a-z0-9-]{16,64}$/i.test(e.wireUserId)?{url:e.wireSourceUrl,userId:e.wireUserId}:null;
        requests.push({sequence,tabId:e.tabId,requestId:e.requestId,eventAt:e.eventAt,operationId:e.operationId??null,wire});
      }
      if(errors.length>limit)fail('GOAL_JOURNAL_OVERFLOW','Too many scoped write errors in the fixed suffix');
    },async()=>{while(requests.length>=limit)await resolveBatch(requests.splice(0,limit));});
    if(requests.length)await resolveBatch(requests.splice(0));
    const latest=await header(storage);
    if(latest.startedAt!==meta.startedAt||latest.sequence<head)fail('GOAL_JOURNAL_HEAD','Foreign suffix journal identity changed');
    return immutable({requestSequences:resolved.sort((a,b)=>a-b),writeErrorSequences:errors.sort((a,b)=>a-b)});
  }
  const validOwner=value=>Number.isSafeInteger(value)&&value>=0;
  function observationStorage(storage,live) {
    const check=()=>{
      let current=false;try{current=typeof live==='function'&&live()===true;}catch{}
      if(!current)fail('HANDOFF_UNSPENT_OBSERVATION_CANCELLED','The read-only observation was cancelled');
    };
    check();
    return {get:async keys=>{check();const values=await storage.get(keys);check();return values;}};
  }
  function closedOwner(owner,openTabIds,journalError) {
    if(!validOwner(owner)||!Array.isArray(openTabIds)||openTabIds.some(id=>!validOwner(id)))
      fail('HANDOFF_UNSPENT_SCOPE','A complete valid owner observation is required');
    if(openTabIds.includes(owner))fail('HANDOFF_UNSPENT_OWNER_OPEN','The handoff owner is still open');
    if(journalError!==undefined&&journalError!=='')fail('HANDOFF_UNSPENT_JOURNAL','Journal health is not established');
  }
  async function closedHandoffState(storage,meta,owner) {
    const active=meta.active?.[owner],operationId=active?.operationId;
    if(!meta.active||Array.isArray(meta.active)||!active||active.kind!=='handoff.sending'||!nonempty(operationId)||!Number.isFinite(active.at)||active.at<=0||
        active.consumed!==undefined&&active.consumed!==false||active.requestBinding!=null||
        active.requestBindingSchema!==undefined&&active.requestBindingSchema!==1||
        Object.entries(meta.active||{}).some(([id,value])=>Number(id)!==owner&&value?.operationId===operationId))
      fail('HANDOFF_UNSPENT_ACTIVE','The exact unconsumed handoff grant is not established');
    const sources=Object.entries(meta.handoffSourceClaims||{}).filter(([,claim])=>claim?.operationId===operationId);
    const sourceUrl=sources.length===1&&chat(sources[0][0]),sourceClaim=sources[0]?.[1],navigation=meta.handoffNavigationClaims?.[operationId];
    if(!sourceUrl||sources[0][0]!==sourceUrl||sourceClaim.tabId!==owner||!navigation||navigation.tabId!==owner||navigation.sourceUrl!==sourceUrl)
      fail('HANDOFF_UNSPENT_CLAIM','The original handoff source claims are missing or conflicting');
    if(Object.values(meta.requests||{}).some(value=>value?.operationId===operationId)||
        Object.values(meta.retrySendClaims||{}).some(value=>value?.operationId===operationId)||
        Object.values(meta.retryPreparingByChat||{}).some(value=>value?.operationId===operationId)||
        Object.hasOwn(meta.retryConsumedOperations||{},operationId)||Object.hasOwn(meta.retryReleasedOperations||{},operationId))
      fail('HANDOFF_UNSPENT_REQUEST','The operation has a conflicting request or send index');
    const recordKey='chatgpt-handoff:'+owner,goalReceipt='chatgpt-goal-cas:provisional',retryReceipt='chatgpt-retry-cas:provisional';
    const values=await storage.get([recordKey,goalReceipt,retryReceipt]);
    if(!values||typeof values!=='object')fail('HANDOFF_UNSPENT_STATE','Invalid handoff storage response');
    if(values[goalReceipt]!=null||values[retryReceipt]!=null)fail('HANDOFF_UNSPENT_PROVISIONAL','A provisional transaction is unresolved');
    const record=values[recordKey];
    if(!record||record.id!==operationId||record.sourceUrl!==sourceUrl||record.tabId!==undefined&&record.tabId!==owner||
        !['navigating','sending','failed'].includes(record.stage)||record.sendReceipt!=null||record.acceptance!=null||
        record.observedAcceptance!=null||record.acceptedUserId!=null||record.requestBinding!=null||record.requestWitnessOverflow||
        record.requestWitnesses!=null&&(!Array.isArray(record.requestWitnesses)||record.requestWitnesses.length))
      fail('HANDOFF_UNSPENT_STATE','The preserved handoff is missing, changed or already accepted');
    return immutable({owner,operationId,sourceUrl,active,sourceClaim,navigation,record});
  }
  function finishClosedHandoff(storage,meta,state) {
    const plan=immutable({ok:true,code:'HANDOFF_UNSPENT_TOKEN_OBSERVED',kind:'closed-unspent-handoff-token-observation',
      head:meta.sequence,journalStartedAt:meta.startedAt});
    closedHandoffs.set(plan,{storage,meta,state});
    return plan;
  }
  // Current-token observation only, never a historical never-sent claim.
  // Authorization atomically consumes this token before MAIN can send. The
  // writer must still recheck closed ownership and all live commit fences.
  async function observeClosedUnspentHandoff({storage,owner,openTabIds,journalError,live=()=>true}) {
    closedOwner(owner,openTabIds,journalError);
    const observing=observationStorage(storage,live);
    const meta=await header(observing),state=await closedHandoffState(observing,meta,owner);
    const current=await header(observing),fresh=await closedHandoffState(observing,current,owner);
    if(!Number.isFinite(meta.startedAt)||meta.startedAt<=0||current.startedAt!==meta.startedAt||current.sequence<meta.sequence||
        JSON.stringify(fresh)!==JSON.stringify(state))
      fail('HANDOFF_UNSPENT_CHANGED','The handoff observation changed while reading');
    return finishClosedHandoff(storage,current,fresh);
  }
  async function refreshClosedUnspentHandoff({storage,plan,openTabIds,journalError,live=()=>true,expectedOwner,expectedOperationId,expectedToken}) {
    const prior=closedHandoffs.get(plan);
    if(!prior||prior.storage!==storage)fail('HANDOFF_UNSPENT_SNAPSHOT','Refresh requires this reader original storage observation');
    if(expectedOwner!==undefined&&expectedOwner!==prior.state.owner||expectedOperationId!==undefined&&expectedOperationId!==prior.state.operationId||
        expectedToken!==undefined&&JSON.stringify(expectedToken)!==JSON.stringify(prior.state.active))
      fail('HANDOFF_UNSPENT_SCOPE','The private observation does not match the expected event scope');
    const fresh=await observeClosedUnspentHandoff({storage,owner:prior.state.owner,openTabIds,journalError,live}),next=closedHandoffs.get(fresh);
    if(next.meta.startedAt!==prior.meta.startedAt||next.meta.sequence<plan.head||JSON.stringify(next.state)!==JSON.stringify(prior.state))
      fail('HANDOFF_UNSPENT_CHANGED','The current token or its preserved handoff changed');
    return fresh;
  }
  const closedObservation=observe=>async input=>{
    try{return await observe(input);}
    catch(error) {
      // Shared Goal readers keep their existing API. This boundary emits only
      // coarse handoff codes, never the failing row or storage error payload.
      if(error?.code==='GOAL_JOURNAL_META')fail('HANDOFF_UNSPENT_JOURNAL_META','The journal header is missing or corrupt');
      throw error;
    }
  };
  return Object.freeze({read,refresh,foreignSuffixEvents,observeClosedUnspentHandoff:closedObservation(observeClosedUnspentHandoff),
    refreshClosedUnspentHandoff:closedObservation(refreshClosedUnspentHandoff)});
})();
