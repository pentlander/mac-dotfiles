import fs from "node:fs";
import path from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { workspaceResult, type CmuxTransport } from "../../lib/cmux-rpc.js";
import { readGoal, updateGoal, type GoalRecord } from "./registry.js";
import { assertGoalStopped, claimGoalRuntime, reserveGoalResume, settleGoalResume } from "./lifecycle-state.js";

function rows(value: unknown, kind: string): Record<string, unknown>[] {
  if (!Array.isArray(value) || value.some((row) => !row || typeof row !== "object" || Array.isArray(row))) {
    throw new Error(`Invalid cmux ${kind} response; refusing to assume the workspace is closed`);
  }
  return value;
}
function id(row: Record<string, unknown>, alternate: string): string {
  const value = row.id ?? row[alternate];
  if (typeof value !== "string" || !value) throw new Error(`Missing cmux ${alternate}`);
  return value;
}
function sameId(a: string, b: string): boolean { return a.toLowerCase() === b.toLowerCase(); }

export async function listOpenGoalWorkspaces(cmux: CmuxTransport): Promise<{ workspace_id: string; window_id?: string }[]> {
  const result: { workspace_id: string; window_id?: string }[] = [];
  const windows = rows((await cmux.rpc("window.list")).windows, "windows");
  for (const window of windows.length ? windows : [undefined]) {
    const windowId = window ? id(window, "window_id") : undefined;
    const listed = rows((await cmux.rpc("workspace.list", windowId ? { window_id: windowId } : {})).workspaces, "workspaces");
    for (const workspace of listed) {
      const candidate = id(workspace, "workspace_id");
      result.push({ workspace_id: candidate, ...(windowId ? { window_id: windowId } : {}) });
    }
  }
  return result;
}

export async function openGoalWorkspace(cmux: CmuxTransport, workspaceId: string) {
  return (await listOpenGoalWorkspaces(cmux)).find((workspace) => sameId(workspace.workspace_id, workspaceId));
}

