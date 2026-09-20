import { resolve } from "node:path";
import { appendRangeSourceExcerpts, type SourceDetails } from "../tree-sitter-nav/source-excerpts.js";

export interface SearchResult {
  file_path: string;
  name: string;
  kind: string;
  language: string;
  line: number;
  end_line: number | null;
  signature: string | null;
  score: number;
}

/** Fail closed on an incompatible JSON shape instead of treating it as a no-result search. */
export function parseSearchResults(json: string): SearchResult[] {
  const results: unknown = JSON.parse(json);
  if (!Array.isArray(results) || results.some((r) => !r || typeof r !== "object"
    || ![r.file_path, r.name, r.kind, r.language].every((value) => typeof value === "string")
    || !r.file_path || /[\x00-\x1f\x7f]/.test(r.file_path)
    || !Number.isSafeInteger(r.line) || r.line < 1
    || !(r.end_line === null || Number.isSafeInteger(r.end_line) && r.end_line >= r.line)
    || !(r.signature === null || typeof r.signature === "string")
    || typeof r.score !== "number" || !Number.isFinite(r.score))) {
    throw new Error("Unsupported search-result JSON shape");
  }
  return results;
}

export function appendSearchSource(options: {
  text: string; results: SearchResult[]; workspaceRoot: string; target: string;
  cwd: string; startedAt: number; maxBytes: number; maxLines: number; signal?: AbortSignal;
}): { text: string; source: SourceDetails } {
  options.signal?.throwIfAborted();
  try {
    return appendRangeSourceExcerpts({
      ...options, isDirectory: true, narrowHint: "query/kind/path",
      // The native search command returns workspace-relative paths. A null end is NOT a one-line definition.
      ranges: options.results.map((r) => ({ file: resolve(options.workspaceRoot, r.file_path), start: r.line, end: r.end_line ?? NaN })),
    });
  } catch {
    options.signal?.throwIfAborted();
    return { text: options.text + "\n\n[Source omitted: unavailable search target. Use read with the listed path/lines.]",
      source: { included: 0, covered: 0, omitted: null, reasons: ["unavailable search target"] } };
  }
}
