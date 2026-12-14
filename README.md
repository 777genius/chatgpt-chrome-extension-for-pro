# ChatGPT Chrome Extension for Pro

**Goal, completion/error alerts, automatic error recovery, and chat-limit handoffs for long-running ChatGPT tasks.**

<img width="970" height="164" alt="image" src="https://github.com/user-attachments/assets/83e7f1c7-bbfb-4373-892f-a04a18aa4945" />
<img width="241" height="438" alt="image" src="https://github.com/user-attachments/assets/3c2c5c2a-9373-4ccf-973d-d5c9daa5b9b0" />
<img width="351" height="429" alt="image" src="https://github.com/user-attachments/assets/2cbb5d54-ed51-4dbd-8a07-73521bf05262" />

Version **1.8.213** · Chrome / Chromium **116+** · No build required

## Features

| Feature | What it does |
| --- | --- |
| **Desktop alerts** | Sound, answer or error preview, and elapsed response time when known. |
| **Animated waiting indicator** | A rotating blue loader in the tab favicon while a request is running, including background tabs. Animation pauses when Chrome is unfocused. No estimated percentages. |
| **Scheduled-task clock** | Shows a clock for a native scheduled-task card. Watches for actual continuation with a five-minute fallback check; does not parse localized dates or refresh the page. |
| **Red / green status icons** | Red for stopped errors, green for completed responses, in notifications and the tab favicon. |
| **Unread result dot** | A blue dot marks unseen results. Viewing the chat removes the dot and its OS notifications; the green/red result stays until your next send. |
| **Goal auto-continue** | Turn on Goal beside reasoning effort, type the objective in ChatGPT’s normal composer, and send it yourself; each fully completed non-marker answer triggers one guarded continuation. New completion instructions require a plain response containing only `GOAL_COMPLETE`; it completes the goal. An exact `GOAL_BLOCKED` stops continuations when legitimate available work is exhausted and a blocker remains. Durable pause/resume/stop, continuation/time limits, unknown-send fencing, and confirmed-chat handoff. |
| **Automatic retries** | A browser alarm checks loaded, unfrozen chats every five minutes, including late delivery errors; DOM changes trigger earlier checks. It never reloads pages or resets retry/Stop fences. Sends `доделай е2е` (“finish end-to-end”) up to **4 times within 2 minutes**. `Unknown error` follows the native action: retry here or transfer context when ChatGPT offers a new chat. Stops interrupted generation before retrying. Stops on exhausted limits or an unconfirmed send. A durable per-chat claim prevents duplicate retries from multiple tabs. Only a request-confirmed manual send resets the retry state. |
| **Draft protection** | Saves and restores your draft around automatic sends. Your draft is never used as an automatic message. Native rich-link labels are matched to their submitted URLs without treating unrelated drafts as recovery text. Hidden native prompt context also blocks automatic sending. Concurrent edits and user attachments cancel handoff preparation; cancelled transfers do not resume later. |
| **New-chat handoff** | Opens a new chat in the same tab, transfers up to the last **10 eligible messages** in chronological order (grouping visible progress from one assistant turn and retaining the most recent user request), and requests end-to-end completion. Large context becomes a text attachment. Upload readiness correlates native snapshots by upload ID, so an obsolete uploading label cannot hide the ready file. Readiness is checked for up to three minutes; a pre-send upload timeout is rechecked every five seconds through the same guarded recovery path. Preserves the **source chat’s reasoning mode**, including Pro when available; refuses to send if that mode cannot be restored. Uses the native new-chat toolbar action when the terminal error has no button or its local action is explicitly Retry. Ambiguous or disabled local controls are refused. A shared source-chat claim and a durable one-use navigation claim prevent duplicate handoffs/clicks from multiple contexts. A proven pre-navigation button refusal can recover once, preserving the same handoff and Goal; uncertain clicks stay fenced. |
| **Title continuity** | Keeps the original chat name with an incrementing suffix: `(1)`, `(2)`, etc. Waits for the first response to finish and rename controls to become ready. Supports both the native dialog and inline sidebar Rename; an unavailable Share button does not prevent sidebar renaming. The existing five-minute background check also revisits deferred title readiness. |
| **Reload recovery** | Saves request/response bindings and elapsed-time metadata locally. Reattaches to existing tabs after an extension reload; restores safe draft backups without repeating uncertain sends. Follows a new chat from its initial page to its permanent URL using native first-message evidence. Rebinds renumbered native turns using exact sent text and a unique recorded request. Restores terminal error alerts after worker restarts without releasing retry locks. Delayed requests are acknowledged against the exact committed click interval; accepted historical sends and request-confirmed manual follow-ups can recover after reopening a tab without resending. |
| **Persistent activity log** | Records chat IDs, source/destination URLs, send intents, sent text, confirmations, retry counts, and stop reasons. Preserves recovery copies across extension updates. |
| **Safe recovery** | Recognizes a completed response after a failed network stream or extension worker restart. A native completed first reply can clear a stale loader even when ChatGPT drops its user-message item, using the exact recorded request and native chat controller. This observation never confirms or replays an unknown handoff. Unbound idle requests are rechecked every five minutes without refreshing the page. Service warnings do not replace response status. Reports visible errors even when retries are blocked. Pre-send handoff readiness/upload timeouts can recover when the new-chat editor is empty, with no later request or send intent. Retries preparation at most three times, checking every five minutes; preserves Goal budgets and Pause/Stop. A positively refused retry click can prepare again at most twice, preserving retry/Goal limits; unknown sends stay blocked. Unconfirmed sends are never blindly repeated. Disposes obsolete extension observers and timers. |

