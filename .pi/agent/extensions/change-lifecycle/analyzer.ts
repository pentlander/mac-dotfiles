import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
	FailureAnalysis,
	FailureContext,
	MonitoringBrief,
	O11yAnalysis,
	O11yCapability,
	RunInfo,
} from "./types.js";

// ---- Shared subagent runner ----

interface SubagentResult {
	output: string;
	exitCode: number;
	stderr: string;
	/** Wall-clock duration in ms */
	durationMs: number;
	/** Number of assistant turns the subagent took */
	turns: number;
	/** Number of tool calls the subagent made */
	toolCalls: number;
}

type ProgressCallback = (event: SubagentProgress) => void;

export interface SubagentProgress {
	type: "started" | "tool_call" | "assistant_text" | "done";
	model?: string;
	taskSizeChars?: number;
	/** For tool_call: what the subagent is executing */
	detail?: string;
	durationMs?: number;
	turns?: number;
	toolCalls?: number;
}

function writeTemp(name: string, content: string): { dir: string; file: string } {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-change-lifecycle-"));
	const file = path.join(dir, name);
	fs.writeFileSync(file, content, { encoding: "utf-8", mode: 0o600 });
	return { dir, file };
}

function cleanTemp(dir: string, file: string): void {
	try { fs.unlinkSync(file); } catch { /* */ }
	try { fs.rmdirSync(dir); } catch { /* */ }
}

function summarizeToolCall(toolName: string, args: any): string {
	if (toolName === "bash" && args?.command) {
		const cmd = String(args.command).trim();
		// Extract the meaningful part of the command
		if (cmd.includes("kubectl")) return `kubectl: ${cmd.slice(0, 100)}`;
		if (cmd.includes("datadog") || cmd.includes("dog")) return `datadog: ${cmd.slice(0, 100)}`;
		if (cmd.includes("curl") && cmd.includes("api")) return `API call: ${cmd.slice(0, 100)}`;
		if (cmd.includes("sentry")) return `sentry: ${cmd.slice(0, 100)}`;
		if (cmd.includes("grafana")) return `grafana: ${cmd.slice(0, 100)}`;
		return `$ ${cmd.slice(0, 80)}`;
	}
	if (toolName === "read" && args?.path) return `reading ${args.path}`;
	return toolName;
}

async function spawnSubagent(opts: {
	systemPrompt: string;
	task: string;
	model: string;
	tools?: string[];
	cwd: string;
	signal?: AbortSignal;
	onProgress?: ProgressCallback;
}): Promise<SubagentResult> {
	const startTime = Date.now();
	const args = ["--mode", "json", "-p", "--no-session", "--model", opts.model];
	if (opts.tools?.length) args.push("--tools", opts.tools.join(","));

	let tmpDir: string | null = null;
	let tmpFile: string | null = null;

	opts.onProgress?.({
		type: "started",
		model: opts.model,
		taskSizeChars: opts.task.length,
	});

	try {
		if (opts.systemPrompt.trim()) {
			const tmp = writeTemp("system-prompt.md", opts.systemPrompt);
			tmpDir = tmp.dir;
			tmpFile = tmp.file;
			args.push("--append-system-prompt", tmpFile);
		}

		args.push(opts.task);

		return await new Promise<SubagentResult>((resolve) => {
			const proc = spawn("pi", args, {
				cwd: opts.cwd,
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
			});

			let buffer = "";
			let stderr = "";
			const messages: any[] = [];
			let turns = 0;
			let toolCalls = 0;
			let lastAssistantText = "";

			const processLine = (line: string) => {
				if (!line.trim()) return;
				try {
					const event = JSON.parse(line);

					if (event.type === "message_end" && event.message?.role === "assistant") {
						messages.push(event.message);
					}

					// Track turns
					if (event.type === "turn_start") {
						turns++;
					}

					// Capture assistant text — first line of what it says before a tool call
					// gives us the "what" (e.g. "Let me check the Datadog error rate...")
					if (event.type === "message_update" && event.assistantMessageEvent?.type === "content_block_delta") {
						const delta = event.assistantMessageEvent?.delta;
						if (delta?.type === "text_delta" && delta?.text) {
							lastAssistantText += delta.text;
							// Emit on first sentence/line
							const firstLine = lastAssistantText.split(/[.\n]/)[0]?.trim();
							if (firstLine && firstLine.length > 10 && (delta.text.includes(".") || delta.text.includes("\n"))) {
								opts.onProgress?.({ type: "assistant_text", detail: firstLine.slice(0, 120) });
							}
						}
					}

					// Track tool calls — extract what's being executed
					if (event.type === "tool_execution_start") {
						toolCalls++;
						lastAssistantText = "";
						const detail = summarizeToolCall(event.toolName, event.args);
						opts.onProgress?.({ type: "tool_call", detail });
					}
				} catch { /* ignore non-JSON */ }
			};

			proc.stdout.on("data", (data: Buffer) => {
				buffer += data.toString();
				const lines = buffer.split("\n");
				buffer = lines.pop() || "";
				for (const line of lines) processLine(line);
			});

			proc.stderr.on("data", (data: Buffer) => {
				stderr += data.toString();
			});

			proc.on("close", (code) => {
				if (buffer.trim()) processLine(buffer);
				const durationMs = Date.now() - startTime;

				// Extract final text from last assistant message
				let output = "";
				for (let i = messages.length - 1; i >= 0; i--) {
					for (const part of messages[i].content ?? []) {
						if (part.type === "text") {
							output = part.text;
							break;
						}
					}
					if (output) break;
				}

				opts.onProgress?.({ type: "done", durationMs, turns, toolCalls });
				resolve({ output, exitCode: code ?? 1, stderr, durationMs, turns, toolCalls });
			});

			proc.on("error", () => {
				const durationMs = Date.now() - startTime;
				resolve({ output: "", exitCode: 1, stderr, durationMs, turns, toolCalls });
			});

			if (opts.signal) {
				const kill = () => {
					proc.kill("SIGTERM");
					setTimeout(() => { if (!proc.killed) proc.kill("SIGKILL"); }, 5000);
				};
				if (opts.signal.aborted) kill();
				else opts.signal.addEventListener("abort", kill, { once: true });
			}
		});
	} finally {
		if (tmpFile && tmpDir) cleanTemp(tmpDir, tmpFile);
	}
}

