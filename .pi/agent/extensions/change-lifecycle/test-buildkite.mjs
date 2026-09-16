import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.mjs";

const piRoot = "/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent";
const jiti = createJiti(import.meta.url, {
	alias: {
		"@earendil-works/pi-ai": `${piRoot}/node_modules/@earendil-works/pi-ai/dist/index.js`,
		"@earendil-works/pi-coding-agent": `${piRoot}/dist/index.js`,
		"@earendil-works/pi-tui": `${piRoot}/node_modules/@earendil-works/pi-tui/dist/index.js`,
		typebox: `${piRoot}/node_modules/typebox/build/index.mjs`,
	},
});
const {
	BUILDKITE_AUTH_COMMAND,
	assertBuildkiteAvailable,
	getBuildkiteBuilds,
	getBuildkiteFailureContext,
	mapBuildkiteBuild,
} = await jiti.import("./buildkite.ts");
const extension = await jiti.import("./index.ts", { default: true });
const { externalRunStatus } = await jiti.import("./monitor.ts");

function rawBuild(overrides = {}) {
	return {
		id: "build-42",
		number: 42,
		state: "running",
		commit: "abc123",
		web_url: "https://buildkite.com/acme/monolith/builds/42",
		created_at: "2026-01-01T00:00:00Z",
		started_at: "2026-01-01T00:00:01Z",
		pipeline: { name: "Monolith", slug: "monolith" },
		jobs: [{ id: "job-1", name: "test", state: "running" }],
		...overrides,
	};
}

test("maps Buildkite builds and jobs into monitor runs", () => {
	const run = mapBuildkiteBuild(rawBuild());
	assert.equal(run.provider, "buildkite");
	assert.equal(run.name, "Monolith #42");
	assert.equal(run.organizationSlug, "acme");
	assert.equal(run.pipelineSlug, "monolith");
	assert.equal(run.status, "in_progress");
	assert.equal(run.jobs[0].id, "job-1");

	const failed = mapBuildkiteBuild(rawBuild({ state: "failed", finished_at: "2026-01-01T00:03:00Z" }));
	assert.equal(failed.status, "completed");
	assert.equal(failed.conclusion, "failure");
});

test("maps Buildkite states to stable external-run transitions", () => {
	assert.equal(externalRunStatus(mapBuildkiteBuild(rawBuild())), "running");
	assert.equal(externalRunStatus(mapBuildkiteBuild(rawBuild({ state: "scheduled" }))), "queued");
	assert.equal(externalRunStatus(mapBuildkiteBuild(rawBuild({ state: "passed" }))), "passed");
	assert.equal(externalRunStatus(mapBuildkiteBuild(rawBuild({ state: "failed" }))), "failed");
});

test("keeps only the newest rebuild for each pipeline and requests the commit", async () => {
	const calls = [];
	const exec = async (command, args) => {
		calls.push({ command, args });
		return {
			code: 0,
			stderr: "",
			stdout: JSON.stringify([
				rawBuild({ id: "old", number: 41, state: "failed" }),
				rawBuild({ id: "new", number: 42, state: "passed" }),
				rawBuild({
					id: "other",
					number: 9,
					state: "running",
					web_url: "https://buildkite.com/acme/deploy/builds/9",
					pipeline: { name: "Deploy", slug: "deploy" },
				}),
			]),
		};
	};
	const runs = await getBuildkiteBuilds(exec, "abc123");
	assert.deepEqual(runs.map((run) => run.id).sort(), ["new", "other"]);
	assert.equal(calls[0].command, "bk");
	assert.deepEqual(calls[0].args, [
		"--no-input", "build", "list", "--commit", "abc123", "--limit", "50", "--json",
	]);
});

test("reports the full required Buildkite authentication command", async () => {
	assert.equal(
		BUILDKITE_AUTH_COMMAND,
		"bk auth login --scopes 'read_user read_organizations read_pipelines read_builds write_builds read_agents read_artifacts read_clusters read_teams read_build_logs'",
	);
	const exec = async () => ({ code: 1, stdout: "", stderr: "401 Authentication required" });
	await assert.rejects(() => assertBuildkiteAvailable(exec), new RegExp(BUILDKITE_AUTH_COMMAND.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("registers an agent-callable Buildkite monitor tool", async () => {
	const tools = new Map();
	const pi = {
		registerFlag() {},
		registerTool(tool) { tools.set(tool.name, tool); },
		registerCommand() {},
		registerShortcut() {},
		registerMessageRenderer() {},
		on() {},
		getFlag() { return undefined; },
	};
	extension(pi);
	const tool = tools.get("buildkite_watch");
	assert.ok(tool, "expected buildkite_watch to be registered");
	const result = await tool.execute("test", { action: "status" }, undefined, undefined, {});
	assert.match(result.content[0].text, /idle/);
});

test("collects failed Buildkite job logs with a global size bound", async () => {
	const run = mapBuildkiteBuild(rawBuild({
		state: "failed",
		jobs: [{ id: "job-failed", label: "unit tests", state: "failed" }],
	}));
	const exec = async (_command, args) => {
		assert.deepEqual(args, ["--no-input", "job", "log", "job-failed", "--no-timestamps"]);
		return { code: 0, stdout: "assertion failed\n", stderr: "" };
	};
	const context = await getBuildkiteFailureContext(exec, [run], { includeLogs: true, maxLogBytes: 1000 });
	assert.equal(context.failedRuns[0].jobs[0].name, "unit tests");
	assert.match(context.failedLogs, /assertion failed/);
});
