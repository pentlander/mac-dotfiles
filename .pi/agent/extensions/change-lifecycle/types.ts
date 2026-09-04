// ---- Change phase lifecycle ----

export type ChangePhase = "idle" | "pr_ci" | "post_merge_ci" | "observability";

// ---- CI provider types ----

export type CIStatus = "pending" | "queued" | "in_progress" | "completed";
export type CIConclusion =
	| "success"
	| "failure"
	| "cancelled"
	| "timed_out"
	| "action_required"
	| "skipped"
	| null;

export interface RunInfo {
	id: string | number;
	provider: "github-actions" | "buildkite";
	name: string;
	workflowId?: number;
	status: CIStatus;
	conclusion: CIConclusion;
	url: string;
	headSha: string;
	startedAt: string;
	updatedAt: string;
	jobs: JobInfo[];
	organizationSlug?: string;
	pipelineSlug?: string;
	buildNumber?: number;
}

export interface JobInfo {
	id: string | number;
	runId: string | number;
	name: string;
	status: CIStatus;
	conclusion: CIConclusion;
	steps: StepInfo[];
}

export interface StepInfo {
	name: string;
	status: string;
	conclusion: string | null;
	number: number;
}

export interface CheckAnnotation {
	path: string;
	startLine: number;
	endLine: number;
	level: "notice" | "warning" | "failure";
	message: string;
	title: string;
}

export interface CheckRunSummary {
	checkRunId: number;
	name: string;
	status: string;
	conclusion: string | null;
	summary: string;
	text: string | null;
	annotations: CheckAnnotation[];
}


/** Aggregated failure context for the analyzer subagent.
 * Sources vary by CI provider; job/step structure and raw logs are always preferred. */
export interface FailureContext {
	/** Failed CI runs with their jobs and steps */
	failedRuns: Array<{
		runName: string;
		runUrl: string;
		jobs: Array<{
			name: string;
			conclusion: string | null;
			failedSteps: Array<{ name: string; number: number }>;
		}>;
	}>;
	/** Provider annotations when available */
	annotations: CheckAnnotation[];
	/** Raw logs from failed jobs (only on escalation) */
	failedLogs: string | null;
}
export interface PRInfo {
	number: number;
	url: string;
	title: string;
	body: string;
	headSha: string;
	baseBranch: string;
	state: "open" | "closed";
	merged: boolean;
	mergeCommitSha: string | null;
}

export interface PRFile {
	filename: string;
	status: "added" | "removed" | "modified" | "renamed" | "copied";
	additions: number;
	deletions: number;
}

// ---- Failure analysis ----

export interface FailureAnalysis {
	rootCause: string;
	isFlaky: boolean;
	confidence: number;
	suggestedAction: "retry" | "fix" | "investigate";
	keyExcerpts: string[];
	affectedFiles: string[];
}

// ---- Observability ----

export interface O11yAnalysis {
	overallStatus: "healthy" | "degraded" | "regressed" | "unknown";
	severity: "none" | "minor" | "major" | "critical";
	/** What was actually checked — each entry is a check that was performed */
	checksPerformed: Array<{
		/** What was checked, e.g. "Datadog error rate for orchestrator" */
		check: string;
		/** Result of the check */
		status: "ok" | "warning" | "error" | "skipped" | "unavailable";
		/** Brief detail, e.g. "0.2% error rate (baseline: 0.1%)" */
		detail: string;
	}>;
	findings: O11yFinding[];
	recommendation: string;
	dashboardLinks: string[];
}

export interface O11yFinding {
	source: string;
	metric: string;
	description: string;
	severity: "low" | "medium" | "high" | "critical";
	currentValue: string;
	baselineValue?: string;
	sampleErrors?: string[];
	isNewErrorType?: boolean;
}

export interface O11yCapability {
	type: "skill" | "env" | "cli";
	platform: string;
	skillCommand?: string;
	envKey?: string;
	cliTool?: string;
}

// ---- Service context / monitoring config ----

export interface ServiceContext {
	name: string;
	confidence: "high" | "medium" | "low";
	reason: string;
	monitoringConfig?: MonitoringConfig;
}

export interface MonitoringConfig {
	datadogService?: string;
	datadogEnv?: string;
	datadogDashboards?: string[];
	datadogMonitors?: string[];
	datadogQueries?: string[];
	grafanaDashboards?: string[];
	sentryProject?: string;
	sentryEnvironment?: string;
	k8sNamespace?: string;
	k8sDeployment?: string;
	customChecks?: CustomCheck[];
	logs?: LogConfig;
}

export interface CustomCheck {
	name: string;
	command: string;
	expect?: string;
}

export interface LogConfig {
	datadog?: { query?: string; index?: string };
	loki?: { query?: string; datasourceUrl?: string };
	kubernetes?: { containers?: string[]; since?: string; grepPatterns?: string[] };
	cloudwatch?: { logGroup: string; filterPattern?: string };
	custom?: Array<{ name: string; command: string }>;
}

export interface MonitoringBrief {
	services: ServiceContext[];
	changedFiles: string[];
	prTitle: string;
	prBody: string;
	configSource: "explicit" | "inferred" | "none";
}

// ---- Monitor state ----

export interface MonitorState {
	phase: ChangePhase;
	owner: string;
	repo: string;
	prNumber?: number;
	prUrl?: string;
	prTitle?: string;
	prBody?: string;
	baseBranch?: string;
	headSha?: string;
	mergeSha?: string;
	runs: RunInfo[];
	retryCount: number;
	maxRetries: number;
	pollIntervalMs: number;
	soakTimeMs: number;
	soakStartedAt?: number;
	subagentStatus?: string;
	/** SHA we last notified CI success for — prevents re-sending on every poll */
	ciPassedSha?: string;
	lastAnalysis?: FailureAnalysis;
	lastO11yAnalysis?: O11yAnalysis;
	o11yCapabilities: O11yCapability[];
	monitoringBrief?: MonitoringBrief;
	startedAt: number;
	lastPollAt?: number;
}

export interface MonitorConfig {
	pollIntervalMs: number;
	soakTimeMs: number;
	maxRetries: number;
	analyzerModel: string;
	o11yModel: string;
}

// ---- Utility ----

export type ExecFn = (command: string, args: string[], options?: { timeout?: number }) => Promise<{ stdout: string; stderr: string; code: number }>;
