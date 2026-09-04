import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { BUILDKITE_AUTH_COMMAND } from "./buildkite.js";
import { ChangeMonitor } from "./monitor.js";
import { discoverO11yCapabilities } from "./observability.js";
import { renderChangeLifecycleMessage } from "./renderer.js";
import type { MonitorConfig, MonitorState, O11yCapability } from "./types.js";

const BuildkiteWatchParams = Type.Object({
	action: Type.Optional(Type.Union(
		[Type.Literal("start"), Type.Literal("status"), Type.Literal("stop")],
		{ description: "Start monitoring (default), inspect status, or stop monitoring" },
	)),
	prNumber: Type.Optional(Type.Integer({ minimum: 1, description: "GitHub PR number; omit to use the current branch" })),
});

export default function (pi: ExtensionAPI) {
	let monitor: ChangeMonitor | null = null;
	let o11yCapabilities: O11yCapability[] = [];

	// ---- Flags ----
	pi.registerFlag("watch-poll-interval", {
		type: "string",
		default: "30",
		description: "Buildkite poll interval in seconds",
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

	// ---- Agent tool ----

	pi.registerTool({
		name: "buildkite_watch",
		label: "Buildkite PR monitor",
		description:
			"Start, inspect, or stop the persistent Buildkite lifecycle monitor for a GitHub PR. The monitor polls Buildkite internally; do not poll this tool for progress.",
		promptSnippet: "Start Buildkite monitoring for a pull request",
		promptGuidelines: [
			"Use buildkite_watch when the user asks to watch or monitor a PR or its Buildkite builds.",
			"After starting it, do not poll status; the extension reports CI failure or completion itself.",
			`If Buildkite authentication is missing, instruct the user to run: ${BUILDKITE_AUTH_COMMAND}`,
		],
		parameters: BuildkiteWatchParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const action = params.action ?? "start";
			if (action === "stop") {
				monitor?.stop();
				monitor = null;
				return { content: [{ type: "text", text: "Buildkite monitoring stopped." }], details: { phase: "idle" } };
			}

			if (action === "status") {
				if (!monitor || monitor.getState().phase === "idle") {
					return { content: [{ type: "text", text: "Buildkite monitoring is idle." }], details: { phase: "idle" } };
				}
				const state = monitor.getState();
				const passed = state.runs.filter((run) => run.conclusion === "success").length;
				return {
					content: [{ type: "text", text: `Watching PR #${state.prNumber ?? "?"}: ${passed}/${state.runs.length} Buildkite builds passed (${state.phase}).` }],
					details: { phase: state.phase, prNumber: state.prNumber, passed, total: state.runs.length },
				};
			}

			if (monitor && monitor.getState().phase !== "idle") {
				const state = monitor.getState();
				if (params.prNumber === undefined || params.prNumber === state.prNumber) {
					return {
						content: [{ type: "text", text: `Already watching Buildkite for PR #${state.prNumber ?? "?"}.` }],
						details: { phase: state.phase, prNumber: state.prNumber, alreadyRunning: true },
					};
				}
				throw new Error(`Already watching PR #${state.prNumber}; stop it before watching PR #${params.prNumber}.`);
			}

			monitor = new ChangeMonitor(pi, ctx, getConfig(), o11yCapabilities);
			const result = await monitor.startPRMonitor(params.prNumber);
			if (!result.started) {
				monitor = null;
				throw new Error(result.error ?? "Failed to start Buildkite monitoring");
			}
			const state = monitor.getState();
			return {
				content: [{ type: "text", text: `Started Buildkite monitoring for PR #${state.prNumber}. The extension will report completion or failure; do not poll it.` }],
				details: { phase: state.phase, prNumber: state.prNumber, headSha: state.headSha },
			};
		},
	});

	// ---- Commands ----

	pi.registerCommand("watch", {
		description: "Monitor Buildkite for current PR. Usage: /watch [pr-number]",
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
		description: "Start post-merge Buildkite monitoring directly. Usage: /watch-merge [sha]",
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
				`Buildkite: ${passed}/${s.runs.length} passed | ` +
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
			pollIntervalMs: parseInt(String(pi.getFlag("--watch-poll-interval") ?? "30"), 10) * 1000,
			soakTimeMs: parseInt(String(pi.getFlag("--watch-soak-time") ?? "300"), 10) * 1000,
			maxRetries: parseInt(String(pi.getFlag("--watch-max-retries") ?? "2"), 10),
			analyzerModel: (pi.getFlag("--watch-analyzer-model") as string) ?? "claude-haiku-4-5",
			o11yModel: (pi.getFlag("--watch-o11y-model") as string) ?? "claude-sonnet-4-6",
		};
	}
}
