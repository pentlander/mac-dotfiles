import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { configure, loadConfig, validateConfig, DEFAULTS, type ReviewConfig } from "./config.js";
import { snapshot, identities, selectChanges, hasTitleAndBody, changeEvidence, describeChange, type Snapshot } from "./jj.js";
import { runReviewer, type ReviewResult } from "./reviewer.js";

const CONFIG = "auto-review-config-v1";
const STATE = "explicit-review-state-v1";
type Kind = "plan" | "implementation";
interface ReviewState {
  version: 1;
  cycle: string;
  rounds: Record<Kind, number>;
  status: "ready" | "reviewing" | "failed";
}
const fresh = (): ReviewState => ({ version: 1, cycle: randomUUID(), rounds: { plan: 0, implementation: 0 }, status: "ready" });
function restoreState(value: unknown): ReviewState {
  const state = value as ReviewState | undefined;
  if (!state || state.version !== 1 || typeof state.cycle !== "string" || state.cycle.length > 80
    || !Number.isSafeInteger(state.rounds?.plan) || state.rounds.plan < 0
    || !Number.isSafeInteger(state.rounds?.implementation) || state.rounds.implementation < 0
    || !["ready", "reviewing", "failed"].includes(state.status)) throw Error("Invalid saved review state");
  return structuredClone(state);
}
function planArtifact(plan: string, paths: string[] = []): string {
  if (paths.length > 32 || paths.some(path => !path.endsWith(".md") || path.startsWith("/")
    || path.split("/").some(part => !part || part === "." || part === "..") || /[\\\p{Cc}]/u.test(path))) {
    throw Error("Plan paths must be workspace-relative Markdown files without traversal");
  }
  return plan + (paths.length ? `\n\nSaved plan files (verify consistency with the supplied draft):\n${paths.join("\n")}` : "");
}
export interface Dependencies {
  config?: () => ReviewConfig;
  snapshot?: typeof snapshot;
  evidence?: typeof changeEvidence;
  describe?: typeof describeChange;
  review?: typeof runReviewer;
}

