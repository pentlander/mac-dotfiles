import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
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
const extension = await jiti.import("./index.ts", { default: true });
const registry = await jiti.import("../goal-lifecycle/registry.ts");
const cli = path.join(path.dirname(new URL(import.meta.url).pathname), "event-cli.mjs");

function runCli(args, environment) {
  return execFileSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...environment, PI_WORKFLOW_EVENT_JSON: "1" },
  });
}

function harness(environment) {
  const oldEnvironment = {};
  for (const [key, value] of Object.entries(environment)) {
    oldEnvironment[key] = process.env[key];
    process.env[key] = value;
  }
  const events = new Map();
  const commands = new Map();
  const entries = [];
  const notifications = [];
  const pi = {
    appendEntry(customType, data) {
      entries.push({ type: "custom", customType, data });
    },
    registerCommand(name, definition) {
      commands.set(name, definition);
    },
    on(name, handler) {
      events.set(name, handler);
    },
  };
  extension(pi, { cmux: null });
  const ctx = {
    cwd: "/tmp/project",
    sessionManager: {
      getEntries: () => entries,
      getSessionId: () => "test-session",
    },
    ui: {
      notify(message, level) {
        notifications.push({ message, level });
      },
    },
  };
  events.get("session_start")({}, ctx);
  return {
    events,
    commands,
    entries,
    notifications,
    ctx,
    restoreEnvironment() {
      events.get("session_shutdown")({}, ctx);
      for (const [key, value] of Object.entries(oldEnvironment)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    },
  };
}

test("PR events are sanitized and injected on the next turn", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-events-"));
  const environment = {
    PI_WORKFLOW_EVENT_STATE_DIR: root,
    CMUX_WORKSPACE_ID: "workspace-test",
    CMUX_SURFACE_ID: "pi-surface",
    CMUX_BUNDLED_CLI_PATH: "/usr/bin/true",
  };
  const app = harness(environment);
  try {
    const result = JSON.parse(runCli([
      "pr", "--action", "merged", "--repo", "owner/repo",
      "--url", "https://github.com/owner/repo/pull/42",
      "--branch", "push-abc", "--change", "abc",
    ], { ...environment, CMUX_SURFACE_ID: "shell-surface" }));
    assert.equal(result.recorded, true);

    const injected = app.events.get("before_agent_start")({}, app.ctx);
    assert.match(injected.message.content, /PR #42 in owner\/repo was merged/);
    assert.match(injected.message.content, /jj change abc/);
    assert.equal(injected.message.content.includes("gh pr merge"), false);
    assert.equal(app.events.get("before_agent_start")({}, app.ctx), undefined);
    assert.ok(app.entries.some((entry) => entry.customType === "workflow-events-state"));
  } finally {
    app.restoreEnvironment();
  }
});

test("events from the Pi surface are not reflected back to the agent", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-events-"));
  const environment = {
    PI_WORKFLOW_EVENT_STATE_DIR: root,
    CMUX_WORKSPACE_ID: "workspace-test",
    CMUX_SURFACE_ID: "same-surface",
    CMUX_BUNDLED_CLI_PATH: "/usr/bin/true",
  };
  const app = harness(environment);
  try {
    runCli([
      "pr", "--action", "updated", "--repo", "owner/repo",
      "--url", "https://github.com/owner/repo/pull/7",
    ], environment);
    assert.equal(app.events.get("before_agent_start")({}, app.ctx), undefined);
  } finally {
    app.restoreEnvironment();
  }
});

