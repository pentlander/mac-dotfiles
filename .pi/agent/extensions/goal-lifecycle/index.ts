import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  DirectCmuxTransport,
  cmuxCommand,
  workspaceResult,
  type CmuxTransport,
} from "../../lib/cmux-rpc.js";
import { readGoalProgress, registerGoalProgress } from "./progress.js";
import { readGoalPlans } from "./plans.js";
import { registerGoalHistory } from "./history-tools.js";
import { HandoffParams, registerGoalHandoff, saveGoalHandoff, validateHandoff, saveGoalDescription, validateGoalDescription, type GoalHandoffData } from "./handoff.js";
import { rememberGoalSession } from "./history-store.js";
import { recordGoalStop, registerGoalStopTelemetry } from "./stop-telemetry.js";
import { claimGoalRuntime } from "./lifecycle-state.js";
import { archiveGoals } from "./cleanup.js";
import { closeGoalWorkspace, listOpenGoalWorkspaces, resumeGoalWorkspace } from "./workspace-lifecycle.js";
import {
  deleteDoneGoal,
  deleteArchivedDoneGoal,
  deriveWorkspaceDestination,
  findGoal,
  goalForContext,
  goalWorkspacesRoot,
  listGoals,
  readGoal,
  slugifyGoalName,
  updateGoal,
  writeGoal,
  type GoalAncestry,
  type GoalRecord,
  type GoalStatus,
} from "./registry.js";

interface JjSnapshot {
  repositoryRoot: string;
  workspaceRoot: string;
  workspaceName: string;
  changeId: string;
  commitId: string;
}

interface ParsedGoalArgs {
  name: string;
  repository?: string;
}

interface ParsedForkArgs {
  name: string;
  ancestry?: Exclude<GoalAncestry, "existing">;
  description?: string;
  handoff?: GoalHandoffData;
}

interface ParsedNewArgs {
  name: string;
  repository?: string;
  description?: string;
}

interface ForkOutcome {
  status: "created" | "cancelled" | "failed";
  message: string;
  goalId?: string;
  workspaceRoot?: string;
  workspaceId?: string;
  ancestry?: ParsedForkArgs["ancestry"];
  recoveryRequired?: boolean;
  handoffSaved?: boolean;
  descriptionSaved?: boolean;
  kickoffRequested?: boolean;
}

const STATUS_KEY = "goal";
const STATUS_COLORS: Record<GoalStatus, string> = {
  creating: "#FFD60A",
  active: "#30D158",
  parked: "#FF9F0A",
  done: "#8E8E93",
  error: "#FF453A",
};

function firstString(value: unknown, maximum = 4096): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || Buffer.byteLength(trimmed, "utf8") > maximum || /\p{Cc}/u.test(trimmed)) return undefined;
  return trimmed;
}

function tokenize(value: string): string[] {
  const tokens: string[] = [];
  let token = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let started = false;
  for (const character of value) {
    if (escaped) {
      token += character;
      escaped = false;
      started = true;
      continue;
    }
    if (character === "\\" && quote !== "'") {
      escaped = true;
      started = true;
      continue;
    }
    if (quote) {
      if (character === quote) quote = null;
      else token += character;
      started = true;
      continue;
    }
    if (character === "'" || character === '"') {
      // Equals-form option values may start with a quote after the option prefix.
      // Leave apostrophes in ordinary names (e.g. O'Brien) as literal text.
      if (!started || token === "--description=" || token === "--repo=") quote = character;
      else token += character;
      started = true;
      continue;
    }
    if (/\s/.test(character)) {
      if (started) {
        tokens.push(token);
        token = "";
        started = false;
      }
      continue;
    }
    token += character;
    started = true;
  }
  if (quote || escaped) throw new Error("Unterminated quote or escape");
  if (started) tokens.push(token);
  return tokens;
}

function parseGoalArgs(value: string): ParsedGoalArgs {
  const words = tokenize(value);
  const name: string[] = [];
  let repository: string | undefined;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (word === "--repo") {
      repository = words[index + 1];
      index += 1;
      if (!repository) throw new Error("--repo requires a path");
    } else if (word.startsWith("--repo=")) {
      repository = word.slice("--repo=".length);
      if (!repository) throw new Error("--repo requires a path");
    } else if (word.startsWith("--")) {
      throw new Error(`Unknown option: ${word}`);
    } else {
      name.push(word);
    }
  }
  return { name: name.join(" ").trim(), ...(repository ? { repository } : {}) };
}

function parseCreationArgs(value: string, allowRepo: boolean): ParsedForkArgs & ParsedNewArgs {
  const words = tokenize(value);
  const name: string[] = [];
  let ancestry: ParsedForkArgs["ancestry"];
  let repository: string | undefined;
  let description: string | undefined;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (!allowRepo && (word === "--stacked" || word === "--independent")) {
      const selected = word.slice(2) as ParsedForkArgs["ancestry"];
      if (ancestry && ancestry !== selected) throw new Error("Choose either --stacked or --independent");
      ancestry = selected;
    } else if (word === "--description" || (allowRepo && word === "--repo")) {
      const value = words[++index];
      if (!value || value.startsWith("--")) throw new Error(`${word} requires a value`);
      if (word === "--description") description = value;
      else repository = value;
    } else if (word.startsWith("--description=") || (allowRepo && word.startsWith("--repo="))) {
      const [option, ...parts] = word.split("=");
      const value = parts.join("=");
      if (!value) throw new Error(`${option} requires a value`);
      if (option === "--description") description = value;
      else repository = value;
    } else if (word.startsWith("--")) {
      throw new Error(`Unknown option: ${word}`);
    } else name.push(word);
  }
  return { name: name.join(" ").trim(), ...(ancestry ? { ancestry } : {}),
    ...(repository ? { repository } : {}), ...(description ? { description } : {}) };
}

function parseForkArgs(value: string): ParsedForkArgs { return parseCreationArgs(value, false); }
function parseNewArgs(value: string): ParsedNewArgs { return parseCreationArgs(value, true); }

function recentRepositories(): string[] {
  return [...new Set(listGoals().map((goal) => goal.repositoryRoot))].slice(0, 10);
}

function normalizedPath(value: string): string {
  if (value === "~") return process.env.HOME || value;
  if (value.startsWith("~/")) return path.join(process.env.HOME || "~", value.slice(2));
  return path.resolve(value);
}

