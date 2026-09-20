/**
 * Tree-sitter Code Navigation Extension
 *
 * Provides `code_nav`, `find_identifiers`, and `string_search` tools.
 * `code_nav` and `find_identifiers` delegate to the standalone `code-search` Rust CLI.
 * `string_search` calls `rg` directly.
 */

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatSize,
  truncateHead,
  isToolCallEventType,
} from "@mariozechner/pi-coding-agent";
import { StringEnum } from "@mariozechner/pi-ai";
import { Text } from "@mariozechner/pi-tui";
import { Type } from "@sinclair/typebox";
import { resolve, sep } from "node:path";
import { statSync } from "node:fs";
import { execFile, execFileSync } from "node:child_process";
import { parse as parseShell } from "shell-quote";
import { appendSourceExcerpts, type SourceDetails } from "./source-excerpts.js";

const CODE_SEARCH_BIN = "code-search";

function runCodeSearch(args: string[], cwd: string): { stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(CODE_SEARCH_BIN, args, {
      cwd,
      encoding: "utf-8",
      maxBuffer: 10 * 1024 * 1024,
      timeout: 60_000,
    });
    return { stdout, stderr: "" };
  } catch (err: any) {
    return {
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? err.message ?? String(err),
    };
  }
}

const MAX_DIR_FILES = 200;
const MAX_DIR_FILES_FILTERED = 10000;

