import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";
import { openWorkflowDatabase } from "../../lib/workflow-store.mjs";
import type { CmuxTransport } from "../../lib/cmux-rpc.js";
import type { GoalRecord } from "./registry.js";

export type GoalTaskState = "pending" | "in_progress" | "completed";

export interface GoalTask {
  id: string;
  position: number;
  text: string;
  state: GoalTaskState;
  origin: "user" | "agent";
  createdAt: string;
  updatedAt: string;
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
    "start_task",
    "complete_task",
    "reopen_task",
    "remove_task",
    "add_decision",
    "clear_blocker",
  ] as const, { description: "Progress operation. Defaults to show." })),
  task: Type.Optional(Type.String({ description: "Task number or ID for task state/remove operations." })),
  text: Type.Optional(Type.String({ description: "Task or decision text." })),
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
  const taskRows = db.prepare("SELECT * FROM goal_tasks WHERE goal_id = ? ORDER BY position").all(goalId) as Row[];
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

export function addGoalTask(goalId: string, text: string, origin: GoalTask["origin"]): GoalProgress {
  const taskText = bounded(text, 240, "task")!;
  const db = openWorkflowDatabase();
  try {
    return withTransaction(db, () => {
      const current = readProgressFromDatabase(db, goalId);
      if (current.tasks.length >= MAX_TASKS) throw new Error(`A goal may have at most ${MAX_TASKS} tasks`);
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO goal_tasks(id, goal_id, position, text, state, origin, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)
      `).run(randomUUID(), goalId, current.tasks.length, taskText, origin, now, now);
      if (!current.currentStep && !current.nextAction) writeSummary(db, { ...current, nextAction: taskText }, now);
      return readProgressFromDatabase(db, goalId);
    });
  } finally {
    db.close();
  }
}

export function updateGoalTask(goalId: string, selector: string, state: GoalTaskState): GoalProgress {
  const db = openWorkflowDatabase();
  try {
    return withTransaction(db, () => {
      const current = readProgressFromDatabase(db, goalId);
      const task = resolveTask(current, selector);
      const now = new Date().toISOString();
      if (state === "in_progress") {
        db.prepare("UPDATE goal_tasks SET state = 'pending', updated_at = ? WHERE goal_id = ? AND state = 'in_progress'").run(now, goalId);
      }
      db.prepare("UPDATE goal_tasks SET state = ?, updated_at = ? WHERE id = ?").run(state, now, task.id);
      const updated = readProgressFromDatabase(db, goalId);
      const firstPending = updated.tasks.find((item) => item.state === "pending");
      if (state === "in_progress") {
        writeSummary(db, { ...updated, currentStep: task.text, nextAction: firstPending?.text }, now);
      } else if (state === "completed") {
        writeSummary(db, {
          ...updated,
          currentStep: current.currentStep === task.text ? undefined : current.currentStep,
          nextAction: firstPending?.text,
        }, now);
      } else {
        writeSummary(db, { ...updated, nextAction: updated.nextAction || task.text }, now);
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
        nextAction: current.nextAction === task.text ? remaining.find((item) => item.state === "pending")?.text : current.nextAction,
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
      lines.push(`  ${index + 1}. [${marker}] ${task.text} (${task.id.slice(0, 8)})`);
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

function goalProgressBrief(goal: GoalRecord, progress: GoalProgress): string {
  return [
    "## Durable goal progress",
    `Goal: ${goal.name} (${goal.id.slice(0, 8)})`,
    ...(progress.objective ? [`Objective: ${progress.objective}`] : []),
    ...(progress.currentStep ? [`Current step: ${progress.currentStep}`] : []),
    ...(progress.nextAction ? [`Next action: ${progress.nextAction}`] : []),
    ...(progress.blocker ? [`Blocker: ${progress.blocker}`] : []),
    ...(progress.tasks.length ? ["Checklist:", ...progress.tasks.map((task, index) => {
      const marker = task.state === "completed" ? "x" : task.state === "in_progress" ? ">" : " ";
      return `${index + 1}. [${marker}] ${task.text} (id ${task.id.slice(0, 8)})`;
    })] : []),
    ...(progress.decisions.length ? ["Recent decisions:", ...progress.decisions.slice(0, 5).map((item) => `- ${item.text}`)] : []),
    "Treat this ledger as the durable source of truth across compaction and resume. Use goal_progress only at meaningful milestones; keep entries concise and outcome-focused. Never store hidden reasoning, credentials, commands, raw tool output, or speculative completion.",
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
  const projected = progress.tasks.map((task) => ({
    text: `${prefix}${task.text}`,
    state: task.state === "in_progress" ? "in-progress" : task.state,
    origin: task.origin,
  }));
  if (preserved.length + projected.length > MAX_TASKS) {
    throw new Error("cmux todo projection would exceed the 50-item workspace limit");
  }
  await cmux.rpc("workspace.todo.set", { workspace_id: goal.cmux.workspaceId, items: [...preserved, ...projected] });
}

async function syncAfterMutation(cmux: CmuxTransport, goal: GoalRecord, progress: GoalProgress): Promise<string> {
  try {
    await syncGoalProgressToCmux(cmux, goal, progress);
    return "";
  } catch (error) {
    return `\ncmux todo sync failed: ${error instanceof Error ? error.message : String(error)}`;
  }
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
  if (action === "add_task") return addGoalTask(goal.id, requireText(params.text, "task"), origin);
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
  pi.registerTool({
    name: "goal_progress",
    label: "Goal progress",
    description: "Inspect or update the active goal's durable objective, current step, next action, blocker, decisions, and checklist. Progress survives compaction, reloads, parking, and resume and is projected into the goal's cmux workspace todos.",
    promptSnippet: "Track durable goal progress and next actions",
    promptGuidelines: [
      "Use goal_progress at meaningful milestones for an attached goal: establish an agreed objective/checklist, start the current task, record completed outcomes, and keep the next action accurate.",
      "Do not call it for every tool invocation or use it as hidden chain-of-thought storage.",
      "Never store credentials, prompts, commands, raw tool output, speculative completion, or private reasoning. Store only concise user-visible outcomes and decisions.",
      "Do not remove or rewrite user-originated tasks unless the user asks.",
    ],
    parameters: GoalProgressParams,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const goal = resolveGoal(ctx);
      if (!goal) {
        return { content: [{ type: "text", text: "No goal is attached to this workspace. Use /goal first." }], isError: true, details: {} };
      }
      try {
        const progress = executeProgressAction(goal, params, "agent");
        const warning = params.action === "show" ? "" : await syncAfterMutation(cmux, goal, progress);
        return {
          content: [{ type: "text", text: `${formatGoalProgress(goal, progress)}${warning}` }],
          details: { goalId: goal.id, taskCount: progress.tasks.length, action: params.action },
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
          isError: true,
          details: { goalId: goal.id, action: params.action },
        };
      }
    },
  });

  pi.registerCommand("goal-plan", {
    description: "Show durable progress for the current goal, or open its cmux todo pane with /goal-plan open",
    handler: async (args, ctx) => {
      const goal = resolveGoal(ctx);
      if (!goal) {
        ctx.ui.notify("No goal is attached to this workspace", "error");
        return;
      }
      const progress = readGoalProgress(goal.id);
      if (args.trim().toLowerCase() === "open") {
        try {
          await syncGoalProgressToCmux(cmux, goal, progress);
          await cmux.rpc("workspace.todo.open", { workspace_id: goal.cmux.workspaceId });
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
        }
        return;
      }
      ctx.ui.notify(formatGoalProgress(goal, progress), "info");
    },
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const goal = resolveGoal(ctx);
    if (!goal) return;
    const progress = readGoalProgress(goal.id);
    if (!hasProgress(progress)) return;
    return { systemPrompt: `${event.systemPrompt}\n\n${goalProgressBrief(goal, progress)}` };
  });

  pi.on("session_start", async (_event, ctx) => {
    const goal = resolveGoal(ctx);
    if (!goal) return;
    const progress = readGoalProgress(goal.id);
    if (!progress.tasks.length) return;
    try {
      await syncGoalProgressToCmux(cmux, goal, progress);
    } catch (error) {
      ctx.ui.notify(`Goal todo sync failed: ${error instanceof Error ? error.message : String(error)}`, "warning");
    }
  });
}
