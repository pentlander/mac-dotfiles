import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";
import { openWorkflowDatabase } from "../../lib/workflow-store.mjs";
import type { CmuxTransport } from "../../lib/cmux-rpc.js";
import type { GoalRecord } from "./registry.js";
import { formatPlanBrief, linkTaskToPhase, readGoalPlans, registerGoalPlans, type GoalPlan } from "./plans.js";
import { openGoalPlanView, refreshGoalPlanViews } from "./plan-view.js";
import { readGoalFindings } from "./history-store.js";
import { progressReceipt, projectionWarning } from "./receipts.js";
import { persistGoalContext, projectGoalContext } from "./context-state.js";

export type GoalTaskState = "pending" | "in_progress" | "completed";

export interface GoalTask {
  id: string;
  position: number;
  text: string;
  state: GoalTaskState;
  origin: "user" | "agent";
  phaseId?: string;
  phaseTitle?: string;
  planId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface GoalTaskInput {
  text: string;
  phaseId?: string;
  planRevision?: number;
}

export interface GoalDecision {
  id: string;
  text: string;
  createdAt: string;
}

export interface GoalProgress {
  goalId: string;
  objective?: string;
  currentStep?: string;
  nextAction?: string;
  blocker?: string;
  updatedAt?: string;
  tasks: GoalTask[];
  decisions: GoalDecision[];
}

export interface ProgressSummaryUpdate {
  objective?: string;
  currentStep?: string;
  nextAction?: string;
  blocker?: string;
}

const MAX_TASKS = 50;
const MAX_DECISIONS = 20;
const CMUX_TASK_PREFIX = (goalId: string) => `[goal:${goalId.slice(0, 8)}] `;

const GoalProgressParams = Type.Object({
  action: Type.Optional(StringEnum([
    "show",
    "set_summary",
    "add_task",
    "add_tasks",
    "start_task",
    "complete_task",
    "reopen_task",
    "remove_task",
    "link_task",
    "add_decision",
    "clear_blocker",
  ] as const, { description: "Progress operation. Defaults to show." })),
  task: Type.Optional(Type.String({ description: "Task number or ID for task state/remove/link operations." })),
  phaseId: Type.Optional(Type.String({ description: "Full phase ID for add_task/link_task, or default for add_tasks. Empty string unlinks with link_task." })),
  planRevision: Type.Optional(Type.Integer({ minimum: 1, description: "Expected plan revision for phase links; also the default for add_tasks." })),
  text: Type.Optional(Type.String({ description: "Task or decision text." })),
  tasks: Type.Optional(Type.Array(Type.Object({
    text: Type.String({ description: "Concise task text, at most 240 normalized UTF-8 bytes." }),
    phaseId: Type.Optional(Type.String({ description: "Override the batch phaseId; empty string creates an unassigned task." })),
    planRevision: Type.Optional(Type.Integer({ minimum: 1, description: "Override the batch's expected plan revision." })),
  }), { minItems: 1, maxItems: MAX_TASKS, description: "Tasks for add_tasks, added atomically in order. Any invalid task or phase link rejects the whole batch." })),
  objective: Type.Optional(Type.String({ description: "Concise goal outcome. Empty string clears it." })),
  currentStep: Type.Optional(Type.String({ description: "Current concrete step. Empty string clears it." })),
  nextAction: Type.Optional(Type.String({ description: "Next concrete action. Empty string clears it." })),
  blocker: Type.Optional(Type.String({ description: "Current blocker. Empty string clears it." })),
});

type GoalProgressToolParams = Static<typeof GoalProgressParams>;
type GoalResolver = (ctx: ExtensionContext) => GoalRecord | null;
type Row = Record<string, unknown>;

function bounded(value: unknown, maximum: number, label: string, allowEmpty = false): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().replace(/\s+/g, " ");
  if (!normalized) {
    if (allowEmpty) return undefined;
    throw new Error(`${label} must not be empty`);
  }
  if (Buffer.byteLength(normalized, "utf8") > maximum || /\p{Cc}/u.test(normalized)) {
    throw new Error(`${label} must be at most ${maximum} printable bytes`);
  }
  return normalized;
}

function nullableColumn(row: Row | undefined, name: string): string | undefined {
  const value = row?.[name];
  return typeof value === "string" && value ? value : undefined;
}

