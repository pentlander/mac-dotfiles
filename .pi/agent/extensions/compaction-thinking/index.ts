import { compact, SettingsManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { clampThinkingLevel, createAssistantMessageEventStream, type RetryPolicy } from "@earendil-works/pi-ai";

import { createCompactionTiming } from "./timing.js";

const CONFIG = "compaction-thinking-config-v1";
const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "current"] as const;
type CompactionThinking = typeof LEVELS[number];
function isLevel(value: unknown): value is CompactionThinking {
  return typeof value === "string" && LEVELS.includes(value as CompactionThinking);
}

function savedRetryPolicy(ctx: ExtensionContext): RetryPolicy {
  return SettingsManager.create(ctx.cwd, undefined, { projectTrusted: ctx.isProjectTrusted() }).getRetrySettings();
}

export default function compactionThinking(
  pi: ExtensionAPI,
  readRetryPolicy: (ctx: ExtensionContext) => RetryPolicy = savedRetryPolicy,
  now: () => number = () => performance.now(),
): void {
  let level: CompactionThinking = "current";
  const timing = createCompactionTiming(pi, now);

  function restore(ctx: ExtensionContext): void {
    timing.restore(ctx);
    const entry = ctx.sessionManager.getBranch().findLast((item) => item.type === "custom" && item.customType === CONFIG);
    const data = entry?.type === "custom" ? entry.data as { version?: unknown; level?: unknown; enabled?: unknown } | undefined : undefined;
    level = data?.version === 2 && isLevel(data.level) ? data.level
      : data?.version === 1 && data.enabled === true ? "low" : "current";
  }
  pi.on("session_start", (_event, ctx) => restore(ctx));
  pi.on("session_tree", (_event, ctx) => restore(ctx));

  pi.registerCommand("compaction-thinking", {
    description: "Compaction thinking: off|minimal|low|medium|high|xhigh|max|current|status. Current follows conversation effort; no argument toggles low/current.",
    getArgumentCompletions: (prefix) => [...LEVELS, "status"].filter((item) => item.startsWith(prefix)).map((value) => ({ value, label: value })),
    handler: async (args, ctx) => {
      const raw = args.trim() || (level === "current" ? "low" : "current");
      const action = raw === "on" ? "low" : raw;
      if (action !== "status" && !isLevel(action)) {
        ctx.ui.notify(`Usage: /compaction-thinking [${LEVELS.join("|")}|status] (no argument toggles low/current)`, "error");
        return;
      }
      if (action !== "status" && action !== level) {
        try { pi.appendEntry(CONFIG, { version: 2, level: action }); }
        catch {
          ctx.ui.notify("Could not save compaction-thinking mode; mode unchanged.", "error");
          return;
        }
        level = action;
      }
      const effective = level === "current" ? ctx.thinkingLevel ?? pi.getThinkingLevel()
        : ctx.model ? clampThinkingLevel(ctx.model, level) : level;
      ctx.ui.notify(`Compaction thinking: ${level}${level === "current" ? ` (follows conversation: ${effective})` : effective !== level ? ` (model uses ${effective})` : ""}. Coding thinking is unchanged. Applies to future compactions on this branch.\n${timing.status()}`, "info");
    },
  });

  pi.on("session_before_compact", async (event, ctx) => {
    timing.begin(event.reason);
    const model = ctx.model;
    if (level === "current" || !model?.reasoning) return;
    const thinking = clampThinkingLevel(model, level);
    if (thinking === (ctx.thinkingLevel ?? pi.getThinkingLevel())) return;
    try {
      event.signal.throwIfAborted();
      const provider = ctx.modelRegistry.getProvider(model.provider);
      if (!provider) throw new Error("Compaction provider unavailable");
      const retry = readRetryPolicy(ctx);
      const result = await compact(
        event.preparation, model, undefined, undefined, event.customInstructions, event.signal, thinking,
        async (requestModel, context, options) => {
          // The simple interface translates Pi thinking levels for each API;
          // Registry.complete() accepts provider-specific options instead.
          const auth = await ctx.modelRegistry.getApiKeyAndHeaders(requestModel);
          event.signal.throwIfAborted();
          if (!auth.ok) throw new Error("Compaction authentication unavailable");
          const response = await provider.streamSimple(
            auth.baseUrl ? { ...requestModel, baseUrl: auth.baseUrl } : requestModel,
            context,
            { ...options, apiKey: auth.apiKey, headers: auth.headers, env: auth.env },
          ).result();
          event.signal.throwIfAborted();
          if (response.stopReason === "aborted") throw new Error("Compaction aborted");
          if (response.stopReason !== "error" && response.stopReason !== "length"
            && !response.content.some((block) => block.type === "text" && block.text.trim())) {
            throw new Error("Empty compaction summary");
          }
          const stream = createAssistantMessageEventStream();
          stream.end(response);
          return stream;
        },
        undefined, retry,
      );
      event.signal.throwIfAborted();
      return { compaction: result };
    } catch {
      if (!event.signal.aborted) timing.overrideFailed();
      // Throwing from an extension hook permits a native-effort fallback. Cancel
      // explicitly instead, retaining the old context and avoiding an extra model request.
      if (ctx.hasUI) ctx.ui.notify(event.signal.aborted
        ? "Compaction-thinking override cancelled; no summary saved."
        : "Compaction-thinking override failed; no summary saved. Retry /compact, or use /compaction-thinking current for native behavior.", "warning");
      return { cancel: true };
    }
  });
}
