# Goal lifecycle

This extension maps one independent goal to one native cmux workspace, one jj workspace, and one Pi session.

## Commands

- `/goal [name] [--repo path]` — inspect, attach, reactivate, or rename the current goal.
- `/goals` — list all registered goals. `*` marks the current cmux workspace.
- `/goal-park` — wait for Pi to settle, confirm process termination, save the session and goal, then force-close this cmux workspace (including running processes). Files, jj workspace, plans, and Pi history remain.
- `/goal-resume [name-or-id] [--recover]` — select an open goal or confirm recreation in a **separate** 2:1 Pi/Fish cmux workspace, using its existing jj workspace and exact saved Pi session. The caller stays open. Without an argument it opens a selector ordered by status (active, parked, done, then other states), newest first within each status.
- `/goal-done` — confirm completion and clear the goal's native status, then optionally save and force-close its cmux workspace (including running processes) with a separate confirmation.
- `/goal-delete [name-or-id]` — permanently remove a completed forked goal after its cmux workspace is closed. Without an argument it opens a selector.
- `/goal-archive [name-or-id]` — after closing the goal's cmux workspace, remove its managed jj workspace but keep the saved Pi session, SQLite record, plans and progress for read-only history. Any goal status can be archived; an incomplete archive can be retried.
- `/goal-archives [name-or-id]` — list archived goals or inspect one goal's saved session path, original status, and recorded jj identifiers without recreating its workspace.
- `goal_archive_candidates` — agent-callable, read-only inventory of unarchived goals with stable IDs; the inventory does not establish that a checkout is safe to remove.
- `goal_archive` — agent-callable archive of 1–20 explicitly selected goals, preflighted together and listed in one interactive confirmation. Stops on the first incomplete archive and reports archived, failed, and skipped goals separately. It never chooses candidates or deletes bookmarks automatically.
- `/goal-new [name] [--repo <path>] [--description 'text']` — choose a recent jj repository or enter a path (unless `--repo` is supplied), then create an independent goal from its current change parents without requiring an attached source goal. Confirm the new jj workspace and focused 2/3 Pi + 1/3 Fish cmux workspace.
- `/goal-fork [name] [--independent|--stacked] [--description 'text']` — confirm ancestry and workspace creation, create an isolated jj workspace, then launch a focused cmux workspace with a 2/3 Pi and 1/3 Fish split.

Both slash commands prompt for an optional description when `--description` is omitted. Submit a blank answer to create an idle child session, or cancel the prompt to cancel creation. An explicit `--description` skips the prompt. The agent-facing `goal_fork` tool does not prompt for an omitted description; its optional handoff behavior is unchanged.
- `/goal-handoff` — inspect the bounded, immutable handoff saved for this goal, if any.
- `/goal-plan` — open a read-only Markdown view of the goal's plans and progress in a native cmux pane.
- `/goal-plan <plan-id>` — open a Markdown view of one plan, its phases, acceptance criteria, and progress.
- `/goal-plan open [plan-id]` — alias for opening the Markdown view (no longer opens todos).
- `/goal-plan todos` — open cmux's native todo pane; project goal-owned phases/tasks only if a checklist exists.

`--independent` creates the new working-copy commit on the current change's parent(s). `--stacked` creates it on the current change. If omitted for `/goal-fork`, Pi asks which ancestry to use before the final creation confirmation. `/goal-new` always starts independently from the supplied repository workspace's confirmed current change; the caller stays open. Quote paths or descriptions containing spaces.

## Stop telemetry

Goal-linked activity uses the existing local workflow SQLite table (`goal_stop_events`).
An additive `goal_stop_event_sources` table stores entry IDs for events written by
this extension. When the existing collector owns this table, it remains the
sole writer: this extension does not register `goal_stop` in that mode, while
`goal_stop_log` reads its historical records. Those records still have goal/session identifiers
but no entry ID. The extension never rewrites them.
Without an existing collector, `goal_stop` declares one reason for the current
agent run. At the final `agent_settled`
boundary, the extension records an `execution_stop` with that reason; without a
valid declaration, it records `unknown`. An interrupted run cannot claim its
previously declared completion. `/goal-done` records `accepted` only after the
user confirms completion. `plan_complete` requires an explicitly completed plan
and no active or draft plans. A completed task or phase is never sufficient.

