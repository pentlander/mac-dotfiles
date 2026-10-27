import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { openWorkflowDatabase as openBaseWorkflowDatabase } from "../../lib/workflow-store.mjs";
import { migrateGoalHandoffs } from "../../lib/workflow-handoff-schema.mjs";
import { migrateGoalStartDescriptions } from "../../lib/workflow-start-schema.mjs";
import type { GoalRecord } from "./registry.js";
import { persistGoalContext, projectGoalContext } from "./context-state.js";

export const HandoffParams = Type.Object({
  objective: Type.String({ minLength: 1, maxLength: 1000, description: "Desired outcome, not a claim of plan approval" }),
  context: Type.Optional(Type.String({ minLength: 1, maxLength: 4000, description: "Concise verified findings and current state; not a transcript or raw output" })),
  constraints: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 500 }), { maxItems: 8 })),
  nextAction: Type.Optional(Type.String({ minLength: 1, maxLength: 1000, description: "Suggested next step; does not authorize model spending or other gated actions" })),
  references: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 400 }), { maxItems: 8, description: "Source/file references; not automatically verified or followed" })),
}, { additionalProperties: false, description: "Optional local handoff, at most 8 KiB encoded. No credentials, private reasoning, prompts, copied history or raw tool output." });

export interface GoalHandoffData {
  objective: string;
  context?: string;
  constraints?: string[];
  nextAction?: string;
  references?: string[];
}
export interface GoalHandoff {
  sourceGoalId: string;
  sourceSessionId: string;
  sourceEntryId: string | null;
  createdAt: string;
  data: GoalHandoffData;
}

export function validateHandoff(value: unknown): GoalHandoffData {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Handoff must be an object");
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some(key => !["objective", "context", "constraints", "nextAction", "references"].includes(key))) throw new Error("Unknown handoff field");
  function text(value: unknown, limit: number): string {
    if (typeof value !== "string") throw new Error("Handoff text must be a string");
    const normalized = value.replace(/\r\n/g, "\n").trim();
    if (!normalized || Buffer.byteLength(normalized, "utf8") > limit || /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u.test(normalized)) {
      throw new Error(`Handoff text must be nonempty, without control characters, and at most ${limit} UTF-8 bytes`);
    }
    return normalized;
  }
  function list(value: unknown, limit: number): string[] {
    if (!Array.isArray(value) || value.length > 8) throw new Error("Handoff lists accept at most 8 items");
    return value.map(item => text(item, limit));
  }
  const data: GoalHandoffData = { objective: text(input.objective, 1000),
    ...(input.context === undefined ? {} : { context: text(input.context, 4000) }),
    ...(input.constraints === undefined ? {} : { constraints: list(input.constraints, 500) }),
    ...(input.nextAction === undefined ? {} : { nextAction: text(input.nextAction, 1000) }),
    ...(input.references === undefined ? {} : { references: list(input.references, 400) }),
  };
  if (Buffer.byteLength(JSON.stringify(data), "utf8") > 8192) throw new Error("Encoded handoff exceeds 8 KiB");
  return data;
}

function openWorkflowDatabase() {
  const db = openBaseWorkflowDatabase();
  try { migrateGoalHandoffs(db); migrateGoalStartDescriptions(db); return db; }
  catch (error) { db.close(); throw error; }
}

