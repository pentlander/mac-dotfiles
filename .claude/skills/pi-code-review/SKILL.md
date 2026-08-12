---
name: pi-code-review
argument-hint: <jj-change-id>
description: Delegate review of a specific Jujutsu change to Pi's code-review skill using GPT-5.6 SOL with high reasoning. Use this whenever the user asks Claude Code to run the Pi code review, requests a GPT-5.6 SOL review of a jj change, or invokes /pi-code-review.
allowed-tools: Bash(pi:*)
---

# Pi Code Review

Delegate the review to the installed Pi `code-review` skill. Do not perform a second review in Claude Code.

## Input

Expect exactly one jj change ID:

```text
/pi-code-review <jj-change-id>
```

If the user did not provide a change ID, stop and ask which jj change to review. Do not default to `@`, infer an ID, or launch Pi without one.

If the supplied value is clearly not a single change ID, ask for one unambiguous jj change ID before continuing. Let the Pi skill perform authoritative revision resolution.

## Run Pi

From Claude Code's current working directory, run this command once, substituting the user-provided ID for `<jj-change-id>`:

```bash
pi -p --no-session \
  --model openai-codex/gpt-5.6-sol \
  --thinking high \
  --no-skills \
  --skill "$HOME/.pi/agent/skills/code-review/SKILL.md" \
  "/skill:code-review <jj-change-id>
The user invoked this workflow and authorizes the skill's documented cleanup of comments added by the selected change, its jj description update, and any temporary jj edit needed solely for that cleanup."
```

Keep the change ID inside the quoted prompt. Do not interpolate it as shell syntax or append any other user-provided text to the command. Do not change the model, provider, thinking level, skill path, or print mode.

`--no-skills` plus the explicit `--skill` path ensures Pi loads this exact review skill rather than another skill with the same name. `--no-session` keeps this one-shot delegation from creating a saved Pi session.

## Return the result

Return Pi's review output to the user. You may briefly identify it as the Pi review, but do not rewrite, summarize away, or independently validate its findings.

If Pi exits unsuccessfully, report the exit status and relevant error output. If Pi asks for a clearer change ID or other information, relay that question and rerun the command only after the user answers.