export default function autoReview(pi: ExtensionAPI, deps: Dependencies = {}): void {
  const inspect = deps.snapshot ?? snapshot;
  const evidence = deps.evidence ?? changeEvidence;
  const describe = deps.describe ?? describeChange;
  const review = deps.review ?? runReviewer;
  let config = { ...DEFAULTS };
  let configError = false;
  let state = fresh();
  let active: AbortController | undefined;
  let mutationSequence = 0;
  const save = () => pi.appendEntry(STATE, structuredClone(state));
  const status = (ctx: ExtensionContext) => ctx.ui.setStatus("auto-review", `review ${configError ? "config error" : config.enabled ? `${config.model.split("/").at(-1)} available` : "off"}`);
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
      catch { state.status = "failed"; }
      if (state.status === "reviewing") state.status = "failed";
    }
    mutationSequence = 0;
    status(ctx);
  }
  pi.on("session_start", (_event, ctx) => restore(ctx));
  pi.on("session_tree", (_event, ctx) => restore(ctx));
  pi.on("session_shutdown", () => { active?.abort(); });
  pi.on("before_agent_start", () => { state = fresh(); mutationSequence = 0; save(); });
  pi.on("tool_result", (event) => {
    if (!active || event.isError) return;
    if (event.toolName === "edit" || event.toolName === "write" || event.toolName === "goal_plan") mutationSequence++;
  });

  pi.registerCommand("auto-review", {
    description: "Explicit reviewer: status|on|off|model <provider/id>|thinking <level>|rounds <1-10>. No automatic stop gate.",
    handler: async (args, ctx) => {
      try {
        const next = configure(config, args);
        if (next) { pi.appendEntry(CONFIG, next); config = next; configError = false; if (!next.enabled) active?.abort(); }
        status(ctx);
        ctx.ui.notify(`Explicit review ${config.enabled ? "available" : "off"}: ${config.model}, ${config.thinking}; ${config.maxRounds} rounds per kind per user prompt. No automatic review gate.`, configError ? "error" : "info");
      } catch { ctx.ui.notify("Usage: /auto-review [status|on|off|model <provider/id>|thinking <level>|rounds <1-10>]. Configuration was not changed.", "error"); }
    },
  });

  pi.registerTool({
    name: "auto_review", label: "Explicit review", executionMode: "sequential",
    description: "Review a requested plan or implementation checkpoint with an isolated read-only subagent. No automatic stop gate; review never grants implementation or publishing approval.",
    promptSnippet: "Review explicit checkpoints without blocking routine iteration",
    promptGuidelines: [
      "Call auto_review when the user requests review or before a requested PR, merge, or higher-risk change. Do not call it merely because a draft or implementation is ready; ordinary turns may end without review.",
      "Supply a complete plan draft and optional saved Markdown paths, or explicit jj change IDs and validation context. The reviewer is read-only; address justified material findings before proceeding through the requested checkpoint. Do not treat a clean verdict as user approval.",
      "Every jj change you create or update still needs a title, blank line and substantive body. Explicit implementation review checks selected descriptions before spending. In plan mode, use action describe only for the current jj change if metadata repair is needed.",
      "At the final review round, accept only a clean artifact without material findings; otherwise report concrete rework. If review cannot finish, call the result unverified, not good enough. Do not repeat an unchanged rejected review.",
    ],
    parameters: Type.Object({
      action: StringEnum(["review", "blocked", "describe"] as const),
      kind: Type.Optional(StringEnum(["plan", "implementation"] as const)),
      context: Type.String({ minLength: 1, maxLength: 12000, description: "Scope, requirements, validation, and prior finding dispositions for this explicit checkpoint." }),
      planPaths: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 1000 }), { maxItems: 32,
        description: "Workspace-relative Markdown files for the reviewer to verify against the supplied plan; not automatic code coverage." })),
      plan: Type.Optional(Type.String({ minLength: 1, maxLength: 48000, description: "Complete current plan draft for an explicit plan review." })),
      description: Type.Optional(Type.String({ minLength: 1, maxLength: 12000, description: "For action describe: title, blank line and body for the current jj change." })),
      changeIds: Type.Optional(Type.Array(Type.String({ pattern: "^[k-z]{4,32}$" }), { minItems: 1, maxItems: 8,
        description: "Explicit jj change IDs in the current mutable ancestry; never @ or a revset." })),
    }),
    async execute(_id, params, signal, onUpdate, ctx) {
      if (active) throw Error("A review is already running");
      const dispatchConfig = { ...config };
      const result = (outcome: ReviewResult, finalRejected = false) => ({
        content: [{ type: "text" as const, text: JSON.stringify({ verdict: outcome.verdict, report: outcome.report,
          instruction: outcome.verdict === "clean" ? "Review passed for the supplied artifact only; this is not permission to publish or implement."
            : finalRejected ? "Final round rejected the current approach. Rework it before another checkpoint; do not repeat the unchanged review."
              : outcome.verdict === "revise" ? "Address justified findings before the requested checkpoint, or report remaining rework honestly."
                : "Review is unverified. Report the blocker or missing evidence; do not claim a clean verdict." }) }],
        details: { kind: params.kind, model: dispatchConfig.model, thinking: dispatchConfig.thinking, verdict: outcome.verdict },
        usage: outcome.usage,
      });
      if (params.action === "blocked") return result({ verdict: "blocked", report: params.context });
      if (params.action === "describe") {
        if (params.changeIds?.length !== 1 || !params.description || !hasTitleAndBody(params.description)) throw Error("Description repair requires one current jj change ID and a title, blank line and body");
        const current = await inspect(pi, ctx, signal);
        const [target] = selectChanges(params.changeIds, current, true);
        if (target.id !== current[0]?.id) throw Error("Description repair is limited to the current jj change");
        await describe(pi, ctx, target, params.description, signal);
        return { content: [{ type: "text" as const, text: `Updated title and body for ${target.id}; this is not a review verdict.` }], details: undefined };
      }
      if (params.description) throw Error("Description is only valid for action describe");
      if (!params.kind) throw Error("Review kind is required");
      if (configError) throw Error("Fix auto-review configuration before reviewing");
      if (!config.enabled) return result({ verdict: "blocked", report: "Explicit reviewer is disabled; no review was run." });
      if (state.status === "failed") return result({ verdict: "blocked", report: "The previous review was interrupted or failed. This artifact is unverified; a new user turn resets the review budget." });
      if (state.rounds[params.kind] >= dispatchConfig.maxRounds) return result({ verdict: "blocked", report: "Review round limit reached. No new verdict for this artifact; rework or a new user turn is needed before another review." });
      const controller = new AbortController();
      active = controller;
      const abort = () => controller.abort();
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      const cycle = state.cycle;
      let outcome: ReviewResult | undefined;
      let attempted = false;
      try {
        controller.signal.throwIfAborted();
        let before: Snapshot;
        try { before = await inspect(pi, ctx, controller.signal); }
        catch { throw Error("Cannot inspect jj state for this review checkpoint"); }
        controller.signal.throwIfAborted();
        if (cycle !== state.cycle) throw Error("Session changed during review preparation");
        let selected: Snapshot = [];
        let artifact: string;
        if (params.kind === "implementation") {
          if (params.plan || params.planPaths) throw Error("Supply changeIds, not plan text or paths, for implementation review");
          selected = selectChanges(params.changeIds ?? [], before);
          const missing = selected.filter(c => !hasTitleAndBody(c.description));
          if (missing.length) return result({ verdict: "revise", report: `Add a title, blank line and substantive body before review: ${missing.map(c => c.id).join(", ")}. No model call was made.` });
          artifact = (await Promise.all(selected.map(c => evidence(pi, ctx, c, controller.signal)))).join("\n\n---\n\n");
          if (Buffer.byteLength(artifact) > 320 * 1024) throw Error("Combined diff exceeds 320 KiB; review a smaller set of changes");
        } else {
          if (!params.plan?.trim() || params.changeIds) throw Error("Supply complete plan text (and no changeIds) for plan review");
          artifact = planArtifact(params.plan, params.planPaths ?? []);
        }
        controller.signal.throwIfAborted();
        if (cycle !== state.cycle) throw Error("Session changed during review preparation");
        state.status = "reviewing"; state.rounds[params.kind]++; save(); attempted = true;
        const finalRound = state.rounds[params.kind] === dispatchConfig.maxRounds;
        const mutationAtStart = mutationSequence;
        onUpdate?.({ content: [{ type: "text", text: `Reviewing ${params.kind} with ${dispatchConfig.model} / ${dispatchConfig.thinking} (round ${state.rounds[params.kind]}/${dispatchConfig.maxRounds})…` }], details: undefined });
        ctx.ui.setStatus("auto-review", `reviewing ${params.kind}…`);
        outcome = await review({ kind: params.kind, context: params.context, artifact, finalRound }, dispatchConfig, ctx, controller.signal);
        if (controller.signal.aborted) outcome = { ...outcome, verdict: "blocked", failed: true, report: "Review cancelled; no clean verdict." };
        if (cycle !== state.cycle) return result({ ...outcome, verdict: "blocked", report: "Session changed during review; result discarded." });
        const after = await inspect(pi, ctx, controller.signal);
        controller.signal.throwIfAborted();
        if (cycle !== state.cycle) return result({ ...outcome, verdict: "blocked", report: "Session changed during verification; result discarded." });
        const now = identities(after);
        const stale = mutationSequence !== mutationAtStart || selected.some(c => now[c.id] !== c.commit)
          || (params.kind === "plan" && JSON.stringify(identities(before)) !== JSON.stringify(now));
        if (stale) outcome = { ...outcome, verdict: "blocked", report: "Work changed during review; the verdict is stale. The current artifact is unverified." };
        const finalRejected = finalRound && !stale && !outcome.failed && outcome.verdict === "revise";
        if (finalRejected) outcome = { ...outcome, report: `Final review round rejected the current approach; substantive rework is required. ${outcome.report}` };
        else if (finalRound && !stale && !outcome.failed && outcome.verdict === "clean") {
          outcome = { ...outcome, report: `Good enough for review on the final round. ${outcome.report}` };
        }
        state.status = outcome.failed ? "failed" : "ready"; save();
        return result(outcome, finalRejected);
      } catch (error) {
        if (!attempted) throw error;
        if (cycle === state.cycle) { state.status = "failed"; save(); }
        return result({ verdict: "blocked", failed: true, usage: outcome?.usage, report: "Review or snapshot verification failed; the artifact is unverified. Diagnose the failure before another attempt." });
      } finally {
        signal?.removeEventListener("abort", abort);
        if (active === controller) active = undefined;
        if (cycle === state.cycle) status(ctx);
      }
    },
  });
}