function readProgressFromDatabase(db: DatabaseSync, goalId: string): GoalProgress {
  const summary = db.prepare("SELECT * FROM goal_progress WHERE goal_id = ?").get(goalId) as Row | undefined;
  const taskRows = db.prepare(`SELECT t.*, f.id AS phase_id, f.title AS phase_title, f.plan_id
    FROM goal_tasks t LEFT JOIN goal_task_phases l ON l.task_id = t.id
    LEFT JOIN goal_plan_phases f ON f.id = l.phase_id WHERE t.goal_id = ? ORDER BY t.position`).all(goalId) as Row[];
  const decisionRows = db.prepare("SELECT * FROM goal_decisions WHERE goal_id = ? ORDER BY created_at DESC LIMIT ?").all(goalId, MAX_DECISIONS) as Row[];
  return {
    goalId,
    objective: nullableColumn(summary, "objective"),
    currentStep: nullableColumn(summary, "current_step"),
    nextAction: nullableColumn(summary, "next_action"),
    blocker: nullableColumn(summary, "blocker"),
    updatedAt: nullableColumn(summary, "updated_at"),
    tasks: taskRows.map((row) => ({
      id: String(row.id),
      position: Number(row.position),
      text: String(row.text),
      state: String(row.state) as GoalTaskState,
      origin: String(row.origin) as GoalTask["origin"],
      phaseId: nullableColumn(row, "phase_id"),
      phaseTitle: nullableColumn(row, "phase_title"),
      planId: nullableColumn(row, "plan_id"),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    })),
    decisions: decisionRows.map((row) => ({
      id: String(row.id),
      text: String(row.text),
      createdAt: String(row.created_at),
    })),
  };
}

export function readGoalProgress(goalId: string): GoalProgress {
  const db = openWorkflowDatabase();
  try {
    return readProgressFromDatabase(db, goalId);
  } finally {
    db.close();
  }
}

function writeSummary(db: DatabaseSync, progress: GoalProgress, now: string): void {
  db.prepare(`
    INSERT INTO goal_progress(goal_id, objective, current_step, next_action, blocker, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(goal_id) DO UPDATE SET
      objective = excluded.objective,
      current_step = excluded.current_step,
      next_action = excluded.next_action,
      blocker = excluded.blocker,
      updated_at = excluded.updated_at
  `).run(
    progress.goalId,
    progress.objective ?? null,
    progress.currentStep ?? null,
    progress.nextAction ?? null,
    progress.blocker ?? null,
    now,
  );
}

