'use strict';

// Read-only evidence for an already submitted handoff whose MAIN reply was
// lost. This never creates a click receipt, a send grant, or a storage write.
globalThis.ChatGPTHandoffAcceptanceProof=(()=>{
  const metaKey='chatgpt-journal:meta',prefix='chatgpt-journal:event:';
  const key=n=>prefix+String(n).padStart(12,'0');
  const nonempty=value=>typeof value==='string'&&value.length>0;
  const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
  function page(value) {
    try {const u=new URL(value);return u.origin==='https://chatgpt.com'&&
      (u.pathname==='/'||/^\/c\/[a-z0-9-]+\/?$/.test(u.pathname))?
      u.origin+(u.pathname==='/'?'/':u.pathname.replace(/\/$/,'')):null;}catch{return null;}
  }
  const chat=value=>{const result=page(value);return result==='https://chatgpt.com/'?null:result;};
  const current=proof=>{try{return typeof proof==='function'&&proof()===true;}catch{return false;}};
  function compact(row,operationId) {
    const fields=['schema','sequence','kind','operationId','goalId','handoffId','tabId','sourceUrl','targetUrl',
      'observedTabUrl','requestId','eventAt','recordedAt','phase','reason','statusCode','error'];
    const result=Object.fromEntries(fields.filter(name=>Object.hasOwn(row,name)).map(name=>[name,row[name]]));
    if(row.operationId===operationId&&['handoff.native_seed','send.authorized','send.dispatched'].includes(row.kind)) {
      result.text=row.text;
      for(const name of ['requestedText','preparedAt','nativeText'])if(Object.hasOwn(row,name))result[name]=row[name];
    }
    return result;
  }
  async function readOperation(storage,handoff,tabId) {
    try {
      if(!nonempty(handoff?.id)||!chat(handoff.sourceUrl)||!Number.isInteger(tabId)||tabId<0)return null;
      const meta=(await storage.get(metaKey))?.[metaKey];
      if(!meta||!Number.isSafeInteger(meta.sequence)||meta.sequence<1||meta.previousWriteError)return null;
      const events=[];let anchorSequence=null;
      for(let last=meta.sequence;last>=1&&anchorSequence===null;) {
        const first=Math.max(1,last-24),keys=Array.from({length:last-first+1},(_,i)=>key(first+i));
        const values=await storage.get(keys);
        for(let n=last;n>=first;n--) {
          const row=values?.[key(n)];
          if(!row||row.sequence!==n||!nonempty(row.kind)||row.schema!==undefined&&row.schema!==1||row.previousWriteError)return null;
          events.push(compact(row,handoff.id));
          if(row.kind==='handoff.navigating'&&row.operationId===handoff.id) {
            if(row.tabId!==tabId||chat(row.sourceUrl)!==chat(handoff.sourceUrl)||row.goalId!==handoff.goalId)return null;
            anchorSequence=n;break;
          }
        }
        last=first-1;
      }
      if(anchorSequence===null||!same((await storage.get(metaKey))?.[metaKey],meta))return null;
      return {events:events.reverse(),meta,anchorSequence};
    }catch{return null;}
  }
  function eligible(h,g,tabId,target) {
    return h&&g&&h.asFile!==true&&['sending','awaiting-confirmation'].includes(h.stage)&&!h.sendReceipt&&!h.acceptance&&!h.observedAcceptance&&
      nonempty(h.id)&&nonempty(h.prompt)&&chat(h.sourceUrl)&&chat(h.sourceUrl)!==target&&
      ['https://chatgpt.com/',target].includes(page(h.targetUrl))&&nonempty(g.id)&&h.goalId===g.id&&g.phase==='handoff'&&
      chat(g.url)===chat(h.sourceUrl)&&g.handoffId===h.id&&g.handoffTabId===tabId&&
      !g.stopRequested&&!g.pauseRequested&&!g.operation&&!g.manualPending&&
      !(g.manualPendingQueue||[]).length&&!g.manualOverride;
  }
  function requestFor(snapshot,h,tabId,target) {
    const events=snapshot.events,own=events.filter(e=>e.operationId===h.id);
    if(own.some(e=>e.tabId!==tabId))return null;
    if(Object.entries(snapshot.meta.active||{}).some(([owner,a])=>
        (Number(owner)===tabId||[h.sourceUrl,target].includes(chat(a?.chatUrl||a?.sourceUrl)))&&
        (Number(owner)!==tabId||a?.operationId!==h.id||a.kind!=='handoff.sending'||a.consumed!==true)))return null;
    const sending=own.filter(e=>e.kind==='handoff.sending'),authorized=own.filter(e=>e.kind==='send.authorized'),
      requests=own.filter(e=>e.kind==='request.started');
    if(sending.length!==1||authorized.length!==1||requests.length!==1)return null;
    const sent=sending[0],grant=authorized[0],request=requests[0],sendPage=page(grant.sourceUrl);
    if(!['https://chatgpt.com/',target].includes(sendPage)||page(request.sourceUrl)!==sendPage||
        chat(sent.sourceUrl)!==chat(h.sourceUrl)||!['https://chatgpt.com/',target].includes(page(sent.targetUrl))||
        grant.text!==h.prompt||!nonempty(request.requestId)||!Number.isFinite(grant.recordedAt)||
        !Number.isFinite(request.eventAt)||request.eventAt<grant.recordedAt||request.eventAt-grant.recordedAt>15000||
        !(snapshot.anchorSequence<sent.sequence&&sent.sequence<grant.sequence&&grant.sequence<request.sequence))return null;
    const seed=h.nativeSubmissionSeed,seeds=own.filter(e=>e.kind==='handoff.native_seed');
    let submittedText=h.prompt;
    if(seed!==undefined) {
      const audit=seeds[0];
      if(!seed||seed.operationId!==h.id||seed.requestedText!==h.prompt||!nonempty(seed.submittedText)||
          seed.submittedText.length>48000||page(seed.sendUrl)!==sendPage||!Number.isFinite(seed.preparedAt)||seed.preparedAt<=0||
          seed.preparedAt>grant.recordedAt||seeds.length!==1||audit.text!==seed.submittedText||
          audit.requestedText!==h.prompt||audit.preparedAt!==seed.preparedAt||page(audit.sourceUrl)!==sendPage||
          !(snapshot.anchorSequence<audit.sequence&&audit.sequence<grant.sequence)||grant.nativeText!==seed.submittedText)return null;
      submittedText=seed.submittedText;
    } else if(seeds.length||grant.nativeText!==undefined&&grant.nativeText!==h.prompt)return null;
    const scoped=e=>e.tabId===tabId||e.goalId===h.goalId||[h.sourceUrl,target].includes(chat(e.sourceUrl))||
      [h.sourceUrl,target].includes(chat(e.observedTabUrl))||e.kind==='request.started'&&
      (!Number.isInteger(e.tabId)||!page(e.sourceUrl)&&!page(e.observedTabUrl));
    if(events.some(e=>scoped(e)&&(
      ['handoff.sent','handoff.failed','handoff.superseded','send.not_clicked','goal.stopped','goal.stop_requested','goal.paused'].includes(e.kind)||
      ['send.authorized','handoff.sending','goal.send_intent','retry.send_intent'].includes(e.kind)&&e.operationId!==h.id||
      e.kind==='request.started'&&e!==request&&
        (e.sequence<request.sequence||e.tabId!==tabId||e.operationId||chat(e.sourceUrl)!==target||
          !nonempty(e.requestId)||e.requestId===request.requestId||!Number.isFinite(e.eventAt)||e.eventAt<=request.eventAt))))return null;
    const dispatches=own.filter(e=>e.kind==='send.dispatched');
    if(dispatches.length>1||dispatches.some(e=>e.text!==submittedText||e.sequence<=grant.sequence))return null;
    return {...request,submittedText};
  }
  function receiptProof(receipt,request,h,tabId,target) {
    return receipt&&receipt.requestId===request.requestId&&receipt.startedAt===request.eventAt&&
      receipt.operationId===h.id&&receipt.tabId===tabId&&nonempty(receipt.submittedUserId)&&
      (h.nativeSubmissionSeed!==undefined?receipt.submittedText===request.submittedText:
        receipt.submittedText===undefined||receipt.submittedText===request.submittedText)&&
      ['https://chatgpt.com/',target].includes(page(receipt.url||request.sourceUrl))&&
      (!receipt.url||page(receipt.url)===page(request.sourceUrl));
  }
  function nativeProof(native,receipt,submittedText,target) {
    if(!native?.ok||chat(native.url)!==target||native.isReadOnly!==false||native.historicalUserBound!==true||
        native.userId!==receipt.submittedUserId||native.userText!==submittedText||!nonempty(native.promptKey)||
        !native.promptKey.startsWith(new URL(target).pathname+'|')||!Number.isFinite(native.userSentAtMs)||
        Math.abs(native.userSentAtMs-receipt.startedAt)>10000||!Array.isArray(native.firstTurnMessageIds)||
        native.firstTurnMessageIds[0]!==native.userId||native.firstTurnMessageIds.filter(id=>id===native.userId).length!==1)return null;
    return {targetUrl:target,messageId:native.userId,entryId:native.entryId||null,promptKey:native.promptKey,
      userSentAtMs:native.userSentAtMs,firstTurnMessageIds:native.firstTurnMessageIds};
  }
  async function observe({storage,handoff,goal,tabId,targetUrl,readReceipt,probe,getCurrent,proofStillCurrent}) {
    try {
      const target=chat(targetUrl),initialHandoff=JSON.stringify(handoff),initialGoal=JSON.stringify(goal);
      if(!target||!Number.isInteger(tabId)||tabId<0||!eligible(handoff,goal,tabId,target)||!current(proofStillCurrent))return null;
      const journal=await readOperation(storage,handoff,tabId);
      if(!journal||!current(proofStillCurrent))return null;
      const request=requestFor(journal,handoff,tabId,target);
      if(!request||!Number.isFinite(goal.startedAt)||!Number.isFinite(goal.deadlineAt)||
          request.eventAt<goal.startedAt||request.eventAt>=goal.deadlineAt)return null;
      const selection={requestId:request.requestId,startedAt:request.eventAt};
      const receipt=await readReceipt(selection);
      if(!receiptProof(receipt,request,handoff,tabId,target)||!current(proofStillCurrent))return null;
      const args={targetUrl:target,...selection,submittedUserId:receipt.submittedUserId,submittedText:request.submittedText};
      const native=nativeProof(await probe(args),receipt,request.submittedText,target);
      if(!native||!current(proofStillCurrent))return null;
      const freshNative=nativeProof(await probe(args),receipt,request.submittedText,target),freshReceipt=await readReceipt(selection);
      const fresh=await getCurrent(),tail=await readOperation(storage,handoff,tabId);
      if(!same(native,freshNative)||!same(receipt,freshReceipt)||JSON.stringify(fresh?.handoff)!==initialHandoff||
          JSON.stringify(fresh?.goal)!==initialGoal||chat(fresh?.targetUrl)!==target||!same(journal,tail)||
          !current(proofStillCurrent))return null;
      return {acceptance:{targetUrl:target,messageId:native.messageId,entryId:native.entryId},
        observedAcceptance:{kind:'request-native',operationId:handoff.id,requestId:request.requestId,
          startedAt:request.eventAt,submittedUserId:receipt.submittedUserId,submittedText:request.submittedText},journal};
    }catch{return null;}
  }
  const sameOperation=(a,b)=>!!a&&!!b&&Number.isSafeInteger(a.anchorSequence)&&a.anchorSequence>0&&
    Array.isArray(a.events)&&Array.isArray(b.events)&&!!a.meta&&!!b.meta&&same(a,b);
  return Object.freeze({observe,readOperation,sameOperation});
})();
