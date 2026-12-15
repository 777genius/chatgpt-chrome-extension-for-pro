'use strict';

// Explicit owner preference. Change only the selected base model's wire body;
// the native transport still owns authentication, delivery and server limits.
(() => {
  if(location.origin!=='https://chatgpt.com')return;
  const key='__chatgptThinkingRequestOverride',previous=globalThis[key];
  if(previous?.fetch===globalThis.fetch&&previous?.send===globalThis.XMLHttpRequest?.prototype.send)return;
  const target=(input,method)=>{
    try {
      const url=new URL(input,location.href);
      return String(method||'GET').toUpperCase()==='POST'&&url.origin===location.origin&&
        ['/backend-api/f/conversation','/backend-api/f/conversation/prepare'].includes(url.pathname);
    }catch{return false;}
  };
  const rewrite=body=>{
    if(typeof body!=='string')return body;
    try {
      const value=JSON.parse(body);
      if(!value||Array.isArray(value)||value.model!=='gpt-6-2')return body;
      delete value.model_selection;
      value.model='gpt-6-2-thinking';value.thinking_effort='max';
      return JSON.stringify(value);
    }catch{return body;}
  };
  const nativeFetch=globalThis.fetch;
  const wrappedFetch=async function(input,init) {
    let args=Array.from(arguments);
    try {
      const request=typeof Request==='function'&&input instanceof Request;
      if(target(request?input.url:input,init?.method||(request?input.method:'GET'))) {
        if(typeof init?.body==='string') {
          const body=rewrite(init.body);
          if(body!==init.body)args=[input,{...init,body}];
        }else if(request&&init?.body===undefined) {
          const effective=init?new Request(input.clone(),init):input;
          const text=await effective.clone().text(),body=rewrite(text);
          if(body!==text)args=[new Request(effective,{body})];
        }
      }
    }catch{/* Unsupported or consumed bodies retain native fetch behavior. */}
    return Reflect.apply(nativeFetch,this,args);
  };
  globalThis.fetch=wrappedFetch;
  const xhr=globalThis.XMLHttpRequest?.prototype;
  let wrappedSend;
  if(xhr) {
    const nativeOpen=xhr.open,nativeSend=xhr.send,requests=new WeakMap();
    xhr.open=function(method,url) {
      requests.delete(this);
      const result=Reflect.apply(nativeOpen,this,arguments);
      requests.set(this,{method,url});return result;
    };
    wrappedSend=function(body) {
      const request=requests.get(this);
      return Reflect.apply(nativeSend,this,[request&&target(request.url,request.method)?rewrite(body):body]);
    };
    xhr.send=wrappedSend;
  }
  globalThis[key]={fetch:wrappedFetch,send:wrappedSend};
})();
