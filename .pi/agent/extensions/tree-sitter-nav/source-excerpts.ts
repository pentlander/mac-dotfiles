import { constants, openSync, closeSync, readSync, fstatSync, statSync, realpathSync, type Stats } from "node:fs";
import { resolve, relative, sep } from "node:path";

export const SOURCE_LIMITS = { symbols: 5, files: 5, fileBytes: 1024 * 1024,
  symbolLines: 120, symbolBytes: 8 * 1024, bytes: 16 * 1024, lines: 400 } as const;
export interface SourceRange { file: string; start: number; end: number }
export interface SourceDetails { included: number; covered: number; omitted: number | null; reasons: string[] }
const bytes = (s: string) => Buffer.byteLength(s);
const kinds = "fn|method|class|iface|type|enum|struct|trait|impl|mod|var|const|prop|section|block|resource|data|provider|output|locals";
const outlineRow = new RegExp(`^[ │├└─]*.+ \\((${kinds}) L(\\d+)(?:-L(\\d+))?\\)$`);
const flatRow = new RegExp(`^\\s*(${kinds})\\s+.+\\s+L(\\d+)(?:-L(\\d+))?$`);

/** Compatibility adapter for the native CLI, whose symbols --json currently still emits text. */
export function navigationRanges(output: string, action: string, target: string, isDirectory: boolean): SourceRange[] {
  let file: string | undefined = isDirectory ? undefined : target;
  const ranges: SourceRange[] = [];
  const rows = output.trimEnd().split("\n");
  const rowPattern = action === "symbols" ? flatRow : outlineRow;
  if (!output.trim() || rows.length === 1 && !rowPattern.test(rows[0]!)
    && (/^No symbols (?:found|matching) /.test(rows[0]!) || /^L\d+(?::\d+)?: file scope$/.test(rows[0]!))) return [];
  // Inspect's first row is the target; its control-flow/call rows are not definitions to expand.
  const selected = action === "inspect" ? rows.slice(0, 1) : rows;
  for (const row of selected) {
    if (!row.trim()) continue;
    const heading = /^── (.+) \(([^\r\n]+)\) ──$/.exec(row);
    if (heading && isDirectory) {
      if (/[\x00-\x1f\x7f]/.test(heading[1]!)) throw Error("unsupported navigation format");
      file = heading[1]!; continue;
    }
    if (action === "scope" && /^L\d+(?::\d+)? scope:$/.test(row)) continue;
    const match = rowPattern.exec(row);
    if (!file || !match) throw Error("unsupported or truncated navigation format");
    const start = Number(match[2]), end = Number(match[3] ?? match[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start)
      throw Error("invalid source range");
    ranges.push({ file, start, end });
  }
  // Scope breadcrumbs need the innermost definition, not repeated whole enclosing classes.
  return action === "scope" ? ranges.slice(-1) : ranges;
}

function version(s: Stats): string {
  return [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join(":");
}
function readSource(file: string, startedAt: number): string[] {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile()) throw Error("not a regular file");
    if (before.size > SOURCE_LIMITS.fileBytes) throw Error("file exceeds 1 MiB");
    // Lookup starts use Date.now(); compare at its millisecond precision, not fractional stat precision.
    if (Math.floor(before.mtimeMs) > startedAt || Math.floor(before.ctimeMs) > startedAt) throw Error("file changed during lookup");
    // Bounded allocation/read even if another writer grows the file after stat.
    const buffer = Buffer.alloc(before.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const n = readSync(fd, buffer, size, buffer.length - size, size);
      if (!n) break;
      size += n;
    }
    if (size !== before.size || version(before) !== version(fstatSync(fd))
      || version(before) !== version(statSync(file)) || realpathSync(file) !== file) throw Error("file changed during read");
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, size));
    if (text.includes("\0")) throw Error("binary source");
    return text.split("\n");
  } finally { closeSync(fd); }
}

/** Append complete line spans only. Inputs/outputs are current-file views, not saved snapshots. */
export function appendSourceExcerpts(options: {
  text: string; lookup: string; action: string; target: string; isDirectory: boolean;
  cwd: string; startedAt: number; maxBytes: number; maxLines: number; signal?: AbortSignal;
}): { text: string; source: SourceDetails } {
  options.signal?.throwIfAborted();
  try {
    const ranges = navigationRanges(options.lookup, options.action, options.target, options.isDirectory);
    return appendRangeSourceExcerpts({ ...options, ranges });
  } catch (error) {
    options.signal?.throwIfAborted();
    return { text: options.text + "\n\n[Source omitted: unsupported/truncated navigation or unavailable target. Use read or narrow the lookup.]",
      source: { included: 0, covered: 0, omitted: null, reasons: ["unavailable navigation"] } };
  }
}