export default function (pi: ExtensionAPI) {
  // ── code_nav tool ────────────────────────────────────────────────────

  const CodeNavParams = Type.Object({
    path: Type.String({ description: "File or directory path to analyze" }),
    action: Type.Optional(
      StringEnum(["symbols", "outline", "inspect", "scope"] as const, {
        description:
          'Action: "outline" (default) for structure, "symbols" for a flat definition list, "inspect" for control flow and operations inside one symbol, or "scope" for the enclosing symbol breadcrumb at a line.',
      }),
    ),
    kind: Type.Optional(
      Type.String({
        description:
          'Filter by symbol kind: "function", "method", "class", "interface", "type", "enum", "struct", "trait", "impl", "module", "section", "variable", "constant", "property", "resource", "data", "block"',
      }),
    ),
    namePattern: Type.Optional(
      Type.String({
        description: "Regex pattern to filter symbols by name (e.g. \"^Get\" or \"Handler$\" or \"usage.*report\"). Already case-insensitive — do NOT use (?i) inline flags.",
      }),
    ),
    signatures: Type.Optional(
      Type.Boolean({
        description: "Include function/method signatures with parameter types (default: false)",
      }),
    ),
    includeSource: Type.Optional(
      Type.Boolean({
        description: "Append current source lines for up to 5 definitions (default: false). Whole spans only: 120 lines/8 KiB each, 16 KiB/400 lines total, within the tool output cap. Oversized/unavailable source is explicitly omitted. Inspect expands its target; scope expands the innermost symbol.",
      }),
    ),
    line: Type.Optional(
      Type.Integer({
        minimum: 1,
        description: "1-based source line. Required for scope; use instead of symbol for inspect.",
      }),
    ),
    column: Type.Optional(
      Type.Integer({
        minimum: 1,
        description: "Optional 1-based source column for an exact scope lookup.",
      }),
    ),
    symbol: Type.Optional(
      Type.String({
        description: 'Exact or qualified symbol to inspect, e.g. "Type::method". Use instead of line.',
      }),
    ),
    depth: Type.Optional(
      Type.Integer({
        minimum: 0,
        maximum: 10,
        description: "Maximum matched-node depth for inspect (default: 3).",
      }),
    ),
    include: Type.Optional(
      Type.Array(
        StringEnum(["control_flow", "calls", "locals", "nested_symbols"] as const),
        {
          description: "Inspect categories to include (default: all).",
        },
      ),
    ),
  });

  interface CodeNavDetails {
    path: string;
    action: string;
    isDirectory: boolean;
    language?: string;
    symbolCount: number;
    fileCount?: number;
    truncated?: boolean;
    parseTimeMs?: number;
    source?: SourceDetails;
  }

  pi.registerTool({
    name: "code_nav",
    label: "Code Nav",
    description: `Analyze code structure using tree-sitter. Extract symbols (functions, classes, methods, types, etc.) from source files.

For a single file: returns all symbols with line numbers and optional signatures.
For a directory: returns top-level symbols across all supported files (max ${MAX_DIR_FILES} files, or ${MAX_DIR_FILES_FILTERED} when filtering by kind or namePattern).

Use "outline" action (default) for a hierarchical tree view and "symbols" for a flat definition list.
Use "inspect" with exactly one of "line" or "symbol" to look inside a function or other symbol. It shows nested control flow, calls, local bindings, and nested symbols; narrow it with "depth" and "include".
Use "scope" with "line" and optional "column" to return the enclosing class/module/function breadcrumb.
Use "namePattern" to filter outline/symbol results by regex.
Set includeSource=true to bundle up to 5 bounded definition excerpts with the lookup, avoiding a separate read when they fit. Source spans are at most 120 lines/8 KiB each, 16 KiB/400 lines total; omissions are explicit. This reads current files, not an atomic snapshot. Default output is unchanged.
Output is truncated to ${DEFAULT_MAX_LINES} lines or ${formatSize(DEFAULT_MAX_BYTES)}.

Supported: TypeScript, JavaScript, Python, Rust, Go, Java, Kotlin, Swift, Ruby, PHP, C#, Scala, Lua, Bash, Zig, Elixir, Dart, OCaml, Markdown/MDX, YAML, TOML, HCL, Terraform.`,
    parameters: CodeNavParams,

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const action = params.action ?? "outline";
      const rawPath = params.path.replace(/^@/, "");
      const absPath = resolve(ctx.cwd, rawPath);

      const start = performance.now();
      const lookupStartedAt = performance.timeOrigin + start;
      if (params.includeSource) _signal?.throwIfAborted();

      // Verify path exists
      let sourceIsDirectory = false;
      try {
        const target = statSync(absPath);
        sourceIsDirectory = target.isDirectory();
        if (params.includeSource && !target.isFile() && !sourceIsDirectory) {
          return {
            content: [{ type: "text", text: `Not a regular file or directory: ${rawPath}` }],
            isError: true,
            details: { path: rawPath, action, isDirectory: false, symbolCount: 0 } as CodeNavDetails,
          };
        }
      } catch {
        return {
          content: [{ type: "text", text: `Path not found: ${rawPath}` }],
          isError: true,
          details: { path: rawPath, action, isDirectory: false, symbolCount: 0 } as CodeNavDetails,
        };
      }

      // Build args for code-search CLI
      const args: string[] = ["symbols", absPath, "--action", action];
      if (params.kind) args.push("--kind", params.kind);
      if (params.namePattern) args.push("--name-pattern", params.namePattern);
      if (params.signatures) args.push("--signatures");
      if (params.line !== undefined) args.push("--line", String(params.line));
      if (params.column !== undefined) args.push("--column", String(params.column));
      if (params.symbol) args.push("--symbol", params.symbol);
      if (params.depth !== undefined) args.push("--depth", String(params.depth));
      if (params.include?.length) args.push("--include", params.include.join(","));

      const { stdout, stderr } = runCodeSearch(args, ctx.cwd);
      const parseTimeMs = Math.round(performance.now() - start);

      if (stderr.trim() && !stdout.trim()) {
        return {
          content: [{ type: "text", text: stderr.trim() }],
          isError: true,
          details: { path: rawPath, action, isDirectory: false, symbolCount: 0 } as CodeNavDetails,
        };
      }

      let output = stdout;
      if (!output.trim()) {
        const filters = [params.kind && `kind="${params.kind}"`, params.namePattern && `namePattern="${params.namePattern}"`].filter(Boolean).join(", ");
        output = filters
          ? `No symbols matching ${filters} found in ${rawPath}`
          : `No symbols found in ${rawPath}`;
      }

      // Count symbols from output (rough estimate: non-empty, non-section-header lines)
      const isDir = params.includeSource ? sourceIsDirectory : statSync(absPath).isDirectory();
      const symbolCount = output.split("\n").filter((l) => l.trim() && !l.startsWith("──") && !l.startsWith("[")).length;

      // Source mode reserves room for omission notices; the default limits are unchanged.
      const truncation = truncateHead(output, {
        maxLines: DEFAULT_MAX_LINES - (params.includeSource ? 8 : 0),
        maxBytes: DEFAULT_MAX_BYTES - (params.includeSource ? 1024 : 0),
      });

      let resultText = truncation.content;
      const details: CodeNavDetails = {
        path: rawPath,
        action,
        isDirectory: isDir,
        symbolCount,
        parseTimeMs,
        truncated: truncation.truncated,
      };

      if (truncation.truncated) {
        resultText += `\n\n[Output truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)})]`;
      }

      // Append stderr info (e.g. "Scanned X of Y files") if present
      if (stderr.trim()) {
        resultText += `\n\n${stderr.trim()}`;
      }

      if (params.includeSource) {
        const bounded = truncateHead(resultText, { maxLines: DEFAULT_MAX_LINES - 8, maxBytes: DEFAULT_MAX_BYTES - 1024 });
        if (bounded.truncated) {
          resultText = bounded.content + "\n[Navigation output truncated; narrow the lookup.]";
          details.truncated = true;
        }
        const expanded = appendSourceExcerpts({ text: resultText, lookup: stdout, action, target: absPath,
          isDirectory: isDir, cwd: ctx.cwd, startedAt: lookupStartedAt, maxBytes: DEFAULT_MAX_BYTES,
          maxLines: DEFAULT_MAX_LINES, signal: _signal });
        resultText = expanded.text;
        details.source = expanded.source;
        details.parseTimeMs = Math.round(performance.now() - start);
      }

      return {
        content: [{ type: "text", text: resultText }],
        details,
      };
    },

    renderCall(args, theme) {
      let text = theme.fg("toolTitle", theme.bold("code_nav "));
      const action = args.action ?? "outline";
      text += theme.fg("accent", action);
      text += " " + theme.fg("muted", args.path);
      if (args.kind) {
        text += theme.fg("dim", ` --kind=${args.kind}`);
      }
      if (args.namePattern) {
        text += theme.fg("dim", ` --name=${args.namePattern}`);
      }
      if (args.signatures) text += theme.fg("dim", " --signatures");
      if (args.includeSource) text += theme.fg("dim", " --include-source");
      if (args.line !== undefined) text += theme.fg("dim", ` --line=${args.line}`);
      if (args.column !== undefined) text += theme.fg("dim", `:${args.column}`);
      if (args.symbol) text += theme.fg("dim", ` --symbol=${args.symbol}`);
      if (args.depth !== undefined) text += theme.fg("dim", ` --depth=${args.depth}`);
      if (args.include?.length) text += theme.fg("dim", ` --include=${args.include.join(",")}`);
      return new Text(text, 0, 0);
    },

    renderResult(result, { expanded, isPartial }, theme) {
      const details = result.details as CodeNavDetails | undefined;

      if (isPartial) {
        return new Text(theme.fg("warning", "Parsing..."), 0, 0);
      }

      if (result.isError) {
        const errText = result.content[0];
        return new Text(
          theme.fg("error", errText?.type === "text" ? errText.text : "Error"),
          0, 0,
        );
      }

      if (!details) {
        return new Text(theme.fg("dim", "No details"), 0, 0);
      }

      let text = "";
      const noun = details.action === "inspect"
        ? "navigation items"
        : details.action === "scope"
          ? "scope levels"
          : "symbols";
      if (details.isDirectory) {
        text += theme.fg("success", `${details.symbolCount} ${noun}`);
        if (details.fileCount) text += theme.fg("dim", ` across ${details.fileCount} files`);
      } else {
        text += theme.fg("success", `${details.symbolCount} ${noun}`);
        if (details.language) {
          text += theme.fg("dim", ` (${details.language})`);
        }
      }

      if (details.parseTimeMs !== undefined) {
        text += theme.fg("dim", ` ${details.parseTimeMs}ms`);
      }

      if (details.truncated) {
        text += " " + theme.fg("warning", "(truncated)");
      }
      if (details.source) {
        text += theme.fg("dim", `; ${details.source.included} source excerpts`);
        if (details.source.omitted !== 0) text += theme.fg("warning", " (source omitted)");
      }

      if (expanded) {
        const content = result.content[0];
        if (content?.type === "text") {
          const lines = content.text.split("\n").slice(0, 30);
          for (const line of lines) {
            text += "\n" + theme.fg("dim", line);
          }
          const totalLines = content.text.split("\n").length;
          if (totalLines > 30) {
            text += `\n${theme.fg("muted", `... ${totalLines - 30} more lines`)}`;
          }
        }
      }

      return new Text(text, 0, 0);
    },
  });

  // ── find_identifiers tool ──────────────────────────────────────────────

  const FindIdentifiersParams = Type.Object({
    name: Type.String({ description: "Identifier name to search for (exact match)" }),
    path: Type.String({ description: "File or directory to search in" }),
    context: Type.Optional(
      Type.Integer({ description: "Number of lines of context to show before and after each match (default: 0)" })
    ),
    role: Type.Optional(
      StringEnum(["declaration", "read", "write", "call", "import"] as const, {
        description: "Filter by syntactic role. Omit to return every role.",
      }),
    ),
  });

  pi.registerTool({
    name: "find_identifiers",
    label: "Find Identifiers",
    description: `Find all occurrences of an identifier name in code files using tree-sitter AST parsing. Unlike grep, this only matches actual identifier nodes — it skips strings, comments, and partial matches within other names. Each match is classified as a declaration, read, write, call, or import and includes its enclosing function or method. Use role to filter syntactically. Searches a single file or recursively through a directory (max ${MAX_DIR_FILES} files). This is syntax-aware but does not resolve whether same-named identifiers refer to the same declaration.`,
    parameters: FindIdentifiersParams,

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const rawPath = params.path.replace(/^@/, "");
      const absPath = resolve(ctx.cwd, rawPath);
      const start = performance.now();

      try {
        statSync(absPath);
      } catch {
        return {
          content: [{ type: "text", text: `Path not found: ${rawPath}` }],
          isError: true,
          details: {},
        };
      }

      const args: string[] = ["find-idents", params.name, absPath];
      if (params.context && params.context > 0) {
        args.push("--context", String(params.context));
      }
      if (params.role) args.push("--role", params.role);

      const { stdout, stderr } = runCodeSearch(args, ctx.cwd);
      const elapsed = Math.round(performance.now() - start);

      if (!stdout.trim() && stderr.trim()) {
        return {
          content: [{ type: "text", text: stderr.trim() }],
          isError: true,
          details: {},
        };
      }

      if (!stdout.trim() || stdout.includes("No occurrences")) {
        return {
          content: [{ type: "text", text: `No occurrences of "${params.name}" found in ${rawPath}` }],
          details: { name: params.name, path: rawPath, count: 0, timeMs: elapsed },
        };
      }

      // Parse count from stderr (format: "N occurrences across M files")
      let count = 0;
      let fileCount = 0;
      const countMatch = stderr.match(/(\d+) occurrences? across (\d+) files?/);
      if (countMatch) {
        count = parseInt(countMatch[1], 10);
        fileCount = parseInt(countMatch[2], 10);
      } else {
        // Fallback: count non-empty lines that look like matches
        count = stdout.split("\n").filter((l) => l.match(/^\s+\d+:\d+\s/) || l.match(/^[>  ] \d+:/)).length;
      }

      const truncation = truncateHead(stdout, {
        maxLines: DEFAULT_MAX_LINES,
        maxBytes: DEFAULT_MAX_BYTES,
      });

      let resultText = truncation.content;
      if (stderr.trim()) resultText += `\n\n${stderr.trim()}`;
      if (truncation.truncated) {
        resultText += `\n\n[Output truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines]`;
      }

      const details = {
        name: params.name,
        path: rawPath,
        count,
        fileCount,
        timeMs: elapsed,
        truncated: truncation.truncated,
      };

      return {
        content: [{ type: "text", text: resultText }],
        details,
      };
    },

    renderCall(args, theme) {
      let text = theme.fg("toolTitle", theme.bold("find_identifiers "));
      text += theme.fg("accent", `"${args.name}"`);
      text += " " + theme.fg("muted", args.path);
      if (args.role) text += theme.fg("dim", ` --role=${args.role}`);
      return new Text(text, 0, 0);
    },

    renderResult(result, { expanded }, theme) {
      const details = result.details as { count?: number; fileCount?: number; timeMs?: number; truncated?: boolean } | undefined;

      if (result.isError) {
        const errText = result.content[0];
        return new Text(theme.fg("error", errText?.type === "text" ? errText.text : "Error"), 0, 0);
      }

      if (!details || details.count === 0) {
        return new Text(theme.fg("dim", "No matches"), 0, 0);
      }

      let text = theme.fg("success", `${details.count} occurrences`);
      if (details.fileCount && details.fileCount > 1) {
        text += theme.fg("dim", ` across ${details.fileCount} files`);
      }
      if (details.timeMs !== undefined) {
        text += theme.fg("dim", ` ${details.timeMs}ms`);
      }
      if (details.truncated) {
        text += " " + theme.fg("warning", "(truncated)");
      }

      if (expanded) {
        const content = result.content[0];
        if (content?.type === "text") {
          const lines = content.text.split("\n").slice(0, 30);
          for (const line of lines) {
            text += "\n" + theme.fg("dim", line);
          }
          const totalLines = content.text.split("\n").length;
          if (totalLines > 30) {
            text += `\n${theme.fg("muted", `... ${totalLines - 30} more lines`)}`;
          }
        }
      }

      return new Text(text, 0, 0);
    },
  });

  // ── string_search tool ─────────────────────────────────────────────────

  const StringSearchParams = Type.Object({
    pattern: Type.String({ description: "Regex pattern to search for (Rust regex syntax)" }),
    path: Type.String({ description: "File or directory to search in" }),
    fixedStrings: Type.Optional(
      Type.Boolean({ description: "Treat pattern as a literal string, not a regex (default: false)" }),
    ),
    caseSensitive: Type.Optional(
      Type.Boolean({ description: "Force case-sensitive search (default: smart-case — case-insensitive unless pattern has uppercase)" }),
    ),
    include: Type.Optional(
      Type.Array(Type.String(), { description: 'Glob patterns to include, e.g. ["*.go", "*.ts"]' }),
    ),
    exclude: Type.Optional(
      Type.Array(Type.String(), { description: 'Glob patterns to exclude, e.g. ["*_test.go", "vendor/**"]' }),
    ),
    context: Type.Optional(
      Type.Number({ description: "Lines of context to show around each match (default: 0)" }),
    ),
    maxResults: Type.Optional(
      Type.Number({ description: "Stop searching each file after this many matching lines (default: 500). Requested trailing context can include additional matches." }),
    ),
  });

  pi.registerTool({
    name: "string_search",
    label: "String Search",
    description: `Search for text patterns in files using ripgrep. Results are grouped under file-path headings instead of repeating the path on each line. Headings inside the working directory use relative paths. Matching lines use "line:text"; context lines use "line-text"; "--" separates nonadjacent context groups. No relevance filtering is applied. Searches recursively by default, respects .gitignore, and skips binary files.

Use this for literal text searches: config values, error messages, TODOs, log strings, identifiers in non-code files, etc.
For code structure (finding functions, classes, types, etc.), use \`code_nav\` instead.
For finding all occurrences of an identifier in code, use \`find_identifiers\` instead.

Output is truncated to ${DEFAULT_MAX_LINES} lines or ${formatSize(DEFAULT_MAX_BYTES)}.`,
    parameters: StringSearchParams,

    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const rawPath = params.path.replace(/^@/, "");
      const absPath = resolve(ctx.cwd, rawPath);

      const args: string[] = [
        "--line-number",
        "--heading",
        "--with-filename",
        "--color", "never",
      ];

      if (params.fixedStrings) args.push("--fixed-strings");
      if (params.caseSensitive) args.push("--case-sensitive");
      if (params.context && params.context > 0) args.push("-C", String(params.context));

      const maxResults = params.maxResults ?? 500;
      args.push("--max-count", String(maxResults));

      if (params.include) {
        for (const glob of params.include) {
          args.push("--glob", glob);
        }
      }
      if (params.exclude) {
        for (const glob of params.exclude) {
          args.push("--glob", `!${glob}`);
        }
      }

      args.push("--", params.pattern, absPath);

      return new Promise((resolvePromise) => {
        const child = execFile("rg", args, {
          maxBuffer: 10 * 1024 * 1024,
          cwd: ctx.cwd,
          signal: signal ?? undefined,
        }, (err, stdout, stderr) => {
          if (err && (err as any).code !== 1 && !signal?.aborted) {
            resolvePromise({
              content: [{ type: "text", text: stderr || err.message }],
              isError: true,
              details: {},
            });
            return;
          }

          if (!stdout.trim()) {
            resolvePromise({
              content: [{ type: "text", text: `No matches for "${params.pattern}" in ${rawPath}` }],
              details: { pattern: params.pattern, path: rawPath, matchCount: 0 },
            });
            return;
          }

          // Count before shortening headings: a relative filename can itself start with "123:".
          const matchCount = stdout.split("\n").filter((line) => /^\d+:/.test(line)).length;
          const cwdPrefix = ctx.cwd.endsWith(sep) ? ctx.cwd : ctx.cwd + sep;
          // Only headings start with an absolute path; match/context rows start with a line number.
          const output = stdout.split("\n")
            .map((line) => line.startsWith(cwdPrefix) ? line.slice(cwdPrefix.length) : line)
            .join("\n");

          const truncation = truncateHead(output, {
            maxLines: DEFAULT_MAX_LINES,
            maxBytes: DEFAULT_MAX_BYTES,
          });

          let resultText = truncation.content;
          if (truncation.truncated) {
            resultText += `\n\n[Output truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines]`;
          }

          resolvePromise({
            content: [{ type: "text", text: resultText }],
            details: {
              pattern: params.pattern,
              path: rawPath,
              matchCount,
              truncated: truncation.truncated,
            },
          });
        });
      });
    },

    renderCall(args, theme) {
      let text = theme.fg("toolTitle", theme.bold("string_search "));
      text += theme.fg("accent", `"${args.pattern}"`);
      text += " " + theme.fg("muted", args.path);
      if (args.include) text += theme.fg("dim", ` include=${args.include.join(",")}`);
      if (args.exclude) text += theme.fg("dim", ` exclude=${args.exclude.join(",")}`);
      return new Text(text, 0, 0);
    },

    renderResult(result, { expanded }, theme) {
      const details = result.details as { matchCount?: number; truncated?: boolean } | undefined;

      if (result.isError) {
        const errText = result.content[0];
        return new Text(theme.fg("error", errText?.type === "text" ? errText.text : "Error"), 0, 0);
      }

      if (!details || details.matchCount === 0) {
        return new Text(theme.fg("dim", "No matches"), 0, 0);
      }

      let text = theme.fg("success", `${details.matchCount} matches`);
      if (details.truncated) {
        text += " " + theme.fg("warning", "(truncated)");
      }

      if (expanded) {
        const content = result.content[0];
        if (content?.type === "text") {
          const lines = content.text.split("\n").slice(0, 30);
          for (const line of lines) {
            text += "\n" + theme.fg("dim", line);
          }
          const totalLines = content.text.split("\n").length;
          if (totalLines > 30) {
            text += `\n${theme.fg("muted", `... ${totalLines - 30} more lines`)}`;
          }
        }
      }

      return new Text(text, 0, 0);
    },
  });

  // ── System prompt & grep/rg blocking (unchanged) ───────────────────────

  pi.on("before_agent_start", async (event) => {
    const instruction = `\n\n**IMPORTANT: ALWAYS use \`code_nav\` as the FIRST tool for exploring code structure** (finding symbols, types, interfaces, functions, classes, enums, methods, etc.). For single files, \`code_nav\` shows all nested symbols. For directories, it shows top-level symbols — if you need inner/nested symbols, call \`code_nav\` on the specific file. Use \`code_nav\` action \`inspect\` to look inside a function, and action \`scope\` to identify the enclosing symbols at a line. Use \`find_identifiers\` to find occurrences of a name across files, classified as declarations, reads, writes, calls, or imports with enclosing symbols (syntax-aware but not semantic resolution). \`grep\` and \`rg\` are NOT available in bash — use the \`string_search\` tool for text/pattern searches (config values, error strings, TODOs, etc.). Use \`code_nav\` for structure, \`find_identifiers\` for usage search, \`string_search\` for text pattern searches, and \`read\` for file contents.\n\nWhen you need to filter command output, \`rg\` is allowed after a pipe (e.g. \`cmd | rg pattern\`). \`grep\` is not available.`;
    return {
      systemPrompt: event.systemPrompt + instruction,
    };
  });

  pi.on("tool_call", async (event) => {
    if (!isToolCallEventType("bash", event)) return;

    const cmd = event.input.command;
    if (!cmd) return;

    if (/\bgrep\b/.test(cmd)) {
      return {
        block: true,
        reason:
          `BLOCKED: grep is not available. Use the \`string_search\` tool for text pattern searches, ` +
          `or \`rg\` after a pipe to filter command output (e.g. \`cmd | rg pattern\`).`,
      };
    }

    if (!/\b(rg|ripgrep)\b/.test(cmd)) {
      return;
    }

    if (!isStandaloneGrep(cmd)) {
      return;
    }

    return {
      block: true,
      reason:
        `BLOCKED: rg for file searches — use the \`string_search\` tool for text pattern searches, ` +
        `\`code_nav\` for code structure, or \`find_identifiers\` for identifier usage. ` +
        `rg is allowed after a pipe (e.g. \`cmd | rg pattern\`).`,
    };
  });
}

// ─── grep/rg pipe detection (unchanged) ─────────────────────────────────

const GREP_BINS = new Set(["grep", "rg", "ripgrep"]);

function isStandaloneGrep(cmd: string): boolean {
  const tokens = parseShell(cmd);

  let afterPipe = false;
  let atCommandStart = true;

  for (const token of tokens) {
    if (typeof token === "object" && token !== null && "op" in token) {
      const op = token.op;
      if (op === "|") {
        afterPipe = true;
        atCommandStart = true;
      } else {
        if (op === "&&" || op === "||" || op === ";") {
          afterPipe = false;
          atCommandStart = true;
        }
      }
      continue;
    }

    if (typeof token === "string") {
      if (atCommandStart) {
        const basename = token.split("/").pop() ?? token;
        if (GREP_BINS.has(basename) && !afterPipe) {
          return true;
        }
        atCommandStart = false;
      }
      continue;
    }
  }

  return false;
}