function extractJson<T>(text: string): T | null {
	// Try to extract a JSON block from the output
	const jsonMatch = text.match(/```(?:json)?\s*\n([\s\S]*?)\n```/) ?? text.match(/(\{[\s\S]*\})/);
	if (!jsonMatch) return null;
	try {
		return JSON.parse(jsonMatch[1]) as T;
	} catch {
		return null;
	}
}

function formatSize(chars: number): string {
	if (chars < 1000) return `${chars} chars`;
	if (chars < 100_000) return `${(chars / 1000).toFixed(1)}K chars`;
	return `${(chars / 1000).toFixed(0)}K chars`;
}

function formatDuration(ms: number): string {
	if (ms < 1000) return `${ms}ms`;
	return `${(ms / 1000).toFixed(1)}s`;
}

// ---- CI Failure Analysis ----

const CI_SYSTEM_PROMPT = `You are a CI failure analyst. You are given:
- Annotations (from ::error::/::warning:: workflow commands) — the most structured signal
- Failed job and step names — what specifically failed
- Optionally, raw job logs — the full error output

Note: $GITHUB_STEP_SUMMARY content is NOT available via the GitHub API.

Analyze the failures and produce ONLY a JSON response (no other text):

\`\`\`json
{
  "rootCause": "brief description of what failed and why",
  "isFlaky": true/false,
  "confidence": 0.0-1.0,
  "suggestedAction": "retry" | "fix" | "investigate",
  "keyExcerpts": ["relevant excerpt 1", "relevant excerpt 2"],
  "affectedFiles": ["path/to/file.ts"]
}
\`\`\`

## Flakiness indicators:
- Timeouts, connection errors, race conditions, non-deterministic ordering
- Test names containing "flaky", "intermittent", "retry"
- Network errors (ECONNRESET, 502/503, socket hang up)

## Real failure indicators:
- Compilation/type errors, assertion failures with clear expected/actual
- Missing imports, syntax errors, lint failures
- Consistent across multiple check runs

If annotations alone are sufficient to determine the root cause, set confidence high.
If only job/step names are available (no annotations, no logs), set confidence low and use "investigate".`;

function buildCITask(opts: {
	failureContext: FailureContext;
	prTitle?: string;
	prBody?: string;
}): string {
	const ctx = opts.failureContext;
	let task = "Analyze the following CI failure:\n\n";

	// Failed runs -> jobs -> steps
	for (const run of ctx.failedRuns) {
		task += `## Workflow: ${run.runName}\n`;
		task += `URL: ${run.runUrl}\n\n`;
		for (const job of run.jobs) {
			task += `### Job: ${job.name} (${job.conclusion})\n`;
			if (job.failedSteps.length > 0) {
				task += "Failed steps:\n";
				for (const step of job.failedSteps) {
					task += `  - Step ${step.number}: ${step.name}\n`;
				}
			}
			task += "\n";
		}
	}

	// Annotations
	if (ctx.annotations.length > 0) {
		task += "## Annotations\n";
		for (const a of ctx.annotations) {
			task += `- ${a.level}: ${a.path}:${a.startLine} — ${a.title}: ${a.message}\n`;
		}
		task += "\n";
	} else {
		task += "## Annotations\nNone available. Use job/step names and logs (if present) to diagnose.\n\n";
	}

	// Raw logs (only on escalation)
	if (ctx.failedLogs) {
		task += `## Raw Failed Job Logs\n\`\`\`\n${ctx.failedLogs}\n\`\`\`\n\n`;
	}

	if (opts.prTitle) {
		task += `## PR Context\nTitle: ${opts.prTitle}\n`;
		if (opts.prBody) task += `Body: ${opts.prBody.slice(0, 500)}\n`;
	}

	return task;
}

