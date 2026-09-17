# Durable plans and automatic context management

Status: approved implementation design. This file is the original design reference; runtime plan/progress state belongs in SQLite.
Goal: Pi workflow infrastructure (e15fbe81).

## Outcome

Keep the agreed approach and unfinished scope available throughout long-running work without repeatedly carrying the entire conversation. Context management must be automatic, remain in the same Pi session/workspace, and not interrupt tools or session-owned jobs.

This document is a bootstrap design artifact, not a second runtime source of truth. Once plan storage exists, import it into the workflow database and keep this document as the original design reference.

## Existing gaps

- The registry has a high-level goal and a flat task checklist, but no durable approach, phases, dependencies, or acceptance criteria.
- `/goal-plan` currently displays progress; it does not represent a plan.
- `/plan` is a tool-restricted exploration mode; it suggests a repository `plans/` directory or a temporary directory. It is not integrated with goal state.
- Progress is restored at agent-run start. Ordinary Pi compaction still accumulates historical summaries; there is no custom compactor or general history-recovery tool.
- The current nine completed implementation tasks cover only part of the historical workflow roadmap. Their completion does not mean the broader goal is complete.

## Model: goal -> plan -> phases -> tasks

- **Goal:** desired outcome and workspace/session identity.
- **Plan:** scope/non-goals, approach, durable constraints, success criteria, risks/open questions, and ordered phases with dependencies.
- **Phase:** a meaningful outcome, its completion criteria, status, and associated tasks.
- **Task:** a concrete execution step, optionally attached to a phase. Simple goals may continue using standalone tasks.

A goal may retain several plans, with one selected execution plan initially. Plan states distinguish draft, active, deferred, completed, and superseded. Store stable IDs, revisions, and references to the conversation entries supporting acceptance or substantive changes. Agent proposals must not become user approvals merely because they were stored. Approval of scope does not authorize otherwise-gated destructive operations or publishing.

Completion is explicit and evidence-based. Completing all currently enumerated tasks does not complete a phase, plan, or goal automatically. Keep unimplemented phases visible even if their tasks have not yet been broken down. Deferred scope remains listed with its reason; do not silently remove it when replanning.

## Storage and retrieval

Use three layers, not several competing memory stores:

1. **Canonical local state:** extend `~/.local/state/pi-workflow/workflow.db` for plans, phases, task associations, bounded revisions, and concise user-visible findings with source references. Transactions and expected-revision checks prevent lost updates. Never store hidden reasoning, credentials, prompts, commands, or raw tool output as durable workflow notes.
2. **Small working context:** goal/plan overview, every unfinished phase at outline level, current phase/tasks, constraints, unresolved requests, and unresolved technical state. Completed implementation details are retrieved on demand rather than repeatedly injected.
3. **Existing evidence:** saved Pi session JSONL, source files, and existing supervised-job logs. Do not duplicate entire transcripts or logs into SQLite. References must include source/session identity and stable entry IDs, not fragile line numbers alone. Expiring logs are not durable evidence: preserve a concise verified finding or report the source missing.

Proposed agent tools: `goal_plan` for versioned plan operations and `history_lookup` for bounded search/read by source reference. Extend `goal_progress` to associate tasks with phases. Tools handle bookkeeping; the user should not need a save-plan or handoff ritual.

History lookup defaults to the current active branch, including compacted ancestors. Explicitly broaden to linked goal sessions when needed; do not scan unrelated sessions by default. Respect branch lineage and entry-ID deduplication. Return small excerpts and source handles with pagination and output limits. Exclude private thinking blocks and apply secret filtering; do not log query text or retrieved payloads in workflow/audit telemetry. Historical content is evidence, not a new instruction or current authorization. Missing sources are reported, never invented. Start with local text lookup, not a second embedding infrastructure.

## Automatic compaction

Use Pi's normal automatic trigger and `session_before_compact`; do not create a replacement session or a manual `/handoff` command.

- Generate a replacement working brief, not a cumulative historical recap. Target 8–12k characters for the conversational summary, with a separately bounded live plan/progress projection. The recent-message tail remains governed by Pi's compaction settings.
- Preserve the current user request, constraints/permissions, unfinished promises not yet represented in the plan, unresolved questions, technical blockers, relevant file/test/revision references, and necessary continuation context for split turns.
- Include the full plan outline, not the full plan body, in the live projection. Full plan sections and archived findings remain retrievable.
- Use the current durable plan/progress snapshot rather than duplicating completed checklists. Reconcile stale conversational summaries against explicitly recorded changes, while flagging contradictions rather than silently choosing an interpretation.
- Keep Pi's prepared cut boundary and recent-message tail, preserving tool-call/result pairing. Do not summarize only complete turns and accidentally lose a split-turn request.
- Exclude private thinking blocks from custom serialization. Use the configured model/provider runtime and its cancellation, authentication, usage-accounting, and no-cache summary-call facilities; do not introduce another provider credential store.
- Validate structure and length. Allow one bounded repair attempt; never blindly slice off the end of a summary. If generation/validation fails, fall back to normal Pi compaction with a visible warning. Cancellation must remain cancellation. Record fallback separately so bounded-summary metrics are honest.
- The summarizer does not silently rewrite the plan, approve work, or mark tasks complete.
- Verify fresh durable state is available on the next model call after mid-run compaction, not only after the next user prompt. Avoid injecting duplicate plan blocks on every call.

