# Plan Mode Extension

Exploration mode. Code writes are blocked; `.md` writes and durable plan bookkeeping are allowed.

## Usage

- `/plan` or `Ctrl+Alt+P` — toggle plan mode
- `--plan` flag — start in plan mode

## Behavior

**Blocked:**
- `write` / `edit` to non-`.md` files
- Destructive bash commands (rm, mv, git commit, etc.)

**Allowed:**
- `write` / `edit` to any `.md` file
- Read-only bash commands (cat, grep, git log, etc.)
- Available read-only tools (read, code_nav, semantic_search, etc.)
- `goal_plan` for durable plan bookkeeping (not permission to implement the plan)
- `auto_review` for read-only review and bounded feedback; its `describe` action
  can repair title/body metadata only for the current jj change, without
  enabling general jj mutations or non-Markdown writes

## Plan storage

A small task may skip a plan. When an attached goal needs durable planning, `goal_plan` maintains it in the shared workflow SQLite database; Markdown displays are views, not a second authority. Existing plans remain authoritative for their scope; read needed full details once per revision while available in context rather than repeating identical `goal_plan show` calls. Drafts are not approval; actual user acceptance is referenced before activation.

Without an attached goal, Markdown drafts use `plans/` under the session's working directory, never a temporary directory. Attach a goal to use durable SQLite plans.
