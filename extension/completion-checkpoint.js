'use strict';
// Durable observation metadata only. No editor, prompt text or send operation.
function completionCheckpointUrl(value){
  try{const u=new URL(value);return u.origin==='https://chatgpt.com'&&(u.pathname==='/'||/^\/c\/[a-z0-9-]+\/?$/.test(u.pathname))?u.origin+(u.pathname==='/'?'/':u.pathname.replace(/\/$/,'')):'';}catch{return '';}
}
const completionCheckpointWrites=new Map();
function completionCheckpointKey(tabId){return `chatgpt-completion-checkpoint:${tabId}`;}
function completionCheckpointChange(tabId,change){
  const prior=completionCheckpointWrites.get(tabId)||Promise.resolve();
  const next=prior.catch(()=>{}).then(async()=>{
    const key=completionCheckpointKey(tabId),record=(await chrome.storage.local.get(key))[key]||null;
    const result=await change(record);
    if(result.record)await chrome.storage.local.set({[key]:result.record});
    return result.value;
  });
  completionCheckpointWrites.set(tabId,next);
  void next.finally(()=>{if(completionCheckpointWrites.get(tabId)===next)completionCheckpointWrites.delete(tabId);}).catch(()=>{});
  return next;
}
function completionCheckpointRead(tabId){return completionCheckpointChange(tabId,record=>({value:record}));}
function completionCheckpointJournalAnchor(tabId,{requestId,startedAt,sequence}) {
  if(!requestId||!Number.isFinite(startedAt)||!Number.isSafeInteger(sequence)||sequence<1)return Promise.resolve(false);
  return completionCheckpointChange(tabId,current=>{
    if(!current||current.requestId!==requestId||current.startedAt!==startedAt||current.requestSequence&&current.requestSequence!==sequence)return {value:false};
    return {record:{...current,requestSequence:sequence},value:true};
  });
}
// A failed notice is observation metadata, never a prompt or send grant.
// Only a positively failed output with its exact terminal status may reopen
// completion observation. Consuming that witness precedes every new output.
function completionNotificationRetryEvidence(record,view) {
  const delivery=record?.notificationDelivery,failed=delivery?.failedStatus,status=view?.status;
  return record?.state==='active'&&view?.url===record.url&&delivery?.failed===true&&
    Number.isInteger(delivery.attempts)&&delivery.attempts>0&&delivery.attempts<3&&
    typeof record.promptKey==='string'&&record.promptKey&&typeof delivery.completionKey==='string'&&
    delivery.completionKey.startsWith(record.promptKey+'|')&&['success','error'].includes(failed?.kind)&&
    status?.kind===failed.kind&&status.eventAt===failed.eventAt&&
    typeof failed.receipt?.epoch==='string'&&Number.isSafeInteger(failed.receipt?.order)&&failed.receipt.order>0&&
    status.receipt?.epoch===failed.receipt.epoch&&status.receipt?.order===failed.receipt.order;
}
function completionNotificationRequestMatches(record,binding) {
  return record?.state==='active'&&record.url===binding.url&&record.startedAt===binding.startedAt&&
    (record.requestId||null)===(binding.requestId||null);
}
function completionCheckpointNotificationStart(tabId,binding,view) {
  return completionCheckpointChange(tabId,current=>{
    if(!current)return {value:{ok:true,legacy:true}};
    if(!completionNotificationRequestMatches(current,binding))return {value:{ok:false}};
    const prior=current.notificationDelivery;
    // First delivery already passed exact request/checkpoint admission in
    // the worker. An earlier stream error may legitimately precede its final.
    if(prior&&(prior.completionKey!==binding.completionKey||prior.failed!==true||
        !Number.isInteger(prior.attempts)||prior.attempts<1||prior.attempts>=3||
        !completionNotificationRetryEvidence(current,view)))return {value:{ok:false}};
    const attempts=(prior?.attempts||0)+1;
    return {record:{...current,notificationDelivery:{completionKey:binding.completionKey,attempts,failed:false,failedStatus:null}},
      value:{ok:true,attempts}};
  });
}
function completionCheckpointNotificationFailed(tabId,binding,view) {
  if(binding.legacy)return Promise.resolve(false);
  return completionCheckpointChange(tabId,current=>{
    const delivery=current?.notificationDelivery,status=view?.status;
    if(!completionNotificationRequestMatches(current,binding)||delivery?.completionKey!==binding.completionKey||
        delivery.attempts!==binding.attempts||delivery.failed!==false)return {value:false};
    const failedStatus=['success','error'].includes(status?.kind)&&Number.isFinite(status.eventAt)&&
      typeof status.receipt?.epoch==='string'&&Number.isSafeInteger(status.receipt?.order)&&status.receipt.order>0?
      {kind:status.kind,eventAt:status.eventAt,receipt:status.receipt}:null;
    return {record:{...current,notificationDelivery:{...delivery,failed:true,failedStatus}},value:Boolean(failedStatus)&&delivery.attempts<3};
  });
}
function completionCheckpointIntent(tabId,intent){
  if(typeof intent.url!=='string'||typeof intent.baselineKey!=='string'||!Number.isFinite(intent.at))return Promise.resolve(false);
  return completionCheckpointChange(tabId,current=>({record:{...current,schema:1,pendingIntent:{url:intent.url,baselineKey:intent.baselineKey,at:intent.at}},value:true}));
}
function completionCheckpointStart(tabId,request){
  return completionCheckpointChange(tabId,current=>{
    if(current?.startedAt>request.startedAt||current?.startedAt===request.startedAt&&current.requestId===request.requestId)return {value:current};
    const intent=current?.pendingIntent;
    const freshIntent=intent&&request.startedAt>=intent.at&&request.startedAt-intent.at<=10000;
    // A missing document URL may report ROOT for a saved-chat send. Recover
    // observation routing only from its exact trusted intent + captured wire
    // identity; the original document source and send receipt stay unchanged.
    const savedIntent=freshIntent&&request.url==='https://chatgpt.com/'&&request.requestSourceUrl==='https://chatgpt.com/'&&
      /^https:\/\/chatgpt\.com\/c\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(request.wireSourceUrl||'')&&
      typeof request.submittedUserId==='string'&&/^[a-z0-9-]{16,64}$/i.test(request.submittedUserId)&&intent.url===request.wireSourceUrl;
    const url=savedIntent?intent.url:request.url,matches=freshIntent&&intent.url===url;
    const record={schema:1,state:'active',url,startedAt:request.startedAt,attemptId:String(request.startedAt),requestId:request.requestId||null,
      baselineKey:matches?intent.baselineKey:null,promptKey:'',httpCompleted:false,
      ...(completionCheckpointUrl(request.requestSourceUrl)?{requestSourceUrl:completionCheckpointUrl(request.requestSourceUrl)}:{}),
      ...(typeof request.submittedUserId==='string'&&/^[a-z0-9-]{16,64}$/i.test(request.submittedUserId)?{submittedUserId:request.submittedUserId}:{})};
    return {record,value:record};
  });
}
function completionCheckpointUpdate(tabId,update){
  return completionCheckpointChange(tabId,current=>{
    if(!current||current.state!=='active'||current.startedAt!==update.startedAt||current.requestId&&current.requestId!==update.requestId)return {value:false};
    const allocating=current.url==='https://chatgpt.com/'&&/^https:\/\/chatgpt\.com\/c\/[a-z0-9-]+$/.test(update.url);
    if(current.url!==update.url&&!allocating)return {value:false};
    if(update.baselineKey!==undefined&&typeof update.baselineKey!=='string')return {value:false};
    if(current.baselineKey!==null&&update.baselineKey!==undefined&&current.baselineKey!==update.baselineKey)return {value:false};
    if(current.promptKey&&update.promptKey&&current.promptKey!==update.promptKey)return {value:false};
    const baselineKey=current.baselineKey??update.baselineKey??null,promptKey=update.promptKey||current.promptKey;
    if(promptKey&&(!baselineKey&&baselineKey!==''||promptKey===baselineKey))return {value:false};
    const record={...current,url:update.url,baselineKey,promptKey,httpCompleted:current.httpCompleted||update.httpCompleted===true};
    return {record,value:true};
  });
}
function completionCheckpointFinish(tabId,startedAt,state,requestId=null){
  return completionCheckpointChange(tabId,current=>{
    if(!current)return {value:true}; // legacy requests predate checkpoints
    if(current.state!=='active'||current.startedAt!==startedAt||current.requestId&&current.requestId!==requestId)return {value:false};
    const {pendingIntent,...metadata}=current;
    return {record:{...metadata,state},value:true};
  });
}