Late native red error containers are recognized independently of their translated copy when bound to the current writable turn. Conversation-length limits keep the handoff path. A pending native action is observed again without consuming a retry; a hung tab or lost scan acknowledgement cannot stop later five-minute checks. Existing send, Stop, draft and retry-budget fences still apply.

Before a handoff intent exists, a remounted terminal-error banner or temporarily incomplete history is observed again for the same failed request. Stop, a newer request or a changed page cancels this observation; an uncertain handoff creation is never replayed. Hidden retained rows do not override the unique visible native turn.

The native composer uses compact padding and a smaller primary Send/Stop/Voice button while its Goal controls are attached. The model and Goal switches retain their existing size.

Completion alerts use the current visible conversation rows, including native server turns alongside older markup. A confirmed failure of both sound and desktop delivery permits up to three notification-only attempts. An exact failed-delivery checkpoint can recover after the watcher or worker restarts, without resetting that limit. A successful output channel or an unknown delivery outcome prevents replay; these attempts never resend a chat message. Audio playback acknowledges success or failure explicitly. Chrome accepting a desktop notification does not independently prove that the operating system displayed its banner.

A fully completed, verified Goal answer can include `TASK_WAIT 5` anywhere in its text to request a five-minute wait. Integer values from 1 to 1440 are supported; if several valid instructions occur, the longest wait wins. Goal stays active and displays a live remaining countdown, separate from Goal elapsed time. When it reaches zero, “Ready to continue” means the worker still checks the chat before sending. Its saved deadline and continuation budget still apply. One browser alarm resumes the existing protected continuation path after the saved time, including in a background tab or after worker suspension; duplicate events do not restart the timer. Sleep, an unavailable page or a closed owner tab can delay continuation. Pause and Stop always take precedence, and a newer sent clarification supersedes the old wait. The timer never reopens a closed tab or replays an uncertain send. Unrelated new-chat requests are excluded only when their captured native user identity proves a different conversation. A validated conversation ID captured from the outgoing request is additional routing evidence; it never replaces the document/send-page URL used by Goal consent or handoff acknowledgement. New-chat source identity is rechecked after URL allocation and after a completion race, including native local aliases, while preserving the checkpoint state. Write failures are scoped at the failed event; legacy failures without a proven scope remain a recovery fence. Legacy requests without retained request evidence, and an initial unsaved-chat request without the supported allocation proof, remain pending instead of starting an unproven timer.

A missed tab-close event cannot leave an unused handoff token blocking unrelated Goal timers indefinitely. Startup and the existing five-minute check can revoke that exact token only after confirming its owner is closed and its saved state is unchanged and unused. Consumed or ambiguous sends remain fenced. This preserves the handoff context, Goals, clarifications and other operations; it neither retries the old transfer nor declares its historical outcome.

If an extension reload clears the temporary request cache before a wait was saved, a completed checkpoint and an exact saved-chat manual Goal binding can recover that observation. The native message, request, timestamp and complete journal suffix must still agree. Conflicting cache entries, automatic request anchors and unproven initial-chat bindings remain refused; the original Goal settings and deadline are retained.