/** Shared bounded reader for trusted adapters; ranges and paths are still validated here. */
export function appendRangeSourceExcerpts(options: {
  text: string; ranges: SourceRange[]; target: string; isDirectory: boolean;
  cwd: string; startedAt: number; maxBytes: number; maxLines: number; signal?: AbortSignal;
  narrowHint?: string;
}): { text: string; source: SourceDetails } {
  const { text, ranges, target, isDirectory, cwd, startedAt, signal } = options;
  signal?.throwIfAborted();
  const source: SourceDetails = { included: 0, covered: 0, omitted: 0, reasons: [] };
  const reasons = new Set<string>();
  // Resolve the caller's cwd separately from the target: search results may be workspace-relative.
  const root = realpathSync(target), realCwd = realpathSync(cwd);
  const budget = Math.min(SOURCE_LIMITS.bytes, options.maxBytes - bytes(text));
  const lineBudget = Math.min(SOURCE_LIMITS.lines, options.maxLines - text.split("\n").length);
  const cache = new Map<string, string[] | string>();
  const covered: SourceRange[] = [];
  let extra = "\n\nSource excerpts (current file lines):\n";
  for (const range of ranges) {
    signal?.throwIfAborted();
    try {
      if (typeof range.file !== "string" || !range.file || /[\x00-\x1f\x7f]/.test(range.file)
        || !Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) || range.start < 1 || range.end < range.start) {
        throw Error("missing or invalid source range");
      }
      const file = realpathSync(resolve(cwd, range.file));
      if (isDirectory ? file !== root && !file.startsWith(root + sep) : file !== root)
        throw Error("path outside requested target");
      if (covered.some(r => r.file === file && r.start <= range.start && r.end >= range.end)) {
        source.covered++; continue;
      }
      if (source.included >= SOURCE_LIMITS.symbols) throw Error("5-excerpt limit");
      if (range.end - range.start + 1 > SOURCE_LIMITS.symbolLines) throw Error("120-line symbol limit");
      if (!cache.has(file)) {
        if (cache.size >= SOURCE_LIMITS.files) throw Error("5-file read limit");
        try { cache.set(file, readSource(file, startedAt)); }
        catch (error) {
          const known = ["not a regular file", "file exceeds 1 MiB", "file changed during lookup", "file changed during read", "binary source"];
          cache.set(file, error instanceof Error && known.includes(error.message) ? error.message : "unreadable or non-UTF-8 source");
        }
      }
      const lines = cache.get(file)!;
      if (typeof lines === "string") throw Error(lines);
      if (range.end > lines.length) throw Error("source range no longer exists");
      const body = lines.slice(range.start - 1, range.end).map((line, i) => `${range.start + i}: ${line}`).join("\n");
      const block = `\n${JSON.stringify(relative(realCwd, file) || file)}:${range.start}-${range.end}\n${body}\n`;
      if (bytes(block) > SOURCE_LIMITS.symbolBytes) throw Error("8 KiB symbol limit");
      // Reserve room for the omission summary, including all fixed reason labels.
      if (bytes(extra) + bytes(block) + 768 > budget || (extra + block).split("\n").length + 3 > lineBudget)
        throw Error("combined source/output limit");
      extra += block; covered.push({ ...range, file }); source.included++;
    } catch (error) {
      source.omitted = (source.omitted ?? 0) + 1;
      const known = ["missing or invalid source range", "path outside requested target", "5-excerpt limit", "120-line symbol limit", "5-file read limit",
        "not a regular file", "file exceeds 1 MiB", "file changed during lookup", "file changed during read", "binary source",
        "unreadable or non-UTF-8 source", "source range no longer exists", "8 KiB symbol limit", "combined source/output limit"];
      reasons.add(error instanceof Error && known.includes(error.message) ? error.message : "source unavailable");
    }
  }
  source.reasons = [...reasons];
  const summary = `[Source: ${source.included} excerpts, ${source.covered} ranges covered by earlier excerpts, ${source.omitted} omitted${reasons.size ? "; " + [...reasons].join(", ") : ""}. ${ranges.length ? `For missing source use read with the listed path/lines or narrow ${options.narrowHint ?? "namePattern/kind"}.` : "No enclosing/matching symbol to expand."}]`;
  return { text: text + (source.included ? extra : "\n\n") + summary, source };
}
