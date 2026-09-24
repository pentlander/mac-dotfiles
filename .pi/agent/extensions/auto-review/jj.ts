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
export const changed = (changes: Snapshot, baseline: Record<string, string>): Snapshot => changes.filter(c => baseline[c.id] !== c.commit);

export async function snapshot(pi: ExtensionAPI, ctx: ExtensionContext, signal?: AbortSignal, allMutable = false): Promise<Snapshot> {
  if (!hasJj(ctx.cwd)) return [];
  const result = await pi.exec("jj", ["log", "--no-graph", "--limit", "513", "-r", allMutable ? "mutable()" : "mutable() & ancestors(@)",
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

export async function planOnlyChanges(pi: ExtensionAPI, ctx: ExtensionContext, changes: Snapshot, paths: string[], signal?: AbortSignal): Promise<Snapshot> {
  if (!paths.length) return [];
  if (paths.length > 32 || paths.some(path => !path.endsWith(".md") || path.startsWith("/")
    || path.split("/").some(part => !part || part === "." || part === "..") || /[\\\\\p{Cc}]/u.test(path))) {
    throw Error("Plan paths must be workspace-relative Markdown files without traversal");
  }
  const candidates = changes.filter(c => !c.empty);
  if (candidates.length > 32) throw Error("Too many changed revisions for plan-file coverage");
  const covered: Snapshot = [];
  for (const change of candidates) {
    const result = await pi.exec("jj", ["--ignore-working-copy", "diff", "-r", change.commit, "--name-only", "--color", "never"],
      { cwd: ctx.cwd, signal, timeout: 10000 });
    if (result.code !== 0 || result.killed || Buffer.byteLength(result.stdout) > 32 * 1024) throw Error("Cannot verify plan-only diff scope");
    const files = result.stdout.trimEnd().split("\n").filter(Boolean);
    if (files.length && files.every(path => paths.includes(path))) covered.push(change);
  }
  return covered;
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
  if (Buffer.byteLength(result.stdout) > 160 * 1024) throw Error("Diff exceeds 160 KiB; split the change before automatic review");
  return `Change ID: ${change.id}\nPinned commit: ${change.commit}\nDescription:\n${change.description}\nDiff:\n${result.stdout}`;
}
