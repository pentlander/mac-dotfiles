import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";
import { openWorkflowDatabase } from "../../lib/workflow-store.mjs";
import type { GoalRecord } from "./registry.js";
import { planReceipt, projectionWarning } from "./receipts.js";

export const PLAN_STATES = ["draft", "active", "deferred", "completed", "superseded"] as const;
export const PHASE_STATES = ["pending", "in_progress", "blocked", "completed", "deferred"] as const;
export type PlanState = typeof PLAN_STATES[number];
export type PhaseState = typeof PHASE_STATES[number];
export interface PlanSource { sessionId: string; entryId: string }
export interface PlanContent {
  title: string;
  summary: string;
  scope: string;
  approach: string;
  constraints: string;
  acceptance: string;
  risks: string;
  details: string;
}
export interface PlanPhase {
  id: string;
  position: number;
  title: string;
  acceptance: string;
  state: PhaseState;
  dependencies: string[];
  note: string;
}
export interface GoalPlan {
  id: string;
  goalId: string;
  revision: number;
  state: PlanState;
  content: PlanContent;
  approval?: PlanSource & { revision: number };
  note: string;
  createdAt: string;
  updatedAt: string;
  phases: PlanPhase[];
}

type Row = Record<string, unknown>;
const LIMITS: Record<keyof PlanContent, number> = {
  title: 160, summary: 600, scope: 3000, approach: 4000,
  constraints: 2400, acceptance: 3000, risks: 2000, details: 24000,
};
const MAX_PLANS = 5;
const MAX_PHASES = 12;
const MAX_REVISIONS = 20;
const MAX_OPERATIONS = 20;

function text(value: unknown, limit: number, label: string, required = false): string {
  if (typeof value !== "string") throw new Error(`${label} must be text`);
  const result = value.trim();
  if ((required && !result) || Buffer.byteLength(result) > limit || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(result)) {
    throw new Error(`${label} must be ${required ? "nonempty and " : ""}at most ${limit} UTF-8 bytes, without control characters`);
  }
  return result;
}

function contentFrom(input: Partial<PlanContent>, previous?: PlanContent): PlanContent {
  const result = {} as PlanContent;
  for (const key of Object.keys(LIMITS) as (keyof PlanContent)[]) {
    result[key] = text(input[key] ?? previous?.[key] ?? "", LIMITS[key], key, key === "title" || key === "summary");
  }
  return result;
}

function transact<T>(operation: (db: DatabaseSync) => T): T {
  const db = openWorkflowDatabase();
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation(db);
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally { db.close(); }
}

function plansFromDatabase(db: DatabaseSync, goalId: string): GoalPlan[] {
  const rows = db.prepare("SELECT * FROM goal_plans WHERE goal_id = ? ORDER BY created_at, id").all(goalId) as Row[];
  return rows.map((row) => ({
    id: String(row.id), goalId, revision: Number(row.revision), state: row.state as PlanState,
    content: JSON.parse(String(row.content_json)),
    approval: row.approval_json ? JSON.parse(String(row.approval_json)) : undefined,
    note: String(row.note), createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    phases: (db.prepare("SELECT * FROM goal_plan_phases WHERE plan_id = ? ORDER BY position").all(String(row.id)) as Row[]).map((phase) => ({
      id: String(phase.id), position: Number(phase.position), title: String(phase.title),
      acceptance: String(phase.acceptance), state: phase.state as PhaseState,
      dependencies: JSON.parse(String(phase.dependencies_json)), note: String(phase.note),
    })),
  }));
}

export function readGoalPlans(goalId: string): GoalPlan[] {
  const db = openWorkflowDatabase();
  try { return plansFromDatabase(db, goalId); } finally { db.close(); }
}

export function resolvePlan(plans: GoalPlan[], selector?: string): GoalPlan {
  const matches = selector
    ? plans.filter((plan) => plan.id.startsWith(selector))
    : plans.length === 1 ? plans : plans.filter((plan) => plan.state === "active");
  if (matches.length !== 1) throw new Error("Specify a unique plan ID (use goal_plan list)");
  return matches[0]!;
}

