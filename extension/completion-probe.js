'use strict';

// Serialized into MAIN. Metadata by default; an armed Goal may explicitly
// request already-sent message text. Never reads drafts or invokes handlers.
// The expected attempt is bound by the extension caller.
function inspectCompletedTurn(expectedUrl, includeGoalText = false, failedPromptKey = null, sentAt = null, conversationBinding = null, sentText = null, scheduledRecovery = false, requestIdentity = null) {
  function plainGoalMarkerDOM(rendered,sourceMessageId='',marker='GOAL_COMPLETE') {
    if(!rendered||rendered.textContent!==marker)return false;
    const plain=node=>{
      if(node?.tagName!=='P'||node.childNodes.length!==1)return false;
      const text=node.firstChild;
      if(text.nodeType===3)return text.textContent===marker;
      // ChatGPT's ordinary renderer wraps unformatted text in an attribute-free span.
      return text.tagName==='SPAN'&&text.attributes.length===0&&text.childNodes.length===1&&
        text.firstChild.nodeType===3&&text.firstChild.textContent===marker;
    };
    let paragraph=rendered;
    while(paragraph.tagName==='DIV'&&paragraph.matches('[data-markdown-text-style="assistant-message"], .markdown, [class*="prose"], [data-message-content]')&&paragraph.children.length===1)paragraph=paragraph.firstElementChild;
    if(plain(paragraph))return true;
    const sources=Array.from(rendered.querySelectorAll('[data-dil-source-message-id]'));
    if(sources.length!==1||!sourceMessageId||sources[0].getAttribute('data-dil-source-message-id')!==sourceMessageId)return false;
    const source=sources[0],roots=Array.from(source.querySelectorAll('[data-dil-message-id]'));
    if(roots.length!==1||roots[0].getAttribute('data-dil-message-id')!==sourceMessageId)return false;
    const dil=roots[0],p=dil.firstElementChild,run=p?.firstElementChild;
    const neutral=node=>!Array.from(node.attributes).some(a=>/^(?:role|href|contenteditable|aria-hidden|hidden)$/i.test(a.name));
    const ink=run?.getAttribute('style'),color=ink?.trim().match(/^--d-stream-ink:\s*rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)\s*;?$/);
    const inkOnly=!run?.hasAttribute('style')||Boolean(color&&color.slice(1).every(v=>Number(v)<=255));
    const streamed=p?.children.length===1&&p.childNodes.length===1&&run?.tagName==='SPAN'&&
      run.hasAttribute('data-d-stream-run')&&run.getAttribute('data-d-text-flow')==='run'&&
      !run.children.length&&run.childNodes.length===1&&run.firstChild.nodeType===3&&
      run.firstChild.textContent===marker&&neutral(run)&&
      inkOnly&&Array.from(run.attributes).every(a=>['data-d-stream-run','data-d-text-flow','style'].includes(a.name));
    // Completed DIL paragraphs can retain a stream run or flatten it to text.
    if(dil.tagName!=='DIV'||dil.children.length!==1||dil.childNodes.length!==1||p?.tagName!=='P'||
        p.getAttribute('data-d-component')!=='text'||!p.hasAttribute('data-d-text-flow')||!neutral(p)||
        (!plain(p)&&!streamed))return false;
    // Only native DIV layout wrappers and truly empty hidden placeholders may
    // surround the one DIL paragraph; no hidden/interactive meaning is ignored.
    for(const node of rendered.querySelectorAll('*')) {
      const style=node.ownerDocument?.defaultView?.getComputedStyle?.(node);
      if(node.textContent&&(node.style?.display==='none'||['hidden','collapse'].includes(node.style?.visibility)||
          style?.display==='none'||['hidden','collapse'].includes(style?.visibility)))return false;
      if(node===p||node===run)continue;
      if(node.tagName!=='DIV'||node.querySelector('button,a,input,textarea,pre,code,h1,h2,h3,h4,h5,h6,strong,em,del,s')||
          node.hasAttribute('role')||node.hasAttribute('aria-hidden')||node.hasAttribute('contenteditable')||
          node.hasAttribute('hidden')&&(node.childNodes.length||node===dil||node.contains(dil)))return false;
      if(Array.from(node.childNodes).some(child=>child.nodeType!==1&&(child.nodeType!==3||child.textContent!=='')))return false;
    }
    return true;
  }
  const url=location.origin+location.pathname.replace(/\/$/,'');
  if(url!==expectedUrl)return {ok:false,reason:'route-changed'};
  const root=document.querySelector('[data-app-shell-active-page="true"]')||document;
  const rowStyles=new WeakMap();
  const visibleRow=node=>{
    if(!node?.isConnected||node.closest('[hidden],[inert],[aria-hidden="true"],[data-app-shell-active-page="false"]'))return false;
    try {
      if(!node.getClientRects().length)return false;
      // Retained rows can keep boxes and visible children under a hidden
      // ancestor. Cache shared ancestor styles for this one native snapshot.
      for(let ancestor=node;ancestor;ancestor=ancestor.parentElement) {
        let shown=rowStyles.get(ancestor);
        if(shown===undefined) {
          const style=document.defaultView?.getComputedStyle?.(ancestor);
          shown=style?.display!=='none'&&!['hidden','collapse'].includes(style?.visibility);
          rowStyles.set(ancestor,shown);
        }
        if(!shown)return false;
      }
      return true;
    } catch {return false;}
  };
  const mountedTurns=Array.from(root.querySelectorAll('[data-content-search-turn-key],[data-testid^="conversation-turn-"]'));
  const turns=mountedTurns.filter(visibleRow);
  const rowKey=node=>node?.getAttribute('data-content-search-turn-key')||node?.getAttribute('data-testid');
  const selectRow=(candidate,rows=turns)=>{
    // Count every candidate row key before checking the native alias. A
    // malformed duplicate is still conflicting evidence, not virtualization.
    const first=candidate?.turn?.items?.[0];
    const firstId=first?.type==='user-message'&&typeof first.messageId==='string'&&first.messageId;
    const candidates=rows.filter(node=>rowKey(node)===candidate?.id||Boolean(firstId)&&rowKey(node)===firstId);
    const count=candidates.length;
    if(count!==1)return {row:null,count};
    const row=candidates[0];
    if(rowKey(row)===candidate?.id)return {row,count};
    const unit=row.querySelector('[data-chatgpt-search-unit-key$=":user"]');
    const ids=new Set((unit?.getAttribute('data-chatgpt-search-message-ids')||'').split(/\s+/).filter(Boolean));
    const bound=unit?.getAttribute('data-chatgpt-search-unit-key')===firstId+':0:user'&&ids.size===1&&ids.has(firstId);
    return {row:bound?row:null,count};
  };
  const rowFor=candidate=>selectRow(candidate).row;
  // Every observation of a sent user uses the same per-message clock.
  const usersFor=candidate=>(candidate.turn?.items||[]).filter(item=>item.type==='user-message');
  function userTime(candidate,index) {
    const users=usersFor(candidate),times=(candidate.timestampTurns||[]).filter(item=>item.role==='user');
    return Number.isFinite(users[index]?.sentAtMs)?users[index].sentAtMs:
      times.length===users.length&&Number.isFinite(times[index]?.sentAtMs)?times[index].sentAtMs:null;
  }
  let element=turns.at(-1);
  if(!element)return {ok:false,reason:'turn-missing'};
  const fiberKey=Object.keys(element).find(key=>key.startsWith('__reactFiber$'));
  let fiber=fiberKey&&element[fiberKey],entry=null,entryCount=0,nativeEntries=null;
  for(let i=0;fiber&&i<64;i++,fiber=fiber.return){
    const entries=fiber.memoizedProps?.entries;
    if(!Array.isArray(entries)||!entries.length)continue;
    const latest=entries.at(-1);
    if(latest?.isMostRecentTurn===true&&rowFor(latest)===element){entry=latest;entryCount=entries.length;nativeEntries=entries;break;}
  }
  if(!entry)return {ok:false,reason:'native-turn-missing'};
  let historicalUserIndex=null;
  if(requestIdentity!==null) {
    if(includeGoalText!==true||sentAt!==null||conversationBinding!==null||scheduledRecovery!==false||
        typeof requestIdentity.userId!=='string'||!requestIdentity.userId||typeof requestIdentity.userText!=='string')
      return {ok:false,reason:'request-identity-invalid'};
    const matches=nativeEntries.flatMap(candidate=>usersFor(candidate).map((user,index)=>({candidate,user,index})))
      .filter(item=>item.user.messageId===requestIdentity.userId);
    if(matches.length!==1||matches[0].user.message!==requestIdentity.userText)return {ok:false,reason:'request-identity-ambiguous'};
    entry=matches[0].candidate;historicalUserIndex=matches[0].index;
    const selection=selectRow(entry,mountedTurns);
    if(selection.count>1)return {ok:false,reason:'request-identity-row-ambiguous'};
    if(selection.count===1&&!selection.row)return {ok:false,reason:'request-identity-timeline-missing'};
    element=selection.row;
  }
  const sendWindow=sentAt&&typeof sentAt==='object'&&Number.isFinite(sentAt.notBefore)&&Number.isFinite(sentAt.notAfter)&&
    sentAt.notAfter>=sentAt.notBefore&&typeof sentAt.userText==='string'?sentAt:null;
  if((Number.isFinite(sentAt)||sendWindow)&&includeGoalText===true) {
    let candidates=(nativeEntries||[]).flatMap(candidate=>
      usersFor(candidate).map((_user,index)=>({candidate,index,at:userTime(candidate,index)})))
      .filter(item=>Number.isFinite(item.at)&&(sendWindow?
        item.at>=sendWindow.notBefore&&item.at<=sendWindow.notAfter&&
          [sendWindow.userText,sendWindow.submittedText].includes((item.candidate.turn?.items||[]).filter(x=>x.type==='user-message')[item.index]?.message):
        Math.abs(item.at-sentAt)<=10000));
    if(candidates.length>1&&typeof sentText==='string')candidates=candidates.filter(item=>
      (item.candidate.turn?.items||[]).filter(value=>value.type==='user-message')[item.index]?.message===sentText);
    if(candidates.length!==1)return {ok:false,reason:'historical-user-ambiguous'};
    entry=candidates[0].candidate;
    historicalUserIndex=candidates[0].index;
    const selection=selectRow(entry);
    if(selection.count>1)return {ok:false,reason:'historical-row-ambiguous'};
    if(selection.count===1&&!selection.row)return {ok:false,reason:'historical-row-malformed'};
    element=selection.row;

  }
  let recoveryTimeline=null;
  if(historicalUserIndex!==null) {
    const timeline=[],seenUserIds=new Set();
    let complete=true;
    for(const candidate of nativeEntries) {
      const items=usersFor(candidate);
      if(typeof candidate.id!=='string'||!candidate.id||candidate.isReadOnly!==false||typeof entry.conversationId!=='string'||
          !entry.conversationId||candidate.conversationId!==entry.conversationId){complete=false;break;}
      const selection=selectRow(candidate);
      if(selection.count>1||selection.count===1&&!selection.row){complete=false;break;}
      const row=selection.row;
      const dom=Array.from(row?.querySelectorAll('[data-chatgpt-search-unit-key$=":user"],[data-message-author-role="user"],[data-turn="user"]')||[]);
      // Historical rows can be virtualized while their exact native entries
      // remain in this conversation. This is timeline metadata only; the
      // selected/current user still needs its ordinary mounted DOM binding.
      const virtualized=!row&&candidate!==nativeEntries.at(-1)&&candidate.isMostRecentTurn!==true;
      if(!virtualized&&dom.length!==items.length){complete=false;break;}
      for(let i=0;i<items.length;i++) {
        const nativeKey=(rowKey(row)||candidate.id)+':'+candidate.turn.items.indexOf(items[i])+':user';
        const key=virtualized?nativeKey:dom[i]?.getAttribute('data-testid')||dom[i]?.getAttribute('data-chatgpt-search-unit-key');
        const ids=new Set((dom[i]?.getAttribute('data-chatgpt-search-message-ids')||'').split(/\s+/).filter(Boolean));
        const at=userTime(candidate,i);
        if(key!==nativeKey||typeof items[i].messageId!=='string'||!items[i].messageId||seenUserIds.has(items[i].messageId)||typeof items[i].message!=='string'||!Number.isFinite(at)||
            ids.size&&(ids.size!==1||!ids.has(items[i].messageId))) {complete=false;break;}
        seenUserIds.add(items[i].messageId);
        timeline.push({userId:items[i].messageId,userText:items[i].message,userSentAtMs:at,
          promptKey:location.pathname+'|'+key});
      }
      if(!complete)break;
    }
    if(complete)recoveryTimeline=timeline;
  }
  let identityTimeline=null;
  if(requestIdentity!==null) {
    const timeline=[],ids=new Set(),entryIds=new Set();let complete=true;
    for(const candidate of nativeEntries.slice(nativeEntries.indexOf(entry))) {
      const selection=selectRow(candidate,mountedTurns),items=usersFor(candidate);
      if(selection.count>1||selection.count===1&&!selection.row||typeof candidate.id!=='string'||!candidate.id||entryIds.has(candidate.id)||candidate.isReadOnly!==false||
          typeof entry.conversationId!=='string'||!entry.conversationId||candidate.conversationId!==entry.conversationId){complete=false;break;}
      entryIds.add(candidate.id);
      const row=selection.row,units=Array.from(row?.querySelectorAll('[data-chatgpt-search-unit-key$=":user"]')||[]);
      // An absent historical row supplies identity metadata only. A mounted
      // hidden/malformed row is not virtualization, and the latest stays bound.
      const virtualized=!row&&candidate!==nativeEntries.at(-1)&&candidate.isMostRecentTurn!==true&&
        !mountedTurns.some(node=>rowKey(node)===candidate.id||rowKey(node)===items[0]?.messageId);
      if(!virtualized&&(!row||!visibleRow(row)||units.length!==items.length||units.some(unit=>!visibleRow(unit)))){complete=false;break;}
      for(let i=candidate===entry?historicalUserIndex:0;i<items.length;i++) {
        const item=items[i],key=(rowKey(row)||candidate.id)+':'+candidate.turn.items.indexOf(item)+':user';
        const messages=new Set((units[i]?.getAttribute('data-chatgpt-search-message-ids')||'').split(/\s+/).filter(Boolean));
        const at=userTime(candidate,i),identity=item.serverMessageId===item.messageId;
        if(typeof item.messageId!=='string'||!item.messageId||ids.has(item.messageId)||typeof item.message!=='string'||
            item.message.length>10000||(!virtualized&&(units[i]?.getAttribute('data-chatgpt-search-unit-key')!==key||messages.size!==1||!messages.has(item.messageId)))||
            (virtualized||at===null)&&!identity){complete=false;break;}
        ids.add(item.messageId);timeline.push({userId:item.messageId,userText:item.message,userSentAtMs:at,
          promptKey:location.pathname+'|'+key,nativeUserRequestIdentity:identity});
      }
      if(!complete||timeline.length>101){complete=false;break;}
    }
    if(complete)identityTimeline=timeline;
    if(!identityTimeline)return {ok:false,reason:'request-identity-timeline-missing'};
  }
  const users=(entry.turn?.items||[]).filter(item=>item.type==='user-message');
  const user=historicalUserIndex===null?users.at(-1):users[historicalUserIndex];
  const selectedUserIndex=(entry.turn?.items||[]).indexOf(user);
  const assistants=(entry.turn?.items||[]).filter((item,index)=>index>selectedUserIndex&&
    user?.steeringStatus!=='pending'&&item.type==='assistant-message'&&item.phase==='final_answer');
  const assistant=assistants.at(-1);
  // Scheduled runs append assistant-only turns and can virtualize the
  // original user row. Recover its identity without certifying completion.
  const lastUserEntry=nativeEntries.findLast(candidate=>candidate.turn?.items?.some(item=>item.type==='user-message'));
  const scheduledTail=lastUserEntry?.turn?.items?.some(item=>item.type==='chatgpt-automation')&&
    nativeEntries.at(-1)!==lastUserEntry&&nativeEntries.slice(nativeEntries.indexOf(lastUserEntry)+1)
      .every(candidate=>candidate.turn?.status==='complete'&&candidate.turn.items.length&&
        candidate.turn.items.every(item=>item.type==='assistant-message'));
  if(scheduledRecovery===true&&includeGoalText===true&&scheduledTail&&(historicalUserIndex===null||!element)&&
      (/^local-chatgpt:[a-z0-9-]+$/.test(entry.conversationId)||entry.conversationId===location.pathname.split('/').at(-1))&&
      nativeEntries.every(candidate=>candidate.isReadOnly===false&&candidate.conversationId===entry.conversationId)) {
    const identity=historicalUserIndex===null?lastUserEntry.turn.items.findLast(item=>item.type==='user-message'):user;
    const owner=historicalUserIndex===null?lastUserEntry:entry;
    const timestamp=userTime(owner,historicalUserIndex??usersFor(owner).length-1);
    if(identity?.messageId&&typeof identity.message==='string'&&Number.isFinite(timestamp)&&
        (historicalUserIndex===null||recoveryTimeline))
      return {ok:true,url,isReadOnly:false,isLatest:historicalUserIndex===null,
        userId:identity.messageId,userText:identity.message,userSentAtMs:timestamp,
        promptKey:location.pathname+'|'+owner.id+':'+owner.turn.items.indexOf(identity)+':user',
        recoveryTimeline,firstTurn:false};
  }
  if(!element&&requestIdentity!==null&&identityTimeline)
    return {ok:true,url,isReadOnly:false,isLatest:false,nativeConversationId:entry.conversationId,
      userId:user.messageId,userText:user.message,userVisibleText:null,userSentAtMs:userTime(entry,historicalUserIndex),
      promptKey:location.pathname+'|'+entry.id+':'+selectedUserIndex+':user',identityTimeline,firstTurn:false};
  if(!element)return {ok:false,reason:'historical-user-not-rendered'};
  const domUsers=Array.from(element.querySelectorAll('[data-chatgpt-search-unit-key$=":user"],[data-message-author-role="user"],[data-turn="user"]'));
  const domUser=historicalUserIndex===null?domUsers.at(-1):domUsers[historicalUserIndex];
  const domAssistant=Array.from(element.querySelectorAll('[data-chatgpt-search-unit-key$=":assistant"],[data-message-author-role="assistant"],[data-turn="assistant"]')).at(-1);
  const userKey=domUser?.getAttribute('data-testid')||domUser?.getAttribute('data-chatgpt-search-unit-key');
  const assistantKey=domAssistant?.getAttribute('data-testid')||domAssistant?.getAttribute('data-chatgpt-search-unit-key');
  if(!user?.messageId||!userKey)return {ok:false,reason:'bound-messages-missing'};
  const visible=node=>!!node.getClientRects().length;
  const generating=Array.from(root.querySelectorAll('button[data-testid="stop-button"],button[data-testid="fruitjuice-stop-button"],[data-composer-body] button:has(svg.icon-primary-action path[d^="M4.5 5.75C4.5"])')).some(visible);
  const hasError=Boolean(entry.errorMessage)||Array.from(root.querySelectorAll('aside[role="alert"].text-danger,[role="status"]:has(.text-chatgpt-recovery)')).some(alert=>
    visible(alert)&&!alert.closest('.markdown,pre,code,[data-markdown-text-style="assistant-message"]')&&
    !domUser.contains(alert)&&Boolean(domUser.compareDocumentPosition(alert)&4));
  const selectedUserTime=userTime(entry,historicalUserIndex===null?users.length-1:historicalUserIndex);
  const firstUserSentAtMs=entryCount===1&&users.length===1?userTime(entry,0):null;
  // Native turn aggregation can remain in_progress after an aborted stream,
  // even though the conversation controller has positively become inactive.
  // Bind that controller to this exact latest entry, never another retained page.
  const aliasBindingVerified=conversationBinding?.url===expectedUrl&&
    /^local-chatgpt:[a-z0-9-]+$/.test(conversationBinding.alias||'')&&entry.conversationId===conversationBinding.alias&&
    user.messageId===conversationBinding.userId&&user.message===conversationBinding.userText&&
    selectedUserTime===conversationBinding.userSentAtMs;
  let nativeConversationInactive=false;
  for(let current=fiberKey&&element[fiberKey],depth=0;current&&depth<64;depth++,current=current.return) {
    const props=current.memoizedProps;
    if(!(props?.conversationId===location.pathname.split('/').at(-1)||aliasBindingVerified&&props?.conversationId===conversationBinding.alias)||
        props.composerConversationId!==props.conversationId||props.entries!==nativeEntries||
        props.entries?.at(-1)!==entry)continue;
    nativeConversationInactive=props.isTurnActive===false&&props.awaitingGptContinuation===false&&
      props.showPendingLoadingMessage===false&&props.isConversationFetching===false&&props.isConversationLoading===false&&
      props.hasLoadError===false&&props.isComposerDisabled===false&&props.isSubmitDisabled===false&&
      props.isWorkConversation===false&&props.isSharedConversation===false;
    break;
  }
  const entryKey=rowKey(element);
  const boundUnit=(node,item,role)=>{
    if(!node||!item?.messageId)return false;
    const unit=node.closest(`[data-chatgpt-search-unit-key$=":${role}"]`);
    if(!unit)return false;
    const ids=new Set((unit.getAttribute('data-chatgpt-search-message-ids')||'').split(/\s+/).filter(Boolean));
    const index=(entry.turn?.items||[]).lastIndexOf(item);
    return unit.getAttribute('data-chatgpt-search-unit-key')===`${entryKey}:${index}:${role}`&&
      ids.size===1&&ids.has(item.messageId);
  };
  const latestRow=element.closest('[data-turn-key]')||element;
  const currentTask=Boolean(entry.turn.automation)||Array.from(latestRow.querySelectorAll('[data-automation-card="true"]'))
    .some(node=>visible(node)&&!node.closest('[hidden],[inert],[aria-hidden="true"],[data-app-shell-active-page="false"]'));
  const inactiveFinalCandidate=entry.turn.status==='in_progress'&&nativeConversationInactive&&
    entry.isMostRecentTurn===true&&entry.isReadOnly===false&&!generating&&!hasError&&!currentTask&&
    assistant?.phase==='final_answer'&&assistant.completed===true&&
    boundUnit(domUser,user,'user')&&boundUnit(domAssistant,assistant,'assistant');
  let goalText={};
  if(includeGoalText===true) {
    let userVisibleText=null;
    const unit=domUser?.closest('[data-chatgpt-search-unit-key$=":user"]');
    const userIndex=(entry.turn?.items||[]).lastIndexOf(user);
    const unitBound=unit?.getAttribute('data-chatgpt-search-unit-key')===`${entryKey}:${userIndex}:user`;
    const messageIds=unit?.getAttribute('data-chatgpt-search-message-ids');
    const ids=new Set((messageIds||'').split(/\s+/).filter(Boolean));
    const idsBound=ids.size===1&&ids.has(user.messageId);
    if((unitBound||idsBound)&&(messageIds==null||idsBound)) {
      // Read only a concrete sent-message body after binding its unit or native
      // message ID. A whole turn also contains speaker, file and toolbar text.
      const candidates=Array.from(domUser.querySelectorAll('[data-user-message-bubble="true"] [data-search-result-target] div.whitespace-pre-wrap'))
        .filter(node=>node.isConnected&&visible(node)&&!node.closest('[aria-hidden="true"],[hidden],[inert],[data-app-shell-active-page="false"]'));
      const body=candidates.find(node=>!candidates.some(parent=>parent!==node&&parent.contains(node)));
      if(body&&candidates.every(node=>body.contains(node))) {
        const textBody=body.querySelector('[data-markdown-text-tone="user-message"]')||body;
        const copy=textBody.cloneNode(true);
        // Computed visibility belongs to mounted originals, not detached
        // clones. Do not use child rects: display:contents wrappers have none.
        const originals=Array.from(textBody.querySelectorAll('*')),clones=Array.from(copy.querySelectorAll('*'));
        for(let index=0;index<originals.length;index++) {
          const style=document.defaultView?.getComputedStyle?.(originals[index]);
          if(style?.display==='none'||['hidden','collapse'].includes(style?.visibility))clones[index].remove();
        }
        // ChatGPT can mark actual message links aria-hidden while retaining
        // their text visually. Keep those labels for the subsequent exact
        // message comparison, which independently verifies every link target.
        copy.querySelectorAll('button,[role="button"],svg,[aria-hidden="true"]:not(a[href]),[hidden],.ProseMirror-widget,[data-composer-attachments],[data-testid*="attachment"],h4.sr-only[data-conversation-role="user"]').forEach(node=>node.remove());
        function text(node) {
          if(node.nodeType===3)return node.textContent||'';
          if(node.nodeType!==1)return '';
          if(node.tagName==='BR')return node.classList.contains('ProseMirror-trailingBreak')?'':'\n';
          return Array.from(node.childNodes).map(text).join(['UL','OL'].includes(node.tagName)?'\n':'');
        }
        userVisibleText=copy.querySelector('p, div, br, li')?Array.from(copy.childNodes).map(text).join('\n'):text(copy);
      }
    }
    let goalResponse=typeof assistant?.content==='string'?assistant.content:'',resolvedDIL=false;
    // Native DIL answers may store only a content reference. Resolve complete
    // fallback Markdown only when that reference is the entire native body;
    // surrounding prose/code and missing fallback parts must remain non-exact.
    const references=assistant?.contentReferences;
    const wholeReference=/^::chatgpt-content-reference\{[^{}]+\}$/.test(goalResponse);
    const rawMarkerCandidate=/^GOAL(?:\\+)?_(?:COMPLETE|BLOCKED)$/.test(goalResponse);
    if(/^::chatgpt-content-reference\{[^{}]+\}/.exec(goalResponse)?.[0]===goalResponse&&
        Array.isArray(references)&&references.length&&
        references.every(ref=>typeof ref?.model_dil_v2?.fallbackMarkdown==='string')) {
      resolvedDIL=true;
      goalResponse=references.map(ref=>ref.model_dil_v2.fallbackMarkdown).join('\n\n');
      // Native DIL serialization escapes this literal underscore. This single
      // representation still needs the independent plain rendered check below.
      if(goalResponse==='GOAL\\_COMPLETE')goalResponse='GOAL_COMPLETE';
      if(goalResponse==='GOAL\\_BLOCKED')goalResponse='GOAL_BLOCKED';
    }
    const rendered=domAssistant?.querySelector('[data-markdown-text-style="assistant-message"], .markdown, [class*="prose"], [data-message-content]');
    let goalRawExact=false;
    const assistantUnit=domAssistant?.closest('[data-chatgpt-search-unit-key$=":assistant"]');
    const assistantIndex=(entry.turn?.items||[]).lastIndexOf(assistant);
    const assistantIds=new Set((assistantUnit?.getAttribute('data-chatgpt-search-message-ids')||'').split(/\s+/).filter(Boolean));
    const unitMatches=assistantUnit?.getAttribute('data-chatgpt-search-unit-key')===`${entryKey}:${assistantIndex}:assistant`;
    const boundDIL=assistant?.messageId&&(unitMatches||assistantIds.size===1&&assistantIds.has(assistant.messageId))&&
      (!assistantIds.size||assistantIds.size===1&&assistantIds.has(assistant.messageId))&&
      references?.some(ref=>ref.source_message_id===assistant.messageId)?assistant.messageId:'';
    if(['GOAL_COMPLETE','GOAL_BLOCKED'].includes(goalResponse)&&plainGoalMarkerDOM(rendered,boundDIL,goalResponse)) {
      const semantic=domAssistant.cloneNode(true);
      semantic.querySelectorAll('button,[role="button"],svg,[aria-hidden="true"],h4.sr-only[data-conversation-role="assistant"]').forEach(node=>node.remove());
      goalRawExact=semantic.textContent.trim()===goalResponse;
    }
    // Require the exact native completion envelope and corroborate its marker
    // in the rendered answer. Preserve the existing marker-only protocol.
    const summaryBody=goalResponse.replace(/\\([_:\-])/g,'$1');
    // The marker declares completion. Summary length, links, wrapping and
    // paragraph spacing do not change that declaration.
    const summary = /^GOAL_COMPLETE\r?\n\r?\nИтог:\r?\n(?:\r?\n)?- \S[\s\S]*$/.test(summaryBody);
    if(summary&&rendered) {
      const marker = Array.from(rendered.querySelectorAll('p')).find(node=>
        node.textContent==='GOAL_COMPLETE'&&!node.closest('[hidden],[aria-hidden="true"],blockquote,li,pre'));
      const run=marker?.firstElementChild;
      const plainSpan=marker?.childNodes.length===1&&run?.tagName==='SPAN'&&run.attributes.length===0&&
        run.childNodes.length===1&&run.firstChild.nodeType===3&&run.firstChild.textContent==='GOAL_COMPLETE';
      let markerVisible=Boolean(marker);
      for(let node=marker;node;node=node.parentElement) {
        const style=node.ownerDocument?.defaultView?.getComputedStyle?.(node);
        if(node.hasAttribute('hidden')||node.getAttribute('aria-hidden')==='true'||style?.display==='none'||
            ['hidden','collapse'].includes(style?.visibility)||node.style?.display==='none'||
            ['hidden','collapse'].includes(node.style?.visibility))markerVisible=false;
      }
      if(markerVisible&&(plainGoalMarkerDOM(marker)||plainSpan||boundDIL&&marker.closest('[data-dil-message-id]')?.getAttribute('data-dil-message-id')===boundDIL&&
          marker.children.length===1&&marker.firstElementChild?.matches('span[data-d-stream-run]')&&
          marker.firstElementChild.children.length===0&&
          !marker.closest('[hidden],[aria-hidden="true"],[style*="display: none"]'))) {
        goalResponse='GOAL_COMPLETE';
        goalRawExact=true;
      }
    }
    // Aggregates may contain queued steering messages but only one original
    // timestamp. Never borrow that original time for a later user message.
    const sentAtMs=selectedUserTime;
    const terminalCandidate=rawMarkerCandidate||wholeReference&&(
      /^GOAL(?:\\+)?_(?:COMPLETE|BLOCKED)$/.test(goalResponse)||
      /^::chatgpt-content-reference\{[^{}]+\}$/.test(goalResponse)&&['GOAL_COMPLETE','GOAL_BLOCKED'].includes(rendered?.textContent));
    const goalMarkerPending=!goalRawExact&&Boolean(terminalCandidate);
    // Bound native DIL escapes this token; terminal exactness stays above.
    if(resolvedDIL&&boundDIL)goalResponse=goalResponse.replace(/TASK\\_WAIT/g,'TASK_WAIT');
    goalText={nativeUserRequestIdentity:historicalUserIndex===null&&user.serverMessageId===user.messageId&&boundUnit(domUser,user,'user'),
      userText:typeof user.message==='string'?user.message:'',userVisibleText,userSentAtMs:Number.isFinite(sentAtMs)?sentAtMs:null,
      ...(historicalUserIndex!==null?{recoveryTimeline,historicalUserBound:true}:{}),
      goalResponse,goalRawExact,goalMarkerPending};
  }
  // Failure rollback is separate from completion. Require the real idle
  // voice control AND its native editor controller; absence of Stop is unsafe.
  let composerIdle=false,nativeControllerIdle=false,absentPromptKey=null;
  if(nativeConversationInactive||typeof failedPromptKey==='string'&&failedPromptKey.startsWith(location.pathname+'|')) {
    const key=typeof failedPromptKey==='string'?failedPromptKey.slice(location.pathname.length+1):'',match=/^(.*):(\d+):user$/.exec(key);
    // A retained aggregate may be virtualized. Either native row identity
    // prevents declaring its failed prompt absent, even without mounted DOM.
    if(match&&nativeEntries&&!nativeEntries.some(item=>item.id===match[1]||
        item.turn?.items?.[0]?.type==='user-message'&&item.turn.items[0].messageId===match[1]))absentPromptKey=failedPromptKey;
    const visibleIdle=node=>Boolean(node?.isConnected&&visible(node)&&!node.closest('[inert],[aria-hidden="true"],[data-app-shell-active-page="false"]'));
    const voice=Array.from(root.querySelectorAll('[data-composer-body] button')).find(node=>visibleIdle(node)&&!node.disabled&&node.getAttribute('aria-disabled')!=='true'&&node.getAttribute('aria-busy')!=='true'&&node.querySelector('use[href$="#codex-icon-voice-regular-20"]'));
    let nativeVoiceIdle=false;
    const voiceKey=voice&&Object.keys(voice).find(key=>key.startsWith('__reactFiber$'));
    for(let current=voiceKey&&voice[voiceKey],i=0;current&&i<16;i++,current=current.return) {
      if(current.memoizedProps?.isLoading===false&&current.memoizedProps.isStartButtonAllowed===true)nativeVoiceIdle=true;
    }
    const editor=Array.from(root.querySelectorAll('#prompt-textarea[contenteditable="true"],textarea#prompt-textarea,[data-composer-markdown][contenteditable="true"]')).find(visibleIdle);
    for(let node=editor;node&&!composerIdle;node=node.parentElement) {
      const key=Object.keys(node).find(name=>name.startsWith('__reactFiber$'));
      for(let current=key&&node[key],i=0;current&&i<16;i++,current=current.return) {
        const controller=current.memoizedProps?.composerController;
        if(controller?.view?.dom===editor&&typeof controller.getChatGptPrompt==='function'&&typeof controller.submitReady==='boolean') {
          if(controller.pendingSubmit===null&&controller.pendingBrowserAutocompleteSubmission===null)nativeControllerIdle=true;
          if(controller.pendingSubmit==null&&controller.pendingBrowserAutocompleteSubmission==null)composerIdle=Boolean(voice&&nativeVoiceIdle);
        }
      }
    }
  }
  const inactiveProof=nativeConversationInactive&&nativeControllerIdle&&!currentTask&&entry.isMostRecentTurn===true&&
    entry.isReadOnly===false&&boundUnit(domUser,user,'user');
  const terminalEmptyResponse=entry.turn.status==='complete'&&inactiveProof&&!generating&&!hasError&&!domAssistant&&users.length>0&&
    entry.turn.items.every(item=>['user-message','chatgpt-reasoning-group'].includes(item.type));
  return {ok:true,url,firstTurnMessageIds:Array.isArray(nativeEntries?.[0]?.turn?.messageIds)?nativeEntries[0].turn.messageIds.filter(id=>typeof id==='string'):[],
    firstTurnResponseConfirmed:nativeEntries?.[0]?.turn?.items?.some(item=>item.type==='assistant-message'&&item.phase==='final_answer'&&item.completed===true)===true,firstServerMessageId:nativeEntries?.[0]?.turn?.firstServerMessageId||null,firstUserSentAtMs,lastUserSentAtMs:userTime(entry,users.length-1),firstTurn:entryCount===1,promptKey:location.pathname+'|'+userKey,assistantKey:assistantKey||'',userId:user.messageId,
    assistantId:assistant?.messageId||'',isLatest:entry.isMostRecentTurn===true,isReadOnly:entry.isReadOnly,
    reasoningFailed:entry.turn.status==='cancelled'&&
      entry.turn.items.some(item=>item.type==='chatgpt-reasoning-group')&&
      !entry.turn.items.some(item=>item.type==='assistant-message'),
    nativeTurnStatus:entry.turn.status,
    nativeConversationInactive:inactiveProof,nativeConversationId:entry.conversationId||null,terminalEmptyResponse,
    turnStatus:inactiveFinalCandidate&&composerIdle&&nativeControllerIdle?'complete':entry.turn.status,
    completionProof:inactiveFinalCandidate&&composerIdle&&nativeControllerIdle?'native-inactive-final':null,
    assistantPhase:assistant?.phase,assistantCompleted:assistant?.completed===true,
    generating,hasError,...(failedPromptKey?{composerIdle,absentPromptKey}:{}),...(requestIdentity!==null?{identityTimeline}:{}),...goalText};
}
if(typeof module!=='undefined')module.exports={inspectCompletedTurn};