// Only a first prompt sent from a proven empty new-chat composer can adopt
// its permanent URL. A matching loading record and request fences are checked
// by the worker before this observation-only update.
function completionAllocationEvidence(record,url,native){
  if(record?.state!=='active'||record.url!=='https://chatgpt.com/'||record.baselineKey!==''||record.promptKey||!Number.isFinite(record.startedAt)||
      !/^https:\/\/chatgpt\.com\/c\/[a-z0-9-]+$/.test(url)||!native?.ok||native.url!==url||
      native.firstTurn!==true||native.isLatest!==true||native.isReadOnly!==false||native.hasError!==false||
      !native.userId||!native.promptKey||!Number.isFinite(native.firstUserSentAtMs)||
      Math.abs(native.firstUserSentAtMs-record.startedAt)>10000)return null;
  const progress=native.turnStatus==='in_progress'&&native.generating===true;
  const final=native.turnStatus==='complete'&&native.generating===false&&native.assistantCompleted===true&&
    native.assistantPhase==='final_answer'&&native.assistantId&&native.assistantKey;
  return progress||final?{url,promptKey:native.promptKey}:null;
}

// An observed transport failure alone is not terminal: ChatGPT may keep polling.
function completionCheckpointFailure(tabId,{startedAt,requestId,failedAt}) {
  if(!Number.isFinite(failedAt)||failedAt<startedAt)return Promise.resolve(false);
  return completionCheckpointChange(tabId,current=>{
    if(!current||current.state!=='active'||current.startedAt!==startedAt||!requestId||current.requestId!==requestId)return {value:false};
    return {record:{...current,requestFailedAt:failedAt},value:true};
  });
}
function failedAttemptRollbackEvidence(record,native) {
  if(record?.state!=='active'||!record.requestId||!Number.isFinite(record.requestFailedAt)||record.requestFailedAt<record.startedAt||
      !record.baselineKey||!record.promptKey||record.baselineKey===record.promptKey||!native?.ok||native.url!==record.url||
      native.promptKey!==record.baselineKey||native.absentPromptKey!==record.promptKey||native.composerIdle!==true||
      native.isLatest!==true||native.isReadOnly!==false||native.generating!==false||native.hasError!==false||
      native.turnStatus!=='complete'||native.assistantPhase!=='final_answer'||native.assistantCompleted!==true||
      !native.assistantId||!native.assistantKey)return null;
  return {startedAt:record.startedAt,requestId:record.requestId};
}


