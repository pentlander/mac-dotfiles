import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { measureContext, measurePayload, newMetrics, sample, usage } from "./measurement.js";

const CONFIG = "context-pressure-config-v1";
const REPORT = "context-pressure-metrics-v1";

export default function contextManagement(pi: ExtensionAPI): void {
  // Opt-in per branch: loading this extension never starts observing unrelated sessions.
  let enabled = false;
  let metrics = newMetrics();
  let lastInterval: ReturnType<typeof newMetrics> | undefined;
  let dirty = false;
  let persistenceFailed = false;

  function flush(ctx: ExtensionContext): void {
    if (!dirty) return;
    const report = metrics;
    lastInterval = report;
    metrics = newMetrics();
    dirty = false;
    try {
      pi.appendEntry(REPORT, { version: 1, ...report });
      persistenceFailed = false;
    } catch {
      // Do not retry an uncertain append or include an exception that may contain source text.
      persistenceFailed = true;
      if (ctx.hasUI) ctx.ui.notify("Context-pressure counters could not be saved; this interval was discarded.", "warning");
    }
  }
  function restore(ctx: ExtensionContext): void {
    enabled = false;
    metrics = newMetrics();
    lastInterval = undefined;
    dirty = false;
    persistenceFailed = false;
    const branch = ctx.sessionManager.getBranch();
    for (let i = branch.length - 1, scanned = 0; i >= 0 && scanned < 10_000; i--, scanned++) {
      const entry = branch[i]!;
      if (entry.type === "custom" && entry.customType === CONFIG) {
        const config = entry.data as { version?: unknown; enabled?: unknown } | undefined;
        enabled = config?.version === 1 && config.enabled === true;
        break;
      }
    }
  }
  function observe(operation: () => void): void {
    if (!enabled) return;
    dirty = true;
    const start = performance.now();
    try { operation(); } catch { metrics.measurementErrors++; }
    sample(metrics.measurementMs, performance.now() - start);
  }
  pi.on("session_start", (_event, ctx) => restore(ctx));
  pi.on("session_before_tree", (_event, ctx) => { flush(ctx); });
  pi.on("session_tree", (_event, ctx) => restore(ctx));
  pi.on("session_shutdown", (_event, ctx) => { flush(ctx); });
  pi.on("agent_settled", (_event, ctx) => { flush(ctx); });

  pi.on("context", (event, ctx) => {
    observe(() => {
      const result = measureContext(event.messages);
      sample(metrics.contextBytes, result.bytes);
      if (!result.complete) metrics.contextIncomplete++;
      for (const key of Object.keys(result.buckets) as (keyof typeof result.buckets)[]) sample(metrics.buckets[key], result.buckets[key]);
      const host = ctx.getContextUsage();
      sample(metrics.hostEstimatedTokens, host?.tokens);
      sample(metrics.contextWindow, host?.contextWindow);
    });
    // Deliberately no return value: neither message projection nor execution is changed.
  });
  pi.on("before_provider_request", (event) => {
    observe(() => {
      const result = measurePayload(event.payload);
      sample(metrics.payloadBytes, result.bytes);
      sample(metrics.systemBytes, result.system);
      sample(metrics.schemaBytes, result.tools);
      if (!result.complete) metrics.payloadIncomplete++;
    });
    // In particular, do not return telemetry: any value here replaces the provider payload.
  });
  pi.on("message_end", (event) => {
    if (!enabled || event.message.role !== "assistant") return;
    dirty = true;
    metrics.assistantResponses++;
    if (event.message.stopReason === "error") metrics.assistantErrors++;
    if (event.message.stopReason === "aborted") metrics.assistantAborts++;
    usage(metrics, event.message.usage);
  });
  pi.on("session_compact", (event) => {
    if (!enabled) return;
    dirty = true;
    metrics.compactions++;
    usage(metrics, event.compactionEntry.usage, true);
  });
  pi.on("session_compact_failed", (event) => {
    if (!enabled) return;
    dirty = true;
    if (event.aborted) metrics.compactionAborts++;
    else metrics.compactionFailures++;
  });
  pi.on("model_select", () => { if (enabled) { dirty = true; metrics.modelChanges++; } });
  pi.on("tool_execution_start", (event) => {
    if (enabled && (event.toolName === "history_lookup" || event.toolName === "goal_finding")) {
      dirty = true;
      metrics.recoveryCalls++;
    }
  });

  pi.registerCommand("context-pressure", {
    description: "Local numeric-only request accounting: on, off, or status (default). No pruning or provider calls.",
    handler: async (args, ctx) => {
      const action = args.trim() || "status";
      if (action === "on" || action === "off") {
        flush(ctx);
        const next = action === "on";
        try { pi.appendEntry(CONFIG, { version: 1, enabled: next }); }
        catch { ctx.ui.notify("Could not save context-pressure mode; mode unchanged.", "error"); return; }
        enabled = next;
        ctx.ui.notify(`Context-pressure measurement ${enabled ? "on for this branch" : "off"}. Request projection, custom compaction and Jev remain off.`, "info");
        return;
      }
      if (action !== "status") { ctx.ui.notify("Usage: /context-pressure [on|off|status]", "error"); return; }
      const observed = dirty ? metrics : lastInterval ?? metrics;
      ctx.ui.notify([
        `Context-pressure: ${enabled ? "on" : "off"}; projection/compactor/Jev: off.`,
        `${dirty ? "Current unsaved" : "Last observed"} interval: ${observed.contextBytes.count} contexts, ${observed.payloadBytes.count} payload observations, ${observed.assistantResponses} assistant responses.`,
        `Last built payload: ${observed.payloadBytes.count ? observed.payloadBytes.last : "unmeasured"} JSON bytes; incomplete observations: ${observed.payloadIncomplete}.`,
        `Cache tokens reported: ${observed.cacheReadTokens.sum} read / ${observed.cacheWriteTokens.sum} written.`, 
        `Saved numeric intervals: ${REPORT} session entries (not model context).${persistenceFailed ? " Last save failed." : ""}`,
      ].join("\n"), "info");
    },
  });
}
