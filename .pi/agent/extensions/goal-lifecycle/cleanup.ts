import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CmuxTransport } from "../../lib/cmux-rpc.js";
import { assertGoalArchiveEligible, finishGoalArchive, reserveGoalArchive } from "./lifecycle-state.js";
import { retainedGoalSessionPaths } from "./history-store.js";
import { goalWorkspacesRoot, readGoal, type GoalRecord } from "./registry.js";
import { listOpenGoalWorkspaces } from "./workspace-lifecycle.js";

const staleMessage = "Goal working copy is stale; no cleanup or checkout update was performed. Inspect and recover it separately before retrying.";

function commandError(stderr: string, fallback: string): Error {
  return new Error(stderr.trim() || fallback);
}

function jjStore(workspaceRoot: string): string {
  const marker = path.join(workspaceRoot, ".jj", "repo");
  const metadata = fs.lstatSync(marker);
  if (metadata.isSymbolicLink()) throw new Error("jj repository marker is a symlink");
  if (metadata.isDirectory()) return fs.realpathSync(marker);
  if (!metadata.isFile()) throw new Error("jj repository marker is invalid");
  const target = fs.readFileSync(marker, "utf8").trim();
  if (!target) throw new Error("jj repository marker is empty");
  return fs.realpathSync(path.resolve(path.dirname(marker), target));
}