**Automatic retries and handoffs are enabled.** The extension can send continuation commands and create chats. Logs and recovery copies are stored locally and may contain messages and drafts.

**Turn on Goal beside the reasoning selector**, write the objective in ChatGPT’s normal message field, then send it yourself. This also works on a new, unsaved chat: the extension binds the submitted message only after verifying its native turn, request and permanent conversation URL. The first message is unchanged; the completion protocol is included in subsequent automatic continuations. Native confirmation is observed for up to 30 minutes with sparse polling; a local timeout keeps the objective pending and background verification continues without resending. If the network request arrives before the click intent is saved, one exact submitted-body observation can be attached to that later intent; ambiguity never authorizes a Goal or send. **⋯** contains optional completion criteria and limits. Defaults are **30 continuations and 24 hours** (1440 minutes). The extension popup retains its separate explicit Start Goal action for saved chats. Pause/resume/stop are persisted across extension reloads. A user's draft and attachments take precedence. If ChatGPT no longer exposes the original user message, **Restore saved goal** in Goal settings explicitly restores the saved objective and verified sent follow-ups without replaying the first send or resetting limits. A matching captured request body and native first-turn identity can recover this binding automatically. Recovery follows recorded handoff operations across chat IDs, preserves the original deadline and sent clarifications, and observes an accepted automatic handoff without treating its payload as a user clarification. An explicit restore backed by a later native-confirmed manual message can supersede an uncertain handoff grant while retaining its recovery copy and never replaying it; ambiguous legacy sends require the explicit Restore action. A Goal blocked by an ordinary failed retry can follow a confirmed terminal-error handoff without resetting its objective or limits; an explicit Pause remains paused through retry failure and transfer. Sent manual follow-ups extend the active Goal without resetting its original objective, deadline or budget; explicit Pause/Stop remain in effect. If the outcome of a click is unknown, the goal is blocked rather than retried.

Goal reads ignore unrelated tabs’ composer updates. Trusted send-event freshness is measured when the worker receives the event, so a slow storage queue does not invalidate it. If an old first-message bind failed before saving its intent, an armed Goal with one captured request stays visible after URL allocation. **Restore saved goal** verifies the exact native first-message identity and text, retains the original arm ID, criteria, deadline and budget, and never resends that message. A captured request alone cannot start Goal automatically.

A stopped Goal offers **Resume**, which first reconciles a leftover unspent preparation or a positively accepted send without sending again. Reconciliation alone keeps Stop in effect and preserves verified later clarifications. These stopped-send checks run only after an explicit Resume request, rather than scanning every stopped chat in the background. Resume keeps the same objective, deadline and continuation budget, waits for a currently running native answer, and rechecks its exact user-message identity before continuing. Unknown consumed sends remain fenced.

The native ChatGPT **Stop** button pauses Goal. If Stop races acknowledgement of a Goal send, the manual interruption survives that acknowledgement and an extension restart. Explicit **Resume** checks that the chat is idle and prepares one continuation of the same Goal. A paused Goal shows its switch off; clicking it resumes the saved Goal rather than stopping it or creating a replacement. An unconfirmed send remains fenced. Existing ambiguous legacy pause records are not automatically rewritten.

Explicit Resume can verify an accepted historical send whose old row is virtualized, using the complete native timeline anchored to the mounted current user. It still requires the exact saved grant, request, payload and all later sent clarifications; changed or incomplete evidence is refused. This observation does not resend the old message, certify its answer or release Stop on its own. If a new Goal is pending over an old terminal record, the banner shows the new saved objective and pending confirmation. The old durable record remains intact, and an unknown old send cannot be hidden this way.

**Restore saved goal** also handles a pending objective submitted in an existing chat. Explicit restoration requires a complete request suffix, one matching original native message and every later sent clarification, with fresh native, request and saved-state checks. It preserves the new Goal's saved settings and original deadline, never resends the original message, and uses the existing protected sender only after the latest answer is confirmed complete. An expired deadline remains expired.

For a Goal submitted as the first message of a new chat, explicit restoration can use the original message as its observation anchor. It keeps the saved objective as a fresh instruction and records the proven native request separately. Captured links are retained in their original order for continuations and handoff, including links absent from visible labels. A complete request suffix and every later sent clarification remain required; missing or conflicting original identity cannot authorize recovery. Automatic acknowledgement matching remains strict.

