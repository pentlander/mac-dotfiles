import type { Octokit } from "@octokit/rest";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	createOctokit,
	detectRepo,
	getCurrentBranch,
	getPR,
	getPRFiles,
	allRunsComplete,
	anyRunsFailed,
} from "./github.js";
import {
	assertBuildkiteAvailable,
	getBuildkiteBuilds,
	getBuildkiteFailureContext,
	getRecentBuildkiteBuilds,
	retryBuildkiteBuild,
} from "./buildkite.js";
import { inferServicesFromFiles, scanMonitoringConfig, buildMonitoringBrief } from "./context.js";
import { assessFlakiness } from "./flaky.js";
import { analyzeFailure, checkO11yHealth, type SubagentProgress } from "./analyzer.js";
import { renderMonitorWidgetMinimized, renderMonitorWidgetExpanded, renderStatusLine } from "./renderer.js";
import { openWorkflowDatabase, routeExternalRunTransition } from "../../lib/workflow-store.mjs";
import type {
	ExecFn,
	MonitorConfig,
	MonitorState,
	O11yCapability,
	RunInfo,
} from "./types.js";

function formatMs(ms: number): string {
	if (ms < 1000) return `${ms}ms`;
	return `${(ms / 1000).toFixed(1)}s`;
}

function formatChars(chars: number): string {
	if (chars < 1000) return `${chars} chars`;
	if (chars < 100_000) return `${(chars / 1000).toFixed(1)}K chars`;
	return `${(chars / 1000).toFixed(0)}K chars`;
}

function formatChecksSummary(o11y: { checksPerformed?: Array<{ check: string; status: string; detail: string }>; findings?: any[] }): string {
	const checks = o11y.checksPerformed ?? [];
	if (checks.length === 0) return "No checks were performed.";

	return checks.map((c) => `• ${c.detail}`).join("\n");
}

export function externalRunStatus(run: RunInfo): string {
	if (run.status !== "completed") return run.status === "queued" ? "queued" : "running";
	switch (run.conclusion) {
		case "success": return "passed";
		case "failure": return "failed";
		case "cancelled": return "cancelled";
		case "timed_out": return "timed-out";
		case "action_required": return "needs-attention";
		case "skipped": return "skipped";
		default: return "completed";
	}
}

function makeExec(pi: ExtensionAPI): ExecFn {
	return async (cmd, args, opts) => {
		const result = await pi.exec(cmd, args, { timeout: opts?.timeout });
		return { stdout: result.stdout, stderr: result.stderr, code: result.code ?? 0 };
	};
}

export class ChangeMonitor {
	private state: MonitorState;
	private pollTimer: ReturnType<typeof setInterval> | null = null;
	private pollInFlight = false;
	private soakTimer: ReturnType<typeof setTimeout> | null = null;
	private abortController = new AbortController();
	private octokit: Octokit;
	private widgetExpanded = false;
	private widgetTimer: ReturnType<typeof setInterval> | null = null;
	private rawMonitoringYaml: string | null = null;

	constructor(
		private pi: ExtensionAPI,
		private ctx: ExtensionContext,
		private config: MonitorConfig,
		private o11yCapabilities: O11yCapability[] = [],
	) {
		this.octokit = createOctokit();
		this.state = {
			phase: "idle",
			owner: "",
			repo: "",
			runs: [],
			retryCount: 0,
			maxRetries: config.maxRetries,
			pollIntervalMs: config.pollIntervalMs,
			soakTimeMs: config.soakTimeMs,
			o11yCapabilities,
			startedAt: Date.now(),
		};
	}

	// ---- Lifecycle ----