function canonicalRepositoryRoot(workspaceRoot: string): string {
  const marker = path.join(workspaceRoot, ".jj", "repo");
  try {
    if (fs.statSync(marker).isDirectory()) return workspaceRoot;
    const target = fs.readFileSync(marker, "utf8").trim();
    const resolved = path.resolve(path.dirname(marker), target);
    if (path.basename(resolved) === "repo" && path.basename(path.dirname(resolved)) === ".jj") {
      return path.dirname(path.dirname(resolved));
    }
  } catch {
    // The jj command already validated the workspace; retain its root as a safe fallback.
  }
  return workspaceRoot;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function commandError(stderr: string, fallback: string): string {
  return firstString(stderr.split("\n").find((line) => line.trim()), 500) || fallback;
}

async function inspectJj(pi: ExtensionAPI, requestedRoot: string): Promise<JjSnapshot> {
  const root = normalizedPath(requestedRoot);
  const workspace = await pi.exec("jj", ["-R", root, "workspace", "root"], { timeout: 10_000 });
  if (workspace.code !== 0) throw new Error(commandError(workspace.stderr, `Not a jj workspace: ${root}`));
  const workspaceRoot = firstString(workspace.stdout, 4096);
  if (!workspaceRoot) throw new Error("jj returned no workspace root");

  const identity = await pi.exec("jj", [
    "-R", workspaceRoot, "log", "-r", "@", "--no-graph",
    "-T", 'change_id.short(12) ++ "\\n" ++ commit_id.short(12) ++ "\\n"',
  ], { timeout: 10_000 });
  if (identity.code !== 0) throw new Error(commandError(identity.stderr, "Could not inspect the jj working copy"));
  const [changeId, commitId] = identity.stdout.trim().split("\n");
  if (!firstString(changeId, 128) || !firstString(commitId, 128)) throw new Error("jj returned incomplete working-copy identifiers");

  let workspaceName = path.basename(workspaceRoot);
  const workspaces = await pi.exec("jj", [
    "-R", workspaceRoot, "workspace", "list",
    "-T", 'name ++ "\\t" ++ target.commit_id().short(12) ++ "\\n"',
  ], { timeout: 10_000 });
  if (workspaces.code === 0) {
    const match = workspaces.stdout.split("\n")
      .map((line) => line.split("\t"))
      .find((parts) => parts[1] === commitId);
    if (match?.[0]) workspaceName = match[0];
  }

  return {
    repositoryRoot: canonicalRepositoryRoot(workspaceRoot),
    workspaceRoot,
    workspaceName,
    changeId,
    commitId,
  };
}

function currentSessionId(ctx: ExtensionContext): string | undefined {
  return firstString(ctx.sessionManager.getSessionId(), 128) || firstString(process.env.PI_SESSION_ID, 128);
}

function resolveCurrentGoal(ctx: ExtensionContext): GoalRecord | null {
  return goalForContext(
    firstString(process.env.PI_GOAL_ID, 128),
    firstString(process.env.CMUX_WORKSPACE_ID, 128),
    currentSessionId(ctx),
  );
}

function withUpdate(goal: GoalRecord, update: Partial<GoalRecord>): GoalRecord {
  return { ...goal, ...update, updatedAt: new Date().toISOString() };
}

async function refreshGoalJj(pi: ExtensionAPI, goal: GoalRecord): Promise<GoalRecord> {
  try {
    const snapshot = await inspectJj(pi, goal.jj.workspaceRoot);
    return updateGoal(goal.id, (current) => withUpdate(current, {
      repositoryRoot: snapshot.repositoryRoot,
      jj: { ...snapshot, ancestry: current.jj.ancestry },
    })) || goal;
  } catch {
    return goal;
  }
}

async function showGoalStatus(cmux: CmuxTransport, goal: GoalRecord): Promise<void> {
  if (goal.status === "done") {
    await cmux.command(cmuxCommand("clear_status", [STATUS_KEY, `--tab=${goal.cmux.workspaceId}`]));
    return;
  }
  const label = `${goal.status[0].toUpperCase()}${goal.status.slice(1)}: ${goal.name}`.slice(0, 80);
  await cmux.command(cmuxCommand("set_status", [
    STATUS_KEY,
    label,
    `--icon=${goal.status === "parked" ? "pause.fill" : "target"}`,
    `--color=${STATUS_COLORS[goal.status]}`,
    "--priority=80",
    `--tab=${goal.cmux.workspaceId}`,
  ]));
}

async function showAllGoalStatuses(cmux: CmuxTransport, ctx: ExtensionContext): Promise<void> {
  let openIds: Set<string>;
  try { openIds = new Set((await listOpenGoalWorkspaces(cmux)).map((workspace) => workspace.workspace_id.toLowerCase())); }
  catch { ctx.ui.notify("Goal state was saved, but cmux workspace inventory failed", "warning"); return; }
  const goals = listGoals().filter((goal) => openIds.has(goal.cmux.workspaceId.toLowerCase()));
  const results = await Promise.allSettled(goals.map((goal) => showGoalStatus(cmux, goal)));
  const failures = results.filter((result) => result.status === "rejected");
  if (failures.length) ctx.ui.notify(`Goal state was saved, but ${failures.length} cmux status update${failures.length === 1 ? "" : "s"} failed`, "warning");
}

async function renameCmuxWorkspace(cmux: CmuxTransport, goal: GoalRecord): Promise<void> {
  await cmux.rpc("workspace.rename", { workspace_id: goal.cmux.workspaceId, title: goal.name });
}

function describeGoal(goal: GoalRecord, current = false): string {
  const marker = current ? "*" : " ";
  const ancestry = goal.jj.ancestry === "existing" ? "attached" : goal.jj.ancestry;
  const runs = goal.externalRuns.slice(0, 3).map((run) => `${run.provider}:${run.id}=${run.status}`).join(", ");
  return [
    `${marker} [${goal.archive?.state ?? goal.status}] ${goal.name} (${goal.id.slice(0, 8)})`,
    `    ${goal.jj.workspaceRoot} · ${goal.jj.changeId} · ${ancestry}`,
    ...(runs ? [`    runs: ${runs}`] : []),
  ].join("\n");
}

interface GoalLifecycleDependencies {
  cmux?: CmuxTransport;
}

export default function goalLifecycleExtension(pi: ExtensionAPI, dependencies: GoalLifecycleDependencies = {}): void {
  const cmux = dependencies.cmux || new DirectCmuxTransport();
  let denied = false;
  let closing = false;
  let lifecycleBusy = false;
  const currentGoal = (ctx: ExtensionContext) => denied || closing ? null : resolveCurrentGoal(ctx);
  pi.on("tool_call", () => denied || closing ? { block: true, reason: "Goal runtime is unavailable or closing" } : undefined);

  pi.registerCommand("goal", {
    description: "Show, attach, or rename the current goal. Usage: /goal [name] [--repo path]",
    handler: async (args, ctx) => {
      if (denied || closing) return;
      let parsed: ParsedGoalArgs;
      try {
        parsed = parseGoalArgs(args);
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
        return;
      }
      const existing = currentGoal(ctx);
      if (!parsed.name && !parsed.repository) {
        if (!existing) ctx.ui.notify("No goal is attached. Use /goal <name> [--repo path].", "info");
        else ctx.ui.notify(describeGoal(await refreshGoalJj(pi, existing), true), "info");
        return;
      }
      const workspaceId = firstString(process.env.CMUX_WORKSPACE_ID, 128);
      if (!workspaceId) {
        ctx.ui.notify("Goal attachment requires a cmux workspace", "error");
        return;
      }
      const name = firstString(parsed.name || existing?.name, 80);
      if (!name) {
        ctx.ui.notify("Goal names must be 1-80 printable characters", "error");
        return;
      }
      try {
        const snapshot = await inspectJj(pi, parsed.repository || existing?.jj.workspaceRoot || ctx.cwd);
        const now = new Date().toISOString();
        const goal: GoalRecord = {
          version: 1,
          id: existing?.id || randomUUID(),
          name,
          slug: slugifyGoalName(name),
          status: "active",
          createdAt: existing?.createdAt || now,
          updatedAt: now,
          repositoryRoot: snapshot.repositoryRoot,
          jj: {
            ...snapshot,
            ancestry: existing?.jj.ancestry || "existing",
          },
          pi: {
            sessionId: currentSessionId(ctx),
            sessionFile: ctx.sessionManager.getSessionFile?.(),
            cwd: ctx.cwd,
          },
          cmux: {
            workspaceId,
            ...(firstString(process.env.CMUX_SURFACE_ID, 128) ? { surfaceId: firstString(process.env.CMUX_SURFACE_ID, 128) } : {}),
          },
          externalRuns: existing?.externalRuns || [],
        };
        if (existing && goal.pi.sessionId) claimGoalRuntime(goal.id, goal.pi.sessionId, workspaceId, process.env.PI_GOAL_RESUME_TOKEN);
        writeGoal(goal);
        if (goal.pi.sessionId) {
          if (!existing) claimGoalRuntime(goal.id, goal.pi.sessionId, workspaceId, process.env.PI_GOAL_RESUME_TOKEN);
        }
        rememberGoalSession(goal.id, ctx);
        await Promise.all([showAllGoalStatuses(cmux, ctx), renameCmuxWorkspace(cmux, goal)]);
        ctx.ui.notify(`${existing ? "Updated" : "Attached"} goal: ${goal.name}`, "info");
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    },
  });

  pi.registerCommand("goals", {
    description: "List active, parked, completed, and errored goals",
    handler: async (_args, ctx) => {
      const goals = listGoals();
      const selected = currentGoal(ctx);
      if (!goals.length) {
        ctx.ui.notify("No registered goals", "info");
        return;
      }
      ctx.ui.notify(goals.map((goal) => describeGoal(goal, goal.id === selected?.id)).join("\n"), "info");
    },
  });

  pi.registerCommand("goal-park", {
    description: "Save the current goal and close its cmux workspace, confirming process termination where needed",
    handler: async (_args, ctx) => {
      const goal = currentGoal(ctx);
      if (!goal) {
        ctx.ui.notify("No goal is attached to this workspace", "error");
        return;
      }
      if (lifecycleBusy) { ctx.ui.notify("A goal lifecycle command is already running", "warning"); return; }
      lifecycleBusy = true;
      try { await closeGoalWorkspace(pi, cmux, ctx, goal, "parked", () => { closing = true; }); }
      catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
      finally { lifecycleBusy = false; closing = false; }
    },
  });

  pi.registerCommand("goal-done", {
    description: "Mark the current goal complete, then optionally close its cmux workspace without deleting files",
    handler: async (_args, ctx) => {
      const goal = currentGoal(ctx);
      if (!goal) {
        ctx.ui.notify("No goal is attached to this workspace", "error");
        return;
      }
      if (!ctx.hasUI) { ctx.ui.notify("Goal completion requires interactive confirmation", "error"); return; }
      if (lifecycleBusy) { ctx.ui.notify("A goal lifecycle command is already running", "warning"); return; }
      lifecycleBusy = true;
      try {
        const confirmed = await ctx.ui.confirm("Complete goal?", `Mark “${goal.name}” done? Files and its jj workspace are preserved. You can choose whether to close its cmux workspace afterward.`);
        if (!confirmed) return;
        const done = updateGoal(goal.id, (current) => withUpdate(current, { status: "done" }));
        if (!done) return;
        try { recordGoalStop(done, ctx, "accepted", randomUUID()); }
        catch { ctx.ui.notify("Goal was completed, but its stop telemetry could not be saved.", "warning"); }
        try { await showGoalStatus(cmux, done); }
        catch { ctx.ui.notify("Goal was completed, but its native status could not be cleared.", "warning"); }
        ctx.ui.notify(`Completed goal: ${done.name}`, "info");
        try { await closeGoalWorkspace(pi, cmux, ctx, done, "done", () => { closing = true; }); }
        catch (error) { ctx.ui.notify(`Goal completion was saved, but workspace close was not confirmed. ${error instanceof Error ? error.message : String(error)}`, "error"); }
      } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
      finally { lifecycleBusy = false; closing = false; }
    },
  });

  const deleteCompletedCommand = async (args: string, ctx: ExtensionContext) => {
      const current = currentGoal(ctx);
      const completed = listGoals().filter((goal) => goal.status === "done" && goal.archive?.state !== "archiving" && goal.id !== current?.id);
      let goal: GoalRecord | null = null;
      const selector = args.trim();
      if (selector) goal = findGoal(selector, completed);
      else if (completed.length) {
        const labels = completed.map((candidate) => `${candidate.name} (${candidate.id.slice(0, 8)})`);
        const choice = await ctx.ui.select("Delete completed goal", labels);
        const index = choice ? labels.indexOf(choice) : -1;
        if (index >= 0) goal = completed[index]!;
      }
      if (!goal) {
        ctx.ui.notify(selector ? `No unique completed goal matches “${selector}”` : "No completed goals are available to delete", selector ? "error" : "info");
        return;
      }
      if (goal.archive?.state === "archived") {
        if (!ctx.hasUI) { ctx.ui.notify("Deleting archived history requires interactive confirmation", "error"); return; }
        if (!await ctx.ui.confirm("Permanently delete archived goal history?", [
          `Goal: ${goal.name} (${goal.id})`,
          "This deletes its SQLite record, plans, tasks and links. The saved Pi chat remains. No jj workspace or files will be touched.",
        ].join("\n"))) return;
        if (!deleteArchivedDoneGoal(goal.id, goal.updatedAt, goal.jj.workspaceRoot)) {
          ctx.ui.notify("Archived goal changed during deletion; no record was removed", "error");
          return;
        }
        ctx.ui.notify(`Deleted archived goal record: ${goal.name}`, "info");
        return;
      }
      if (goal.jj.ancestry === "existing" || path.resolve(goal.jj.workspaceRoot) === path.resolve(goal.repositoryRoot)) {
        ctx.ui.notify("Attached repository workspaces cannot be deleted by /goal-delete", "error");
        return;
      }
      const workspaceRoot = path.resolve(goal.jj.workspaceRoot);
      const managedRoot = path.resolve(goalWorkspacesRoot());
      const relative = path.relative(managedRoot, workspaceRoot);
      if (!relative || relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) {
        ctx.ui.notify(`Refusing to delete a workspace outside ${managedRoot}`, "error");
        return;
      }

      let workspaceExists = false;
      let workspaceIdentity: { dev: number; ino: number } | undefined;
      const staleGoal = "Goal working copy is stale; no deletion or checkout update was performed. "
        + "jj workspace update-stale can overwrite unsnapshotted files. Inspect and recover this workspace separately before retrying.";
      try {
        const metadata = fs.lstatSync(workspaceRoot);
        if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error("workspace path is not a real directory");
        workspaceExists = true;
        workspaceIdentity = { dev: metadata.dev, ino: metadata.ino };
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") workspaceExists = false;
        else {
          ctx.ui.notify(`Cannot validate goal workspace: ${error instanceof Error ? error.message : String(error)}`, "error");
          return;
        }
      }

      if (workspaceExists) {
        const diff = await pi.exec("jj", ["-R", workspaceRoot, "--config", "snapshot.auto-update-stale=false", "diff", "--summary", "-r", "@"], { timeout: 30_000 });
        if (diff.code !== 0) {
          ctx.ui.notify(/working copy is stale/i.test(diff.stderr) ? staleGoal : commandError(diff.stderr, "Unable to verify the goal workspace"), "error");
          return;
        }
        if (diff.stdout.trim()) {
          ctx.ui.notify("Refusing to delete a goal whose jj working-copy change is not empty", "error");
          return;
        }
      }

      try {
        const windows = await cmux.rpc("window.list");
        const windowRows = Array.isArray(windows.windows) ? windows.windows : [];
        const workspaceRows: unknown[] = [];
        if (windowRows.length) {
          for (const value of windowRows) {
            if (!value || typeof value !== "object" || Array.isArray(value)) continue;
            const windowId = (value as Record<string, unknown>).id;
            if (typeof windowId !== "string") continue;
            const listed = await cmux.rpc("workspace.list", { window_id: windowId });
            if (Array.isArray(listed.workspaces)) workspaceRows.push(...listed.workspaces);
          }
        } else {
          const listed = await cmux.rpc("workspace.list");
          if (Array.isArray(listed.workspaces)) workspaceRows.push(...listed.workspaces);
        }
        const stillOpen = workspaceRows.some((value) => value && typeof value === "object" && !Array.isArray(value)
          && ((value as Record<string, unknown>).id === goal!.cmux.workspaceId
            || (value as Record<string, unknown>).workspace_id === goal!.cmux.workspaceId));
        if (stillOpen) {
          ctx.ui.notify("Close the goal's cmux workspace before deleting it", "error");
          return;
        }
      } catch (error) {
        ctx.ui.notify(`Unable to verify that the cmux workspace is closed: ${error instanceof Error ? error.message : String(error)}`, "error");
        return;
      }

      const confirmed = await ctx.ui.confirm(
        "Permanently delete completed goal?",
        [
          `Goal: ${goal.name}`,
          `jj workspace: ${workspaceRoot}`,
          "This forgets the jj workspace, deletes its directory, checklist, decisions, external-run bindings, and registry record. This cannot be undone.",
        ].join("\n"),
      );
      if (!confirmed) return;

      const latest = readGoal(goal.id);
      if (!latest || latest.status !== "done" || path.resolve(latest.jj.workspaceRoot) !== workspaceRoot) {
        ctx.ui.notify("Goal state changed during deletion; no resources were removed", "error");
        return;
      }

      if (workspaceExists) {
        try {
          const metadata = fs.lstatSync(workspaceRoot);
          if (!metadata.isDirectory() || metadata.isSymbolicLink()
            || metadata.dev !== workspaceIdentity?.dev || metadata.ino !== workspaceIdentity?.ino) {
            throw new Error("workspace path changed during deletion");
          }
        } catch (error) {
          ctx.ui.notify(`Cannot revalidate goal workspace: ${error instanceof Error ? error.message : String(error)}`, "error");
          return;
        }
        const diff = await pi.exec("jj", ["-R", workspaceRoot, "--config", "snapshot.auto-update-stale=false", "diff", "--summary", "-r", "@"], { timeout: 30_000 });
        if (diff.code !== 0) {
          ctx.ui.notify(/working copy is stale/i.test(diff.stderr) ? staleGoal : commandError(diff.stderr, "Unable to recheck the goal workspace"), "error");
          return;
        }
        if (diff.stdout.trim()) {
          ctx.ui.notify("Refusing to delete a goal whose jj working-copy change is not empty", "error");
          return;
        }
      }

      const listed = await pi.exec("jj", ["-R", goal.repositoryRoot, "--ignore-working-copy", "workspace", "list", "-T", "name ++ \"\\n\""], { timeout: 30_000 });
      if (listed.code !== 0) {
        ctx.ui.notify(commandError(listed.stderr, "Unable to list jj workspaces"), "error");
        return;
      }
      if (listed.stdout.split("\n").includes(goal.jj.workspaceName)) {
        const forgotten = await pi.exec("jj", ["-R", goal.repositoryRoot, "--ignore-working-copy", "workspace", "forget", goal.jj.workspaceName], { timeout: 30_000 });
        if (forgotten.code !== 0) {
          ctx.ui.notify(commandError(forgotten.stderr, "Unable to forget jj workspace"), "error");
          return;
        }
      }
      if (workspaceExists) fs.rmSync(workspaceRoot, { recursive: true, force: false });
      if (!deleteDoneGoal(goal.id)) {
        ctx.ui.notify("Workspace cleanup completed, but the goal record was no longer completed or no longer existed", "warning");
        return;
      }
      ctx.ui.notify(`Deleted completed goal: ${goal.name}`, "info");
  };
  pi.registerCommand("goal-delete", {
    description: "Permanently remove a completed forked goal after its cmux workspace is closed. Usage: /goal-delete [name-or-id]",
    handler: deleteCompletedCommand,
  });

  pi.registerCommand("goal-archive", {
    description: "Archive a goal whose cmux workspace is closed, keeping its chat and SQLite history. Usage: /goal-archive [name-or-id]",
    handler: async (args, ctx) => {
      if (lifecycleBusy) { ctx.ui.notify("A goal lifecycle command is already running", "warning"); return; }
      const available = listGoals().filter((goal) => goal.archive?.state !== "archived");
      const selector = args.trim();
      let goal = selector ? findGoal(selector, available) : null;
      if (!selector && available.length) {
        const labels = available.map((candidate) => `[${candidate.archive?.state ?? candidate.status}] ${candidate.name} (${candidate.id.slice(0, 8)})`);
        const picked = await ctx.ui.select("Archive goal", labels);
        if (picked) goal = available[labels.indexOf(picked)] ?? null;
      }
      if (!goal) { ctx.ui.notify(selector ? `No unique goal matches “${selector}”` : "No goals are available to archive", selector ? "error" : "info"); return; }
      lifecycleBusy = true;
      try {
        const result = await archiveGoals(pi, cmux, ctx, [goal]);
        if (result.status !== "cancelled") for (const item of result.results) {
          ctx.ui.notify(`${item.status === "archived" ? "Archived goal" : "Archive not completed"}: ${item.name}${item.message ? ` — ${item.message}` : ""}`,
            item.status === "archived" ? "info" : "error");
        }
      } catch (error) { ctx.ui.notify(`Archive not completed: ${error instanceof Error ? error.message : String(error)}`, "error"); }
      finally { lifecycleBusy = false; }
    },
  });

  pi.registerTool({
    name: "goal_archive_candidates",
    label: "List goal archive candidates",
    description: "List registered, unarchived goals for explicit archival selection. This is a read-only inventory, not proof a checkout is closed or removable.",
    parameters: Type.Object({ offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 10000 })) }),
    async execute(_toolCallId, params) {
      const available = listGoals().filter((goal) => goal.archive?.state !== "archived");
      const offset = params.offset ?? 0;
      const result = { goals: available.slice(offset, offset + 50).map((goal) => ({ id: goal.id, name: goal.name,
        status: goal.status, updatedAt: goal.updatedAt, workspaceRoot: goal.jj.workspaceRoot, archiveState: goal.archive?.state ?? null })),
        nextOffset: offset + 50 < available.length ? offset + 50 : null };
      return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
    },
  });

  pi.registerTool({
    name: "goal_archive",
    label: "Archive goal workspaces",
    description: "Archive 1–20 explicitly selected goals with one interactive confirmation. Physically remove each closed, verified managed jj workspace while retaining read-only Pi chat and SQLite history. Only unbookmarked empty tips may be abandoned; never delete bookmarks. An incomplete archive stops the batch for inspection.",
    promptGuidelines: [
      "Use only when the user asks to archive the selected goals; list candidates first if identities are uncertain.",
      "One interactive confirmation lists all selected goals. Do not silently retry a failed or incomplete archive.",
      "Bookmarks and nonempty jj changes remain; report any warning about a tip still visible in jj log.",
    ],
    parameters: Type.Object({ selectors: Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { minItems: 1, maxItems: 20 }) }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (denied || closing || lifecycleBusy) throw new Error("A goal runtime is unavailable or a lifecycle operation is running");
      const available = listGoals();
      const goals = params.selectors.map((selector) => {
        const goal = selector.trim() && findGoal(selector.trim(), available);
        if (!goal) throw new Error(`No unique goal matches ${JSON.stringify(selector)}`);
        return goal;
      });
      lifecycleBusy = true;
      try {
        const result = await archiveGoals(pi, cmux, ctx, goals, signal);
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      } finally { lifecycleBusy = false; }
    },
  });

  pi.registerCommand("goal-archives", {
    description: "List archived goals or show their saved read-only session and jj references. Usage: /goal-archives [name-or-id]",
    handler: async (args, ctx) => {
      const archives = listGoals().filter((goal) => goal.archive?.state === "archived");
      const selector = args.trim();
      if (!selector) {
        ctx.ui.notify(archives.length ? archives.map((goal) =>
          `${goal.name} (${goal.id.slice(0, 8)}) · archived ${goal.archive!.archivedAt ?? "unknown"}`).join("\n")
          : "No archived goals", "info");
        return;
      }
      const goal = findGoal(selector, archives);
      if (!goal) { ctx.ui.notify(`No unique archived goal matches “${selector}”`, "error"); return; }
      const progress = readGoalProgress(goal.id);
      const plans = readGoalPlans(goal.id);
      ctx.ui.notify([
        `Archived: ${goal.name} (${goal.id})`,
        `Original status: ${goal.archive!.originalStatus} · archived: ${goal.archive!.archivedAt ?? "unknown"}`,
        `jj change: ${goal.jj.changeId} · commit: ${goal.jj.commitId}`,
        `Saved Pi session: ${goal.pi.sessionFile ?? "path not recorded"} · ID: ${goal.pi.sessionId ?? "unknown"}`,
        `Recorded Pi cwd: ${goal.pi.cwd ?? "unknown"}`,
        ...(progress.objective ? [`Objective: ${progress.objective}`] : []),
        ...(plans.length ? [`Plans: ${plans.map((plan) => plan.content.title).join(", ")}`] : []),
        `Tasks: ${progress.tasks.length} · decisions: ${progress.decisions.length}`,
        "SQLite plans and progress are retained; jj IDs do not guarantee an unreachable commit remains available.",
      ].join("\n"), "info");
    },
  });

  pi.registerCommand("goal-resume", {
    description: "Select or separately recreate a goal. Usage: /goal-resume [name-or-id] [--recover]",
    handler: async (args, ctx) => {
      if (denied || closing || lifecycleBusy) return;
      const goals = listGoals();
      const selected = currentGoal(ctx);
      const eligible = goals.filter((goal) => !goal.archive && goal.id !== selected?.id);
      if (!eligible.length) {
        ctx.ui.notify("No other goals are available", "info");
        return;
      }
      let target: GoalRecord | null = null;
      const recover = /(?:^|\s)--recover$/.test(args.trim());
      const selector = (recover ? args.trim().replace(/(?:^|\s)--recover$/, "") : args).trim();
      if (selector) target = findGoal(selector, eligible);
      else {
        const priority: Record<GoalRecord["status"], number> = { active: 0, parked: 1, done: 2, creating: 3, error: 3 };
        // listGoals is newest-first; stable sorting retains that order within a status.
        const choices = [...eligible].sort((a, b) => priority[a.status] - priority[b.status]);
        const labels = choices.map((goal) => `[${goal.status}] ${goal.name} (${goal.id.slice(0, 8)})`);
        const choice = await ctx.ui.select("Resume goal", labels);
        const index = choice ? labels.indexOf(choice) : -1;
        if (index >= 0) target = choices[index];
      }
      if (!target) {
        if (selector) ctx.ui.notify(`No unique goal matches “${selector}”`, "error");
        return;
      }
      if (target.status === "done") {
        const reopen = await ctx.ui.confirm("Reopen completed goal?", `Mark “${target.name}” active and switch to it?`);
        if (!reopen) return;
      }

      lifecycleBusy = true;
      try {
        const active = await resumeGoalWorkspace(cmux, ctx, target, async () => {
          const snapshot = await inspectJj(pi, target!.jj.workspaceRoot);
          if (fs.realpathSync(snapshot.workspaceRoot) !== fs.realpathSync(target!.jj.workspaceRoot)
            || fs.realpathSync(snapshot.repositoryRoot) !== fs.realpathSync(target!.repositoryRoot)) {
            throw new Error("Saved jj workspace identity changed; refusing to resume");
          }
        }, recover);
        if (active) await showAllGoalStatuses(cmux, ctx);
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      } finally { lifecycleBusy = false; }
    },
  });

  async function createGoal(parsed: ParsedForkArgs & ParsedNewArgs, ctx: ExtensionContext, mode: "fork" | "new", signal?: AbortSignal, askDescription = false): Promise<ForkOutcome> {
    const cancelled = (): ForkOutcome => ({ status: "cancelled", message: "Goal creation cancelled; no workspace created." });
    if (signal?.aborted) return cancelled();
    if (!ctx.hasUI) return { status: "failed", message: "Goal creation requires interactive confirmation." };
    if (lifecycleBusy) return { status: "failed", message: "A goal lifecycle command is already running." };
    const source = mode === "fork" ? currentGoal(ctx) : null;
    if (mode === "fork" && !source) return { status: "failed", message: "Attach the current workspace with /goal before creating another goal." };
    lifecycleBusy = true;
    let mutationStarted = false;
    const receipt: Partial<ForkOutcome> = {};
    try {
      const handoff = parsed.handoff === undefined ? undefined : validateHandoff(parsed.handoff);
      let description = parsed.description === undefined ? undefined : validateGoalDescription(parsed.description);
      let name = firstString(parsed.name, 80);
      if (parsed.name && !name) throw new Error("Goal names must be 1-80 UTF-8 bytes without control characters.");
      if (!name) name = firstString(await ctx.ui.input("New goal name", "Short goal name", { signal }), 80);
      if (!name || signal?.aborted) return cancelled();

      let repository = parsed.repository;
      if (mode === "new" && !repository) {
        const recent = recentRepositories();
        if (recent.length) {
          const choice = await ctx.ui.select("Choose a jj repository", [...recent, "Enter another path…"], { signal });
          if (!choice || signal?.aborted) return cancelled();
          const index = recent.indexOf(choice);
          if (index >= 0) repository = recent[index];
        }
        if (!repository) repository = firstString(await ctx.ui.input("jj repository path", "Path to a jj workspace", { signal }));
        if (!repository || signal?.aborted) return cancelled();
      }

      let ancestry = mode === "new" ? "independent" as const : parsed.ancestry;
      if (!ancestry) {
        const choice = await ctx.ui.select("Choose jj ancestry", [
          "Independent — share the current change's parent(s)",
          "Stacked — create on top of the current change",
          "Cancel",
        ], { signal });
        if (!choice || choice === "Cancel" || signal?.aborted) return cancelled();
        ancestry = choice.startsWith("Stacked") ? "stacked" : "independent";
      }

      if (ancestry !== "stacked" && ancestry !== "independent") throw new Error("Choose independent or stacked ancestry.");
      if (askDescription && description === undefined) {
        const entered = await ctx.ui.input("Goal description (optional)", "Describe the goal; leave blank to start idle", { signal });
        if (entered === undefined || signal?.aborted) return cancelled();
        if (entered.trim()) description = validateGoalDescription(entered);
      }
      const snapshot = await inspectJj(pi, mode === "new" ? repository! : source!.jj.workspaceRoot);
      if (signal?.aborted) return cancelled();
      const id = randomUUID();
      const slug = slugifyGoalName(name);
      const destination = deriveWorkspaceDestination(snapshot.repositoryRoot, slug, id);
      const workspaceName = `goal-${slug}-${id.slice(0, 8)}`.slice(0, 96);
      const ancestryText = ancestry === "stacked"
        ? `stacked on ${snapshot.changeId}`
        : `independent from ${snapshot.changeId} (sharing its parents)`;
      const confirmed = await ctx.ui.confirm(
        "Create goal workspace?",
        [
          `Goal: ${name}`,
          `Repository: ${snapshot.repositoryRoot}`,
          `Ancestry: ${ancestryText}`,
          `jj workspace: ${destination}`,
          `A new cmux workspace will launch one Pi surface and one Fish surface.${mode === "fork" ? " The current goal will be parked." : " The caller stays open; any currently active goal becomes logically parked."}`,
          ...(description ? ["The child will use relevant available tools for read-only research, then ask remaining scope questions together before starting work:", description] : []),
          ...(handoff ? ["The child will automatically start an agent turn with this local handoff. Separate plan/experiment approvals still apply:", JSON.stringify(handoff, null, 2)] : []),
        ].join("\n"),
        { signal },
      );
      if (!confirmed || signal?.aborted) return cancelled();
      if (mode === "fork") {
        const latest = currentGoal(ctx);
        if (!latest || latest.id !== source!.id || latest.jj.workspaceRoot !== source!.jj.workspaceRoot
          || latest.cmux.workspaceId !== source!.cmux.workspaceId || latest.pi.sessionId !== source!.pi.sessionId) {
          throw new Error("Source goal changed while confirming; request a new fork.");
        }
      }
      const checked = await inspectJj(pi, snapshot.workspaceRoot);
      if (checked.commitId !== snapshot.commitId || checked.workspaceRoot !== snapshot.workspaceRoot
        || checked.repositoryRoot !== snapshot.repositoryRoot) throw new Error("Source jj commit changed while confirming; request a new goal.");
      if (signal?.aborted) return cancelled();
      // Pin the confirmed commit, not mutable @; workspace add accepts the full parent revset.
      const revision = ancestry === "stacked" ? snapshot.commitId : `${snapshot.commitId}-`;
      const addArgs = ["-R", snapshot.workspaceRoot, "workspace", "add", "--name", workspaceName,
        "--message", name, "--revision", revision, destination];
      Object.assign(receipt, { goalId: id, workspaceRoot: destination, ancestry });
      mutationStarted = true;
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      // Let the bounded jj operation settle so cancellation can retain an inspectable outcome.
      const added = await pi.exec("jj", addArgs, { timeout: 60_000 });
      if (added.code !== 0) throw new Error(commandError(added.stderr, "jj workspace creation failed"));

      let childSnapshot: JjSnapshot;
      try {
        childSnapshot = await inspectJj(pi, destination);
      } catch (error) {
        const failedAt = new Date().toISOString();
        writeGoal({
          version: 1,
          id,
          name,
          slug,
          status: "error",
          createdAt: failedAt,
          updatedAt: failedAt,
          repositoryRoot: snapshot.repositoryRoot,
          jj: {
            workspaceRoot: destination,
            workspaceName,
            changeId: "unknown",
            commitId: "unknown",
            ancestry,
          },
          pi: {},
          cmux: { workspaceId: `pending-${id}` },
          externalRuns: [],
        });
        throw new Error(`jj workspace was created, but inspection failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      const now = new Date().toISOString();
      const goal = writeGoal({
        version: 1,
        id,
        name,
        slug,
        status: "creating",
        createdAt: now,
        updatedAt: now,
        repositoryRoot: childSnapshot.repositoryRoot,
        jj: { ...childSnapshot, ancestry },
        pi: {},
        cmux: { workspaceId: `pending-${id}` },
        externalRuns: [],
      });

      if (handoff) {
        try {
          saveGoalHandoff(id, handoff, { sourceGoalId: source!.id, sourceSessionId: ctx.sessionManager.getSessionId(),
            sourceEntryId: ctx.sessionManager.getLeafId() });
          receipt.handoffSaved = true;
        } catch (error) {
          updateGoal(goal.id, current => withUpdate(current, { status: "error" }));
          throw new Error("Handoff could not be saved; cmux launch was not started.");
        }
      }

      if (description) {
        try { saveGoalDescription(id, description); receipt.descriptionSaved = true; }
        catch {
          updateGoal(goal.id, current => withUpdate(current, { status: "error" }));
          throw new Error("Description could not be saved; cmux launch was not started.");
        }
      }

      const layout = JSON.stringify({
        direction: "vertical",
        split: 2 / 3,
        children: [
          { pane: { surfaces: [{ type: "terminal", command: `exec pi --name ${shellQuote(name)}${description ? " -- '/goal-description-start'" : handoff ? " -- '/goal-handoff-start'" : ""}` }] } },
          { pane: { surfaces: [{ type: "terminal", command: "exec fish -l" }] } },
        ],
      });
      if (signal?.aborted) {
        updateGoal(goal.id, current => withUpdate(current, { status: "error" }));
        throw new Error("Cancelled after jj creation; cmux launch was not started.");
      }
      let created: ReturnType<typeof workspaceResult>;
      try {
        const result = await cmux.rpc("workspace.create", {
          title: name,
          description: `Goal ${id.slice(0, 8)} · ${ancestry}`,
          cwd: destination,
          layout: JSON.parse(layout),
          workspace_env: { PI_GOAL_ID: id },
          focus: true,
        });
        created = workspaceResult(result);
      } catch (error) {
        updateGoal(goal.id, current => withUpdate(current, { status: "error" }));
        throw new Error(`jj workspace created, but cmux launch was not confirmed: ${error instanceof Error ? error.message : String(error)}`);
      }

      receipt.workspaceId = created.workspaceId;
      if (handoff || description) receipt.kickoffRequested = true;
      // Child startup may already have bound its session while workspace.create was in flight.
      const bound = updateGoal(goal.id, current => {
        if (current.cmux.workspaceId !== `pending-${id}` && current.cmux.workspaceId !== created.workspaceId) {
          throw new Error("Child workspace binding changed during launch; refusing to overwrite it.");
        }
        return withUpdate(current, { status: "active", cmux: {
          workspaceId: created.workspaceId, surfaceId: current.cmux.surfaceId || created.surfaceId,
        } });
      });
      if (!bound) throw new Error("Created goal record disappeared during launch.");
      await showAllGoalStatuses(cmux, ctx);
      return { ...receipt, status: "created", message: `Created goal “${name}” at ${destination}. The caller stays open${mode === "fork" ? "; its goal is logically parked" : ""}.` };
    } catch (error) {
      return { ...receipt, status: "failed", recoveryRequired: mutationStarted,
        message: `${error instanceof Error ? error.message : String(error)}${mutationStarted ? " Creation may be partial; inspect the reported workspace/goal before trying again. Do not automatically retry." : ""}` };
    } finally { lifecycleBusy = false; }
  }

  pi.registerCommand("goal-fork", {
    description: "Create a confirmed jj + cmux + Pi goal. Usage: /goal-fork [name] [--independent|--stacked] [--description 'text']",
    handler: async (args, ctx) => {
      try {
        const result = await createGoal(parseForkArgs(args), ctx, "fork", undefined, true);
        const message = [result.message,
          ...(result.status === "failed" && result.workspaceRoot ? [`Workspace: ${result.workspaceRoot}`, `Goal ID: ${result.goalId}`] : []),
        ].join("\n");
        ctx.ui.notify(message, result.status === "failed" ? "error" : "info");
      } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
    },
  });

  pi.registerCommand("goal-new", {
    description: "Choose a jj repository and create a goal. Usage: /goal-new [name] [--repo <path>] [--description 'text']",
    handler: async (args, ctx) => {
      try {
        const result = await createGoal(parseNewArgs(args), ctx, "new", undefined, true);
        ctx.ui.notify([result.message,
          ...(result.status === "failed" && result.workspaceRoot ? [`Workspace: ${result.workspaceRoot}`, `Goal ID: ${result.goalId}`] : []),
        ].join("\n"), result.status === "failed" ? "error" : "info");
      } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
    },
  });

  pi.registerTool({
    name: "goal_fork",
    label: "Fork goal workspace",
    description: "Create a new goal with an isolated jj workspace and focused cmux Pi/Fish workspace, after interactive confirmation. Independent shares the confirmed source commit's parents; stacked builds on it. Omit ancestry to ask the user. The source workspace and jobs stay open; its goal is logically parked. Starts a fresh Pi session, not a conversation clone. Optional description starts a first turn asking clarifying questions about scope before work; an optional bounded handoff supplies historical context. Neither approves a plan or external experiment. Returns created/cancelled or a failure with recovery details; never automatically retry a partial creation.",
    promptSnippet: "Create a confirmed goal with isolated jj and cmux workspaces",
    promptGuidelines: [
      "Use goal_fork only when the user asks to create a separate goal/workspace. It does not fork the conversation history.",
      "Preserve goal_fork's interactive confirmation; omit ancestry when the user has not chosen independent versus stacked.",
      "Do not automatically retry goal_fork after partial or uncertain creation; inspect the reported goal/workspace first.",
      "Use goal_fork handoff for concise verified context, objective, constraints, next action and source references. Never copy transcripts, prompts, raw tool output, credentials or private reasoning; inherited context is not new approval.",
      "With a description, use any relevant available tools for read-only research before asking one numbered set of material scope and boundary questions. CLI, SSH, MCP, and other tools may all be appropriate; examples are not an allowlist. Do not modify local or remote state, repeat answered questions, or assume plan approval; when both description and handoff are supplied, the description kickoff takes precedence.",
    ],
    parameters: Type.Object({
      name: Type.String({ minLength: 1, maxLength: 80, description: "Short goal name; at most 80 UTF-8 bytes, no control characters" }),
      ancestry: Type.Optional(StringEnum(["independent", "stacked"] as const)),
      handoff: Type.Optional(HandoffParams),
      description: Type.Optional(Type.String({ minLength: 1, maxLength: 4000, description: "Goal description. Starts a first turn asking clarifying questions about scope before work; not plan approval." })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (!firstString(params.name, 80)) throw new Error("Goal names must be 1-80 UTF-8 bytes without control characters.");
      const result = await createGoal(params, ctx, "fork", signal);
      if (result.status === "failed") throw new Error(JSON.stringify(result));
      return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    const bound = goalForContext(firstString(process.env.PI_GOAL_ID, 128), firstString(process.env.CMUX_WORKSPACE_ID, 128),
      currentSessionId(ctx), true);
    if (bound?.archive) {
      denied = true;
      ctx.ui.notify(`Refusing archived goal runtime: ${bound.name} (${bound.archive.state})`, "error");
      ctx.shutdown();
      return;
    }
    const goal = currentGoal(ctx);
    if (!goal) return;
    const sessionId = currentSessionId(ctx);
    const surfaceId = firstString(process.env.CMUX_SURFACE_ID, 128);
    const workspaceId = firstString(process.env.CMUX_WORKSPACE_ID, 128);
    if (!sessionId || !workspaceId) return;
    let updated: GoalRecord | null;
    try {
      claimGoalRuntime(goal.id, sessionId, workspaceId, process.env.PI_GOAL_RESUME_TOKEN);
      updated = updateGoal(goal.id, (current) => withUpdate(current, {
        pi: { sessionId, sessionFile: ctx.sessionManager.getSessionFile?.(), cwd: ctx.cwd },
        cmux: { workspaceId, ...(surfaceId ? { surfaceId } : {}) },
      }));
    } catch (error) {
      denied = true;
      ctx.ui.notify(`Refusing unsafe goal runtime: ${error instanceof Error ? error.message : String(error)}`, "error");
      ctx.shutdown();
      return;
    }
    if (updated) await showGoalStatus(cmux, await refreshGoalJj(pi, updated));
  });
  // Bind the recreated workspace before refreshing its todos and generated plan views.
  registerGoalHistory(pi, currentGoal);
  registerGoalHandoff(pi, currentGoal);
  registerGoalProgress(pi, cmux, currentGoal);
  registerGoalStopTelemetry(pi, currentGoal);
}

export {
  canonicalRepositoryRoot,
  parseForkArgs,
  parseNewArgs,
  parseGoalArgs,
  tokenize,
};
