import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface Change {
  id: string;
  commit: string;
  description: string;
  empty: boolean;
}
export type Snapshot = Change[];
export function hasJj(cwd: string): boolean {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".jj"))) return true;
    if (dirname(dir) === dir) return false;
  }
}
export function hasTitleAndBody(description: string): boolean {
  return /^[^\r\n]+\r?\n\s*\r?\n\s*\S[\s\S]*$/.test(description.trim());
}
export const identities = (changes: Snapshot): Record<string, string> => Object.fromEntries(changes.map(c => [c.id, c.commit]));

export async function snapshot(pi: ExtensionAPI, ctx: ExtensionContext, signal?: AbortSignal): Promise<Snapshot> {
  if (!hasJj(ctx.cwd)) return [];
  const result = await pi.exec("jj", ["log", "--no-graph", "--limit", "513", "-r", "mutable() & ancestors(@)",
    "-T", 'json(self) ++ "\\t" ++ empty ++ "\\n"'], { cwd: ctx.cwd, signal, timeout: 10000 });
  if (result.code !== 0 || result.killed || Buffer.byteLength(result.stdout) > 1024 * 1024) throw Error("Cannot inspect jj changes");
  const rows = result.stdout.trim().split("\n").filter(Boolean);
  if (rows.length > 512) throw Error("Too many mutable changes to establish review scope safely");
  const changes = rows.map(row => {
    const [json, empty] = row.split("\t");
    const c = JSON.parse(json);
    if (!/^[k-z]{32}$/.test(c.change_id) || !/^[a-f0-9]{40,64}$/.test(c.commit_id)
      || typeof c.description !== "string" || !["true", "false"].includes(empty)) throw Error("Invalid jj snapshot");
    return { id: c.change_id, commit: c.commit_id, description: c.description, empty: empty === "true" };
  });
  if (new Set(changes.map(c => c.id)).size !== changes.length) throw Error("Divergent jj changes require manual resolution");
  return changes;
}

export function selectChanges(ids: string[], changes: Snapshot, allowEmpty = false): Snapshot {
  if (!ids.length || ids.length > 8) throw Error("Supply 1–8 explicit jj change IDs for implementation review");
  const selected = ids.map(id => {
    if (!/^[k-z]{4,32}$/.test(id)) throw Error("Supply jj change IDs, not revision expressions");
    const matches = changes.filter(c => c.id.startsWith(id));
    if (matches.length !== 1) throw Error("Each change must resolve uniquely in the current mutable ancestry");
    if (!allowEmpty && matches[0].empty) throw Error("Cannot review an empty change");
    return matches[0];
  });
  if (new Set(selected.map(c => c.id)).size !== selected.length) throw Error("Duplicate change IDs");
  return selected;
}

export async function describeChange(pi: ExtensionAPI, ctx: ExtensionContext, change: Change, description: string, signal?: AbortSignal): Promise<void> {
  if (!hasTitleAndBody(description)) throw Error("A title and description body are required");
  const result = await pi.exec("jj", ["describe", "-r", change.id, "-m", description, "--color", "never"],
    { cwd: ctx.cwd, signal, timeout: 10000 });
  if (result.code !== 0 || result.killed) throw Error("JJ description repair failed; inspect the change before retrying");
}

export async function changeEvidence(pi: ExtensionAPI, ctx: ExtensionContext, change: Change, signal?: AbortSignal): Promise<string> {
  const result = await pi.exec("jj", ["--ignore-working-copy", "diff", "-r", change.commit, "--git", "--color", "never"],
    { cwd: ctx.cwd, signal, timeout: 10000 });
  if (result.code !== 0 || result.killed) throw Error("Cannot read pinned jj diff");
  // A partial diff must never be mistaken for a complete review.
  if (Buffer.byteLength(result.stdout) > 160 * 1024) throw Error("Diff exceeds 160 KiB; split the change before explicit review");
  const dupes = await dupesEvidence(pi, ctx, change, signal);
  return `Change ID: ${change.id}\nPinned commit: ${change.commit}\nDescription:\n${change.description}\nDiff:\n${result.stdout}${dupes}`;
}

const MANIFESTS = ["Cargo.toml", "package.json", "deno.json", "go.mod", "pyproject.toml", "pom.xml", "build.gradle",
  "build.gradle.kts", "mix.exs", "Gemfile"];

/** Directories to scan for copies of changed code: for each changed file, its
 * outermost enclosing project (the highest directory below `cwd` with a
 * manifest), so copies in sibling crates or packages are found too. */
export function scanRoots(cwd: string, files: string[]): string[] {
  const roots = new Set<string>();
  for (const file of files) {
    let best = "";
    for (let dir = dirname(file); dir !== "." && dir !== "/" && dir !== ""; dir = dirname(dir)) {
      if (MANIFESTS.some(m => existsSync(join(cwd, dir, m)))) best = dir;
    }
    if (!best && file.includes("/") && !MANIFESTS.some(m => existsSync(join(cwd, m)))) best = file.split("/")[0];
    roots.add(best || ".");
  }
  if (roots.has(".")) return ["."];
  const sorted = [...roots].sort();
  return sorted.filter(r => !sorted.some(o => o !== r && r.startsWith(o + "/")));
}

/** `code-search dupes` findings that touch lines this change (and any later
 * change up to the working copy) touched, for the reviewer, which cannot run
 * commands. Optional: without code-search, or on any failure, nothing. */
export async function dupesEvidence(pi: ExtensionAPI, ctx: ExtensionContext, change: Change, signal?: AbortSignal): Promise<string> {
  try {
    const names = await pi.exec("jj", ["--ignore-working-copy", "diff", "-r", change.commit, "--name-only", "--color", "never"],
      { cwd: ctx.cwd, signal, timeout: 10000 });
    const files = names.stdout.split("\n").filter(Boolean);
    if (names.code !== 0 || names.killed || !files.length) return "";
    const scan = await pi.exec("code-search", ["dupes", ...scanRoots(ctx.cwd, files), `--changed=${change.commit}-`, "--top", "8"],
      { cwd: ctx.cwd, signal, timeout: 60000 });
    const first = scan.stdout.split("\n", 1)[0];
    if (scan.code !== 0 || scan.killed || !/^[1-9]\d* findings/.test(first)) return "";
    const report = scan.stdout.length > 12000 ? scan.stdout.slice(0, 12000) + "\n… (truncated)" : scan.stdout;
    return `\nDuplicate-code scan (code-search dupes: copies, near copies and repeated statements that touch lines changed since this change's parent):\n${report}`;
  } catch {
    return "";
  }
}
