'use strict';
// Read only the submitted user message, never headers, credentials or raw body
// storage. An ambiguous/large/non-text request cannot witness Goal consent.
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
  function read(details,maxText,rejectFiles=false) {
    const chunks=details?.requestBody?.raw;
    if(!Array.isArray(chunks)||!chunks.length||chunks.some(p=>!p?.bytes))return null;
    const size=chunks.reduce((n,p)=>n+p.bytes.byteLength,0);
    if(!size||size>262144)return null;
    try {
      const bytes=new Uint8Array(size);let offset=0;
      for(const p of chunks){bytes.set(new Uint8Array(p.bytes),offset);offset+=p.bytes.byteLength;}
      const body=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
      if(body.action!=='next'||!Array.isArray(body.messages))return null;
      const users=body.messages.filter(m=>m?.author?.role==='user');
      if(users.length!==1)return null;
      const user=users[0],parts=user.content?.parts;
      if(!/^[a-z0-9-]{16,64}$/i.test(user.id||'')||user.content?.content_type!=='text'||
          !Array.isArray(parts)||parts.length!==1||typeof parts[0]!=='string'||!parts[0].trim()||parts[0].length>maxText||
          rejectFiles&&hasFileMetadata(body))return null;
      return {userId:user.id,userText:parts[0]};
    }catch{return null;}
  }
  // Larger handoff text is observation of an existing automatic payload only;
  // it must never expand the manual Goal-consent parser's original limit.
  return Object.freeze({read:details=>read(details,10000),readHandoff:details=>read(details,48000,true)});
})();
