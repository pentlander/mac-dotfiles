import type { GoalPlan, PlanContent, PlanPhase } from "./plans.js";
import type { GoalProgress, GoalTask, ProgressSummaryUpdate } from "./progress.js";

const SUMMARY_KEYS: (keyof ProgressSummaryUpdate)[] = ["objective", "currentStep", "nextAction", "blocker"];
const MARK = { pending: " ", in_progress: ">", completed: "x" };

function taskLine(task: GoalTask): string {
  return `[${MARK[task.state]}] ${task.text} (id ${task.id}; #${task.position + 1}; origin ${task.origin}; phase ${task.phaseId ?? "unassigned"}${task.planId ? `; plan ${task.planId}` : ""})`;
}

/** Mutation responses retain outcomes, not a second full copy of the ledger. */
export function progressReceipt(action: string, before: GoalProgress, after: GoalProgress): string {
  const lines = [`Saved goal_progress ${action} for ${after.goalId}. Tasks: ${after.tasks.length}; completed: ${after.tasks.filter((t) => t.state === "completed").length}.`];
  for (const key of SUMMARY_KEYS) {
    if (before[key] !== after[key]) lines.push(`${key}: ${after[key] ?? "(cleared)"}`);
  }
  const previous = new Map(before.tasks.map((task) => [task.id, task]));
  const current = new Set(after.tasks.map((task) => task.id));
  for (const task of after.tasks) {
    const old = previous.get(task.id);
    if (!old || old.text !== task.text || old.state !== task.state || old.phaseId !== task.phaseId) {
      lines.push(`${old ? "Updated" : "Added"} ${taskLine(task)}`);
    }
  }
  for (const task of before.tasks) {
    if (!current.has(task.id)) lines.push(`Removed ${taskLine(task)}`);
  }
  if (before.tasks.some((task) => current.has(task.id) && task.position !== after.tasks.find((item) => item.id === task.id)!.position)) {
    lines.push("Remaining task numbers were renumbered; stable IDs are unchanged.");
  }
  const oldDecisions = new Set(before.decisions.map((decision) => decision.id));
  const newDecisions = new Set(after.decisions.map((decision) => decision.id));
  for (const decision of after.decisions) {
    if (!oldDecisions.has(decision.id)) lines.push(`Decision ${decision.id}: ${decision.text}`);
  }
  for (const decision of before.decisions) {
    if (!newDecisions.has(decision.id)) lines.push(`Decision removed by retention ${decision.id}: ${decision.text}`);
  }
  if (lines.length === 1) lines.push("No value changes.");
  return lines.join("\n");
}

function phaseLine(phase: PlanPhase): string {
  return `Phase ${phase.position + 1}: ${phase.id} [${phase.state}] ${phase.title}`;
}

export function planReceipt(action: string, before: GoalPlan | undefined, after: GoalPlan, reason?: string): string {
  const lines = [`Saved goal_plan ${action}: ${after.id} | revision ${after.revision} | ${after.state} | ${after.phases.length} phases.`];
  if (!before || before.content.title !== after.content.title) lines.push(`Title: ${after.content.title}`);
  // Echo changed values, including permissions wherever written. Creating/replacing a whole
  // plan is intentionally larger than a routine status mutation; no value is blindly sliced.
  for (const key of Object.keys(after.content) as (keyof PlanContent)[]) {
    if (key === "title" || before?.content[key] === after.content[key] || (!before && !after.content[key])) continue;
    lines.push(`${key}: ${after.content[key] || "(cleared)"}`);
  }
  if (after.approval && JSON.stringify(before?.approval) !== JSON.stringify(after.approval)) {
    lines.push(`Approval source: ${after.approval.sessionId}/${after.approval.entryId} (revision ${after.approval.revision}). Separate operation permissions still apply.`);
  } else if (before?.approval && !after.approval) {
    lines.push("Approval cleared; activation requires actual user approval again.");
  }
  for (const phase of after.phases) {
    const old = before?.phases.find((item) => item.id === phase.id);
    if (old && JSON.stringify(old) === JSON.stringify(phase)) continue;
    lines.push(phaseLine(phase));
    if (!old || old.acceptance !== phase.acceptance) lines.push(`  Acceptance: ${phase.acceptance}`);
    if (!old || JSON.stringify(old.dependencies) !== JSON.stringify(phase.dependencies)) lines.push(`  Dependencies: ${phase.dependencies.join(", ") || "none"}`);
    if ((!old && phase.note) || (old && old.note !== phase.note)) lines.push(`  Note: ${phase.note || "(cleared)"}`);
  }
  if (reason?.trim()) lines.push(`Reason: ${reason.trim()}`);
  if (before?.state !== after.state && after.state === "draft") lines.push("Draft storage does not authorize implementation.");
  return lines.join("\n");
}

export function projectionWarning(warning: string): string {
  return warning ? `\nDatabase change committed; do not repeat the mutation to retry projection.\n${warning.trim()}` : "";
}
