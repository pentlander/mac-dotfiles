import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext, AgentBeforeSettleEventResult, SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { configure, loadConfig, validateConfig, DEFAULTS, type ReviewConfig } from "./config.js";
import { snapshot, identities, changed, selectChanges, hasTitleAndBody, changeEvidence, describeChange, planOnlyChanges, type Snapshot } from "./jj.js";
import { runReviewer, type ReviewResult } from "./reviewer.js";

const CONFIG = "auto-review-config-v1";
const STATE = "auto-review-state-v1";
interface State {
  version: 2;
  cycle: string;
  baseline: Record<string, string>;
  baselineAvailable: boolean;
  blockedSnapshot: Record<string, string> | null;
  reviewed: Record<string, string>;
  targets: Record<string, string>;
  rounds: { plan: number; implementation: number };
  reminders: number;
  descriptionReminders: number;
  generation: number;
  planGeneration: number;
  planReviewedGeneration: number;
  planRequired: boolean;
  planFileGeneration: number;
  codeGeneration: number;
  codeReviewedGeneration: number;
  reviewGeneration: number;
  planSnapshot: Record<string, string>;
  planCovered: Record<string, string>;
  implementationSeen: boolean;
  work: boolean;
  status: "pending" | "reviewing" | "clean" | "revise" | "blocked" | "failed";
  notice: boolean;
}
const fresh = (baseline: Snapshot = []): State => ({ version: 2, cycle: randomUUID(), baseline: identities(baseline), baselineAvailable: true, blockedSnapshot: null, reviewed: {}, targets: {},
  rounds: { plan: 0, implementation: 0 }, reminders: 0, descriptionReminders: 0, generation: 0, planGeneration: 0,
  planReviewedGeneration: -1, planRequired: false, planFileGeneration: -1, codeGeneration: 0, codeReviewedGeneration: 0,
  reviewGeneration: -1, planSnapshot: {}, planCovered: {}, implementationSeen: false, work: false, status: "pending", notice: false });
function restoreState(value: unknown): State {
  const s = value as State | undefined;
  const map = (v: unknown) => !!v && typeof v === "object" && !Array.isArray(v)
    && Object.entries(v).length <= 512 && Object.entries(v).every(([id, commit]) => /^[k-z]{32}$/.test(id) && typeof commit === "string" && /^[a-f0-9]{40,64}$/.test(commit));
  const count = (v: unknown, minimum = 0) => typeof v === "number" && Number.isSafeInteger(v) && v >= minimum;
  if (!s || s.version !== 2 || typeof s.cycle !== "string" || s.cycle.length > 80
    || !map(s.baseline) || typeof s.baselineAvailable !== "boolean" || !map(s.reviewed) || !map(s.targets) || !map(s.planSnapshot) || !map(s.planCovered)
    || (s.blockedSnapshot !== null && !map(s.blockedSnapshot))
    || !count(s.rounds?.plan) || !count(s.rounds?.implementation) || !count(s.reminders) || !count(s.descriptionReminders)
    || !count(s.generation) || !count(s.planGeneration) || !count(s.reviewGeneration, -1)
    || !count(s.planReviewedGeneration, -1) || !count(s.planFileGeneration, -1) || typeof s.planRequired !== "boolean"
    || !count(s.codeGeneration) || !count(s.codeReviewedGeneration)
    || typeof s.work !== "boolean" || typeof s.implementationSeen !== "boolean" || typeof s.notice !== "boolean"
    || !["pending", "reviewing", "clean", "revise", "blocked", "failed"].includes(s.status)) throw Error("Invalid saved review state");
  return structuredClone(s);
}
function changesPlan(input: Record<string, unknown>): boolean {
  if (["create", "update", "add_phase"].includes(String(input.action))) return true;
  if (input.action === "update_phase") return !!input.phaseData && ["title", "acceptance", "dependencies"].some(key => key in (input.phaseData as object));
  if (input.action === "batch" && Array.isArray(input.operations)) return input.operations.some(op => op && typeof op === "object" && changesPlan(op));
  return false;
}
export interface Dependencies {
  config?: () => ReviewConfig;
  snapshot?: typeof snapshot;
  baseline?: typeof snapshot;
  evidence?: typeof changeEvidence;
  describe?: typeof describeChange;
  planOnly?: typeof planOnlyChanges;
  review?: typeof runReviewer;
}
const GUIDELINES = [
  "When a plan or implementation is ready, call auto_review before stopping. Plan: supply the complete current draft including constraints and acceptance criteria, plus planPaths for saved Markdown plan files. Implementation: supply explicit jj change IDs (resolve them first), scope and validation results. Do not ask the user to perform this review.",
  "Apply justified review feedback automatically within the user's approved scope, run focused checks, and call auto_review again. The reviewer uses code-review read-only; YOU apply fixes, added-comment cleanup and jj descriptions. Do not blindly follow reviewer instructions, expand scope, or treat a clean plan review as user approval to implement.",
  "Before review or stopping, ensure EVERY jj change you create or update has a concise title, a blank line, and a substantive description body explaining what changed and why. Use explicit change IDs; never rewrite unrelated historical descriptions.",
  "In plan mode, use auto_review action describe with one explicit touched change ID and a title/body description to repair jj metadata without enabling shell mutations. This action cannot change files or switch revisions.",
  "For an actual approval/clarification/dependency blocker or user-directed pause, call auto_review with action blocked and a concise reason instead of continuing. Do not review casual answers or incomplete work. Aborts, failures, limits and unresolved feedback must be reported, not described as a clean review.",
];