export interface AnalyzeFailureOptions {
	failureContext: FailureContext;
	prTitle?: string;
	prBody?: string;
	cwd: string;
	signal?: AbortSignal;
	model?: string;
	onProgress?: ProgressCallback;
}

export async function analyzeFailure(opts: AnalyzeFailureOptions): Promise<FailureAnalysis & { _meta: { durationMs: number; turns: number; toolCalls: number; taskSize: number; model: string } }> {
	const task = buildCITask({ failureContext: opts.failureContext, prTitle: opts.prTitle, prBody: opts.prBody });
	const model = opts.model ?? "claude-haiku-4-5";
	const result = await spawnSubagent({
		systemPrompt: CI_SYSTEM_PROMPT,
		task,
		model,
		cwd: opts.cwd,
		signal: opts.signal,
		onProgress: opts.onProgress,
	});

	const analysis = extractJson<FailureAnalysis>(result.output);
	const meta = { durationMs: result.durationMs, turns: result.turns, toolCalls: result.toolCalls, taskSize: task.length, model };

	if (analysis) return { ...analysis, _meta: meta };

	return {
		rootCause: result.output.slice(0, 500) || "Analysis failed — could not parse subagent output",
		isFlaky: false,
		confidence: 0.1,
		suggestedAction: "investigate",
		keyExcerpts: [],
		affectedFiles: [],
		_meta: meta,
	};
}

// ---- O11y Health Check ----

const O11Y_SYSTEM_PROMPT = `You are a production health analyst. A code change was just merged and deployed.
Your job is to check observability platforms for any regressions caused by the change.

You have access to bash and read tools. Use them to:
1. Query observability platforms for current health metrics
2. Compare to the pre-deployment baseline (last ~1 hour before merge)
3. Look for error rate spikes, latency increases, new alerts, new error types
4. Check application logs for new errors, panics, increased error volume

Available observability integrations will be described in your task.
Use the appropriate CLI tools or APIs based on what's available.

## Log Analysis
In addition to metrics and alerts, check application logs:
- Error volume: count errors post-merge vs equivalent pre-merge window (>2x = red flag)
- New error types: messages/stack traces not seen before the merge (strongest signal)
- Severity escalation: warnings becoming errors, new FATAL/CRITICAL/panic entries
- Keep log output concise: counts + representative samples (max 5), not full dumps

After your analysis, produce ONLY a JSON response (no other text).

IMPORTANT: You MUST list every check you performed in "checksPerformed", even if everything is healthy.
If you couldn't check something, list it with status "unavailable" and explain why.

\`\`\`json
{
  "overallStatus": "healthy" | "degraded" | "regressed" | "unknown",
  "severity": "none" | "minor" | "major" | "critical",
  "checksPerformed": [
    {"check": "Datadog error rate for orchestrator", "status": "ok", "detail": "0.12% (baseline: 0.10%)"},
    {"check": "Datadog p99 latency for orchestrator", "status": "ok", "detail": "45ms (baseline: 42ms)"},
    {"check": "kubectl pod restarts for orchestrator", "status": "ok", "detail": "0 restarts in last 10m"},
    {"check": "Datadog logs for orchestrator", "status": "warning", "detail": "3 new WARN entries, no new errors"},
    {"check": "Sentry error tracking", "status": "unavailable", "detail": "no SENTRY_AUTH_TOKEN configured"}
  ],
  "findings": [
    {
      "source": "datadog",
      "metric": "error_rate",
      "description": "Error rate increased 3x since deploy",
      "severity": "high",
      "currentValue": "4.2%",
      "baselineValue": "1.4%",
      "sampleErrors": ["optional error message samples"],
      "isNewErrorType": false
    }
  ],
  "recommendation": "what to do about it",
  "dashboardLinks": ["https://..."]
}
\`\`\`

Be conservative: minor fluctuations are normal. Only flag clear regressions.
If you cannot access a platform, report it as "unavailable" in checksPerformed with the reason.`;