test("jj state events query identifiers without retaining the command line", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-events-"));
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const fakeJj = path.join(bin, "jj");
  fs.writeFileSync(fakeJj, `#!/bin/sh\ncase "$1" in\n  root) printf '/tmp/repo\\n' ;;\n  log) printf 'change123\\ncommit456\\n' ;;\n  bookmark) printf 'push-change123\\n' ;;\n  *) exit 1 ;;\nesac\n`, { mode: 0o755 });
  const environment = {
    PI_WORKFLOW_EVENT_STATE_DIR: root,
    CMUX_WORKSPACE_ID: "workspace-test",
    CMUX_SURFACE_ID: "pi-surface",
    CMUX_BUNDLED_CLI_PATH: "/usr/bin/true",
    PATH: `${bin}:${process.env.PATH}`,
  };
  const app = harness(environment);
  try {
    runCli(["jj-state", "--reason", "edit"], { ...environment, CMUX_SURFACE_ID: "shell-surface" });
    const injected = app.events.get("before_agent_start")({}, app.ctx);
    assert.match(injected.message.content, /after edit/);
    assert.match(injected.message.content, /change change123, commit commit456/);
    assert.match(injected.message.content, /bookmarks push-change123/);
  } finally {
    app.restoreEnvironment();
  }
});

test("external-run transitions stay bound to the originating parked goal and supersede older states", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-events-"));
  const environment = {
    PI_WORKFLOW_STATE_DIR: root,
    CMUX_WORKSPACE_ID: "goal-workspace",
    CMUX_SURFACE_ID: "pi-surface",
    PI_SESSION_ID: "goal-session",
  };
  const previousRoot = process.env.PI_WORKFLOW_STATE_DIR;
  process.env.PI_WORKFLOW_STATE_DIR = root;
  const now = new Date().toISOString();
  registry.writeGoal({
    version: 1,
    id: "goal-external",
    name: "External run goal",
    slug: "external-run-goal",
    status: "parked",
    createdAt: now,
    updatedAt: now,
    repositoryRoot: "/tmp/repo",
    jj: {
      workspaceRoot: "/tmp/repo-workspace",
      workspaceName: "external-run",
      changeId: "change-external",
      commitId: "commit-external",
      ancestry: "independent",
    },
    pi: { sessionId: "goal-session", cwd: "/tmp/repo-workspace" },
    cmux: { workspaceId: "goal-workspace", surfaceId: "pi-surface" },
    externalRuns: [],
  });
  const app = harness(environment);
  try {
    const queued = JSON.parse(runCli([
      "external-run", "--provider", "antithesis", "--run-id", "run-42",
      "--status", "queued", "--goal", "goal-external",
    ], { ...environment, CMUX_WORKSPACE_ID: "external-workspace", CMUX_SURFACE_ID: "external-surface" }));
    assert.equal(queued.routed, true);
    assert.equal(queued.goalId, "goal-external");

    const passed = JSON.parse(runCli([
      "external-run", "--provider", "antithesis", "--run-id", "run-42",
      "--status", "passed",
    ], { ...environment, CMUX_WORKSPACE_ID: "", CMUX_SURFACE_ID: "" }));
    assert.equal(passed.routed, true);
    assert.equal(passed.goalId, "goal-external");

    const injected = app.events.get("before_agent_start")({}, app.ctx);
    assert.match(injected.message.content, /antithesis run run-42 is now passed/);
    assert.equal(injected.message.content.includes("queued"), false);
    assert.equal(registry.readGoal("goal-external").externalRuns[0].status, "passed");
  } finally {
    app.restoreEnvironment();
    if (previousRoot === undefined) delete process.env.PI_WORKFLOW_STATE_DIR;
    else process.env.PI_WORKFLOW_STATE_DIR = previousRoot;
  }
});

test("the CLI is a no-op outside cmux and rejects mismatched PR URLs", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-events-"));
  const outside = JSON.parse(runCli([
    "pr", "--action", "created", "--repo", "owner/repo",
    "--url", "https://github.com/owner/repo/pull/1",
  ], { PI_WORKFLOW_EVENT_STATE_DIR: root, CMUX_WORKSPACE_ID: "", CMUX_SURFACE_ID: "" }));
  assert.equal(outside.recorded, false);
  assert.equal(fs.existsSync(path.join(root, "events")), false);

  assert.throws(() => runCli([
    "pr", "--action", "created", "--repo", "owner/repo",
    "--url", "https://github.com/other/repo/pull/1",
  ], { PI_WORKFLOW_EVENT_STATE_DIR: root, CMUX_WORKSPACE_ID: "workspace-test" }));
});
