# Compaction thinking switch

`/compaction-thinking` selects a **branch-local**, persisted compaction thinking level:

- `/compaction-thinking low` — use low effort for future compactions.
- Other explicit levels: `off`, `minimal`, `medium`, `high`, `xhigh`, `max`.
- `/compaction-thinking current` — follow the conversation's level dynamically (default).
- `/compaction-thinking status` — show the choice and effective level without changing it.
- With no argument, toggle between `low` and `current`. `on` is an alias for `low`.

**`off` is a thinking level; `current` disables the override.** Levels use Pi's model support
and clamping rules. Unsupported choices are reported with their effective level. `off`
uses Pi's native off convention (no reasoning option); whether thinking can actually be
disabled depends on the provider/model. An explicit choice can raise or lower compaction
effort relative to the conversation; it never changes coding effort.

Reload Pi to load the command, then choose a level in the desired branch. A saved branch
retains its choice through reload/resume/fork; tree navigation restores the destination
branch's choice. The command does not trigger a compaction or model request. Changes affect
future attempts, not an already-running compaction. Legacy boolean settings restore as
`low` (enabled) or `current` (disabled).

The override applies to manual `/compact`, threshold compaction and overflow recovery.
Matching effort and non-reasoning models keep the native path. Branch summaries from
`/tree` are not overridden.

## Implementation and limits

The installed Pi has no separate compaction-thinking setting. This extension delegates to
its exported `compact()` function through `session_before_compact`, changing the request
thinking level rather than replacing the summarization prompts or cut-point algorithm.
It preserves the supplied preparation, retained-message boundary, previous summary,
split-turn summaries, output budgets, file tracking and returned usage. Pi records these
summaries as extension-provided (`fromHook`) because the hook returns the native result.

Requests use the currently registered provider's `streamSimple` API (which translates the
portable thinking level) and registry-resolved authentication, headers, endpoint and
environment. The saved global/trusted-project retry policy is read through `SettingsManager`;
no settings are written. Unsaved SDK-specific retry overrides and custom agent stream
functions are not exposed by the extension API and are not inherited. Do not combine this
extension with another compaction-replacement hook.

Cancellation, errors, truncated summaries, empty text, and attempted tool calls do not save
a replacement summary. Failure cancels the attempt instead of silently making another
native-effort request. Existing context stays intact; retry `/compact` or select `current`
to use native behavior. Error notices do not copy provider exception bodies.

The versioned level choice and the timing receipts below are custom session entries;
they are not model context. No summaries, credentials or prompts are copied into extension state.
The original transcript remains in Pi's session history. This is not a revival of the
archived context-pruning experiments.

## Elapsed compaction timing

After `/reload`, timing is automatic whenever this extension is loaded, including
`current`, matching-effort and non-reasoning native paths. It does not require
`/context-pressure on`. `/compaction-thinking status` shows the last saved timing
on the current branch; reload/resume restore it and tree navigation selects the
destination branch's record.

One `compaction-timing-v1` custom entry is appended per paired attempt with:
`version: 1`, `durationMs`, `reason` (`manual|threshold|overflow`), `outcome`
(`completed|failed|aborted`) and, on success, `compactionEntryId` linking to Pi's
existing summary/usage entry. There is no duplicated summary, usage, model payload,
private reasoning or error text. No network calls, timers, separate logs or settings
changes are introduced. Failure to append telemetry cannot fail compaction and is
not retried; status makes that failure explicit.

**Boundary:** elapsed time uses a monotonic clock from the start of this extension's
`session_before_compact` handler through its `session_compact` or
`session_compact_failed` handler. It includes summary generation, split-turn calls,
retries/backoff, override authentication, and saving/rebuilding the summary. It
excludes initial native authentication/preparation and any earlier before-hook
handlers, later terminal handlers, UI rendering and the timing receipt write itself.
This is hook-to-terminal elapsed time, not provider-only latency or full UI latency.

Native failures/cancellations after the start hook are timed; override errors that
cancel native fallback are correctly recorded as failed rather than user-aborted.
Failures before the start hook, interrupted attempts on reload/shutdown/tree switch,
and ambiguous overlapping attempts have no inferred duration. Unpaired or duplicate
terminal events add no timing. Old compactions cannot be backfilled from completion
timestamps alone. Timing does not change thinking selection, compaction contents,
retained history, budgets, retries or cancellation behavior.

## Tests

Run `node --test test-compaction-thinking.mjs`. Tests use the installed native compactor
with fabricated messages and a mocked provider; no network/model calls occur. Coverage
includes all level choices, model clamping, dynamic `current`, command persistence, branch
restoration, unchanged coding effort, all compaction
triggers, native output parity, split-turn usage, retry behavior, failure and cancellation.
Timing tests use a deterministic clock and include the installed AgentSession manual,
threshold and overflow lifecycle methods with in-memory sessions and fake auth/model
responses. They verify native and overridden success/failure/cancellation, one receipt
across retries/split turns, branch restoration, missing/ambiguous events and failed
telemetry writes. No live compaction trial is needed to run these tests.

Lower effort may reduce compaction latency, but neither a speedup nor summary-quality
parity has been measured with a live model.
