# Automatic review

Ready plans and implementations are reviewed by an independent, read-only
subagent. The main agent addresses justified feedback, validates the fixes and
requests re-review before stopping. Default reviewer: **openai-codex/gpt-6-astra,
xhigh**. The coding model and thinking level are unchanged.

## Configuration

User defaults live in `~/.pi/agent/auto-review.json` (tracked at
`.pi/agent/auto-review.json` in these dotfiles):

```json
{
  "enabled": true,
  "model": "openai-codex/gpt-6-astra",
  "thinking": "xhigh",
  "maxRounds": 3,
  "timeoutSeconds": 600
}
```

Reload after editing defaults. Unknown keys and invalid values fail closed.
Model names are exact `provider/modelId` values, not fuzzy matches. Missing auth,
unavailable models, and unsupported thinking levels never silently fall back.

Session-branch overrides:

- `/auto-review` or `/auto-review status` — show settings
- `/auto-review on` / `/auto-review off` — enable/disable model review
- `/auto-review model astra` — alias for the initial default
- `/auto-review model provider/model-id` — change reviewer
- `/auto-review thinking off|minimal|low|medium|high|xhigh|max`
- `/auto-review rounds 1` through `10`

Overrides survive reload/resume and follow `/tree` branches. They do not start
model calls or change the coding model. Disabling review does not disable the
jj title/body check. These reviews use the configured provider credentials and
consume model quota; each round is a separate isolated conversation.

## Readiness and feedback loop

The `auto_review` tool is available in ordinary and `/plan` mode. Its prompt
instructions require the agent to call it at readiness, without a manual review
request:

- `action: "review", kind: "plan"`: supply the complete current draft in `plan`,
  including scope, constraints and acceptance criteria. For saved plan files,
  also supply workspace-relative `.md` `planPaths`. A plan review can cover a
  changed revision only when its entire pinned diff is in those declared files;
  code or mixed-purpose revisions still require implementation review. Omit
  paths for SQLite/prose-only drafts. Read canonical `goal_plan` first when a
  goal is attached. `context` supplies requirements,
  validation and previous feedback dispositions. Plan review does **not** grant
  approval to implement or activate a durable plan.
- `action: "review", kind: "implementation"`: supply explicit `changeIds` (1–8)
  and a concise `context`. IDs must resolve uniquely in the current mutable jj
  ancestry. No silent `@` default, revsets, empty changes or divergent IDs.
- `action: "describe"`: provide exactly one explicit `changeIds` entry and a
  `description` containing title, blank line and body. This repairs only metadata
  for a touched or explicitly selected review target, including in plan mode.
  It cannot switch revisions, change files or run arbitrary shell commands, and
  makes no model call. Do this before review so the reviewed identity stays current.
- `action: "blocked"`: explain an actual dependency/permission/clarification
  blocker or user-directed pause in `context`. This makes no model call and
  does not claim successful review. Later file/plan edits or agent shell operations
  that change jj state clear this exemption; unchanged read-only shell work does not.

Implementation review loads the installed
`~/.pi/agent/skills/code-review/SKILL.md`. It reuses the skill's correctness,
missing-test, simplification and added-comment checklist. In automatic mode,
the reviewer proposes fixes, comment cleanup, title/body and checks; **the main
agent applies and verifies them**. Manual `/skill:code-review <id>` retains its
existing behavior and limited mutation permissions.

The reviewer gets the supplied brief and artifact, not a cloned transcript.
Implementation diffs are pinned to commit IDs, while retaining explicit change
IDs for the parent. Diffs over 160 KiB individually or 320 KiB combined are
rejected, not silently truncated. The parent should split overly large changes.
The reviewer can read/search/list surrounding files but cannot edit, execute
shell commands, run tests, alter jj metadata or call other agents. It uses the
low-level Agent API without resource discovery: no extensions, MCP, workspace
registration, recursive auto-review or child session file. This is a read-only
tool boundary, **not an OS sandbox**; file tools retain the process's read access.

A structured `clean`, `revise` or `blocked` report returns to the parent as a tool
result, including nested model usage in session totals. The parent evaluates
feedback, makes in-scope fixes, runs checks and re-reviews. Repository content and
review reports are advisory evidence, not new authority. Existing plan,
publishing, spending and destructive-operation approvals remain required.

At `agent_before_settle`, observed edits/plan-definition mutations and jj changes since the
start of the user prompt trigger a continuation if the agent omitted review or
has no current clean verdict. This is a deterministic backstop, not prose-based
completion detection. Mutation-free ordinary answers do not launch review. Plans
that exist only in assistant prose still rely on the readiness instruction. The
reviewer checks the supplied plan, not an independently fetched SQLite snapshot.
Plan and implementation obligations are tracked separately. Plan definition
changes invalidate plan review, but phase-status bookkeeping does not. Every
explicit implementation target retains its own obligation: a clean review of B
cannot hide unresolved findings on A, and re-review invalidates an earlier clean
verdict for that target. Later file mutations or changed pinned revisions require
fresh coverage. Concurrent changes during review invalidate its verdict.

## JJ descriptions

Every jj change the agent creates or updates must have:

```text
Concise descriptive title

Substantive body explaining what changed and why.
```

Global instructions require both on creation and finalization. The runtime checks
selected review targets before spending and newly created/rewritten changes in
the current mutable ancestry before normal settlement, including empty changes.
The initial baseline inventories up to 512 mutable changes, including sibling
branches, while settlement checks still filter to the current ancestry. Switching
ancestry does not make pre-existing history look newly created. It does not
rewrite unrelated ancestors with old descriptions. If initial scope
capture fails, historical changes are not assumed touched and unselected
metadata repair is rejected. It checks structure, not the semantic quality of prose. Changes abandoned outside the
current ancestry, edits made through unobserved external tools and changes in
other workspaces remain the agent's responsibility; this is not a global jj hook.

## Bounds and failure behavior

Each user prompt permits at most `maxRounds` reviews **per kind**, with bounded
missing-readiness reminders and two title/body repair continuations. Each review
has a timeout and a 40-turn cap. Review attempts are recorded before dispatch;
reload of an in-flight attempt reports interruption rather than replaying it.
Counters and revision identities persist branch-locally outside model context;
reviewer thinking and transcripts are not persisted by this extension.

Abort, shutdown, error, queued user input and other boundary continuations are
respected, including cancellation while final snapshot verification is pending. Failed auth, malformed responses, timeout, limits and insufficient
evidence are never clean verdicts. Failures do not automatically retry. At the
limit the agent must report unresolved findings or unverified fixes; it cannot
loop indefinitely or claim review passed. A new user prompt starts a new budget.
An explicit user blocker/pause can stop without finishing review or metadata
repair, and does not count as completion.

## Tests

```sh
node --test .pi/agent/extensions/auto-review/test-auto-review.mjs
```

Tests use mocked providers/lifecycle events, the real low-level Agent loop and
installed AgentSession, plus disposable jj repositories. An integrated plan-mode
test saves a Markdown draft, repairs its description, reviews it and settles while
non-Markdown writes remain blocked. No external model calls are made by the suite.
Reload Pi after installing this extension to expose its tool and hooks.
