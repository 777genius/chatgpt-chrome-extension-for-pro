'use strict';

// Chrome worker owns the only durable Goal coordinator. No page script may
// authorize itself to click; the journal's consumed send grant is authoritative.
(function(root) {
  function create({storage,tabs,appendJournal,now=()=>Date.now(),uuid=()=>crypto.randomUUID(),ready=async()=>{},beforeDispatch=async record=>{}}) {
    const policy=root.ChatGPTGoalPolicy;
    if(!policy)throw Error('Goal policy is not loaded');
    const recoveryProofs=new Map();
    function proofCurrent(proof) {
      try{return proof===undefined||typeof proof==='function'&&proof()===true;}catch{return false;}
    }
    function operationProofCurrent(record) {
      if(!record?.operation?.recoveryProofRequired)return true;
      const entry=recoveryProofs.get(record.operation.id);
      return !!entry&&proofCurrent(entry.proof);
    }
    let writes=Promise.resolve(),pendingTasks=0,queueStage='idle';
    const serialize=fn=>{
      pendingTasks++;
      const task=writes.catch(()=>{}).then(async()=>{
        try {queueStage='recovery';await ready();queueStage='operation';return await fn();}
        finally {pendingTasks--;queueStage='idle';}
      });
      writes=task;
      return task;
    };
    const key=url=>'chatgpt-goal:'+policy.canonical(url);
    const canonical=url=>policy.canonical(url);
    const composerKey=tabId=>'chatgpt-goal-composer:'+tabId;
    const closedComposerKey=tabId=>'chatgpt-goal-closed-composer:'+tabId;
    const composerBindingKey=id=>'chatgpt-goal-composer-binding:'+id;
    const buffered=(record,plural,singular)=>[
      ...(Array.isArray(record?.[plural])?record[plural]:[]),
      ...(record?.[singular]?[record[singular]]:[])
    ];
    function requireUrl(url) {
      const value=canonical(url);
      if(!value)throw Error('Goal доступен только в сохранённом чате ChatGPT');
      return value;
    }
    function requireTab(tabId) {
      if(!Number.isInteger(tabId)||tabId<0)throw Error('Вкладка Goal не подтверждена');
      return tabId;
    }
    function requirePage(url) {
      const value=policy.pageUrl(url);
      if(!value)throw Error('Goal доступен только на странице чата ChatGPT');
      return value;
    }
    function requireAvailable(previous) {
      if(previous?.operation)throw Error('Предыдущая отправка не подтверждена; для нового Goal используйте другой чат в другой вкладке или вручную разберите журнал');
      if(previous&&!['completed','stopped','moved'].includes(previous.phase))
        throw Error('Для этого чата уже запущена цель. Сначала остановите её');
    }
    async function read(url) {
      const path=requireUrl(url),name=key(path);
      return (await storage.get(name))[name]||null;
    }
    function journalFailureScope(record) {
      return JSON.stringify([record.phase,record.operation?.id||null,record.operation?.status||null,
        record.expectedPromptKey||null,record.lastConfirmedOperation?.id||null,record.manualStartedAt||null]);
    }
    function currentJournalFailure(record) {
      return record.recoveryJournalFailure?.scope===journalFailureScope(record);
    }
    async function save(record) {
      if(record.recoveryJournalFailure&&!currentJournalFailure(record))delete record.recoveryJournalFailure;
      await storage.set({[key(record.url)]:record});
      for(const [id,entry] of recoveryProofs)
        if(entry.url===record.url&&id!==record.operation?.id)recoveryProofs.delete(id);
    }
    async function readComposer(tabId) {
      const name=composerKey(requireTab(tabId));
      return (await storage.get(name))[name]||null;
    }
    async function composerGet({tabId}) {return serialize(()=>readComposer(tabId));}
    // Display-only observation on the unsaved new-chat page. Reading its one
    // persisted composer key grants no authority: all actions still re-read
    // state under serialize(), including startup recovery and exact arm IDs.
    async function composerObserve({tabId}) {return readComposer(tabId);}

    // Observe a user submission while a bound Goal is stranded at a failed
    // handoff. This is evidence only; it grants no dispatch or restoration.
    async function composerObserveBlockedRequest({tabId,requestId,startedAt,url,submission}) {
      requireTab(tabId);const page=policy.pageUrl(url);
      if(!page||typeof requestId!=='string'||!requestId||!Number.isFinite(startedAt)||
          typeof submission?.userId!=='string'||!submission.userId||submission.userId.length>256||
          typeof submission?.userText!=='string'||!submission.userText.trim()||submission.userText.length>10000)return {ok:false};
      return serialize(async()=>{
        const composer=await readComposer(tabId),source=canonical(composer?.binding?.url);
        if(composer?.phase!=='bound'||!source)return {ok:false};
        const goal=await read(source);
        if(!goal||goal.id!==composer.id||goal.phase!=='blocked'||goal.handoffTabId!==tabId||
            goal.reason!=='Передача Goal остановлена: Не удалось дождаться готовности нового чата'||
            goal.operation||goal.manualPending||goal.stopRequested||goal.pauseRequested||
            goal.preHandoffPhase==='paused'||startedAt<goal.startedAt||startedAt>=goal.deadlineAt)return {ok:false};
        const witness={requestId,startedAt,url:page,userId:submission.userId,userText:submission.userText};
        const previous=composer.blockedFollowups||[],same=previous.find(x=>x.requestId===requestId);
        if(same)return {ok:JSON.stringify(same)===JSON.stringify(witness)};
        if(composer.blockedFollowupOverflow||previous.length>=100){
          await storage.set({[composerKey(tabId)]:{...composer,blockedFollowupOverflow:true}});return {ok:false};
        }
        await storage.set({[composerKey(tabId)]:{...composer,blockedFollowups:[...previous,witness]}});
        return {ok:true};
      });
    }
    async function composerArm({tabId,url,rules,maxContinuations,maxMinutes,armActionAt}) {
      requireTab(tabId);
      const target=requirePage(url);
      const config=policy.composerSettings({rules,
        ...(maxContinuations===undefined?{}:{maxContinuations}),
        ...(maxMinutes===undefined?{}:{maxMinutes})});
      return serialize(async()=>{
        // A manual request cannot resolve an older automatic send. Refuse the
        // arm here as well as the eventual bind, including in a different tab.
        if(canonical(target)) {
          const existing=await read(target);
          if(existing?.operation)requireAvailable(existing);
        }
        const previous=await readComposer(tabId);
        if(previous?.phase==='bound') {
          const boundUrl=previous.binding?.url;
          const bound=boundUrl?await read(boundUrl):null;
          // Explicit Arm on another route replaces only this tab's pointer.
          // Canonical Goals, binding indexes and unresolved sends stay intact.
          const boundElsewhere=bound?.id===previous.id&&bound.url!==target&&!bound.operation;
          if(bound?.operation)requireAvailable(bound);
          if(bound?.id!==previous.id||
              (!boundElsewhere&&!['completed','stopped','moved'].includes(bound.phase)))
            throw Error('Предыдущая ручная цель ещё активна; сначала явно выключите Goal');
        } else if(previous?.phase==='intent') {
          if(!canonical(previous.url)||previous.url===target)
            throw Error('Ручная отправка Goal уже ожидает подтверждения; сначала явно выключите Goal');
          // Explicit arming on a different page cancels only an unbound saved
          // source intent. Root allocation and same-chat outcomes stay fenced.
          await event('composer_superseded',previous,tabId,{oldArmId:previous.id,oldIntent:previous.intent,
            targetUrl:target,reason:'Явное включение Goal в другом чате отменило непривязанное намерение'});
        }
        if(previous?.phase==='armed'&&previous.url===target&&
            JSON.stringify(previous.config)===JSON.stringify(config))return {ok:true,record:previous};
        const armedAt=now();
        // The trusted UI Arm action can precede this durable write. Preserve
        // its bounded timestamp without letting older requests bind a Goal.
        const actionAt=Number.isFinite(armActionAt)&&armActionAt>=armedAt-10000&&armActionAt<=armedAt?armActionAt:armedAt;
        const record={schema:1,id:uuid(),phase:'armed',url:target,config,armedAt,armActionAt:actionAt};
        await storage.set({[composerKey(tabId)]:record});
        return {ok:true,record};
      });
    }
    async function composerDisarm({tabId,armId,preserveBoundGoal=false}) {
      requireTab(tabId);
      return serialize(async()=>{
        let current=await readComposer(tabId);
        // A trusted switch-off already in flight may arrive just after the
        // tab-close callback. Retain its exact binding so that explicit Stop
        // still wins over merely detaching a closed tab.
        if(!current&&!preserveBoundGoal&&typeof armId==='string'&&armId) {
          const closed=(await storage.get(closedComposerKey(tabId)))[closedComposerKey(tabId)];
          if(closed?.id===armId&&closed.phase==='bound')current=closed;
        }
        if(armId!==undefined&&current?.id!==armId)throw Error('Разрешение Goal уже изменилось');
        const changes={[composerKey(tabId)]:null,...(!preserveBoundGoal?{[closedComposerKey(tabId)]:null}:{})};
        let stopped=null;
        if(current?.phase==='bound'&&current.binding?.url) {
          const goal=await read(current.binding.url);
          if(goal?.id===current.id&&preserveBoundGoal) {
            // Closing a tab removes its composer binding; it is not an
            // explicit Stop or permission to change the durable Goal.
            await event('composer_detached',goal,tabId,{reason:'Вкладка закрыта; цель сохранена'});
            changes[closedComposerKey(tabId)]={id:current.id,phase:'bound',binding:{url:current.binding.url}};
          } else if(goal?.id===current.id&&!['completed','stopped','moved'].includes(goal.phase)) {
            stopped=stopTransition(goal);
            await event(stopped.stopRequested||goal.operation?'stop_requested':'stopped',stopped,tabId);
            changes[key(goal.url)]=stopped;
          }
        }
        await storage.set(changes);
        return {ok:true,record:null,...(stopped?{goal:view(stopped)}:{})};
      });
    }
    async function composerIntent({tabId,url,armId,eventAt,receivedAt,text,baselineKey,linkTargets}) {
      requireTab(tabId);
      const target=requirePage(url);
      return serialize(async()=>{
        const current=await readComposer(tabId);
        if(!current||current.id!==armId||current.url!==target)
          throw Error('Разрешение ручной отправки Goal изменилось');
        if(['intent','bound'].includes(current.phase)) {
          const prior=current.intent;
          if(prior?.eventAt===eventAt&&prior.text===text&&prior.baselineKey===baselineKey&&
              JSON.stringify(prior.linkTargets??null)===JSON.stringify(linkTargets??null))
            return {ok:true,record:current};
          throw Error('Другая ручная отправка Goal уже ожидает подтверждения');
        }
        const candidate=current.requestCandidate,time=now(),receiptAt=receivedAt??time;
        const attachCandidate=!current.requestCandidateAmbiguous&&candidate&&candidate.url===target&&
          typeof candidate.requestId==='string'&&!!candidate.requestId&&
          typeof candidate.submission?.userId==='string'&&!!candidate.submission.userId&&candidate.submission.userId.length<=256&&
          Number.isFinite(candidate.startedAt)&&candidate.startedAt>=eventAt&&candidate.startedAt-eventAt<=10000&&
          (policy.submittedTextMatches(text,candidate.submission.userText,null)||
            policy.richGoalHistoryMatches(text,candidate.submission.userText,linkTargets));
        // Arm delivery can delay this trusted event past its receipt window.
        // Only an exact request already observed inside the original window
        // bridges that delay; native confirmation remains required at bind.
        // The worker captures receipt before awaiting storage/the coordinator.
        // Queue latency must not age a timely trusted event out of its window.
        if(current.phase!=='armed'||!Number.isFinite(eventAt)||eventAt<(current.armActionAt??current.armedAt)||
            !Number.isFinite(receiptAt)||receiptAt>time||eventAt>receiptAt||receiptAt-eventAt>10000&&!attachCandidate)
          throw Error('Ручная отправка Goal не относится к свежему включению');
        if(typeof text!=='string'||!text.trim()||text.length>10000||typeof baselineKey!=='string'||
            linkTargets!==undefined&&(!Array.isArray(linkTargets)||linkTargets.length>32||
              linkTargets.some(x=>typeof x!=='string'||!/^https?:\/\//.test(x)||x.length>2048)))
          throw Error('Ручная цель должна содержать точный текст до 10000 символов');
        if(baselineKey&&(target==='https://chatgpt.com/'||!baselineKey.startsWith(new URL(target).pathname+'|')))
          throw Error('Исходное сообщение Goal относится к другому чату');
        const record={...current,phase:'intent',intent:{text,eventAt,baselineKey,
          ...(linkTargets!==undefined?{linkTargets}: {})},
          ...(attachCandidate?{request:candidate}:{})};
        await storage.set({[composerKey(tabId)]:record});
        return {ok:true,record};
      });
    }
    // Keep the observed request with the consent intent, independent of the
    // bounded session cache. This grants no click and never adopts draft text.
    async function composerRequest({tabId,armId,requestId,startedAt,url,submission,submittedUserId}) {
      requireTab(tabId);
      return serialize(async()=>{
        const current=await readComposer(tabId),intent=current?.intent;
        if(current?.id===armId&&current.phase==='armed') {
          // Network observation may beat the saved trusted UI intent. Keep at
          // most one exact candidate; it cannot start Goal or authorize a send.
          if(current.requestCandidateAmbiguous||typeof requestId!=='string'||!requestId||!Number.isFinite(startedAt)||
              startedAt<(current.armActionAt??current.armedAt)||policy.pageUrl(url)!==current.url||
              typeof submission?.userId!=='string'||!submission.userId||submission.userId.length>256||
              typeof submission.userText!=='string'||!submission.userText.trim()||submission.userText.length>10000)return {ok:false};
          const candidate={requestId,startedAt,url:current.url,submission:{userId:submission.userId,userText:submission.userText}};
          if(current.requestCandidate) {
            if(JSON.stringify(current.requestCandidate)===JSON.stringify(candidate))return {ok:true,record:current};
            const next={...current,requestCandidateAmbiguous:true};
            await storage.set({[composerKey(tabId)]:next});return {ok:false,ambiguous:true,record:next};
          }
          const next={...current,requestCandidate:candidate};
          await storage.set({[composerKey(tabId)]:next});return {ok:true,record:next};
        }
        if(current?.id!==armId||current.phase!=='intent'||!intent||current.requestCandidateAmbiguous||
            typeof requestId!=='string'||!requestId||!Number.isFinite(startedAt)||
            startedAt<intent.eventAt||startedAt-intent.eventAt>10000||
            (url&&requirePage(url)!==current.url))return {ok:false};
        const witness=submission&&typeof submission.userId==='string'&&
          policy.submittedTextMatches(intent.text,submission.userText,null)?{userId:submission.userId,userText:submission.userText}:null;
        if(submission&&submittedUserId&&submission.userId!==submittedUserId)return {ok:false,record:current};
        const identity=typeof submittedUserId==='string'&&/^[a-z0-9-]{16,64}$/i.test(submittedUserId)?submittedUserId:null;
        const request={requestId,startedAt,url:url||current.url,...(witness?{submission:witness}:{}),...(identity?{submittedUserId:identity}:{})};
        if(current.request) {
          if(current.request.requestId!==requestId||current.request.startedAt!==startedAt||current.request.url!==request.url)
            return {ok:false,record:current};
          if(identity&&current.request.submittedUserId&&identity!==current.request.submittedUserId)return {ok:false,record:current};
          if(identity&&!current.request.submittedUserId){const next={...current,request:{...current.request,...request}};await storage.set({[composerKey(tabId)]:next});return {ok:true,record:next};}
          if(!current.request.submission&&witness){const next={...current,request:{...current.request,...request}};await storage.set({[composerKey(tabId)]:next});return {ok:true,record:next};}
          return {ok:!witness||JSON.stringify(current.request.submission)===JSON.stringify(witness),record:current};
        }
        const record={...current,request};
        await storage.set({[composerKey(tabId)]:record});
        return {ok:true,record};
      });
    }
    async function composerObserveOrigin({tabId,armId,url,requestId,startedAt,userId,userText,userSentAtMs,firstMessageVerified,nativeVerified}) {
      const target=requireUrl(url);requireTab(tabId);
      return serialize(async()=>{
        const current=await readComposer(tabId),witness=current?.request?.submission;
        if(current?.id!==armId||current.phase!=='intent'||current.request?.requestId!==requestId||
            current.request.startedAt!==startedAt||!witness||witness.userId!==userId||witness.userText!==userText||
            !policy.submittedTextMatches(current.intent?.text,userText,null)||nativeVerified!==true||firstMessageVerified!==true||
            !Number.isFinite(userSentAtMs)||Math.abs(userSentAtMs-startedAt)>10000)return {ok:false};
        const proof={url:target,requestId,startedAt,userId,userSentAtMs};
        if(current.originProof)return {ok:JSON.stringify(current.originProof)===JSON.stringify(proof)};
        await storage.set({[composerKey(tabId)]:{...current,originProof:proof}});return {ok:true};
      });
    }
    async function composerFollowup({tabId,requestId,startedAt,url,submission}) {
      requireTab(tabId);const target=canonical(url);
      return serialize(async()=>{
        const current=await readComposer(tabId);
        if(current?.phase!=='intent'||!current.request||current.request.requestId===requestId||
            !target||typeof requestId!=='string'||!requestId||!Number.isFinite(startedAt)||startedAt<=current.request.startedAt||
            typeof submission?.userId!=='string'||!submission.userId||typeof submission?.userText!=='string'||
            !submission.userText.trim()||submission.userText.length>10000)return {ok:false};
        const next={url:target,requestId,startedAt,userId:submission.userId,userText:submission.userText};
        const saved=current.sentFollowups||[],prior=saved.find(x=>x.requestId===requestId);
        if(prior)return {ok:JSON.stringify(prior)===JSON.stringify(next)};
        if(saved.length>=100){await storage.set({[composerKey(tabId)]:{...current,followupOverflow:true}});return {ok:false};}
        await storage.set({[composerKey(tabId)]:{...current,sentFollowups:[...saved,next]}});return {ok:true};
      });
    }
    async function composerBind({tabId,armId,url,requestId,startedAt,promptKey,userId,userText,userVisibleText,userSentAtMs,firstTurn,nativeVerified,recovery,
        restoreArmed=false,userConfirmed=false,expectedComposer,requestUserIdProof=false,proofStillCurrent,sameChatRestore=false,expectedGoal,queuedResumeFence,capturedManualRecovery=false}) {
      requireTab(tabId);
      const target=requireUrl(url);
      return serialize(async()=>{
        let current=await readComposer(tabId);
        if(restoreArmed) {
          const candidate=current?.requestCandidate;
          if(userConfirmed!==true||current?.id!==armId||current.phase!=='armed'||current.url!=='https://chatgpt.com/'||
              JSON.stringify(current)!==JSON.stringify(expectedComposer)||current.requestCandidateAmbiguous||current.intent||
              !candidate||candidate.url!==current.url||candidate.requestId!==requestId||candidate.startedAt!==startedAt||
              !Number.isFinite(startedAt)||startedAt<(current.armActionAt??current.armedAt)||candidate.submission?.userId!==userId||
              candidate.submission?.userText!==userText||firstTurn!==true||nativeVerified!==true||recovery!==undefined||
              await read(target)||(await storage.get(composerBindingKey(armId)))[composerBindingKey(armId)])
            throw Error('Восстановление включённой цели не подтверждено первым отправленным сообщением');
          // A new explicit Restore adopts the already submitted first turn.
          // Keep its original budget/start; never fabricate a past UI intent.
          current={...current,intent:{text:userText,eventAt:startedAt,baselineKey:'',origin:'explicit-restore',confirmedAt:now()},
            request:candidate,phase:'intent'};
        }
        const intent=current?.intent;
        const captured=current?.request?.submission;
        if(capturedManualRecovery&&(userConfirmed||sameChatRestore||restoreArmed||requestUserIdProof||current?.phase!=='intent'||current.url!==target||
            !intent?.baselineKey?.startsWith(new URL(target).pathname+'|')||JSON.stringify(current)!==JSON.stringify(expectedComposer)||
            expectedGoal===undefined||typeof proofStillCurrent!=='function'||!proofCurrent(proofStillCurrent)||current.followupOverflow||
            current.request?.url!==target||current.request.operationId||captured?.userId!==userId||captured?.userText!==userText||
            current.request.submittedUserId&&current.request.submittedUserId!==userId||
            recovery?.nativeVerified!==true||recovery.anchor||queuedResumeFence||!Array.isArray(current.sentFollowups)||!current.sentFollowups.length||
            current.sentFollowups.length!==recovery.supplements?.length||
            (userSentAtMs===null?recovery.originalNativeRequestIdentity!==true:!policy.nativeTimeMatches(userSentAtMs,startedAt))))
          throw Error('История отправленных запросов Goal не подтверждена');
        if(sameChatRestore&&(userConfirmed!==true||current?.url!==target||!intent?.baselineKey?.startsWith(new URL(target).pathname+'|')||
            recovery?.nativeVerified!==true||restoreArmed||requestUserIdProof||JSON.stringify(current)!==JSON.stringify(expectedComposer)||
            expectedGoal===undefined||typeof proofStillCurrent!=='function'||!proofCurrent(proofStillCurrent)))
          throw Error('Восстановление Goal в текущем чате не подтверждено');
        if(!current||current.id!==armId||!['intent','bound'].includes(current.phase)||!intent)
          throw Error('Нет сохранённого намерения ручной отправки Goal');
        if(current.requestCandidateAmbiguous)throw Error('Наблюдалось несколько запросов до сохранения ручного намерения Goal');
        if(current.request&&(current.request.requestId!==requestId||current.request.startedAt!==startedAt))
          throw Error('Ручная отправка Goal уже связана с другим запросом');
        const identityProof=requestUserIdProof===true&&userSentAtMs===null&&current.url===target&&
          current.intent.baselineKey!==''&&current.request?.submittedUserId===userId&&
          current.request.requestId===requestId&&current.request.startedAt===startedAt&&
          recovery===undefined&&!restoreArmed&&typeof proofStillCurrent==='function'&&proofStillCurrent()===true;
        if(nativeVerified!==true||typeof requestId!=='string'||!requestId||typeof userId!=='string'||!userId||
            !Number.isFinite(startedAt)||startedAt<intent.eventAt||startedAt-intent.eventAt>10000||
            (!identityProof&&!capturedManualRecovery&&(!Number.isFinite(userSentAtMs)||Math.abs(userSentAtMs-startedAt)>10000))||
            typeof userText!=='string'||!userText.trim()||userText.length>10000||
            !(policy.submittedTextMatches(intent.text,userText,userVisibleText,intent.linkTargets)||sameChatRestore&&
              policy.richGoalHistoryMatches(intent.text,userText,intent.linkTargets))||
            typeof promptKey!=='string'||promptKey===intent.baselineKey||
            !promptKey.startsWith(new URL(target).pathname+'|'))
          throw Error('Нативная ручная отправка Goal не подтверждена точным запросом и текстом');
        const supplements=[];
        if(recovery!==undefined) {
          if(recovery?.nativeVerified!==true||recovery.firstUserId!==userId||!Array.isArray(recovery.supplements)||recovery.supplements.length>100)
            throw Error('История ручной цели не подтверждена');
          let previousAt=startedAt;
          const ids=new Set([userId]),requests=new Set([requestId]);
          for(const [index,item] of recovery.supplements.entries()) {
            const witness=capturedManualRecovery?current.sentFollowups[index]:null;
            if(capturedManualRecovery&&(!witness||!item||witness.url!==target||witness.userId!==item.userId||witness.userText!==item.userText||
                witness.requestId!==item.requestId||witness.startedAt!==item.startedAt))throw Error('Дополнение Goal не связано с сохранённым запросом');
            if(!item||typeof item.userId!=='string'||!item.userId||ids.has(item.userId)||
                typeof item.requestId!=='string'||!item.requestId||requests.has(item.requestId)||
                !Number.isFinite(item.startedAt)||item.startedAt<=previousAt||
                !(capturedManualRecovery&&item.userSentAtMs===null&&item.nativeUserRequestIdentity===true||
                  Number.isFinite(item.userSentAtMs)&&Math.abs(item.userSentAtMs-item.startedAt)<=10000)||typeof item.userText!=='string'||!item.userText.trim()||
                item.userText.length>10000||typeof item.promptKey!=='string'||!item.promptKey.startsWith(new URL(target).pathname+'|'))
              throw Error('Дополнения ручной цели не подтверждены в исходном порядке');
            ids.add(item.userId);requests.add(item.requestId);previousAt=item.startedAt;
            supplements.push({...item,tabId,text:item.userText,eventAt:Math.min(item.startedAt,item.userSentAtMs??item.startedAt)});
          }
        }
        const anchor=recovery?.anchor;
        if(anchor&&(!anchor.operationId||!anchor.userId||!anchor.requestId||
            !Number.isFinite(anchor.startedAt)||!Number.isFinite(anchor.userSentAtMs)||
            Math.abs(anchor.startedAt-anchor.userSentAtMs)>10000||
            anchor.startedAt<=(supplements.at(-1)?.startedAt||startedAt)||
            typeof anchor.promptKey!=='string'||!anchor.promptKey.startsWith(new URL(target).pathname+'|')))
          throw Error('Автоматическое продолжение не подтверждено');
        if(sameChatRestore) {
          const last=anchor||supplements.at(-1)||{userId,startedAt};
          if(!Number.isSafeInteger(queuedResumeFence?.requestSequence)||queuedResumeFence.requestSequence<1||
              queuedResumeFence.userId!==last.userId||queuedResumeFence.startedAt!==last.startedAt||
              queuedResumeFence.requestId!==(last.requestId||requestId))
            throw Error('Текущий запрос Goal не подтверждён');
        }
        if(current.url==='https://chatgpt.com/'?firstTurn!==true&&recovery?.firstUserId!==userId:current.url!==target)
          throw Error('Ручная отправка Goal относится к другому чату или не является первым сообщением');
        // Native Markdown may retain link targets absent from the visible
        // composer text. The worker proves the exact rendered submitted turn;
        // keep both forms so a replay cannot substitute a different payload.
        const binding={url:target,requestId,startedAt,promptKey,userId,userSentAtMs,
          ...(identityProof?{bindingProof:'request-user-id'}:{}),
          ...(sameChatRestore?{bindingProof:'explicit-native-timeline'}:{}),
          userText,userVisibleText:typeof userVisibleText==='string'?userVisibleText:null,
          ...(recovery?{recovery}: {})};
        const sameBinding=value=>value&&Object.keys(binding).every(name=>name==='recovery'?
          JSON.stringify(value[name])===JSON.stringify(binding[name]):value[name]===binding[name]);
        const name=composerBindingKey(armId),prior=(await storage.get(name))[name];
        const previous=await read(target);
        if((sameChatRestore||capturedManualRecovery)&&JSON.stringify(previous?view(previous):null)!==JSON.stringify(expectedGoal))
          throw Error('Предыдущая цель изменилась во время восстановления');
        if(current.phase==='bound') {
          if(!sameBinding(current.binding)||!sameBinding(prior)||prior.tabId!==tabId||previous?.id!==armId||previous.goal!==userText)
            throw Error('Разрешение Goal уже связано с другой отправкой или более новой целью');
          return {ok:true,record:current,goal:view(previous)};
        }
        if(prior)throw Error('Разрешение Goal уже связано с другим чатом');
        requireAvailable(previous);
        const record={...current,phase:'bound',binding};
        const deadlineAt=startedAt+current.config.maxMinutes*60000,expired=sameChatRestore&&now()>=deadlineAt;
        const next={schema:1,id:armId,url:target,originUrl:target,goal:userText,rules:current.config.rules,
          maxContinuations:current.config.maxContinuations,maxMinutes:current.config.maxMinutes,
          startedAt,manualStartedAt:supplements.at(-1)?.startedAt||startedAt,deadlineAt,
          phase:expired?'stopped':'waiting',reason:expired?'Время Goal истекло':'',continuations:0,
          expectedPromptKey:anchor?.promptKey||supplements.at(-1)?.promptKey||promptKey,lastCompletionKey:'',pendingCompletion:null,pauseRequested:false,stopRequested:false,
          ...(recovery?{supplements}:{}),
          ...(sameChatRestore?{queuedResumeFence}:{}),
          handoffPending:false,handoffId:null,operation:null,manualStart:{...binding,tabId,sourceUrl:current.url}};
        if((identityProof||sameChatRestore||capturedManualRecovery)&&!proofCurrent(proofStillCurrent))throw Error('Запрос изменился до записи Goal');
        await event('manual_started',next,tabId,{text:userText,intentText:intent.text,userVisibleText:binding.userVisibleText,rules:next.rules,
          maxContinuations:next.maxContinuations,maxMinutes:next.maxMinutes,deadlineAt:next.deadlineAt,
          requestId,startedAt,promptKey,userId,userSentAtMs,composerSourceUrl:current.url,
          ...(identityProof?{bindingProof:'request-user-id'}:{}),
          ...(recovery?{recoveredSupplements:supplements}: {})});
        if(capturedManualRecovery) {
          const currentComposer=await readComposer(tabId),currentGoal=await read(target);
          if(JSON.stringify(currentComposer)!==JSON.stringify(expectedComposer)||JSON.stringify(currentGoal?view(currentGoal):null)!==JSON.stringify(expectedGoal))
            throw Error('Goal изменился до сохранения истории');
        }
        if((identityProof||sameChatRestore||capturedManualRecovery)&&!proofCurrent(proofStillCurrent))throw Error('Запрос изменился до сохранения Goal');
        await storage.set({[key(target)]:next,[composerKey(tabId)]:record,[name]:{...binding,tabId}});
        return {ok:true,record,goal:view(next)};
      });
    }
    // A fresh explicit user action can restore the saved objective without
    // pretending that the missing original message has been acknowledged.
    // Automatic restoration additionally needs an exact submitted-body witness.
    async function composerRestore({tabId,armId,url,expectedComposer,requestId,startedAt,supplements,anchor=null,originUrl=null,priorSupplements=[],sourceContexts=[],
        nativeVerified,userConfirmed=false,requestBodyConfirmed=false,originalUserText=null,freshRootRestore=false,
        originalAnchor=null,originalRequestProof=null,expectedGoal,proofStillCurrent,queuedResumeFence=null}) {
      requireTab(tabId);const target=requireUrl(url);
      return serialize(async()=>{
        const current=await readComposer(tabId),intent=current?.intent,
          request=current?.request||(freshRootRestore&&!current?.requestCandidateAmbiguous?current?.requestCandidate:null);
        if(current?.id!==armId||current.phase!=='intent'||JSON.stringify(current)!==JSON.stringify(expectedComposer)||
            current.url!=='https://chatgpt.com/'||!intent||intent.baselineKey!==''||
            request?.requestId!==requestId||request.startedAt!==startedAt||nativeVerified!==true||
            !Number.isFinite(startedAt)||startedAt<intent.eventAt||startedAt-intent.eventAt>10000||
            !(userConfirmed===true||requestBodyConfirmed===true&&request.submission&&
              policy.submittedTextMatches(intent.text,request.submission.userText,null))||
            !Array.isArray(supplements)||(!supplements.length&&!anchor&&!(freshRootRestore&&originalAnchor))||supplements.length>100)
          throw Error('Восстановление сохранённой цели не подтверждено');
        if(freshRootRestore) {
          const proof=originalRequestProof,candidate=current.requestCandidate,
            saved=[request.submission,candidate?.requestId===requestId&&candidate.startedAt===startedAt?candidate.submission:null].filter(Boolean),receipt=proof?.receiptWitness;
          const captured=saved.length&&saved.every(value=>value.userId===proof?.submittedUserId&&value.userText===proof?.submittedText);
          const cached=receipt&&receipt.tabId===tabId&&receipt.requestId===requestId&&receipt.startedAt===startedAt&&
            receipt.submittedUserId===proof?.submittedUserId&&!receipt.operationId&&['','https://chatgpt.com/',target].includes(receipt.url);
          if(userConfirmed!==true||requestBodyConfirmed||originalUserText!==null||expectedGoal!==null||originUrl!==target||
              priorSupplements.length||sourceContexts.length||current.requestCandidateAmbiguous||typeof proofStillCurrent!=='function'||!proofCurrent(proofStillCurrent)||
              !proof||proof.sourceUrl!=='https://chatgpt.com/'||proof.tabId!==tabId||proof.requestId!==requestId||proof.startedAt!==startedAt||
              typeof proof.submittedUserId!=='string'||!proof.submittedUserId||typeof proof.submittedText!=='string'||!proof.submittedText.trim()||proof.submittedText.length>10000||
              !policy.nativeTimeMatches(proof.userSentAtMs,startedAt)||!Number.isSafeInteger(proof.requestSequence)||proof.requestSequence<1||
              !Number.isSafeInteger(proof.allocationSequence)||proof.allocationSequence<=proof.requestSequence||proof.allocationUrl!==target||
              !proof.promptKey?.startsWith(new URL(target).pathname+'|')||!originalAnchor||originalAnchor.userId!==proof.submittedUserId||
              originalAnchor.requestId!==requestId||originalAnchor.startedAt!==startedAt||originalAnchor.promptKey!==proof.promptKey||originalAnchor.userSentAtMs!==proof.userSentAtMs||
              saved.length&&!captured||!captured&&!cached||request.submittedUserId&&request.submittedUserId!==proof.submittedUserId||
              !Array.isArray(intent.linkTargets===undefined?[]:intent.linkTargets)||(intent.linkTargets||[]).length>32||
              (intent.linkTargets||[]).some(value=>typeof value!=='string'||!/^https?:\/\//.test(value)||value.length>2048))
            throw Error('Явное восстановление первого Goal не подтверждено исходным запросом');
        }
        // Keep the native original, including verified rich-link targets.
        // The restored spelling is still bound to the saved trusted intent.
        if(originalUserText!==null&&(typeof originalUserText!=='string'||!originalUserText.trim()||originalUserText.length>10000||
            !(policy.submittedTextMatches(intent.text,originalUserText,null)||userConfirmed===true&&
              Array.isArray(intent.linkTargets)&&intent.linkTargets.length>0&&
              policy.richGoalHistoryMatches(intent.text,originalUserText,intent.linkTargets))))
          throw Error('Исходное сообщение сохранённой цели не подтверждено');
        if(await read(target)||(await storage.get(composerBindingKey(armId)))[composerBindingKey(armId)])
          throw Error('В этом чате уже есть Goal или прежняя привязка');
        let previous=startedAt;const ids=new Set(freshRootRestore?[originalAnchor.userId]:[]),requests=new Set(freshRootRestore?[requestId]:[]);
        for(const item of supplements) {
          if(!item||typeof item.userId!=='string'||!item.userId||ids.has(item.userId)||
              typeof item.requestId!=='string'||!item.requestId||requests.has(item.requestId)||
              !Number.isFinite(item.startedAt)||item.startedAt<=previous||
              !Number.isFinite(item.userSentAtMs)||Math.abs(item.startedAt-item.userSentAtMs)>10000||
              typeof item.userText!=='string'||!item.userText.trim()||item.userText.length>10000||
              typeof item.promptKey!=='string'||!item.promptKey.startsWith(new URL(target).pathname+'|'))
            throw Error('Отправленные дополнения к сохранённой цели не подтверждены');
          previous=item.startedAt;ids.add(item.userId);requests.add(item.requestId);
        }
        if(!Array.isArray(priorSupplements)||!Array.isArray(sourceContexts)||priorSupplements.length>100||sourceContexts.length>20||
            sourceContexts.some(x=>!canonical(x.url)||typeof x.text!=='string'||x.text.length>200000)||
            priorSupplements.some(x=>!canonical(x.url)||typeof x.requestId!=='string'||!x.requestId||typeof x.userText!=='string'||!x.userText.trim()||!Number.isFinite(x.startedAt)))throw Error('Контекст прежних чатов не подтверждён');
        const last=anchor||supplements.at(-1)||(freshRootRestore?originalAnchor:null);
        if(anchor&&(!anchor.automatic||typeof anchor.operationId!=='string'||!anchor.operationId||
            typeof anchor.userId!=='string'||!anchor.userId||typeof anchor.requestId!=='string'||!anchor.requestId||
            !Number.isFinite(anchor.startedAt)||anchor.startedAt<=startedAt||!Number.isFinite(anchor.userSentAtMs)||
            Math.abs(anchor.startedAt-anchor.userSentAtMs)>10000||typeof anchor.userText!=='string'||!anchor.userText.trim()||
            typeof anchor.promptKey!=='string'||!anchor.promptKey.startsWith(new URL(target).pathname+'|')||
            supplements.some(s=>s.startedAt>anchor.startedAt)))throw Error('Текущий автоматический ответ не подтверждён');
        if(freshRootRestore&&(!Number.isSafeInteger(queuedResumeFence?.requestSequence)||queuedResumeFence.userId!==last.userId||
            queuedResumeFence.requestId!==last.requestId||queuedResumeFence.startedAt!==last.startedAt||
            (last===originalAnchor?queuedResumeFence.requestSequence!==originalRequestProof.requestSequence:
              queuedResumeFence.requestSequence<=originalRequestProof.allocationSequence)))throw Error('Текущий запрос восстановленного Goal не подтверждён');
        const deadlineAt=startedAt+current.config.maxMinutes*60000;
        const binding={url:target,requestId,startedAt,restored:true,
          confirmation:freshRootRestore?'explicit-root-user':userConfirmed?'explicit-user':'request-body',anchorUserId:last.userId};
        const next={schema:1,id:armId,url:target,originUrl:canonical(originUrl)||target,goal:originalUserText??intent.text,rules:current.config.rules,
          maxContinuations:current.config.maxContinuations,maxMinutes:current.config.maxMinutes,
          startedAt,manualStartedAt:last.startedAt,deadlineAt,phase:now()>=deadlineAt?'stopped':'waiting',
          reason:now()>=deadlineAt?'Время Goal истекло':'',continuations:0,expectedPromptKey:last.promptKey,
          lastCompletionKey:'',pendingCompletion:null,pauseRequested:false,stopRequested:false,
          supplements:[...priorSupplements.map(s=>({...s,text:s.userText,tabId,eventAt:s.startedAt})),...supplements.map(s=>({...s,text:s.userText,tabId,eventAt:Math.min(s.startedAt,s.userSentAtMs)}))],sourceContexts,
          ...(freshRootRestore?{goalLinkTargets:[...(intent.linkTargets||[])],queuedResumeFence,
            restoredOriginal:{...originalRequestProof,...(originalRequestProof.receiptWitness?{receiptWitness:{...originalRequestProof.receiptWitness}}:{})}}:{}),
          manualSupplementBinding:last.automatic||last===originalAnchor?null:last,restoredAnchor:last.automatic||last===originalAnchor?last:null,handoffPending:false,handoffId:null,operation:null,restoredIntent:binding};
        if(freshRootRestore&&!proofCurrent(proofStillCurrent))throw Error('Запрос изменился до восстановления Goal');
        await event('composer_restored',next,tabId,{requestId,startedAt,confirmation:binding.confirmation,anchorUserId:last.userId});
        if(freshRootRestore&&!proofCurrent(proofStillCurrent))throw Error('Запрос изменился до сохранения восстановленного Goal');
        await storage.set({[key(target)]:next,[composerKey(tabId)]:{...current,phase:'bound',binding},
          [composerBindingKey(armId)]:{...binding,tabId}});
        return {ok:true,record:view(next),composer:{...current,phase:'bound',binding}};
      });
    }
    // The worker must prove the full route, all user additions, and the latest
    // native turn before invoking this transition. This never replays a send.
    async function restoreBoundHandoff({tabId,sourceUrl,targetUrl,handoffId,expectedGoal,expectedComposer,
        sourceContexts,supplements,latest,nativeVerified}) {
      requireTab(tabId);const source=requireUrl(sourceUrl),target=requireUrl(targetUrl);
      if(source===target||nativeVerified!==true||!handoffId||!latest?.userId||!latest?.requestId||
          !Number.isFinite(latest.startedAt)||!Number.isFinite(latest.userSentAtMs)||
          Math.abs(latest.startedAt-latest.userSentAtMs)>10000||
          typeof latest.userText!=='string'||!latest.userText.trim()||
          typeof latest.promptKey!=='string'||!latest.promptKey.startsWith(new URL(target).pathname+'|')||
          !Array.isArray(sourceContexts)||!sourceContexts.length||sourceContexts.length>20||
          sourceContexts.some(x=>!canonical(x.url)||typeof x.text!=='string'||!x.text||x.text.length>200000)||
          !Array.isArray(supplements)||supplements.length>100)throw Error('Доказательства восстановления Goal неполны');
      return serialize(async()=>{
        const old=await read(source),composer=await readComposer(tabId),existing=await read(target);
        if(JSON.stringify(old)!==JSON.stringify(expectedGoal)||JSON.stringify(composer)!==JSON.stringify(expectedComposer)||
            !old||old.id!==composer?.id||composer.phase!=='bound'||composer.binding?.url!==source||
            old.phase!=='blocked'||old.handoffId!==handoffId||old.handoffTabId!==tabId||
            old.reason!=='Передача Goal остановлена: Не удалось дождаться готовности нового чата'||
            old.operation||old.manualPending||old.pauseRequested||old.stopRequested||old.preHandoffPhase==='paused'||
            now()>=old.deadlineAt||existing)throw Error('Состояние Goal изменилось или восстановление не разрешено');
        const known=new Set((old.supplements||[]).map(s=>s.requestId)),additions=[];
        for(const item of supplements) {
          if(!canonical(item.url)||typeof item.userId!=='string'||!item.userId||typeof item.requestId!=='string'||!item.requestId||
              !Number.isFinite(item.startedAt)||!Number.isFinite(item.userSentAtMs)||Math.abs(item.startedAt-item.userSentAtMs)>10000||
              typeof item.userText!=='string'||!item.userText.trim()||item.userText.length>10000||known.has(item.requestId))
            throw Error('Дополнение к Goal не подтверждено');
          known.add(item.requestId);additions.push({...item,text:item.userText,tabId,eventAt:Math.min(item.startedAt,item.userSentAtMs)});
        }
        const moved={...old,phase:'moved',reason:'Цель перенесена в '+target};
        const next={...old,url:target,phase:'waiting',reason:'',operation:null,pendingCompletion:null,
          expectedPromptKey:latest.promptKey,manualStartedAt:latest.startedAt,
          supplements:[...(old.supplements||[]),...additions],sourceContexts:[...(old.sourceContexts||[]),...sourceContexts],
          handoffPending:false,handoffId:null,manualSupplementBinding:latest};
        const binding={...composer.binding,url:target,restored:true,anchorUserId:latest.userId};
        await event('lineage_restored',next,tabId,{sourceUrl:source,targetUrl:target,handoffId,requestId:latest.requestId});
        await storage.set({[key(source)]:moved,[key(target)]:next,[composerKey(tabId)]:{...composer,binding},
          [composerBindingKey(composer.id)]:{...binding,tabId}});
        return {ok:true,record:view(next)};
      });
    }
    function view(record) {
      if(!record)return null;
      const {operation, recoveryJournalFailure, ...safe}=record;
      return {...safe,...(currentJournalFailure(record)?{recoveryJournalFailure}:{}),
        operation:operation?{id:operation.id,kind:operation.kind,status:operation.status,createdAt:operation.createdAt,...(operation.waitId?{waitId:operation.waitId}:{})}:null};
    }
    // A damaged or incomplete suffix is never evidence. Persist only a
    // diagnostic for the exact still-current operation; do not write another
    // audit event to the damaged journal or change any send authority.
    async function recordJournalRecoveryFailure({url,tabId,expectedRecord,errorCode}) {
      const target=requireUrl(url);requireTab(tabId);
      return serialize(async()=>{
        const old=await read(target);
        if(!old||JSON.stringify(old)!==JSON.stringify(expectedRecord)||
            !['blocked','stopped','waiting','paused','preparing','sending','clicked','recovering'].includes(old.phase))return {ok:false};
        const code=['GOAL_JOURNAL_SCOPE','GOAL_JOURNAL_META','GOAL_JOURNAL_EVENT','GOAL_JOURNAL_ANCHOR','GOAL_JOURNAL_HEAD','GOAL_JOURNAL_SNAPSHOT'].includes(errorCode)
          ?errorCode:'GOAL_JOURNAL_STORAGE';
        const diagnostic={scope:journalFailureScope(old),code};
        if(JSON.stringify(old.recoveryJournalFailure)!==JSON.stringify(diagnostic))
          await save({...old,recoveryJournalFailure:diagnostic});
        return {ok:true};
      });
    }
    async function event(kind,record,tabId,details={},options) {
      return appendJournal({kind:'goal.'+kind,sourceUrl:record.url,operationId:record.operation?.id||record.id,
        goalId:record.id,phase:record.phase,continuations:record.continuations,reason:record.reason||'',...details},
        {id:tabId,url:record.url},options);
    }
    function operation(record,kind,tabId,time) {
      if(kind==='continuation'&&record.continuations>=record.maxContinuations)
        throw Error('Лимит продолжений исчерпан');
      return {id:uuid(),kind,text:kind==='initial'?policy.initialText(record):policy.continuationText(record),
        tabId,createdAt:time,status:'reserved'};
    }
    function stopTransition(old) {
      const inFlight=['sending','clicked'].includes(old.phase);
      return {...old,phase:inFlight?old.phase:'stopped',stopRequested:inFlight,stoppedAt:now(),resumeRequested:false,stoppedReconciliation:null,taskWait:null,taskWaitResumeAt:null,
        ...(old.phase==='preparing'||(old.phase==='blocked'&&old.operation?.status==='reserved')?{operation:null,pendingSendKind:null}:{}),
        reason:inFlight?'Остановка после исхода текущей отправки':old.phase==='blocked'?
          'Явно остановлено после неизвестного исхода; проверьте журнал перед новым запуском':'Остановлено пользователем'};
    }
    function canSend(record,tabId,id,operationId,phase) {
      return !!record&&record.id===id&&record.url&&record.operation?.id===operationId&&
        record.operation.tabId===tabId&&record.phase===phase&&now()<record.deadlineAt&&!record.pauseRequested&&!record.stopRequested&&!record.manualPending&&
        !(record.manualSupplementBinding?.startedAt>record.operation.createdAt)&&operationProofCurrent(record);
    }
    async function parkRecovery(record) {
      recoveryProofs.delete(record.operation.id);
      const parked={...record,phase:'blocked',reason:'Изменилось подтверждение восстановления; требуется новая проверка'};
      await event('blocked',parked,record.operation.tabId);await save(parked);
    }
    async function refuseRecoveryDelivery(record) {
      await serialize(async()=>{
        const current=await read(record.url);
        if(current?.id===record.id&&current.operation?.id===record.operation.id&&current.phase==='preparing'&&
            current.operation.status==='reserved'&&!operationProofCurrent(current))await parkRecovery(current);
      });
      return false;
    }
    async function deliver(record) {
      if(!record?.operation)return false;
      const op=record.operation;
      try {
        if(!operationProofCurrent(record))return await refuseRecoveryDelivery(record);
        // Native title dialogs must finish before a continuation touches the composer.
        await beforeDispatch(record);
        if(!operationProofCurrent(record))return await refuseRecoveryDelivery(record);
        // A pause/stop/new operation during the native dialog wins.
        if(!(await check({url:record.url,tabId:op.tabId,id:record.id,operationId:op.id})).ok) {
          if(!operationProofCurrent(record))return await refuseRecoveryDelivery(record);
          return false;
        }
        const tab=await tabs.get(op.tabId);
        if(canonical(tab.url)!==record.url)throw Error('Вкладка перешла в другой чат');
        if(!operationProofCurrent(record))return await refuseRecoveryDelivery(record);
        const result=await tabs.sendMessage(op.tabId,{type:'CHATGPT_GOAL_DISPATCH',
          url:record.url,goalId:record.id,operationId:op.id,text:op.text});
        if(!result?.ok)throw Error('Обработчик Goal недоступен во вкладке');
        return true;
      } catch(error) {
        await report({url:record.url,tabId:op.tabId,id:record.id,operationId:op.id,status:'blocked',
          reason:'Goal dispatch: '+String(error?.message||error)}).catch(()=>{});
        return false;
      }
    }
    async function get(url) {
      return serialize(async()=>{
        let record=await read(url);
        if(!record)return null;
        if(record.operation&&['sending','clicked'].includes(record.phase)&&
            now()-record.operation.createdAt>120000) {
          record={...record,phase:'blocked',
            reason:'Неподтверждённая отправка пережила перезапуск; автоматический повтор запрещён'};
          await event('blocked',record,record.operation.tabId);
          await save(record);
        } else if((['preparing','waiting','paused','recovering'].includes(record.phase)||record.taskWait&&record.phase==='blocked'&&record.operation?.status==='reserved')&&now()>=record.deadlineAt) {
          record={...record,phase:'stopped',operation:null,pendingSendKind:null,taskWait:null,taskWaitResumeAt:null,reason:'Время Goal истекло'};
          await event('stopped',record,null);
          await save(record);
        }
        return view(record);
      });
    }
    async function start({url,tabId,goal,rules,maxContinuations,maxMinutes}) {
      const target=requireUrl(url),config=policy.settings({goal,rules,maxContinuations,maxMinutes});
      requireTab(tabId);
      const result=await serialize(async()=>{
        const composer=await readComposer(tabId);
        if(['armed','intent'].includes(composer?.phase)&&
            (composer.url===target||composer.url==='https://chatgpt.com/'))
          throw Object.assign(Error(composer.phase==='intent'
            ?'Your message is already awaiting Goal confirmation. Do not start another Goal for this chat.'
            :'Goal is enabled in the message box. Send your objective there, or turn it off before starting here.'),
            {code:'GOAL_COMPOSER_PENDING'});
        const previous=await read(target);
        requireAvailable(previous);
        const time=now();
        const record={schema:1,id:uuid(),url:target,originUrl:target,goal:config.goal,rules:config.rules,
          maxContinuations:config.maxContinuations,maxMinutes:config.maxMinutes,deadlineAt:time+config.maxMinutes*60000,
          startedAt:time,phase:'preparing',reason:'',continuations:0,expectedPromptKey:null,
          lastCompletionKey:'',pendingCompletion:null,pauseRequested:false,stopRequested:false,
          handoffPending:false,handoffId:null,operation:null};
        record.operation=operation(record,'initial',tabId,time);
        await event('started',record,tabId,{maxContinuations:record.maxContinuations,deadlineAt:record.deadlineAt});
        await save(record);
        return record;
      });
      await deliver(result);
      return {ok:true,record:view(await getRaw(target))};
    }
    async function getRaw(url) {return serialize(()=>read(url));}
    async function recoverTab(tab) {
      const url=canonical(tab?.url);
      if(!url||typeof tab?.id!=='number')return {ok:false};
      const pending=await serialize(async()=>{
        const current=await read(url);
        return current?.earlyCompletion&&['waiting','paused'].includes(current.phase)&&
          !(current.handoffPending&&current.handoffEarlyCompletionDeferred)?current.earlyCompletion:null;
      });
      if(pending) {
        // completion() already dispatches the continuation when appropriate.
        // Falling through to reserved recovery would send a second dispatch
        // message for the same operation ID during this worker startup.
        await completion(pending);
        return {ok:true,replayed:true};
      }
      const record=await serialize(async()=>{
        const current=await read(url);
        if(!current||current.phase!=='preparing'||current.operation?.status!=='reserved'||
            current.stopRequested||current.pauseRequested)return null;
        if(current.operation.waitId)return null; // Fresh wait proof is mandatory after restart.
        // A persisted refusal survives worker restart; the volatile proof does
        // not. Only bounded recovery may establish a new guarded operation.
        if(!operationProofCurrent(current)){await parkRecovery(current);return null;}
        if(now()>=current.deadlineAt) {
          const expired={...current,phase:'stopped',operation:null,reason:'Время Goal истекло'};
          await event('stopped',expired,tab.id);
          await save(expired);
          return null;
        }
        if(current.operation.tabId!==tab.id) {
          // Only an unclaimed reservation can move to a reopened tab, and
          // only after Chrome positively reports that its old tab is gone.
          // The same operation ID remains subject to the normal send grant.
          if(typeof tabs.query!=='function')return null;
          const open=await tabs.query({});
          if(!Array.isArray(open)||open.some(item=>item.id===current.operation.tabId)||
              !open.some(item=>item.id===tab.id&&canonical(item.url)===url))return null;
          const rebound={...current,operation:{...current.operation,tabId:tab.id}};
          await event('reservation_rebound',rebound,tab.id,{previousTabId:current.operation.tabId});
          await save(rebound);
          return rebound;
        }
        return current;
      });
      if(!record)return {ok:false};
      // Same operation ID only, never a new intent. A second receiver will
      // inspect the worker grant again and cannot repeat an already claimed send.
      await deliver(record);
      return {ok:true};
    }
    async function control({action,url,tabId,id,verifiedResumeRecord}) {
      const target=requireUrl(url);
      let readinessRecord=null,resumeReadiness=null;
      if(action==='resume') {
        readinessRecord=await serialize(async()=>{
          const old=await read(target);
          if(!old||old.operation||id!==undefined&&old.id!==id||now()>=old.deadlineAt)return null;
          const paused=old.phase==='paused'&&old.manualOverride;
          const blocked=old.phase==='blocked'&&old.reason==='Модель ответила точным маркером GOAL_BLOCKED'&&
            old.resumeRequested===true&&verifiedResumeRecord&&JSON.stringify(view(old))===JSON.stringify(verifiedResumeRecord);
          return paused||blocked?old:null;
        });
        // A lagging page must never retain the global coordinator queue.
        // Recheck the exact saved state under that queue after the probe.
        if(readinessRecord)resumeReadiness=await tabs.sendMessage(tabId,{type:'CHATGPT_GOAL_READINESS',url:target});
      }
      const outcome=await serialize(async()=>{
        const old=await read(target);
        if(!old)throw Error('Сохранённая цель не найдена');
        if(id!==undefined&&old.id!==id)throw Error('Цель уже изменилась');
        if(action==='pause') {
          if(['completed','stopped','blocked','moved'].includes(old.phase))throw Error('Goal уже завершён');
          const inFlight=['sending','clicked'].includes(old.phase);
          const ready=old.phase==='preparing'&&old.operation?.status==='reserved';
          const handoff=old.phase==='handoff';
          const record={...old,phase:inFlight||handoff?old.phase:'paused',pauseRequested:inFlight,
            ...(handoff?{preHandoffPhase:'paused'}:{}),
            ...(ready?{pendingSendKind:old.operation.kind,operation:null}:{}),
            reason:inFlight?'Пауза после подтверждения текущей отправки':'Приостановлено пользователем'};
          await event('paused',record,tabId);
          await save(record);
          return {record};
        }
        if(action==='stop') {
          if(old.phase==='moved')throw Error('Остановите цель в новом чате');
          const inFlight=['sending','clicked'].includes(old.phase);
          const record=stopTransition(old);
          await event(inFlight||old.operation?'stop_requested':'stopped',record,tabId);
          await save(record);
          return {record};
        }
        if(action==='resume') {
          if(old.phase==='blocked'&&old.operation&&['intent','reserved','clicked'].includes(old.operation.status)) {
            if(old.stopRequested||old.pauseRequested||old.manualPending||(old.manualPendingQueue||[]).length||old.manualOverride)
              throw Error('Нельзя безопасно возобновить неподтверждённую отправку. Остановите цель и разберите журнал');
            if(now()>=old.deadlineAt||old.continuations>=old.maxContinuations)throw Error('Лимит Goal исчерпан');
            // Queue observation only. Neither an unknown click nor a reserved
            // operation is released or dispatched by this explicit request.
            if(old.resumeRequested===true)return {record:old,queued:true};
            const record={...old,resumeRequested:true};
            await event('resume_queued',record,tabId);await save(record);
            return {record,queued:true};
          }
          if(old.phase==='stopped'&&!old.operation&&old.stoppedReconciliation&&!old.stopRequested&&!old.pauseRequested&&!old.manualPending&&!old.manualOverride&&verifiedResumeRecord&&
              JSON.stringify(view(old))===JSON.stringify(verifiedResumeRecord)) {
            if(now()>=old.deadlineAt||old.continuations>=old.maxContinuations)throw Error('Лимит Goal исчерпан');
            const record={...old,phase:'waiting',reason:'',stopRequested:false,pauseRequested:false,resumeRequested:false,
              lastCompletionKey:'',stoppedReconciliation:null};
            await event('resumed',record,tabId,{observedStoppedResume:true});await save(record);return {record};
          }
          if(old.phase==='handoff'&&old.preHandoffPhase==='paused') {
            if(now()>=old.deadlineAt)throw Error('Временной лимит Goal исчерпан');
            const record={...old,preHandoffPhase:'waiting',pauseRequested:false,reason:''};
            await event('resumed',record,tabId);
            await save(record);
            return {record};
          }
          const recoveryBlocked=old.phase==='blocked'&&!old.operation&&
            ['Восстановление запроса завершилось ошибкой','Модель ответила точным маркером GOAL_BLOCKED'].includes(old.reason);
          if((old.phase!=='paused'&&!recoveryBlocked)||old.operation)
            throw Error('Нельзя безопасно возобновить неподтверждённую отправку. Остановите цель и разберите журнал');
          if(now()>=old.deadlineAt)throw Error('Временной лимит Goal исчерпан');
          // A blocked Goal may have a newer manual turn even when the editor
          // is already idle. Queue every unverified resume so the worker can
          // bind that turn before granting a continuation.
          if(recoveryBlocked&&(!verifiedResumeRecord||old.reason!=='Модель ответила точным маркером GOAL_BLOCKED'||
              old.resumeRequested!==true||JSON.stringify(view(old))!==JSON.stringify(verifiedResumeRecord))) {
            const record={...old,resumeRequested:true};
            await event('resume_queued',record,tabId);await save(record);
            return {record,queued:true};
          }
          if(old.manualOverride||recoveryBlocked) {
            // An explicit Resume after a real manual intervention is a fresh
            // user authorization, but the current chat must be idle first.
            if(!readinessRecord||JSON.stringify(old)!==JSON.stringify(readinessRecord))throw Error('Цель изменилась во время проверки готовности');
            const ready=resumeReadiness;
            if(!ready?.ok)throw Error(ready?.reason||'Не удалось проверить состояние чата');
            if(ready.idle!==true) {
              if(!recoveryBlocked)throw Error(ready.reason||'Дождитесь завершения ручного ответа');
              const record={...old,resumeRequested:true,reason:old.reason};
              await event('resume_queued',record,tabId);await save(record);
              return {record,queued:true};
            }
          }
          let record={...old,phase:'waiting',pauseRequested:false,manualOverride:false,resumeRequested:false,reason:''};
          if(old.taskWait) {
            record={...record,pendingSendKind:null,pendingCompletion:null,reason:'Waiting · '+old.taskWait.minutes+' min'};
            await event('resumed',record,tabId);await save(record);return {record};
          }
          const pendingKind=old.manualPending?null:old.pendingSendKind||
            (old.pendingCompletion||old.manualOverride||recoveryBlocked?'continuation':null);
          if(pendingKind) {
            record={...record,pendingSendKind:null,pendingCompletion:null};
            record=pendingKind==='continuation'&&record.continuations>=record.maxContinuations
              ?{...record,phase:'stopped',reason:'Лимит продолжений исчерпан'}
              :{...record,phase:'preparing',operation:operation(record,pendingKind,tabId,now())};
          }
          await event('resumed',record,tabId);
          await save(record);
          return {record,dispatch:record.phase==='preparing'};
        }
        throw Error('Неизвестное действие Goal');
      });
      if(outcome.dispatch)await deliver(outcome.record);
      return {ok:true,record:view(await getRaw(target))};
    }
    // DOM fallback indices can change after the native conversation is fetched.
    // The worker supplies a journal/native proof for the already confirmed send.
    async function rebindPrompt({url,tabId,id,oldPromptKey,promptKey,userId,operationId}) {
      return serialize(async()=>{
        const record=await read(url),prefix=canonical(url)&&new URL(url).pathname+'|';
        if(!record||record.id!==id||record.phase!=='waiting'||record.operation||record.manualPending||
            record.pauseRequested||record.stopRequested||now()>=record.deadlineAt||
            record.expectedPromptKey!==oldPromptKey||record.lastCompletionKey?.startsWith(oldPromptKey+'|')||
            !prefix||!oldPromptKey?.startsWith(prefix)||!promptKey?.startsWith(prefix)||oldPromptKey===promptKey||
            !userId||!operationId||record.confirmedPromptBinding?.operationId===operationId&&
            record.confirmedPromptBinding.userId!==userId)return {ok:false};
        const next={...record,expectedPromptKey:promptKey,confirmedPromptBinding:{operationId,userId}};
        await event('prompt_rebound',next,tabId,{oldPromptKey,promptKey,userId,confirmedOperationId:operationId});
        await save(next);return {ok:true};
      });
    }
    async function retryPreparation({url,tabId,id,operationId,noGrantVerified=false,proofStillCurrent}) {
      const outcome=await serialize(async()=>{
        const record=await read(url),op=record?.operation;
        if(!proofCurrent(proofStillCurrent)||record?.id!==id||record.phase!=='blocked'||op?.id!==operationId||op.tabId!==tabId||op.waitId||
            !(op.status==='reserved'||op.status==='intent'&&noGrantVerified===true)||record.pauseRequested||record.stopRequested||record.manualOverride||
            record.manualPending||now()>=record.deadlineAt)return {ok:false};
        const guarded=proofStillCurrent!==undefined;
        const next={...record,phase:'preparing',reason:'',operation:{...op,id:uuid(),status:'reserved',createdAt:now(),
          ...(guarded?{recoveryProofRequired:true}:{})}};
        if(guarded) {
          for(const [id,entry] of recoveryProofs)if(entry.url===record.url)recoveryProofs.delete(id);
          recoveryProofs.set(next.operation.id,{url:record.url,proof:proofStillCurrent});
        }
        try {
          await event('preparation_retried',next,tabId,{previousOperationId:op.id});
          if(!proofCurrent(proofStillCurrent)){recoveryProofs.delete(next.operation.id);return {ok:false};}
          await save(next);
          if(!proofCurrent(proofStillCurrent)){await parkRecovery(next);return {ok:false};}
        }catch(error){recoveryProofs.delete(next.operation.id);throw error;}
        return {ok:true,record:next};
      });
      return {ok:outcome.ok?await deliver(outcome.record):false};
    }
    async function matureTaskWait({url,tabId,id,waitId,expectedRecord,proofStillCurrent}) {
      const result=await serialize(async()=>{
        const old=await read(url),wait=old?.taskWait;
        if(typeof proofStillCurrent!=='function'||!proofCurrent(proofStillCurrent)||old?.id!==id||wait?.id!==waitId||
            JSON.stringify(view(old))!==JSON.stringify(expectedRecord)||old.phase!=='waiting'||old.operation||
            old.pauseRequested||old.stopRequested||old.manualPending||old.manualOverride||wait.tabId!==tabId||
            now()<wait.dueAt||now()>=old.deadlineAt||old.continuations>=old.maxContinuations)return null;
        const next={...old,phase:'preparing',reason:'',taskWaitResumeAt:now(),pendingCompletion:null};
        next.operation={...operation(next,'continuation',tabId,now()),waitId,recoveryProofRequired:true,queuedResumeFence:old.queuedResumeFence};
        await event('wait_elapsed',next,tabId,{waitId},{goalCAS:{url:old.url,expected:old,next,fence:old.queuedResumeFence}});
        recoveryProofs.set(next.operation.id,{url:old.url,proof:proofStillCurrent});
        return next;
      });
      return {ok:!!result&&await deliver(result)};
    }
    async function reproveTaskWait({url,tabId,id,operationId,waitId,expectedRecord,proofStillCurrent,noGrantVerified=false}) {
      const result=await serialize(async()=>{
        const old=await read(url);
        if(typeof proofStillCurrent!=='function'||!proofCurrent(proofStillCurrent)||old?.id!==id||!['preparing','blocked'].includes(old.phase)||old.phase==='blocked'&&noGrantVerified!==true||
            old.operation?.id!==operationId||old.operation.status!=='reserved'||old.operation.waitId!==waitId||
            old.taskWait?.id!==waitId||old.operation.tabId!==tabId||JSON.stringify(view(old))!==JSON.stringify(expectedRecord)||
            old.pauseRequested||old.stopRequested||old.manualPending||now()>=old.deadlineAt)return null;
        const next=old.phase==='blocked'?{...old,phase:'preparing',reason:''}:old;
        if(next!==old)await save(next);
        recoveryProofs.set(operationId,{url:old.url,proof:proofStillCurrent});return next;
      });
      return {ok:!!result&&await deliver(result)};
    }
    async function check({url,tabId,id,operationId,phase='preparing'}) {
      return serialize(async()=>{
        const record=await read(url);
        return {ok:canSend(record,tabId,id,operationId,phase)};
      });
    }
    async function intent({url,tabId,id,operationId,text,baselineKey}) {
      return serialize(async()=>{
        const record=await read(url);
        if(!canSend(record,tabId,id,operationId,'preparing')||record.operation.text!==text)
          throw Error('Нет разрешённой подготовки Goal');
        if(now()>=record.deadlineAt)throw Error('Время Goal истекло');
        // Persist before journal grant: a crash cannot reset the claim to pending.
        const next={...record,phase:'sending',
          operation:{...record.operation,status:'intent',baselineKey:typeof baselineKey==='string'?baselineKey:''}};
        await save(next);
        if(!operationProofCurrent(next))throw Error('Изменилось подтверждение восстановления Goal');
        await appendJournal({kind:'goal.send_intent',sourceUrl:record.url,operationId,
          goalId:id,text,promptKey:baselineKey||'',...(record.operation.queuedResumeFence?{queuedResumeFence:record.operation.queuedResumeFence}:{})},{id:tabId,url:record.url});
        if(!operationProofCurrent(next))throw Error('Изменилось подтверждение восстановления Goal');
        return {ok:true};
      });
    }
    async function authorize({url,tabId,id,operationId,text}) {
      return serialize(async()=>{
        const record=await read(url);
        if(!canSend(record,tabId,id,operationId,'sending')||record.operation.text!==text)
          throw Error('Goal отправка более не разрешена');
        return {ok:true};
      });
    }
    // A confirmed wait send consumes the old answer's request fence, not a
    // later manually bound request. Keep that fence until exact confirmation.
    function confirmedWaitFields(record,op) {
      if(!op.waitId)return {};
      const current=record.queuedResumeFence,spent=op.queuedResumeFence;
      const same=Boolean(current&&spent&&['requestId','startedAt','requestSequence','userId'].every(key=>current[key]===spent[key]));
      return {taskWait:null,taskWaitResumeAt:null,...(same?{queuedResumeFence:null}:{})};
    }
    async function report({url,tabId,id,operationId,status,reason='',newPromptKey='',nativeConfirmed=false,nativeWaitAckRecord=null,nativeWaitAckCheckpoint=null,proofStillCurrent=null}) {
      const result=await serialize(async()=>{
        const record=await read(url);
        if(['clicked','confirmed'].includes(status)&&operationId&&record?.id===id&&record.lastConfirmedOperation?.id===operationId&&
            record.lastConfirmedOperation.tabId===tabId)return {ok:true,alreadyConfirmed:true};
        if(!record||record.id!==id||record.operation?.id!==operationId||
            record.operation.tabId!==tabId)return {ok:false,reason:'Операция Goal изменена'};
        if(nativeWaitAckRecord!==null&&(JSON.stringify(record)!==JSON.stringify(nativeWaitAckRecord)||
            typeof proofStillCurrent!=='function'||!proofCurrent(proofStillCurrent)))return {ok:false};
        if(nativeWaitAckRecord!==null&&JSON.stringify((await storage.get('chatgpt-completion-checkpoint:'+tabId))['chatgpt-completion-checkpoint:'+tabId])!==JSON.stringify(nativeWaitAckCheckpoint))return {ok:false};
        if(status==='clicked') {
          if(!['sending','clicked'].includes(record.phase))return {ok:false};
          const next={...record,phase:'clicked',operation:{...record.operation,status:'clicked'}};
          await event('clicked',next,tabId);
          await save(next);
          return {ok:true,record:view(next)};
        }
        if(status==='confirmed') {
          if(!['sending','clicked'].includes(record.phase)&&!(record.phase==='blocked'&&nativeConfirmed===true&&
              ['intent','clicked'].includes(record.operation.status)))return {ok:false};
          const expectedPrefix=new URL(record.url).pathname+'|';
          if(typeof newPromptKey!=='string'||!newPromptKey.startsWith(expectedPrefix)||
              newPromptKey===record.operation.baselineKey)
            throw Error('Не подтверждено новое пользовательское сообщение Goal');
          const stop=record.stopRequested,pause=record.pauseRequested;
          const manual=record.manualSupplementBinding;
          const newerManual=manual&&manual.startedAt>record.operation.createdAt;
          const expected=newerManual?manual.promptKey:newPromptKey;
          const early=newerManual?record.earlyCompletion:buffered(record,'earlyCompletions','earlyCompletion')
            .find(item=>item.promptKey===newPromptKey)||null;
          const next={...record,phase:stop?'stopped':pause?'paused':'waiting',resumeRequested:false,
            reason:stop?'Остановлено пользователем':pause?'Приостановлено пользователем':'',
            expectedPromptKey:expected,confirmedPromptBinding:null,handoffPending:false,operation:null,
            lastConfirmedOperation:{id:operationId,tabId},...confirmedWaitFields(record,record.operation),
            earlyCompletion:stop?null:early,earlyCompletions:[],
            continuations:record.continuations+(record.operation.kind==='continuation'?1:0)};
          if(nativeWaitAckRecord!==null&&!proofCurrent(proofStillCurrent))return {ok:false};
          await event('confirmed',next,tabId,{operationId,promptKey:newPromptKey});
          await save(next);
          return {ok:true,record:view(next),replay:early&&!stop?early:null};
        }
        if(status==='blocked') {
          if(!['preparing','sending','clicked','paused'].includes(record.phase))return {ok:false};
          const next={...record,phase:'blocked',reason:String(reason||'Исход отправки неизвестен').slice(0,500)};
          await event('blocked',next,tabId,{operationId,reason:next.reason});
          await save(next);
          return {ok:true,record:view(next)};
        }
        return {ok:false,reason:'Неподдерживаемый результат Goal'};
      });
      // A fast answer may finish before the asynchronous send-ack arrives. Keep
      // the response durably bound to the operation, then process after the
      // confirmed new user turn. Recovery can replay the same record safely.
      if(result.replay)await completion(result.replay);
      return {ok:result.ok,record:result.replay?await get(url):result.record,reason:result.reason,
        ...(result.alreadyConfirmed?{alreadyConfirmed:true}:{})};
    }
    // Observation-only recovery: consume an already accepted click, including
    // sent manual follow-ups. This method never dispatches or changes limits.
    async function recoverAcknowledgement({url,tabId,expectedRecord,operationId,promptKey,userId,supplements=[],nativeVerified,latest,proofStillCurrent}) {
      const target=requireUrl(url);requireTab(tabId);
      return serialize(async()=>{
        const old=await read(target),op=old?.operation,prefix=new URL(target).pathname+'|';
        if(!proofCurrent(proofStillCurrent)||nativeVerified!==true||JSON.stringify(old)!==JSON.stringify(expectedRecord)||!['blocked','stopped'].includes(old?.phase)||
            op?.id!==operationId||!['intent','clicked'].includes(op.status)||old.pauseRequested||old.stopRequested||
            old.manualOverride||old.manualPending||old.manualStartedAt>op.createdAt||
            typeof userId!=='string'||!userId||typeof promptKey!=='string'||!promptKey.startsWith(prefix)||
            promptKey===op.baselineKey||!Array.isArray(supplements))return {ok:false};
        let previous=op.createdAt;
        const ids=new Set([userId]),requests=new Set();
        for(const item of supplements) {
          if(!item||typeof item.userId!=='string'||!item.userId||ids.has(item.userId)||
              typeof item.requestId!=='string'||!item.requestId||requests.has(item.requestId)||
              !Number.isFinite(item.startedAt)||item.startedAt<=previous||
              !Number.isFinite(item.userSentAtMs)||Math.abs(item.userSentAtMs-item.startedAt)>10000||
              typeof item.text!=='string'||!item.text.trim()||item.text.length>10000||
              typeof item.promptKey!=='string'||!item.promptKey.startsWith(prefix)||item.promptKey===promptKey||
              (old.supplements||[]).some(s=>s.userId===item.userId||s.requestId===item.requestId))return {ok:false};
          previous=item.startedAt;ids.add(item.userId);requests.add(item.requestId);
        }
        const last=supplements.at(-1),expired=now()>=old.deadlineAt,stopped=old.phase==='stopped';
        const next={...old,phase:expired||stopped?'stopped':'waiting',reason:expired?'Время Goal истекло':stopped?'Остановлено пользователем':'',operation:null,resumeRequested:false,
          ...(stopped?{stoppedReconciliation:{operationId,promptKey:last?.promptKey||promptKey,userId:last?.userId||userId,...(latest?{userText:latest.userText,userSentAtMs:latest.userSentAtMs}:{})}}:{}),
          lastConfirmedOperation:{id:operationId,tabId:op.tabId},...confirmedWaitFields(old,op),
          expectedPromptKey:last?.promptKey||promptKey,confirmedPromptBinding:last?null:{operationId,userId},
          continuations:old.continuations+(op.kind==='continuation'?1:0),
          supplements:[...(old.supplements||[]),...supplements],
          ...(last?{manualStartedAt:last.startedAt,manualSupplementBinding:last}:{}),
          handoffPending:false,earlyCompletion:null,earlyCompletions:[],pendingCompletion:null};
        // Reuse the ordinary confirmed event on the original owner: this also
        // retires its consumed journal grant after a tab ID changes.
        await event('confirmed',next,op.tabId,{operationId,promptKey,userId,observedTabId:tabId,recovered:true});
        if(!proofCurrent(proofStillCurrent))return {ok:false};
        await event('acknowledgement_recovered',next,tabId,{operationId,ownerTabId:op.tabId,promptKey,userId,
          recoveredSupplements:supplements.map(s=>({requestId:s.requestId,userId:s.userId,promptKey:s.promptKey}))});
        if(!proofCurrent(proofStillCurrent))return {ok:false};
        await save(next);return {ok:proofCurrent(proofStillCurrent),record:view(next)};
      });
    }
    // Clear a positively unspent stopped operation without granting a retry.
    async function clearStoppedPreparation({url,tabId,expectedRecord,operationId,supplements=[],latest,nativeVerified,noGrantVerified,ownerClosedVerified=false,proofStillCurrent}) {
      const target=requireUrl(url);requireTab(tabId);
      return serialize(async()=>{
        const old=await read(target),op=old?.operation,prefix=new URL(target).pathname+'|';
        if(!proofCurrent(proofStillCurrent)||nativeVerified!==true||noGrantVerified!==true||JSON.stringify(old)!==JSON.stringify(expectedRecord)||
            !(old?.phase==='stopped'||old?.phase==='blocked'&&old.resumeRequested===true)||op?.id!==operationId||!['intent','reserved'].includes(op.status)||
            old.stopRequested||old.pauseRequested||old.manualPending||(old.manualPendingQueue||[]).length||old.manualOverride||
            !latest?.userId||typeof latest.userText!=='string'||!latest.userText.trim()||latest.userText.length>10000||
            !Number.isFinite(latest.userSentAtMs)||!latest.promptKey?.startsWith(prefix)||!Array.isArray(supplements)||supplements.length>100)return {ok:false};
        if(op.tabId!==tabId){if(ownerClosedVerified!==true||typeof tabs.query!=='function')return {ok:false};const open=await tabs.query({});if(!Array.isArray(open)||open.some(t=>t.id===op.tabId))return {ok:false};}
        let at=old.manualStartedAt||old.startedAt||0;
        const ids=new Set((old.supplements||[]).map(x=>x.userId)),requests=new Set((old.supplements||[]).map(x=>x.requestId));
        for(const item of supplements) {
          if(!item?.userId||ids.has(item.userId)||!item.requestId||requests.has(item.requestId)||
              !Number.isFinite(item.startedAt)||item.startedAt<=at||!Number.isFinite(item.userSentAtMs)||
              Math.abs(item.userSentAtMs-item.startedAt)>10000||typeof item.userText!=='string'||!item.userText.trim()||
              item.userText.length>10000||!item.promptKey?.startsWith(prefix))return {ok:false};
          at=item.startedAt;ids.add(item.userId);requests.add(item.requestId);
        }
        const last=supplements.at(-1);
        if(!proofCurrent(proofStillCurrent)||(last?last.userId!==latest.userId||last.promptKey!==latest.promptKey:latest.promptKey!==old.expectedPromptKey))return {ok:false};
        const next={...old,phase:'stopped',operation:null,pendingSendKind:null,resumeRequested:false,reason:'Остановлено пользователем',
          stoppedReconciliation:{operationId,promptKey:latest.promptKey,userId:latest.userId,userText:latest.userText,userSentAtMs:latest.userSentAtMs},
          supplements:[...(old.supplements||[]),...supplements.map(x=>({...x,text:x.userText,eventAt:x.startedAt}))],
          expectedPromptKey:latest.promptKey,...(last?{manualStartedAt:last.startedAt,manualSupplementBinding:last}:{})};
        await event('stopped_preparation_cleared',next,tabId,{operationId,noGrantVerified:true});
        if(!proofCurrent(proofStillCurrent))return {ok:false};
        await save(next);
        return {ok:proofCurrent(proofStillCurrent),record:view(next)};
      });
    }
    async function completion({url,tabId,completionKey,promptKey,response,nativeVerified,rawExact,userId,nativeMarkerPending=false,verifiedQueuedResumeFence=null,handoffBinding=null,proofStillCurrent=null,taskWaitEvidence=null,nativeTaskWaitRecord=null}) {
      const target=canonical(url);
      if(nativeVerified!==true||!target||typeof completionKey!=='string'||!completionKey||typeof promptKey!=='string'||
          !completionKey.startsWith(promptKey+'|')||typeof response!=='string')return {ok:false};
      const result=await serialize(async()=>{
        if(proofStillCurrent!==null&&!proofCurrent(proofStillCurrent))return {ok:false};
        const record=await read(target);
        if(!record||record.lastCompletionKey===completionKey)return {ok:false};
        if(nativeTaskWaitRecord!==null&&(JSON.stringify(view(record))!==JSON.stringify(nativeTaskWaitRecord)||
            !['waiting','paused'].includes(record.phase)||record.operation||record.manualPending||record.handoffPending||
            record.manualOverride||record.stopRequested||record.expectedPromptKey!==promptKey))return {ok:false};
        const deferred=record.handoffPending&&record.handoffEarlyCompletionDeferred;
        if(deferred&&(nativeVerified!==true||record.handoffTabId!==tabId||userId!==record.handoffAcceptedUserId||
            typeof handoffBinding?.id!=='string'||!handoffBinding.id||handoffBinding.id!==record.handoffId||
            typeof handoffBinding.acceptedUserId!=='string'||!handoffBinding.acceptedUserId||
            handoffBinding.acceptedUserId!==record.handoffAcceptedUserId||typeof proofStillCurrent!=='function'||
            !proofCurrent(proofStillCurrent)))return {ok:false};
        // A queued manual timeline must be adopted before its CAS may change a deferred handoff.
        if(deferred&&record.queuedResumeFence)return {ok:false};
        if(record.queuedResumeFence&&JSON.stringify(record.queuedResumeFence)!==JSON.stringify(verifiedQueuedResumeFence))return {ok:false};
        if(record?.manualPending) {
          const pending=record.manualPending;
          if(nativeVerified!==true||pending.tabId!==tabId||promptKey===pending.baselineKey||!promptKey.startsWith(new URL(target).pathname+'|')||!userId)return {ok:false};
          const saved=buffered(record,'manualEarlyCompletions','manualEarlyCompletion');
          const previous=saved.find(item=>item.completionKey===completionKey);
          if(previous&&!previous.nativeMarkerPending)return {ok:false};
          const next={...record,manualEarlyCompletion:null,manualEarlyCompletions:[...saved.filter(item=>item.completionKey!==completionKey),{url:target,tabId,completionKey,promptKey,response,nativeVerified,rawExact,userId,nativeMarkerPending,taskWaitEvidence}].slice(-6)};
          await event('manual_completion_staged',next,tabId,{completionKey,promptKey});
          if(deferred&&!proofCurrent(proofStillCurrent))return {ok:false};
          await save(next);return {ok:true,staged:true};
        }
        if(['sending','clicked'].includes(record.phase)&&record.operation?.tabId===tabId&&
            record.operation.status!=='reserved'&&nativeVerified===true&&
            promptKey!==record.operation.baselineKey&&
            promptKey.startsWith(new URL(target).pathname+'|')&&typeof userId==='string'&&userId) {
          const saved=buffered(record,'earlyCompletions','earlyCompletion');
          const previous=saved.find(item=>item.completionKey===completionKey);
          if(previous&&!previous.nativeMarkerPending)return {ok:false};
          const next={...record,earlyCompletion:null,
            earlyCompletions:[...saved.filter(item=>item.completionKey!==completionKey),{url:target,tabId,completionKey,promptKey,response,
              nativeVerified,rawExact,userId,nativeMarkerPending,taskWaitEvidence}].slice(-6)};
          await event('completion_staged',next,tabId,{completionKey,promptKey});
          if(deferred&&!proofCurrent(proofStillCurrent))return {ok:false};
          await save(next);
          return {ok:true,staged:true};
        }
        if(!['waiting','paused'].includes(record.phase)||record.operation||
            (!record.handoffPending&&record.expectedPromptKey!==promptKey)||
            (record.handoffPending&&(!record.handoffAcceptedUserId||userId!==record.handoffAcceptedUserId)))
          return {ok:false};
        if(nativeMarkerPending===true&&nativeVerified===true&&rawExact!==true&&!record.stopRequested&&
            now()<record.deadlineAt) {
          const markerPending={url:target,tabId,completionKey,promptKey,userId:userId||null,observedAt:now()};
          const previous=record.markerPending;
          if(!previous||previous.completionKey!==completionKey||previous.promptKey!==promptKey) {
            await event('marker_pending',record,tabId,{completionKey,promptKey,userId:userId||null});
            if(deferred&&!proofCurrent(proofStillCurrent))return {ok:false};
            await save({...record,markerPending});
          }
          return {ok:false,pendingMarker:true};
        }
        let outcome=policy.decision(record,response,rawExact,nativeVerified,now());
        if(record.taskWait&&outcome==='continue')return {ok:false,pendingWait:true};
        const requested=policy.taskWaitMinutes(response),evidence=taskWaitEvidence;
        if(outcome==='continue'&&(requested!==null||evidence)) {
          if(!evidence||!Number.isInteger(evidence.minutes)||evidence.minutes<1||evidence.minutes>1440||
              requested!==null&&evidence.minutes!==requested||evidence.completionKey!==completionKey||evidence.promptKey!==promptKey||
              evidence.userId!==userId||evidence.tabId!==tabId||!/^[a-f0-9]{64}$/.test(evidence.replyDigest||'')||
              evidence.fence?.userId!==userId||!Number.isSafeInteger(evidence.fence.requestSequence))return {ok:false,pendingWait:true};
          outcome='wait';
        }
        const completedAt=now();
        let next={...record,...(outcome!=='wait'?{taskWait:null,taskWaitResumeAt:null}:{}),queuedResumeFence:null,markerPending:null,lastCompletionKey:completionKey,expectedPromptKey:promptKey,
          handoffPending:false,handoffEarlyCompletionDeferred:false,earlyCompletion:null,earlyCompletions:[]};
        if(outcome==='wait')next={...next,phase:record.phase==='paused'?'paused':'waiting',operation:null,pendingCompletion:null,
          queuedResumeFence:evidence.fence,taskWait:{id:completionKey,completionKey,promptKey,userId,assistantKey:evidence.assistantKey,
            replyDigest:evidence.replyDigest,minutes:evidence.minutes,startedAt:completedAt,dueAt:completedAt+evidence.minutes*60000,tabId,
            ...(evidence.nativeOnly===true?{nativeOnly:true,nativeAssistantId:evidence.assistantId,nativeUserSentAtMs:evidence.nativeUserSentAtMs}:{})},
          reason:record.phase==='paused'?record.reason:'Waiting · '+evidence.minutes+' min'};
        else if(outcome==='blocked')next={...next,phase:'blocked',reason:'Модель ответила точным маркером GOAL_BLOCKED',pendingCompletion:null};
        else if(outcome==='complete')next={...next,phase:'completed',reason:'Модель ответила точным маркером GOAL_COMPLETE'};
        else if(outcome==='budget'||outcome==='deadline')
          next={...next,phase:'stopped',reason:outcome==='budget'?'Лимит продолжений исчерпан':'Время Goal истекло'};
        else if(record.phase==='paused')next={...next,pendingCompletion:{key:completionKey,promptKey},reason:'Ожидает возобновления'};
        else next={...next,phase:'preparing',operation:operation(record,'continuation',tabId,now()),pendingCompletion:null,reason:''};
        if(deferred&&next.operation)next={...next,operation:{...next.operation,recoveryProofRequired:true}};
        if(record.queuedResumeFence&&next.operation)next={...next,operation:{...next.operation,queuedResumeFence:record.queuedResumeFence}};
        const details={completionKey,promptKey,nativeVerified:nativeVerified===true,exactMarker:outcome==='complete',blockedMarker:outcome==='blocked'};
        if(record.queuedResumeFence||outcome==='wait') {
          try {
            await event(outcome==='continue'?'answer_continue':'answer_'+outcome,next,tabId,details,
              {goalCAS:{url:target,expected:record,next,fence:record.queuedResumeFence||evidence.fence,waitAcceptance:outcome==='wait'}});
          } catch(error) {
            if(error?.code==='GOAL_FENCE_CHANGED')return {ok:false};
            throw error;
          }
        } else {
          await event(outcome==='continue'?'answer_continue':'answer_'+outcome,next,tabId,details);
          if(deferred&&!proofCurrent(proofStillCurrent))return {ok:false};
          await save(next);
        }
        if(deferred&&next.operation)recoveryProofs.set(next.operation.id,{url:target,proof:proofStillCurrent});
        return {ok:true,record:next,dispatch:next.phase==='preparing'};
      });
      if(result.dispatch)await deliver(result.record);
      return {ok:result.ok,...(result.pendingMarker?{pendingMarker:true}:{}),...(result.pendingWait?{pendingWait:true}:{}),record:view(await getRaw(target))};
    }
    function pendingManuals(record) {
      return Array.isArray(record?.manualPendingQueue)?record.manualPendingQueue:
        record?.manualPending?[record.manualPending]:[];
    }
    // Adopt only an already sent, fully witnessed manual timeline. This never
    // dispatches; its latest request fence protects the next completion/grant.
    async function adoptObservedManuals({url,tabId,expectedRecord,supplements,latest,nativeVerified,noGrantVerified,proofStillCurrent,queuedResumeFence,handoffBinding}) {
      const target=requireUrl(url);requireTab(tabId);
      return serialize(async()=>{
        const old=await read(target),op=old?.operation,prefix=new URL(target).pathname+'|';
        const acceptedHandoff=old?.handoffPending===true&&typeof handoffBinding?.id==='string'&&handoffBinding.id&&
          handoffBinding.id===old.handoffId&&typeof handoffBinding.acceptedUserId==='string'&&handoffBinding.acceptedUserId&&
          handoffBinding.acceptedUserId===old.handoffAcceptedUserId&&old.handoffTabId===tabId;
        const unspent=old?.phase==='blocked'&&op?.status==='reserved'&&noGrantVerified===true;
        if(typeof proofStillCurrent!=='function'||!proofCurrent(proofStillCurrent)||nativeVerified!==true||
            JSON.stringify(old)!==JSON.stringify(expectedRecord)||!(old?.phase==='waiting'&&!op||unspent)||
            old.pauseRequested||old.stopRequested||old.manualOverride||old.manualPending||(old.manualPendingQueue||[]).length||old.handoffPending&&!acceptedHandoff||
            now()>=old.deadlineAt||!Array.isArray(supplements)||!supplements.length||supplements.length>100)return {ok:false};
        let previous=old.manualStartedAt||old.startedAt;
        const ids=new Set((old.supplements||[]).map(item=>item.userId)),requests=new Set((old.supplements||[]).map(item=>item.requestId));
        if(old.manualStart?.userId)ids.add(old.manualStart.userId);
        if(old.manualStart?.requestId)requests.add(old.manualStart.requestId);
        for(const item of supplements) {
          if(!item||typeof item.userId!=='string'||!item.userId||ids.has(item.userId)||
              typeof item.requestId!=='string'||!item.requestId||requests.has(item.requestId)||
              !Number.isInteger(item.tabId)||item.tabId<0||!Number.isFinite(item.startedAt)||item.startedAt<=previous||
              !Number.isFinite(item.userSentAtMs)||Math.abs(item.startedAt-item.userSentAtMs)>10000||
              typeof item.userText!=='string'||!item.userText.trim()||item.userText.length>10000||
              item.text!==undefined&&item.text!==item.userText||!item.promptKey?.startsWith(prefix))return {ok:false};
          previous=item.startedAt;ids.add(item.userId);requests.add(item.requestId);
        }
        const last=supplements.at(-1),fence=queuedResumeFence;
        if(!latest||latest.userId!==last.userId||latest.promptKey!==last.promptKey||latest.userText!==last.userText||
            latest.userSentAtMs!==last.userSentAtMs||!fence||fence.requestId!==last.requestId||
            fence.startedAt!==last.startedAt||fence.userId!==last.userId||!Number.isSafeInteger(fence.requestSequence)||fence.requestSequence<1)return {ok:false};
        const next={...old,phase:'waiting',reason:'',operation:null,taskWait:null,taskWaitResumeAt:null,manualStartedAt:last.startedAt,
          supplements:[...(old.supplements||[]),...supplements.map(item=>({...item,text:item.userText,eventAt:item.startedAt}))],
          manualSupplementBinding:last,expectedPromptKey:last.promptKey,handoffPending:false,handoffEarlyCompletionDeferred:false,manualPending:null,manualPendingQueue:[],
          queuedResumeFence:{requestSequence:fence.requestSequence,requestId:fence.requestId,startedAt:fence.startedAt,userId:fence.userId},
          resumeRequested:false,markerPending:null,pendingCompletion:null,pendingSendKind:null,
          earlyCompletion:null,earlyCompletions:[]};
        await event('manual_timeline_observed',next,tabId,{retiredOperationId:op?.id||null,
          requestId:last.requestId,startedAt:last.startedAt,promptKey:last.promptKey,userId:last.userId});
        if(!proofCurrent(proofStillCurrent))return {ok:false};
        await save(next);return {ok:proofCurrent(proofStillCurrent),record:view(next)};
      });
    }
    async function manual({url,tabId,startedAt,requestId,eventAt,text,baselineKey,linkTargets,observedRecord,submittedUserId,proofStillCurrent}) {
      const target=canonical(url);
      if(!target)return {ok:false};
      return serialize(async()=>{
        const record=await read(target);
        if(!proofCurrent(proofStillCurrent))return {ok:false};
        if(observedRecord!==undefined&&(!record||record.id!==observedRecord.id||record.goal!==observedRecord.goal||
            !['waiting','paused','recovering'].includes(record?.phase)||record.operation||record.manualOverride||
            record.stopRequested||record.pauseRequested||record.handoffPending||now()>=record.deadlineAt||
            typeof submittedUserId!=='string'||!submittedUserId))return {ok:false};
        if(record&&Number.isFinite(startedAt)&&Math.max(record.startedAt||0,record.manualStartedAt||0)>startedAt)return {ok:false};
        if(record&&Number.isFinite(startedAt)&&record.manualStart?.startedAt===startedAt)return {ok:false};
        const retryBlocked=record?.phase==='blocked'&&!record.operation&&!record.stopRequested&&!record.pauseRequested&&
          !record.manualOverride&&(record.reason==='Восстановление запроса завершилось ошибкой'||
            record.resumeRequested===true&&record.reason==='Модель ответила точным маркером GOAL_BLOCKED');
        if(!record||!['preparing','sending','clicked','waiting','recovering','paused'].includes(record.phase)&&!retryBlocked)return {ok:false};
        // A queued blocked Goal must first reconcile the entire witnessed
        // manual timeline. Staging only this request could skip an earlier
        // already-sent follow-up and accidentally release the Goal.
        if(record.phase==='blocked'&&record.resumeRequested===true&&
            record.reason==='Модель ответила точным маркером GOAL_BLOCKED')return {ok:false,pending:true};
        const supplement=typeof requestId==='string'&&requestId&&Number.isFinite(startedAt)&&Number.isFinite(eventAt)&&
          startedAt>=eventAt&&startedAt-eventAt<=10000&&typeof text==='string'&&text.trim()&&text.length<=10000&&
          typeof baselineKey==='string'&&(!baselineKey||baselineKey.startsWith(new URL(target).pathname+'|'))&&
          (linkTargets===undefined||Array.isArray(linkTargets)&&linkTargets.length<=32&&
            linkTargets.every(x=>typeof x==='string'&&/^https?:\/\//.test(x)&&x.length<=2048));
        if(supplement) {
          const prior=pendingManuals(record).find(item=>item.requestId===requestId)||record.manualSupplementBinding;
          if(prior?.requestId===requestId) {
            if(prior.startedAt!==startedAt||prior.text!==text||prior.eventAt!==eventAt||prior.baselineKey!==baselineKey||
                JSON.stringify(prior.linkTargets??null)!==JSON.stringify(linkTargets??null))
              throw Error('Ручное дополнение уже связано с другим текстом');
            return {ok:true,record:view(record)};
          }
          if(startedAt<=(record.manualStartedAt||0))return {ok:false};
          const inFlight=['sending','clicked'].includes(record.phase),paused=record.phase==='paused'||record.pauseRequested;
          const pending=[...pendingManuals(record),{tabId,requestId,startedAt,eventAt,text,baselineKey,
            ...(submittedUserId?{submittedUserId}:{}),
            ...(linkTargets!==undefined?{linkTargets}: {})}];
          const next={...record,phase:inFlight?record.phase:paused?'paused':'waiting',taskWait:null,taskWaitResumeAt:null,manualStartedAt:startedAt,resumeRequested:false,queuedResumeFence:null,
            manualPending:pending[0],manualPendingQueue:pending,manualOverride:false,markerPending:null,
            pendingCompletion:null,pendingSendKind:null,earlyCompletion:null,earlyCompletions:[],
            ...(!inFlight?{operation:null}:{}),reason:'Подтверждается отправленное дополнение к цели'};
          await event('manual_supplement_pending',next,tabId,{requestId,startedAt,eventAt,text,baselineKey});
          if(!proofCurrent(proofStillCurrent))return {ok:false};
          await save(next);return {ok:proofCurrent(proofStillCurrent),record:view(next)};
        }
        if(retryBlocked)return {ok:false};
        // Explicit manual Stop remains a pause. Missing/invalid sent-text proof
        // cannot silently change an objective or authorize another send.
        const inFlight=['sending','clicked'].includes(record.phase),reserved=record.phase==='preparing'&&record.operation?.status==='reserved';
        // A native Stop may race the send ACK. Retain the manual intervention
        // through that ACK so explicit Resume checks idle and continues the
        // interrupted answer; the in-flight operation remains untouched.
        const next={...record,phase:inFlight?record.phase:'paused',pauseRequested:inFlight,manualOverride:true,
          ...(Number.isFinite(startedAt)&&startedAt>0?{manualStartedAt:Math.max(record.manualStartedAt||0,startedAt)}:{}),
          ...(reserved?{pendingSendKind:record.operation.kind,operation:null}:{}),
          reason:inFlight?'Ожидается исход отправки; ручное действие имеет приоритет':'Пауза: ручная отправка пользователя'};
        await event('manual_pause',next,tabId);
        if(!proofCurrent(proofStillCurrent))return {ok:false};
        await save(next);return {ok:proofCurrent(proofStillCurrent)};
      });
    }
    async function manualBind({url,tabId,id,requestId,startedAt,promptKey,userId,userText,userVisibleText,userSentAtMs,nativeVerified,queuedResumeFence}) {
      const target=requireUrl(url);
      const result=await serialize(async()=>{
        const old=await read(target),pending=old?.manualPending,prior=old?.manualSupplementBinding;
        if(!old||old.id!==id)return {ok:false};
        const binding={tabId,requestId,startedAt,promptKey,userId,userText,userVisibleText:typeof userVisibleText==='string'?userVisibleText:null,userSentAtMs};
        if(!pending) {
          if(prior&&Object.keys(binding).every(k=>binding[k]===prior[k]))return {ok:true,record:view(old)};
          return {ok:false};
        }
        if(!['preparing','sending','clicked','waiting','recovering','paused','blocked'].includes(old.phase)||
            pending.tabId!==tabId||pending.requestId!==requestId||pending.startedAt!==startedAt||
            nativeVerified!==true||typeof userId!=='string'||!userId||pending.submittedUserId&&pending.submittedUserId!==userId||typeof userText!=='string'||!userText.trim()||userText.length>10000||
            !policy.submittedTextMatches(pending.text,userText,userVisibleText,pending.linkTargets)||typeof promptKey!=='string'||promptKey===pending.baselineKey||
            !promptKey.startsWith(new URL(target).pathname+'|')||!Number.isFinite(userSentAtMs)||Math.abs(userSentAtMs-startedAt)>10000)
          return {ok:false};
        if(queuedResumeFence&&(queuedResumeFence.requestId!==requestId||queuedResumeFence.startedAt!==startedAt||
            queuedResumeFence.userId!==userId||!Number.isSafeInteger(queuedResumeFence.requestSequence)||queuedResumeFence.requestSequence<1))return {ok:false};
        if((old.supplements||[]).some(item=>item.userId===userId||item.requestId===requestId))return {ok:false};
        const supplement={...binding,sourceUrl:target,text:pending.text,eventAt:pending.eventAt,baselineKey:pending.baselineKey};
        const remaining=pendingManuals(old).slice(1);
        const early=remaining.length?null:buffered(old,'manualEarlyCompletions','manualEarlyCompletion').find(item=>item.userId===userId&&item.promptKey===promptKey)||null;
        const fenced=!!old.operation||old.phase==='blocked',paused=old.phase==='paused'||old.pauseRequested;
        const next={...old,...(queuedResumeFence?{queuedResumeFence}:{}),supplements:[...(old.supplements||[]),supplement],manualPending:remaining[0]||null,manualPendingQueue:remaining,manualSupplementBinding:supplement,
          expectedPromptKey:promptKey,handoffPending:false,manualEarlyCompletion:null,
          manualEarlyCompletions:remaining.length?buffered(old,'manualEarlyCompletions','manualEarlyCompletion'):[],
          earlyCompletion:early,phase:fenced?old.phase:paused?'paused':'waiting',
          reason:fenced?old.reason:paused?'Приостановлено пользователем':''};
        await event('manual_supplement_bound',next,tabId,{requestId,startedAt,promptKey,userId,text:userText,intentText:pending.text});
        await save(next);return {ok:true,record:view(next),replay:!fenced?early:null};
      });
      if(result.replay)await completion(result.replay);
      return {ok:result.ok,record:result.replay?await get(target):result.record};
    }
    async function resumeObserved({url,tabId,expectedRecord,promptKey,nativeVerified,queuedResumeFence}) {
      const target=requireUrl(url);requireTab(tabId);
      return serialize(async()=>{
        const old=await read(target);
        if(nativeVerified!==true||JSON.stringify(view(old))!==JSON.stringify(expectedRecord)||
            old?.phase!=='blocked'||!['Восстановление запроса завершилось ошибкой','Модель ответила точным маркером GOAL_BLOCKED'].includes(old.reason)||
            old.resumeRequested!==true||old.operation||old.manualPending||old.stopRequested||old.pauseRequested||
            old.manualOverride||now()>=old.deadlineAt||old.expectedPromptKey!==promptKey)return {ok:false};
        const next={...old,phase:'waiting',reason:'',resumeRequested:false,queuedResumeFence:queuedResumeFence||null};
        await event('resumed',next,tabId);await save(next);return {ok:true,record:view(next)};
      });
    }
    // Adopt a fully witnessed run of manual messages atomically. No send is
    // granted here: completion still evaluates the latest native answer.
    async function resumeWithSupplements({url,tabId,expectedRecord,supplements,nativeVerified,queuedResumeFence}) {
      const target=requireUrl(url);requireTab(tabId);
      return serialize(async()=>{
        const old=await read(target);
        if(nativeVerified!==true||JSON.stringify(view(old))!==JSON.stringify(expectedRecord)||
            old?.phase!=='blocked'||old.reason!=='Модель ответила точным маркером GOAL_BLOCKED'||
            old.resumeRequested!==true||old.operation||old.manualPending||old.stopRequested||old.pauseRequested||
            old.manualOverride||now()>=old.deadlineAt||!Array.isArray(supplements)||!supplements.length||supplements.length>100)return {ok:false};
        const knownRequests=new Set((old.supplements||[]).map(x=>x.requestId));
        const knownUsers=new Set((old.supplements||[]).map(x=>x.userId));
        const added=[];let previous=old.manualStartedAt||old.startedAt||0;
        for(const item of supplements) {
          if(typeof item.requestId!=='string'||!item.requestId||knownRequests.has(item.requestId)||
              typeof item.userId!=='string'||!item.userId||knownUsers.has(item.userId)||
              !Number.isFinite(item.startedAt)||item.startedAt<=previous||!Number.isFinite(item.userSentAtMs)||
              Math.abs(item.startedAt-item.userSentAtMs)>10000||typeof item.userText!=='string'||
              !item.userText.trim()||item.userText.length>10000||typeof item.promptKey!=='string'||
              !item.promptKey.startsWith(new URL(target).pathname+'|'))return {ok:false};
          knownRequests.add(item.requestId);knownUsers.add(item.userId);previous=item.startedAt;
          added.push({...item,tabId,text:item.userText,eventAt:Math.min(item.startedAt,item.userSentAtMs)});
        }
        const last=added.at(-1),next={...old,phase:'waiting',reason:'',resumeRequested:false,queuedResumeFence:queuedResumeFence||null,
          expectedPromptKey:last.promptKey,manualStartedAt:last.startedAt,manualSupplementBinding:last,
          supplements:[...(old.supplements||[]),...added],manualPending:null,manualPendingQueue:[],
          handoffPending:false,markerPending:null,pendingCompletion:null,pendingSendKind:null,
          earlyCompletion:null,earlyCompletions:[],manualEarlyCompletion:null,manualEarlyCompletions:[]};
        await event('manual_supplements_recovered',next,tabId,{requestIds:added.map(x=>x.requestId)});
        await save(next);return {ok:true,record:view(next)};
      });
    }
    async function expireQueuedResume({url,tabId}) {
      const target=requireUrl(url);requireTab(tabId);
      return serialize(async()=>{const old=await read(target);
        if(old?.phase!=='blocked'||old.resumeRequested!==true||now()<old.deadlineAt)return {ok:false};
        const next={...old,phase:'stopped',reason:'Время Goal истекло',resumeRequested:false};
        await event('stopped',next,tabId);await save(next);return {ok:true,record:view(next)};
      });
    }
    async function retry({url,tabId,kind,promptKey,attemptId,goalHandoff=false,expectedRecord,retryProof,queuedResumeFence,nativeVerified,proofStillCurrent}) {
      const target=canonical(url);
      if(!target)return;
      return serialize(async()=>{
        const record=await read(target);
        const recoveredBlock=record?.phase==='blocked'&&!record.operation&&
          record.reason==='Восстановление запроса завершилось ошибкой'&&['retry.confirmed','retry.preparation_recovered'].includes(kind);
        if(!record||!['waiting','recovering','paused'].includes(record.phase)&&!recoveredBlock)return;
        if(kind==='retry.confirmed'&&(record.stopRequested||record.pauseRequested||record.manualPending||record.operation||record.manualOverride||now()>=record.deadlineAt))return;
        const fenced=kind==='retry.confirmed'&&record.queuedResumeFence;
        if(fenced) {
          const p=retryProof,f=queuedResumeFence,old=record.queuedResumeFence;
          if(nativeVerified!==true||typeof proofStillCurrent!=='function'||!proofCurrent(proofStillCurrent)||
              JSON.stringify(view(record))!==JSON.stringify(expectedRecord)||!p||!f||
              JSON.stringify(p.priorFence)!==JSON.stringify(old)||p.priorPromptKey!==record.expectedPromptKey||
              p.promptKey!==promptKey||p.priorUserId!==old.userId||typeof p.operationId!=='string'||!p.operationId||
              typeof p.userText!=='string'||!p.userText.trim()||p.userText.length>10000||
              typeof f.userId!=='string'||!f.userId||f.userId===old.userId||p.userId!==f.userId||
              typeof f.requestId!=='string'||!f.requestId||p.requestId!==f.requestId||p.startedAt!==f.startedAt||Number(attemptId)!==f.startedAt||
              !Number.isFinite(f.startedAt)||f.startedAt<=old.startedAt||!policy.nativeTimeMatches(p.userSentAtMs,f.startedAt)||
              !Number.isSafeInteger(f.requestSequence)||f.requestSequence<=old.requestSequence||p.requestSequence!==f.requestSequence||
              !Number.isSafeInteger(p.planSequence)||p.planSequence<=old.requestSequence||p.planSequence>=f.requestSequence||
              !Number.isSafeInteger(p.confirmedSequence)||p.confirmedSequence<=f.requestSequence)return {ok:false};
        }
        // Journal delivery and Goal writes use different queues. Recheck the
        // request fence here, after serialization: an accepted old callback
        // may arrive after a manual send or a newly started Goal.
        const attempt=Number(attemptId),knownAttempt=Number.isFinite(attempt)&&attempt>0;
        if(knownAttempt&&attempt<Math.max(record.startedAt||0,record.manualStartedAt||0)||
            !knownAttempt&&record.manualStartedAt>0)return;
        if(kind==='retry.preparation_recovered'&&(record.operation||record.pauseRequested||record.stopRequested||
            record.manualPending||record.phase==='paused'||now()>=record.deadlineAt||record.expectedPromptKey!==promptKey))return;
        if(kind==='retry.blocked'&&goalHandoff)return; // new-chat recovery is not a failed Goal
        let next=record;
        if(kind==='retry.preparation_recovered')next={...record,phase:'recovering',reason:''};
        if(kind==='retry.planned')next={...record,phase:record.phase==='paused'?'paused':'recovering'};
        if(kind==='retry.confirmed'&&typeof promptKey==='string'&&promptKey.startsWith(new URL(target).pathname+'|'))
          next={...record,phase:record.phase==='paused'?'paused':'waiting',expectedPromptKey:promptKey,resumeRequested:false,reason:'',
            taskWait:null,taskWaitResumeAt:null,...(fenced?{queuedResumeFence:{...queuedResumeFence}}:{})};
        if(['retry.failed','retry.blocked','draft.restore_failed'].includes(kind))
          next={...record,phase:record.phase==='paused'||record.pauseRequested?'paused':'blocked',reason:'Восстановление запроса завершилось ошибкой'};
        if(next===record)return;
        await event('recovery',next,tabId,{recoveryKind:kind});
        if(fenced&&(!proofCurrent(proofStillCurrent)||JSON.stringify(await read(target))!==JSON.stringify(record)))return {ok:false};
        await save(next);
        return {ok:true,record:view(next)};
      });
    }
    // A failed ordinary retry is recoverable through the native new-chat
    // path; model-declared blocks and unknown Goal sends remain terminal.
    function retryBlockedForHandoff(record) {
      return record?.phase==='blocked'&&record.reason==='Восстановление запроса завершилось ошибкой'&&
        !record.operation&&!record.manualPending&&!record.pauseRequested&&!record.stopRequested&&!record.manualOverride;
    }
    // The worker has proved an unspent old grant and a later exact manual
    // submission. Retire the old operation without replaying it, and retain
    // that submission as part of the same Goal before moving the conversation.
    async function handoffAfterUnsent({sourceUrl,handoffId,tabId,goalId,operationId,witness,handoff,nativeVerified}) {
      const source=canonical(sourceUrl);
      if(!source||nativeVerified!==true||!witness||typeof witness.userId!=='string'||!witness.userId||
          typeof witness.userText!=='string'||!witness.userText.trim()||witness.userText.length>10000||
          typeof witness.requestId!=='string'||!witness.requestId||!Number.isFinite(witness.startedAt)||
          !Number.isFinite(witness.userSentAtMs)||Math.abs(witness.userSentAtMs-witness.startedAt)>10000||
          typeof witness.promptKey!=='string'||!witness.promptKey.startsWith(new URL(source).pathname+'|')||
          handoff?.id!==handoffId||handoff.sourceUrl!==source||handoff.stage!=='navigating'||
          typeof handoff.text!=='string'||typeof handoff.fileName!=='string')return {ok:false};
      return serialize(async()=>{
        const old=await read(source);
        if(old?.phase==='handoff'&&old.handoffId===handoffId&&old.recoveredUnsentOperationId===operationId)
          return {ok:true,record:view(old)};
        if(!old||old.id!==goalId||old.phase!=='blocked'||
            old.reason!=='Отправка отменена: Нет сохранённого разрешения на эту автоматическую отправку'||
            old.operation?.id!==operationId||old.operation?.tabId!==tabId||old.operation?.status!=='intent'||
            old.stopRequested||old.pauseRequested||old.manualPending||old.manualOverride||now()>=old.deadlineAt||
            witness.startedAt<=old.operation.createdAt||(old.supplements||[]).some(x=>x.requestId===witness.requestId||x.userId===witness.userId))return {ok:false};
        const supplement={...witness,tabId,text:witness.userText,eventAt:witness.startedAt};
        const next={...old,phase:'handoff',taskWait:null,taskWaitResumeAt:null,preHandoffPhase:'recovering',handoffId,handoffTabId:tabId,
          operation:null,reason:'',recoveredUnsentOperationId:operationId,
          supplements:[...(old.supplements||[]),supplement],manualSupplementBinding:supplement,
          manualStartedAt:witness.startedAt,expectedPromptKey:witness.promptKey};
        const text=handoff.text+'\n\n'+policy.handoffText(next),asFile=handoff.asFile||text.length>12000;
        const prompt=asFile?(handoff.asFile?handoff.prompt:'Прочитай приложенный файл '+handoff.fileName+': в нём история и исходная цель. Продолжи задачу end-to-end.'):text;
        const transfer={...handoff,text,prompt,asFile,navigationRecoveries:1,
          navigationRecovery:{url:source,promptKey:witness.promptKey,userId:witness.userId,requestId:witness.requestId,startedAt:witness.startedAt}};
        await event('handoff_unsent_recovered',next,tabId,{handoffId,operationId,requestId:witness.requestId,userId:witness.userId});
        await storage.set({[key(source)]:next,['chatgpt-handoff:'+tabId]:transfer});
        return {ok:true,record:view(next),handoff:transfer};
      });
    }
    async function handoffBegin({sourceUrl,handoffId,tabId,preflight=false,expectedGoalId}) {
      const source=canonical(sourceUrl);
      if(!source||typeof handoffId!=='string'||!handoffId||!Number.isInteger(tabId)||tabId<0)throw Error('Некорректная привязка handoff Goal');
      return serialize(async()=>{
        const record=await read(source);
        if(expectedGoalId!==undefined&&(record?.id||null)!==expectedGoalId)throw Error('Goal изменился до подготовки handoff');
        const recoveryBlocked=retryBlockedForHandoff(record);
        if(!record)return {ok:true,required:false,goalId:null};
        if(['completed','stopped','moved'].includes(record.phase)&&!record.operation)
          return {ok:true,required:false,goalId:record.id};
        // The handoff record is persisted before the Goal phase. A worker can
        // stop in between; GET must be able to replay this exact transition.
        if(record.phase==='handoff'&&record.handoffId===handoffId) {
          if(record.operation||record.manualPending||record.manualOverride||record.stopRequested||record.pauseRequested)
            throw Error('Goal изменился до возобновления handoff');
          if(record.handoffTabId!==undefined&&record.handoffTabId!==tabId)throw Error('Handoff Goal принадлежит другой вкладке');
          // The worker replays its own durable handoff key. Older Goal records
          // lack this derived tab binding; fill it once without replaying sends.
          if(!preflight&&record.handoffTabId===undefined)
            await save({...record,handoffTabId:tabId});
          return {ok:true,required:true,goalId:record.id,claimed:true};
        }
        if(record.manualPending||(record.manualPendingQueue||[]).length)
          throw Error('Дополнение к цели ещё не подтверждено; handoff остановлен');
        if(record.manualOverride||record.stopRequested||record.pauseRequested)
          throw Error('Ручное действие или остановка Goal не подтверждены; handoff остановлен');
        if(record.operation) {
          if(record.operation.status==='reserved'&&['preparing','blocked'].includes(record.phase)&&
              typeof record.id==='string'&&record.id&&typeof record.operation.id==='string'&&record.operation.id&&
              Number.isInteger(record.operation.tabId)&&record.operation.tabId>=0&&Number.isFinite(record.deadlineAt)&&now()<record.deadlineAt)
            throw Object.assign(Error('Goal ожидает завершения подготовки; handoff не начат'),
              {code:'HANDOFF_GOAL_PENDING',goalId:record.id,goalDeadlineAt:record.deadlineAt});
          throw Error('Goal удерживает неподтверждённую отправку; handoff остановлен');
        }
        if(!['waiting','paused','recovering'].includes(record.phase)&&!recoveryBlocked)throw Error('Goal отправляет сообщение; handoff остановлен');
        if(preflight)return {ok:true,required:true,goalId:record.id,claimed:false};
        const next={...record,preHandoffPhase:recoveryBlocked?'recovering':record.phase,phase:'handoff',taskWait:null,taskWaitResumeAt:null,handoffId,handoffTabId:tabId};
        await event('handoff_begin',next,tabId,{handoffId});
        await save(next);
        return {ok:true,required:true,goalId:record.id,claimed:true};
      });
    }
    async function contextSnapshot(url) {
      return serialize(async()=>{
        const record=await read(url),goalRequired=!!record&&(!['completed','stopped','moved'].includes(record.phase)||!!record.operation);
        // Context identity and text come from one serialized read. Eligibility
        // to transfer is still enforced separately by handoffBegin.
        return {text:goalRequired?policy.handoffText(record):'',goalId:record?.id||null,goalRequired};
      });
    }
    async function handoffFailed({sourceUrl,handoffId,tabId,reason}) {
      const source=canonical(sourceUrl);
      if(!source||typeof handoffId!=='string'||!handoffId)return {ok:false};
      return serialize(async()=>{
        const record=await read(source);
        if(!record||record.phase!=='handoff'||record.handoffId!==handoffId||
            record.handoffTabId!==tabId)return {ok:false};
        const next={...record,phase:'blocked',
          reason:('Передача Goal остановлена: '+String(reason||'Не удалось подтвердить перенос')).slice(0,500)};
        await event('handoff_failed',next,tabId,{handoffId});
        await save(next);
        return {ok:true,record:view(next)};
      });
    }
    async function handoffPreparationReady({sourceUrl,handoffId,tabId,reason='Не удалось дождаться готовности нового чата'}) {
      const source=canonical(sourceUrl);
      if(!source)return {ok:false};
      return serialize(async()=>{
        const record=await read(source);
        if(!record||record.phase==='completed'&&!record.operation&&!record.pauseRequested&&!record.stopRequested&&!record.manualPending)return {ok:true};
        if(record.handoffId!==handoffId||record.handoffTabId!==tabId||record.operation||
            record.pauseRequested||record.stopRequested||record.manualPending||
            record.preHandoffPhase==='paused'||now()>=record.deadlineAt)return {ok:false};
        if(record.phase==='handoff')return {ok:true};
        if(!['Не удалось дождаться готовности нового чата','Кнопка нового чата недоступна',
            'Исходный чат или запрос изменился; переход отменён'].includes(reason)||
            record.phase!=='blocked'||record.reason!=='Передача Goal остановлена: '+reason)return {ok:false};
        const next={...record,phase:'handoff',reason:''};
        await event('handoff_preparation_ready',next,tabId,{handoffId,preparationReason:reason});
        await save(next);
        return {ok:true};
      });
    }
    // A prior version could block a Goal when the original response was still
    // finishing before any navigation. Only the worker's independently
    // verified native completion may restore that exact Goal to waiting.
    async function handoffSourceCompleted({sourceUrl,handoffId,tabId,goalId,oldPromptKey,promptKey,userId}) {
      const source=canonical(sourceUrl);
      if(!source||!handoffId||!goalId||!userId||typeof promptKey!=='string'||
          !promptKey.startsWith(new URL(source).pathname+'|'))return {ok:false};
      return serialize(async()=>{
        const record=await read(source);
        if(!record||record.id!==goalId||record.phase!=='blocked'||record.handoffId!==handoffId||
            record.handoffTabId!==tabId||record.preHandoffPhase!=='waiting'||
            record.reason!=='Передача Goal остановлена: В исходном чате идёт генерация; переход отменён'||
            record.expectedPromptKey!==oldPromptKey||record.operation||record.manualPending||record.manualOverride||
            record.pauseRequested||record.stopRequested||now()>=record.deadlineAt)return {ok:false};
        const next={...record,phase:'waiting',reason:'',expectedPromptKey:promptKey,
          handoffId:null,handoffPending:false,preHandoffPhase:null,confirmedPromptBinding:null};
        await event('handoff_source_completed',next,tabId,{handoffId,userId,promptKey});
        await save(next);return {ok:true,record:view(next)};
      });
    }
    async function stageHandoffCompletion({sourceUrl,targetUrl,handoffId,tabId,completionKey,promptKey,response,nativeVerified,rawExact,userId,nativeMarkerPending=false}) {
      const source=canonical(sourceUrl),target=canonical(targetUrl);
      if(!source||!target||source===target||!handoffId||!userId||nativeVerified!==true||
          !completionKey?.startsWith(promptKey+'|')||
          !promptKey?.startsWith(new URL(target).pathname+'|')||typeof response!=='string')return {ok:false};
      return serialize(async()=>{
        const old=await read(source);
        if(!old||old.phase!=='handoff'||old.handoffId!==handoffId)return {ok:false};
        const saved=buffered(old,'handoffEarlyCompletions','handoffEarlyCompletion');
        const previous=saved.find(item=>item.completionKey===completionKey);
        if(previous&&!previous.nativeMarkerPending)return {ok:false};
        // Native acceptance may arrive *after* the answer. Never evict its
        // candidate because later unrelated turns completed in the same tab.
        // Keep one compact final proof per native user id; no assistant text is
        // needed beyond the exact marker for policy.decision().
        const compact={url:target,tabId,completionKey,promptKey,
          response:policy.terminalMarker(response,rawExact,nativeVerified)?response:policy.taskWaitMinutes(response)!==null?'TASK_WAIT '+policy.taskWaitMinutes(response):'',nativeVerified,rawExact,userId,nativeMarkerPending};
        const index=saved.findIndex(item=>item.userId===userId);
        const candidates=index<0?[...saved,compact]:saved.map((item,i)=>i===index?compact:item);
        if(candidates.length>256) {
          const blocked={...old,phase:'blocked',
            reason:'Больше 256 неподтверждённых ответов нового чата; нельзя безопасно выбрать ответ Goal'};
          await event('handoff_overflow_blocked',blocked,tabId,{handoffId});
          await save(blocked);
          return {ok:false,blocked:true};
        }
        const next={...old,handoffEarlyCompletion:null,handoffEarlyCompletions:candidates};
        await event('handoff_completion_staged',next,tabId,{handoffId,completionKey,promptKey});
        await save(next);
        return {ok:true};
      });
    }
    // A confirmed retry creates a new native user message after the handoff.
    // Only the worker's journal and native proof may replace that binding.
    async function handoffRetryBind({url,tabId,id,handoffId,acceptedUserId,promptKey,userId,operationId,nativeVerified}) {
      const target=canonical(url);
      if(!target||nativeVerified!==true||!id||!handoffId||!acceptedUserId||!userId||userId===acceptedUserId||
          !operationId||typeof promptKey!=='string'||!promptKey.startsWith(new URL(target).pathname+'|'))return {ok:false};
      return serialize(async()=>{
        const record=await read(target);
        if(!record||record.id!==id||record.phase!=='waiting'||record.operation||record.manualPending||record.manualOverride||
            record.pauseRequested||record.stopRequested||now()>=record.deadlineAt||record.handoffPending!==true||
            record.handoffId!==handoffId||record.handoffTabId!==tabId||record.handoffAcceptedUserId!==acceptedUserId)return {ok:false};
        const next={...record,handoffPending:false,expectedPromptKey:promptKey,
          confirmedPromptBinding:{operationId,userId}};
        await event('handoff_retry_bound',next,tabId,{handoffId,operationId,userId,promptKey});
        await save(next);return {ok:true};
      });
    }
    async function handoffConfirm({sourceUrl,targetUrl,handoffId,tabId,acceptedUserId,deferEarlyCompletion=false}) {
      const source=canonical(sourceUrl),target=canonical(targetUrl);
      if(!source||!target||source===target||!Number.isInteger(tabId)||tabId<0)return;
      const early=await serialize(async()=>{
        const old=await read(source);
        const existing=await read(target);
        const owns=record=>record?.handoffId===handoffId&&record.handoffTabId===tabId;
        const reboundComposer=async()=>{
          const composer=await readComposer(tabId);
          if(composer?.phase!=='bound'||composer.id!==old.id||canonical(composer.binding?.url)!==source)return {};
          const name=composerBindingKey(old.id),prior=(await storage.get(name))[name];
          // A later hop or another owner must never be overwritten by a stale
          // source confirmation, even if its original composer copy survives.
          if(prior&&(prior.tabId!==tabId||![source,target].includes(canonical(prior.url))))return {};
          return {[composerKey(tabId)]:{...composer,binding:{...composer.binding,url:target}},
            [name]:{...(prior||{...composer.binding,tabId}),url:target}};
        };
        if(existing&&existing.id===old?.id&&old?.phase==='moved'&&owns(old)) {
          if(existing.phase==='moved'||!owns(existing)||existing.handoffAcceptedUserId!==acceptedUserId)return null;
          const bindingChanges=await reboundComposer();
          if(deferEarlyCompletion===true&&existing.handoffPending&&!existing.handoffEarlyCompletionDeferred&&
              ['waiting','paused'].includes(existing.phase))bindingChanges[key(target)]={...existing,handoffEarlyCompletionDeferred:true};
          if(Object.keys(bindingChanges).length)await storage.set(bindingChanges);
          return ['waiting','paused'].includes(existing.phase)?existing.earlyCompletion||null:null;
        }
        if(!old||old.phase!=='handoff'||!owns(old)||old.operation||old.stopRequested)return null;
        if(typeof acceptedUserId!=='string'||!acceptedUserId)
          throw Error('Нативный ID перенесённого пользовательского сообщения не подтверждён');
        if(existing)throw Error('В новом чате уже есть сохранённая цель');
        const retained=buffered(old,'handoffEarlyCompletions','handoffEarlyCompletion')
          .find(item=>item.userId===acceptedUserId&&item.url===target)||null;
        const moved={...old,phase:'moved',reason:'Цель перенесена в '+target,
          operation:null,handoffEarlyCompletion:null,handoffEarlyCompletions:[]};
        // The accepted successor has its own request identity. Keep the old
        // fence on the moved source for audit, not on the new conversation.
        // Deferred acceptance still requires the exact target native proof.
        const next={...old,url:target,phase:old.preHandoffPhase==='paused'?'paused':'waiting',
          ...(old.queuedResumeFence?{queuedResumeFence:null}:{}),
          reason:'',expectedPromptKey:null,handoffPending:true,handoffAcceptedUserId:acceptedUserId,
          handoffEarlyCompletionDeferred:deferEarlyCompletion===true,
          operation:null,pendingCompletion:null,earlyCompletion:retained,earlyCompletions:[],
          handoffEarlyCompletion:null,handoffEarlyCompletions:[]};
        await event('handoff_confirmed',next,tabId,{sourceUrl:source,targetUrl:target,handoffId});
        // Stop or a newer destination snapshot wins if storage changed while
        // the journal acknowledgement was pending.
        if(JSON.stringify(await read(source))!==JSON.stringify(old)||JSON.stringify(await read(target))!==JSON.stringify(existing))return null;
        const bindingChanges=await reboundComposer();
        await storage.set({[key(source)]:moved,[key(target)]:next,...bindingChanges});
        return retained;
      });
      // If an answer completed between native handoff acceptance and Goal
      // transfer, process its saved proof once. It stays on the target Goal for
      // recovery if execution stops before this replay.
      if(early&&deferEarlyCompletion!==true)await completion(early);
    }

    async function acceptNativeTaskWait(input) {
      const minutes=input?.taskWaitEvidence?.minutes;
      if(input?.taskWaitEvidence?.nativeOnly!==true||input.response!=='TASK_WAIT '+minutes||
          !Number.isInteger(minutes)||minutes<1||minutes>1440||input.rawExact!==false||
          input.nativeMarkerPending!==false||typeof input.proofStillCurrent!=='function'||
          typeof input.taskWaitEvidence.assistantId!=='string'||!input.taskWaitEvidence.assistantId)return {ok:false};
      // This entry can record only a wait (or the existing exhausted budget),
      // never a terminal marker or ordinary completed-answer continuation.
      if(!input.nativeTaskWaitRecord)return {ok:false};
      return completion({...input,nativeVerified:true});
    }
    return Object.freeze({diagnostics:()=>({pending:pendingTasks,stage:queueStage}),get,recordJournalRecoveryFailure,start,composerGet,composerObserve,composerObserveBlockedRequest,composerArm,composerDisarm,composerIntent,composerRequest,composerObserveOrigin,composerFollowup,composerBind,composerRestore,restoreBoundHandoff,recoverTab,control,resumeObserved,resumeWithSupplements,expireQueuedResume,rebindPrompt,retryPreparation,matureTaskWait,reproveTaskWait,check,intent,authorize,report,recoverAcknowledgement,clearStoppedPreparation,adoptObservedManuals,completion,acceptNativeTaskWait,manual,manualBind,retry,handoffBegin,contextSnapshot,handoffAfterUnsent,handoffFailed,handoffPreparationReady,handoffSourceCompleted,handoffConfirm,handoffRetryBind,stageHandoffCompletion,
      context:async url=>{const record=await getRaw(url);return record&&(!['moved','completed','stopped','blocked'].includes(record.phase)||retryBlockedForHandoff(record))?policy.handoffText(record):'';}});
  }
  const api=Object.freeze({create});
  root.ChatGPTGoalStore=api;
  if(typeof module!=='undefined')module.exports=api;
})(globalThis);
