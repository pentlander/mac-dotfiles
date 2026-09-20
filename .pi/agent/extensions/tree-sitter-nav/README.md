# Code navigation and text search

`index.ts` registers `code_nav`, `find_identifiers` and `string_search`.

## Compact string-search output

`string_search` uses ripgrep's native `--heading --with-filename` output. Each file path appears
once above its results, including single-file searches. Paths inside the working directory remain
relative; paths outside it remain absolute:

```text
src/client.ts
10-context before a match
11:matching source text
12-context after a match
--
30:another match

src/server.ts
8:a match in another file
```

`:` marks matching lines; `-` marks context lines. `--` separates nonadjacent context groups.
This is formatting, not relevance filtering: it retains the search's matching text, context,
line numbers and file identities. Paths inside the source text are not stripped or rewritten.
Match counts exclude headings, context-only lines and separators.

Existing search options, ignores and binary-file behavior are unchanged. `maxResults` maps to
ripgrep's per-file `--max-count`; requested trailing context can contain additional matches.
The existing 2,000-line / 50 KiB output limits still apply, with explicit truncation notices.
Headings count toward the line limit, so the formatting is lossless before those existing caps,
not a promise of unlimited or identical visible result counts at a cap.

No model calls or context-management mode changes are involved. Use `/reload` in an existing Pi
session to load changes to the extension; newly started sessions load it normally. Previously
saved tool results are not reformatted.

## Tests

Run `node --test test-string-search.mjs` from this directory. The tests load the registered tool
and execute real ripgrep against temporary fixtures. They compare structured match/context records
with ripgrep's JSON output and cover grouping, single-file searches, overlapping and separated
context, unusual filenames, source-embedded paths, CRLF, empty lines, filters, limits and errors.
The test loader uses the installed Pi package and requires `rg` on PATH.
