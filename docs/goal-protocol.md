# Goal protocol — durable auto-continue (separate feature PR)

## Scope
Implement **Goal** only. Message queue / Steer is out of scope and remains unimplemented. No new API calls, external services, feature flags, or extra permissions.

- User explicitly starts an objective and optional stop conditions from the inline Goal control beside reasoning effort or the popup in the selected ChatGPT conversation. Inline state changes require a trusted user click, including native keyboard activation; page-script clicks cannot authorize them. Persistent controls: pause, resume, stop; finite continuation budget and deadline.
- The initial instruction and all later continuation messages are **explicitly authorized by this goal**. They use the existing native composer inspection and guarded one-click sender, *never* a second click implementation or automatic capture of the user's draft.
- New instructions require a **new, request-bound, fully completed assistant answer containing only plain `GOAL_COMPLETE`**, without Markdown, quotes, explanations or a summary. While incomplete, the model must continue work without discussing the completion signal. Legacy replies already in flight may still use a plain first-paragraph marker followed by the previously prescribed `Итог:` bullet summary. Headings, strikethrough and other rich markup do not qualify. No substring / partial or streaming match. The marker is a model assertion, **not verification** of a GitHub merge or CI result.
- A non-marker answer schedules one continuation with a stable operation ID. Claim and intent are persisted before dispatch. Any lost click acknowledgement or uncertain outcome blocks further sends until explicit user intervention.
- Goal state and stop rules are stored in local Chrome storage, bound to the original chat and transferred to a confirmed handoff destination without resetting budgets. New-chat handoff payload retains the goal instructions; retry and handoff must not run competing send coordinators.
- User drafts / attachments have priority; automatic goal sends fail closed rather than overwrite. Duplicate tabs, duplicate completion notifications, worker suspension, and race with manual actions are tested.
- Sender checks reject retained inactive/hidden composers and use the send button, reasoning control and attachments belonging to the inspected editor. A confirmed newer manual request supersedes only provably older retry grants; consumed operation/turn claims and uncertain Goal/handoff sends remain fenced. Late retry callbacks cannot alter the manually paused or newly started Goal.
- No real ChatGPT browser testing until immediately before merge, on a designated test conversation. No testing in the owner's working chats.

## State machine

`idle → preparing → sending → waiting → (complete | preparing | paused | stopped | blocked)`; `handoff` waits for independently confirmed destination. On restart, a persisted but unclaimed `preparing` operation may be redelivered with its **same operation ID**. Once `intent` exists, `sending` cannot automatically retry: a click may have occurred without acknowledgement, so the outcome is `unknown` and automatic resending stops. Persist one operation and one bound completion key.

## Verification requirements

1. New instructions request standalone plain `GOAL_COMPLETE` only. Accept it only on a fully completed assistant message bound to the expected prompt; quoted or negated mentions such as “Маркер `GOAL_COMPLETE` не выдаю.” must continue. Retain compatibility with valid in-flight replies using the previous marker-plus-summary format.
2. Only one append/send authorization per operation; duplicate events/tabs/recovery do not resend; timeout after click yields unknown.
3. Start, pause, resume, stop, budget, storage failure, wrong chat, manual draft / attachments, new-user message, retry conflict, handoff recovery.
4. Synthetic DOM and mocked Chrome tests via `npm run check` (no browser access). Live browser E2E with a dedicated chat, native completion/stream, extension reload and handoff is a **pre-merge** gate.

## Merge gate
Do not merge solely because CI is green. Browser E2E needs a designated test chat and authorized live sending; otherwise leave the PR draft and report it as unverified.

## Browser validation for inline Goal

Verified on real ChatGPT in a dedicated test conversation, using native mouse/keyboard input:

- Initial instruction → completed non-marker answer → exactly one continuation → exact `GOAL_COMPLETE` → no further sends.
- A native composer draft blocks Goal without changing or sending the draft.
- One-continuation budget stops after that continuation, even when the answer remains incomplete.
- Pause before a send cancels preparation. Pause during a response lets that response finish without continuing; Resume sends one continuation.
- Turning the inline switch off stops Goal while the current native response can finish.
- Replacing the content listener and a full extension reload preserve the same paused Goal ID, objective and budget without sending. Native hidden composers and screen reader speaker headings are covered by regressions.

The conversation-length limit was not forced by exhausting a real conversation. The live handoff canary described below exercises the native terminal-error UI and real destination send using a scoped injected error response.