function optionalStat(file: string): fs.Stats | undefined {
  try { return fs.lstatSync(file); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

function quarantinePath(goal: GoalRecord): string {
  const directory = path.join(goalWorkspacesRoot(), ".goal-archive-quarantine");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const metadata = fs.lstatSync(directory);
  if (!metadata.isDirectory() || metadata.isSymbolicLink() || fs.realpathSync(directory) !== path.join(fs.realpathSync(goalWorkspacesRoot()), ".goal-archive-quarantine")) {
    throw new Error("Archive quarantine path is not a real managed directory");
  }
  return path.join(directory, goal.id);
}

export interface ArchiveInspection { root: string; identity?: { dev: number; ino: number }; tip?: { changeId: string; commitId: string } }

function assertHistoryOutside(goal: GoalRecord, root: string): void {
  const within = (base: string, file: string) => {
    const relative = path.relative(base, file);
    return !relative || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  };
  const canonicalRoot = fs.existsSync(root) ? fs.realpathSync(root) : root;
  for (const file of [goal.pi.sessionFile, ...retainedGoalSessionPaths()]) {
    if (!file) continue;
    if (within(root, path.resolve(file)) || (fs.existsSync(file) && within(canonicalRoot, fs.realpathSync(file)))) {
      throw new Error("A saved Pi session resolves inside the checkout; move it outside before archiving");
    }
  }
}

async function checkWorkspace(pi: ExtensionAPI, goal: GoalRecord): Promise<ArchiveInspection> {
  if (goal.jj.ancestry === "existing" || path.resolve(goal.jj.workspaceRoot) === path.resolve(goal.repositoryRoot)) {
    throw new Error("Attached repository workspaces cannot be archived");
  }
  const root = path.resolve(goal.jj.workspaceRoot);
  const managed = path.resolve(goalWorkspacesRoot());
  const relative = path.relative(managed, root);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Refusing to remove a workspace outside ${managed}`);
  }
  let identity: { dev: number; ino: number } | undefined;
  let tip: { changeId: string; commitId: string } | undefined;
  try {
    const metadata = fs.lstatSync(root);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error("workspace path is not a real directory");
    const realRelative = path.relative(fs.realpathSync(managed), fs.realpathSync(root));
    if (!realRelative || realRelative === ".." || realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) {
      throw new Error("workspace path escapes the managed directory");
    }
    identity = { dev: metadata.dev, ino: metadata.ino };
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  if (!identity && goal.archive?.state !== "archiving") throw new Error("Goal checkout is missing; cannot verify ownership for archive");
  if (identity) {
    if (jjStore(root) !== jjStore(goal.repositoryRoot)) throw new Error("Goal checkout belongs to a different jj repository");
    const diff = await pi.exec("jj", ["-R", root, "--config", "snapshot.auto-update-stale=false", "diff", "--summary", "-r", "@"], { timeout: 30_000 });
    if (diff.code !== 0) throw new Error(/working copy is stale/i.test(diff.stderr) ? staleMessage : commandError(diff.stderr, "Unable to verify goal workspace").message);
    if (diff.stdout.trim()) throw new Error("Refusing to archive a goal whose jj working-copy change is not empty");
    // Excluded tracked paths can contain unsnapshotted bytes even when jj diff is empty.
    const sparse = await pi.exec("jj", ["-R", root, "--ignore-working-copy", "sparse", "list"], { timeout: 30_000 });
    if (sparse.code !== 0) throw commandError(sparse.stderr, "Unable to inspect goal sparse patterns");
    if (sparse.stdout.trim() !== ".") throw new Error("Refusing to archive a non-full sparse checkout; inspect excluded files without resetting sparse patterns");
    const workspace = await pi.exec("jj", ["-R", root, "--config", "snapshot.auto-update-stale=false", "workspace", "root"], { timeout: 30_000 });
    if (workspace.code !== 0 || fs.realpathSync(workspace.stdout.trim()) !== fs.realpathSync(root)) {
      throw new Error("Goal checkout is not the recorded jj workspace root");
    }
    const listed = await pi.exec("jj", ["-R", root, "--ignore-working-copy", "workspace", "list", "-T",
      "name ++ \"\\t\" ++ if(root, root, \"\") ++ \"\\n\""], { timeout: 30_000 });
    const matches = listed.stdout.split("\n").map((line) => line.split("\t"))
      .filter(([name, location]) => name === goal.jj.workspaceName && location && fs.realpathSync(location) === fs.realpathSync(root));
    if (listed.code !== 0 || matches.length !== 1) throw new Error("Goal jj workspace name or recorded root does not match");
    const files = await pi.exec("jj", ["-R", root, "--config", "snapshot.auto-update-stale=false", "file", "list", "-r", "@", "-T", "path ++ \"\\0\""], { timeout: 30_000 });
    if (files.code !== 0) throw commandError(files.stderr, "Unable to inventory tracked goal files");
    const tracked = new Set(files.stdout.split("\0").filter(Boolean));
    const inspect = (directory: string, prefix = "") => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (!prefix && entry.name === ".jj") continue;
        if (!prefix && entry.name === ".git") throw new Error("A separate .git directory or file in the goal checkout must be inspected before archive");
        const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) inspect(full, relative);
        else if (!tracked.has(relative)) throw new Error(`Refusing to remove an untracked or ignored file: ${JSON.stringify(relative.slice(0, 120))}`);
      }
    };
    inspect(root);
    const current = await pi.exec("jj", ["-R", root, "--config", "snapshot.auto-update-stale=false", "log", "-r", "@", "--no-graph", "-T", "change_id ++ \"\\n\" ++ commit_id ++ \"\\n\""], { timeout: 30_000 });
    if (current.code !== 0) throw commandError(current.stderr, "Unable to pin goal working-copy change");
    const [changeId, commitId] = current.stdout.trim().split("\n");
    if (!/^[k-z]{32}$/.test(changeId ?? "") || !/^[0-9a-f]{40}$/.test(commitId ?? "")) {
      throw new Error("Unable to pin full jj change and commit IDs for archive");
    }
    tip = { changeId: changeId!, commitId: commitId! };
  }
  return { root, identity, tip };
}

async function abandonEmptyTip(pi: ExtensionAPI, goal: GoalRecord, tip: { changeId: string; commitId: string }): Promise<void> {
  const id = tip.commitId;
  // Evaluate eligibility within abandon itself; never move or delete a bookmark.
  const guarded = `${id} & empty() & ~merges() & ~immutable() & ~remote_bookmarks() & ~working_copies() & heads(all()) & ~bookmarks()`;
  const abandoned = await pi.exec("jj", ["-R", goal.repositoryRoot, "--ignore-working-copy", "abandon", "--retain-bookmarks", "-r", guarded], { timeout: 30_000 });
  if (abandoned.code !== 0) throw commandError(abandoned.stderr, "Unable to abandon the empty goal tip");
  const visible = await pi.exec("jj", ["-R", goal.repositoryRoot, "--ignore-working-copy", "log", "-r", "all()", "--no-graph", "-T", "commit_id ++ \"\\n\""], { timeout: 30_000 });
  if (visible.code !== 0) throw commandError(visible.stderr, "Unable to verify goal tip abandonment");
  // Intersecting an explicit ID with all() makes a hidden commit visible again in jj.
  if (visible.stdout.split("\n").includes(id)) throw new Error("Goal tip is bookmarked, has descendants, or changed; no bookmark was modified");
}

export async function inspectArchiveGoal(pi: ExtensionAPI, cmux: CmuxTransport, goal: GoalRecord): Promise<ArchiveInspection> {
  if (goal.archive?.state === "archived") throw new Error("Goal is already archived");
  if (goal.status === "creating" || goal.cmux.workspaceId === `pending-${goal.id}`) {
    throw new Error("Goal creation is unresolved; reconcile its cmux workspace before archive");
  }
  const inspected = await checkWorkspace(pi, goal);
  assertHistoryOutside(goal, inspected.root);
  assertGoalArchiveEligible(goal.id);
  if ((await listOpenGoalWorkspaces(cmux)).some((workspace) => workspace.workspace_id.toLowerCase() === goal.cmux.workspaceId.toLowerCase())) {
    throw new Error("Close the goal's cmux workspace before archiving it");
  }
  return inspected;
}

/** Called only after one explicit confirmation covering all selected goals. */
export async function archiveGoal(pi: ExtensionAPI, cmux: CmuxTransport, ctx: ExtensionContext, goal: GoalRecord,
  initial: ArchiveInspection, signal?: AbortSignal): Promise<{ pruning: "abandoned" | "retained"; warning?: string }> {
  const latest = readGoal(goal.id);
  if (!latest || latest.jj.workspaceRoot !== goal.jj.workspaceRoot || latest.updatedAt !== goal.updatedAt) {
    throw new Error("Goal changed during archive confirmation");
  }
  const checked = await inspectArchiveGoal(pi, cmux, latest);
  if (checked.identity?.dev !== initial.identity?.dev || checked.identity?.ino !== initial.identity?.ino
    || checked.tip?.commitId !== initial.tip?.commitId) {
    throw new Error("Goal workspace or change changed during archive confirmation");
  }
  assertGoalArchiveEligible(goal.id);
  if (signal?.aborted) throw new Error("Archive request cancelled before removal");
  const tip = checked.tip ?? latest.archive?.tip;
  const destination = quarantinePath(goal);
  const removal = checked.identity ? { path: destination, ...checked.identity } : latest.archive?.removal;
  if (removal && path.resolve(removal.path) !== destination) throw new Error("Archive quarantine identity changed");
  const previous = optionalStat(destination);
  if (checked.identity && previous) throw new Error("Archive quarantine is already occupied; refusing to replace it");
  if (previous && (!removal || !previous.isDirectory() || previous.isSymbolicLink()
    || previous.dev !== removal.dev || previous.ino !== removal.ino)) throw new Error("Archive quarantine identity changed");
  if (!checked.identity && optionalStat(checked.root)) throw new Error("An unverified workspace appeared at the archived path");
  if (signal?.aborted) throw new Error("Archive request cancelled before removal");
  reserveGoalArchive(goal.id, latest.updatedAt, latest.jj.workspaceRoot, tip, removal);
  // Forget while the checkout still exists: jj omits a removed workspace's root from
  // workspace-list output, so a retry cannot safely identify it by name afterward.
  if (checked.identity) {
    const listed = await pi.exec("jj", ["-R", goal.repositoryRoot, "--ignore-working-copy", "workspace", "list", "-T", "name ++ \"\\t\" ++ if(root, root, \"\") ++ \"\\n\""], { timeout: 30_000 });
    if (listed.code !== 0) throw commandError(listed.stderr, "Unable to list jj workspaces; archive is incomplete");
    const registrations = listed.stdout.split("\n").map((line) => line.split("\t"))
      .filter(([name]) => name === goal.jj.workspaceName);
    if (registrations.length !== 1 || !registrations[0]![1]
      || fs.realpathSync(registrations[0]![1]) !== fs.realpathSync(checked.root)) {
      throw new Error("jj workspace name now belongs to another checkout; archive is incomplete");
    }
    const metadata = fs.lstatSync(checked.root);
    if (!metadata.isDirectory() || metadata.isSymbolicLink() || metadata.dev !== checked.identity.dev || metadata.ino !== checked.identity.ino) {
      throw new Error("Workspace path changed before removal; archive is incomplete");
    }
    const forgotten = await pi.exec("jj", ["-R", goal.repositoryRoot, "--ignore-working-copy", "workspace", "forget", goal.jj.workspaceName], { timeout: 30_000 });
    if (forgotten.code !== 0) throw commandError(forgotten.stderr, "Unable to forget jj workspace; archive is incomplete");
    fs.renameSync(checked.root, destination);
  }
  // The marker blocks startup before removal; a partial quarantine can be retried by inode.
  if (removal) {
    const metadata = optionalStat(destination);
    if (metadata && (!metadata.isDirectory() || metadata.isSymbolicLink()
      || metadata.dev !== removal.dev || metadata.ino !== removal.ino)) throw new Error("Archive quarantine identity changed");
    if (metadata) fs.rmSync(destination, { recursive: true, force: false });
  }
  finishGoalArchive(goal.id);
  if (tip) {
    try {
      await abandonEmptyTip(pi, goal, tip);
      ctx.ui.notify(`Abandoned unbookmarked empty goal tip ${tip.changeId}`, "info");
      return { pruning: "abandoned" };
    } catch (error) {
      const warning = `Goal archived, but its empty jj tip was not abandoned: ${error instanceof Error ? error.message : String(error)}`;
      ctx.ui.notify(warning, "warning");
      return { pruning: "retained", warning };
    }
  }
  const warning = "Goal archived; no on-disk jj tip was available to abandon";
  ctx.ui.notify(warning, "warning");
  return { pruning: "retained", warning };
}

export async function archiveGoals(pi: ExtensionAPI, cmux: CmuxTransport, ctx: ExtensionContext, goals: GoalRecord[], signal?: AbortSignal) {
  if (signal?.aborted) return { status: "cancelled", results: [] } as const;
  if (!ctx.hasUI) throw new Error("Archive requires an interactive batch confirmation");
  if (!goals.length || goals.length > 20 || new Set(goals.map((goal) => goal.id)).size !== goals.length) {
    throw new Error("Choose 1–20 distinct goals to archive");
  }
  // Preflight the entire requested set before asking for confirmation or removing a directory.
  const inspected: ArchiveInspection[] = [];
  for (const goal of goals) {
    if (signal?.aborted) return { status: "cancelled", results: [] } as const;
    try { inspected.push(await inspectArchiveGoal(pi, cmux, goal)); }
    catch (error) { throw new Error(`Cannot archive ${goal.name} (${goal.id}): ${error instanceof Error ? error.message : String(error)}`); }
  }
  if (signal?.aborted) return { status: "cancelled", results: [] } as const;
  const confirmed = await ctx.ui.confirm(`Archive ${goals.length} goal workspace${goals.length === 1 ? "" : "s"}?`, [
    ...goals.map((goal, index) => `${goal.name} [${goal.status}] (${goal.id})\n  ${inspected[index]!.root}`),
    "", "Each managed jj workspace directory will be removed. Goal records, plans and saved Pi chats stay read-only.",
    "Only unbookmarked empty goal tips may be abandoned; bookmarks and nonempty work remain. A failed archive stops the batch for inspection.",
    "Recorded jj IDs do not guarantee that unreachable commits remain recoverable.",
  ].join("\n"), { signal });
  if (!confirmed || signal?.aborted) return { status: "cancelled", results: [] } as const;
  const results: { id: string; name: string; status: "archived" | "failed" | "skipped";
    pruning?: "abandoned" | "retained"; warning?: string; message?: string }[] = [];
  for (let index = 0; index < goals.length; index++) {
    const goal = goals[index]!;
    if (signal?.aborted) {
      for (const rest of goals.slice(index)) results.push({ id: rest.id, name: rest.name, status: "skipped", message: "Archive request cancelled" });
      break;
    }
    try {
      const outcome = await archiveGoal(pi, cmux, ctx, goal, inspected[index]!, signal);
      results.push({ id: goal.id, name: goal.name, status: "archived", ...outcome });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      results.push({ id: goal.id, name: goal.name,
        status: signal?.aborted && message === "Archive request cancelled before removal" ? "skipped" : "failed", message });
      for (const rest of goals.slice(index + 1)) results.push({ id: rest.id, name: rest.name, status: "skipped" });
      break;
    }
  }
  return { status: results.every((result) => result.status === "archived") ? "completed" : "partial", results };
}
