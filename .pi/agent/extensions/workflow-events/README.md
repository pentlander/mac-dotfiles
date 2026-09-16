# Workflow events

Bridges sanitized user actions from a Fish surface into the Pi session sharing its cmux workspace.

## Behavior

- `jpr` emits PR created, updated, or unchanged.
- `jmrg` emits PR merged and the resulting jj state.
- A Fish `fish_postexec` handler emits state after successful mutating jj commands.
- The Pi extension reads the workspace event stream from the shared workflow database and stores its sequence cursor/pending queue as custom session entries outside model context.
- Pending events appear as a native cmux status pill.
- Events are summarized to the model only when the user next starts an agent turn.
- Events from Pi's own cmux surface are ignored to avoid reflecting agent actions back to itself.
- Buildkite, Spacelift, Antithesis, and canary transitions can bind to a goal once and are subsequently routed to that goal's cmux workspace even while it is parked.
- Repeated external-run states are deduplicated, newer states supersede older pending states for the same run, and unread workflow events expire after 24 hours.

The bridge does not scrape terminal screens, persist arbitrary commands, inject terminal output, wake an idle agent, or include credentials. Native cmux status is updated through the authenticated Unix socket without spawning the cmux CLI.

## Storage

Events share the global workflow SQLite database with goals and external-run bindings:

```text
~/.local/state/pi-workflow/workflow.db
```

Events are keyed by cmux workspace and monotonic sequence. Identifiers are unique, rows older than 90 days are periodically pruned, WAL mode supports concurrent Fish/Pi access, and legacy JSONL journals are imported and removed automatically. Override the root with `PI_WORKFLOW_STATE_DIR` for tests (`PI_WORKFLOW_EVENT_STATE_DIR` remains a compatibility alias).

## Commands

```text
/terminal-events
```

Shows pending events without consuming them.

The shell emitter is installed as `~/.local/bin/pi-workflow-event` and is normally called by Fish functions/hooks rather than manually.

External integrations report transitions with:

```text
pi-workflow-event external-run \
  --provider <buildkite|spacelift|antithesis|canary> \
  --run-id <provider-run-id> \
  --status <status> \
  [--url <https-url>] \
  [--goal <goal-id>]
```

The first event binds the run to `--goal` or the current goal context. Later events use the stored `(provider, run-id)` binding, so they can arrive from another process without selecting the goal again. Buildkite monitoring records these transitions automatically.

## Testing

```bash
cd ~/.pi/agent/extensions/workflow-events
npm test
```
