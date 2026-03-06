import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { ChangeMonitor } from "./monitor.js";
import { discoverO11yCapabilities } from "./observability.js";
import { renderChangeLifecycleMessage } from "./renderer.js";
import type { MonitorConfig, MonitorState, O11yCapability } from "./types.js";

export default function (pi: ExtensionAPI) {
	let monitor: ChangeMonitor | null = null;
	let o11yCapabilities: O11yCapability[] = [];

	// ---- Flags ----
	pi.registerFlag("watch-poll-interval", {
		type: "string",
		default: "30",
		description: "CI poll interval in seconds",
	});
	pi.registerFlag("watch-soak-time", {
		type: "string",
		default: "300",
		description: "O11y soak time after merge in seconds",
	});
	pi.registerFlag("watch-max-retries", {
		type: "string",
		default: "2",
		description: "Max flaky test retries",
	});
	pi.registerFlag("watch-analyzer-model", {
		type: "string",
		default: "claude-haiku-4-5",
		description: "Model for CI failure analysis",
	});
	pi.registerFlag("watch-o11y-model", {
		type: "string",
		default: "claude-sonnet-4-6",
		description: "Model for o11y health checks",
	});

	// ---- Commands ----

	pi.registerCommand("watch", {
		description: "Monitor CI for current PR. Usage: /watch [pr-number]",
		handler: async (args, ctx) => {
			if (monitor && monitor.getState().phase !== "idle") {
				const ok = await ctx.ui.confirm(
					"Already monitoring",
					`Currently in ${monitor.getState().phase}. Stop and start new?`,
				);
				if (!ok) return;
				monitor.stop();
			}

			const prNum = args.trim() ? parseInt(args.trim(), 10) : undefined;
			monitor = new ChangeMonitor(pi, ctx, getConfig(), o11yCapabilities);
			await monitor.startPRMonitor(prNum);
		},
	});

	pi.registerCommand("watch-merge", {
		description: "Start post-merge monitoring directly. Usage: /watch-merge [sha]",
		handler: async (args, ctx) => {
			if (!monitor) {
				monitor = new ChangeMonitor(pi, ctx, getConfig(), o11yCapabilities);
			}
			await monitor.startPostMergeMonitor(args.trim() || undefined);
		},
	});

	pi.registerCommand("watch-status", {
		description: "Show current monitoring status",
		handler: async (_args, ctx) => {
			if (!monitor || monitor.getState().phase === "idle") {
				ctx.ui.notify("Not currently monitoring anything", "info");
				return;
			}
			const s = monitor.getState();
			const passed = s.runs.filter((r) => r.conclusion === "success").length;
			ctx.ui.notify(
				`Phase: ${s.phase} | PR: #${s.prNumber ?? "N/A"} | ` +
				`Runs: ${passed}/${s.runs.length} passed | ` +
				`Retries: ${s.retryCount}/${s.maxRetries}`,
				"info",
			);
		},
	});

	pi.registerCommand("watch-stop", {
		description: "Stop monitoring",
		handler: async (_args, ctx) => {
			monitor?.stop();
			monitor = null;
			ctx.ui.notify("Monitoring stopped", "info");
		},
	});

	// ---- Keyboard shortcut ----

	pi.registerShortcut("ctrl+shift+w", {
		description: "Toggle change monitor widget between minimized and expanded",
		handler: async (ctx) => {
			if (monitor && monitor.getState().phase !== "idle") {
				monitor.toggleWidgetMode();
				const mode = monitor.isExpanded() ? "expanded" : "minimized";
				ctx.ui.notify(`Widget: ${mode}`, "info");
			}
		},
	});

	// ---- Events ----

	pi.on("session_start", async (_event, ctx) => {
		// Discover o11y capabilities
		const exec = async (cmd: string, args: string[], opts?: { timeout?: number }) => {
			const result = await pi.exec(cmd, args, { timeout: opts?.timeout });
			return { stdout: result.stdout, stderr: result.stderr, code: result.code ?? 0 };
		};

		o11yCapabilities = await discoverO11yCapabilities(
			pi.getCommands(),
			process.env,
			exec,
		);

		if (o11yCapabilities.length > 0) {
			const platforms = [...new Set(o11yCapabilities.map((c) => c.platform))];
			ctx.ui.notify(`O11y integrations: ${platforms.join(", ")}`, "info");
		}

		// Restore persisted state
		const entries = ctx.sessionManager.getEntries();
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i];
			if (entry.type === "custom" && (entry as any).customType === "change-lifecycle-state") {
				const saved = (entry as any).data as MonitorState;
				if (saved.phase !== "idle") {
					monitor = new ChangeMonitor(pi, ctx, getConfig(), o11yCapabilities);
					monitor.restoreState(saved);
					ctx.ui.notify(`Resumed monitoring: ${saved.phase}`, "info");
				}
				break; // Only restore from most recent state entry
			}
		}
	});

	pi.on("session_shutdown", async () => {
		monitor?.stop();
	});

	// ---- Message renderer ----

	pi.registerMessageRenderer("change-lifecycle", renderChangeLifecycleMessage);

	// ---- Helpers ----

	function getConfig(): MonitorConfig {
		return {
			pollIntervalMs: parseInt(pi.getFlag("--watch-poll-interval") ?? "30", 10) * 1000,
			soakTimeMs: parseInt(pi.getFlag("--watch-soak-time") ?? "300", 10) * 1000,
			maxRetries: parseInt(pi.getFlag("--watch-max-retries") ?? "2", 10),
			analyzerModel: (pi.getFlag("--watch-analyzer-model") as string) ?? "claude-haiku-4-5",
			o11yModel: (pi.getFlag("--watch-o11y-model") as string) ?? "claude-sonnet-4-6",
		};
	}
}