	async startPRMonitor(prNumber?: number): Promise<{ started: boolean; error?: string }> {
		const exec = makeExec(this.pi);

		try {
			const { owner, repo } = await detectRepo(exec);
			await assertBuildkiteAvailable(exec);
			this.state.owner = owner;
			this.state.repo = repo;

			let pr;
			if (prNumber) {
				pr = await getPR(this.octokit, owner, repo, { prNumber });
			} else {
				const branch = await getCurrentBranch(exec);
				pr = await getPR(this.octokit, owner, repo, { branch });
			}

			this.state.prNumber = pr.number;
			this.state.prUrl = pr.url;
			this.state.prTitle = pr.title;
			this.state.prBody = pr.body;
			this.state.baseBranch = pr.baseBranch;
			this.state.headSha = pr.headSha;
			this.state.phase = "pr_ci";
			this.state.startedAt = Date.now();

			this.ctx.ui.notify(`👁 Watching Buildkite for PR #${pr.number}: ${pr.title}`, "info");
			this.startPolling();
			this.updateUI();
			this.persistState();
			this.state.lastPollAt = Date.now();
			return { started: true };
		} catch (err: any) {
			const message = err instanceof Error ? err.message : String(err);
			this.ctx.ui.notify(`Failed to start PR monitor: ${message}`, "error");
			return { started: false, error: message };
		}
	}

	async startPostMergeMonitor(mergeSha?: string): Promise<void> {
		const exec = makeExec(this.pi);

		try {
			await assertBuildkiteAvailable(exec);
			if (!this.state.owner) {
				const { owner, repo } = await detectRepo(exec);
				this.state.owner = owner;
				this.state.repo = repo;
			}

			if (mergeSha) {
				this.state.mergeSha = mergeSha;
			} else if (!this.state.mergeSha) {
				// Try to get from PR
				if (this.state.prNumber) {
					const pr = await getPR(this.octokit, this.state.owner, this.state.repo, {
						prNumber: this.state.prNumber,
					});
					if (pr.merged && pr.mergeCommitSha) {
						this.state.mergeSha = pr.mergeCommitSha;
					} else {
						this.ctx.ui.notify("PR is not merged yet", "error");
						return;
					}
				} else {
					this.ctx.ui.notify("No merge SHA available", "error");
					return;
				}
			}

			// Build monitoring brief at transition point
			await this.buildBrief();

			this.state.phase = "post_merge_ci";
			this.state.runs = [];
			this.state.retryCount = 0;
			this.state.startedAt = Date.now();

			this.stopPolling();
			this.startPolling();
			this.updateUI();
			this.persistState();

			this.ctx.ui.notify(
				`🚀 Monitoring post-merge Buildkite for ${this.state.mergeSha?.slice(0, 7)}`,
				"info",
			);
		this.state.lastPollAt = Date.now();
		} catch (err: any) {
			this.ctx.ui.notify(`Failed to start post-merge monitor: ${err.message}`, "error");
		}
	}

	stop(): void {
		this.stopWidgetTimer();
		this.stopPolling();
		if (this.soakTimer) {
			clearTimeout(this.soakTimer);
			this.soakTimer = null;
		}
		this.abortController.abort();
		this.abortController = new AbortController();
		this.state.phase = "idle";
		this.ctx.ui.setStatus("change-lifecycle", undefined);
		this.ctx.ui.setWidget("change-lifecycle", undefined);
	}

	// ---- Polling ----

	private startPolling(): void {
		this.stopPolling();
		// Do an immediate poll, then schedule
		this.poll().catch((err) => {
			console.error("[change-lifecycle] poll error:", err);
		});
		this.pollTimer = setInterval(() => {
			this.poll().catch((err) => {
				console.error("[change-lifecycle] poll error:", err);
			});
		}, this.state.pollIntervalMs);
	}

	private stopPolling(): void {
		if (this.pollTimer) {
			clearInterval(this.pollTimer);
			this.pollTimer = null;
		}
	}

