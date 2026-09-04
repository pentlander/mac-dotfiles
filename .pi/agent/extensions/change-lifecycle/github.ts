import { Octokit } from "@octokit/rest";
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
	CheckAnnotation,
	CheckRunSummary,
	ExecFn,
	FailureContext,
	JobInfo,
	PRFile,
	PRInfo,
	RunInfo,
} from "./types.js";

// ---- Auth / Setup ----

function resolveGhToken(): string {
	// 1. Env var
	if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
	if (process.env.GH_TOKEN) return process.env.GH_TOKEN;

	// 2. gh CLI hosts.yml (older gh versions store token here)
	const hostsPath = path.join(os.homedir(), ".config", "gh", "hosts.yml");
	try {
		const content = fs.readFileSync(hostsPath, "utf-8");
		const match = content.match(/oauth_token:\s*(.+)/);
		if (match) return match[1].trim();
	} catch {
		// ignore
	}

	// 3. gh auth token (works with keychain-based storage)
	try {
		const token = execSync("gh auth token", {
			encoding: "utf-8",
			timeout: 5000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (token) return token;
	} catch {
		// gh not installed or not authed
	}

	throw new Error(
		"No GitHub token found. Set GITHUB_TOKEN env var or run `gh auth login`.",
	);
}

export function createOctokit(): Octokit {
	return new Octokit({ auth: resolveGhToken() });
}

export async function detectRepo(exec: ExecFn): Promise<{ owner: string; repo: string }> {
	const { stdout } = await exec("git", ["remote", "get-url", "origin"]);
	const url = stdout.trim();

	// SSH: git@github.com:owner/repo.git
	let match = url.match(/github\.com[:/]([^/]+)\/([^/.]+)/);
	if (match) return { owner: match[1], repo: match[2] };

	// HTTPS: https://github.com/owner/repo.git
	match = url.match(/github\.com\/([^/]+)\/([^/.]+)/);
	if (match) return { owner: match[1], repo: match[2] };

	throw new Error(`Cannot parse GitHub owner/repo from remote URL: ${url}`);
}

export async function getCurrentBranch(exec: ExecFn): Promise<string> {
	// Try git first (works for normal git and jj colocated if on a branch)
	const { stdout: gitBranch } = await exec("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
	const branch = gitBranch.trim();
	if (branch && branch !== "HEAD") return branch;

	// Detached HEAD (common with jj) — find jj bookmarks pointing at current change
	try {
		const { stdout: jjOut, code } = await exec("jj", [
			"log", "-r", "@", "--no-graph", "-T", "bookmarks",
		]);
		const bookmarks = jjOut.trim();
		if (code === 0 && bookmarks) {
			// bookmarks is space-separated if multiple; take the first non-main one
			const names = bookmarks.split(/\s+/).filter((b: string) => b && b !== "main" && b !== "master");
			if (names.length > 0) return names[0];
			// If only main/master, still return it
			if (bookmarks.trim()) return bookmarks.split(/\s+/)[0];
		}
	} catch {
		// jj not available
	}

	// Last resort: find git branches pointing at HEAD
	try {
		const { stdout: branchOut } = await exec("git", [
			"branch", "--points-at", "HEAD", "--format", "%(refname:short)",
		]);
		const branches = branchOut.trim().split("\n").filter((b: string) => b && b !== "main" && b !== "master");
		if (branches.length > 0) return branches[0];
	} catch {
		// ignore
	}

	throw new Error(
		"Cannot determine current branch. Use /watch <pr-number> to specify the PR directly.",
	);
}

// ---- PR Info ----

export async function getPR(
	octokit: Octokit,
	owner: string,
	repo: string,
	opts: { prNumber?: number; branch?: string },
): Promise<PRInfo> {
	let pr: any;

	if (opts.prNumber) {
		const { data } = await octokit.rest.pulls.get({
			owner,
			repo,
			pull_number: opts.prNumber,
		});
		pr = data;
	} else if (opts.branch) {
		const { data } = await octokit.rest.pulls.list({
			owner,
			repo,
			head: `${owner}:${opts.branch}`,
			state: "all",
			sort: "updated",
			direction: "desc",
			per_page: 1,
		});
		if (data.length === 0) {
			throw new Error(`No PR found for branch ${opts.branch}`);
		}
		pr = data[0];
	} else {
		throw new Error("Must provide prNumber or branch");
	}

	return {
		number: pr.number,
		url: pr.html_url,
		title: pr.title,
		body: pr.body ?? "",
		headSha: pr.head.sha,
		baseBranch: pr.base.ref,
		state: pr.state as "open" | "closed",
		merged: pr.merged ?? false,
		mergeCommitSha: pr.merge_commit_sha ?? null,
	};
}

export async function getPRFiles(
	octokit: Octokit,
	owner: string,
	repo: string,
	prNumber: number,
): Promise<PRFile[]> {
	const { data } = await octokit.rest.pulls.listFiles({
		owner,
		repo,
		pull_number: prNumber,
		per_page: 100,
	});
	return data.map((f) => ({
		filename: f.filename,
		status: f.status as PRFile["status"],
		additions: f.additions,
		deletions: f.deletions,
	}));
}

// ---- Workflow Runs ----

export async function getWorkflowRuns(
	octokit: Octokit,
	owner: string,
	repo: string,
	ref: string,
	event?: string,
): Promise<RunInfo[]> {
	const { data } = await octokit.rest.actions.listWorkflowRunsForRepo({
		owner,
		repo,
		head_sha: ref,
		...(event ? { event } : {}),
		per_page: 50,
	});

	return data.workflow_runs.map((run) => ({
		id: run.id,
		provider: "github-actions" as const,
		name: run.name ?? "Unknown",
		workflowId: run.workflow_id,
		status: run.status as RunInfo["status"],
		conclusion: run.conclusion as RunInfo["conclusion"],
		url: run.html_url,
		headSha: run.head_sha,
		startedAt: run.run_started_at ?? run.created_at,
		updatedAt: run.updated_at,
		jobs: [], // populated on demand
	}));
}

export async function getRunJobs(
	octokit: Octokit,
	owner: string,
	repo: string,
	runId: number,
): Promise<JobInfo[]> {
	const { data } = await octokit.rest.actions.listJobsForWorkflowRun({
		owner,
		repo,
		run_id: runId,
		per_page: 100,
	});

	return data.jobs.map((job) => ({
		id: job.id,
		runId,
		name: job.name,
		status: job.status as JobInfo["status"],
		conclusion: job.conclusion as JobInfo["conclusion"],
		steps: (job.steps ?? []).map((s) => ({
			name: s.name,
			status: s.status,
			conclusion: s.conclusion ?? null,
			number: s.number,
		})),
	}));
}

// ---- Check Run Summaries + Annotations ----

export async function getCheckRunsWithSummaries(
	octokit: Octokit,
	owner: string,
	repo: string,
	ref: string,
): Promise<CheckRunSummary[]> {
	const { data } = await octokit.rest.checks.listForRef({
		owner,
		repo,
		ref,
		per_page: 100,
	});

	const summaries: CheckRunSummary[] = [];

	for (const checkRun of data.check_runs) {
		let annotations: CheckAnnotation[] = [];
		if (checkRun.output.annotations_count && checkRun.output.annotations_count > 0) {
			try {
				const { data: annots } = await octokit.rest.checks.listAnnotations({
					owner,
					repo,
					check_run_id: checkRun.id,
					per_page: 50,
				});
				annotations = annots.map((a) => ({
					path: a.path,
					startLine: a.start_line,
					endLine: a.end_line,
					level: a.annotation_level as CheckAnnotation["level"],
					message: a.message ?? "",
					title: a.title ?? "",
				}));
			} catch {
				// Some check runs may not support annotations
			}
		}

		summaries.push({
			checkRunId: checkRun.id,
			name: checkRun.name,
			status: checkRun.status,
			conclusion: checkRun.conclusion ?? null,
			summary: checkRun.output.summary ?? "",
			text: checkRun.output.text ?? null,
			annotations,
		});
	}

	return summaries;
}

// ---- Failed Logs ----

export async function getFailedLogs(
	octokit: Octokit,
	owner: string,
	repo: string,
	runId: number,
	maxBytes = 50_000,
): Promise<string> {
	const jobs = await getRunJobs(octokit, owner, repo, runId);
	const failedJobs = jobs.filter(
		(j) => j.conclusion === "failure" || j.conclusion === "timed_out",
	);

	const logs: string[] = [];
	let totalBytes = 0;

	for (const job of failedJobs) {
		if (totalBytes >= maxBytes) break;
		try {
			const response = await octokit.rest.actions.downloadJobLogsForWorkflowRun({
				owner,
				repo,
				job_id: job.id as number,
			});
			const text = typeof response.data === "string"
				? response.data
				: String(response.data);
			const remaining = maxBytes - totalBytes;
			const chunk = text.slice(0, remaining);
			logs.push(`=== Job: ${job.name} ===\n${chunk}`);
			totalBytes += chunk.length;
		} catch {
			logs.push(`=== Job: ${job.name} === (logs unavailable)`);
		}
	}

	return logs.join("\n\n");
}

// ---- Actions ----

export async function rerunFailedJobs(
	octokit: Octokit,
	owner: string,
	repo: string,
	runId: number,
): Promise<void> {
	await octokit.rest.actions.reRunWorkflowFailedJobs({
		owner,
		repo,
		run_id: runId,
	});
}

export async function getRecentMainRuns(
	octokit: Octokit,
	owner: string,
	repo: string,
	workflowId: number,
	limit = 10,
): Promise<RunInfo[]> {
	const { data } = await octokit.rest.actions.listWorkflowRuns({
		owner,
		repo,
		workflow_id: workflowId,
		branch: "main",
		per_page: limit,
	});

	return data.workflow_runs.map((run) => ({
		id: run.id,
		provider: "github-actions" as const,
		name: run.name ?? "Unknown",
		workflowId: run.workflow_id,
		status: run.status as RunInfo["status"],
		conclusion: run.conclusion as RunInfo["conclusion"],
		url: run.html_url,
		headSha: run.head_sha,
		startedAt: run.run_started_at ?? run.created_at,
		updatedAt: run.updated_at,
		jobs: [],
	}));
}

// ---- Failure Context (aggregated) ----

/** Build a comprehensive failure context from all available API sources.
 * Note: $GITHUB_STEP_SUMMARY is NOT available via the GitHub API.
 * We use annotations (::error::/::warning::), job/step names, and raw logs. */
export async function getFailureContext(
	octokit: Octokit,
	owner: string,
	repo: string,
	ref: string,
	failedRuns: RunInfo[],
	opts?: { includeLogs?: boolean; maxLogBytes?: number },
): Promise<FailureContext> {
	// 1. Get annotations (cheap, single API call — best structured data we have)
	const checkRunSummaries = await getCheckRunsWithSummaries(octokit, owner, repo, ref);
	const annotations = checkRunSummaries.flatMap((s) => s.annotations);

	// 2. Get failed jobs + steps for each failed run
	const failedRunDetails = await Promise.all(
		failedRuns.map(async (run) => {
			const jobs = await getRunJobs(octokit, owner, repo, run.id as number);
			return {
				runName: run.name,
				runUrl: run.url,
				jobs: jobs
					.filter((j) => j.conclusion === "failure" || j.conclusion === "timed_out")
					.map((j) => ({
						name: j.name,
						conclusion: j.conclusion as string | null,
						failedSteps: j.steps
							.filter((s) => s.conclusion === "failure")
							.map((s) => ({ name: s.name, number: s.number })),
					})),
			};
		}),
	);

	// 3. Optionally get logs
	let failedLogs: string | null = null;
	if (opts?.includeLogs) {
		const logChunks: string[] = [];
		for (const run of failedRuns) {
			const logs = await getFailedLogs(octokit, owner, repo, run.id as number, opts.maxLogBytes);
			if (logs) logChunks.push(logs);
		}
		failedLogs = logChunks.join("\n\n") || null;
	}

	return {
		failedRuns: failedRunDetails,
		annotations,
		failedLogs,
	};
}

// ---- Helpers ----

export function allRunsComplete(runs: RunInfo[]): boolean {
	if (runs.length === 0) return false;
	return runs.every((r) => r.status === "completed");
}

export function anyRunsFailed(runs: RunInfo[]): RunInfo[] {
	return runs.filter(
		(r) => r.conclusion === "failure" || r.conclusion === "timed_out",
	);
}