## Native message mode

The inline switch arms Goal for the next message the user sends from the normal ChatGPT composer. It does not send, replace or append anything to that draft. Advanced criteria and finite limits are in the three-dot menu; defaults are 10 continuations and 1440 minutes. Existing active Goal budgets are not changed by this default update.

A trusted enabled send action captures an intent, but is insufficient to start Goal. The worker requires a fresh observed request, the exact native submitted user text, a new native prompt/user ID and matching native user timestamp. New chats additionally require first-turn evidence before binding the permanent URL. The adopted Goal starts in waiting state with zero automatic sends. Its next continuation includes the original objective and completion protocol.

The per-tab arm, intent and final binding are durable. Initial binding and Goal state are committed together; a missing acknowledgement never causes the user's message to be resent. Disarming during confirmation cancels adoption or stops that exact adopted Goal, without stopping the user's native request. Later manual sends retain priority. Existing popup-started Goals remain supported.
The follow-up critical review adds synthetic regressions for untrusted inline actions, handoff Pause/Resume controls, retained composers, strict marker markup, and manual-request/retry races across worker restarts. These regressions do not replace a fresh live ChatGPT canary after the sender and marker changes.

## Rich native messages and seeded recovery

Native user messages may contain Markdown URLs while their composer and sent-message bubble show only link labels. Goal adoption accepts that representation only when the visible sent body is bound to the exact latest native user identity and matches the captured intent; the stored objective retains the full native text and URLs. Replayed bindings must retain both representations.

A new-chat recovery seed is recognized by its exact native composer prompt matching the durable source message and its current plain text matching the visible editor. The worker derives the expected native text and optional history file from its own saved operation. It repeats this proof before replacement; changed URL targets, user edits, hidden prompt context and unrelated attachments still stop recovery. Failed historical transfers are not automatically resent after an update.

Inline loading failures now permit an explicit trusted retry and expose errors visibly. An explicit new arm can supersede an unbound intent from a different saved source chat, preserving the cancelled intent in the journal; same-chat and new-root allocation protections remain unchanged.

## Reasoning mode across handoff

New handoffs persist the source composer's native reasoning token before navigation and recheck it before leaving the source. The destination restores that exact token through the native slider, without localized labels or fixed level positions. The worker authorizes only the saved token; the native sender verifies the current token again immediately before its one click.

Unavailable modes, concurrent source-mode changes and legacy pending records without a saved mode stop before sending rather than choosing Extra High or downgrading Pro. Already-clicked historical transfers remain fenced and can still reconcile their existing native receipt.

Terminal recovery waits briefly for the source history to finish loading. A native, fully loaded short chat transfers its available messages (up to two per role), even if no final assistant answer exists yet. Missing text, pending history, or a changed source still stops transfer.

Newly created chats may retain a local header identity after receiving their server ID. When that header omits Rename, title recovery uses only the native sidebar row whose URL exactly matches the confirmed destination. It restores any sidebar it opened, and retains the existing persisted one-save intent and exact-request server acknowledgement checks.

## Live handoff validation (1.7.7)

On the real ChatGPT website in Chrome, an isolated test tab received one substituted `conversation_too_large` error response. This is controlled fault injection, not actual server-side history exhaustion. ChatGPT rendered its native Unknown error / Start new chat action. No working chat was used for test sends.

- Automatic handoff preserved chronological history, including a fully loaded short chat with only one assistant answer.
- The native destination composer sent exactly once and received the expected control answer from ChatGPT. The durable journal records one authorization, dispatch, click and confirmed handoff.
- The source Medium effort was retained. Pro availability remains covered by contract tests; no live Pro claim is made.
- The native saved-chat menu restored the original title with `(1)`. One native rename request received HTTP 200 and the durable title status became `confirmed`.
- Full local checks passed all 48 programs; subsequent menu-isolation hardening passed typecheck and rename regressions. The final PR head must also pass CI before merge.

## Recovery coordination (1.7.9)

The original Goal text, ID, deadline and continuation budget follow a confirmed handoff; the history is context, not a replacement objective. Goal delivery waits for native title preparation and rechecks its reserved operation afterwards. Background title jobs defer while a Goal is preparing or sending, so a rename modal cannot invalidate an authorized continuation. Stop/pause during the wait wins.