function resolvePhase(phases: PlanPhase[], selector: string): PlanPhase {
  const index = /^\d+$/.test(selector) ? Number(selector) - 1 : -1;
  if (index >= 0 && index < phases.length) return phases[index]!;
  const matches = phases.filter((phase) => phase.id.startsWith(selector));
  if (matches.length !== 1) throw new Error(`No unique phase matches “${selector}”`);
  return matches[0]!;
}

function validatePlan(plan: GoalPlan): void {
  if (!PLAN_STATES.includes(plan.state)) throw new Error("Invalid plan state");
  if (plan.phases.length > MAX_PHASES) throw new Error(`At most ${MAX_PHASES} phases per plan`);
  if (plan.phases.filter((phase) => phase.state === "in_progress").length > 1) throw new Error("Finish or pause the current phase before starting another");
  const visited = new Set<string>();
  const visiting = new Set<string>();
  function visit(phase: PlanPhase): void {
    if (visiting.has(phase.id)) throw new Error("Phase dependencies must not contain a cycle");
    if (visited.has(phase.id)) return;
    if (!PHASE_STATES.includes(phase.state)) throw new Error("Invalid phase state");
    visiting.add(phase.id);
    for (const id of phase.dependencies) {
      const dependency = plan.phases.find((item) => item.id === id);
      if (!dependency) throw new Error("Dependencies must belong to the same plan");
      visit(dependency);
      if (["in_progress", "completed"].includes(phase.state) && dependency.state !== "completed") {
        throw new Error("Complete phase dependencies first");
      }
    }
    visiting.delete(phase.id);
    visited.add(phase.id);
  }
  plan.phases.forEach(visit);
  if (Buffer.byteLength(JSON.stringify(plan)) > 48000) throw new Error("Plan exceeds the 48KB storage budget");
}

