'use strict';

// Pure Goal rules. The model's marker is an assertion, not evidence of CI or merge.
(function(root) {
  const NATIVE_CLOCK_SKEW_MS=10000;
  const nativeTimeMatches=(nativeAt,requestAt)=>Number.isFinite(nativeAt)&&Number.isFinite(requestAt)&&Math.abs(nativeAt-requestAt)<=NATIVE_CLOCK_SKEW_MS;
  const MARKER='GOAL_COMPLETE';
  const BLOCKED_MARKER='GOAL_BLOCKED';
  const TASK_WAIT_FORMAT='Если нужно дождаться внешнего результата, можешь указать TASK_WAIT N в ответе, где N - целое число минут от 1 до 1440. Расширение сохранит цель активной и продолжит после ожидания в пределах исходных лимитов. Не используй этот сигнал, когда можешь продолжать полезную работу сейчас.';
  function taskWaitMinutes(response) {
    if(typeof response!=='string')return null;
    let minutes=null;
    const pattern=/(?<![\p{L}\p{N}_])TASK_WAIT[\t ]+([1-9][0-9]{0,3})(?![\p{L}\p{N}_]|[.,/][0-9])/gu;
    for(const match of response.matchAll(pattern)) {
      const value=Number(match[1]);
      if(value<=1440)minutes=Math.max(minutes||0,value);
    }
    return minutes;
  }
  const COMPLETION_FORMAT='Только после полного выполнения всей цели ответь ровно одной строкой GOAL_COMPLETE без точки в конце. Всё сообщение должно состоять только из этой строки: без Markdown, кавычек, пояснений, итогов и любого другого текста.';
  const WAIT_FORMAT='Ожидание само по себе не является блокировкой, даже если работа занимает долгое время: очередь CI, ожидание runner, выполняющиеся проверки, сборка, развёртывание или распространение изменений требуют времени. Не используй GOAL_BLOCKED для CI, runner, проверок или деплоя в очереди или в работе. Дождись результата штатным механизмом, затем проверь результат и продолжай работу end-to-end. Не завершай попытку только из-за ожидания и не объявляй цель заблокированной; не подменяй ожидание частыми проверками, повторными запусками или обходом ограничений. Соблюдай заданные лимиты цели и ручную остановку пользователя.';
  const BLOCKED_FORMAT='Прежде чем считать цель заблокированной, проверь актуальное состояние и штатные способы продолжения; отдельно ответь себе: какое именно действие пользователя необходимо, почему его нельзя выполнить самостоятельно штатными средствами и почему до его получения нельзя сделать никакой полезной работы. Не выдавай GOAL_BLOCKED, если хоть один из этих пунктов не установлен. Ошибка проверки, уязвимая или неподтверждённая зависимость, непройденное ревью, необходимость исправить код, подготовить подписанный выпуск или выполнить merge сами по себе не требуют вмешательства владельца: изучи причины, исправь доступное, дождись текущих проверок и продолжай другие независимые части цели. Если конкретный инструмент не поддерживает действие, проверь, доступны ли в текущей среде и с имеющимися правами другие официальные штатные способы выполнить его; отсутствие функции в одном инструменте само по себе не доказывает блокировку. Не выдумывай доступные инструменты и не обходи запреты или права доступа. Не считай старое сообщение о блокировке или частичный результат доказательством текущей блокировки. Если выполнение какого-то действия ограничено, не обходи ограничения странными, сомнительными или небезопасными путями; выполни остальное в рамках разрешений. Только когда для продолжения действительно требуется вмешательство пользователя или владельца (например, отсутствующие права, данные или решение), а простое ожидание результата не поможет, ответь ровно одной строкой GOAL_BLOCKED без оформления и другого текста.';
  const INCOMPLETE_FORMAT='Пока цель не выполнена полностью, продолжай работу и сообщай конкретный прогресс или блокировки. Не обсуждай сигнал завершения и не поясняй, почему ты его не подаёшь.';
  const PARTIAL_PROGRESS_FORMAT='Перед объявлением блокировки сопоставь каждую незавершённую часть исходной цели и дополнений пользователя с тем, что можно сделать независимо. Ограничение одного шага не блокирует остальные части цели. Например, если для публикации нужны production-ключи или решение владельца, продолжай разрешённую работу над кодом, ревью, документацией и проверками, которые не требуют этих ключей, а текущие CI и другие запущенные процессы дождись штатно. Не подменяй production-ключи тестовыми и не выдавай частичные проверки за завершённый выпуск. Считай всю цель заблокированной только если исчерпаны все такие независимые действия и каждый оставшийся шаг действительно требует конкретного вмешательства владельца.';
  const RETRY_MESSAGE_KEY='chatgpt-retry-message';
  const DEFAULT_RETRY_MESSAGE='доделай е2е';
  function retryMessage(value) {
    return typeof value==='string'&&value.trim().length<=500&&value.trim()?value.trim():DEFAULT_RETRY_MESSAGE;
  }
  const CONTINUATION='Продолжай выполнение исходной цели до полного результата. Проверь всё end-to-end, включая необходимые pull requests, merge и успешные проверки, если это входит в цель. '+INCOMPLETE_FORMAT+' '+WAIT_FORMAT+' '+TASK_WAIT_FORMAT+' '+PARTIAL_PROGRESS_FORMAT+' '+COMPLETION_FORMAT+' '+BLOCKED_FORMAT;
  function canonical(value) {
    try {
      const url=new URL(value);
      return url.origin==='https://chatgpt.com'&&/^\/c\/[a-z0-9-]+\/?$/.test(url.pathname)
        ?url.origin+url.pathname.replace(/\/$/,''):'';
    } catch {return '';}
  }
  const DEFAULTS=Object.freeze({maxContinuations:30,maxMinutes:1440});
  function pageUrl(value) {
    try {const url=new URL(value);return url.origin==='https://chatgpt.com'&&url.pathname==='/'?url.origin+'/':canonical(value);}catch{return '';}
  }
  function temporaryPageUrl(value) {
    try {
      const url=new URL(value),match=url.pathname.match(/^\/c\/([^/]+)\/?$/);
      if(url.origin!=='https://chatgpt.com'||!match||!/^local-chatgpt:[a-z0-9-]+$/.test(decodeURIComponent(match[1])))return '';
      return url.origin+url.pathname.replace(/\/$/,'');
    } catch {return '';}
  }
  function composerSettings(input={}) {
    const {rules,maxContinuations,maxMinutes}=settings({...DEFAULTS,...Object.fromEntries(Object.entries(input).filter(([,value])=>value!==undefined)),goal:'Native message'});
    return {rules,maxContinuations,maxMinutes};
  }
  function settings(input) {
    const goal=typeof input?.goal==='string'?input.goal.trim():'';
    const rules=typeof input?.rules==='string'?input.rules.trim():'';
    const maxContinuations=Number(input?.maxContinuations);
    const maxMinutes=Number(input?.maxMinutes);
    if(!goal||goal.length>10000||rules.length>5000)throw Error('Введите цель (до 10000 символов) и правила (до 5000)');
    if(!Number.isInteger(maxContinuations)||maxContinuations<1||maxContinuations>100)throw Error('Лимит продолжений: 1–100');
    if(!Number.isInteger(maxMinutes)||maxMinutes<1||maxMinutes>1440)throw Error('Лимит времени: 1–1440 минут');
    return {goal,rules,maxContinuations,maxMinutes};
  }
  function objectiveText(record) {
    const links=record.goalLinkTargets;
    if(links===undefined)return record.goal;
    if(!Array.isArray(links)||links.length>32||Array.from(links).some(link=>typeof link!=='string'||
        !/^https?:\/\//.test(link)||link.length>2048))throw Error('Некорректные ссылки сохранённой цели');
    return links.length?[record.goal,'Ссылки исходной цели (в исходном порядке):\n'+
      links.map((link,index)=>(index+1)+'. '+link).join('\n')].join('\n\n'):record.goal;
  }
  function initialText(record) {
    return ['Цель (автономное выполнение):',objectiveText(record),
      ...(record.rules?['Условия завершения:',record.rules]:[]),
      'Продолжай работу end-to-end. Успешные проверки, публикация и merge должны действительно состояться, если это требуется целью.',
      INCOMPLETE_FORMAT,WAIT_FORMAT,TASK_WAIT_FORMAT,PARTIAL_PROGRESS_FORMAT,
      COMPLETION_FORMAT,BLOCKED_FORMAT].join('\n\n');
  }
  function supplementsText(record) {
    return (record.supplements||[]).map((item,index)=>'Дополнение пользователя '+(index+1)+':\n'+item.userText);
  }
  function continuationText(record) {
    return [CONTINUATION,...(record.taskWait?.dueAt<=record.taskWaitResumeAt?['At least '+record.taskWait.minutes+' minutes have elapsed. Continue the saved goal.']:[]),'Исходная цель:',objectiveText(record),...(record.sourceContexts||[]).map(x=>'Сохранённый контекст предыдущего чата '+x.url+' (история, не новая цель):\n'+x.text),...supplementsText(record),
      ...(record.rules?['Условия завершения:',record.rules]:[])].join('\n\n');
  }
  function handoffText(record) {
    return ['--- Активная цель расширения (не отчёт о выполнении) ---',
      objectiveText(record),...(record.sourceContexts||[]).map(x=>'История предыдущего чата '+x.url+':\n'+x.text),...supplementsText(record),...(record.rules?[record.rules]:[]),
      'Продолжений подтверждено: '+record.continuations+' из '+record.maxContinuations+'.',
      'Не считай перенос чата выполнением цели. '+CONTINUATION].join('\n\n');
  }
  function submittedTextMatches(intent,nativeText,visibleText,linkTargets) {
    if(typeof intent!=='string'||typeof nativeText!=='string')return false;
    // Literal Markdown typed by the user needs no transformed-link fallback.
    if(nativeText===intent)return true;
    if(typeof visibleText!=='string'||visibleText!==intent&&
        visibleText.replace(/\s+/g,' ').trim()!==intent.replace(/\s+/g,' ').trim())return false;
    // Old pending records lack a link snapshot; keep their legacy behavior.
    if(linkTargets===undefined)return true;
    if(!Array.isArray(linkTargets)||linkTargets.length>32||linkTargets.some(x=>typeof x!=='string'||!/^https?:\/\//.test(x)||x.length>2048))return false;
    // A trusted user click captured the editor's link targets before submit.
    // A matching visible label cannot approve a different serialized URL.
    // Preserve explicitly captured targets while allowing ChatGPT to turn a
    // literal URL in the same message into an identical automatic link.
    const pattern=/\[([^\]\n]{1,500})\]\((https?:\/\/(?:\\.|[^)\s])+)\)/g;
    const links=[...nativeText.matchAll(pattern)];
    if(nativeText.replace(pattern,'').includes(']('))return false;
    return capturedLinksMatch(intent,links,linkTargets);
  }
  function capturedLinksMatch(intent,links,linkTargets) {
    // Automatic URL links are optional matches. Keep both possibilities when
    // the same URL is also the target of a later, explicitly captured label.
    let positions=new Set([0]);
    for(const match of links) {
      const target=match[2].replace(/\\([()\\])/g,'$1');
      const automatic=match[1]===target&&intent.includes(target),next=new Set();
      for(const position of positions) {
        if(automatic)next.add(position);
        if(target===linkTargets[position])next.add(position+1);
      }
      if(!next.size)return false;
      positions=next;
    }
    return positions.has(linkTargets.length);
  }
  // A virtualized first turn may retain only ChatGPT's Markdown serialization.
  // Accept it for an explicit recovery only when all extra bytes consist of
  // the captured link destinations and Markdown punctuation, in order.
  function richGoalHistoryMatches(intent,nativeText,linkTargets) {
    if(typeof intent!=='string'||!intent||intent.length>10000||typeof nativeText!=='string'||
        nativeText.length<intent.length||nativeText.length>100000||!Array.isArray(linkTargets)||
        !linkTargets.length||linkTargets.length>32||linkTargets.some(x=>typeof x!=='string'||
          x.length>2048||!/^https?:\/\//.test(x)))return false;
    const pattern=/\[([^\]\n]{1,500})\]\((https?:\/\/(?:\\.|[^)\s])+)\)/g;
    const links=[...nativeText.matchAll(pattern)];
    if(nativeText.replace(pattern,'').includes('](')||!capturedLinksMatch(intent,links,linkTargets))return false;
    // Remove destinations before the objective scan: punctuation in a URL
    // belongs to the link and cannot stand in for punctuation in the task.
    const labels=nativeText.replace(pattern,(_match,label)=>label);
    let i=0,j=0,added='';
    while(i<intent.length&&j<labels.length) {
      if(intent[i]===labels[j]){i++;j++;}else added+=labels[j++];
    }
    return i===intent.length&&/^[\[\]()*`\\]*$/.test(added+labels.slice(j));
  }
  function exactMarker(response,rawExact,nativeVerified) {
    return nativeVerified===true&&rawExact===true&&response===MARKER;
  }
  function exactBlockedMarker(response,rawExact,nativeVerified) {
    return nativeVerified===true&&rawExact===true&&response===BLOCKED_MARKER;
  }
  function terminalMarker(response,rawExact,nativeVerified) {
    return exactMarker(response,rawExact,nativeVerified)||exactBlockedMarker(response,rawExact,nativeVerified);
  }
  function decision(record,response,rawExact,nativeVerified,time) {
    if(nativeVerified!==true)return 'unverified';
    if(exactMarker(response,rawExact,nativeVerified))return 'complete';
    if(exactBlockedMarker(response,rawExact,nativeVerified))return 'blocked';
    if(time>=record.deadlineAt)return 'deadline';
    if(record.continuations>=record.maxContinuations)return 'budget';
    return 'continue';
  }
  const api=Object.freeze({NATIVE_CLOCK_SKEW_MS,nativeTimeMatches,MARKER,BLOCKED_MARKER,CONTINUATION,RETRY_MESSAGE_KEY,DEFAULT_RETRY_MESSAGE,retryMessage,DEFAULTS,canonical,pageUrl,temporaryPageUrl,composerSettings,settings,initialText,continuationText,handoffText,submittedTextMatches,richGoalHistoryMatches,exactMarker,exactBlockedMarker,terminalMarker,decision,taskWaitMinutes});
  root.ChatGPTGoalPolicy=api;
  if(typeof module!=='undefined')module.exports=api;
})(globalThis);