Reasoning restoration checks the native model slug as well as effort: Pro and Thinking can both report `medium`. Missing legacy model metadata stops unclicked transfers rather than guessing.

Recoverable retries have one bounded 60-second preparation deadline, retaining the four-retry limit and draft/send fences. An observed failed request whose native turn rolled back can retire its loader only with exact receipt, baseline and idle-controller evidence; an older visible answer never becomes a new success.

The exact completion marker also supports the native DIL text-run paragraph after binding its source/message IDs to the completed assistant turn. Rich formatting, extra or hidden meaningful text, wrong IDs and non-marker answers remain non-exact.

Final 1.7.9 real Chrome canary: a trusted Goal opt-in and real observed send received one scoped terminal-error response. The confirmed destination retained the same Goal ID, exact original objective, deadline and continuation budget. The model returned the native DIL `GOAL_COMPLETE`; Goal became `completed` with zero extra continuations. One handoff send and one rename save were recorded, with title status `confirmed` and the source title plus `(1)`. The controlled response substitution does not prove actual server-side limit exhaustion.

## Manual follow-ups (1.8.0)

A trusted manual send during an active Goal adds a verified supplemental instruction instead of pausing the Goal. The original objective is immutable; native sent-message text and identity are stored in chronological supplements after request-receipt and native turn verification. Unsaved drafts are never adopted. Continuations and handoffs include the objective plus supplements, with the same Goal ID, remaining budget and deadline. Explicit Pause/Stop and unknown-click fences retain priority; already paused Goals stay paused.

Interrupted-response recovery waits up to 60 seconds for positively verified native Stop/idle readiness, retrying only explicit no-click transient refusals every two seconds. Missing acknowledgements, changed request/prompt/draft and hard ownership refusals never authorize a second click.

Real Chrome validation for 1.8.0: in an isolated chat, a trusted sent follow-up was appended exactly once while an explicitly paused Goal retained its original ID, objective, deadline and budget. Resume sent a continuation containing both texts; its exact native request/message proof confirmed the collapsed long bubble. The model returned GOAL_COMPLETE and the Goal became completed without a pending operation. Active unpaused follow-ups and receipt races have deterministic integration coverage.


## Native-message adoption limits

A manually sent rich-link message is adopted from the confirmed native request and retains its actual native Markdown URLs. The pre-submit visible-text intent does not independently snapshot hidden rich-link targets; it is not proof that those targets were unchanged before the user submitted the native message. Automatic sends still require the exact authorized payload and protected editor/model checks.

Historical manual Goal bindings can remain blocked after native turn renumbering. Recovery fails closed when it cannot establish the latest user/assistant ownership; a historical user match alone does not authorize replaying an assistant completion.

## Durable TASK_WAIT

A completed, currently verified native assistant response may include `TASK_WAIT N` anywhere, where N is an unsigned integer from 1 through 1440 minutes. Exact token boundaries are required. Decimal/comma/slash fractions, signs, leading zeros, exponents and embedded names do not match. If several valid markers occur, the largest duration wins. Exact terminal markers, deadline and continuation budget retain priority.

Acceptance saves one request fence, the response digest and an immutable wall-clock due time. Duplicate observations never move that time. The Goal stays active and displays `Waiting · N min`; Pause prevents dispatch, Stop clears the wait, and positively observed new user requests supersede it. Waiting uses no continuation budget. A due continuation includes “At least N minutes have elapsed” and uses the existing protected sender, objective, supplements, deadline and consumed journal grant.

A single Chrome alarm reconstructs waits from open Goal-owner tabs on worker startup. Hidden tabs work; unavailable/frozen renderers receive bounded read-only probes and later retry. Device sleep or worker suspension can delay execution; elapsed waits catch up when the same owner tab resumes. A browser restart that changes the tab ID, or a closed owner tab, requires existing explicit recovery; this feature does not take over a peer tab. Legacy checkpoints without an exact committed request sequence, and ordinary first-message ROOT anchors without the existing verified allocation proof, remain safely pending with `TASK_WAIT_REQUEST_UNPROVEN`; no immediate continuation is authorized.

Maturity reserves one operation with mandatory native response-digest/request/journal reproof after worker restart. A transient unavailable renderer may recover the same provably unspent operation; unknown intent/click outcomes remain fenced. The writer permits a new fence only for the dedicated no-operation wait-acceptance transition; all existing fence predicates and send grants remain unchanged.