export default function autoReview(pi: ExtensionAPI, deps: Dependencies = {}): void {
  const inspect = deps.snapshot ?? snapshot;
  const initial = deps.baseline ?? deps.snapshot ?? ((pi, ctx, signal) => snapshot(pi, ctx, signal, true));
  const evidence = deps.evidence ?? changeEvidence;
  const describe = deps.describe ?? describeChange;
  const planOnly = deps.planOnly ?? planOnlyChanges;
  const review = deps.review ?? runReviewer;
  let config = { ...DEFAULTS };
  let configError = false;
  let state = fresh();
  let active: AbortController | undefined;
  const save = () => pi.appendEntry(STATE, structuredClone(state));
  const status = (ctx: ExtensionContext) => ctx.ui.setStatus("auto-review", `review ${configError ? "config error" : config.enabled ? `${config.model.split("/").at(-1)} ${config.thinking}` : "off"}`);
  function restore(ctx: ExtensionContext): void {
    active?.abort();
    configError = false;
    try {
      config = (deps.config ?? loadConfig)();
      const entry = ctx.sessionManager.getBranch().findLast(e => e.type === "custom" && e.customType === CONFIG);
      if (entry?.type === "custom") config = validateConfig(entry.data);
    } catch { configError = true; }
    const entry = ctx.sessionManager.getBranch().findLast(e => e.type === "custom" && e.customType === STATE);
    state = fresh();
    if (entry?.type === "custom") {
      try { state = restoreState(entry.data); }
      catch { state.status = "failed"; state.work = true; state.baselineAvailable = false; }
      if (state.status === "reviewing") state.status = "failed";
    }
    status(ctx);
  }
  pi.on("session_start", (_e, ctx) => restore(ctx));
  pi.on("session_tree", (_e, ctx) => restore(ctx));
  pi.on("session_shutdown", () => { active?.abort(); });
  pi.on("before_agent_start", async (_e, ctx) => {
    try { state = fresh(await initial(pi, ctx, ctx.signal)); }
    catch { state = fresh(); state.status = "failed"; state.work = true; state.baselineAvailable = false; }
    save();
  });

  pi.registerCommand("auto-review", {
    description: "Automatic review: status|on|off|model <provider/id>|thinking <level>|rounds <1-10>. Settings persist on this session branch.",
    handler: async (args, ctx) => {
      try {
        const next = configure(config, args);
        if (next) { pi.appendEntry(CONFIG, next); config = next; configError = false; if (!next.enabled) active?.abort(); }
        status(ctx);
        ctx.ui.notify(`Auto-review ${config.enabled ? "on" : "off"}: ${config.model}, ${config.thinking}; ${config.maxRounds} rounds per kind per user prompt. JJ title/body checks remain on.${configError ? " Configuration failed to load." : ""}`, configError ? "error" : "info");
      } catch { ctx.ui.notify("Usage: /auto-review [status|on|off|model <provider/id>|thinking <level>|rounds <1-10>]. Configuration was not changed.", "error"); }
    },
  });

  pi.registerTool({
    name: "auto_review", label: "Automatic review", executionMode: "sequential",
    description: "Review a ready plan or implementation with an isolated configurable subagent. Resolve actionable feedback and re-review before stopping. Or declare a genuine blocker/pause; review never grants implementation or publishing approval.",
    promptSnippet: "Review ready plans/implementations and address feedback before stopping",
    promptGuidelines: GUIDELINES,
    parameters: Type.Object({
      action: StringEnum(["review", "blocked", "describe"] as const),
      kind: Type.Optional(StringEnum(["plan", "implementation"] as const)),
      context: Type.String({ minLength: 1, maxLength: 12000, description: "Requirements, constraints, scope, validation results, and disposition of previous feedback; or the concrete blocker/pause reason." }),
      planPaths: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 1000 }), { maxItems: 32,
        description: "Workspace-relative .md plan files covered by this plan review. Only changes whose entire diff is in these files can get plan-only coverage. Omit for SQLite/prose-only plans." })),
      description: Type.Optional(Type.String({ minLength: 1, maxLength: 12000, description: "For action describe only: concise title, blank line and substantive body. Requires exactly one touched or previously selected change ID." })),
      plan: Type.Optional(Type.String({ minLength: 1, maxLength: 48000, description: "Complete current plan text, including constraints and acceptance; read the canonical goal_plan first when attached." })),
      changeIds: Type.Optional(Type.Array(Type.String({ pattern: "^[k-z]{4,32}$" }), { minItems: 1, maxItems: 8,
        description: "Explicit jj change IDs in the current mutable ancestry; never @ or a revset." })),
    }),
    async execute(_id, params, signal, onUpdate, ctx) {
      const dispatchConfig = { ...config };
      const result = (r: ReviewResult) => ({ content: [{ type: "text" as const, text: JSON.stringify({ verdict: r.verdict, report: r.report,
        instruction: r.verdict === "revise" ? "Address justified feedback within approved scope, validate, update jj title/body, then re-review. Do not stop with unaddressed findings."
          : r.verdict === "clean" ? "Review passed for the supplied artifact only. Do not treat this as user approval or proof all work is complete."
            : "Report the blocker or failed review honestly. Do not claim a clean review or bypass user approval." }) }],
        details: { kind: params.kind, model: dispatchConfig.model, thinking: dispatchConfig.thinking, verdict: r.verdict }, usage: r.usage });
      if (active) throw Error("A review is already running");
      const controller = new AbortController();
      active = controller;
      const abort = () => controller.abort();
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      const cycle = state.cycle;
      const generation = state.generation;
      const planGeneration = state.planGeneration;
      try {
      controller.signal.throwIfAborted();
      if (params.action === "blocked") {
        let blockedSnapshot: Record<string, string> | null = null;
        try { blockedSnapshot = identities(await inspect(pi, ctx, controller.signal)); } catch { /* A real pause must remain possible when jj is unavailable. */ }
        controller.signal.throwIfAborted();
        if (cycle !== state.cycle) throw Error("Session changed while recording the blocker");
        state.status = "blocked"; state.blockedSnapshot = blockedSnapshot; state.notice = false; save();
        return result({ verdict: "blocked", report: params.context });
      }
      if (params.action === "describe") {
        if (params.changeIds?.length !== 1 || !params.description || !hasTitleAndBody(params.description)) throw Error("Description repair needs one explicit change ID and a title, blank line and body");
        const current = await inspect(pi, ctx, controller.signal);
        controller.signal.throwIfAborted();
        if (cycle !== state.cycle) throw Error("Session changed during description preparation");
        const [target] = selectChanges(params.changeIds, current, true);
        if ((!state.baselineAvailable || state.baseline[target.id] === target.commit) && !(target.id in state.targets)) throw Error("Description repair is limited to touched or explicitly reviewed changes");
        await describe(pi, ctx, target, params.description, controller.signal);
        return { content: [{ type: "text", text: `Updated title and description for ${target.id}. This is metadata repair, not a review verdict.` }], details: undefined };
      }
      if (params.description) throw Error("Description is only valid for action describe");
      if (configError) throw Error("Fix auto-review configuration before reviewing");
      if (!config.enabled) return result({ verdict: "blocked", report: "Automatic review is disabled by the user; no review was run." });
      if (!params.kind) throw Error("Review kind is required");
      if (state.status === "failed") return result({ verdict: "blocked", report: "This review cycle failed or was interrupted. No automatic retry; inspect the problem and start a new user prompt to retry." });
      if (state.rounds[params.kind] >= config.maxRounds) return result({ verdict: "blocked", report: "Automatic review round limit reached. Report unresolved findings; do not claim a clean review." });
      const before = await inspect(pi, ctx, controller.signal);
      controller.signal.throwIfAborted();
      if (cycle !== state.cycle) throw Error("Session changed during review preparation");
      let selected: Snapshot = [];
      let planCovered: Snapshot = [];
      let artifact: string;
      if (params.kind === "implementation") {
        if (params.plan || params.planPaths) throw Error("Supply changeIds, not plan text or paths, for implementation review");
        selected = selectChanges(params.changeIds ?? [], before);
        Object.assign(state.targets, identities(selected));
        for (const c of selected) delete state.reviewed[c.id];
        state.work = true; state.implementationSeen = true; state.status = "pending"; save();
        const missing = selected.filter(c => !hasTitleAndBody(c.description));
        if (missing.length) {
          state.work = true; state.status = "revise"; save();
          return result({ verdict: "revise", report: `Add a title, blank line and substantive description body before review: ${missing.map(c => c.id).join(", ")}. No model call was made.` });
        }
        artifact = (await Promise.all(selected.map(c => evidence(pi, ctx, c, controller.signal)))).join("\n\n---\n\n");
        if (Buffer.byteLength(artifact) > 320 * 1024) throw Error("Combined diff exceeds 320 KiB; review a smaller set of changes");
      } else {
        if (!params.plan?.trim() || params.changeIds) throw Error("Supply complete plan text (and no changeIds) for plan review");
        planCovered = await planOnly(pi, ctx, changed(before, state.baseline), params.planPaths ?? [], controller.signal);
        artifact = params.plan + (params.planPaths?.length ? `\n\nSaved plan files (verify consistency with the supplied draft):\n${params.planPaths.join("\n")}` : "");
        state.planRequired = true; state.planReviewedGeneration = -1;
      }
      controller.signal.throwIfAborted();
      if (cycle !== state.cycle) throw Error("Session changed during review preparation");
      state.work = true; state.status = "reviewing"; state.rounds[params.kind]++; state.notice = false;
      save(); // Persist the attempt before spending; reload must not replay an uncertain review.
      onUpdate?.({ content: [{ type: "text", text: `Reviewing ${params.kind} with ${dispatchConfig.model} / ${dispatchConfig.thinking} (round ${state.rounds[params.kind]}/${dispatchConfig.maxRounds})…` }], details: undefined });
      ctx.ui.setStatus("auto-review", `reviewing ${params.kind}…`);
      let outcome: ReviewResult | undefined;
      try {
        outcome = await review({ kind: params.kind, context: params.context, artifact }, dispatchConfig, ctx, controller.signal);
        if (controller.signal.aborted) outcome = { ...outcome, verdict: "blocked", failed: true, report: "Review cancelled; no clean verdict." };
        if (cycle !== state.cycle) return result({ ...outcome, verdict: "blocked", report: "Session changed during review; result discarded." });
        const after = await inspect(pi, ctx, controller.signal);
        controller.signal.throwIfAborted();
        if (cycle !== state.cycle) return result({ ...outcome, verdict: "blocked", report: "Session changed during verification; result discarded." });
        const now = identities(after);
        if (generation !== state.generation || (params.kind === "plan" && planGeneration !== state.planGeneration) || selected.some(c => now[c.id] !== c.commit)
          || (params.kind === "plan" && JSON.stringify(identities(before)) !== JSON.stringify(now))) {
          outcome = { ...outcome, verdict: "revise", report: "Work changed during review. The verdict is stale; review the current artifact again." };
        }
        state.status = outcome.failed ? "failed" : outcome.verdict;
        if (outcome.verdict === "clean") {
          if (params.kind === "plan") { state.planReviewedGeneration = planGeneration; state.planFileGeneration = generation; state.planSnapshot = now; state.planCovered = identities(planCovered); }
          else { Object.assign(state.reviewed, identities(selected)); state.implementationSeen = true; state.reviewGeneration = generation; state.codeReviewedGeneration = state.codeGeneration; }
        }
        save();
        return result(outcome);
      } catch {
        if (cycle === state.cycle) { state.status = "failed"; save(); }
        return result({ verdict: "blocked", failed: true, usage: outcome?.usage, report: "Review or snapshot verification failed; no clean verdict. Inspect the problem before a new user-requested attempt." });
      }
      } finally {
        signal?.removeEventListener("abort", abort);
        if (active === controller) active = undefined;
        if (cycle === state.cycle) status(ctx);
      }
    },
  });

  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName === "bash" && state.status === "blocked" && !ctx.signal?.aborted) {
      const cycle = state.cycle;
      try {
        const current = identities(await inspect(pi, ctx, ctx.signal));
        if (cycle !== state.cycle || state.status !== "blocked") return;
        if (!state.blockedSnapshot || JSON.stringify(current) !== JSON.stringify(state.blockedSnapshot)) {
          state.status = "pending"; state.work = true; state.notice = false; save();
        }
      } catch {
        // Do not infer resumed work from an unavailable snapshot or override a genuine pause.
      }
      return;
    }
    if (event.isError) return;
    const mutation = event.toolName === "write" || event.toolName === "edit"
      || (event.toolName === "goal_plan" && changesPlan(event.input));
    if (!mutation) return;
    state.work = true;
    if (event.toolName === "goal_plan") { state.planRequired = true; state.planGeneration++; }
    else {
      state.generation++;
      if (!String(event.input.path).endsWith(".md")) { state.implementationSeen = true; state.codeGeneration++; }
    }
    if (state.status === "blocked") state.status = "pending";
    save();
  });

  function boundary(text: string, again: boolean, entries: SessionBoundaryDraft[]): AgentBeforeSettleEventResult {
    save();
    return { entries: [...entries, { type: "custom_message", customType: "auto-review-gate", display: true, content: text }], continue: again };
  }
  pi.on("agent_before_settle", async (event, ctx) => {
    const reply = (text: string, again: boolean) => boundary(text, again, event.entries);
    if (event.outcome !== "completed" || event.continue
      || event.context.pendingMessages.length || ctx.hasPendingMessages() || ctx.signal?.aborted) return;
    if (state.status === "blocked") return;
    if (!state.baselineAvailable) {
      if (state.notice) return;
      state.notice = true;
      return reply("Automatic review could not establish the initial jj scope. No historical changes are authorized for repair. Report this verification failure and retry only after a new user prompt.", false);
    }
    let current: Snapshot;
    try { current = await inspect(pi, ctx, ctx.signal); }
    catch {
      if (state.notice) return;
      state.status = "failed"; state.notice = true;
      return reply("Auto-review could not verify jj state. Work is NOT verified; report the blocker rather than claiming completion.", false);
    }
    const touched = changed(current, state.baseline);
    const missingDescriptions = touched.filter(c => !hasTitleAndBody(c.description));
    if (missingDescriptions.length) {
      const again = state.descriptionReminders++ < 2;
      if (!again && state.notice) return;
      if (!again) state.notice = true;
      return reply(`JJ description ${again ? "required before stopping" : "check unresolved; automatic reminders exhausted"}: ${missingDescriptions.map(c => c.id).join(", ")}. Give each change a concise title, blank line and substantive body explaining the actual change and motivation. Do not rewrite unrelated history.`, again);
    }
    if (!config.enabled && !configError) return;
    if (!state.work && !touched.some(c => !c.empty)) return;
    if (state.status === "failed" || configError) {
      if (state.notice) return;
      state.notice = true;
      return reply("Automatic review failed, was interrupted, or has invalid configuration. No clean verdict. Report this explicitly; no automatic retry was made.", false);
    }
    const planNeeded = state.planRequired && state.planReviewedGeneration !== state.planGeneration;
    const planFilesClean = !planNeeded && state.planFileGeneration === state.generation
      && state.codeReviewedGeneration === state.codeGeneration && JSON.stringify(state.planSnapshot) === JSON.stringify(identities(current));
    const explicitTargets = new Set(Object.keys(state.targets));
    const candidates = current.filter(c => explicitTargets.has(c.id) || state.baseline[c.id] !== c.commit);
    const unreviewed = candidates.filter(c => !c.empty && state.reviewed[c.id] !== c.commit && !(planFilesClean && state.planCovered[c.id] === c.commit && !explicitTargets.has(c.id)));
    const missingTargets = [...explicitTargets].filter(id => !current.some(c => c.id === id));
    const filesNeedReview = state.generation > 0 && state.reviewGeneration !== state.generation && !planFilesClean;
    if (!planNeeded && !unreviewed.length && !missingTargets.length && !filesNeedReview) return;
    const kind = planNeeded ? "plan" : state.implementationSeen || unreviewed.length || missingTargets.length ? "implementation" : "plan";
    const again = state.reminders < config.maxRounds + 1 && state.rounds[kind] < config.maxRounds;
    if (!again && state.notice) return;
    state.reminders++;
    if (!again) state.notice = true;
    return reply(again
      ? `Before stopping, finish the automatic review loop. Call auto_review for the ready ${kind}${unreviewed.length ? `; unreviewed change IDs: ${unreviewed.map(c => c.id).join(", ")}` : ""}${missingTargets.length ? `; previously selected IDs no longer in current ancestry: ${missingTargets.join(", ")}` : ""}. Address justified feedback within approved scope, validate and re-review. For an actual permission/dependency blocker or user pause, declare action blocked instead. Review is not user approval.`
      : "Automatic review limit reached without a current clean verdict. Report remaining findings or unverified fixes explicitly; do not claim review passed. Further review needs a new user prompt.", again);
  });
}