	private routeBuildkiteRuns(runs: RunInfo[]): void {
		if (!runs.length) return;
		let database;
		try {
			database = openWorkflowDatabase();
			for (const run of runs) {
				routeExternalRunTransition(database, {
					provider: "buildkite",
					runId: String(run.id),
					status: externalRunStatus(run),
					url: run.url,
					goalId: process.env.PI_GOAL_ID,
					workspaceId: process.env.CMUX_WORKSPACE_ID,
					sessionId: this.ctx.sessionManager.getSessionId(),
					sourceSurfaceId: process.env.CMUX_SURFACE_ID,
				});
			}
		} catch (error) {
			console.error("[change-lifecycle] external-run routing error:", error);
		} finally {
			database?.close();
		}
	}

	private async poll(): Promise<void> {
		if (this.abortController.signal.aborted || this.pollInFlight) return;
		this.pollInFlight = true;

		const { owner, repo, prNumber, headSha, mergeSha } = this.state;

		try {
			if (this.state.phase === "pr_ci") {
				// Check if PR has been merged or head SHA changed (new push)
				if (prNumber) {
					const pr = await getPR(this.octokit, owner, repo, { prNumber });

					if (pr.merged && pr.mergeCommitSha) {
						this.ctx.ui.notify(
							`🔀 PR #${prNumber} merged — switching to post-merge CI monitoring`,
							"info",
						);
						this.state.mergeSha = pr.mergeCommitSha;
						await this.buildBrief();
						this.state.phase = "post_merge_ci";
						this.state.runs = [];
						this.state.retryCount = 0;
						this.persistState();
						this.updateUI();
						return;
					}

					if (pr.state === "closed" && !pr.merged) {
						this.ctx.ui.notify(`❌ PR #${prNumber} was closed without merging`, "warning");
						this.stop();
						return;
					}

					// Detect new pushes — update head SHA if it changed
					if (pr.headSha !== this.state.headSha) {
						const oldSha = this.state.headSha?.slice(0, 7) ?? "???";
						const newSha = pr.headSha.slice(0, 7);
						this.ctx.ui.notify(
							`🔄 PR #${prNumber} updated: ${oldSha} → ${newSha} — resetting CI status`,
							"info",
						);
						// Keep old build names but reset to pending so the widget
						// shows expected pipelines while Buildkite creates new builds
						this.state.runs = this.state.runs.map((r) => ({
							...r,
							status: "pending" as const,
							conclusion: null,
							headSha: pr.headSha,
							startedAt: new Date().toISOString(),
							updatedAt: new Date().toISOString(),
						}));
						this.state.headSha = pr.headSha;
						this.state.retryCount = 0;
						this.persistState();
						this.updateUI();
					}
				}

				// Buildkite is the source of truth for CI on the current head SHA.
				if (this.state.headSha) {
					const runs = await getBuildkiteBuilds(makeExec(this.pi), this.state.headSha);
					// Keep placeholders while Buildkite creates builds for a newly pushed SHA.
					if (runs.length > 0) {
						this.state.runs = runs;
						this.routeBuildkiteRuns(runs);
						this.updateUI();

						if (allRunsComplete(runs)) {
							await this.onAllRunsComplete(runs);
						}
					}
				}
			} else if (this.state.phase === "post_merge_ci") {
				if (mergeSha) {
					const runs = await getBuildkiteBuilds(makeExec(this.pi), mergeSha);
					this.state.runs = runs;
					this.routeBuildkiteRuns(runs);
					this.updateUI();

					if (allRunsComplete(runs) && runs.length > 0) {
						await this.onAllRunsComplete(runs);
					}
				}
			}
		this.state.lastPollAt = Date.now();
		} catch (err: any) {
			// Transient error — log but don't stop polling
			console.error("[change-lifecycle] poll error:", err.message);
		} finally {
			this.pollInFlight = false;
		}
	}

	// ---- CI Completion Handlers ----

	private async onAllRunsComplete(runs: RunInfo[]): Promise<void> {
		const failed = anyRunsFailed(runs);

		if (failed.length === 0) {
			await this.onCISuccess();
		} else {
			await this.onCIFailure(failed);
		}
	}

