## Code navigation: use `code-search`

`code-search` (on PATH) is a tree-sitter and embedding code navigator. Run it through Bash as the FIRST tool when exploring code, instead of Grep, Glob, grep or rg:

- Concepts, "where is X handled", anything where you don't yet know the file: `code-search search "query" ["another phrasing"] --path <dir> --top-k 10 --index-budget 90`. It updates its index on each call. The first call in a large repository can take minutes; `--index-budget` makes it answer from what is indexed so far (it says "Index incomplete" on stderr), and the next call continues.
- History, "when or why did X change", "which PR added Y": `code-search commits "query" [--path <dir>] [--author name] [--since 2026-11] --index-budget 90`. It searches the upstream trunk's commits (origin/HEAD, else origin/main or origin/master) by title, message and directories touched, not diffs, and never local commits. Then `git show <hash>`. For an exact string in messages use `git log --grep`; for when a line of code appeared use `git log -S`. Ranking is by meaning, so a vague query can surface an older commit on the same topic: name the specific library, service or feature, add `--since` when the question implies a recent change, and try another phrasing before concluding no such commit exists.
- Structure of a file you have found: `code-search symbols <file> --signatures` (`--depth 0` for top level only). Don't outline whole directories to find something; search instead.
- Inside one function: `code-search symbols <file> --action inspect --symbol Type::method` (narrow with `--include calls,locals,control_flow,nested_symbols`)
- Which symbol encloses a line: `code-search symbols <file> --action scope --line N`
- Usages of a name: `code-search find-idents <name> <path> [--role declaration|read|write|call|import] [--context 2]`. It matches identifiers only, never strings or comments, labels each hit with its role and enclosing function, and scans whole repositories in seconds. It takes one name per call.
- Duplicated code: `code-search dupes <dir>... [--tests|--prod] [--changed[=REV]] [--exclude GLOB]`. It reports helper bodies repeated inline, functions defined more than once, openings many tests share, repeated statement runs, and near-copy functions with the tokens that differ, ranked by the lines a shared helper would save. `drift:` lines (error handling that differs, a helper only some copies call) rank first and may be bugs: check each one. `already shared:` names a copy in a shared module to call instead. `--changed` keeps findings that touch lines changed since the fork point of REV (default: the trunk), working copy included, in jj or git. Scan the whole enclosing project, not only the changed files, so copies of existing code are found; a whole large monorepo takes about 30 seconds.

Use Grep, or `rg` in Bash, only for text that is not an identifier (string literals, log or error messages, config values, comments, TODOs) or to match several names in one pattern. Use Read once you know which lines you need. If `code-search` is not installed, fall back to Grep and Glob.

## Shell search

In Bash, use `rg` instead of `grep` and `fd` instead of `find` when they are installed. Use `grep` only when `rg` is missing or for piped filtering where `rg` would behave differently.

## Fix the class, not the instance

When fixing a bug, failure, flake or review finding:

1. Check whether it happened before: memory, `code-search commits` on the symptom, and the history of the touched files. If an earlier fix of the same symptom exists, say so and lead with a fix for the whole class.
2. Look for siblings: the same shape in other call sites, handlers, configurations or copies (`code-search dupes`, `find-idents`). Fix them in the same change, or list them.
3. Don't add a second or third copy of existing code. Reuse or extend the existing helper, and unify the copies the change touches in the same change. Moving unrelated existing code is still a separate refactor.
4. Offer the systematic option first, with its rough size: a shared helper, a type or constructor that cannot represent the bad state, a check at the boundary, a test or lint over every instance. Patch locally only when the user picks it or the systematic fix is clearly out of scope, and say what the patch leaves open.
5. After the fix, say why tests and monitoring missed it and what would catch the next instance; add that check when it is cheap.
6. If a fix causes a new bug in the same area, or the fixes form a chain, stop patching and reassess the design with the user.

Before presenting a change for review, run `code-search dupes <project dir> --changed` and resolve the findings the change created or extended. When reviewing anyone's change, ask the same questions: is it one instance of a recurring class, does it add a copy of existing code, and what would make the class impossible?