// Temporary DOM turn positions can shift when ChatGPT reconciles its local
// history. Native user timing binds the observed request independently.
function completionPromptRebindEvidence(record,url,native) {
  if(record?.state!=='active'||record.url!==url||!Number.isFinite(record.startedAt)||!native?.ok||native.url!==url||
      native.isLatest!==true||native.isReadOnly!==false||!native.userId||
      !Number.isFinite(native.lastUserSentAtMs)||Math.abs(native.lastUserSentAtMs-record.startedAt)>10000||
      typeof record.promptKey!=='string'||typeof native.promptKey!=='string'||
      record.promptKey===native.promptKey)return null;
  const sameUser=typeof record.nativeUserId==='string'&&record.nativeUserId===native.userId&&
    record.nativeUserSentAtMs===native.lastUserSentAtMs;
  if(native.promptKey===record.baselineKey&&!sameUser)return null;
  const path=new URL(url).pathname.replace(/\/$/,'');
  const fallbackPath=key=>{const at=key.indexOf('|fallback-turn-');return at>0?key.slice(0,at).replace(/\/$/,''):'';};
  if(fallbackPath(record.promptKey)!==path||fallbackPath(native.promptKey)!==path)return null;
  return {promptKey:native.promptKey,...(native.promptKey===record.baselineKey?{baselineKey:'',priorBaselineKey:record.baselineKey}: {})};
}