// Private Goal WAIT/user-ACK observation. The latest native turn may be
// virtualized; this never supplies ordinary completion or notification proof.
function inspectNativeTaskWait(expectedUrl,expectedIdentity) {
  const refuse=reason=>({ok:false,reason});
  const expected=expectedIdentity,identityOnly=expected?.mode==='user-identity';
  if(!expected||!['undefined','string'].includes(typeof expected.mode)||expected.mode!==undefined&&!identityOnly||
      typeof expected.userId!=='string'||!/^[a-z0-9-]{16,64}$/i.test(expected.userId))return refuse('wait-request-invalid');
  const texts=expected.userTexts===undefined?[expected.userText]:expected.userTexts;
  if(!Array.isArray(texts)||!texts.length||texts.length>2||texts.some(text=>typeof text!=='string'||!text||text.length>2000000))return refuse('wait-payload-invalid');
  const url=location.origin+location.pathname.replace(/\/$/,'');
  if(url!==expectedUrl||!/^https:\/\/chatgpt\.com\/c\/[a-z0-9-]+$/.test(url))return refuse('wait-route-changed');
  const pageId=location.pathname.replace(/\/$/,'').split('/').at(-1);
  const roots=Array.from(document.querySelectorAll('[data-app-shell-active-page="true"]'));
  if(roots.length>1)return refuse('wait-page-ambiguous');
  const root=roots[0]||document;
  const visible=node=>{
    if(!node?.isConnected||!node.getClientRects?.().length||node.closest('[hidden],[inert],[aria-hidden="true"],[data-app-shell-active-page="false"]'))return false;
    for(let ancestor=node;ancestor;ancestor=ancestor.parentElement) {
      const style=document.defaultView?.getComputedStyle?.(ancestor);
      if(style?.display==='none'||['hidden','collapse'].includes(style?.visibility))return false;
    }
    return true;
  };
  const key=node=>node?.getAttribute('data-content-search-turn-key')||node?.getAttribute('data-testid');
  const rows=Array.from(root.querySelectorAll('[data-content-search-turn-key],[data-testid^="conversation-turn-"]'));
  if(rows.length>200)return refuse('wait-rows-overflow');
  const anchors=rows.filter(visible),controllers=[];
  // DOM host pointers can retain the previous React branch. Select a branch
  // only through actual child membership all the way to FiberRoot.current.
  let fiberSteps=50000;
  const currentPath=start=>{
    const path=[],seen=new Set();let fiber=start;
    while(fiber) {
      if(--fiberSteps<0)return {limit:true};
      if(path.length>=512||seen.has(fiber))return {invalid:true};
      seen.add(fiber);path.push(fiber);
      const parent=fiber.return;
      if(!parent)return fiber.tag===3&&fiber.stateNode?.current===fiber?{path}:{invalid:true};
      const siblings=new Set();let child=parent.child;
      while(child&&child!==fiber) {
        if(--fiberSteps<0)return {limit:true};
        if(siblings.has(child))return {invalid:true};
        siblings.add(child);child=child.sibling;
      }
      if(child!==fiber)return {invalid:true};
      fiber=parent;
    }
    return {invalid:true};
  };
  for(const row of anchors) {
    const fiberKey=Object.keys(row).find(name=>name.startsWith('__reactFiber$'));
    const host=fiberKey&&row[fiberKey],paths=[];
    for(const candidate of new Set([host,host?.alternate].filter(Boolean))) {
      const result=currentPath(candidate);
      if(result.limit)return refuse('wait-fiber-limit');
      if(result.path)paths.push(result.path);
    }
    if(paths.length>1)return refuse('wait-current-fiber-ambiguous');
    if(!paths.length)continue;
    const linkedEntries=new Set();
    for(const fiber of paths[0]) {
      const props=fiber.memoizedProps;
      if(Array.isArray(props?.entries)&&props.isChatConversation!==true)linkedEntries.add(props.entries);
      if(props?.isChatConversation!==true||!Array.isArray(props.entries))continue;
      const entries=props.entries;
      if(!entries.length||entries.length>5000)return refuse('wait-entries-invalid');
      if(!linkedEntries.has(entries))continue;
      const matches=entries.filter(candidate=>candidate?.id===key(row)||candidate?.turn?.items?.[0]?.type==='user-message'&&candidate.turn.items[0].messageId===key(row));
      if(matches.length!==1)continue;
      const anchor=matches[0],first=anchor.turn?.items?.find(item=>item.type==='user-message');
      const unit=row.querySelector('[data-chatgpt-search-unit-key$=":user"]');
      const ids=new Set((unit?.getAttribute('data-chatgpt-search-message-ids')||'').split(/\s+/).filter(Boolean));
      if(anchor.conversationId!==props.conversationId||anchor.isReadOnly!==false||!first?.messageId||!visible(unit)||ids.size!==1||!ids.has(first.messageId)||
          ![anchor.id,first.messageId].some(owner=>unit.getAttribute('data-chatgpt-search-unit-key')===owner+':'+anchor.turn.items.indexOf(first)+':user')||
          rows.filter(other=>visible(other)&&(key(other)===anchor.id||key(other)===first.messageId)).length!==1)continue;
      if(!controllers.includes(props))controllers.push(props);
    }
  }
  if(!controllers.length)return refuse('wait-controller-missing');
  const controller=controllers[0],entries=controller.entries,conversation=controller.conversationId;
  if(controllers.some(p=>p.entries!==entries||p.conversationId!==conversation||p.composerConversationId!==controller.composerConversationId||
      p.scrollStateConversationId!==controller.scrollStateConversationId||['isConversationFetching','isConversationLoading','loadError','hasLoadError',
      'isWorkConversation','isSharedConversation',...(!identityOnly?['isTurnActive','awaitingGptContinuation','showPendingLoadingMessage','isComposerDisabled','isSubmitDisabled']:[])].some(field=>p[field]!==controller[field])))return refuse('wait-controller-ambiguous');
  const modern=Object.hasOwn(controller,'loadError'),legacy=Object.hasOwn(controller,'hasLoadError');
  if(controller.isConversationFetching!==false||controller.isConversationLoading!==false||
      !(modern&&controller.loadError===null||legacy&&controller.hasLoadError===false)||
      modern&&controller.loadError!==null||legacy&&controller.hasLoadError!==false||
      controller.isWorkConversation!==false||controller.isSharedConversation!==false)return refuse('wait-controller-unready');
  const alias=/^local-chatgpt:[a-z0-9-]+$/.test(conversation||''),proof=expected.sourceProof;
  const sourceMatches=Boolean(proof&&['wire','typed'].includes(proof.kind)&&proof.url===url&&proof.userId===expected.userId&&
    typeof expected.requestId==='string'&&expected.requestId&&Number.isSafeInteger(expected.requestSequence)&&expected.requestSequence>0&&
    Number.isFinite(expected.startedAt)&&expected.startedAt>0&&proof.requestId===expected.requestId&&
    proof.requestSequence===expected.requestSequence&&proof.startedAt===expected.startedAt);
  if(controller.composerConversationId!==conversation||controller.scrollStateConversationId!==pageId)return refuse('wait-conversation-mismatch');
  if(conversation!==pageId) {
    if(!alias||expected.conversationAlias!==undefined&&expected.conversationAlias!==conversation||!sourceMatches)return refuse('wait-alias-unproven');
  } else if(expected.conversationAlias!==undefined&&expected.conversationAlias!==conversation)return refuse('wait-conversation-mismatch');
  const latest=entries.at(-1);
  if(typeof latest?.id!=='string'||!latest.id||latest.isMostRecentTurn!==true||latest.isReadOnly!==false||latest.conversationId!==conversation||
      entries.filter(e=>e?.isMostRecentTurn===true).length!==1||entries.filter(e=>e?.id===latest.id).length!==1||
      latest.errorMessage!=null&&latest.errorMessage!==''||latest.turn?.automation)return refuse('wait-latest-invalid');
  const items=latest.turn?.items;
  if(!Array.isArray(items)||!items.length||items.some(item=>item?.steeringStatus==='pending'||item?.type==='chatgpt-automation'))return refuse('wait-latest-invalid');
  const users=items.filter(item=>item?.type==='user-message'),user=users.at(-1),userIndex=items.indexOf(user);
  const times=(latest.timestampTurns||[]).filter(item=>item.role==='user');
  const at=Number.isFinite(user?.sentAtMs)?user.sentAtMs:times.length===users.length&&Number.isFinite(times.at(-1)?.sentAtMs)?times.at(-1).sentAtMs:null;
  // A previously captured steering request may have no per-user clock. Its
  // explicit WAIT-only proof keeps null; identity ACK never takes this lane.
  const capturedNoClock=!identityOnly&&at===null&&expected.userSentAtMs===null&&sourceMatches;
  // Native hydration can refine a finite user timestamp. Only this private
  // WAIT capability may opt in, against the same independently bound request.
  // Keep the fresh clock; never rewrite captured consent or invent a clock.
  const hydrationRequested=!identityOnly&&expected.allowClockHydration===true;
  const hydratedClock=hydrationRequested&&sourceMatches&&Number.isFinite(expected.userSentAtMs)&&Number.isFinite(at)&&
    Math.abs(expected.userSentAtMs-expected.startedAt)<=10000&&Math.abs(at-expected.startedAt)<=10000&&Math.abs(at-expected.userSentAtMs)<=10000;
  if(user?.messageId!==expected.userId||user.serverMessageId!==expected.userId||!texts.includes(user.message)||!Number.isFinite(at)&&!capturedNoClock||
      hydrationRequested&&!hydratedClock||expected.userSentAtMs!==undefined&&expected.userSentAtMs!==at&&!hydratedClock||
      !capturedNoClock&&expected.startedAt!==undefined&&(!Number.isFinite(expected.startedAt)||Math.abs(at-expected.startedAt)>10000))return refuse('wait-user-mismatch');
  let itemCount=0,userCount=0;
  for(const entry of entries) {
    if(entry?.conversationId!==conversation||!Array.isArray(entry?.turn?.items))return refuse('wait-entries-invalid');
    itemCount+=entry.turn.items.length;if(itemCount>20000)return refuse('wait-items-overflow');
    userCount+=entry.turn.items.filter(item=>item?.type==='user-message'&&item.messageId===expected.userId).length;
  }
  if(userCount!==1)return refuse('wait-user-ambiguous');
  const first=items.find(item=>item?.type==='user-message'),path=location.pathname.replace(/\/$/,'');
  let owner=first?.messageId;
  if(expected.promptKey!==undefined) {
    const match=typeof expected.promptKey==='string'&&expected.promptKey.startsWith(path+'|')&&/^(.*):(\d+):user$/.exec(expected.promptKey.slice(path.length+1));
    if(!match||![latest.id,first?.messageId].includes(match[1])||Number(match[2])!==userIndex)return refuse('wait-prompt-mismatch');
    owner=match[1];
  }
  const promptKey=path+'|'+owner+':'+userIndex+':user';
  const identity={url,nativeConversationId:conversation,userId:user.messageId,userText:user.message,userSentAtMs:at,lastUserSentAtMs:at,
    promptKey,isLatest:true,isReadOnly:false,nativeUserRequestIdentity:true};
  if(identityOnly)return {ok:true,nativeRequestIdentityOnly:true,...identity};
  if(latest.turn.status!=='complete'||controller.isTurnActive!==false||controller.awaitingGptContinuation!==false||
      controller.showPendingLoadingMessage!==false||controller.isComposerDisabled!==false||controller.isSubmitDisabled!==false)return refuse('wait-answer-active');
  const assistant=items.filter((item,index)=>index>userIndex&&item?.type==='assistant-message'&&item.phase==='final_answer').at(-1);
  if(typeof assistant?.messageId!=='string'||!assistant.messageId||items.at(-1)!==assistant||assistant.completed!==true||entries.flatMap(e=>e.turn.items).filter(item=>item?.type==='assistant-message'&&item.messageId===assistant.messageId).length!==1)
    return refuse('wait-assistant-invalid');
  let response=typeof assistant.content==='string'?assistant.content:'';
  if(/^::chatgpt-content-reference\{[^{}]+\}$/.test(response)) {
    const refs=assistant.contentReferences;
    if(!Array.isArray(refs)||!refs.length||refs.length>64)return refuse('wait-dil-unproven');
    let length=(refs.length-1)*2;
    for(const ref of refs) {
      if(ref?.source_message_id!==assistant.messageId||ref.source_message_status!=='finished_successfully'||ref.source_streaming_animation_mode!=='idle'||
          typeof ref?.model_dil_v2?.fallbackMarkdown!=='string'||Object.hasOwn(ref.model_dil_v2,'status')&&ref.model_dil_v2.status!=='finished_successfully')return refuse('wait-dil-unproven');
      length+=ref.model_dil_v2.fallbackMarkdown.length;if(length>2000000)return refuse('wait-body-invalid');
    }
    response=refs.map(ref=>ref.model_dil_v2.fallbackMarkdown).join('\n\n').replace(/TASK\\_WAIT/g,'TASK_WAIT');
  }
  if(!response||response.length>2000000)return refuse('wait-body-invalid');
  // The legacy terminal envelope is left for the ordinary rendered proof.
  if(/^GOAL_COMPLETE\r?\n\r?\nИтог:\r?\n(?:\r?\n)?- \S/.test(response.replace(/\\([_:\-])/g,'$1')))return refuse('wait-terminal-candidate');
  let minutes=null;
  for(const match of response.matchAll(/(?<![\p{L}\p{N}_])TASK_WAIT[\t ]+([1-9][0-9]{0,3})(?![\p{L}\p{N}_]|[.,/][0-9])/gu)) {
    const value=Number(match[1]);if(value<=1440)minutes=Math.max(minutes||0,value);
  }
  if(minutes===null)return refuse('wait-marker-missing');
  const {isLatest,isReadOnly,nativeUserRequestIdentity,...waitIdentity}=identity;
  return {ok:true,taskWaitNativeOnly:true,...waitIdentity,assistantId:assistant.messageId,assistantKey:owner+':'+items.indexOf(assistant)+':assistant',minutes,taskWaitResponse:response};
}
if(typeof module!=='undefined')module.exports.inspectNativeTaskWait=inspectNativeTaskWait;
