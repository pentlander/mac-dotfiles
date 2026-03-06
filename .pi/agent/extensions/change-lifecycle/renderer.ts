import { Container, Markdown, Text } from "@mariozechner/pi-tui";
import { getMarkdownTheme } from "@mariozechner/pi-coding-agent";
import type { MonitorState, RunInfo } from "./types.js";

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
function spinner(): string {
	return SPINNER_FRAMES[Math.floor(Date.now() / 200) % SPINNER_FRAMES.length];
}


function elapsed(since: number): string {
	const sec = Math.floor((Date.now() - since) / 1000);
	if (sec < 60) return `${sec}s`;
	const min = Math.floor(sec / 60);
	const rem = sec % 60;
	return `${min}m ${rem.toString().padStart(2, "0")}s`;
}

function runIcon(run: RunInfo, themeFg: (c: string, t: string) => string): string {
	if (run.status !== "completed") return themeFg("warning", spinner());
	switch (run.conclusion) {
		case "success": return themeFg("success", "✓");
		case "failure": return themeFg("error", "✗");
		case "cancelled": return themeFg("muted", "⊘");
		case "timed_out": return themeFg("error", "⏰");
		default: return themeFg("muted", "?");
	}
}

function runDuration(run: RunInfo): string {
	if (!run.startedAt) return "";
	const start = new Date(run.startedAt).getTime();
	const end = run.status === "completed" ? new Date(run.updatedAt).getTime() : Date.now();
	const sec = Math.floor((end - start) / 1000);
	if (sec < 60) return `${sec}s`;
	const min = Math.floor(sec / 60);
	const rem = sec % 60;
	return `${min}m ${rem.toString().padStart(2, "0")}s`;
}

function runSortKey(run: RunInfo): number {
	// Failures first, then in-progress, then success, then others
	if (run.status !== "completed") return 1;
	switch (run.conclusion) {
		case "failure": return 0;
		case "timed_out": return 0;
		case "success": return 2;
		case "cancelled": return 3;
		default: return 2;
	}
}

function ago(ts: number | undefined): string {
	if (!ts) return "";
	const sec = Math.floor((Date.now() - ts) / 1000);
	if (sec < 5) return "just now";
	if (sec < 60) return `${sec}s ago`;
	const min = Math.floor(sec / 60);
	return `${min}m ago`;
}

function headerLine(
	state: MonitorState,
	theme: { fg: (color: string, text: string) => string; bold: (text: string) => string },
): string {
	const phaseIcons: Record<string, string> = {
		pr_ci: "👁",
		post_merge_ci: "🚀",
		observability: "📊",
		idle: "💤",
	};
	const icon = phaseIcons[state.phase] ?? "?";
	const age = elapsed(state.startedAt);

	const poll = state.lastPollAt ? theme.fg("muted", `updated ${ago(state.lastPollAt)}`) : "";

	if (state.phase === "pr_ci") {
		const prLabel = state.prNumber ? `PR #${state.prNumber}` : "Unknown PR";
		return `${icon} ${theme.bold(prLabel)} — CI (${age}) ${poll}`;
	} else if (state.phase === "post_merge_ci") {
		const sha = state.mergeSha?.slice(0, 7) ?? "???";
		return `${icon} Post-merge — ${sha} (${age}) ${poll}`;
	} else if (state.phase === "observability") {
		const sha = state.mergeSha?.slice(0, 7) ?? "???";
		return `${icon} O11y check — ${sha} (${age}) ${poll}`;
	}
	return "";
}

function countsSummary(
	runs: RunInfo[],
	theme: { fg: (color: string, text: string) => string },
): string {
	const passed = runs.filter((r) => r.conclusion === "success").length;
	const failed = runs.filter((r) => r.conclusion === "failure" || r.conclusion === "timed_out").length;
	const pending = runs.filter((r) => r.status !== "completed").length;
	const total = runs.length;

	const parts: string[] = [];
	if (passed > 0) parts.push(theme.fg("success", `${passed}✓`));
	if (failed > 0) parts.push(theme.fg("error", `${failed}✗`));
	if (pending > 0) parts.push(theme.fg("warning", `${pending}⏳`));
	return `${parts.join(" ")}${total > 0 ? theme.fg("muted", ` / ${total}`) : ""}`;
}

// ---- Minimized: single summary line ----

export function renderMonitorWidgetMinimized(
	state: MonitorState,
	theme: { fg: (color: string, text: string) => string; bold: (text: string) => string },
): string[] {
	const header = headerLine(state, theme);
	let line = header;

	if (state.runs.length > 0) {
		line += `  ${countsSummary(state.runs, theme)}`;
		if (state.retryCount > 0) {
			line += `  ${theme.fg("warning", `🔄${state.retryCount}`)}`;
		}
	}

	if (state.phase === "observability" && state.soakStartedAt) {
		const remaining = Math.max(0, state.soakTimeMs - (Date.now() - state.soakStartedAt));
		if (remaining > 0) {
			const min = Math.floor(remaining / 60_000);
			const sec = Math.ceil((remaining % 60_000) / 1000);
			line += `  ${theme.fg("accent", `${spinner()} soak ${min}m ${sec}s`)}`;
		} else if (state.subagentStatus) {
			line += `  ${theme.fg("accent", `${spinner()} ${state.subagentStatus}`)}`;
		} else {
			line += `  ${theme.fg("accent", `${spinner()} starting o11y check...`)}`;
		}
	}

	return [line];
}

