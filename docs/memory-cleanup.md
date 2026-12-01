# Chrome memory utility

A manual operator tool for an already running Chrome or Chromium browser. It inspects page JavaScript heaps and can request garbage collection. It does not kill processes, restart Chrome, close/reload/discard tabs, remove DOM content, or clear browsing data.

## Connect

Use Node.js 26+ from the repository root. The tool never enables remote debugging or changes browser settings.

```sh
# Inspect only; no garbage collection.
npm run memory -- --cdp http://127.0.0.1:9222

# Reuse an existing authenticated local bridge instead of opening a new CDP connection.
npm run memory -- --bridge-config /path/to/private/bridge.json
```

The bridge file must be private and contain its local `port` and `token`. Credentials are not printed or copied into reports. This authenticated bridge is separate from direct CDP: a direct loopback CDP endpoint does not necessarily authenticate clients or display an authorization prompt. Use an endpoint you already control and keep it local; the utility does not add authentication to it.

## Daily use on macOS

Two local `.command` shortcuts can reuse the same existing bridge:

- **Inspect Chrome memory** reads measurements and saves a report. It never collects memory.
- **Clean available Chrome memory** uses strict collection: up to three measurable heaps of at least 512 MiB each. It skips visible/focused pages, generating pages and unknown activity. Unmeasurable neighboring pages veto collection; the shortcut does not pass `--include-active` or `--allow-unmeasured-peers`.

The shortcuts do not close or reload tabs and do not change debugging settings. They need Node.js 26+ and a running bridge; restarting Chrome or the bridge may require reconnecting it. Keep machine-specific launchers and the bridge file private, outside this repository. A help launch only prints options and does not connect or collect.

For a reusable private ledger shared by both shortcuts, use:

```sh
--state-dir "$HOME/.local/state/chatgpt-chrome-memory"
```

The final state directory must be owned by the current user with mode `0700`; its ledger, lock and full reports use `0600`. The default for direct CLI use remains `.chrome-memory` in the current directory.

## Collect

```sh
npm run memory -- --cdp http://127.0.0.1:9222 --collect --max-tabs 3

# Explicitly allow collection in active or generating pages.
npm run memory -- --cdp http://127.0.0.1:9222 --collect --include-active

# Restrict an operation to one target ID from the inspection report.
npm run memory -- --cdp http://127.0.0.1:9222 --collect --target TARGET_ID
```

Collection may briefly pause a page's JavaScript thread. By default, visible/focused or generating pages are skipped; a missing ChatGPT composer is treated as unknown activity, not proof that a tab is idle. `--include-active` is an explicit opt-in, not permission to bypass identity or measurement failures. Pages playing audio or video remain skipped.

`--max-tabs` limits the number of **shared JavaScript heaps** collected. Multiple tabs in one V8 isolate count once. All page targets participate in the peer census, including internal pages and blank pages; non-HTTP pages are never eligible for direct collection, and a known shared non-HTTP peer blocks its heap. An empty CDP target URL is accepted only when the page guard reports `about:blank`. Target URLs and every initially measured page's isolate identity are rechecked immediately before collection, including unselected peers. Each selected isolate receives one collection request; missing, changed or unmeasurable targets are skipped.

If unrelated pages cannot report their isolate identity, strict mode refuses collection: it cannot verify shared activity. To explicitly collect the measurable heaps anyway:

```sh
npm run memory -- --cdp http://127.0.0.1:9222 --collect --include-active --allow-unmeasured-peers
```

This mode does not directly collect unmeasurable targets, but they might share a measured heap. Shared activity is therefore unverified and is marked as such in the report. Selected-target identity failures, known unselected siblings, new targets and URL changes still block collection. This option is never enabled by default.

`--allow-unmeasured-peers` requires **both** `--collect` and `--include-active`. For example, one tested browser profile had eight pages that did not report their isolate identity: strict mode correctly collected nothing. With the combined explicit opt-in, a separate measured test page was collected once, its live data remained intact, and an immediate repeat was skipped by cooldown. This does not prove the eight pages are inactive or independently isolated.

The default minimum heap is 256 MiB and the successful-run cooldown is 10 minutes. An intent is saved before each request. An uncertain result is recorded and skipped on subsequent runs instead of being blindly retried. A state-directory lock prevents overlapping cleanup runs.

Cooldown timestamps reflect the actual completed operation, not the time a launcher was installed. A stale `intent` or `unknown` outcome remains blocked even after ten minutes. Do not delete the ledger or lock to force a repeat without first resolving the earlier operation.

Normal completion, lock setup failure, `SIGINT` and `SIGTERM` release only the lock file whose device/inode identity the process acquired. Termination preserves the ledger; an in-flight GC can therefore remain an unresolved intent. A crash, `SIGKILL` or machine shutdown can leave `lock.json` behind. There is no automatic stale-lock removal based on a PID: PIDs can be reused. For manual recovery, stop both shortcuts, inspect the private lock's `runId`, timestamp and PID, and verify that the original run has ended and no cleanup process is using that state directory. Preserve the lock and ledger as private recovery copies, then move only that verified stale lock out of the state directory. Keep the ledger in place and resolve any `intent`/`unknown` operation before considering further collection.