Every record has a goal ID, session ID, timestamp, and the current session entry
ID when available. A reviewing agent in an authorized goal session can use the
goal-linked `history_lookup` sources to find that session and entry. History may
be unavailable (deleted, changed, or outside the reviewer's scope); an entry ID
is a pointer, not copied evidence or an authorization to read a conversation.
Telemetry stores **no prompts, messages, private reasoning, credentials, or raw
transcript content**. The local database is private to the user account; there
is no external reporting service.

`goal_stop_log` accepts `action: "list"` or `"summary"`, an optional exact `goalId`,
and an optional `before` cursor for the next list page. List results are bounded
to 50 events per call and include structured IDs, type, reason, and derived
category. Summary counts group by event type, reason, and turn status.
The reason-to-category mapping is code, not a second agent-selected field: `finished`,
`needs_a_person`, `waiting_or_blocked`, `directed_stop`, or `uncertain`.
`turn_end` events are tracked separately from `execution_stop` events, with a
`turnStatus` of normal, review_ready, paused, blocked, aborted, or error. The
non-normal states come from explicit stop declarations or the runtime outcome,
not from interpreting assistant prose. Shutdown and reload are lifecycle
observations, not inferred goal completion. An `unknown` stop means the reason was not established, not necessarily a problem
or an avoidable pause. An abrupt process kill may leave no shutdown event;
telemetry cannot infer a semantic stop from that absence. Shutdown/reload do
not insert semantic stop events. Older reason codes from the existing collector
remain readable and are mapped to reporting categories where known; neither
tool classifies past conversations retroactively.
Goal deletion cascades to its telemetry; query results retain no deleted goal's
history. Reload Pi to make the new tool definitions available.

## Stop telemetry

Goal-linked activity uses the existing local workflow SQLite table (`goal_stop_events`).
An additive `goal_stop_event_sources` table stores entry IDs for events written by
this extension. When the existing collector owns this table, it remains the
sole writer: this extension does not register `goal_stop` in that mode, while
`goal_stop_log` reads its historical records. Those records still have goal/session identifiers
but no entry ID. The extension never rewrites them.
Without an existing collector, `goal_stop` declares one reason for the current
agent run. At the final `agent_settled`
boundary, the extension records an `execution_stop` with that reason; without a
valid declaration, it records `unknown`. An interrupted run cannot claim its
previously declared completion. `/goal-done` records `accepted` only after the
user confirms completion. `plan_complete` requires an explicitly completed plan
and no active or draft plans. A completed task or phase is never sufficient.

Every record has a goal ID, session ID, timestamp, and the current session entry
ID when available. A reviewing agent in an authorized goal session can use the
goal-linked `history_lookup` sources to find that session and entry. History may
be unavailable (deleted, changed, or outside the reviewer's scope); an entry ID
is a pointer, not copied evidence or an authorization to read a conversation.
Telemetry stores **no prompts, messages, private reasoning, credentials, or raw
transcript content**. The local database is private to the user account; there
is no external reporting service.

`goal_stop_log` accepts `action: "list"` or `"summary"`, an optional exact `goalId`,
and an optional `before` cursor for the next list page. List results are bounded
to 50 events per call and include structured IDs, type, reason, and derived
category. Summary counts group by event type, reason, and turn status.
The reason-to-category mapping is code, not a second agent-selected field: `finished`,
`needs_a_person`, `waiting_or_blocked`, `directed_stop`, or `uncertain`.
`turn_end` events are tracked separately from `execution_stop` events, with a
`turnStatus` of normal, review_ready, paused, blocked, aborted, or error. The
non-normal states come from explicit stop declarations or the runtime outcome,
not from interpreting assistant prose. Shutdown and reload are lifecycle
observations, not inferred goal completion. An `unknown` stop means the reason was not established, not necessarily a problem
or an avoidable pause. An abrupt process kill may leave no shutdown event;
telemetry cannot infer a semantic stop from that absence. Shutdown/reload do
not insert semantic stop events. Older reason codes from the existing collector
remain readable and are mapped to reporting categories where known; neither
tool classifies past conversations retroactively.
Goal deletion cascades to its telemetry; query results retain no deleted goal's
history. Reload Pi to make the new tool definitions available.

## Agent-initiated goal fork

The `goal_fork` tool runs the same confirmed workflow as `/goal-fork`. Both the tool and command accept an optional description; the child first uses whatever relevant available tools support read-only research, then asks remaining material scope and boundary questions together in one numbered list before implementation. Repository inspection, cloud CLIs, SSH, MCP, and documentation are examples, not an allowlist. Research must not modify local or remote state, expose secrets, or run external experiments. It avoids re-asking answered questions; genuinely new blockers may still require follow-up. A handoff may also be provided with the tool; it remains historical context, not approval. If both are supplied, the description's kickoff takes precedence.

`/goal-new` works without a source goal: omit `--repo` to select from up to 10 distinct recently updated repositories recorded by goals (or enter another path), or supply `--repo` pointing to a jj workspace to skip the picker. If no repositories are recorded, it asks directly for a path. Optionally give a name (otherwise it prompts) and `--description`. Creation pins the confirmed repository commit before adding the new workspace. Without a description, the new session starts idle. Failed or uncertain creation returns the intended workspace and ID for inspection; do not retry blindly. Descriptions are bounded to 4000 UTF-8 bytes and saved locally before cmux launch, never placed in argv or environment variables. Their startup command claims an at-most-once kickoff in SQLite; reload/resume cannot replay it. The first turn researches relevant available sources read-only, then asks one consolidated set of necessary clarifications rather than assuming scope or plan approval. The persisted description is historical context on later turns, not a repeated request to ask the same questions.

The `goal_fork` tool runs the same confirmed workflow as `/goal-fork`:

```json
{
  "name": "Evaluate skill selection",
  "ancestry": "stacked",
  "handoff": {
    "objective": "Choose a quality-preserving skill-discovery method, or retain the baseline",
    "context": "The monorepo catalogue is approximately 40k tokens; token accounting is estimated",
    "constraints": ["No external model experiments or new spending are approved"],
    "nextAction": "Prepare a draft evaluation plan for user review",
    "references": [".pi/agent/extensions/goal-lifecycle/README.md"]
  }
}
```

`name` is required (1–80 UTF-8 bytes, no control characters). `ancestry` can be
`independent` or `stacked`; omit it when the user has not chosen, and Pi asks.
Names are passed as data, not interpreted as slash-command flags. The agent may
initiate a fork only when the user requests a separate goal/workspace; creation
still requires the interactive confirmation. Non-interactive runs fail closed.

This creates a **fresh** Pi session in a new jj/cmux workspace, not a clone of the
conversation, plans or progress. The new workspace is focused. The source goal
becomes logically parked, but its Pi, terminals and supervised jobs stay open.
The tool does not wait for its own agent turn to become idle. Without a handoff,
the new Pi session opens idle as before. With a handoff, the confirmation explicitly
states that the child will automatically start its first agent turn. No manual
“read the handoff” prompt is required.

Tool and slash-command forks share the lifecycle gate with park/resume/delete.
The source goal and jj commit are rechecked after confirmation, and creation pins
the confirmed commit (or all its parents for independent ancestry), rather than
using mutable `@`. A child session binding recorded during launch is preserved.

A successful receipt contains `status: "created"`, goal ID, ancestry, jj workspace
path and cmux workspace ID. A handoff adds `handoffSaved: true` and, after launch
acknowledgement, `kickoffRequested: true`. These confirm storage and the requested
launch, not successful Pi startup, model completion or task completion. Declined/pre-creation aborted requests return `cancelled` without creating
a workspace. Failures are tool errors with a JSON recovery receipt. After a
creation attempt begins, that receipt includes the intended goal ID/path and
`recoveryRequired: true`; the ID may not yet have a saved registry row if jj failed.
Never automatically retry partial or uncertain creation, or delete its workspace.

Cancellation during jj creation lets that bounded operation settle and records
its outcome. If cancelled before cmux launch, the jj workspace/error record stays
for recovery and no cmux workspace is launched. Once a cmux request is sent, its
known result is recorded; a lost acknowledgement remains explicitly uncertain.

Tests exercise the tool and command through shared code with mocked cmux/exec,
including cancellation, concurrent requests, source changes, partial failures and
early child startup. A disposable real jj repository checks pinned stacked and
merge-parent independent ancestry. Tests do not launch real Pi/cmux workspaces.
Reload Pi to expose the updated `goal_fork` schema to the agent.

### Handoff storage and automatic kickoff

Handoff data is optional and structured: `objective` (required, 1000 UTF-8 bytes),
`context` (4000), `nextAction` (1000), up to eight `constraints` (500 each) and up to
eight `references` (400 each). The encoded JSON must fit **8 KiB**. Invalid,
oversized or unknown fields are rejected, not truncated. Store only concise
verified context and source references—not credentials, prompts, raw tool output,
transcripts or private reasoning. This is an input contract, not a general-purpose
secret detector.

The normalized handoff is shown in creation confirmation and saved in SQLite
**before cmux launch**, with source goal/session/entry identity. A failed save stops
launch and retains a recovery record. One immutable handoff belongs to the child;
it neither consumes a plan slot nor copies the parent's plans, tasks or transcript.
Deleting the source goal does not erase it; deleting the child cascades its records.
No handoff text is placed in process arguments, environment variables, repository
files or shell commands.

The child's launch arguments contain only the fixed `/goal-handoff-start` command.
After normal Pi startup/binding, that command claims a per-goal SQLite kickoff
record **before** dispatching a generic continuation prompt. The ordinary context
hook supplies the handoff. The model therefore starts working without a human
kickoff, while still respecting separate plan, experiment, spending and publishing
approvals. A handoff cannot grant new permissions.

The claim prevents repeated automatic dispatch on duplicate startup commands,
reload or resume. This is **at-most-once automatic dispatch**, not guaranteed
exactly-once completion: a crash between claim and dispatch, failed authentication,
or uncertain dispatch requires inspection and an ordinary user message to continue.
There is no automatic retry or claim reset. Busy or unbound sessions do not claim
or start a turn. Once a cmux launch has been sent, a child may already be running
even if its acknowledgement is lost; do not blindly repeat the fork.

`/goal-handoff` shows the snapshot. The saved handoff and description are projected
as hidden session messages once, ahead of ordinary turns, rather than appended to
each model request. The SQLite records remain authoritative; a changed or lost
snapshot is refreshed after compaction, branch navigation, or on the next run.
The context hook can temporarily show a fresh version mid-run without mutating the
streaming session. Old snapshots are hidden from model context. The handoff is
explicitly historical: current user instructions and plans/progress take precedence.
References are unverified hints, not automatic history links or expanded recovery
scope. No handoff means no added context. Read failures are explicit.

Schemas 7 and 8 add `goal_handoffs` and `goal_handoff_kickoffs`. Description and kickoff sidecar tables use no global migration number: deployed workflow databases already use versions 9–14 for other features. Consumers recheck
both migrations so a cached pre-reload `.mjs` initializer cannot omit them. Tests
cover bounds, persistence-before-launch, startup bindings, CLI command dispatch,
kickoff deduplication/failure, context restoration, migration rollback and cascading
delete. Model dispatch is mocked; no live child turn is launched by the tests.

## Completing and optionally closing

`/goal-done` first confirms and saves completion, then separately asks whether to
close the current cmux workspace. Declining or dismissing the close prompt keeps
the workspace open and the goal completed. The close prompt warns that Pi,
supervised jobs, and processes in other terminal panes will stop; closing is not
suspension. Files, the jj workspace, plans, and saved Pi history are preserved.

Closing uses the same session checkpoint, persistence checks, and lifecycle gate
as parking, but retains `done` status. A failed or uncertain close does not undo
completion or automatically retry; inspect the workspace and rerun `/goal-done`
if needed. Non-interactive runs cannot confirm completion or closure. Regression
tests mock cmux; no live workspace closure is needed to test this flow.

`/goal-delete` checks the completed fork's on-disk jj change before deletion
and again after confirmation. Both checks disable jj's optional automatic stale
recovery. A stale goal checkout fails closed with a specific warning; `jj
workspace update-stale` can overwrite unsnapshotted files, so recovery must be
inspected separately. It never uses `--ignore-working-copy` for the target
cleanliness check. Listing and forgetting the workspace from the source repo
*do* use that flag, since they only change workspace metadata and must not
snapshot an unrelated, possibly stale checkout. A refused or failed check
retains the goal record and directory. Tests use disposable jj repositories;
no existing goal is deleted by the tests.

Archived goals remain visible in `/goals` but cannot be resumed or started as a goal Pi session. Only closed, stopped, managed fork workspaces with matching jj repository/workspace identity, an empty jj working-copy change, a full (non-sparse) checkout, no separate `.git` metadata or extra ignored/untracked files, and no retained Pi sessions inside the checkout qualify. Unresolved goal creation or resume is refused. A single confirmation lists every requested goal and removal path. The archive guard is recorded before workspace removal. jj workspace registration is verified and forgotten while its original checkout still exists; the directory is then renamed into an identity-pinned managed quarantine before recursive deletion. If removal fails, the goal stays `archiving` and a retry can finish a partially removed quarantine without trusting a replacement checkout. A failed forget leaves the original checkout intact for retry; an uncertain gap after a successful forget but before rename requires manual inspection. Chat files and SQLite plans/history remain. Archive attempts to abandon only the pinned unbookmarked empty working-copy tip using an atomic guarded revset; it never moves or deletes bookmarks, rewrites descendants, or abandons nonempty ancestors. If the tip cannot safely be abandoned, archive still completes and warns, so that change may remain in `jj log`. Recorded jj IDs are references, not a guarantee that unreachable commits remain recoverable. There are no age-based suggestions or batch deletion; the existing `/goal-delete` remains a separate, confirmed operation.

## Parking and resuming

Closing is termination, not suspension. Parking always asks for confirmation: the supervisor can report its running-job count, but cannot rule out Pi `!` commands or jobs in sibling terminals. Cancel leaves the goal and processes unchanged. The command refuses ephemeral/missing session files and busy or changed sessions. A non-model checkpoint preserves the active session branch; the file is validated and flushed, then SQLite records the parked state **before** the close RPC. A failed/uncertain close leaves that saved state recoverable; it does not claim the workspace disappeared.

Resume checks all cmux windows before launching. An existing target is selected, not replaced or duplicated. Otherwise it validates the saved session header and jj workspace, asks for creation confirmation, and creates Pi/Fish panes atomically. It never switches the caller's Pi session, closes its panes, creates a jj workspace, or deletes anything. Other goals becoming logically parked through the single-active invariant does **not** close them.

SQLite tracks live Pi process ownership through reload and shutdown. Recreation waits for the recorded process to actually exit; PID reuse or uncertain liveness fails closed. Startup rejects a second owner of the same goal session before allowing tools, and binds the new workspace before projecting its plans/todos. A saved session match takes precedence over inherited cmux/goal selectors; an unrelated one-shot Pi in the same cmux workspace does not attach to the goal, even if it inherits `PI_GOAL_ID`. A pre-created goal without a saved session still needs its explicit launch ID to bind its first session. Legacy goals without a saved file path can resolve their exact session ID in the recorded cwd's default Pi session directory; custom locations must first be recorded by reopening that session and reloading.

Concurrent resumes use a transactional claim and cmux's durable `operation_id` (`workspace.task_create.v1` is required). Recreated Pi panes use the calling Pi process's Node executable and CLI entry rather than the terminal's ambient `pi`/`node` PATH, which may select an incompatible runtime. A transport failure retains the same operation ID for retry, rather than guessing whether creation occurred. Only an explicit native `already_completed` result allows a fresh attempt with confirmed `--recover`; it cannot bypass a live owner or an in-flight request. A slow or failed Pi startup may leave an open terminal to inspect rather than automatically starting another Pi.

Regression tests mock cmux closure/recreation and cover ordering, cancellation, failures, ownership, startup races, session preservation, and caller preservation. No live workspace close/recreation was performed during implementation. Reload Pi to install the new command handlers; the current workspace is not closed by reload.

## Durable progress

Plans and todos are optional. A small goal may finish without either tool or any progress mutation. When a pause or resume would benefit from a handoff, `goal_progress set_summary` can save a short objective, next action, or blocker; do not keep a step-by-step journal. Create a checklist only when the task warrants one or the user asks. Existing goal records remain readable, and user-originated tasks are never silently removed or rewritten. Never store hidden reasoning, credentials, commands, prompts, or raw output.

When a checklist is useful, use `add_tasks` to add it in one call:

```json
{
  "action": "add_tasks",
  "tasks": [{ "text": "Implement the change" }, { "text": "Verify regression coverage" }]
}
```

The batch accepts 1–50 tasks in input order, subject to the existing 50-task total and 240-byte normalized task-text limits. Optional top-level `phaseId` and `planRevision` apply to the whole batch; each task can override either, with `phaseId: ""` opting out of a default phase. Every linked task requires the matching plan revision. Any invalid task, missing/stale phase link, or capacity failure rolls back **all** additions. Existing tasks and current/next summaries are preserved; an empty summary selects the first eligible new task as next (or leaves it empty if the batch has none). Success produces one response and one plan-view/todo refresh. A projection failure warns without undoing the committed batch; do not retry the addition just to refresh cmux. `add_task` remains supported and uses the same transactional implementation.

Mutations return compact **change receipts**, not the entire ledger: full stable IDs for added/updated/removed tasks, changed summary values (including implicit current/next changes), decisions, links, task counts, and projection warnings. Batch receipts scale with the changed batch. Renumbering after removal is explicit; prefer stable IDs for later calls. `show` still returns the full ledger. A receipt saying the database committed is not a failed mutation merely because cmux refresh failed; never repeat the mutation to retry that projection.

The saved `goal-working-state` brief is persisted as a hidden session message on the first run and only refreshed when its SQLite-backed contents change or compaction/branch navigation loses it. The `context` hook preserves the current version in its original position rather than replaying it at the end of every request; mid-run changes are projected temporarily and persisted at the settling boundary. It shows a short resume note and any relevant plan outline. Read full plan details only when needed, once per revision while the result remains in context; re-read after a revision change or compaction, not repeatedly for an unchanged plan. Completed-only plans remain listed without urging a full read. Existing unfinished tasks remain visible in a bounded current/deferred listing (up to twelve rows, with omission counts); completed tasks and full history remain available through `goal_progress show`. Deferred work is not an instruction to resume. No missing plan or checklist should be invented just to populate the brief. Explicit checklist updates retain their existing automatic current/next-action behavior.

Automatic next-action selection skips tasks in deferred, superseded, or completed plans and in deferred or completed phases. This applies to adding, starting, completing, reopening, and removing tasks; skipped tasks remain unchanged and visible in the ledger. Selection retains the existing order: starting/completing/removing selects the first eligible pending task, adding considers the new batch, and reopening suggests only the reopened task when the next action is empty. No eligible candidate means no automatic next action. This is not an approval or dependency scheduler: draft plans and blocked phases retain their prior suggestion behavior, and explicit task/summary operations keep their existing guards. Plan-state changes do not retrospectively scrub summary text, which may have been set manually.

The SQLite ledger remains canonical. A plan by itself does not opt into cmux todos: only a saved checklist projects its tasks and associated plan phases with a goal ownership prefix. No todo sync is needed for a note-only update. On startup or a plan mutation, any old phase-only goal projection is cleared while unrelated user todos are preserved. Removing the last checklist task also clears its owned projection; the database retains all other historical data. Projection stays within cmux's 50-item limit; failures warn without rolling back saved changes or falling back to a CLI.

## Durable plans

`goal_plan` is optional for work that benefits from a durable approach, constraints, acceptance criteria, or multiple phases. Small tasks can skip both plans and checklists. Existing plans remain authoritative for their own scope; using a plan does not require creating tasks or cmux todos. A plan stores its scope, approach, optional constraints, acceptance criteria, risks, optional design details, and stable ordered phases with dependencies. Constraints record only confirmed, goal-relevant requirements or exclusions from the user or authoritative project instructions—not an exhaustive list of what the agent may or may not do. Leave them empty if none are known. Put inferred preferences, assumptions, and open questions in risks or details; they are not automatic blockers. Continue ordinary in-scope work, but ask before major scope expansions or unrelated tasks. Existing publishing, destructive-action, spending, and external-experiment gates remain separate.

- Actions: `list`, `show`, `create`, `update`, `add_phase`, `update_phase`, `set_state`, `batch`, and `revisions`.
- Plan states: `draft`, `active`, `deferred`, `completed`, `superseded`. At most one plan is active per goal, enforced by SQLite. Activating another requires explicitly deferring or superseding the current plan.
- Phase states: `pending`, `in_progress`, `blocked`, `completed`, `deferred`. Dependencies must be acyclic and completed before a dependent phase starts or completes. Only one phase per plan can be in progress.
- Existing-plan writes require `expectedRevision` and a concise `reason`. Transactions reject stale updates. The latest 20 revision snapshots retain source session/entry references; task progress is stored separately, not rolled back by plan reads.
- Draft creation does not assert approval. Activation requires `approvalEntryId` referencing a user message on the current branch (`latest` resolves to the latest user message). The tool verifies provenance, not the meaning of consent; the agent must only cite actual approval. Scope/phase-definition edits clear approval and return active plans to draft. Separate publishing/destructive permission gates still apply.
- Completing tasks does not complete phases, plans, or goals. Phase completion requires a visible evidence note and completed linked tasks. Blocked/deferred phases require a reason. Completing a plan requires every phase to be explicitly completed; deferred is not done.
- `goal_progress add_task` and `add_tasks` accept `phaseId` and `planRevision`. `link_task` attaches an existing task or unlinks it with an empty `phaseId`. Use full phase IDs from `goal_plan show`. Cross-plan reassignment requires unlinking first. Existing IDs and unassigned tasks survive migration.
- Storage is bounded to 5 plans per goal, 12 phases per plan, 48KB per plan snapshot, and 20 snapshots per plan. Field limits are enforced, including 24KB for detailed Markdown. The plan outline is bounded to 16KiB and includes all non-final plans' phases, even those without tasks. Full constraints and details are available through `show`.

Plan mutations also return change receipts: plan ID/revision/state, changed fields and phases with full IDs, approval-source/approval-clearing notices, and the supplied reason. Changed content values are preserved in full, including permission changes wherever written. Creating or replacing an entire plan is intentionally larger; only unrelated existing content is omitted. `show` and retained revision reads remain full, and cmux still renders the full canonical plan. No saved history is rewritten and no execution is cached. Synthetic long-ledger tests reduced a routine progress response from 7,104 to 153 bytes and a phase update from 10,908 to 191 bytes; these are output-only fixture measurements, not whole-request savings.

`/plan` remains optional exploration mode. When an attached goal warrants a durable plan, use `goal_plan` instead of a temporary Markdown authority; small tasks need not create one. Agent-managed saving happens during normal conversation, with no manual save or handoff command. Full saved plans can be viewed as Markdown, but SQLite is their only editable runtime authority.

### Atomic plan batches

Use `batch` for related mutations of **one existing plan**:

```json
{
  "action": "batch",
  "plan": "plan-id",
  "expectedRevision": 7,
  "reason": "Tests passed; proceed to source retrieval",
  "operations": [
    { "action": "update_phase", "phase": "1", "phaseData": { "state": "completed", "note": "Local regressions passed" } },
    { "action": "update_phase", "phase": "2", "phaseData": { "state": "in_progress" } }
  ]
}
```

A batch contains 1–20 ordered `update`, `add_phase`, `update_phase`, or `set_state` operations. It checks the starting revision once, runs in one SQLite transaction, and saves **one** revision/snapshot and one net-change receipt. Any invalid operation, intermediate state, storage failure or stale revision rolls back the entire batch. Only successful commits refresh projections, once; a projection warning is not permission to replay a committed batch.

Normal guards apply after **each** operation: complete/pause the current phase before starting another, satisfy dependencies and linked tasks before completion, and reopen final plans as draft before editing. Newly added phases can be referenced by their 1-based number in later operations. Forward references to phases not yet added are unsupported. Scope edits still clear approval; put activation **after** all scope edits, with `approvalEntryId` on the activation operation. The tool verifies branch/user provenance, not the meaning of approval. Approval records the final batch revision.

`plan`, `expectedRevision` and one shared `reason` belong at the top level; mutation fields belong inside operations. Nested batches, reads, creation, cross-plan operations and task mutations are not supported. Existing single-operation calls remain compatible and use the same mutation implementation. Batch snapshots retain the final state and shared reason, not a separate history of intermediate operations.

### Native Markdown viewer

The slash command opens cmux's native Markdown viewer, not a long Pi notification. It generates disposable mode-0400 Markdown files under `~/.local/state/pi-workflow/views/` (mode 0700), honoring the workflow state-root override. SQLite remains canonical; edits to the view are never imported. Existing views refresh after plan/progress tool mutations, session startup/reload, and reopening. No background server or polling is required.

Authenticated socket RPC uses `file.open` to reuse the viewer for the exact file path, including after a Pi reload. A new view uses cmux's preview pane, or is split to the right if cmux added it as a tab. Existing views are focused without further splitting. The command emits only a short success/error notice in Pi; socket failures remain visible with no CLI fallback. `/goal-plan todos` retains the separate native todo UI. The agent's `goal_plan show` tool still returns full plan text for its own work; mutations return change receipts.

A custom compactor and duplicate-output pruning remain unimplemented. The fresh context projection makes current plans available to normal Pi compaction/resumption; it does not change Pi's summary algorithm. Optional TypeSafe relevance selection is planned for later benchmarked evaluation, not enabled or connected.

## Local recovery

`history_lookup` searches and reads existing evidence without another transcript store or embedding index:

- `search` (default) takes a literal, case-insensitive `query`; `read` takes a returned `ref`; `sources` lists the bounded source inventory. A `ref` can also narrow a search to one entry or referenced supervised log.
- Default `scope: "branch"` uses the live session's active parent chain, including compacted ancestors and visible retained-tail messages. `scope: "goal"` explicitly adds only goal-linked sessions at their saved branch leaves. It never scans unrelated session directories or follows arbitrary `parentSession` paths. Inherited entries already copied into a selected branch are deduplicated by entry ID plus visible content, not guessed from similar wording.
- References contain session/entry identity, a body/tail selector, and a digest of the filtered content. Replaced content and out-of-scope branches are rejected. Cursors pin the branch snapshot: normal appended turns do not shift pages, but changing branches, linked files, or the query requires a new lookup.
- Only visible user/assistant text, tool-result text, ordinary shell output, and summaries are projected. Private thinking, tool arguments, custom metadata, hidden shell output, and recursive recovery results are excluded. Common credential formats are filtered **before** matching or pagination; filtering is best-effort, not permission to export whole transcripts. Serialized reasoning-bearing tool/log dumps are conservatively omitted.
- Replies are at most 32 KiB, with 1–8 results and 256–4096-byte read pages (search excerpts capped at 1600 bytes). Search pages stop after 5000 distinct visible records and return `nextCursor`, even when a page has no matches. Always inspect warnings and pagination rather than treating an incomplete search as proof of absence.
- Linked files use a streaming metadata/offset index with no retained transcript bodies: at most 256 MiB per file, 4 MiB per JSONL entry, 100,000 entries across a lookup, and 16 linked sessions per goal. Oversized, broken, unsafe, or missing sources are reported explicitly. Current visible entries are capped at 512 KiB. No query/excerpt telemetry or extra full-output files are written.
- Referenced supervised logs are confined to their owned cache directories and capped at 16 MiB. A log read returns a `snapshotRef`; use it for durable evidence. Growth/rotation invalidates that snapshot and its paging cursor; expiration is reported, not silently replaced with another log. Copied branches can recover the parent jobs explicitly referenced by their inherited tool results.

`goal_finding` supports `list`, `show`, `add`, `update`, and `remove`. It retains at most 20 concise, user-visible findings per goal, each at most 800 bytes with 1–4 validated history references. Updates/removals require `expectedRevision`. The tool checks scope and source availability; the agent remains responsible for the finding's factual interpretation. Log references are pinned to the validated snapshot automatically. Missing/expired evidence does not erase the saved concise finding; `show` reports reference availability.

Never put prompts, commands, raw tool output, copied transcript excerpts, credentials, or private reasoning into findings. Findings do not approve work, complete tasks, or override plans. The working-state projection exposes only their count and retrieval instructions, not an ever-growing recap.

Session bindings are saved on attachment, startup, settlement, tree navigation, compaction, and shutdown. SQLite stores only these references and concise findings, with no transcript/query cache. `history_lookup` is also available in exploration mode.

Recovery consumers recheck schema v6 on their open connection, using the same transactional migration as the shared database initializer. This matters during `/reload`: native `.mjs` imports can remain cached even while TypeScript consumers reload. A stale v5 initializer must not leave the new tools without their tables. Regression fixtures cover that upgrade path, idempotence, and rollback on failure. Live verification recovered an older entry by stable reference, searched history, saved/reread a source-backed finding, and exercised bulk task creation. Automatic compaction remains unchanged.

## Workspace placement

New jj workspaces are nested under one global root:

```text
~/workspaces/<repository-name>/<goal-slug>
```

If the goal path already exists, the goal ID prefix is appended. `PI_GOAL_WORKSPACES_DIR` overrides the global root. Existing jj workspaces are never moved automatically; their recorded paths remain valid.

## Registry

All workflow state is stored in one user-level SQLite database:

```text
~/.local/state/pi-workflow/workflow.db
```

Goal stop telemetry uses an existing shared schema; the entry-reference sidecar is created lazily without claiming a global migration version. Versions 7–8 add bounded fork handoffs and one-shot kickoff claims. Version 6 adds `goal_history_sessions` and bounded `goal_findings`, with cascading goal ownership. Version 5 added saved session-file references, `goal_runtimes`, and `goal_resume_claims`. Version 4 added `goal_plans`, `goal_plan_phases`, `goal_task_phases`, and `goal_plan_revisions` alongside `goals`, `goal_progress`, `goal_tasks`, `goal_decisions`, `goal_external_runs`, and `workflow_events`. Goal and progress transitions use `BEGIN IMMEDIATE` transactions; unique constraints protect the single-active-goal invariant, jj workspace, Pi session, cmux workspace, task ordering, and external-run bindings. Activating, attaching, resuming, or forking a goal parks every previously active goal in the same transaction. WAL mode allows sibling Pi and Fish processes to read and write concurrently. The containing directory is mode 0700 and the database and SQLite sidecars are mode 0600.

Records contain bounded user-visible plans/progress, revision source references, and structured identifiers: goal name/status, objective, current/next steps, blocker, checklist outcomes, decisions, repository and jj workspace/change IDs, Pi session ID/file, runtime PID, resume operation ID, cmux workspace/surface IDs, ancestry, timestamps, and external-run references. Legacy per-goal JSON and per-workspace JSONL event files are imported transactionally and removed after successful migration.

The environment variable `PI_WORKFLOW_STATE_DIR` overrides the state root for tests. `PI_GOAL_ID` binds a newly launched Pi process to the pre-created goal record.

## cmux control

The extension connects directly to `CMUX_SOCKET_PATH` using cmux's newline-delimited socket protocol. V2 workspace operations are authenticated with the inherited `CMUX_SOCKET_CAPABILITY`; native sidebar status uses the capability-wrapped socket command protocol. It never starts the `cmux` CLI and has no subprocess fallback, so missing credentials and protocol errors remain visible.

## Safety

- Workspace creation always requires confirmation.
- Independent versus stacked ancestry is shown in that confirmation.
- Pi and Fish surfaces are created atomically from one cmux layout, avoiding a follow-up split readiness race. A failed cmux launch never deletes the jj workspace; the goal is retained with `error` status for manual recovery.
- At most one goal can be active globally; SQLite enforces the invariant even across concurrent Pi sessions.
- Explicit parking saves and closes after confirmation. Completion offers a separate close confirmation and retains `done` status either way; transactional parking of other goals remains logical only. None deletes files or saved history.
- Deletion is separately confirmed and fail-closed. It only accepts completed, non-current, forked goals under `PI_GOAL_WORKSPACES_DIR`; rejects open cmux workspaces, symlinked paths, and nonempty jj changes; then forgets the jj workspace, removes its directory, and transactionally deletes the registry record and dependent progress/run data.
- The extension does not create PRs, push changes, or merge anything.
