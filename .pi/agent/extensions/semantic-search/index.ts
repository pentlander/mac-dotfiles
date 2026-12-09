/**
 * Semantic Code Search Extension
 *
 * Natural-language code search using the standalone `code-search` Rust CLI.
 * The CLI handles MLX GPU embedding, tree-sitter parsing, SQLite storage,
 * and vector search — this extension is a thin wrapper for pi tool registration.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  truncateHead,
  truncateTail,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import { resolve, relative, join } from "node:path";
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { execSync, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { appendSearchSource, parseSearchResults, type SearchResult } from "./source-excerpts.js";
import type { SourceDetails } from "../tree-sitter-nav/source-excerpts.js";

const CODE_SEARCH_BIN = "code-search";
const CODE_SEARCH_TIMEOUT_MS = 120_000;
// Indexing stops starting new files after this long so the search can still
// answer within the timeout; the next search carries on.
const INDEX_BUDGET_SECONDS = 60;
const MAX_CAPTURE_BYTES = 10 * 1024 * 1024;
const MAX_LOG_BYTES = 5 * 1024 * 1024;
const LOG_DIR = join(homedir(), ".cache", "semantic-search");
const LOG_PATH = join(LOG_DIR, "search.log");

function findWorkspaceRoot(dir: string): string {
  const roots: string[] = [];
  try {
    roots.push(execSync("jj --ignore-working-copy root", { cwd: dir, encoding: "utf-8" }).trim());
  } catch { /* not a jj workspace */ }
  try {
    roots.push(execSync("git rev-parse --show-toplevel", { cwd: dir, encoding: "utf-8" }).trim());
  } catch { /* not a Git worktree */ }

  // Prefer the closest root. Keeping jj first breaks ties for colocated repos.
  return roots.sort((a, b) => b.split("/").length - a.split("/").length)[0] ?? dir;
}

interface CodeSearchRun {
  stdout: string;
  stderr: string;
  ok: boolean;
  diagnostic?: string;
  durationMs: number;
}

function appendSearchLog(message: string): void {
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    if (existsSync(LOG_PATH) && statSync(LOG_PATH).size >= MAX_LOG_BYTES) {
      try {
        renameSync(LOG_PATH, `${LOG_PATH}.1`);
      } catch { /* another search may have rotated it */ }
    }
    appendFileSync(LOG_PATH, message, "utf-8");
  } catch { /* logging must never break search */ }
}

