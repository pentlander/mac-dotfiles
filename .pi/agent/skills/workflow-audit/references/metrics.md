# Workflow audit metrics

## Session accounting

### Exact unique entries

Every Pi session entry has an ID. The collector counts each ID once globally, even when a cloned or child session JSONL contains inherited parent entries. Use this for overall activity totals.

### Lineage delta

For a session file with `parentSession`, the collector excludes entry IDs found in its immediate parent. This estimates work newly performed in that child and is used for per-session rankings. If a parent file is missing or ordered unexpectedly, the child may be overcounted; mention that limitation when it matters.

### Raw bytes and copied entries

Raw storage includes duplicated inherited entries. It measures disk/session-file pressure, not unique work.

## Interaction indicators

### Tools per user message

A high value can mean useful autonomy or an over-broad task. Inspect it together with corrections, failures, compactions, and the maximum tool count after one prompt.

### Continuation prompts

Short prompts matching patterns such as “continue,” “triage,” “check now,” and “what's next.” A high rate may indicate that task state or completion behavior is unclear. It can also reflect an intentional high-autonomy workflow.

### Correction or recovery prompts

Prompts matching patterns associated with wrong assumptions, lost context, unnecessary permission requests, or stopped work. This is a noisy heuristic and must not be presented as exact semantic classification.

## Context pressure

### Tool-output characters

Text returned by tools and stored in sessions. Large results from reads, searches, logs, and shell commands can pressure context even when later compaction removes them.

### Maximum context tokens

The maximum observed `input + cacheRead` usage on an assistant message. Provider accounting differs, so use this as a relative trend rather than a universal context-size measurement.

### Compaction summary characters

The collector reports compaction count and the largest summary. Cumulative summary characters count every generated summary and are not equivalent to simultaneously active context.

## Tool reliability

Tool errors are grouped syntactically into timeout, cancellation, missing path/tool, edit mismatch, validation, nonzero command, and other. Expected failing tests and diagnostic probes often appear as nonzero errors. Review selected sessions before recommending reliability work.

Repeated-call extras hash tool name and arguments but never retain or emit the arguments. Repetition can be necessary when state changes between calls.

## Background activity

`bg_status`, `bg_logs`, and `bg_watch` count as background polling. Event-driven completion waits should lower this metric. Completion-message counts depend on extension custom-type names and may undercount providers using ordinary messages.

## Shell history

The collector outputs command roots and a small allowlist of root/subcommand categories. It never outputs full commands or arguments.

Fish commonly deduplicates repeated commands and does not provide reliable duration or exit status. Atuin can improve future measurements, but local-only operation and credential filtering should be evaluated first.

Credential-like history counts are regex findings only. Never display matching values. False positives and false negatives are possible.

## Comparisons

Prefer normalized metrics:

- Tools per user message.
- Errors per 100 tool calls.
- Tool-output MiB per user message.
- Continuation and correction prompt rates.
- Background polls per user message.

Raw counts are only directly comparable when audit windows and activity levels are similar.

## cmux and sibling-terminal events

The collector reports installation, Pi-hook presence, whether the audit itself ran inside cmux, aggregate tracked-session lifecycle counts, and goal-registry status counts when available. It also reports aggregate durable-progress adoption: goals with a ledger, task states, blocked-goal count, and retained-decision count. It never reads or emits objective, task, blocker, or decision text.

It counts sanitized workflow-event types and distinct cmux workspaces from the global workflow database. It does not retain goal names, paths, event payloads, or external-run identifiers in the audit and does not read terminal screens, commands, keystrokes, browser content, or cmux workspace environment values.