	private async onCISuccess(): Promise<void> {
		if (this.state.phase === "pr_ci") {
			// Only notify once per SHA — we keep polling for merge
			if (this.state.ciPassedSha === this.state.headSha) return;
			this.state.ciPassedSha = this.state.headSha;
			this.ctx.ui.notify(`✅ PR #${this.state.prNumber} — all Buildkite builds passed`, "info");
			this.pi.sendMessage(
				{
					customType: "change-lifecycle",
					content: `✅ PR #${this.state.prNumber} Buildkite passed — all ${this.state.runs.length} builds green.`,
					display: true,
					details: { allPassed: true, phase: "pr_ci" },
				},
				{ triggerTurn: false },
			);
			// Stay in pr_ci — continue polling for merge
		} else if (this.state.phase === "post_merge_ci") {
			this.ctx.ui.notify(
				`✅ Post-merge Buildkite passed — starting o11y soak (${this.state.soakTimeMs / 60_000}m)`,
				"info",
			);
			await this.startO11ySoak();
		}
	}

	private subagentProgress(label: string): (event: SubagentProgress) => void {
		return (event) => {
			const theme = this.ctx.ui.theme;
			switch (event.type) {
				case "started":
					this.state.subagentStatus = `starting ${event.model}...`;
					break;
				case "assistant_text":
					// The subagent's own description of what it's doing
					this.state.subagentStatus = event.detail;
					break;
				case "tool_call":
					this.state.subagentStatus = event.detail;
					break;
				case "done":
					this.state.subagentStatus = `done (${formatMs(event.durationMs ?? 0)})`;
					break;
				default:
					return;
			}
			this.ctx.ui.setStatus("change-lifecycle", theme.fg("warning", `🔍 ${label}: ${this.state.subagentStatus}`));
			this.updateUI();
		};
	}

