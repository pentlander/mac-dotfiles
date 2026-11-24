# Code navigation and text search

`index.ts` registers `code_nav` and `find_identifiers`. Literal text search is left to `rg` in bash; nothing blocks grep or rg.

## Bundle source with navigation

Set `includeSource: true` on `code_nav` to retrieve definitions in the same call as their
locations, for example:

```json
{"path":"src/client.ts","namePattern":"^connect$","includeSource":true}
```

The default remains navigation-only. `outline` and `symbols` expand listed definitions in
output order; `inspect` expands its target, and `scope` expands the innermost definition.
Excerpts contain filenames, original line numbers and complete source **line spans** (not
byte-exact AST slices). Nested or same-line ranges already covered by an excerpt are not repeated.
Oversized definitions are skipped, so a large class can still yield smaller method excerpts.

Limits are fixed: five excerpts, 120 lines / 8 KiB per excerpt, and 400 lines / 16 KiB for
the source section. The combined result stays within 2,000 lines / 50 KiB; source mode reserves
a little space for notices. At most five files are read, each at most 1 MiB. Headers, line
numbers and notices count toward output budgets. Source omissions are summarized explicitly;
use `read` with the navigation path/range or narrow `namePattern`/`kind` for missing source.

This changes only the extension, not the native parser. The current `code-search symbols`
command ignores `--json`, so a strict adapter accepts its tested text heading/range formats.
Ambiguous, unsupported or truncated formats produce a source-omission notice rather than
inferred locations. Source reads are restricted to the requested file or directory; symlinks
escaping a directory are not expanded. Invalid ranges, unreadable/non-UTF-8/binary files and
detected file changes also omit source. File modification checks are best-effort: the native
CLI supplies no snapshot identity, so this is **not an atomic snapshot**. Normal code review
and re-reading before editing still apply.

There are no model calls, persistent source caches or relevance judgments. This can eliminate
a follow-up `read` for small definitions, but no end-to-end latency improvement has yet been
measured. Use `/reload` to load the new option in an existing Pi session.

## Tests

Run `node --test test-code-nav-source.mjs` from this directory.
The source tests exercise the registered tool with the real `code-search` CLI and temporary
fixtures, plus failure cases for the compatibility adapter and bounded reader. They cover
unchanged defaults, filters/actions, nested ranges, source fidelity, output/read caps and
explicit omissions. `code-search` must be on PATH.
