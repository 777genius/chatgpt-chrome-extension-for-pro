'use strict';
// Read bounded submitted consent or identity metadata, never headers, credentials
// or raw-body storage. Identity-only metadata cannot witness Goal consent.
globalThis.ChatGPTGoalRequestProof=(()=>{
  function hasFileMetadata(body) {
    const pending=[body],fileKeys=new Set(['assetpointer','imageurl','imageurls','imageassetpointer','audiourl','audioassetpointer']);
    while(pending.length) {
      const value=pending.pop();
      if(!value||typeof value!=='object')continue;
      for(const [key,item] of Object.entries(value)) {
        const normalized=key.replace(/[_-]/g,'').toLowerCase();
        if(/^(file|attachment|upload)/.test(normalized)||fileKeys.has(normalized)||normalized==='contenttype'&&typeof item==='string'&&
            /file|image|audio|multimodal/i.test(item))return true;
        if(item&&typeof item==='object')pending.push(item);
      }
    }
    return false;
  }
  function decode(details) {
    const chunks=details?.requestBody?.raw;
    if(!Array.isArray(chunks)||!chunks.length||chunks.some(p=>!p?.bytes))return null;
    const size=chunks.reduce((n,p)=>n+p.bytes.byteLength,0);
    if(!size||size>262144)return null;
    try {
      const bytes=new Uint8Array(size);let offset=0;
      for(const p of chunks){bytes.set(new Uint8Array(p.bytes),offset);offset+=p.bytes.byteLength;}
      return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
    }catch{return null;}
  }
  function userFrom(body) {
    if(body?.action!=='next'||!Array.isArray(body.messages))return null;
    const users=body.messages.filter(m=>m?.author?.role==='user');
    return users.length===1&&typeof users[0].id==='string'&&/^[a-z0-9-]{16,64}$/i.test(users[0].id)?users[0]:null;
  }
  function read(details,maxText,rejectFiles=false) {
    try {
      const body=decode(details),user=userFrom(body);
      if(!user)return null;
      const parts=user.content?.parts;
      if(user.content?.content_type!=='text'||
          !Array.isArray(parts)||parts.length!==1||typeof parts[0]!=='string'||!parts[0].trim()||parts[0].length>maxText||
          rejectFiles&&hasFileMetadata(body))return null;
      return {userId:user.id,userText:parts[0]};
    }catch{return null;}
  }
  // Larger handoff text is observation of an existing automatic payload only;
  // it must never expand the manual Goal-consent parser's original limit.
  return Object.freeze({read:details=>read(details,10000),readHandoff:details=>read(details,48000,true),
    // Identity metadata is not text/file consent and cannot authorize a Goal.
    readUserIdentity:details=>{
      const body=decode(details),user=userFrom(body);
      if(!user||typeof user.id!=='string')return null;
      const conversationId=typeof body.conversation_id==='string'&&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.conversation_id)?body.conversation_id.toLowerCase():null;
      return {userId:user.id,...(conversationId?{conversationId}:{})};
    }});
})();