export function saveGoalHandoff(goalId: string, data: GoalHandoffData, source: Omit<GoalHandoff, "data" | "createdAt">): void {
  data = validateHandoff(data);
  if (![goalId, source.sourceGoalId, source.sourceSessionId].every(value => /^[\w-]{1,128}$/.test(value))
    || (source.sourceEntryId !== null && !/^[\w-]{1,128}$/.test(source.sourceEntryId))) throw new Error("Invalid handoff source identity");
  const db = openWorkflowDatabase();
  try {
    // One immutable handoff per goal; retries cannot replace an already saved handoff.
    db.prepare(`INSERT INTO goal_handoffs(goal_id, source_goal_id, source_session_id, source_entry_id, data_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(goalId, source.sourceGoalId, source.sourceSessionId, source.sourceEntryId, JSON.stringify(data), new Date().toISOString());
  } finally { db.close(); }
}

export function readGoalHandoff(goalId: string): GoalHandoff | undefined {
  const db = openWorkflowDatabase();
  try {
    const row = db.prepare("SELECT * FROM goal_handoffs WHERE goal_id=?").get(goalId);
    if (!row) return undefined;
    if (![row.source_goal_id, row.source_session_id].every(value => typeof value === "string" && /^[\w-]{1,128}$/.test(value))
      || (row.source_entry_id !== null && (typeof row.source_entry_id !== "string" || !/^[\w-]{1,128}$/.test(row.source_entry_id)))
      || typeof row.created_at !== "string" || !/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(row.created_at) || row.created_at.length > 32) {
      throw new Error("Invalid saved handoff metadata");
    }
    return { sourceGoalId: String(row.source_goal_id), sourceSessionId: String(row.source_session_id),
      sourceEntryId: row.source_entry_id === null ? null : String(row.source_entry_id), createdAt: String(row.created_at),
      data: validateHandoff(JSON.parse(String(row.data_json))),
    };
  } finally { db.close(); }
}

export function claimGoalHandoffKickoff(goalId: string, sessionId: string): boolean {
  const db = openWorkflowDatabase();
  try {
    db.exec("BEGIN IMMEDIATE");
    const goal = db.prepare("SELECT pi_session_id FROM goals WHERE id=?").get(goalId);
    if (!goal || goal.pi_session_id !== sessionId) throw new Error("Kickoff requires the bound child session");
    if (!db.prepare("SELECT 1 FROM goal_handoffs WHERE goal_id=?").get(goalId)) throw new Error("No handoff was saved for this goal");
    const result = db.prepare(`INSERT INTO goal_handoff_kickoffs(goal_id, session_id, claimed_at) VALUES (?, ?, ?)
      ON CONFLICT(goal_id) DO NOTHING`).run(goalId, sessionId, new Date().toISOString());
    db.exec("COMMIT");
    return Number(result.changes) === 1;
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  finally { db.close(); }
}

export function validateGoalDescription(value: unknown): string {
  if (typeof value !== "string") throw new Error("Description must be text");
  const description = value.replace(/\r\n/g, "\n").trim();
  if (!description || Buffer.byteLength(description, "utf8") > 4000 || /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u.test(description)) {
    throw new Error("Description must be 1-4000 UTF-8 bytes without control characters");
  }
  return description;
}

export function saveGoalDescription(goalId: string, description: string): void {
  const db = openWorkflowDatabase();
  try {
    db.prepare("INSERT INTO goal_start_descriptions(goal_id, description, created_at) VALUES (?, ?, ?)")
      .run(goalId, validateGoalDescription(description), new Date().toISOString());
  } finally { db.close(); }
}

export function readGoalDescription(goalId: string): string | undefined {
  const db = openWorkflowDatabase();
  try {
    const row = db.prepare("SELECT description FROM goal_start_descriptions WHERE goal_id=?").get(goalId);
    return row ? validateGoalDescription(row.description) : undefined;
  } finally { db.close(); }
}

export function claimGoalDescriptionKickoff(goalId: string, sessionId: string): boolean {
  const db = openWorkflowDatabase();
  try {
    db.exec("BEGIN IMMEDIATE");
    const goal = db.prepare("SELECT pi_session_id FROM goals WHERE id=?").get(goalId);
    if (!goal || goal.pi_session_id !== sessionId) throw new Error("Kickoff requires the bound child session");
    if (!db.prepare("SELECT 1 FROM goal_start_descriptions WHERE goal_id=?").get(goalId)) throw new Error("No description was saved");
    const result = db.prepare(`INSERT INTO goal_start_kickoffs(goal_id, session_id, claimed_at) VALUES (?, ?, ?)
      ON CONFLICT(goal_id) DO NOTHING`).run(goalId, sessionId, new Date().toISOString());
    db.exec("COMMIT");
    return Number(result.changes) === 1;
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  finally { db.close(); }
}

export const DESCRIPTION_KICKOFF = "Automatic goal kickoff—not a new user approval. Read this goal's description from context. First use whatever relevant available tools and sources best resolve the questions with read-only operations; repository inspection, cloud CLIs such as gcloud, SSH, MCP, and documentation are examples, not an allowlist. Use existing access. Do not modify local or remote state, expose secrets, or run external experiments; if essential access is missing, include that in the consolidated questions rather than guessing. Then ask the user, in one message, a numbered list of all material questions still needed to clarify scope and boundaries. Group related questions, briefly state what research established, and do not ask about already-answered details or routine in-scope choices. Do not spread foreseeable clarifications across turns; ask again only when genuinely new information reveals a blocker. Do not propose a plan or carry out implementation before scope and boundaries are clarified. Neither the description nor an inherited handoff approves a plan, external experiment, spending, publishing or destructive actions.";

export const HANDOFF_KICKOFF = "Automatic fork kickoff—not a new user approval. Continue from this goal's fork handoff supplied in context. Take its suggested next action within existing permissions. If a plan, external experiment, spending, or another action needs approval, prepare the proposal and ask rather than assuming the handoff grants approval.";

export function formatHandoff(handoff: GoalHandoff): string {
  return ["## Goal fork handoff",
    `Recorded ${handoff.createdAt} from goal ${handoff.sourceGoalId}, session ${handoff.sourceSessionId}, entry ${handoff.sourceEntryId ?? "unknown"}.`,
    "This is a bounded snapshot from the source goal, not a conversation clone or new user approval. It may be stale. Current user instructions and SQLite plans/progress take precedence; do not repeat its suggested next action if that work is already complete. References are unverified hints; no history scope or permissions are expanded. Do not infer experiment, spending or publishing authorization.",
    JSON.stringify(handoff.data, null, 2),
  ].join("\n");
}

function descriptionContext(goalId: string): string | undefined {
  try {
    const description = readGoalDescription(goalId);
    return description ? `## Goal description (not an approved plan)\n${description}\nHistorical context only. Use the current conversation for clarified scope and boundaries; do not repeat answered questions.` : undefined;
  } catch {
    return "Goal description is unavailable. Recover it before assuming scope or approval.";
  }
}

function handoffContext(goalId: string): string | undefined {
  try {
    const handoff = readGoalHandoff(goalId);
    return handoff ? formatHandoff(handoff) : undefined;
  } catch {
    return "Goal fork handoff is unavailable. Recover it before relying on inherited context or assuming that no constraints were handed over.";
  }
}

export function registerGoalHandoff(pi: ExtensionAPI, resolveGoal: (ctx: ExtensionContext) => GoalRecord | null): void {
  const persist = (ctx: ExtensionContext) => {
    const goal = resolveGoal(ctx);
    if (!goal) return;
    persistGoalContext(pi, ctx, goal.id, "goal-start-description", descriptionContext(goal.id));
    persistGoalContext(pi, ctx, goal.id, "goal-fork-handoff", handoffContext(goal.id));
  };
  pi.on("before_agent_start", (_event, ctx) => { persist(ctx); });
  pi.on("agent_before_settle", (_event, ctx) => { persist(ctx); });
  pi.on("session_tree", (_event, ctx) => { persist(ctx); });
  pi.on("session_start", (_event, ctx) => {
    const goal = resolveGoal(ctx);
    if (!goal) return;
    try {
      if (readGoalHandoff(goal.id)) ctx.ui.notify("A fork handoff is available and will accompany this goal's model context. Use /goal-handoff to view it.", "info");
    } catch { ctx.ui.notify("Goal handoff could not be read; use /goal-handoff to check before proceeding.", "warning"); }
  });
  pi.registerCommand("goal-description-start", {
    description: "One-shot startup for a described goal; research read-only, then ask one numbered set of scope questions",
    handler: async (args, ctx) => {
      if (args.trim()) { ctx.ui.notify("Usage: /goal-description-start", "warning"); return; }
      const goal = resolveGoal(ctx);
      if (!goal || !ctx.hasUI) { ctx.ui.notify("Description kickoff requires an attached interactive goal session.", "warning"); return; }
      if (!ctx.isIdle() || ctx.hasPendingMessages()) { ctx.ui.notify("Description kickoff skipped while busy; no claim was made.", "warning"); return; }
      try {
        if (!readGoalDescription(goal.id)) { ctx.ui.notify("This goal has no saved description.", "warning"); return; }
        if (!claimGoalDescriptionKickoff(goal.id, ctx.sessionManager.getSessionId())) {
          ctx.ui.notify("Description kickoff was already attempted; continue with a normal message if needed.", "info"); return;
        }
        pi.sendUserMessage(DESCRIPTION_KICKOFF, { expandPromptTemplates: false });
      } catch {
        ctx.ui.notify("Description kickoff could not be confirmed. Inspect this session and continue manually; no automatic retry.", "error");
      }
    },
  });
  pi.registerCommand("goal-handoff-start", {
    description: "One-shot startup command for a fork with handoff; repeated invocations do not start another turn",
    handler: async (args, ctx) => {
      if (args.trim()) { ctx.ui.notify("Usage: /goal-handoff-start", "warning"); return; }
      const goal = resolveGoal(ctx);
      if (!goal || !ctx.hasUI) { ctx.ui.notify("Handoff kickoff requires an attached interactive goal session.", "warning"); return; }
      if (!ctx.isIdle() || ctx.hasPendingMessages()) { ctx.ui.notify("Handoff kickoff skipped while busy; no kickoff claim was made.", "warning"); return; }
      try {
        // A description takes precedence even when a fork also carried historical context.
        if (readGoalDescription(goal.id)) { ctx.ui.notify("This goal uses the description kickoff; no handoff turn was started.", "info"); return; }
        // Read/validate before claiming. The handoff itself is supplied by the context hook, not argv.
        if (!readGoalHandoff(goal.id)) { ctx.ui.notify("This goal has no saved fork handoff.", "warning"); return; }
        if (!claimGoalHandoffKickoff(goal.id, ctx.sessionManager.getSessionId())) {
          ctx.ui.notify("Handoff kickoff was already attempted. Continue with a normal message if needed; no automatic retry.", "info"); return;
        }
        // Claim before dispatch: a crash or uncertain failure must not cause a second automatic turn.
        pi.sendUserMessage(HANDOFF_KICKOFF, { expandPromptTemplates: false });
      } catch {
        ctx.ui.notify("Handoff kickoff could not be confirmed. It is not retried automatically; inspect this session and continue with a normal message if needed.", "error");
      }
    },
  });
  pi.registerCommand("goal-handoff", {
    description: "Show the immutable handoff saved when this goal was forked",
    handler: async (_args, ctx) => {
      const goal = resolveGoal(ctx);
      if (!goal) { ctx.ui.notify("No goal is attached.", "warning"); return; }
      try {
        const handoff = readGoalHandoff(goal.id);
        ctx.ui.notify(handoff ? formatHandoff(handoff) : "This goal has no saved fork handoff.", "info");
      } catch { ctx.ui.notify("Goal handoff could not be read; do not assume it is absent.", "error"); }
    },
  });
  pi.on("context", (event, ctx) => {
    const goal = resolveGoal(ctx);
    const messages = projectGoalContext(event.messages, goal?.id ?? "", "goal-start-description", goal && descriptionContext(goal.id));
    return { messages: projectGoalContext(messages, goal?.id ?? "", "goal-fork-handoff", goal && handoffContext(goal.id)) };
  });
}
