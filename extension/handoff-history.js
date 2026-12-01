'use strict';
// Keep only native user-facing history. An automatic user message is removed
// solely when its exact payload and native timestamp match one durable send
// and request; identical user-authored text is not enough to suppress it.
globalThis.ChatGPTHandoffHistory = (() => {
  // Full history is preferred. A compacted journal may be used for filtering
  // only when its retained suffix is gap-free and every native user message
  // was sent after that suffix began. Older unknown sends must not leak into
  // a handoff as if they were user-authored context.
  function canFilter(messages,events,meta) {
    if(!Array.isArray(messages)||!Array.isArray(events)||!meta||
        !Number.isSafeInteger(meta.sequence)||meta.sequence<0)return false;
    if(events.length===meta.sequence&&events.every((e,i)=>e?.sequence===i+1))return true;
    const floor=meta.journalFloor,pruned=meta.journalPrunedCount;
    if(!Number.isSafeInteger(floor)||floor<2||floor>meta.sequence||
        !Number.isSafeInteger(pruned)||pruned<1)return false;
    let previous=0,retainedBefore=0,expected=floor,first=null;
    for(const event of events) {
      const sequence=event?.sequence;
      if(!Number.isSafeInteger(sequence)||sequence<=previous||sequence>meta.sequence)return false;
      previous=sequence;
      if(sequence<floor){retainedBefore++;continue;}
      if(sequence!==expected++)return false;
      if(!first)first=event;
    }
    if(expected!==meta.sequence+1||floor-1-retainedBefore!==pruned||
        !Number.isFinite(first?.recordedAt))return false;
    const users=messages.filter(item=>item.role==='user');
    return users.length>0&&users.every(item=>Number.isFinite(item.sentAtMs)&&item.sentAtMs>=first.recordedAt+120000);
  }
  function select(messages, events, sourceUrl, limit=10) {
    limit=Number.isFinite(limit)?Math.max(0,Math.floor(limit)):10;
    if(!limit)return [];
    const canonical=globalThis.ChatGPTGoalPolicy.canonical(sourceUrl);
    const eligible=canonical?events.filter(e=>globalThis.ChatGPTGoalPolicy.canonical(e.sourceUrl)===canonical):[];
    const automatic=[];
    for(const send of eligible.filter(e=>e.kind==='send.dispatched'&&e.operationId&&typeof e.text==='string'&&e.text)) {
      const same=eligible.filter(e=>e.operationId===send.operationId&&e.tabId===send.tabId);
      // A Goal started from the extension may send its initial objective
      // itself. That user-authored task is history, not an auto-continuation.
      if(same.some(e=>e.kind==='goal.started'))continue;
      const intents=same.filter(e=>['goal.send_intent','retry.send_intent'].includes(e.kind));
      const authorized=same.filter(e=>e.kind==='send.authorized');
      const requests=same.filter(e=>e.kind==='request.started'&&Number.isFinite(e.eventAt));
      if(intents.length!==1||authorized.length!==1||requests.length!==1)continue;
      const request=requests[0];
      const nearbyManual=eligible.some(e=>e.kind==='request.started'&&!e.operationId&&Number.isFinite(e.eventAt)&&Math.abs(e.eventAt-request.eventAt)<=10000);
      const confirms=same.filter(e=>['goal.confirmed','retry.confirmed'].includes(e.kind));
      if(!nearbyManual)automatic.push({text:send.text,at:request.eventAt,
        notBefore:Number.isFinite(authorized[0].recordedAt)?authorized[0].recordedAt:request.eventAt-10000,
        nextRequest:Math.min(Infinity,...eligible.filter(e=>e.kind==='request.started'&&Number.isFinite(e.eventAt)&&
          e.eventAt>request.eventAt&&e.operationId!==send.operationId).map(e=>e.eventAt)),
        userId:confirms.length===1?confirms[0].userId:null,promptKey:confirms.length===1?confirms[0].promptKey:null});
    }
    const candidates=messages.map(message=>message.role==='user'?
      automatic.filter(a=>(a.text===message.text||message.bodyOmitted===true&&a.text.length===message.textLength)&&(a.userId&&message.id===a.userId||
        a.promptKey&&message.promptKey===a.promptKey||Number.isFinite(message.sentAtMs)&&
          message.sentAtMs>=a.notBefore-10000&&message.sentAtMs<=a.at+120000&&message.sentAtMs<a.nextRequest)):[]);
    const clean=messages.filter((message,index)=>{
      // Native fallbackMarkdown escapes the underscore in an otherwise exact
      // marker. Preserve explanations and all other assistant content.
      if(message.role==='assistant'&&(message.terminalMarker===true||/^GOAL\\?_(?:COMPLETE|BLOCKED)$/.test(message.text.trim())))return false;
      // Omitted user text is not proof of automatic provenance, but its
      // possible matches still count against another message's uniqueness.
      if(message.bodyOmitted===true)return true;
      const matches=candidates[index];
      if(matches.length!==1)return true;
      return candidates.filter(x=>x.includes(matches[0])).length!==1;
    });
    // A single native assistant turn can contain dozens of visible progress
    // updates. Treat its consecutive pieces as one message before applying the
    // limit, so those updates do not evict the preceding user/assistant turns.
    const grouped=[];
    for(const message of clean) {
      const previous=grouped.at(-1);
      if(message.role==='assistant'&&typeof message.turnId==='string'&&message.turnId&&
          previous?.role==='assistant'&&previous.turnId===message.turnId) {
        previous.parts.push(message);
      } else grouped.push({...message,parts:[message]});
    }
    const start=Math.max(0,grouped.length-limit);
    const tail=grouped.slice(start);
    // Agent progress can produce many consecutive assistant messages. Retain
    // the most recent user request when it falls just outside the window.
    if(limit>0&&!tail.some(item=>item.role==='user')) {
      const lastUser=grouped.slice(0,start).findLast(item=>item.role==='user');
      if(lastUser)tail.splice(0,1,lastUser);
    }
    return tail.map(({role,id,parts})=>{
      if(parts.some(part=>part.bodyOmitted===true||!part.text.trim()))return {role,id,text:'',bodyOmitted:true};
      return {role,id,text:parts.map(part=>part.text).join('\n\n')};
    });
  }
  return Object.freeze({select,canFilter});
})();