	private async onCIFailure(failedRuns: RunInfo[]): Promise<void> {
		this.stopPolling();

		const exec = makeExec(this.pi);

		// Buildkite does not expose GitHub annotations; use pipeline history first.
		const { annotations: quickAnnotations } = await getBuildkiteFailureContext(exec, failedRuns);

		let recentMainRuns: RunInfo[] = [];
		try {
			if (failedRuns.length > 0) {
				recentMainRuns = await getRecentBuildkiteBuilds(
					exec,
					failedRuns[0],
					this.state.baseBranch ?? "main",
				);
			}
		} catch { /* ignore — history is best-effort */ }

		const flaky = assessFlakiness(quickAnnotations, recentMainRuns);

		if (flaky.isFlaky && this.state.retryCount < this.state.maxRetries) {
			// Retry flaky failures
			this.state.retryCount++;
			const reasons = flaky.reasons.join("; ");
			this.ctx.ui.notify(
				`🔄 Flaky failure detected (${reasons}) — retrying ${this.state.retryCount}/${this.state.maxRetries}`,
				"warning",
			);

			for (const run of failedRuns) {
				try {
					await retryBuildkiteBuild(exec, run);
					this.state.lastPollAt = Date.now();
				} catch (err: any) {
					console.error(`[change-lifecycle] Buildkite retry failed for ${run.id}:`, err.message);
				}
			}

			this.persistState();
			// Resume polling — the rebuild will become the newest pipeline build
			this.startPolling();
			return;
		}

		// Real failure or retries exhausted — gather failure context and analyze
		const failedNames = failedRuns.map((r) => r.name).join(", ");
		this.ctx.ui.notify(
			`🔍 Analyzing CI failure (${failedRuns.length} failed runs: ${failedNames})...`,
			"info",
		);

		// Tier 1: Buildkite job/step structure (no logs yet)
		const t0 = Date.now();
		this.ctx.ui.setStatus("change-lifecycle",
			this.ctx.ui.theme.fg("warning", "🔍 fetching Buildkite job structure..."));
		let failureCtx = await getBuildkiteFailureContext(exec, failedRuns);

		const annotCount = failureCtx.annotations.length;
		const jobCount = failureCtx.failedRuns.reduce((sum, r) => sum + r.jobs.length, 0);
		this.ctx.ui.notify(
			`🔍 Found ${jobCount} failed Buildkite jobs${annotCount ? ` and ${annotCount} annotations` : ""} — running triage...`,
			"info",
		);

		let analysis = await analyzeFailure({
			failureContext: failureCtx,
			prTitle: this.state.prTitle,
			prBody: this.state.prBody,
			cwd: this.ctx.cwd,
			signal: this.abortController.signal,
			model: this.config.analyzerModel,
			onProgress: this.subagentProgress("CI triage"),
		});

		const triageMs = Date.now() - t0;

		// Tier 2: escalate with logs if triage was unsure
		if (analysis.suggestedAction === "investigate" && analysis.confidence < 0.5) {
			this.ctx.ui.notify(
				`🔍 Triage unsure (confidence: ${analysis.confidence}, ${formatMs(triageMs)}) — fetching logs and escalating to Sonnet...`,
				"info",
			);

			const logT0 = Date.now();
			this.ctx.ui.setStatus("change-lifecycle",
				this.ctx.ui.theme.fg("warning", "🔍 downloading failed job logs..."));
			failureCtx = await getBuildkiteFailureContext(
				exec,
				failedRuns,
				{ includeLogs: true, maxLogBytes: 50_000 },
			);
			const logSize = failureCtx.failedLogs?.length ?? 0;
			this.ctx.ui.notify(
				`🔍 Logs downloaded (${formatChars(logSize)}, ${formatMs(Date.now() - logT0)}) — running Sonnet analysis...`,
				"info",
			);

			analysis = await analyzeFailure({
				failureContext: failureCtx,
				prTitle: this.state.prTitle,
				prBody: this.state.prBody,
				cwd: this.ctx.cwd,
				signal: this.abortController.signal,
				model: "claude-sonnet-4-6",
				onProgress: this.subagentProgress("CI deep analysis"),
			});
		}

		const totalMs = Date.now() - t0;
		this.ctx.ui.notify(
			`🔍 Analysis complete (${formatMs(totalMs)}, model: ${analysis._meta.model})`,
			"info",
		);

		this.state.lastAnalysis = analysis;
		this.persistState();
		this.updateUI();

		// Notify main agent
		const phase = this.state.phase === "pr_ci" ? "PR" : "Post-merge";
		const actionEmoji = analysis.suggestedAction === "fix" ? "🔧" : analysis.suggestedAction === "retry" ? "🔄" : "🔍";
		const summary = `${actionEmoji} ${phase} Buildkite failed: ${analysis.rootCause}`;

		this.pi.sendMessage(
			{
				customType: "change-lifecycle",
				content: summary,
				display: true,
				details: {
					isFailure: true,
					phase: this.state.phase,
					analysis,
					failedRuns: failedRuns.map((r) => ({ name: r.name, url: r.url, conclusion: r.conclusion })),
					timing: { totalMs, haikuMs: triageMs },
				},
			},
			{ triggerTurn: true },
		);

		if (flaky.isFlaky && this.state.retryCount >= this.state.maxRetries) {
			this.ctx.ui.notify(
				`⚠️ Flaky retries exhausted (${this.state.retryCount}/${this.state.maxRetries})`,
				"warning",
			);
		}
	}

	// ---- O11y Soak ----

	private async startO11ySoak(): Promise<void> {
		this.stopPolling();
		this.state.phase = "observability";
		this.state.runs = [];
		this.state.subagentStatus = undefined;
		this.state.soakStartedAt = Date.now();
		this.persistState();
		this.updateUI();

		// Update widget periodically during soak
		const soakWidgetTimer = setInterval(() => {
			if (this.state.phase !== "observability") {
				clearInterval(soakWidgetTimer);
				return;
			}
			this.updateUI();
		}, 10_000);

		this.soakTimer = setTimeout(async () => {
			clearInterval(soakWidgetTimer);
			await this.onSoakComplete();
		}, this.state.soakTimeMs);
	}

