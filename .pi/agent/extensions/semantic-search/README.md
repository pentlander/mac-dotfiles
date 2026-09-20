# Semantic search

`semantic_search` wraps the local `code-search search --json` command. CodeRankEmbed indexing and ranking stay in the native CLI; no classification or additional model requests are introduced.

## Opt-in source

Set `includeSource: true` to append complete current-file line spans beside ranked search locations. Omit it (or use `false`) to retain the existing table and result details. Queries, multi-query deduplication, scores, ordering, filters and indexing behavior are unchanged.

The source reader is shared with `tree-sitter-nav/source-excerpts.ts`:

- Up to five excerpts, in result order; fully covered duplicate/nested ranges are not repeated.
- Whole spans only: 120 lines and 8 KiB per excerpt; 400 lines and 16 KiB across the source section, including labels/notices.
- Five source-file reads at most, each at most 1 MiB. File descriptors use nonblocking/no-follow flags with regular-file, UTF-8, binary and best-effort version checks.
- Paths resolve from the native CLI's workspace root, not the process cwd. Canonical paths must remain inside the requested directory, including when the caller searches another repository or a subdirectory. Symlink escapes are omitted.
- Missing end lines are explicitly omitted, not guessed as one-line definitions. Incompatible JSON shapes fail visibly rather than silently pretending there were no results.
- Missing/changed files, stale out-of-file ranges and source/output limits produce explicit omission counts/reasons. Large parents can be skipped while smaller nested spans are included.
- Source mode reserves notice space within the combined 2,000-line/50-KiB output cap. Default table truncation is unchanged.

**Not a snapshot guarantee:** excerpts are current file lines at indexed locations. Lookup-time timestamps and descriptor checks detect common changes, but the backend does not supply an indexed content hash. They cannot prove that cached positions refer to the same symbol, detect every concurrent filesystem race, or eliminate a same-size/timestamp restoration. Use `code_nav` or `read` to verify suspicious locations. No index contents or saved history are changed by source expansion.

`details.source` reports included excerpts, ranges covered by earlier excerpts, omissions and reasons. Null omission counts mean the source target was unavailable. No source details are added on the default path or for empty/failed searches.

## Validation

Run `node --test .pi/agent/extensions/semantic-search/test-source-excerpts.mjs .pi/agent/extensions/tree-sitter-nav/test-code-nav-source.mjs` from the dotfiles root. Most tests use local controlled CLI output; one invokes real native semantic indexing/search with a disposable `CODE_SEARCH_DB`. The embedding model must already be installed. No provider/model API calls are made by these tests.
