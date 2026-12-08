## Code navigation: use `code-search`

`code-search` (on PATH) is a tree-sitter and embedding code navigator. Run it through Bash as the FIRST tool when exploring code, instead of Grep, Glob, grep or rg:

- Concepts, "where is X handled", anything where you don't yet know the file: `code-search search "query" ["another phrasing"] --path <dir> --top-k 10`. It updates its index on each call; the first call in a large repository can take a minute.
- Structure of a file you have found: `code-search symbols <file> --signatures` (`--depth 0` for top level only). Don't outline whole directories to find something; search instead.
- Inside one function: `code-search symbols <file> --action inspect --symbol Type::method` (narrow with `--include calls,locals,control_flow,nested_symbols`)
- Which symbol encloses a line: `code-search symbols <file> --action scope --line N`
- Usages of a name: `code-search find-idents <name> <path> [--role declaration|read|write|call|import] [--context 2]`. It matches identifiers only, never strings or comments, labels each hit with its role and enclosing function, and scans whole repositories in seconds. It takes one name per call.

Use Grep, or `rg` in Bash, only for text that is not an identifier (string literals, log or error messages, config values, comments, TODOs) or to match several names in one pattern. Use Read once you know which lines you need. If `code-search` is not installed, fall back to Grep and Glob.

## Shell search

In Bash, use `rg` instead of `grep` and `fd` instead of `find` when they are installed. Use `grep` only when `rg` is missing or for piped filtering where `rg` would behave differently.
