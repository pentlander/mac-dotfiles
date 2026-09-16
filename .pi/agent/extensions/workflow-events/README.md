# Workflow events

Bridges sanitized user actions from a Fish surface into the Pi session sharing its cmux workspace.

## Behavior

- `jpr` emits PR created, updated, or unchanged.
- `jmrg` emits PR merged and the resulting jj state.
- A Fish `fish_postexec` handler emits state after successful mutating jj commands.
- The Pi extension watches the workspace event journal and stores its cursor/pending queue as custom session entries outside model context.
- Pending events appear as a native cmux status pill.
- Events are summarized to the model only when the user next starts an agent turn.
- Events from Pi's own cmux surface are ignored to avoid reflecting agent actions back to itself.

The bridge does not scrape terminal screens, persist arbitrary commands, inject terminal output, wake an idle agent, or include credentials.

## Storage

```text
~/.local/state/pi-workflow/events/<cmux-workspace-id>.jsonl
```

Override the root with `PI_WORKFLOW_EVENT_STATE_DIR` for tests.

## Commands

```text
/terminal-events
```

Shows pending events without consuming them.

The shell emitter is installed as `~/.local/bin/pi-workflow-event` and is normally called by Fish functions/hooks rather than manually.

## Testing

```bash
cd ~/.pi/agent/extensions/workflow-events
npm test
```