/** Inspect only the bounded header, never load or duplicate the saved transcript. */
export function savedGoalSession(goal: GoalRecord, requestedFile = goal.pi.sessionFile, sync = false): string {
  if (!goal.pi.sessionId) throw new Error("This goal has no saved Pi session identity");
  let file = requestedFile;
  if (!file && goal.pi.cwd) {
    const directory = path.join(getAgentDir(), "sessions", `--${goal.pi.cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
    const matches = fs.readdirSync(directory).filter((name) => name.endsWith(`_${goal.pi.sessionId}.jsonl`));
    if (matches.length === 1) file = path.join(directory, matches[0]!);
  }
  if (!file || !path.isAbsolute(file)) throw new Error("No saved Pi session file. Save/resume the original session before parking or recreating this goal.");
  const fd = fs.openSync(file, "r");
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error("The saved Pi session is not a regular file");
    const buffer = Buffer.alloc(16 * 1024);
    const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const newline = buffer.indexOf(10, 0);
    if (newline < 0 || newline >= length) throw new Error("Missing or oversized Pi session header");
    const header = JSON.parse(buffer.subarray(0, newline).toString("utf8"));
    if (header.type !== "session" || header.id !== goal.pi.sessionId) throw new Error("Saved Pi session identity does not match the goal");
    if (sync) fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  return file;
}

function unchanged(goal: GoalRecord): GoalRecord {
  const latest = readGoal(goal.id);
  if (!latest || latest.cmux.workspaceId !== goal.cmux.workspaceId || latest.pi.sessionId !== goal.pi.sessionId
    || latest.pi.cwd !== goal.pi.cwd || latest.jj.workspaceRoot !== goal.jj.workspaceRoot) {
    throw new Error("Goal identity changed while waiting; retry the command");
  }
  return latest;
}

export async function closeGoalWorkspace(pi: ExtensionAPI, cmux: CmuxTransport, ctx: ExtensionCommandContext,
  goal: GoalRecord, status: "parked" | "done", beforeClose: () => void = () => {}): Promise<void> {
  if (!ctx.hasUI) throw new Error("Closing a goal workspace requires interactive confirmation");
  const workspaceId = process.env.CMUX_WORKSPACE_ID;
  if (!workspaceId) throw new Error("Closing requires this session's own cmux workspace");
  const sessionId = ctx.sessionManager.getSessionId();
  const validate = () => {
    if (!sameId(workspaceId, goal.cmux.workspaceId) || process.env.CMUX_WORKSPACE_ID !== workspaceId
      || sessionId !== goal.pi.sessionId || ctx.sessionManager.getSessionId() !== sessionId) {
      throw new Error("Only this session's own goal workspace can be closed");
    }
    const latest = unchanged(goal);
    if (status === "done" && latest.status !== "done") throw new Error("Goal is no longer completed; refusing to close it");
  };
  validate();
  await ctx.waitForIdle();
  validate();
  const surfaces = rows((await cmux.rpc("surface.list", { workspace_id: workspaceId })).surfaces, "surfaces");
  const ownSurface = process.env.CMUX_SURFACE_ID;
  const siblings = surfaces.some((surface) => surface.type !== "markdown" && surface.type !== "browser"
    && (!ownSurface || !sameId(id(surface, "surface_id"), ownSurface)));
  let running: number | undefined;
  pi.events.emit("supervised-bash:query-running", { reply: (count: number) => { running = count; } });
  const reason = running ? `${running} supervised job(s) will stop. ` : "";
  // Even an empty supervisor registry cannot rule out Pi ! commands or shell jobs.
  const accepted = await ctx.ui.confirm(status === "done" ? "Close completed goal workspace?" : "Save and close goal workspace?",
    `${status === "done" ? "The goal stays completed whether you close this workspace or keep it open. " : ""}${reason}${siblings ? "Other terminal panes may have running jobs. " : ""}Closing stops Pi and all processes in this workspace; it does not suspend them. Files, jj workspace, plans, and saved Pi history are preserved.`);
  if (!accepted) return;
  if (!ctx.isIdle() || ctx.hasPendingMessages()) throw new Error("Pi became busy; wait for it to settle and retry closing");
  validate();
  const file = ctx.sessionManager.getSessionFile();
  if (!file) throw new Error("This Pi session is not persisted; refusing to close it");
  beforeClose();
  pi.appendEntry(status === "done" ? "goal-done-checkpoint" : "goal-park-checkpoint", { goalId: goal.id });
  savedGoalSession(goal, file, true);
  claimGoalRuntime(goal.id, sessionId, workspaceId, process.env.PI_GOAL_RESUME_TOKEN);
  updateGoal(goal.id, (current) => ({ ...current, status, updatedAt: new Date().toISOString(),
    pi: { ...current.pi, sessionFile: file, cwd: ctx.cwd } }));
  ctx.ui.notify(`Saved “${goal.name}”; closing its cmux workspace`, "info");
  try { await cmux.rpc("workspace.close", { workspace_id: workspaceId, force: true }); }
  catch (error) { throw new Error(`Goal saved as ${status}, but close was not confirmed. The workspace may remain open; retry /${status === "done" ? "goal-done" : "goal-park"}. ${error instanceof Error ? error.message : String(error)}`); }
}

function quote(value: string): string { return `'${value.replace(/'/g, `'"'"'`)}'`; }

function piResumeCommand(cwd: string, sessionFile: string): string {
  const entry = process.argv[1];
  if (!entry || !path.isAbsolute(entry) || !fs.existsSync(entry) || !fs.statSync(entry).isFile()) {
    throw new Error("Cannot locate the current Pi CLI entry for goal resume");
  }
  return `cd ${quote(cwd)} && exec ${quote(process.execPath)} ${quote(entry)} --session ${quote(sessionFile)}`;
}

export async function resumeGoalWorkspace(cmux: CmuxTransport, ctx: ExtensionCommandContext, target: GoalRecord,
  validateWorkspace: () => Promise<void>, recover = false): Promise<GoalRecord | null> {
  const selectExisting = async () => {
    const open = await openGoalWorkspace(cmux, target.cmux.workspaceId);
    if (!open) return null;
    await cmux.rpc("workspace.select", open);
    return updateGoal(target.id, (goal) => ({ ...goal, status: "active", updatedAt: new Date().toISOString() }));
  };
  const existing = await selectExisting();
  if (existing) return existing;
  assertGoalStopped(target.id);
  const sessionFile = savedGoalSession(target);
  const cwd = target.pi.cwd || target.jj.workspaceRoot;
  if (!fs.statSync(cwd).isDirectory()) throw new Error("Saved Pi working directory is missing");
  await validateWorkspace();
  const capabilities = await cmux.rpc("system.capabilities");
  if (!Array.isArray(capabilities.capabilities) || !capabilities.capabilities.includes("workspace.task_create.v1")) {
    throw new Error("This cmux version does not advertise idempotent workspace creation; refusing an unsafe resume");
  }
  if (!await ctx.ui.confirm("Recreate goal workspace?", `Resume “${target.name}” in a separate 2:1 Pi/Fish cmux workspace using its saved Pi session and existing jj workspace? The caller workspace and its processes stay open.${recover ? " A previously exhausted launch may be replaced." : ""}`)) return null;
  unchanged(target);
  const appeared = await selectExisting();
  if (appeared) return appeared;
  savedGoalSession(target, sessionFile);
  await validateWorkspace();
  const piCommand = piResumeCommand(cwd, sessionFile);
  const token = reserveGoalResume(target.id, recover);
  let exhausted = false;
  try {
    const result = await cmux.rpc("workspace.create", {
      operation_id: token, title: target.name, working_directory: target.jj.workspaceRoot,
      cwd: target.jj.workspaceRoot, focus: true,
      layout: { direction: "vertical", split: 2 / 3, children: [
        { pane: { surfaces: [{ type: "terminal", command: piCommand }] } },
        { pane: { surfaces: [{ type: "terminal", command: `cd ${quote(target.jj.workspaceRoot)} && exec fish -l` }] } },
      ] },
      workspace_env: { PI_GOAL_ID: target.id, PI_GOAL_RESUME_TOKEN: token },
    });
    const created = workspaceResult(result);
    if (sameId(created.workspaceId, process.env.CMUX_WORKSPACE_ID || "")) throw new Error("cmux returned the caller workspace; refusing to rebind the goal");
    // Startup may already have acknowledged this operation and bound the new workspace.
    return updateGoal(target.id, (current) => {
      if (current.pi.sessionId !== target.pi.sessionId || current.jj.workspaceRoot !== target.jj.workspaceRoot
        || ![target.cmux.workspaceId, created.workspaceId].includes(current.cmux.workspaceId)) {
        throw new Error("Goal identity changed during launch; refusing to overwrite its binding");
      }
      return { ...current, status: "active", updatedAt: new Date().toISOString(),
        pi: { ...current.pi, sessionFile }, cmux: { workspaceId: created.workspaceId, surfaceId: current.cmux.workspaceId === created.workspaceId ? current.cmux.surfaceId || created.surfaceId : created.surfaceId } };
    });
  } catch (error) {
    exhausted = error instanceof Error && error.message.startsWith("already_completed:");
    throw new Error(`Resume was not confirmed. Retry /goal-resume with the same goal; uncertain launches reuse their operation ID. ${error instanceof Error ? error.message : String(error)}`);
  } finally { settleGoalResume(target.id, token, exhausted); }
}
