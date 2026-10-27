# Explicit review checkpoints

`auto_review` runs an isolated, read-only reviewer only when called. Ordinary plans,
file edits, and coding turns do **not** trigger review or an `agent_before_settle`
continuation. Ask for review explicitly or use it before a requested PR, merge,
or higher-risk operation. A review verdict never grants approval to implement,
publish, spend, or perform destructive work.

## Configuration

`~/.pi/agent/auto-review.json` (tracked in these dotfiles) selects the reviewer:

```json
{
  "enabled": true,
  "model": "openai-codex/gpt-6-astra",
  "thinking": "xhigh",
  "maxRounds": 3,
  "timeoutSeconds": 600
}
```

`enabled` controls whether the explicit reviewer is available; it is **not** a
strict review mode. The `/auto-review` command shows the settings;
`/auto-review on|off`, `model <provider/id>`, `thinking <level>`, and
`rounds <1-10>` create session-branch overrides. Reload after editing defaults.
Unknown or invalid settings fail visibly. Unavailable auth, models, or thinking
levels do not silently fall back. Each review spends a separate model call;
the coding model is unchanged.

## Review contract

- Implementation review requires 1–8 explicit jj change IDs in the current
  mutable ancestry, a scope/validation brief, and a title, blank line, and
  substantive body on each selected change. The reviewer sees pinned diffs;
  oversized diffs fail instead of being truncated. The main agent—not the
  reviewer—applies fixes and updates jj descriptions.
- Plan review requires the complete draft and optionally workspace-relative
  Markdown paths to check for consistency. Saved paths are hints to the
  reviewer, **not** automatic coverage of implementation changes. A clean plan
  review is not implementation approval.
- The reviewer may read/search/list surrounding files, but cannot edit, run
  shell commands, call other agents, or change jj state. This is a read-only
  tool boundary, not an OS sandbox.
- The result is `clean`, `revise`, or `blocked`, with nested usage included in
  the parent session. A concurrent edit or changed pinned revision invalidates
  the verdict. Material findings need rework before the requested checkpoint;
  failures and stale results remain unverified.

The review budget is per kind and per user turn. Attempts are persisted before
model dispatch; reloading an interrupted attempt cannot replay it. On the final
round, the reviewer must call work good enough only when no material issue
remains, or reject the approach with concrete rework. There is no automatic
retry, stop gate, plan-readiness reminder, off-ancestry obligation ledger, or
runtime jj-description stop check. Agent guidance still requires jj titles and
bodies; explicit implementation review checks selected descriptions before
spending.

`action: blocked` reports an actual pause or dependency without a model call;
`action: describe` repairs only the current jj change's title/body in plan mode.
Neither action creates a stop gate. The existing code-review skill remains
available for manual use. Previous
`auto-review-state-v1` session entries are ignored by the explicit reviewer;
existing session and jj work are not deleted or rewritten.