	private async onSoakComplete(): Promise<void> {
		if (this.abortController.signal.aborted) return;

		const hasCapabilities = this.o11yCapabilities.length > 0;
		const hasBrief = this.state.monitoringBrief && this.state.monitoringBrief.services.length > 0;

		if (!hasCapabilities && !hasBrief) {
			this.ctx.ui.notify(
				"✅ Post-merge CI passed. No o11y integrations configured — skipping health check.",
				"info",
			);
			this.pi.sendMessage(
				{
					customType: "change-lifecycle",
					content: "✅ Post-merge CI passed. No o11y integrations found. Consider adding `.pi/monitoring.yaml`.",
					display: true,
					details: { allPassed: true, phase: "post_merge_ci" },
				},
				{ triggerTurn: false },
			);
			this.stop();
			return;
		}

		const capPlatforms = [...new Set(this.o11yCapabilities.map((c) => c.platform))];
		const serviceNames = (this.state.monitoringBrief?.services ?? []).map((s) => s.name);
		this.ctx.ui.notify(
			`📊 Running o11y health check (platforms: ${capPlatforms.join(", ") || "none"}, services: ${serviceNames.join(", ") || "auto-detect"})...`,
			"info",
		);

		const soakMinutes = Math.ceil(this.state.soakTimeMs / 60_000);

		const o11y = await checkO11yHealth({
			brief: this.state.monitoringBrief ?? {
				services: [],
				changedFiles: [],
				prTitle: this.state.prTitle ?? "",
				prBody: this.state.prBody ?? "",
				configSource: "none",
			},
			capabilities: this.o11yCapabilities,
			mergeSha: this.state.mergeSha ?? "unknown",
			soakMinutes,
			rawMonitoringYaml: this.rawMonitoringYaml,
			cwd: this.ctx.cwd,
			signal: this.abortController.signal,
			model: this.config.o11yModel,
			onProgress: this.subagentProgress("o11y check"),
		});

		this.ctx.ui.notify("📊 O11y check complete", "info");

		this.state.lastO11yAnalysis = o11y;
		this.persistState();

		// Build a summary of what was actually checked
		const checksSummary = formatChecksSummary(o11y);

		if (o11y.overallStatus === "healthy") {
			this.ctx.ui.notify("✅ Change landed clean — o11y looks healthy", "info");
			this.pi.sendMessage(
				{
					customType: "change-lifecycle",
					content: `✅ Change landed clean — CI passed and o11y healthy.\n\n${checksSummary}`,
					display: true,
					details: { allPassed: true, phase: "observability", o11y },
				},
				{ triggerTurn: false },
			);
		} else {
			const severityEmoji: Record<string, string> = { minor: "🟡", major: "🟠", critical: "🔴" };
			const emoji = severityEmoji[o11y.severity] ?? "⚠️";
			this.ctx.ui.notify(
				`${emoji} O11y: ${o11y.overallStatus} (${o11y.severity})`,
				o11y.severity === "critical" ? "error" : "warning",
			);
			this.pi.sendMessage(
				{
					customType: "change-lifecycle",
					content: `${emoji} Post-merge o11y: ${o11y.overallStatus} (${o11y.severity})\n\n${checksSummary}\n\n${o11y.recommendation}`,
					display: true,
					details: { isFailure: true, phase: "observability", o11y },
				},
				{ triggerTurn: true },
			);
		}

		this.stop();
	}

	// ---- Monitoring brief ----