Journal events and provisional Goal/retry rollback do not depend on optional extension-version metadata. If Chrome cannot supply it, the entry explicitly marks it unavailable; a successful version read is cached for that worker. Actual storage failures retain the original error and a bounded operation stage, keep automatic sends fenced, and never cause an uncertain journal transaction to be replayed.

New Goal instructions request **only `GOAL_COMPLETE`**, without Markdown, quotes, explanations or a summary, after the whole objective is complete. While work is incomplete, the model is asked to do all available legitimate work without unusual bypasses. CI queues, runner allocation, running checks and deployment propagation are waiting states: the model must use normal waiting/event tools, keep the goal active, and continue when the result arrives, within the existing limits. `GOAL_BLOCKED` is reserved for a genuine need for user/owner intervention that waiting cannot resolve; the Goal stops with an error indicator. Quoted, negated, formatted, embedded or streaming markers do not count. A transient native terminal marker pauses the continuation decision until the exact final reply settles; it does not trigger another send or an early success alert. For replies already in flight under the previous protocol, a plain first-paragraph marker followed by the previously prescribed `Итог:` bullet summary remains accepted. **The marker is the model's declaration; the extension does not independently check CI, merge or GitHub state.** Goal messages and stop rules are stored locally and retained when a native handoff to a new chat is confirmed.

**Download chat log** in Goal settings saves a local JSON file for that conversation, including its saved Goal state and extension version. The export runs in a background extension page, keeping the chat in view.

Pending confirmation in a saved chat can recover when ChatGPT virtualizes the original message. Recovery requires its exact native message identity and captured request, every later sent clarification, and the uniquely rendered current message. It preserves the objective, settings and deadline without resending the original message. Historical message metadata never confirms an old answer or authorizes a continuation by itself.

If reading Goal takes too long, the switch stays available to check again. That click only rereads the saved state; it cannot replace an unknown Goal. Unrelated tabs cannot keep restarting the loading indicator, while confirmed state changes for this chat can refresh it normally.

**Message queue / Steer is not implemented.** It remains a separate proposal in the [development brief](docs/queue-and-goal.md). See the [Goal protocol and validation gates](docs/goal-protocol.md).

## Install

1. Clone or download this repository.
2. Open `chrome://extensions` and enable **Developer mode**.
3. Select **Load unpacked** and choose the [`extension/`](extension/) folder.

No Chrome restart is needed. The extension attempts to attach to existing ChatGPT tabs without refreshing them. Chrome may block access to unloaded or restricted tabs.

Use the extension popup to test sound and notifications. ChatGPT page access is required; handoffs also require a model with the supported reasoning setting.

## Optional Chrome memory cleanup

Inspect JavaScript heaps or explicitly collect unreachable objects without closing or reloading tabs:

```sh
npm run memory -- --cdp http://127.0.0.1:9222
npm run memory -- --cdp http://127.0.0.1:9222 --collect --max-tabs 3
```

Requires Node.js 26+ and an existing local debugging connection. An existing authenticated connection can be reused with `--bridge-config`. Shared heaps are collected once; a private ledger enforces cooldowns and unknown-outcome blocks; reports record results. JavaScript heap savings do **not** guarantee lower physical RAM usage. [Options and safety behavior](docs/memory-cleanup.md).

Strict mode refuses collection when another page's shared heap identity is unknown. `--collect --include-active --allow-unmeasured-peers` is an explicit alternative for measurable heaps; shared activity with unreachable pages remains unverified. Private macOS shortcuts can provide separate **Inspect** and **Clean available memory** actions, using the same private ledger at `$HOME/.local/state/chatgpt-chrome-memory`. [Shortcut behavior and reports](docs/memory-cleanup.md#daily-use-on-macos).

## Development

Node.js **26+**:

```sh
npm ci
npm run check
```

Checks cover syntax, manifest resources, TypeScript, and synthetic DOM / Chrome API tests. Live ChatGPT sending, attachments, reasoning selection, and server-side renaming require a separate browser test.

Contributor instructions: [AGENTS.md](AGENTS.md).

## License

Based on [ChatGPT-Response-Complete-Notifier](https://github.com/ramhaidar/ChatGPT-Response-Complete-Notifier). Licensed under [AGPL-3.0](LICENSE); see [NOTICE.md](NOTICE.md).