Use `--state-dir` for a dedicated private ledger/report directory. Reports may contain browsing URLs and titles; keep them out of Git and shared folders. The full option list is available with `npm run memory -- --help`.

## Reading the results

- **Used JS heap:** memory currently occupied by JavaScript objects.
- **Allocated JS heap:** memory reserved by V8, including space it can reuse.
- **DOM counts:** document nodes and event listeners, when available.
- **OS RSS:** not measured by this utility. It differs from JavaScript heap and Activity Monitor's memory footprint.

Garbage collection releases unreachable objects. It cannot remove live application history or guarantee that Chrome immediately returns physical memory to the OS. RSS can temporarily rise while collection touches compressed or paged-out memory. A negative JS-heap delta is not a claim of equivalent RAM savings.

The console summary reports how many unique heaps were collected, how many have comparable after-measurements, and signed changes in used and allocated JS bytes. Negative means less measured JS memory; a zero delta with zero after-measurements means no comparable result, not a measured saving of zero. Full reports include skipped targets and errors. They contain browsing metadata and should stay private.

The tool runs only on demand; it does not install a background cleanup service. Do not schedule the permissive `--include-active --allow-unmeasured-peers` mode. Any future unattended mode must retain strict activity/peer checks, the shared state-directory lock, cooldown and unknown-outcome fences. Establish a working browser connection and measure the result before enabling repeated collection.

Protocol reference: [V8 isolate and heap measurements](https://chromedevtools.github.io/devtools-protocol/tot/Runtime/), [garbage collection](https://chromedevtools.github.io/devtools-protocol/tot/HeapProfiler/).

## Unloaded native peers and GC acknowledgements

Programmatic callers may supply a fresh browser-native tab census to `runMemory`.
An unloaded page can then be accounted for without pretending it has a V8 isolate.
The census must account for the exact URL multiplicity of every discovered page;
loaded duplicate siblings still require measured isolate identities. Missing rows,
unknown states, visible unloaded rows or changed native state before collection
continue to block GC. Cached journal data and a Runtime timeout are not a census.
The default CLI does not invent these proofs or weaken the unknown-peer veto. The local scheduled launcher uses `--native-census` to obtain them through the existing relay. It queries Chrome's native details provider afresh before each collection guard; it does not reuse a saved census or rely on a stale rendered table.

Read-only observation and GC acknowledgement have separate time budgets:
`--timeout-ms` bounds metadata reads; `--gc-timeout-ms` defaults to 60 seconds.
A transport/proxy may impose a shorter limit. A lost GC acknowledgement remains
an unknown outcome even if a later read observes a smaller heap. Preserve that
ledger entry and do not retry automatically.

The local scheduled connector reuses its existing authenticated bridge. If the
bridge disappears, it skips instead of requesting another browser permission.

The `--native-census` relay capability creates only its own background diagnostic
page, temporarily enables internal diagnostic pages if needed, and restores that
setting and closes its own page afterward. It never loads/discards work tabs or
reads extension journals. Setup and cleanup remain under the same state lock.
If this capability or fresh metadata is unavailable, collection stays blocked.
The relay forwards GC with its separate acknowledgement budget, so the short
metadata-read deadline no longer discards a slow GC acknowledgement.

Native relay v3 serializes diagnostic setup/read/cleanup and retains the session until its own page is positively closed. Its authenticated `/native/status` exposes only lifecycle counters and an exact diagnostic recovery proof. An explicit `/native/recover` accepts that proof only when no operation is pending or ambiguous; a missing owned target releases a lease only when no shared-setting restoration remains. It never clears GC ledger entries. Each owned-page readiness phase has a 30-second monotonic deadline; only acknowledged not-ready observations are repeated. Unknown commands remain fenced. A strict census read failure stops before probing potentially unloaded working tabs and is retained in the report.

Updating the local relay must retain its existing authorized browser socket.
Scheduled runs never hot-update/restart the relay or open new browser/Node
debugger connections. An unavailable authorized relay is a safe skip.

The scheduled launcher processes up to three eligible isolates sequentially per
15-minute run. It still skips active/generating pages and preserves the 10-minute
per-isolate cooldown and sticky unknown outcomes. This is garbage collection,
not conversation-history truncation: no message DOM or React history is removed.

Eligible heaps rotate across scheduled runs: never-collected heaps are considered
first, followed by the oldest successful collection, with larger heaps breaking
ties. Every activity, size, identity, cooldown and unknown-outcome fence still
applies. This prevents the same largest heap monopolizing every run. Console
memory rankings remain ordered by measured heap size, independently of dispatch.
