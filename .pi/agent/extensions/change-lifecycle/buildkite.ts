import type {
	CIConclusion,
	CIStatus,
	ExecFn,
	FailureContext,
	JobInfo,
	RunInfo,
	StepInfo,
} from "./types.js";

export const BUILDKITE_AUTH_COMMAND = "bk auth login --scopes 'read_user read_organizations read_pipelines read_builds write_builds read_agents read_artifacts read_clusters read_teams read_build_logs'";

interface RawBuildkitePipeline {
	name?: string;
	slug?: string;
	web_url?: string;
	webUrl?: string;
}

interface RawBuildkiteJob {
	id?: string;
	name?: string;
	label?: string;
	state?: string;
	started_at?: string | null;
	finished_at?: string | null;
}

interface RawBuildkiteBuild {
	id?: string;
	number?: number;
	state?: string;
	commit?: string;
	web_url?: string;
	webUrl?: string;
	created_at?: string;
	started_at?: string | null;
	finished_at?: string | null;
	updated_at?: string;
	pipeline?: RawBuildkitePipeline;
	jobs?: RawBuildkiteJob[];
}

function parseJson<T>(stdout: string, operation: string): T {
	try {
		return JSON.parse(stdout) as T;
	} catch {
		throw new Error(`Buildkite returned invalid JSON while ${operation}`);
	}
}

function commandError(stderr: string, fallback: string): Error {
	const detail = stderr.trim();
	if (/authentication required|access token|unauthorized|401/i.test(detail)) {
		return new Error(
			`Buildkite CLI is not authenticated with the required scopes. Run:\n\n${BUILDKITE_AUTH_COMMAND}\n\nThen retry \`/watch\`.`,
		);
	}
	return new Error(detail || fallback);
}

function mapState(state = ""): { status: CIStatus; conclusion: CIConclusion } {
	switch (state) {
		case "passed":
			return { status: "completed", conclusion: "success" };
		case "failed":
		case "broken":
			return { status: "completed", conclusion: "failure" };
		case "canceled":
		case "cancelled":
			return { status: "completed", conclusion: "cancelled" };
		case "timed_out":
			return { status: "completed", conclusion: "timed_out" };
		case "skipped":
		case "not_run":
			return { status: "completed", conclusion: "skipped" };
		case "scheduled":
		case "creating":
			return { status: "queued", conclusion: null };
		default:
			return { status: "in_progress", conclusion: null };
	}
}

function pipelineRef(build: RawBuildkiteBuild): { organization?: string; pipeline?: string } {
	const pipeline = build.pipeline?.slug;
	const webUrl = build.web_url ?? build.webUrl ?? build.pipeline?.web_url ?? build.pipeline?.webUrl ?? "";
	const match = webUrl.match(/^https?:\/\/buildkite\.com\/([^/]+)\/([^/]+)/);
	return { organization: match?.[1], pipeline: pipeline ?? match?.[2] };
}

function mapJob(job: RawBuildkiteJob, runId: string | number): JobInfo {
	const mapped = mapState(job.state);
	const step: StepInfo = {
		name: job.label ?? job.name ?? "Buildkite job",
		status: mapped.status,
		conclusion: mapped.conclusion,
		number: 1,
	};
	return {
		id: job.id ?? `${runId}:${step.name}`,
		runId,
		name: step.name,
		status: mapped.status,
		conclusion: mapped.conclusion,
		steps: [step],
	};
}

export function mapBuildkiteBuild(build: RawBuildkiteBuild): RunInfo {
	const mapped = mapState(build.state);
	const number = build.number ?? 0;
	const id = build.id ?? number;
	const pipeline = pipelineRef(build);
	const pipelineName = build.pipeline?.name ?? pipeline.pipeline ?? "Buildkite";
	const createdAt = build.created_at ?? new Date().toISOString();
	return {
		id,
		provider: "buildkite",
		name: `${pipelineName} #${number}`,
		status: mapped.status,
		conclusion: mapped.conclusion,
		url: build.web_url ?? build.webUrl ?? "",
		headSha: build.commit ?? "",
		startedAt: build.started_at ?? createdAt,
		updatedAt: build.finished_at ?? build.updated_at ?? createdAt,
		jobs: (build.jobs ?? []).map((job) => mapJob(job, id)),
		organizationSlug: pipeline.organization,
		pipelineSlug: pipeline.pipeline,
		buildNumber: number,
	};
}