function runCodeSearch(
  args: string[],
  cwd: string,
  signal?: AbortSignal,
  onProgress?: (message: string) => void,
): Promise<CodeSearchRun> {
  const startedAt = Date.now();
  const invocation = `${CODE_SEARCH_BIN} ${args.map((arg) => JSON.stringify(arg)).join(" ")}`;
  appendSearchLog(`\n[${new Date().toISOString()}] START cwd=${cwd}\n${invocation}\n`);

  return new Promise((resolvePromise) => {
    const child = spawn(CODE_SEARCH_BIN, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const stdoutCapture = { decoder: new StringDecoder("utf8"), bytes: 0 };
    const stderrCapture = { decoder: new StringDecoder("utf8"), bytes: 0 };
    let timedOut = false;
    let cancelled = false;
    let overflowed = false;
    let spawnError: Error | undefined;
    let finished = false;

    const stopChild = () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        }, 2_000).unref();
      }
    };

    const timeout = setTimeout(() => {
      timedOut = true;
      stopChild();
    }, CODE_SEARCH_TIMEOUT_MS);
    timeout.unref();

    const abort = () => {
      cancelled = true;
      stopChild();
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });

    const appendCapture = (capture: { decoder: StringDecoder; bytes: number }, chunk: Buffer): string => {
      if (overflowed) return "";
      // Bound raw input bytes; decoding partial characters can otherwise inflate the count.
      if (capture.bytes + chunk.byteLength > MAX_CAPTURE_BYTES) {
        overflowed = true;
        stopChild();
        return "";
      }
      capture.bytes += chunk.byteLength;
      return capture.decoder.write(chunk);
    };
    const reportProgress = (decoded: string) => {
      const latest = decoded.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1);
      if (latest) onProgress?.(latest);
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += appendCapture(stdoutCapture, chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const decoded = appendCapture(stderrCapture, chunk);
      stderr += decoded;
      reportProgress(decoded);
    });
    child.on("error", (error) => {
      spawnError = error;
    });
    child.on("close", (code, childSignal) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
      stdout += stdoutCapture.decoder.end();
      const stderrTail = stderrCapture.decoder.end();
      stderr += stderrTail;
      if (!overflowed) reportProgress(stderrTail);
      const durationMs = Date.now() - startedAt;
      const diagnostic = timedOut
        ? `Command timed out after ${Math.round(CODE_SEARCH_TIMEOUT_MS / 1000)}s (signal ${childSignal ?? "unknown"}). Completed indexing batches were saved; retry the search to resume.`
        : cancelled
          ? `Command cancelled after ${durationMs}ms${childSignal ? ` (signal ${childSignal})` : ""}. Completed indexing batches were saved.`
          : overflowed
            ? `Command output exceeded ${Math.round(MAX_CAPTURE_BYTES / (1024 * 1024))} MiB and was terminated.`
            : spawnError
              ? `Failed to start ${CODE_SEARCH_BIN}: ${spawnError.message}`
              : code !== 0
                ? `Command exited with status ${code ?? "unknown"}${childSignal ? ` (signal ${childSignal})` : ""}.`
                : undefined;
      const ok = code === 0 && !diagnostic;
      appendSearchLog(
        `[${new Date().toISOString()}] END duration=${durationMs}ms status=${code ?? "null"} signal=${childSignal ?? "none"}\n` +
        (stderr.trim() ? `STDERR\n${stderr.trim()}\n` : "") +
        (!ok && stdout.trim() ? `STDOUT\n${stdout.slice(0, 2000).trim()}\n` : "") +
        (diagnostic ? `DIAGNOSTIC\n${diagnostic}\n` : ""),
      );
      resolvePromise({ stdout, stderr, ok, diagnostic, durationMs });
    });
  });
}

function formatRunFailure(run: CodeSearchRun): string {
  const truncation = truncateTail(run.stderr.trim(), {
    maxLines: DEFAULT_MAX_LINES,
    maxBytes: DEFAULT_MAX_BYTES,
  });
  const parts: string[] = [];
  if (truncation.content) {
    if (truncation.truncated) parts.push("[Earlier progress omitted; see log for full output]");
    parts.push(truncation.content);
  }
  if (run.diagnostic) parts.push(run.diagnostic);
  return parts.join("\n") || "Unknown code-search failure";
}

/** Shared result rendering for semantic_search and commit_search. */
function renderRankedResult(result: any, { expanded, isPartial }: any, theme: any, context: any) {
  const details = result.details as { resultCount: number; searchTimeMs: number; isError?: boolean } | undefined;

  if (isPartial) {
    const content = result.content[0];
    const msg = content?.type === "text" ? content.text : "Searching...";
    return new Text(theme.fg("warning", msg), 0, 0);
  }

  if (context.isError || details?.isError) {
    const errText = result.content[0];
    return new Text(
      theme.fg("error", errText?.type === "text" ? errText.text : "Error"),
      0, 0,
    );
  }

  if (!details || details.resultCount === 0) {
    return new Text(theme.fg("dim", "No results"), 0, 0);
  }

  let text = theme.fg("success", `${details.resultCount} results`);
  text += theme.fg("dim", ` ${details.searchTimeMs}ms`);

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
}

