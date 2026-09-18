# Context management — measurement baseline

Currently **measurement only**. No message rewriting, deduplication, custom compaction,
execution caching, TypeSafe transport, credentials, or model calls are installed here.
Normal Pi compaction is unchanged.

After `/reload`, enable numeric-only local accounting for this branch once with
`/context-pressure on`. `/context-pressure status` shows the current/last observed
interval; `/context-pressure off` disables capture. Mode survives reload/resume on
the same branch. Other sessions default off. If the mode entry is beyond the last
10,000 branch entries, restoration conservatively defaults off.

## What the numbers mean

- `contextBytes`: JSON size of selected **AgentMessage content at this hook**,
  partitioned into durable state, summaries, user/assistant text, tool arguments,
  results, opaque/multimodal blocks, and other content. Not whole-message JSON,
  not tokens, not saved JSONL volume. Details and excluded shell output are omitted.
- `payloadBytes`: JSON representation size of the provider-built payload **at this
  hook**, including its envelope. Not HTTP/wire bytes or a tokenizer estimate.
  System/instruction and tool-schema fields are diagnostic subsets; unknown
  provider layouts (including instructions embedded in message arrays) are counted
  in total but not attributed to those subsets.
- `hostEstimatedTokens`: Pi's `getContextUsage()` result, separately measured.
  Null/unknown estimates are omitted, not recorded as zero.
- Assistant usage retains only numeric input/output/cache-read/cache-write token
  counts and total cost. Compaction usage has separate counters. Partial/error
  usage may be incomplete; unavailable usage is not imputed.
- Payload hook observations are **not a one-to-one request/response join**. Retries,
  auxiliary provider calls, and model switches can differ. No cache-hit or savings
  percentage is inferred from bytes. Cold/warm comparisons require a live trace.

Context hooks run sequentially in extension load order. In particular, the goal
extension may add its fresh SQLite message **after** this observer; a zero durable
bucket does not imply that SQLite state was absent from the outgoing request.
Later payload hooks can also replace the observed payload. There is no supported
last-observer priority. These limitations must be checked before claiming final
request savings; the observer never reorders other extensions.

## Privacy, storage, and bounds

No raw payload, headers, prompts, arguments, tool output, reasoning, content hashes,
provider/model names, paths, or error text is retained. No header hook is registered.
Header/credential-named object fields are skipped without reading their values and
mark measurement incomplete. Byte counts are not retention of source content.

A bounded walker counts plain JSON without constructing a serialized payload or
invoking getters/toJSON. String serialization uses at most 4,096-code-unit chunks.
Defaults: 100,000 visited nodes, depth 48, 16 MiB counted bytes and a cooperative
25 ms traversal deadline (plus at most 5 ms for payload component subsets).
Context enumeration also stops at 2,000 messages. Unsupported values, cycles,
limits and omitted fields make `complete=false`; incomplete counts are lower bounds,
not full request sizes. Host API work and JavaScript property enumeration are not
hard-real-time/memory-isolated. Errors become a numeric counter, never raw messages.

Only fixed-size numeric aggregates survive each observation. At agent settlement,
shutdown, or before tree navigation, one `context-pressure-metrics-v1` custom entry
is appended to the existing Pi session. Custom entries do not enter model context.
Intervals are deltas, not cumulative snapshots. Reload/tree navigation reset
in-memory metrics; previous intervals remain in session history. An uncertain failed
append is not retried. The mode entry contains only a version and enabled boolean.
No separate transcript cache, database migration, or global session scan is added.

## Safety contract for subsequent phases

- Treat unknown tools, Bash, mutations, errors, cancellation, incomplete pairs,
  unique evidence, and opaque/signed/image blocks as protected by default.
- Eligibility requires content/snapshot evidence, valid pairing and working source
  recovery, not arguments, age, or a relevance score alone. Stored history is never
  rewritten; no tool execution is skipped or automatically repeated.
- Distinguish exact redundancy removal, recoverable lossy compression, and semantic
  selection in both policy and measurements. Required/fixed content imposes a floor.
- The installed host's context estimate uses agent messages and provider usage,
  not solely extension-projected messages. Do not suppress normal compaction on the
  basis of a smaller projected payload; overflow recovery has its own one-retry guard.
- Pi's compaction hook returns a summary plus kept-entry boundary, not arbitrary
  replacement messages. Extractive-only compaction is not established as safe.
- The installed default conversation serializer includes thinking and truncates
  tool results. A future privacy-excluding custom compactor **cannot blindly delegate
  failure to that serializer**; use a verified compatible path or stop safely.
- Live cache, provider-token, continuation and recovery measurements remain required.
  Synthetic byte-count tests cannot prove semantic preservation or total-context savings.

## Validation

`node --test test-measurement.mjs`

`node benchmark.mjs` builds three synthetic local payloads, verifies byte equality,
and prints only size/timing/completeness aggregates. It reads no sessions and calls
no providers. The initial run measured 0.44–4.08 MB payloads with combined context/
payload p95 times of 0.85–6.07 ms (32 samples each, no incomplete measurements).
Those are counter costs, not pruning savings or representative live token usage.