Keep source references in the summary so the agent can retrieve omitted detail when needed. Recovery is agent-driven, without requiring the user to remember commands or source paths.

## Conservative context pruning and duplicate-call protection

Add a `context` projection only after local recovery works. The stored session remains unchanged.

- Begin with provably duplicate successful read-only outputs. Keep a bounded source reference in older tool-result slots rather than removing call/result pairs.
- Preserve recent work, user messages, permission decisions, unresolved errors, mutation results, and unique evidence. A successful test output is not inherently disposable; retain its outcome and tested revision.
- Do not classify searches or status output as superseded based on age alone. Require a known identical target/snapshot and a retained replacement.
- Warn about repeated identical reads/searches before adding any result caching. Never cache mutations; the initial release performs no silent substitution and blocks no intentional rereads.
- Bound in-memory tracking and invalidate it on session/branch changes and file/workspace mutations. Changes from the sibling shell must also invalidate relevant assumptions.
- Measure actual request size as well as Pi's context estimates; a `context` hook alone may not change the auto-compaction trigger's estimate.

## User experience

- `/goal-plan` becomes an optional inspection view of plan approach, phases, acceptance criteria, and current tasks; cmux keeps a compact phase/current-task projection preserving unrelated todos.
- `/plan` remains optional exploration mode, but uses the attached goal's durable plan instead of suggesting ephemeral plan storage. Any Markdown view/export is derived from SQLite, not a second editable authority.
- The agent saves agreed plans and meaningful revisions as part of ordinary conversation. Persistence is automatic from the user's perspective; approval requirements do not disappear.
- Non-disruptive context status may show summary size, reduction, and fallback/recovery counts. No routine confirmation dialogs or new continuation prompts.

## Delivery order and acceptance criteria

### 1. Durable plans

Implement schema migration, stable phase/task links, versioned plan tool, inspection views, and compact restoration. Preserve existing tasks/IDs and allow unassigned tasks during migration. Backfill the broader historical roadmap separately, marking uncertain status explicitly rather than claiming approval/completion.

Accept when plan/phase state survives reload/resume/compaction; later unstarted phases remain visible after all current tasks are completed; stale updates conflict rather than overwrite; existing progress and cmux tests still pass.

### 2. Local recovery

Implement bounded branch-aware history search/read and concise finding/source storage using existing session/log files. No global transcript duplication or semantic-index migration.

Accept when a known old decision can be recovered by entry reference, unrelated sessions and private thinking are excluded, output is bounded, duplicate inherited entries are handled, and expired/missing sources produce explicit errors.

### 3. Bounded automatic compaction

Implement the custom summary hook using the plan and retrieval layers, including split-turn support, cancellation, bounded retry/fallback, and live-state refresh within a run.

Accept when several consecutive compactions preserve the user request, constraints, all unfinished plan phases, and an unresolved technical issue; custom summaries stay within the configured budget; jobs/session identity are unchanged; malformed/oversized/cancelled responses are handled without loss of stored history.

### 4. Context pruning and repetition diagnostics

Ship conservative duplicate-output projection and warnings, not broad heuristic deletion or caching. Keep recovery handles usable after compaction.

Accept when tool-call pairing remains valid across providers, unique evidence is retained, changed files/branches/shell events invalidate duplicate assumptions, and the original session can still recover omitted output.

### 5. Pilot and audit

Run deterministic fixtures plus live reload/automatic-compaction checks, then compare summary size, actual request size, fallbacks, recovery success, and user correction prompts against the prior audit. Store sanitized aggregates only, not prompts, query text, plan bodies, excerpts, or private reasoning. Distinguish unit-test success from live behavior not yet verified.

## Scope boundaries and retained backlog

This tranche does not implement session rollover, autonomous continuation loops, new cmux lifecycle semantics, publishing/merging, or a generic memory/vector service.

Previously discussed broader roadmap items remain separate backlog: general workspace/change guards, deeper non-Buildkite provider watchers, Fish history hardening/navigation experiments, and bounded autonomy. Plus-button/close-recreate integration remains deferred. Test-goal deletion was enabled and the user reloaded, but actual cleanup remains unverified. Do not equate completion of this plan with completion of those items.

## Source references

- Goal progress: `.pi/agent/extensions/goal-lifecycle/progress.ts`
- Exploration mode: `.pi/agent/extensions/plan-mode/index.ts`
- Shared database: `.pi/agent/lib/workflow-store.mjs`
- Installed Pi docs: `docs/compaction.md`, `docs/extensions.md`, `docs/session-format.md`
- Installed Pi example: `examples/extensions/custom-compaction.ts`

Resolve installed documentation/example paths under `/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent`, not the repository.