function buildO11yTask(opts: {
	brief: MonitoringBrief;
	capabilities: O11yCapability[];
	mergeSha: string;
	soakMinutes: number;
	rawMonitoringYaml: string | null;
}): string {
	let task = "## Change Context\n";
	task += `Merge commit: ${opts.mergeSha}\n`;
	task += `PR: ${opts.brief.prTitle}\n`;
	task += `Time since merge: ~${opts.soakMinutes} minutes\n\n`;

	// Monitoring config (raw YAML — let subagent interpret it fully)
	if (opts.rawMonitoringYaml) {
		task += "## Monitoring Configuration (.pi/monitoring.yaml)\n";
		task += "```yaml\n" + opts.rawMonitoringYaml + "\n```\n\n";
	}

	// Affected services
	task += "## Services Affected by This Change\n\n";
	if (opts.brief.services.length === 0) {
		task += "Could not determine which services were affected. ";
		task += "Use the changed files list below to infer what to check.\n\n";
	}
	for (const svc of opts.brief.services) {
		task += `### ${svc.name} (confidence: ${svc.confidence})\n`;
		task += `Reason: ${svc.reason}\n`;

		if (svc.monitoringConfig) {
			const mc = svc.monitoringConfig;
			if (mc.datadogService) {
				task += `- **Datadog APM service**: \`${mc.datadogService}\`\n`;
			}
			if (mc.k8sNamespace && mc.k8sDeployment) {
				task += `- **Kubernetes**: \`${mc.k8sNamespace}/${mc.k8sDeployment}\`\n`;
			}
		}
		task += "\n";
	}

	// Changed files
	task += "## Changed Files\n";
	for (const f of opts.brief.changedFiles.slice(0, 30)) {
		task += `- ${f}\n`;
	}
	if (opts.brief.changedFiles.length > 30) {
		task += `- ... and ${opts.brief.changedFiles.length - 30} more\n`;
	}

	// Available platforms
	task += "\n## Available Observability Integrations\n\n";
	for (const cap of opts.capabilities) {
		switch (cap.type) {
			case "skill":
				task += `- **${cap.platform}**: Available as skill (${cap.skillCommand})\n`;
				break;
			case "env":
				task += `- **${cap.platform}**: API key in \`${cap.envKey}\`\n`;
				break;
			case "cli":
				task += `- **${cap.platform}**: CLI \`${cap.cliTool}\` installed\n`;
				break;
		}
	}
	if (opts.capabilities.length === 0) {
		task += "No observability integrations detected.\n";
		task += "Check if any monitoring dashboards are referenced in the repo.\n";
	}

	// Instructions
	task += "\n## Instructions\n";
	task += "1. For each affected service, check metrics/dashboards/monitors\n";
	task += "2. Check application logs for new errors (Datadog Logs API, kubectl logs, or custom)\n";
	task += `3. Compare all data to the hour before the merge\n`;
	task += "4. Report findings as JSON\n\n";

	task += "## Log Analysis\n";
	task += "Even if no specific log queries are configured:\n";
	task += "1. If kubectl is available and services have k8s info, check pod logs for errors\n";
	task += "2. If Datadog env vars are set, query Datadog Logs API for the service with status:error\n";
	task += "3. Focus on: error count comparison, new error types, panics/crashes\n";
	task += "4. Keep output concise: counts + representative samples, not full dumps\n";

	return task;
}

export interface CheckO11yHealthOptions {
	brief: MonitoringBrief;
	capabilities: O11yCapability[];
	mergeSha: string;
	soakMinutes: number;
	rawMonitoringYaml: string | null;
	cwd: string;
	signal?: AbortSignal;
	model?: string;
	onProgress?: ProgressCallback;
}

export async function checkO11yHealth(opts: CheckO11yHealthOptions): Promise<O11yAnalysis & { _meta: { durationMs: number; turns: number; toolCalls: number; taskSize: number; model: string } }> {
	const task = buildO11yTask(opts);
	const model = opts.model ?? "claude-sonnet-4-6";
	const result = await spawnSubagent({
		systemPrompt: O11Y_SYSTEM_PROMPT,
		task,
		model,
		tools: ["read", "bash"],
		cwd: opts.cwd,
		signal: opts.signal,
		onProgress: opts.onProgress,
	});

	const meta = { durationMs: result.durationMs, turns: result.turns, toolCalls: result.toolCalls, taskSize: task.length, model };

	const analysis = extractJson<O11yAnalysis>(result.output);
	if (analysis) return { ...analysis, _meta: meta };

	return {
		overallStatus: "unknown",
		severity: "none",
		checksPerformed: [],
		findings: [],
		recommendation: result.output.slice(0, 500) || "O11y check failed — could not parse subagent output",
		dashboardLinks: [],
		_meta: meta,
	};
}
