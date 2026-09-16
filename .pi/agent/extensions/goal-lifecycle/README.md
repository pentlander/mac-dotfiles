# Goal lifecycle

This extension maps one independent goal to one native cmux workspace, one jj workspace, and one Pi session.

## Commands

- `/goal [name] [--repo path]` — inspect, attach, reactivate, or rename the current goal.
- `/goals` — list all registered goals. `*` marks the current cmux workspace.
- `/goal-park` — park the current goal without stopping Pi or deleting either workspace.
- `/goal-resume [name-or-id]` — switch to a parked/active goal; without an argument it opens a selector.
- `/goal-done` — confirm completion and clear the goal's native status.
- `/goal-delete [name-or-id]` — permanently remove a completed forked goal after its cmux workspace is closed. Without an argument it opens a selector.
- `/goal-fork [name] [--independent|--stacked]` — confirm ancestry and workspace creation, create an isolated jj workspace, then launch a focused cmux workspace with a 2/3 Pi and 1/3 Fish split.
- `/goal-plan` — show the durable objective, current step, next action, blocker, checklist, and recent decisions.
- `/goal-plan open` — project the goal checklist into cmux and open its native todo pane.

`--independent` creates the new working-copy commit on the current change's parent(s). `--stacked` creates it on the current change. If omitted, Pi asks which ancestry to use before the final creation confirmation.

## Durable progress

The `goal_progress` agent tool maintains a bounded progress ledger for the attached goal. It can update the summary, add decisions, and add, start, complete, reopen, or remove checklist items. Pi is instructed to update it only at meaningful milestones, never after every tool call and never with hidden reasoning, credentials, commands, prompts, or raw output.

The current ledger is appended to the system prompt at the beginning of each agent run, so it survives session compaction, reloads, parking, and resumption without adding repeated messages to session history. Starting or completing a task keeps `current step` and `next action` aligned automatically.

The SQLite ledger is canonical. Agent-managed checklist items are projected to cmux's native per-workspace todo list with a goal ownership prefix; unrelated user todos are preserved. Socket failures are reported and never cause a CLI fallback.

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

The database contains `goals`, `goal_progress`, `goal_tasks`, `goal_decisions`, `goal_external_runs`, and `workflow_events` tables. Goal and progress transitions use `BEGIN IMMEDIATE` transactions; unique constraints protect the single-active-goal invariant, jj workspace, Pi session, cmux workspace, task ordering, and external-run bindings. Activating, attaching, resuming, or forking a goal parks every previously active goal in the same transaction. WAL mode allows sibling Pi and Fish processes to read and write concurrently. The containing directory is mode 0700 and the database and SQLite sidecars are mode 0600.

Records contain structured identifiers and bounded user-visible progress only: goal name/status, objective, current/next steps, blocker, checklist outcomes, decisions, repository and jj workspace/change IDs, Pi session ID, cmux workspace/surface IDs, ancestry, timestamps, and external-run references. Legacy per-goal JSON and per-workspace JSONL event files are imported transactionally and removed after successful migration.

The environment variable `PI_WORKFLOW_STATE_DIR` overrides the state root for tests. `PI_GOAL_ID` binds a newly launched Pi process to the pre-created goal record.

## cmux control

The extension connects directly to `CMUX_SOCKET_PATH` using cmux's newline-delimited socket protocol. V2 workspace operations are authenticated with the inherited `CMUX_SOCKET_CAPABILITY`; native sidebar status uses the capability-wrapped socket command protocol. It never starts the `cmux` CLI and has no subprocess fallback, so missing credentials and protocol errors remain visible.

## Safety

- Workspace creation always requires confirmation.
- Independent versus stacked ancestry is shown in that confirmation.
- Pi and Fish surfaces are created atomically from one cmux layout, avoiding a follow-up split readiness race. A failed cmux launch never deletes the jj workspace; the goal is retained with `error` status for manual recovery.
- At most one goal can be active globally; SQLite enforces the invariant even across concurrent Pi sessions.
- Parking and completion do not terminate processes or delete work.
- Deletion is separately confirmed and fail-closed. It only accepts completed, non-current, forked goals under `PI_GOAL_WORKSPACES_DIR`; rejects open cmux workspaces, symlinked paths, and nonempty jj changes; then forgets the jj workspace, removes its directory, and transactionally deletes the registry record and dependent progress/run data.
- The extension does not create PRs, push changes, or merge anything.
