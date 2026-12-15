---
name: code-review
description: "Review a specified jj change without modifying implementation or tests. Requires a jj change ID; if none is provided, ask which change to review. First report correctness issues and missing tests, then suggest simplifications and refactorings, then tighten added comments and update the jj description."
compatibility: Requires a Jujutsu (jj) workspace.
---

# Code Review

Review the jj change identified by the user and report findings.

## Required input

Expect one jj change ID, for example:

```text
/skill:code-review abcdefgh
```

Do not silently default to `@`. If the user did not provide a change ID, stop and ask which change they want reviewed. You may show a short `jj log` list of likely changes to help them choose, but do not begin the review until they select one.

Resolve the supplied ID before reviewing. If it matches no change or multiple changes, ask the user to provide an unambiguous change ID. Store the resolved, full change ID and use it explicitly in every revision-sensitive `jj` command.

Do not modify implementation code, test code, configuration, generated files, or documentation. The only permitted modifications are:

1. Removing or tightening prose comments added by the selected change
2. Updating the selected change's jj description at the very end

Do not implement findings, add tests, apply refactorings, run autofixers, or run `jj new`.

## Explicit read-only review

When invoked at an explicit checkpoint by the `auto_review` extension, use **read-only mode**. The calling agent supplies explicit, resolved full jj change IDs and pinned commit snapshots for work in its current scope; this is not permission to choose unrelated changes or silently default to `@`. Review each supplied change independently. The pinned diff and description replace revision-sensitive shell queries; use read/search tools for relevant surrounding code and repository instructions.

In this mode, do not modify anything, including comments or jj descriptions, and do not run tests. Apply sections 1–3 as a review checklist. For sections 4–6, report proposed added-comment cleanup, a suitable title and substantive description body, and recommended checks for the calling agent to apply and verify. Do not claim cleanup or checks were performed. The calling agent, not the reviewer, addresses findings and requests re-review. A clean review is not user approval to implement a plan, expand scope, publish, or perform destructive actions.

Return the extension's structured verdict and report, retaining the report order below inside the report. Use `revise` for actionable feedback, `blocked` for insufficient evidence, and `clean` only when no actionable findings remain. Manual `/skill:code-review <change-id>` behavior is unchanged.

## 1. Establish scope

1. Read the repository instructions.
2. Resolve the supplied change ID to exactly one change. Record both that full ID and the original working-copy change ID.
3. Record the initial `jj status`. Inspect the selected change with `jj diff -r <change-id> --summary` and `jj diff -r <change-id>`. Read its description with `jj log -r <change-id> --no-graph` when useful.
4. If the user supplied a narrower scope, honor it. Otherwise review the selected change's entire diff plus enough callers, implementations, types, and tests to understand its behavior.
5. Discover the project's test conventions and relevant commands, but do not run commands that format, generate, update snapshots, autofix, or otherwise alter files.

If this is not a jj workspace or the selected change's diff is empty, stop and explain what is missing. Do not update a description for an empty change.

## 2. Correctness and missing tests first

Review for concrete, user-visible or operational issues before considering style:

- Incorrect logic, broken invariants, and behavior that does not meet the change's apparent intent
- Missing handling for boundaries, malformed input, errors, partial failure, cancellation, cleanup, or state transitions
- Unsafe concurrency, security problems, compatibility regressions, and mismatches between callers and callees
- Silent failures or misleading diagnostics
- Missing tests for changed behavior, especially regressions and important edge cases

Trace relevant code rather than judging the diff in isolation. Prioritize high-confidence findings; do not invent hypothetical requirements.

For each issue, report:

- Severity and a concise title
- Exact file and line
- Why it is a problem and when it occurs
- The smallest credible fix
- A focused test that should be added, including the setup, behavior, and expected result

Do not implement the fix or test.

You may run focused tests only when they are known not to modify tracked files or snapshots. Record the command and result. If unsure whether a command is non-mutating, do not run it; recommend it instead.

### One instance of a recurring class?

A local patch to a recurring problem invites the next instance. For each fix in the change, ask:

