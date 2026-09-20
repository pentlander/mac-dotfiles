import { randomUUID } from "node:crypto";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DirectCmuxTransport, type CmuxTransport } from "../../lib/cmux-rpc.js";
import { inspectPeers, listTargets, reloadTargets, sameTarget, uuid, type Identity, type Status } from "./peers.js";
import { listen, receiverDirectory, receiverPaths, type Respond } from "./transport.js";

interface Dependencies { cmux?: CmuxTransport; directory?: string; environment?: NodeJS.ProcessEnv }
const REPORT = "reload-all-report-v1";

export default function reloadAll(pi: ExtensionAPI, dependencies: Dependencies = {}): void {
  const cmux = dependencies.cmux ?? new DirectCmuxTransport();
  const env = dependencies.environment ?? process.env;
  const instanceId = randomUUID().replaceAll("-", "");
  // A runtime-specific command cannot accidentally resolve to a different extension or a new runtime.
  const localCommand = `reload-peer-${instanceId}`;
  let own: Identity | undefined;
  let directory: string | undefined;
  let receiver: Awaited<ReturnType<typeof listen>> | undefined;
  let pending: { respond: Respond; timer: ReturnType<typeof setTimeout> } | undefined;
  let stopped = true;
  let dialog = false;
  let broadcasting = false;
  let reloading = false;
  let epoch = 0;

  function readiness(ctx: ExtensionContext, ignoreOwnOperation = false): Status {
    if (stopped || ctx.mode !== "tui") return "unavailable";
    if (!ignoreOwnOperation && (pending || reloading || broadcasting)) return "reloading";
    if (!ctx.isIdle() || ctx.hasPendingMessages()) return "busy";
    if (dialog) return "dialog";
    if (ctx.ui.getEditorText()) return "draft";
    let jobs: number | undefined;
    pi.events.emit("supervised-bash:query-running", { reply: (count: number) => { jobs = count; } });
    if (jobs === undefined || !Number.isSafeInteger(jobs) || jobs < 0) return "job-state-unknown";
    return jobs > 0 ? "jobs" : "ready";
  }
  function cleanup(): void {
    stopped = true; epoch++;
    if (pending) clearTimeout(pending.timer);
    pending = undefined;
    receiver?.close(); receiver = undefined;
  }

  pi.on("ui_prompt_start", () => { dialog = true; });
  pi.on("ui_prompt_end", () => { dialog = false; });
  pi.on("session_shutdown", cleanup);
  pi.on("session_start", async (_event, ctx) => {
    cleanup(); dialog = false; broadcasting = false; reloading = false;
    if (ctx.mode !== "tui" || !uuid(env.CMUX_WORKSPACE_ID) || !uuid(env.CMUX_SURFACE_ID) || !env.CMUX_SOCKET_PATH) return;
    const sessionId = ctx.sessionManager.getSessionId();
    if (!uuid(sessionId)) return;
    own = { instanceId, workspaceId: env.CMUX_WORKSPACE_ID.toLowerCase(), surfaceId: env.CMUX_SURFACE_ID.toLowerCase(), sessionId: sessionId.toLowerCase() };
    const identity = own;
    const generation = epoch;
    try {
      directory = dependencies.directory ?? receiverDirectory(getAgentDir(), env.CMUX_SOCKET_PATH);
      const started = await listen(directory, instanceId, (message, respond) => {
        const reply = (status: Status) => respond({ version: 1, ...identity, status });
        if (message.version !== 1 || stopped) { void reply("unavailable"); return; }
        if (message.action === "status") { void reply(readiness(ctx)); return; }
        if (message.action !== "reload" || message.instanceId !== instanceId
          || message.workspaceId !== identity.workspaceId || message.surfaceId !== identity.surfaceId || message.sessionId !== identity.sessionId) {
          void reply("unavailable"); return;
        }
        const status = readiness(ctx);
        if (status !== "ready") { void reply(status); return; }
        const timer = setTimeout(() => { pending = undefined; }, 2000);
        pending = { respond: data => respond({ version: 1, ...identity, ...data }), timer };
        try {
          // Explicit command dispatch is essential: the default would send text to a model.
          pi.sendUserMessage(`/${localCommand}`, { expandPromptTemplates: true });
        } catch {
          clearTimeout(timer); pending = undefined; void reply("unavailable");
        }
      });
      if (generation !== epoch) { started.close(); return; }
      receiver = started; stopped = false;
    } catch {
      if (generation === epoch) ctx.ui.notify("Cross-workspace reload receiver unavailable; ordinary /reload still works.", "warning");
    }
  });

  pi.registerCommand(localCommand, {
    description: "Internal receiver for /reload-all (not a user command)",
    handler: async (_args, ctx) => {
      const operation = pending;
      if (!operation || stopped) return;
      clearTimeout(operation.timer); pending = undefined;
      const status = readiness(ctx);
      if (status !== "ready") { await operation.respond({ status }); return; }
      reloading = true;
      const delivered = await operation.respond({ status: "accepted" });
      // Recheck after flushing the acknowledgement; never force a now-busy session to stop.
      if (!delivered || stopped) { reloading = false; return; }
      const latest = readiness(ctx, true);
      if (latest !== "ready") {
        reloading = false; ctx.ui.notify(`Cross-workspace reload skipped: ${latest}.`, "warning"); return;
      }
      await ctx.reload();
      return;
    },
  });

  pi.registerCommand("reload-all", {
    description: "Reload idle Pi sessions across local cmux workspaces; status previews readiness",
    handler: async (args, ctx) => {
      if (args.trim() && args.trim() !== "status") { ctx.ui.notify("Usage: /reload-all [status]", "warning"); return; }
      if (stopped || !own || !directory) { ctx.ui.notify("Requires a loaded reload receiver in a local cmux Pi session. Run /reload once in each existing session.", "warning"); return; }
      if (broadcasting || reloading || pending) { ctx.ui.notify("A reload operation is already active.", "warning"); return; }
      broadcasting = true;
      const statusOnly = args.trim() === "status";
      try {
        const targets = await listTargets(cmux);
        const peers = await inspectPeers(receiverPaths(directory));
        if (stopped) return;
        const results = await reloadTargets(targets, peers, own, statusOnly);
        if (stopped) return;
        const self = targets.find(target => sameTarget(target, own!));
        const localStatus = self ? readiness(ctx, true) : "unavailable";
        const lines = results.map(result => `${result.target.label}: ${result.status}`);
        lines.push(`this session: ${localStatus === "ready" && !statusOnly ? "requested" : localStatus}`);
        const heading = statusOnly ? "Pi reload readiness" : "Pi reload requests (accepted does not confirm completion)";
        const summary = `${heading}\n${lines.join("\n")}\nUnavailable sessions may need their one-time /reload. Busy sessions are skipped, not queued.`;
        if (!statusOnly) pi.appendEntry(REPORT, { version: 1, timestamp: new Date().toISOString(), summary });
        else {
          const last = ctx.sessionManager.getBranch().findLast(entry => entry.type === "custom" && entry.customType === REPORT);
          const data = last?.type === "custom" ? last.data as { version?: unknown; timestamp?: unknown; summary?: unknown } : undefined;
          if (data?.version === 1 && typeof data.summary === "string" && data.summary.length < 32768 && typeof data.timestamp === "string") {
            ctx.ui.notify(`Last request (${data.timestamp}):\n${data.summary}`, "info");
          }
        }
        ctx.ui.notify(summary, "info");
        if (!statusOnly && localStatus === "ready") {
          reloading = true;
          await ctx.reload();
          return;
        }
      } catch {
        if (!stopped) ctx.ui.notify("Reload-all could not finish; some requests may already have been accepted. Nothing is retried automatically. Check /reload-all status.", "warning");
      } finally { broadcasting = false; }
    },
  });
}
