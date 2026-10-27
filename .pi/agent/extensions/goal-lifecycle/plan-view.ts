import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { workflowStateRoot } from "../../lib/workflow-store.mjs";
import type { CmuxTransport } from "../../lib/cmux-rpc.js";
import type { GoalRecord } from "./registry.js";
import type { GoalProgress } from "./progress.js";
import { formatGoalPlan, readGoalPlans, resolvePlan, type GoalPlan } from "./plans.js";

function viewKey(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

export function goalPlanViewPath(goalId: string, planId?: string): string {
  return path.join(workflowStateRoot(), "views", `goal-plan-${viewKey(goalId)}${planId ? `-${viewKey(planId)}` : ""}.md`);
}

function inline(value: string): string {
  return value.replace(/\s+/g, " ").replace(/[\\`*_{}\[\]<>#|]/g, "\\$&");
}

export function renderGoalPlanView(goal: GoalRecord, progress: GoalProgress, plans: GoalPlan[]): string {
  const hasNote = Boolean(progress.objective || progress.currentStep || progress.nextAction || progress.blocker);
  const lines = [
    `# ${inline(goal.name)}`,
    "> Read-only view generated from SQLite. Edits to this file are not saved to the plan.",
    "> Refreshes after goal plan/progress updates and when reopened. SQLite is authoritative.",
    "", ...(hasNote ? ["## Goal resume note", ""] : []),
    ...(progress.objective ? [`**Objective:** ${inline(progress.objective)}`, ""] : []),
    ...(progress.currentStep ? [`**Current:** ${inline(progress.currentStep)}`, ""] : []),
    ...(progress.nextAction ? [`**Next:** ${inline(progress.nextAction)}`, ""] : []),
    ...(progress.blocker ? [`**Blocked:** ${inline(progress.blocker)}`, ""] : []),
    ...(progress.tasks.length ? [`**Checklist:** ${progress.tasks.filter((task) => task.state === "completed").length}/${progress.tasks.length} completed. Task completion does not complete the plan.`, ""] : []),
  ];
  if (!plans.length) lines.push("No durable plan has been saved for this goal yet.", "");
  for (const plan of plans) {
    // Put live phases before the potentially long design reference.
    lines.push("---", "", formatGoalPlan({ ...plan, content: { ...plan.content, details: "" } }), "");
    if (plan.content.details) lines.push("## Design details", "", plan.content.details, "");
  }
  if (progress.tasks.length) {
    lines.push("---", "", "## Tasks", "");
    for (const task of progress.tasks) {
      const state = task.state === "in_progress" ? " **In progress:**" : "";
      lines.push(`- [${task.state === "completed" ? "x" : " "}]${state} ${inline(task.text)}${task.phaseTitle ? ` — ${inline(task.phaseTitle)}` : ""}`);
    }
  }
  if (progress.decisions.length) {
    lines.push("", "## Recent decisions", "", ...progress.decisions.slice(0, 5).map((decision) => `- ${inline(decision.text)}`));
  }
  return `${lines.join("\n")}\n`;
}

function ownedRegularFile(file: string): fs.Stats | undefined {
  let stat: fs.Stats;
  try { stat = fs.lstatSync(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid())) throw new Error("Plan view must be a regular file owned by this user");
  return stat;
}

function viewDirectory(create: boolean): boolean {
  const directory = path.join(workflowStateRoot(), "views");
  if (create) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  let stat: fs.Stats;
  try { stat = fs.lstatSync(directory); } catch (error) {
    if (!create && (error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) throw new Error("Plan view directory must be a directory owned by this user, not a symlink");
  fs.chmodSync(directory, 0o700);
  return true;
}

function writeView(file: string, markdown: string): void {
  const current = ownedRegularFile(file);
  if (current && fs.readFileSync(file, "utf8") === markdown) {
    fs.chmodSync(file, 0o400);
    return;
  }
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, markdown, { flag: "wx", mode: 0o600 });
    fs.chmodSync(temporary, 0o400);
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function orderedPlans(plans: GoalPlan[]): GoalPlan[] {
  const priority = { active: 0, draft: 1, deferred: 2, completed: 3, superseded: 4 };
  return [...plans].sort((a, b) => priority[a.state] - priority[b.state]);
}

export function refreshGoalPlanViews(goal: GoalRecord, progress: GoalProgress): void {
  if (!viewDirectory(false)) return;
  const plans = orderedPlans(readGoalPlans(goal.id));
  const views = [{ file: goalPlanViewPath(goal.id), plans }, ...plans.map((plan) => ({
    file: goalPlanViewPath(goal.id, plan.id), plans: [plan],
  }))];
  for (const view of views) {
    if (ownedRegularFile(view.file)) writeView(view.file, renderGoalPlanView(goal, progress, view.plans));
  }
}

export async function openGoalPlanView(cmux: CmuxTransport, goal: GoalRecord, progress: GoalProgress, selector?: string): Promise<void> {
  const plans = orderedPlans(readGoalPlans(goal.id));
  const selected = selector ? resolvePlan(plans, selector) : undefined;
  viewDirectory(true);
  const file = goalPlanViewPath(goal.id, selected?.id);
  writeView(file, renderGoalPlanView(goal, progress, selected ? [selected] : plans));
  const workspace = { workspace_id: goal.cmux.workspaceId };
  const before = await cmux.rpc("surface.list", workspace);
  if (!Array.isArray(before.surfaces)) throw new Error("cmux surface.list did not return surfaces");
  const surfaces = before.surfaces.filter((value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object"));
  const existingIds = new Set(surfaces.map((surface) => surface.id));
  const existingPanes = new Set(surfaces.map((surface) => surface.pane_id));
  // file.open reuses an existing viewer for this exact path, including after Pi reloads.
  const opened = await cmux.rpc("file.open", { ...workspace, path: file, focus: false });
  const surfaceId = opened.surface_id;
  if (typeof surfaceId !== "string" || !surfaceId) throw new Error("cmux file.open did not return a surface_id");
  if (typeof opened.workspace_id !== "string" || opened.workspace_id.toLowerCase() !== goal.cmux.workspaceId.toLowerCase()) throw new Error("cmux opened the plan in an unexpected workspace");
  if (opened.panel_type !== "markdown") throw new Error("cmux did not open a native Markdown viewer");
  if (typeof opened.pane_id !== "string" || !opened.pane_id) throw new Error("cmux file.open did not return a pane_id");
  // cmux normally chooses a new preview pane. Only split if it added a tab to an existing pane.
  if (!existingIds.has(surfaceId) && existingPanes.has(opened.pane_id)) {
    await cmux.rpc("surface.split_off", { ...workspace, surface_id: surfaceId, direction: "right", focus: true });
  } else {
    await cmux.rpc("surface.focus", { ...workspace, surface_id: surfaceId });
  }
}