// ---- Expanded: full list, failures first ----

export function renderMonitorWidgetExpanded(
	state: MonitorState,
	theme: { fg: (color: string, text: string) => string; bold: (text: string) => string },
): string[] {
	const lines: string[] = [];
	lines.push(headerLine(state, theme));

	if (state.runs.length > 0) {
		const sorted = [...state.runs].sort((a, b) => runSortKey(a) - runSortKey(b));
		for (const run of sorted) {
			const ri = runIcon(run, theme.fg.bind(theme));
			const dur = runDuration(run);
			let line = `  ${ri} ${run.name}`;
			if (dur) line += `  ${theme.fg("muted", dur)}`;
			if (run.status !== "completed") {
				line += `  ${theme.fg("warning", run.status)}`;
			}
			lines.push(line);
		}
	}

	if (state.retryCount > 0) {
		lines.push(
			`  ${theme.fg("warning", `🔄 Retried ${state.retryCount}/${state.maxRetries} (flaky)`)}`,
		);
	}

	if (state.phase === "observability" && state.soakStartedAt) {
		const soakElapsed = Date.now() - state.soakStartedAt;
		const soakRemaining = Math.max(0, state.soakTimeMs - soakElapsed);
		if (soakRemaining > 0) {
			const remainSec = Math.ceil(soakRemaining / 1000);
			const min = Math.floor(remainSec / 60);
			const sec = remainSec % 60;
			lines.push(`  ${theme.fg("accent", `${spinner()} soak: ${min}m ${sec}s remaining`)}`);
		} else if (state.subagentStatus) {
			lines.push(`  ${theme.fg("accent", `${spinner()} ${state.subagentStatus}`)}`);
		} else {
			lines.push(`  ${theme.fg("accent", `${spinner()} starting o11y check...`)}`);
		}
	}

	return lines;
}

export function renderStatusLine(
	state: MonitorState,
	theme: { fg: (color: string, text: string) => string },
): string {
	if (state.phase === "idle") return "";

	const passed = state.runs.filter((r) => r.conclusion === "success").length;
	const total = state.runs.length;

	switch (state.phase) {
		case "pr_ci":
			return theme.fg("accent", `👁 PR#${state.prNumber ?? "?"} ${passed}/${total}✓`);
		case "post_merge_ci":
			return theme.fg("accent", `🚀 post-merge ${passed}/${total}✓`);
		case "observability": {
			if (state.soakStartedAt) {
				const remaining = Math.max(0, state.soakTimeMs - (Date.now() - state.soakStartedAt));
				if (remaining > 0) {
					const min = Math.ceil(remaining / 60_000);
					return theme.fg("accent", `📊 o11y: soaking (${min}m)`);
				}
			}
			return theme.fg("accent", "📊 o11y: checking...");
		}
		default:
			return "";
	}
}

export function renderChangeLifecycleMessage(
	message: any,
	options: { expanded: boolean },
	theme: any,
): any {
	const details = message.details ?? {};
	const content = message.content ?? "";

	if (!options.expanded) {
		const severity = details.severity;
		let icon = "ℹ️";
		if (severity === "critical" || severity === "major") icon = "🔴";
		else if (severity === "minor" || severity === "degraded") icon = "🟡";
		else if (details.overallStatus === "healthy" || details.allPassed) icon = "✅";
		else if (details.isFailure) icon = "❌";

		return new Text(`${icon} ${content}`, 0, 0);
	}

	const container = new Container();
	const mdTheme = getMarkdownTheme();

	if (details.analysis) {
		container.addChild(new Markdown(
			`## CI Failure Analysis\n\n` +
			`**Root cause**: ${details.analysis.rootCause}\n\n` +
			`**Flaky**: ${details.analysis.isFlaky ? "Yes" : "No"} (confidence: ${details.analysis.confidence})\n\n` +
			`**Suggested action**: ${details.analysis.suggestedAction}\n\n` +
			(details.analysis.keyExcerpts?.length
				? `**Key excerpts**:\n${details.analysis.keyExcerpts.map((e: string) => `- ${e}`).join("\n")}\n\n`
				: "") +
			(details.analysis.affectedFiles?.length
				? `**Affected files**: ${details.analysis.affectedFiles.join(", ")}\n`
				: ""),
			0, 0, mdTheme,
		));
	}

	if (details.o11y) {
		let md = `## O11y Health Check\n\n`;
		md += `**Status**: ${details.o11y.overallStatus} (severity: ${details.o11y.severity})\n\n`;
		if (details.o11y.findings?.length) {
			md += "**Findings**:\n";
			for (const f of details.o11y.findings) {
				md += `- **${f.source}/${f.metric}**: ${f.description} `;
				md += `(${f.currentValue}${f.baselineValue ? ` vs baseline ${f.baselineValue}` : ""})\n`;
				if (f.sampleErrors?.length) {
					for (const e of f.sampleErrors.slice(0, 3)) {
						md += `  - \`${e}\`\n`;
					}
				}
			}
			md += "\n";
		}
		md += `**Recommendation**: ${details.o11y.recommendation}\n`;
		if (details.o11y.dashboardLinks?.length) {
			md += `\n**Dashboards**: ${details.o11y.dashboardLinks.join(", ")}\n`;
		}
		container.addChild(new Markdown(md, 0, 0, mdTheme));
	}

	if (container.children.length === 0) {
		container.addChild(new Text(content, 0, 0));
	}

	return container;
}