export default function (pi: ExtensionAPI) {
  // ── semantic_search tool ─────────────────────────────────────────────

  const SearchParams = Type.Object({
    query: Type.Union([
      Type.String({ description: "Natural language search query" }),
      Type.Array(Type.String(), {
        description: "Multiple queries — results are merged and deduplicated, keeping the best score per symbol",
      }),
    ], {
      description: "Search query or queries, e.g. 'rate limiting middleware' or ['rate limiting', 'request throttling']",
    }),
    path: Type.Optional(
      Type.String({ description: "Directory to search (default: current working directory)" }),
    ),
    includeSource: Type.Optional(Type.Boolean({ description: "Append up to 5 complete current-file spans at ranked search locations: 120 lines/8 KiB each, 16 KiB/400 lines total. Unsafe, changed, unavailable or oversized source is explicitly omitted. Not an atomic index snapshot; default unchanged." })),
    top_k: Type.Optional(Type.Number({ description: "Number of results to return (default: 25)" })),
    threshold: Type.Optional(Type.Number({ description: "Minimum similarity score 0-1 (default: 0.0)" })),
    language: Type.Optional(Type.String({ description: 'Filter by language, e.g. "go", "typescript"' })),
    kind: Type.Optional(
      Type.String({ description: 'Filter by symbol kind, e.g. "function", "struct", "interface"' }),
    ),
  });

  interface SearchDetails {
    query: string;
    path: string;
    resultCount: number;
    searchTimeMs: number;
    isError?: boolean;
    logPath?: string;
    source?: SourceDetails;
  }

  pi.registerTool({
    name: "semantic_search",
    label: "Semantic Search",
    description: `Search code semantically using natural language. Finds functions, types, and symbols by meaning rather than exact name matching. Uses CodeRankEmbed embeddings with SQLite-backed vector search.

Use this when you need to find code by concept ("where do we handle authentication", "rate limiting logic", "database connection setup") rather than by exact identifier name.

For exact identifier search, use \`find_identifiers\` instead.
For literal text (log messages, config values, comments), use \`rg\` in bash.
For code structure exploration, use \`code_nav\` instead.

Each repository has one index, shared by its jj workspaces and git worktrees; searches only return files from the current workspace. Indexing a new workspace only parses and embeds files that differ from versions already indexed. Each search first updates the index for changed files. If a large first index runs out of time, the search returns what is indexed so far with a note saying so; searching again continues the indexing. Diagnostic logs are written to ~/.cache/semantic-search/search.log.

Set includeSource=true to bundle up to 5 bounded current-file spans in ranked order (120 lines/8 KiB each, 400 lines/16 KiB total). Missing end lines are omitted, not guessed. Best-effort lookup-time change checks are not an atomic index snapshot or proof that cached locations are current. Omissions are explicit; use code_nav/read to investigate stale locations. Combined output is capped at 2000 lines/50 KiB. Defaults are unchanged.`,
    parameters: SearchParams,

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      if (params.includeSource) signal?.throwIfAborted();
      const lookupStartedAt = Date.now();
      const rawPath = (params.path ?? ".").replace(/^@/, "");
      const targetDir = resolve(ctx.cwd, rawPath);
      const topK = params.top_k ?? 25;
      const threshold = params.threshold ?? 0.0;
      const queries = Array.isArray(params.query) ? params.query : [params.query];
      const queryLabel = queries.length === 1 ? queries[0] : `${queries.length} queries`;

      if (!existsSync(targetDir)) {
        return {
          content: [{ type: "text", text: `Directory not found: ${rawPath}` }],
          isError: true,
          details: { query: queryLabel, path: rawPath, resultCount: 0, searchTimeMs: 0, isError: true } as SearchDetails,
        };
      }

      const searchStart = performance.now();

      const mkDetails = (overrides: Partial<SearchDetails> = {}): SearchDetails => ({
        query: queryLabel, path: rawPath, resultCount: 0, searchTimeMs: 0, ...overrides,
      });

      // Build args for code-search CLI
      const args: string[] = [
        "search",
        "--json",
        "--path", targetDir,
        "--top-k", String(topK),
        "--threshold", String(threshold),
        "--index-budget", String(INDEX_BUDGET_SECONDS),
      ];
      if (params.language) {
        args.push("--language", params.language);
      }
      if (params.kind) {
        args.push("--kind", params.kind);
      }
      // Queries go last as positional args
      args.push("--", ...queries);

      // Run code-search CLI and expose indexing checkpoints as tool updates.
      const run = await runCodeSearch(args, ctx.cwd, signal, (message) => {
        onUpdate?.({
          content: [{ type: "text", text: message }],
          details: mkDetails({ searchTimeMs: Math.round(performance.now() - searchStart) }),
        });
      });
      const { stdout } = run;
      const searchTimeMs = Math.round(performance.now() - searchStart);
      const incompleteNote = run.stderr
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.startsWith("Index incomplete:"));
      const withNote = (text: string) => (incompleteNote ? `${text}\n\n${incompleteNote}` : text);

      if (!run.ok) {
        const errMsg = formatRunFailure(run);
        return {
          content: [{
            type: "text",
            text: `Search failed: ${errMsg}\nLog: ${LOG_PATH}`,
          }],
          isError: true,
          details: mkDetails({ isError: true, searchTimeMs, logPath: LOG_PATH }),
        };
      }

      if (!stdout.trim()) {
        return {
          content: [{ type: "text", text: withNote(`No results for "${queryLabel}"`) }],
          details: mkDetails({ searchTimeMs }),
        };
      }

      // Parse JSON results
      let results: SearchResult[];
      try {
        results = parseSearchResults(stdout);
      } catch (error) {
        const diagnostic = error instanceof Error ? error.message : String(error);
        appendSearchLog(
          `[${new Date().toISOString()}] JSON PARSE FAILURE: ${diagnostic}\n${stdout.slice(0, 2000)}\n`,
        );
        return {
          content: [{
            type: "text",
            text: `Failed to parse search results: ${diagnostic}\nLog: ${LOG_PATH}`,
          }],
          isError: true,
          details: mkDetails({ isError: true, searchTimeMs, logPath: LOG_PATH }),
        };
      }

      if (results.length === 0) {
        return {
          content: [{ type: "text", text: withNote(`No results for "${queryLabel}"`) }],
          details: mkDetails({ searchTimeMs }),
        };
      }

      // Format results
      const lines: string[] = [];
      const queryStr = queries.length === 1
        ? `"${queries[0]}"`
        : queries.map((q) => `"${q}"`).join(", ");
      lines.push(`Results for ${queryStr} (${searchTimeMs}ms):\n`);
      lines.push(`${"Score".padEnd(7)} ${"File".padEnd(50)} Symbol`);

      const workspaceRoot = findWorkspaceRoot(targetDir);
      for (const r of results) {
        const lineRange = r.end_line ? `${r.line}-${r.end_line}` : String(r.line);
        const absPath = resolve(workspaceRoot, r.file_path);
        const displayPath = relative(ctx.cwd, absPath);
        const fileStr = `${displayPath}:${lineRange}`;
        const sigStr = r.signature ?? r.name;
        lines.push(`${r.score.toFixed(2).padEnd(7)} ${fileStr.padEnd(50)} ${sigStr}`);
      }

      const output = lines.join("\n");
      const truncation = truncateHead(output, {
        maxLines: DEFAULT_MAX_LINES - (params.includeSource ? 8 : 0),
        maxBytes: DEFAULT_MAX_BYTES - (params.includeSource ? 1024 : 0),
      });

      let resultText = truncation.content;
      if (truncation.truncated) resultText += `\n\n[Output truncated]`;
      const details = mkDetails({ resultCount: results.length, searchTimeMs });
      if (params.includeSource) {
        const expanded = appendSearchSource({ text: resultText, results, workspaceRoot, target: targetDir,
          cwd: ctx.cwd, startedAt: lookupStartedAt, maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES, signal });
        resultText = expanded.text;
        details.source = expanded.source;
        details.searchTimeMs = Math.round(performance.now() - searchStart);
      }

      return {
        content: [{ type: "text", text: withNote(resultText) }],
        details,
      };
    },

    renderCall(args, theme) {
      let text = theme.fg("toolTitle", theme.bold("semantic_search "));
      const queries = Array.isArray(args.query) ? args.query : [args.query];
      text += theme.fg("accent", queries.map((q: string) => `"${q}"`).join(", "));
      if (args.path) text += " " + theme.fg("muted", args.path);
      if (args.language) text += theme.fg("dim", ` --lang=${args.language}`);
      if (args.kind) text += theme.fg("dim", ` --kind=${args.kind}`);
      return new Text(text, 0, 0);
    },

    renderResult: renderRankedResult,
  });

  // ── commit_search tool ───────────────────────────────────────────────

  const CommitParams = Type.Object({
    query: Type.Union([
      Type.String({ description: "What the change did or why, in natural language" }),
      Type.Array(Type.String(), {
        description: "Multiple phrasings — results are merged, keeping the best score per commit",
      }),
    ], {
      description: "e.g. 'switch sign-in to passkeys' or ['volume resize without downtime', 'online disk growth']",
    }),
    path: Type.Optional(Type.String({ description: "Only commits that touched this file or directory" })),
    author: Type.Optional(Type.String({ description: "Only commits whose author name contains this text" })),
    since: Type.Optional(Type.String({ description: "Only commits on or after this date: 2026-11-01, or a prefix such as 2026-11" })),
    top_k: Type.Optional(Type.Number({ description: "Number of results to return (default: 10)" })),
  });

  interface CommitSearchResult {
    hash: string;
    date: string;
    author: string;
    title: string;
    summary: string;
    dirs: string;
    files_changed: number;
    score: number;
  }

  pi.registerTool({
    name: "commit_search",
    label: "Commit Search",
    description: `Search the repository's upstream trunk history (origin/HEAD, else origin/main or origin/master) by meaning. Each commit is indexed by its title, the first paragraph of its message and the directories it touched; diffs are not indexed, and local or unpushed commits are not included.

Use it for history questions: when or why something changed, which PR introduced a behavior, what changed in a package around some feature. Each result gives the hash, date, author, title, a summary and the directories touched; run \`git show <hash>\` to see the change itself.

For an exact string in commit messages, use \`git log --grep\` in bash; to find when a line of code appeared or disappeared, use \`git log -S\`.

Ranking is by meaning, so a vague question can rank an older commit on the same topic above the one you want. Name the specific thing in the query (the library, service or feature), set \`since\` when the question implies a recent change ("recently", "moved to", "switched from"), and set \`author\` when you know who made it. \`path\` only separates commits that touched different directories. If the commit you expect isn't in the results, try another phrasing before concluding it doesn't exist.

The first search in a repository embeds its trunk history (about 100 commits a second). If that runs out of time, results come from what is indexed so far with a note saying so, and searching again continues. Later searches only embed new trunk commits.`,
    parameters: CommitParams,

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const queries = Array.isArray(params.query) ? params.query : [params.query];
      const queryLabel = queries.length === 1 ? queries[0] : `${queries.length} queries`;
      const started = performance.now();
      const mkDetails = (overrides: Record<string, unknown> = {}) => ({
        query: queryLabel, path: params.path ?? "", resultCount: 0, searchTimeMs: 0, ...overrides,
      });

      const args = [
        "commits",
        "--json",
        "--index-budget", String(INDEX_BUDGET_SECONDS),
        "--top-k", String(params.top_k ?? 10),
      ];
      if (params.path) args.push("--path", resolve(ctx.cwd, params.path.replace(/^@/, "")));
      if (params.author) args.push("--author", params.author);
      if (params.since) args.push("--since", params.since);
      args.push("--", ...queries);

      const run = await runCodeSearch(args, ctx.cwd, signal, (message) => {
        onUpdate?.({
          content: [{ type: "text", text: message }],
          details: mkDetails({ searchTimeMs: Math.round(performance.now() - started) }),
        });
      });
      const searchTimeMs = Math.round(performance.now() - started);
      if (!run.ok) {
        return {
          content: [{ type: "text", text: `Commit search failed: ${formatRunFailure(run)}\nLog: ${LOG_PATH}` }],
          isError: true,
          details: mkDetails({ isError: true, searchTimeMs, logPath: LOG_PATH }),
        };
      }
      const note = run.stderr.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith("Index incomplete:"));
      const withNote = (text: string) => (note ? `${text}\n\n${note}` : text);

      let results: CommitSearchResult[];
      try {
        results = JSON.parse(run.stdout || "[]");
        if (!Array.isArray(results)) throw new Error("expected a JSON array");
      } catch (error) {
        const diagnostic = error instanceof Error ? error.message : String(error);
        appendSearchLog(`[${new Date().toISOString()}] COMMIT JSON PARSE FAILURE: ${diagnostic}\n${run.stdout.slice(0, 2000)}\n`);
        return {
          content: [{ type: "text", text: `Failed to parse commit search results: ${diagnostic}\nLog: ${LOG_PATH}` }],
          isError: true,
          details: mkDetails({ isError: true, searchTimeMs, logPath: LOG_PATH }),
        };
      }
      if (results.length === 0) {
        return {
          content: [{ type: "text", text: withNote(`No commits found for "${queryLabel}"`) }],
          details: mkDetails({ searchTimeMs }),
        };
      }

      const lines = [`Commits for ${queries.map((q) => `"${q}"`).join(", ")} (${searchTimeMs}ms):`, ""];
      for (const r of results) {
        lines.push(`${r.score.toFixed(2)}  ${r.hash.slice(0, 10)}  ${r.date.slice(0, 10)}  ${r.author}  ${r.title}`);
        if (r.summary) lines.push(`      ${r.summary}`);
        lines.push(`      Changed: ${r.dirs}${r.files_changed > 0 ? ` (${r.files_changed} files)` : ""}`);
      }
      const truncation = truncateHead(lines.join("\n"), { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
      return {
        content: [{ type: "text", text: withNote(truncation.content + (truncation.truncated ? "\n\n[Output truncated]" : "")) }],
        details: mkDetails({ resultCount: results.length, searchTimeMs }),
      };
    },

    renderCall(args, theme) {
      let text = theme.fg("toolTitle", theme.bold("commit_search "));
      const queries = Array.isArray(args.query) ? args.query : [args.query];
      text += theme.fg("accent", queries.map((q: string) => `"${q}"`).join(", "));
      if (args.path) text += " " + theme.fg("muted", args.path);
      if (args.author) text += theme.fg("dim", ` --author=${args.author}`);
      if (args.since) text += theme.fg("dim", ` --since=${args.since}`);
      return new Text(text, 0, 0);
    },

    renderResult: renderRankedResult,
  });

  // ── /reindex command ──────────────────────────────────────────────────

  pi.registerCommand("reindex", {
    description: "Force reindex of a directory (default: cwd).",
    handler: async (args, ctx) => {
      const rawPath = args?.trim() || ".";
      const scanDir = resolve(ctx.cwd, rawPath);

      if (!existsSync(scanDir)) {
        ctx.ui.notify(`Directory not found: ${rawPath}`, "error");
        return;
      }

      ctx.ui.notify(`Reindexing ${rawPath === "." ? "current directory" : rawPath}...`, "info");

      const run = await runCodeSearch(
        ["index", "--path", scanDir, "--force"],
        ctx.cwd,
      );

      if (!run.ok) {
        ctx.ui.notify(`Reindex failed: ${formatRunFailure(run)}\nLog: ${LOG_PATH}`, "error");
      } else {
        const lastProgressLine = run.stderr.trim().split(/\r?\n/).filter(Boolean).at(-1);
        ctx.ui.notify(lastProgressLine || "Reindex complete", "info");
      }
    },
  });

  // ── System prompt ─────────────────────────────────────────────────────

  pi.on("before_agent_start", async (event) => {
    return {
      systemPrompt: event.systemPrompt + `\n\nUse \`semantic_search\` first whenever you don't yet know where the relevant code lives: questions about behavior or concepts ("how are retries limited", "where is a workload's IP allocated", "authentication handling") rather than a known name or file. One call usually beats outlining directories or text-searching for guessed keywords, and it returns ranked functions and types with line ranges you can read directly. Pass multiple queries as an array to cover different phrasings in a single call — e.g. query: ["rate limiting", "request throttling", "quota enforcement"]. Results are merged and deduplicated. Set includeSource=true when you need bounded current-file source alongside the ranked locations; cached locations are not a verified snapshot. Once you have an exact name, use \`find_identifiers\` for its occurrences; use \`code_nav\` for the structure of a file you have found; use \`rg\` in bash only for literal text. For history questions (when or why something changed, which PR introduced it), use \`commit_search\` over the upstream trunk's commit messages, then \`git show\` the hashes it returns.`,
    };
  });
}
