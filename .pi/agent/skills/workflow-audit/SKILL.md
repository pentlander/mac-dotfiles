---
name: workflow-audit
description: Analyze Pi session history, compaction, tool usage, background polling, interaction friction, Fish history, and cmux adoption to periodically optimize the user's development workflow. Use when asked for a workflow audit, productivity review, session analysis, context-efficiency review, or comparison with an earlier audit. Produces sanitized evidence and a reviewable plan; never changes workflow configuration unless separately requested.
---

# Workflow Audit

Measure the workflow before recommending changes. This skill is read-only: do not edit extensions, shell configuration, terminal settings, or project files while performing an audit.

## Run the collector

Resolve paths relative to this `SKILL.md`, not the current project directory.

For a routine audit of the last 30 days:

```bash
node <skill-dir>/scripts/audit.mjs --days 30
```

For specific sessions, repeat `--session` with a session ID, unique ID prefix, or JSONL path:

```bash
node <skill-dir>/scripts/audit.mjs \
  --days 30 \
  --session <id-or-path> \
  --session <id-or-path>
```

Use `--no-save` for a dry run and `--json` when machine-readable details are useful. The default saved outputs are:

```text
~/.local/state/pi-workflow-audit/<timestamp>/audit.json
~/.local/state/pi-workflow-audit/<timestamp>/report.md
~/.local/state/pi-workflow-audit/latest.json
~/.local/state/pi-workflow-audit/latest.md
```

The collector compares a saved run with the previous `latest.json` when the window lengths match. It never writes raw prompts, shell commands, tool arguments, tool output, or credential values.

## Interpret the results

Read [references/metrics.md](references/metrics.md) before interpreting a report.

1. State the audit window, data sources, and limitations.
2. Separate exact global deduplication from lineage-delta session rankings.
3. Identify at most five high-impact findings, each tied to a metric.
4. Distinguish expected tool failures (tests, probes) from workflow failures.
5. Compare normalized rates, not only raw totals, when a baseline exists.
6. Account for Fish history deduplication and the absence of duration/exit data.
7. Treat continuation and correction classifications as indicators requiring judgment.
8. Do not quote or reconstruct sensitive shell history or private prompt contents.

## cmux and goal switching

When cmux is present, evaluate the intended model:

```text
cmux workspace group = project/repository
cmux workspace       = goal
jj workspace         = working directory for that goal
cmux surfaces        = Pi and Fish
```

Check whether goal switching preserves separate Pi sessions and jj workspaces. When the goal registry is present, use aggregate status counts to assess active, parked, completed, and errored goals without reporting goal names or paths. Prefer native cmux workspace, split, sidebar, status, progress, and notification UI over in-terminal multiplexer bars.

Assess the sanitized semantic event bridge between sibling Fish and Pi surfaces rather than recommending screen scraping. Relevant events include:

- PR created, updated, or merged by `jpr`/`jmrg`.
- Current jj change switched.
- External run launched or completed.
- A parked goal becoming ready.

Events should contain identifiers and outcomes only, remain outside model context until the next user turn, and never include arbitrary command lines, terminal output, or credentials.

## Recommendations

Produce a ranked plan with these categories when relevant:

1. Session and context boundaries.
2. Goal/workspace concurrency.
3. External-run monitoring and notification routing.
4. Duplicate calls and tool-output pressure.
5. jj/PR workflow boundaries.
6. Shell history safety.
7. cmux native automation.

For each recommendation include:

- Evidence.
- Expected benefit.
- Risk or trade-off.
- Smallest reversible experiment.
- A measurable success criterion.

Prefer one or two experiments between audits. Do not propose unlimited autonomous continuation. Do not recommend multiple mutating Pi sessions in the same jj workspace.

## Periodic cadence

Run every two to four weeks and after major workflow changes. Compare against the previous same-length window. If the data is sparse, extend the window rather than drawing strong conclusions.

At the end, ask which recommendation the user wants to implement. Do not implement it as part of the audit unless the user explicitly asks in a separate step.