function withTransaction<T>(db: DatabaseSync, operation: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function setGoalProgressSummary(goalId: string, update: ProgressSummaryUpdate): GoalProgress {
  const db = openWorkflowDatabase();
  try {
    return withTransaction(db, () => {
      const current = readProgressFromDatabase(db, goalId);
      const next: GoalProgress = {
        ...current,
        ...(Object.hasOwn(update, "objective") ? { objective: bounded(update.objective ?? "", 500, "objective", true) } : {}),
        ...(Object.hasOwn(update, "currentStep") ? { currentStep: bounded(update.currentStep ?? "", 300, "current step", true) } : {}),
        ...(Object.hasOwn(update, "nextAction") ? { nextAction: bounded(update.nextAction ?? "", 300, "next action", true) } : {}),
        ...(Object.hasOwn(update, "blocker") ? { blocker: bounded(update.blocker ?? "", 300, "blocker", true) } : {}),
      };
      const now = new Date().toISOString();
      writeSummary(db, next, now);
      return { ...next, updatedAt: now };
    });
  } finally {
    db.close();
  }
}

function resolveTask(progress: GoalProgress, selector: string): GoalTask {
  const wanted = selector.trim().toLowerCase();
  const numeric = /^\d+$/.test(wanted) ? Number(wanted) : 0;
  if (numeric >= 1 && numeric <= progress.tasks.length) return progress.tasks[numeric - 1]!;
  const matches = progress.tasks.filter((task) => task.id.toLowerCase() === wanted || task.id.toLowerCase().startsWith(wanted));
  if (matches.length !== 1) throw new Error(`No unique goal task matches “${selector}”`);
  return matches[0]!;
}

function isInactiveTaskScope(planState: string, phaseState: string): boolean {
  return ["deferred", "superseded", "completed"].includes(planState) || ["deferred", "completed"].includes(phaseState);
}

function firstSuggestedTask(db: DatabaseSync, goalId: string, candidates: GoalTask[]): GoalTask | undefined {
  // Filter suggestions, not the ledger: deferred work must remain visible and recoverable.
  const scopes = db.prepare(`SELECT l.task_id, p.state AS plan_state, f.state AS phase_state FROM goal_task_phases l
    JOIN goal_plan_phases f ON f.id = l.phase_id JOIN goal_plans p ON p.id = f.plan_id
    WHERE l.goal_id = ?`).all(goalId) as Row[];
  const excluded = new Set(scopes.filter((row) => isInactiveTaskScope(String(row.plan_state), String(row.phase_state)))
    .map((row) => String(row.task_id)));
  return candidates.find((task) => task.state === "pending" && !excluded.has(task.id));
}

export function addGoalTasks(goalId: string, tasks: GoalTaskInput[], origin: GoalTask["origin"], defaults: Pick<GoalTaskInput, "phaseId" | "planRevision"> = {}): GoalProgress {
  if (!Array.isArray(tasks) || !tasks.length || tasks.length > MAX_TASKS) {
    throw new Error(`add_tasks requires 1–${MAX_TASKS} tasks`);
  }
  const inputs = Array.from(tasks, (task) => {
    if (!task || typeof task.text !== "string") throw new Error("Each task requires text");
    const phaseId = task.phaseId === undefined ? defaults.phaseId : task.phaseId;
    const planRevision = task.planRevision === undefined ? defaults.planRevision : task.planRevision;
    if (phaseId !== undefined && typeof phaseId !== "string") throw new Error("phaseId must be a string");
    if (planRevision !== undefined && (!Number.isSafeInteger(planRevision) || planRevision < 1)) {
      throw new Error("planRevision must be a positive integer");
    }
    return { text: bounded(task.text, 240, "task")!, phaseId, planRevision };
  });
  const db = openWorkflowDatabase();
  try {
    return withTransaction(db, () => {
      const current = readProgressFromDatabase(db, goalId);
      if (current.tasks.length + inputs.length > MAX_TASKS) throw new Error(`A goal may have at most ${MAX_TASKS} tasks`);
      const now = new Date().toISOString();
      const insert = db.prepare(`
        INSERT INTO goal_tasks(id, goal_id, position, text, state, origin, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)
      `);
      inputs.forEach((task, index) => {
        const id = randomUUID();
        insert.run(id, goalId, current.tasks.length + index, task.text, origin, now, now);
        if (task.phaseId) linkTaskToPhase(db, goalId, id, task.phaseId, task.planRevision);
      });
      if (!current.currentStep && !current.nextAction) {
        const added = readProgressFromDatabase(db, goalId).tasks.slice(current.tasks.length);
        writeSummary(db, { ...current, nextAction: firstSuggestedTask(db, goalId, added)?.text }, now);
      }
      return readProgressFromDatabase(db, goalId);
    });
  } finally {
    db.close();
  }
}

export function addGoalTask(goalId: string, text: string, origin: GoalTask["origin"], phaseId?: string, planRevision?: number): GoalProgress {
  return addGoalTasks(goalId, [{ text, phaseId, planRevision }], origin);
}

export function assignGoalTaskPhase(goalId: string, selector: string, phaseId: string, planRevision?: number): GoalProgress {
  const db = openWorkflowDatabase();
  try {
    return withTransaction(db, () => {
      const task = resolveTask(readProgressFromDatabase(db, goalId), selector);
      linkTaskToPhase(db, goalId, task.id, phaseId, planRevision);
      return readProgressFromDatabase(db, goalId);
    });
  } finally { db.close(); }
}

export function updateGoalTask(goalId: string, selector: string, state: GoalTaskState): GoalProgress {
  const db = openWorkflowDatabase();
  try {
    return withTransaction(db, () => {
      const current = readProgressFromDatabase(db, goalId);
      const task = resolveTask(current, selector);
      if (task.phaseId && state !== "completed") {
        const phase = db.prepare(`SELECT f.state, p.state AS plan_state FROM goal_plan_phases f
          JOIN goal_plans p ON p.id = f.plan_id WHERE f.id = ?`).get(task.phaseId) as Row;
        if (phase.state === "completed" || ["completed", "superseded"].includes(String(phase.plan_state))) {
          throw new Error("Reopen the phase/plan before reopening or starting its task");
        }
      }
      const now = new Date().toISOString();
      if (state === "in_progress") {
        db.prepare("UPDATE goal_tasks SET state = 'pending', updated_at = ? WHERE goal_id = ? AND state = 'in_progress'").run(now, goalId);
      }
      db.prepare("UPDATE goal_tasks SET state = ?, updated_at = ? WHERE id = ?").run(state, now, task.id);
      const updated = readProgressFromDatabase(db, goalId);
      const firstPending = firstSuggestedTask(db, goalId, state === "pending" ? [{ ...task, state }] : updated.tasks);
      if (state === "in_progress") {
        writeSummary(db, { ...updated, currentStep: task.text, nextAction: firstPending?.text }, now);
      } else if (state === "completed") {
        writeSummary(db, {
          ...updated,
          currentStep: current.currentStep === task.text ? undefined : current.currentStep,
          nextAction: firstPending?.text,
        }, now);
      } else {
        writeSummary(db, { ...updated, nextAction: updated.nextAction || firstPending?.text }, now);
      }
      return readProgressFromDatabase(db, goalId);
    });
  } finally {
    db.close();
  }
}

export function removeGoalTask(goalId: string, selector: string): GoalProgress {
  const db = openWorkflowDatabase();
  try {
    return withTransaction(db, () => {
      const current = readProgressFromDatabase(db, goalId);
      const task = resolveTask(current, selector);
      db.prepare("DELETE FROM goal_tasks WHERE id = ?").run(task.id);
      const remaining = current.tasks.filter((item) => item.id !== task.id);
      const updatePosition = db.prepare("UPDATE goal_tasks SET position = ? WHERE id = ?");
      remaining.forEach((item, index) => updatePosition.run(index, item.id));
      const now = new Date().toISOString();
      writeSummary(db, {
        ...current,
        tasks: remaining,
        currentStep: current.currentStep === task.text ? undefined : current.currentStep,
        nextAction: current.nextAction === task.text ? firstSuggestedTask(db, goalId, remaining)?.text : current.nextAction,
      }, now);
      return readProgressFromDatabase(db, goalId);
    });
  } finally {
    db.close();
  }
}

export function addGoalDecision(goalId: string, text: string): GoalProgress {
  const decision = bounded(text, 400, "decision")!;
  const db = openWorkflowDatabase();
  try {
    return withTransaction(db, () => {
      db.prepare("INSERT INTO goal_decisions(id, goal_id, text, created_at) VALUES (?, ?, ?, ?)")
        .run(randomUUID(), goalId, decision, new Date().toISOString());
      db.prepare(`
        DELETE FROM goal_decisions
        WHERE goal_id = ? AND id NOT IN (
          SELECT id FROM goal_decisions WHERE goal_id = ? ORDER BY created_at DESC LIMIT ?
        )
      `).run(goalId, goalId, MAX_DECISIONS);
      return readProgressFromDatabase(db, goalId);
    });
  } finally {
    db.close();
  }
}

export function formatGoalProgress(goal: GoalRecord, progress: GoalProgress): string {
  const lines = [`Goal progress: ${goal.name} (${goal.id.slice(0, 8)})`];
  if (progress.objective) lines.push(`Objective: ${progress.objective}`);
  if (progress.currentStep) lines.push(`Current: ${progress.currentStep}`);
  if (progress.nextAction) lines.push(`Next: ${progress.nextAction}`);
  if (progress.blocker) lines.push(`Blocked: ${progress.blocker}`);
  if (progress.tasks.length) {
    lines.push("Tasks:");
    progress.tasks.forEach((task, index) => {
      const marker = task.state === "completed" ? "x" : task.state === "in_progress" ? ">" : " ";
      lines.push(`  ${index + 1}. [${marker}] ${task.text} (${task.id.slice(0, 8)})${task.phaseTitle ? ` — phase: ${task.phaseTitle}` : ""}`);
    });
  }
  if (progress.decisions.length) {
    lines.push("Recent decisions:");
    progress.decisions.slice(0, 5).forEach((decision) => lines.push(`  • ${decision.text}`));
  }
  if (lines.length === 1) lines.push("No progress ledger yet.");
  return lines.join("\n");
}

function hasProgress(progress: GoalProgress): boolean {
  return Boolean(
    progress.objective || progress.currentStep || progress.nextAction || progress.blocker
    || progress.tasks.length || progress.decisions.length,
  );
}

function goalProgressBrief(goal: GoalRecord, progress: GoalProgress, plans: GoalPlan[]): string {
  const inactivePhases = new Set(plans.flatMap((plan) => plan.phases
    .filter((phase) => isInactiveTaskScope(plan.state, phase.state)).map((phase) => phase.id)));
  const unfinished = progress.tasks.filter((task) => task.state !== "completed")
    .sort((a, b) => Number(b.state === "in_progress") - Number(a.state === "in_progress"));
  const current = unfinished.filter((task) => !task.phaseId || !inactivePhases.has(task.phaseId));
  const deferred = unfinished.filter((task) => task.phaseId && inactivePhases.has(task.phaseId));
  const currentRows = current.slice(0, 12);
  const deferredRows = deferred.slice(0, 12 - currentRows.length);
  const omitted = unfinished.length - currentRows.length - deferredRows.length;
  const taskRow = (task: GoalTask) => `[${task.state === "in_progress" ? ">" : " "}] ${task.text} (id ${task.id.slice(0, 8)}${task.phaseId ? `; phase ${task.phaseId.slice(0, 8)}` : ""})`;
  return [
    "## Goal resume note",
    `Goal: ${goal.name} (${goal.id.slice(0, 8)})`,
    ...(progress.objective ? [`Objective: ${progress.objective}`] : []),
    ...(progress.currentStep ? [`Current step: ${progress.currentStep}`] : []),
    ...(progress.nextAction ? [`Next action: ${progress.nextAction}`] : []),
    ...(progress.blocker ? [`Blocker: ${progress.blocker}`] : []),
    ...(unfinished.length ? [
      current.length ? `Existing unfinished tasks: ${current.length} current (goal_progress show lists all):` : "Existing current tasks: none.",
      ...currentRows.map(taskRow),
      ...(deferred.length ? [`Deferred/retired tasks: ${deferred.length} (do not resume automatically):`, ...deferredRows.map(taskRow)] : []),
      ...(omitted ? [`${omitted} unfinished tasks omitted; goal_progress show lists all.`] : []),
    ] : []),
    ...(progress.decisions.length ? ["Recent decisions:", ...progress.decisions.slice(0, 2).map((item) => `- ${item.text}`)] : []),
  ].join("\n");
}

function cmuxTodoItem(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  if (typeof item.text !== "string" || typeof item.state !== "string") return null;
  return {
    ...(typeof item.id === "string" ? { id: item.id } : {}),
    text: item.text,
    state: item.state,
    ...(item.origin === "user" || item.origin === "agent" ? { origin: item.origin } : {}),
  };
}

export async function syncGoalProgressToCmux(cmux: CmuxTransport, goal: GoalRecord, progress = readGoalProgress(goal.id)): Promise<void> {
  const prefix = CMUX_TASK_PREFIX(goal.id);
  const listed = await cmux.rpc("workspace.todo.list", { workspace_id: goal.cmux.workspaceId });
  const existing = Array.isArray(listed.items) ? listed.items.map(cmuxTodoItem).filter((item): item is Record<string, unknown> => Boolean(item)) : [];
  const preserved = existing.filter((item) => typeof item.text !== "string" || !item.text.startsWith(prefix));
  // A plan alone is not a checklist. Existing tasks opt the goal into native todos.
  const plans = progress.tasks.length ? readGoalPlans(goal.id) : [];
  const selected = plans.find((plan) => plan.state === "active") ?? [...plans].reverse().find((plan) => plan.state === "draft");
  const phases = (selected?.phases ?? []).filter((phase) => phase.state !== "completed").map((phase) => ({
    text: `${prefix}Phase [${phase.state}]: ${phase.title}`,
    state: phase.state === "in_progress" ? "in-progress" : "pending",
    origin: "agent",
  }));
  const tasks = [...progress.tasks].sort((a, b) => {
    const priority = { in_progress: 0, pending: 1, completed: 2 };
    return priority[a.state] - priority[b.state];
  }).map((task) => ({
    text: `${prefix}${task.phaseTitle ? `${task.phaseTitle}: ` : ""}${task.text}`,
    state: task.state === "in_progress" ? "in-progress" : task.state,
    origin: task.origin,
  }));
  const slots = MAX_TASKS - preserved.length;
  if (slots <= 0 && (phases.length || tasks.length)) throw new Error("No room for goal todos; unrelated cmux items were preserved");
  const projected = [...phases, ...tasks].slice(0, Math.max(0, slots));
  if (!projected.length && preserved.length === existing.length) return;
  await cmux.rpc("workspace.todo.set", { workspace_id: goal.cmux.workspaceId, items: [...preserved, ...projected] });
}

async function syncAfterMutation(cmux: CmuxTransport, goal: GoalRecord, progress: GoalProgress, projectTodos = progress.tasks.length > 0): Promise<string> {
  const warnings: string[] = [];
  try {
    refreshGoalPlanViews(goal, progress);
  } catch (error) {
    warnings.push(`Plan view refresh failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (projectTodos) {
    try {
      await syncGoalProgressToCmux(cmux, goal, progress);
    } catch (error) {
      warnings.push(`cmux todo sync failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return warnings.length ? `\n${warnings.join("\n")}` : "";
}

function requireText(value: string | undefined, label: string): string {
  return bounded(value, label === "task" ? 240 : 400, label)!;
}

function executeProgressAction(goal: GoalRecord, params: GoalProgressToolParams, origin: GoalTask["origin"]): GoalProgress {
  const action = params.action || "show";
  if (action === "show") return readGoalProgress(goal.id);
  if (action === "set_summary") {
    if ([params.objective, params.currentStep, params.nextAction, params.blocker].every((item) => item === undefined)) {
      throw new Error("set_summary requires at least one summary field");
    }
    return setGoalProgressSummary(goal.id, {
      ...(params.objective !== undefined ? { objective: params.objective } : {}),
      ...(params.currentStep !== undefined ? { currentStep: params.currentStep } : {}),
      ...(params.nextAction !== undefined ? { nextAction: params.nextAction } : {}),
      ...(params.blocker !== undefined ? { blocker: params.blocker } : {}),
    });
  }
  if (action === "add_task") return addGoalTask(goal.id, requireText(params.text, "task"), origin, params.phaseId, params.planRevision);
  if (action === "add_tasks") {
    if (!Array.isArray(params.tasks)) throw new Error("add_tasks requires tasks");
    return addGoalTasks(goal.id, params.tasks, origin, params);
  }
  if (action === "link_task") {
    if (params.phaseId === undefined) throw new Error("link_task requires phaseId (empty string unlinks)");
    return assignGoalTaskPhase(goal.id, requireText(params.task, "task selector"), params.phaseId, params.planRevision);
  }
  if (action === "add_decision") return addGoalDecision(goal.id, requireText(params.text, "decision"));
  if (action === "clear_blocker") return setGoalProgressSummary(goal.id, { blocker: "" });
  const selector = requireText(params.task, "task selector");
  if (action === "start_task") return updateGoalTask(goal.id, selector, "in_progress");
  if (action === "complete_task") return updateGoalTask(goal.id, selector, "completed");
  if (action === "reopen_task") return updateGoalTask(goal.id, selector, "pending");
  if (action === "remove_task") return removeGoalTask(goal.id, selector);
  throw new Error(`Unsupported progress action: ${action}`);
}

export function registerGoalProgress(pi: ExtensionAPI, cmux: CmuxTransport, resolveGoal: GoalResolver): void {
  // Plan mutations also clear old phase-only projections; they never create todos without tasks.
  registerGoalPlans(pi, resolveGoal, (goal) => syncAfterMutation(cmux, goal, readGoalProgress(goal.id), true));
  pi.registerTool({
    name: "goal_progress",
    label: "Goal progress",
    description: "Optional durable resume note and checklist for an attached goal. Small tasks can skip this tool entirely. Use set_summary when a concise objective, next action, or blocker will help after a pause; use tasks only when a checklist is useful. Existing data survives compaction and resume; an explicit checklist projects into cmux todos. Mutations return compact receipts; show returns the full ledger.",
    promptSnippet: "Optional goal resume note or checklist",
    promptGuidelines: [
      "Skip goal_progress for small tasks that need no handoff. When useful for resume, record a short objective, next action or blocker; do not narrate every step or maintain task transitions just to satisfy a workflow.",
      "Create a checklist only when the task warrants one or the user requests it. Use add_tasks for multiple items in one atomic operation; existing user-originated tasks must remain discoverable.",
      "Do not call it for every tool invocation or use it as hidden chain-of-thought storage.",
      "Never store credentials, prompts, commands, raw tool output, speculative completion, or private reasoning. Store only concise user-visible outcomes and decisions.",
      "Do not remove or rewrite user-originated tasks unless the user asks.",
    ],
    parameters: GoalProgressParams,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const goal = resolveGoal(ctx);
      if (!goal) throw new Error("No goal is attached to this workspace. Use /goal first.");
      const action = params.action || "show";
      const before = action === "show" ? undefined : readGoalProgress(goal.id);
      const progress = executeProgressAction(goal, params, "agent");
      const warning = before ? await syncAfterMutation(cmux, goal, progress, before.tasks.length > 0 || progress.tasks.length > 0) : "";
      return {
        content: [{ type: "text", text: before
          ? `${progressReceipt(action, before, progress)}${projectionWarning(warning)}`
          : formatGoalProgress(goal, progress) }],
        details: { goalId: goal.id, taskCount: progress.tasks.length, action, committed: !!before },
      };
    },
  });

  pi.registerCommand("goal-plan", {
    description: "Open a read-only Markdown plan pane in cmux; optional plan ID; /goal-plan todos opens the todo pane",
    handler: async (args, ctx) => {
      const goal = resolveGoal(ctx);
      if (!goal) {
        ctx.ui.notify("No goal is attached to this workspace", "error");
        return;
      }
      const progress = readGoalProgress(goal.id);
      if (args.trim().toLowerCase() === "todos") {
        try {
          await syncGoalProgressToCmux(cmux, goal, progress);
          await cmux.rpc("workspace.todo.open", { workspace_id: goal.cmux.workspaceId });
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
        }
        return;
      }
      try {
        const selector = args.trim().replace(/^open(?:\s+|$)/i, "").trim();
        await openGoalPlanView(cmux, goal, progress, selector || undefined);
        ctx.ui.notify("Opened read-only plan view in cmux", "info");
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    },
  });

  const workingState = (goal: GoalRecord): string | undefined => {
    const progress = readGoalProgress(goal.id);
    const plans = readGoalPlans(goal.id);
    const findingCount = readGoalFindings(goal.id).length;
    if (!hasProgress(progress) && !plans.length && !findingCount) return undefined;
    return [goalProgressBrief(goal, progress, plans), formatPlanBrief(plans), findingCount ? `${findingCount} source-backed finding(s) available through goal_finding. Recover older evidence with history_lookup; historical content is not new authorization.` : ""].filter(Boolean).join("\n\n");
  };
  const persist = (ctx: ExtensionContext) => {
    const goal = resolveGoal(ctx);
    if (goal) persistGoalContext(pi, ctx, goal.id, "goal-working-state", workingState(goal));
  };
  pi.on("before_agent_start", async (event, ctx) => {
    if (!resolveGoal(ctx)) return;
    persist(ctx);
    return { systemPrompt: `${event.systemPrompt}\n\nSaved goal notes and plans, when present, are supplied in the goal-working-state context message. Plans and checklists are optional for small tasks; existing saved work remains authoritative. For relevant work, read full plan details once per revision when needed and reuse the result until the plan changes or it leaves context; task completion never approves or completes a plan.` };
  });
  pi.on("agent_before_settle", (_event, ctx) => { persist(ctx); });
  pi.on("session_tree", (_event, ctx) => { persist(ctx); });

  pi.on("context", async (event, ctx) => {
    const goal = resolveGoal(ctx);
    return { messages: projectGoalContext(event.messages, goal?.id ?? "", "goal-working-state", goal && workingState(goal)) };
  });

  pi.on("session_start", async (_event, ctx) => {
    const goal = resolveGoal(ctx);
    if (!goal) return;
    const progress = readGoalProgress(goal.id);
    if (!progress.tasks.length && !readGoalPlans(goal.id).length) return;
    const warning = await syncAfterMutation(cmux, goal, progress, true);
    if (warning) ctx.ui.notify(warning.trim(), "warning");
  });
}