async function runJson<T>(
	exec: ExecFn,
	args: string[],
	operation: string,
	timeout = 20_000,
): Promise<T> {
	const result = await exec("bk", ["--no-input", ...args], { timeout });
	if (result.code !== 0) throw commandError(result.stderr, `Buildkite failed while ${operation}`);
	return parseJson<T>(result.stdout, operation);
}

export async function assertBuildkiteAvailable(exec: ExecFn): Promise<void> {
	const result = await exec("bk", ["--no-input", "auth", "status"], { timeout: 10_000 });
	if (result.code !== 0) throw commandError(result.stderr, "Unable to use the Buildkite CLI");
}

export async function getBuildkiteBuilds(exec: ExecFn, commit: string): Promise<RunInfo[]> {
	const builds = await runJson<RawBuildkiteBuild[]>(
		exec,
		["build", "list", "--commit", commit, "--limit", "50", "--json"],
		`listing builds for ${commit.slice(0, 7)}`,
	);

	// Rebuilds keep the same commit. Only monitor the newest build per pipeline,
	// otherwise an older failed attempt would keep the commit permanently red.
	const latest = new Map<string, RunInfo>();
	for (const run of builds.map(mapBuildkiteBuild)) {
		const key = run.pipelineSlug ?? String(run.id);
		const previous = latest.get(key);
		if (!previous || (run.buildNumber ?? 0) > (previous.buildNumber ?? 0)) latest.set(key, run);
	}
	return [...latest.values()];
}

export async function getRecentBuildkiteBuilds(
	exec: ExecFn,
	run: RunInfo,
	branch = "main",
	limit = 10,
): Promise<RunInfo[]> {
	if (!run.pipelineSlug) return [];
	const pipeline = run.organizationSlug
		? `${run.organizationSlug}/${run.pipelineSlug}`
		: run.pipelineSlug;
	const builds = await runJson<RawBuildkiteBuild[]>(
		exec,
		["build", "list", "--pipeline", pipeline, "--branch", branch, "--limit", String(limit), "--json"],
		`listing recent ${pipeline} builds`,
	);
	return builds.map(mapBuildkiteBuild);
}

export async function retryBuildkiteBuild(exec: ExecFn, run: RunInfo): Promise<void> {
	if (!run.pipelineSlug || !run.buildNumber) throw new Error(`Cannot retry ${run.name}: missing Buildkite pipeline details`);
	const pipeline = run.organizationSlug
		? `${run.organizationSlug}/${run.pipelineSlug}`
		: run.pipelineSlug;
	const result = await exec(
		"bk",
		["--no-input", "--yes", "build", "rebuild", String(run.buildNumber), "--pipeline", pipeline],
		{ timeout: 20_000 },
	);
	if (result.code !== 0) throw commandError(result.stderr, `Failed to retry ${run.name}`);
}

export async function getBuildkiteFailureContext(
	exec: ExecFn,
	failedRuns: RunInfo[],
	opts?: { includeLogs?: boolean; maxLogBytes?: number },
): Promise<FailureContext> {
	const failedRunDetails = failedRuns.map((run) => ({
		runName: run.name,
		runUrl: run.url,
		jobs: run.jobs
			.filter((job) => job.conclusion === "failure" || job.conclusion === "timed_out")
			.map((job) => ({
				name: job.name,
				conclusion: job.conclusion,
				failedSteps: job.steps
					.filter((step) => step.conclusion === "failure" || step.conclusion === "timed_out")
					.map((step) => ({ name: step.name, number: step.number })),
			})),
	}));

	let failedLogs: string | null = null;
	if (opts?.includeLogs) {
		const maxBytes = opts.maxLogBytes ?? 50_000;
		const chunks: string[] = [];
		let used = 0;
		for (const run of failedRuns) {
			for (const job of run.jobs) {
				if (job.conclusion !== "failure" && job.conclusion !== "timed_out") continue;
				if (used >= maxBytes) break;
				const result = await exec(
					"bk",
					["--no-input", "job", "log", String(job.id), "--no-timestamps"],
					{ timeout: 30_000 },
				);
				const body = result.code === 0 ? result.stdout : `(log unavailable: ${result.stderr.trim()})`;
				const header = `=== ${run.name} / ${job.name} ===\n`;
				const chunk = `${header}${body}`.slice(0, maxBytes - used);
				chunks.push(chunk);
				used += chunk.length;
			}
		}
		failedLogs = chunks.join("\n\n") || null;
	}

	return { failedRuns: failedRunDetails, annotations: [], failedLogs };
}
