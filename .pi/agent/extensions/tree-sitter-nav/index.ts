/**
 * Tree-sitter Code Navigation Extension
 *
 * Provides `code_nav` and `find_identifiers`, which delegate to the standalone
 * `code-search` Rust CLI. Literal text search is left to `rg` in bash.
 */

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatSize,
  truncateHead,
} from "@mariozechner/pi-coding-agent";
import { StringEnum } from "@mariozechner/pi-ai";
import { Text } from "@mariozechner/pi-tui";
import { Type } from "@sinclair/typebox";
import { resolve, sep } from "node:path";
import { statSync } from "node:fs";
import { execFileSync } from "node:child_process";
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
        description: "inspect: maximum matched-node depth (default: 3). outline/symbols: maximum symbol nesting depth, 0 = top level only.",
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
For a directory: returns top-level symbols across all supported files (max ${MAX_DIR_FILES} files, or ${MAX_DIR_FILES_FILTERED} when filtering by kind or namePattern). To find where a behavior or concept lives, use \`semantic_search\` rather than outlining directories.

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
    description: `Find all occurrences of an identifier name in code files using tree-sitter AST parsing. Unlike grep, this only matches actual identifier nodes — it skips strings, comments, and partial matches within other names. Each match is classified as a declaration, read, write, call, or import and includes its enclosing function or method. Use role to filter syntactically. Searches a single file or recursively through a directory (up to 100000 files; files that never mention the name are skipped before parsing, so whole repositories are fine). This is syntax-aware but does not resolve whether same-named identifiers refer to the same declaration.`,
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
          // Keep the CLI's message: with a role filter it names the roles that do exist.
          content: [{ type: "text", text: stdout.trim() || `No occurrences of "${params.name}" found in ${rawPath}` }],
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

  // ── System prompt ──────────────────────────────────────────────────

  pi.on("before_agent_start", async (event) => {
    const instruction = `\n\nOnce you know where to look, use \`code_nav\` for structure: outline a file before reading it, action \`inspect\` to look inside one function, action \`scope\` for the symbols enclosing a line. Use \`find_identifiers\` for every occurrence of an exact name; it skips strings and comments, labels each hit declaration, read, write, call or import, and names the enclosing function, so prefer it to grep for identifiers. Outlining a whole directory is rarely the best first step: if you don't know where something lives, use \`semantic_search\`. For text that is not an identifier (log and error messages, config values, comments) use \`rg\` in bash.`;
    return {
      systemPrompt: event.systemPrompt + instruction,
    };
  });
}