function savePlan(db: DatabaseSync, plan: GoalPlan, source: PlanSource, reason: string): GoalPlan {
  validatePlan(plan);
  const sourceRef = {
    sessionId: text(source.sessionId, 128, "source session", true),
    entryId: text(source.entryId, 128, "source entry", true),
  };
  const why = text(reason, 400, "revision reason", true);
  db.prepare(`INSERT INTO goal_plans(id, goal_id, revision, state, content_json, approval_json, note, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET revision=excluded.revision, state=excluded.state, content_json=excluded.content_json,
      approval_json=excluded.approval_json, note=excluded.note, updated_at=excluded.updated_at`)
    .run(plan.id, plan.goalId, plan.revision, plan.state, JSON.stringify(plan.content),
      plan.approval ? JSON.stringify(plan.approval) : null, plan.note, plan.createdAt, plan.updatedAt);
  const upsert = db.prepare(`INSERT INTO goal_plan_phases(id, goal_id, plan_id, position, title, acceptance, state, dependencies_json, note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET title=excluded.title, acceptance=excluded.acceptance,
      state=excluded.state, dependencies_json=excluded.dependencies_json, note=excluded.note`);
  for (const phase of plan.phases) {
    upsert.run(phase.id, plan.goalId, plan.id, phase.position, phase.title, phase.acceptance, phase.state, JSON.stringify(phase.dependencies), phase.note);
  }
  db.prepare("INSERT INTO goal_plan_revisions(plan_id, revision, snapshot_json, source_json, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(plan.id, plan.revision, JSON.stringify(plan), JSON.stringify(sourceRef), why, plan.updatedAt);
  db.prepare("DELETE FROM goal_plan_revisions WHERE plan_id = ? AND revision <= ?").run(plan.id, plan.revision - MAX_REVISIONS);
  return plan;
}

export interface PhaseInput { title: string; acceptance: string; dependencies?: string[] }
function newPhase(input: PhaseInput, position: number): PlanPhase {
  return {
    id: randomUUID(), position, title: text(input.title, 100, "phase title", true),
    acceptance: text(input.acceptance, 800, "phase acceptance", true),
    state: "pending", dependencies: [], note: "",
  };
}

export function createGoalPlan(goalId: string, input: Partial<PlanContent>, phases: PhaseInput[], source: PlanSource): GoalPlan {
  return transact((db) => {
    if (plansFromDatabase(db, goalId).length >= MAX_PLANS) throw new Error(`At most ${MAX_PLANS} plans per goal`);
    const now = new Date().toISOString();
    const plan: GoalPlan = {
      id: randomUUID(), goalId, revision: 1, state: "draft", content: contentFrom(input),
      note: "", createdAt: now, updatedAt: now, phases: phases.map(newPhase),
    };
    phases.forEach((input, index) => {
      plan.phases[index]!.dependencies = [...new Set((input.dependencies ?? []).map((id) => resolvePhase(plan.phases, id).id))];
    });
    return savePlan(db, plan, source, "Created draft plan");
  });
}

export type PlanChange =
  | { action: "update"; content: Partial<PlanContent> }
  | { action: "add_phase"; phaseData: PhaseInput }
  | { action: "update_phase"; phase: string; phaseData: Partial<PhaseInput> & { state?: PhaseState; note?: string } }
  | { action: "set_state"; state: PlanState; approval?: PlanSource };

export function changeGoalPlan(goalId: string, selector: string | undefined, expectedRevision: number, change: PlanChange, source: PlanSource, reason: string): GoalPlan {
  return changeGoalPlanBatch(goalId, selector, expectedRevision, [change], source, reason);
}

/** Apply in order, validate every intermediate state, and save exactly one revision. */
export function changeGoalPlanBatch(goalId: string, selector: string | undefined, expectedRevision: number, changes: PlanChange[], source: PlanSource, reason: string): GoalPlan {
  if (!Array.isArray(changes) || changes.length < 1 || changes.length > MAX_OPERATIONS) {
    throw new Error(`batch requires 1–${MAX_OPERATIONS} operations`);
  }
  return transact((db) => {
    const plan = resolvePlan(plansFromDatabase(db, goalId), selector);
    if (!Number.isInteger(expectedRevision) || expectedRevision !== plan.revision) {
      throw new Error(`Plan revision conflict: expected ${expectedRevision}, current ${plan.revision}. Read the plan before retrying.`);
    }
    for (const change of changes) applyPlanChange(db, plan, change, reason);
    plan.revision++;
    plan.updatedAt = new Date().toISOString();
    return savePlan(db, plan, source, reason);
  });
}

function applyPlanChange(db: DatabaseSync, plan: GoalPlan, change: PlanChange, reason: string): void {
    if (["completed", "superseded"].includes(plan.state) && !(change.action === "set_state" && change.state === "draft")) {
      throw new Error("Reopen this plan as a draft before changing it");
    }
    let scopeChanged = false;
    if (change.action === "update") {
      if (!Object.keys(change.content).length) throw new Error("update requires content fields");
      plan.content = contentFrom(change.content, plan.content);
      scopeChanged = true;
    } else if (change.action === "add_phase") {
      const phase = newPhase(change.phaseData, plan.phases.length);
      phase.dependencies = [...new Set((change.phaseData.dependencies ?? []).map((id) => resolvePhase(plan.phases, id).id))];
      plan.phases.push(phase);
      scopeChanged = true;
    } else if (change.action === "update_phase") {
      const phase = resolvePhase(plan.phases, change.phase);
      const input = change.phaseData;
      if (!Object.keys(input).length) throw new Error("update_phase requires phase fields");
      if (input.title !== undefined) phase.title = text(input.title, 100, "phase title", true);
      if (input.acceptance !== undefined) phase.acceptance = text(input.acceptance, 800, "phase acceptance", true);
      if (input.dependencies !== undefined) phase.dependencies = [...new Set(input.dependencies.map((id) => resolvePhase(plan.phases, id).id))];
      if (input.note !== undefined) phase.note = text(input.note, 400, "phase note");
      if (input.state !== undefined) {
        if (["completed", "deferred", "blocked"].includes(input.state)) {
          phase.note = text(input.note, 400, "completion evidence or deferral/blocker reason", true);
        }
        if (input.state === "completed") {
          const pending = db.prepare(`SELECT 1 FROM goal_tasks t JOIN goal_task_phases l ON l.task_id = t.id
            WHERE l.phase_id = ? AND t.state != 'completed' LIMIT 1`).get(phase.id);
          if (pending) throw new Error("Complete linked tasks before completing the phase");
        }
        phase.state = input.state;
      }
      scopeChanged = input.title !== undefined || input.acceptance !== undefined || input.dependencies !== undefined;
    } else if (change.action === "set_state") {
      if (change.state === "active") {
        if (!change.approval) throw new Error("Activation requires a user approval source reference");
        if (!plan.phases.length || !plan.content.acceptance) throw new Error("Activation requires phases and plan acceptance criteria");
        const other = db.prepare("SELECT id FROM goal_plans WHERE goal_id = ? AND state = 'active' AND id != ?").get(plan.goalId, plan.id);
        if (other) throw new Error("Defer or supersede the active plan explicitly before activating another");
        plan.approval = { ...change.approval, revision: plan.revision + 1 };
      }
      if (change.state === "completed" && (!plan.phases.length || plan.phases.some((phase) => phase.state !== "completed"))) {
        throw new Error("Every phase must be explicitly completed first; deferred phases are not completed");
      }
      plan.state = change.state;
      if (change.state === "draft") plan.approval = undefined;
      plan.note = text(reason, 400, "plan transition reason", true);
    } else {
      throw new Error("Unsupported plan mutation");
    }
    if (scopeChanged) {
      plan.approval = undefined;
      if (plan.state === "active") plan.state = "draft";
    }
    validatePlan(plan);
}

// Task links use the same transaction as task creation/reassignment and a plan revision guard.
export function linkTaskToPhase(db: DatabaseSync, goalId: string, taskId: string, phaseId: string, expectedRevision?: number): void {
  const current = db.prepare(`SELECT p.id AS plan_id, p.revision FROM goal_task_phases l JOIN goal_plan_phases f ON f.id = l.phase_id
    JOIN goal_plans p ON p.id = f.plan_id WHERE l.goal_id = ? AND l.task_id = ?`).get(goalId, taskId) as Row | undefined;
  if (!phaseId) {
    if (current && current.revision !== expectedRevision) throw new Error("Plan revision conflict while unlinking task");
    db.prepare("DELETE FROM goal_task_phases WHERE goal_id = ? AND task_id = ?").run(goalId, taskId);
    return;
  }
  const row = db.prepare(`SELECT p.id AS plan_id, p.revision, p.state AS plan_state, f.state FROM goal_plan_phases f
    JOIN goal_plans p ON p.id = f.plan_id WHERE f.goal_id = ? AND f.id = ?`).get(goalId, phaseId) as Row | undefined;
  if (!row) throw new Error("Use a full phase ID belonging to this goal");
  if (row.revision !== expectedRevision) throw new Error("Plan revision conflict while linking task");
  if (current && (current.plan_id !== row.plan_id || current.revision !== expectedRevision)) throw new Error("Unlink the task with its current plan revision before reassigning it");
  if (["completed", "superseded"].includes(String(row.plan_state)) || row.state === "completed") throw new Error("Reopen the phase/plan before linking a task");
  db.prepare(`INSERT INTO goal_task_phases(task_id, goal_id, phase_id) VALUES (?, ?, ?)
    ON CONFLICT(task_id) DO UPDATE SET phase_id = excluded.phase_id`).run(taskId, goalId, phaseId);
}

function excerpt(value: string, bytes: number): string {
  const line = value.replace(/\s+/g, " ").trim();
  if (Buffer.byteLength(line) <= bytes) return line;
  let result = "";
  for (const char of line) {
    if (Buffer.byteLength(result + char) > bytes - 3) break;
    result += char;
  }
  return `${result}...`;
}

export function formatPlanBrief(plans: GoalPlan[]): string {
  if (!plans.length) return "";
  const unfinished = plans.filter((plan) => !["completed", "superseded"].includes(plan.state));
  const lines = ["## Durable plans"];
  if (unfinished.length) lines.push("For relevant work, read full plan details once per revision and reuse that result while available in context. Re-read after a revision change or compaction, not repeatedly for an unchanged plan. Task completion never completes a phase or plan automatically.");
  for (const plan of plans) {
    lines.push(`Plan ${plan.id.slice(0, 8)} r${plan.revision} [${plan.state}]: ${excerpt(plan.content.title, 160)}`);
    if (["completed", "superseded"].includes(plan.state)) continue;
    for (const phase of plan.phases) {
      lines.push(`  ${phase.position + 1}. [${phase.state}] ${excerpt(phase.title, 100)} (${phase.id.slice(0, 8)})`);
    }
  }
  const selected = plans.find((plan) => plan.state === "active") ?? [...plans].reverse().find((plan) => plan.state === "draft");
  if (selected) {
    lines.push(`Working plan summary: ${excerpt(selected.content.summary, 600)}`);
    if (selected.content.constraints) lines.push(`Constraints${Buffer.byteLength(selected.content.constraints) > 900 ? " excerpt" : ""}: ${excerpt(selected.content.constraints, 900)}`);
    if (selected.content.acceptance) lines.push(`Success criteria: ${excerpt(selected.content.acceptance, 600)}`);
    for (const phase of selected.phases.filter((phase) => ["in_progress", "blocked"].includes(phase.state))) {
      lines.push(`Phase ${phase.id.slice(0, 8)} acceptance: ${excerpt(phase.acceptance, 400)}`);
      if (phase.note) lines.push(`Phase note: ${excerpt(phase.note, 300)}`);
    }
  }
  return lines.join("\n");
}

export function formatGoalPlan(plan: GoalPlan): string {
  const lines = [`# ${plan.content.title}`, `Plan: ${plan.id} | revision: ${plan.revision} | state: ${plan.state}`];
  if (plan.approval) lines.push(`Approval source: ${plan.approval.sessionId}/${plan.approval.entryId} (revision ${plan.approval.revision})`);
  if (plan.note) lines.push(`Status note: ${plan.note}`);
  for (const [key, value] of Object.entries(plan.content)) {
    if (key !== "title" && value) lines.push(`\n## ${key}\n${value}`);
  }
  lines.push("\n## Phases");
  for (const phase of plan.phases) {
    lines.push(`${phase.position + 1}. [${phase.state}] ${phase.title} (${phase.id})`, `   Acceptance: ${phase.acceptance}`);
    if (phase.dependencies.length) lines.push(`   Depends on: ${phase.dependencies.join(", ")}`);
    if (phase.note) lines.push(`   Note: ${phase.note}`);
  }
  return lines.join("\n");
}

const ContentSchema = Type.Object({
  title: Type.Optional(Type.String()), summary: Type.Optional(Type.String()),
  scope: Type.Optional(Type.String()), approach: Type.Optional(Type.String()),
  constraints: Type.Optional(Type.String({ description: "Optional confirmed, goal-specific requirements or exclusions from the user or authoritative project instructions. Do not invent a list of permissions or prohibitions; leave empty if none." })),
  acceptance: Type.Optional(Type.String()),
  risks: Type.Optional(Type.String({ description: "Unconfirmed assumptions, open questions, and potential problems belong here, not in constraints; they are not automatic blockers." })),
  details: Type.Optional(Type.String()),
});
const PhaseSchema = Type.Object({
  title: Type.Optional(Type.String()), acceptance: Type.Optional(Type.String()),
  dependencies: Type.Optional(Type.Array(Type.String(), { maxItems: MAX_PHASES })),
  state: Type.Optional(StringEnum(PHASE_STATES)), note: Type.Optional(Type.String()),
});
const OperationSchema = Type.Object({
  action: StringEnum(["update", "add_phase", "update_phase", "set_state"] as const),
  content: Type.Optional(ContentSchema),
  phase: Type.Optional(Type.String()),
  phaseData: Type.Optional(PhaseSchema),
  state: Type.Optional(StringEnum(PLAN_STATES)),
  approvalEntryId: Type.Optional(Type.String({ description: "User approval on this branch, or 'latest'; required for activation." })),
}, { additionalProperties: false });

function planChange(input: Static<typeof OperationSchema>, ctx: ExtensionContext, source: PlanSource): PlanChange {
  if (input.action === "set_state") {
    if (!input.state) throw new Error("set_state requires state");
    let approval: PlanSource | undefined;
    if (input.state === "active") {
      const branch = ctx.sessionManager.getBranch();
      const entry = input.approvalEntryId === "latest"
        ? [...branch].reverse().find((entry) => entry.type === "message" && entry.message.role === "user")
        : branch.find((entry) => entry.id === input.approvalEntryId);
      if (!entry || entry.type !== "message" || entry.message.role !== "user") throw new Error("Approval must reference a user message on this session branch");
      approval = { sessionId: source.sessionId, entryId: entry.id };
    }
    return { action: "set_state", state: input.state, approval };
  }
  if (input.action === "update") return { action: "update", content: input.content ?? {} };
  if (input.action === "add_phase") {
    if (input.phaseData?.state !== undefined || input.phaseData?.note !== undefined) throw new Error("New phases start pending; update their status explicitly afterward");
    return { action: "add_phase", phaseData: {
      title: input.phaseData?.title ?? "", acceptance: input.phaseData?.acceptance ?? "", dependencies: input.phaseData?.dependencies,
    } };
  }
  if (input.action === "update_phase") return { action: "update_phase", phase: input.phase ?? "", phaseData: input.phaseData ?? {} };
  throw new Error("Unsupported plan mutation");
}

function batchChange(input: Static<typeof OperationSchema>, ctx: ExtensionContext, source: PlanSource): PlanChange {
  const fields = {
    update: ["content"], add_phase: ["phaseData"], update_phase: ["phase", "phaseData"], set_state: ["state", "approvalEntryId"],
  } as const;
  const allowed: readonly string[] | undefined = fields[input?.action];
  if (!allowed || Object.keys(input).some((key) => key !== "action" && !allowed.includes(key))) {
    throw new Error("Batch operations accept only fields for their mutation; no nested batches or cross-plan operations");
  }
  return planChange(input, ctx, source);
}

const PlanParams = Type.Object({
  action: StringEnum(["list", "show", "create", "update", "add_phase", "update_phase", "set_state", "revisions", "batch"] as const),
  operations: Type.Optional(Type.Array(OperationSchema, { minItems: 1, maxItems: MAX_OPERATIONS, description: "For batch: ordered single-plan mutations, all committed as one revision or none. Use top-level plan/expectedRevision/reason only; activation approval belongs on its operation. Newly added phases can be referenced by number in later operations." })),
  plan: Type.Optional(Type.String({ description: "Plan ID or unique prefix; defaults to the active or sole plan." })),
  expectedRevision: Type.Optional(Type.Integer({ minimum: 1, description: "Required for mutations of an existing plan." })),
  content: Type.Optional(ContentSchema),
  phases: Type.Optional(Type.Array(Type.Object({
    title: Type.String(), acceptance: Type.String(),
    dependencies: Type.Optional(Type.Array(Type.String(), { maxItems: MAX_PHASES })),
  }), { maxItems: MAX_PHASES, description: "Initial pending phases; dependencies may use 1-based phase numbers." })),
  phase: Type.Optional(Type.String({ description: "Phase number or ID for update_phase." })),
  phaseData: Type.Optional(PhaseSchema),
  state: Type.Optional(StringEnum(PLAN_STATES)),
  approvalEntryId: Type.Optional(Type.String({ description: "User-message entry ID documenting approval, or 'latest' for the latest user message on this branch. Required to activate; use only for actual approval." })),
  reason: Type.Optional(Type.String({ description: "Concise user-visible reason/evidence for a revision, completion, or deferral." })),
  revision: Type.Optional(Type.Integer({ minimum: 1, description: "Specific retained snapshot to read with revisions; omit to list revision metadata." })),
});

export function registerGoalPlans(pi: ExtensionAPI, resolveGoal: (ctx: ExtensionContext) => GoalRecord | null, afterMutation: (goal: GoalRecord) => Promise<string>): void {
  pi.registerTool({
    name: "goal_plan", label: "Goal plan",
    description: "Optional SQLite-backed plans for work that warrants durable phases, constraints, or acceptance criteria; small tasks can skip a plan. Create drafts; activate only with a source reference to actual user approval. Existing-plan mutations require expectedRevision. Phase/task completion never auto-completes the plan. Mutations return compact change receipts; show reads the full plan. Use batch for 1–20 related single-plan mutations: one revision check, transaction, snapshot and receipt; any failure rolls back all operations.",
    promptSnippet: "Optional durable plans for complex work",
    promptGuidelines: [
      "Skip goal_plan for small tasks that do not need a durable plan. For relevant work, read an existing plan's full details once per revision when the brief omits needed details. Reuse that result while it remains in context; call show again only after its revision changes or the result is lost to compaction/context limits. Never repeat show for the same unchanged plan without a reason.",
      "Keep constraints optional and limited to confirmed, goal-relevant requirements or exclusions from the user or authoritative project instructions. Do not invent exhaustive permission lists or treat inferred preferences as prohibitions. Record unconfirmed assumptions and open questions as risks or details, not constraints; proceed with ordinary in-scope work unless a real dependency prevents progress.",
      "Stay within the agreed goal; ask before major scope expansions or unrelated tasks. Existing approval gates for publishing, destructive actions, spending, and external experiments remain separate from the plan's constraints field.",
      "Use goal_plan batch for related single-plan updates instead of repeated calls. Operations run in order with normal guards; complete or pause a phase before starting its successor. Any error leaves the entire batch uncommitted.",
      "Use goal_plan revisions with concise visible outcomes only; never save private reasoning, credentials, prompts, commands, or raw tool output. Draft storage is not user approval.",
      "goal_plan scope edits return active plans to draft; reactivation requires actual approval. Record deferral reasons instead of dropping unfinished scope. Publishing/destructive operations retain their separate permission gates.",
    ],
    parameters: PlanParams,
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (params.action === "batch" && [params.content, params.phases, params.phase, params.phaseData, params.state, params.approvalEntryId, params.revision].some((value) => value !== undefined)) {
        throw new Error("Put mutation fields inside batch operations; use top-level plan, expectedRevision and reason only");
      }
      if (params.action !== "batch" && params.operations !== undefined) throw new Error("operations requires action batch");
      const goal = resolveGoal(ctx);
      if (!goal) throw new Error("No goal attached. Use /goal first.");
      const plans = readGoalPlans(goal.id);
      if (params.action === "list") return { content: [{ type: "text", text: formatPlanBrief(plans) || "No durable plans yet." }], details: {} };
      if (params.action === "revisions") {
        const plan = resolvePlan(plans, params.plan);
        const db = openWorkflowDatabase();
        try {
          if (params.revision) {
            const row = db.prepare("SELECT snapshot_json FROM goal_plan_revisions WHERE plan_id = ? AND revision = ?").get(plan.id, params.revision) as Row | undefined;
            if (!row) throw new Error("Revision not retained (only the latest 20 snapshots are stored)");
            return { content: [{ type: "text", text: formatGoalPlan(JSON.parse(String(row.snapshot_json))) }], details: {} };
          }
          const rows = db.prepare("SELECT revision, source_json, reason, created_at FROM goal_plan_revisions WHERE plan_id = ? ORDER BY revision DESC").all(plan.id);
          return { content: [{ type: "text", text: JSON.stringify(rows, null, 2) }], details: {} };
        } finally { db.close(); }
      }
      if (params.action === "show") {
        return { content: [{ type: "text", text: formatGoalPlan(resolvePlan(plans, params.plan)) }], details: {} };
      }
      const source = { sessionId: ctx.sessionManager.getSessionId(), entryId: ctx.sessionManager.getLeafId() ?? "" };
      const before = params.action === "create" ? undefined : resolvePlan(plans, params.plan);
      let plan: GoalPlan;
      if (params.action === "create") {
        plan = createGoalPlan(goal.id, params.content ?? {}, (params.phases ?? []).map((phase) => ({
          title: phase.title ?? "", acceptance: phase.acceptance ?? "", dependencies: phase.dependencies,
        })), source);
      } else {
        const changes = params.action === "batch"
          ? (params.operations ?? []).map((operation) => batchChange(operation, ctx, source))
          : [planChange({ ...params, action: params.action }, ctx, source)];
        plan = changeGoalPlanBatch(goal.id, params.plan, params.expectedRevision ?? NaN, changes, source, params.reason ?? "");
      }
      let warning: string;
      try { warning = await afterMutation(goal); }
      catch { warning = "Plan projection refresh failed; inspect the saved plan before any further mutation."; }
      return {
        content: [{ type: "text", text: `${planReceipt(params.action, before, plan, params.reason)}${projectionWarning(warning)}` }],
        details: { planId: plan.id, revision: plan.revision, state: plan.state, committed: true,
          ...(params.action === "batch" ? { operationCount: params.operations!.length } : {}) },
      };
    },
  });
}