- Does the same defect have siblings: other call sites, handlers, configurations, or copies with the same shape that this change leaves as they were?
- Has it been fixed before? Check the history of the touched files and of the symptom (`code-search commits`, `jj log`, `git log -S`) where commands are available. A second or third fix of one symptom is a finding in itself.
- Why did tests and monitoring miss it, and which test or check would catch the next instance?
- What would make the class impossible: one shared helper instead of copies, a type or constructor that cannot represent the bad state, a check at the boundary, a lint or test over every instance?

For new code, check that the change does not add another copy of existing code. When the pinned evidence includes a duplicate-code scan, treat each finding the change creates or extends as a candidate: recommend reusing or extending the existing helper, or unifying the copies in the same change. When there is no scan, look for the obvious existing helper by name before accepting a new one. Outside automatic review, `code-search dupes <project directory> --changed=<change-id>-` produces the same scan.

Report a recurring class with the systematic fix first, with its rough size, and the local patch as the fallback. Do not report it when the systematic fix is speculative or much larger than the problem; say so in one line instead.

## 3. Simplifications and refactorings second

After completing the correctness review, inspect the changed code and nearby code for:

- Unnecessary branches, state, indirection, allocation, or abstraction
- Duplicate logic that can be expressed once without obscuring intent
- Overly broad interfaces, weak names, and avoidable type conversions
- Dead code and defensive checks made redundant by established invariants
- A direct, idiomatic approach that is easier to read and maintain

Only report suggestions that materially improve clarity, safety, or maintainability. Preserve behavior, avoid speculative frameworks and unrelated cleanup, and do not trade straightforward code for clever brevity.

For each suggestion, cite the exact file and line, explain the benefit, and outline the proposed shape without editing the code. Keep lower-value style preferences out of the report.

## 4. Tighten added comments

Inspect only comments added by the selected change. Remove comments that:

- Merely narrate or restate the code
- Repeat information already clear from names and types
- Describe the editing process rather than the enduring reason
- Are too verbose or likely to become stale

Tighten useful comments so they explain only non-obvious rationale, invariants, constraints, or tradeoffs. Preserve required API documentation and do not alter directives, annotations, doctests, examples, lint suppressions, generated markers, or other comments with machine-visible or behavioral meaning. Do not modify unrelated pre-existing comments.

If the selected change is not the working-copy change, do not switch revisions or rewrite the change without confirmation. Ask the user before running `jj edit <change-id>` so the permitted comment cleanup can be applied. Record the original working-copy change ID and return to it afterward with `jj edit <original-change-id>`.

After editing comments, inspect `jj diff -r <change-id>` and confirm that no executable code, tests, configuration, documentation, whitespace outside those comments, or generated content changed. Do not run a formatter.

## 5. Update the jj description last

Base the description on the final selected-change diff and apply it explicitly with `jj desc -r <change-id> -m` using this format:

```text
Descriptive title summarizing what the change does

Description body explaining what changed and why.
```

Always include both the title and body, separated by a blank line. Keep the title concise and descriptive. Do not use conventional-commit prefixes such as `feat:`, `fix:`, or `refactor:`. Make the body specific enough to explain the motivation and important implementation or testing details without listing every file.

For example:

```bash
jj desc -r '<change-id>' -m 'Handle interrupted uploads without leaking temporary files

Clean up partial uploads on cancellation and cover the cancellation and retry paths so interrupted requests cannot leave stale state.'
```

The description must summarize the actual change, not unimplemented review suggestions.

## 6. Verify the allowed modifications

Run `jj status`, `jj diff -r <change-id> --summary`, and `jj diff -r <change-id>` again. Compare them with the initial state. Verify that file-content differences introduced by this review are limited to removing or tightening comments that were already added by the selected change. The selected change's jj description may also differ. If the review temporarily edited another change, verify that the original working-copy change is checked out again.

If anything else changed unexpectedly, report it clearly and do not attempt cleanup without the user's permission.

## Report order

1. **Correctness findings and tests to add**, ordered by severity, including recurring classes and new copies of existing code
2. **Simplifications and refactorings**
3. **Comments removed or tightened**
4. **Checks run or recommended**
5. **Final jj title**
6. **Allowed-modification verification**

If a section has no findings, say so briefly rather than manufacturing issues. Keep findings actionable and cite file paths and line numbers.
