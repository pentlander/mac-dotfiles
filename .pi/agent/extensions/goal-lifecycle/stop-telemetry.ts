import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { createHash, randomUUID } from "node:crypto";
import { appendGoalStopEvent, existingGoalStopCollector, listGoalStopEvents, STOP_CATEGORIES, STOP_REASONS, summarizeGoalStops } from "../../lib/goal-stop-store.mjs";
import type { GoalRecord } from "./registry.js";

type StopReason = Extract<keyof typeof STOP_CATEGORIES, string>;
const REASONS = [...STOP_REASONS] as StopReason[];
const sourceId = (ctx: ExtensionContext) => ctx.sessionManager.getLeafId() || null;
const eventId = (goalId: string, sessionId: string, entryId: string | null, type: string) =>
  createHash("sha256").update(JSON.stringify([goalId, sessionId, entryId, type])).digest("hex");

export function recordGoalStop(goal: GoalRecord, ctx: ExtensionContext, reason: StopReason, id?: string): void {
  const sessionId = ctx.sessionManager.getSessionId();
  if (!sessionId) throw new Error("Cannot record stop without a session ID");
  const entryId = sourceId(ctx);
  appendGoalStopEvent({ id: id ? createHash("sha256").update(id).digest("hex")
    : entryId ? eventId(goal.id, sessionId, entryId, "execution_stop") : createHash("sha256").update(randomUUID()).digest("hex"), goalId: goal.id,
    sessionId, entryId, occurredAt: new Date().toISOString(), eventType: "execution_stop", reason });
}

export function registerGoalStopTelemetry(pi: ExtensionAPI, currentGoal: (ctx: ExtensionContext) => GoalRecord | null): void {
  let pending: { goalId: string; sessionId: string; reason: StopReason } | null = null;
  let outcome: "completed" | "aborted" | "error" = "completed";
  const persistTurn = (ctx: ExtensionContext, entryId: string | null, turnStatus: string) => {
    const goal = currentGoal(ctx);
    if (!goal) return;
    const sessionId = ctx.sessionManager.getSessionId();
    if (!sessionId) return;
    appendGoalStopEvent({ id: entryId ? eventId(goal.id, sessionId, entryId, "turn_end")
      : createHash("sha256").update(randomUUID()).digest("hex"),
      goalId: goal.id, sessionId, entryId, occurredAt: new Date().toISOString(), eventType: "turn_end", turnStatus });
  };

  // The installed collector already records stops. Never advertise a competing declaration tool.
  if (!existingGoalStopCollector()) pi.registerTool({
    name: "goal_stop",
    label: "Declare goal stop reason",
    description: "Declare why this goal's current agent run is stopping. Call near the end of a run when work is complete, blocked, or paused. A declared reason is recorded only when the run settles; undeclared stops are recorded as unknown. Do not claim acceptance without a completed goal.",
    promptSnippet: "Classify why the goal run stopped",
    promptGuidelines: [
      "Before ending work on an attached goal, use goal_stop to declare the primary reason. A task or phase being done is not plan_complete or accepted.",
      "Use unknown when the cause is unclear. Do not infer user permission or goal acceptance from silence.",
    ],
    parameters: Type.Object({ reason: StringEnum(REASONS) }),
    async execute(_id, params, _signal, _update, ctx) {
      const goal = currentGoal(ctx);
      if (!goal) throw new Error("No goal attached");
      if (existingGoalStopCollector()) throw new Error("The existing goal telemetry collector owns stop reasons; this tool will not create duplicate events");
      if (!STOP_REASONS.includes(params.reason)) throw new Error("Unknown stop reason");
      if (params.reason === "accepted" && goal.status !== "done") throw new Error("Acceptance requires a completed goal");
      if (params.reason === "plan_complete") {
        // A completed task or phase alone does not authorize completion claims.
        const { openWorkflowDatabase } = await import("../../lib/workflow-store.mjs");
        const db = openWorkflowDatabase();
        try {
          const completed = db.prepare("SELECT 1 FROM goal_plans WHERE goal_id=? AND state='completed' LIMIT 1").get(goal.id);
          const unfinished = db.prepare("SELECT 1 FROM goal_plans WHERE goal_id=? AND state IN ('active','draft') LIMIT 1").get(goal.id);
          if (!completed || unfinished) throw new Error("Plan completion requires a completed plan and no active or draft plans");
        } finally { db.close(); }
      }
      pending = { goalId: goal.id, sessionId: ctx.sessionManager.getSessionId(), reason: params.reason };
      return { content: [{ type: "text", text: `Stop reason ${params.reason} will be recorded when this run settles.` }], details: undefined };
    },
  });

  pi.registerTool({
    name: "goal_stop_log",
    label: "Query goal stop telemetry",
    description: "Query local stop telemetry across goals or for one goal. Lists bounded structured event references only, not conversation content. Use a goal-linked history lookup in the authorized goal session to inspect sources.",
    parameters: Type.Object({
      action: StringEnum(["list", "summary"] as const),
      goalId: Type.Optional(Type.String({ description: "Exact goal ID; omit for all goals" })),
      before: Type.Optional(Type.Integer({ minimum: 1, description: "Cursor from a previous list page" })),
    }),
    async execute(_id, params) {
      const result = params.action === "summary" ? summarizeGoalStops(params.goalId) : listGoalStopEvents({ goalId: params.goalId, before: params.before, limit: 50 });
      return { content: [{ type: "text", text: JSON.stringify(result) }], details: undefined };
    },
  });

  pi.on("session_start", () => { pending = null; outcome = "completed"; });
  pi.on("turn_end", (event, ctx) => {
    const reason = pending?.sessionId === ctx.sessionManager.getSessionId() && pending.goalId === currentGoal(ctx)?.id ? pending.reason : null;
    const status = event.outcome === "aborted" || reason === "user_cancelled" ? "aborted" : event.outcome === "error" ? "error"
      : reason === "ready_for_review" ? "review_ready"
        : reason === "user_pause" || reason === "superseded" ? "paused"
          : reason && ["permission_required", "clarification_required", "user_review_required", "external_dependency", "authentication_required", "blocked_investigation", "validation_failed", "tool_or_environment_failure", "resource_limit"].includes(reason) ? "blocked" : "normal";
    persistTurn(ctx, event.messageEntryId || null, status);
  });
  pi.on("agent_before_settle", (event) => { outcome = event.outcome; });
  pi.on("agent_settled", (_event, ctx) => {
    const goal = currentGoal(ctx);
    if (!goal) { pending = null; return; }
    const sessionId = ctx.sessionManager.getSessionId();
    const reason = outcome === "completed" && pending?.sessionId === sessionId && pending.goalId === goal.id ? pending.reason
      : goal.status === "done" ? "accepted" : "unknown";
    try { recordGoalStop(goal, ctx, reason); }
    finally { pending = null; outcome = "completed"; }
  });
  pi.on("session_shutdown", () => { pending = null; });
}