	private async buildBrief(): Promise<void> {
		if (!this.state.prNumber) return;

		try {
			const exec = makeExec(this.pi);
			const prFiles = await getPRFiles(
				this.octokit, this.state.owner, this.state.repo, this.state.prNumber,
			);
			const inferredServices = inferServicesFromFiles(prFiles);
			const scanResult = await scanMonitoringConfig(exec, this.ctx.cwd, prFiles);
			this.rawMonitoringYaml = scanResult.rawYaml;

			const prInfo = {
				number: this.state.prNumber,
				url: this.state.prUrl ?? "",
				title: this.state.prTitle ?? "",
				body: this.state.prBody ?? "",
				headSha: this.state.headSha ?? "",
				baseBranch: "",
				state: "closed" as const,
				merged: true,
				mergeCommitSha: this.state.mergeSha ?? null,
			};

			this.state.monitoringBrief = buildMonitoringBrief(
				prInfo, prFiles, scanResult, inferredServices,
			);
		this.state.lastPollAt = Date.now();
		} catch (err: any) {
			console.error("[change-lifecycle] buildBrief error:", err.message);
		}
	}

	// ---- UI ----

	updateUI(): void {
		if (this.state.phase === "idle") {
			this.stopWidgetTimer();
			this.ctx.ui.setWidget("change-lifecycle", undefined);
			this.ctx.ui.setStatus("change-lifecycle", undefined);
			return;
		}

		const lines = this.widgetExpanded
			? renderMonitorWidgetExpanded(this.state, this.ctx.ui.theme)
			: renderMonitorWidgetMinimized(this.state, this.ctx.ui.theme);
		this.ctx.ui.setWidget("change-lifecycle", lines);

		const status = renderStatusLine(this.state, this.ctx.ui.theme);
		this.ctx.ui.setStatus("change-lifecycle", status || undefined);

		// Run a fast widget refresh for the spinner while runs are in-progress
		const hasInProgress = this.state.runs.some((r) => r.status !== "completed");
		if (hasInProgress && !this.widgetTimer) {
			this.widgetTimer = setInterval(() => {
				const lines = this.widgetExpanded
					? renderMonitorWidgetExpanded(this.state, this.ctx.ui.theme)
					: renderMonitorWidgetMinimized(this.state, this.ctx.ui.theme);
				this.ctx.ui.setWidget("change-lifecycle", lines);
			}, 200);
		} else if (!hasInProgress && this.widgetTimer) {
			this.stopWidgetTimer();
		}
	}

	private stopWidgetTimer(): void {
		if (this.widgetTimer) {
			clearInterval(this.widgetTimer);
			this.widgetTimer = null;
		}
	}
	toggleWidgetMode(): void {
		this.widgetExpanded = !this.widgetExpanded;
		this.updateUI();
	}

	isExpanded(): boolean {
		return this.widgetExpanded;
	}

	private persistState(): void {
		this.pi.appendEntry("change-lifecycle-state", this.state);
	}

	// ---- State access ----

	getState(): MonitorState {
		return this.state;
	}

	restoreState(saved: MonitorState): void {
		this.state = saved;
		this.o11yCapabilities = saved.o11yCapabilities ?? [];

		if (saved.phase === "pr_ci" || saved.phase === "post_merge_ci") {
			// Session entries from the previous implementation contain GitHub Actions runs.
			// Do not display or use them while waiting for the first Buildkite poll.
			const buildkiteRuns = saved.runs.filter((run) => run.provider === "buildkite");
			if (buildkiteRuns.length !== saved.runs.length) {
				this.state.runs = buildkiteRuns;
				this.state.ciPassedSha = undefined;
			}
			this.startPolling();
			this.updateUI();
		} else if (saved.phase === "observability" && saved.soakStartedAt) {
			const elapsed = Date.now() - saved.soakStartedAt;
			const remaining = Math.max(0, saved.soakTimeMs - elapsed);
			if (remaining > 0) {
				this.state.phase = "observability";
				this.soakTimer = setTimeout(() => this.onSoakComplete(), remaining);
				this.updateUI();
			} else {
				this.onSoakComplete();
			}
		}
	}
}
