import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawnSync } from "node:child_process";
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
const helpers = await jiti.import("./index.ts");
const registry = await jiti.import("./registry.ts");
const progressHelpers = await jiti.import("./progress.ts");
const planHelpers = await jiti.import("./plans.ts");
const planView = await jiti.import("./plan-view.ts");
const receipts = await jiti.import("./receipts.ts");
const lifecycle = await jiti.import("./workspace-lifecycle.ts");
const lifecycleState = await jiti.import("./lifecycle-state.ts");
const { openWorkflowDatabase } = await import("../../lib/workflow-store.mjs");
const planMode = await jiti.import("../plan-mode/index.ts", { default: true });
const cmuxHelpers = await jiti.import("../../lib/cmux-rpc.ts");
const handoffs = await jiti.import("./handoff.ts");
const stopStore = await import("../../lib/goal-stop-store.mjs");

function fixture(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "goal-lifecycle-"));
  const repository = path.join(root, "repo");
  fs.mkdirSync(path.join(repository, ".jj", "repo"), { recursive: true });
  const oldEnvironment = {
    PI_WORKFLOW_STATE_DIR: process.env.PI_WORKFLOW_STATE_DIR,
    CMUX_WORKSPACE_ID: process.env.CMUX_WORKSPACE_ID,
    CMUX_SURFACE_ID: process.env.CMUX_SURFACE_ID,
    PI_GOAL_ID: process.env.PI_GOAL_ID,
    PI_GOAL_RESUME_TOKEN: process.env.PI_GOAL_RESUME_TOKEN,
    PI_GOAL_WORKSPACES_DIR: process.env.PI_GOAL_WORKSPACES_DIR,
  };
  Object.assign(process.env, {
    PI_WORKFLOW_STATE_DIR: path.join(root, "state"),
    PI_GOAL_WORKSPACES_DIR: path.join(root, "workspaces"),
    CMUX_WORKSPACE_ID: "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA",
    CMUX_SURFACE_ID: "BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB",
  });
  delete process.env.PI_GOAL_ID;
  delete process.env.PI_GOAL_RESUME_TOKEN;
  const sessionFile = path.join(root, "saved-session.jsonl");
  fs.writeFileSync(sessionFile, JSON.stringify({ type: "session", id: "session-test", cwd: repository }) + "\n");

  const commands = new Map();
  const tools = new Map();
  const events = new Map();
  const calls = [];
  const cmuxCalls = [];
  const notifications = [];
  const confirms = [];
  const confirmPrompts = [];
  const effects = [];
  const persistedContext = [];
  const selections = [];
  const selectionPrompts = [];
  const inputs = [];
  const inputPrompts = [];
  let activeTools = ["read", "bash", "write", "edit", "goal_plan", "goal_progress"];
  const pi = {
    events: { emit(name, request) { if (name === "supervised-bash:query-running" && options.jobService !== false) request.reply(options.runningJobs ?? 0); } },
    appendEntry(type, data) { effects.push(type); fs.appendFileSync(sessionFile, JSON.stringify({ type: "custom", customType: type, data }) + "\n"); },
    sendMessage(message, options) {
      assert.equal(options.triggerTurn, false);
      persistedContext.push({ role: "custom", ...message, timestamp: Date.now() });
    },
    registerCommand(name, definition) { commands.set(name, definition); },
    registerTool(definition) { tools.set(definition.name, definition); },
    registerFlag() {}, registerShortcut() {}, getFlag() { return false; },
    getAllTools() { return activeTools.map((name) => ({ name })); },
    getActiveTools() { return activeTools; },
    setActiveTools(names) { activeTools = names; },
    on(name, handler) {
      const previous = events.get(name);
      events.set(name, async (event, ctx) => {
        const first = await previous?.(event, ctx);
        return await handler({ ...event, ...first }, ctx) ?? first;
      });
    },
    async exec(command, args) {
      calls.push({ command, args: [...args] });
      const overridden = await options.exec?.(command, args);
      if (overridden !== undefined) return overridden;
      if (command === "jj") {
        const requestedRoot = args[1];
        const operation = args.slice(2).filter((arg, index, all) => arg !== "--ignore-working-copy" && arg !== "--config" && all[index - 1] !== "--config");
        if (operation[0] === "workspace" && operation[1] === "root") {
          return { code: 0, stdout: `${requestedRoot}\n`, stderr: "" };
        }
        if (operation[0] === "log") {
          if (operation.includes('change_id ++ "\\n" ++ commit_id ++ "\\n"')) {
            return { code: 0, stdout: `${"k".repeat(32)}\n${"a".repeat(40)}\n`, stderr: "" };
          }
          const child = requestedRoot !== repository;
          return { code: 0, stdout: child ? "childchange1\nchildcommit1\n" : "sourcechange\nsourcecommit\n", stderr: "" };
        }
        if (operation[0] === "sparse" && operation[1] === "list") {
          return { code: 0, stdout: options.sparsePatterns ?? ".\n", stderr: "" };
        }
        if (operation[0] === "workspace" && operation[1] === "list") {
          if (operation.includes("-T")) {
            const names = options.workspaceNames || "default\n";
            if (operation.some((part) => part.includes('if(root, root'))) {
              return { code: 0, stdout: names.split("\n").filter(Boolean)
                .map((name) => `${name}\t${options.workspaceRoots?.[name] ?? registry.listGoals().find((goal) => goal.jj.workspaceName === name)?.jj.workspaceRoot ?? (name === "default" ? repository : requestedRoot)}\n`).join(""), stderr: "" };
            }
            return { code: 0, stdout: names, stderr: "" };
          }
          const child = requestedRoot !== repository;
          return { code: 0, stdout: child ? "child-workspace\tchildcommit1\n" : "default\tsourcecommit\n", stderr: "" };
        }
        if (operation[0] === "workspace" && operation[1] === "add") {
          return { code: 0, stdout: "created\n", stderr: "" };
        }
        if (operation[0] === "workspace" && operation[1] === "forget") {
          return { code: 0, stdout: "forgotten\n", stderr: "" };
        }
        if (operation[0] === "workspace" && operation[1] === "update-stale") {
          return { code: 0, stdout: "updated\n", stderr: "" };
        }
        if (operation[0] === "diff") {
          return { code: 0, stdout: options.dirtyWorkspace ? "M changed.txt\n" : "", stderr: "" };
        }
        if (operation[0] === "file" && operation[1] === "list") {
          return { code: 0, stdout: options.fileList ?? "", stderr: "" };
        }
      }
      return { code: 1, stdout: "", stderr: "unexpected command" };
    },
  };
  const viewSurfaces = new Map();
  const cmux = {
    async rpc(method, params = {}) {
      cmuxCalls.push({ kind: "rpc", method, params });
      const overridden = await options.rpc?.(method, params);
      if (overridden !== undefined) return overridden;
      if (method === "system.capabilities") return { capabilities: ["workspace.task_create.v1"] };
      if (method === "surface.list") return { surfaces: options.surfaces ?? [
        { id: "terminal", type: "terminal", pane_id: "terminal-pane" },
        ...[...viewSurfaces.values()].map((id) => ({ id, type: "markdown", pane_id: `pane-${id}` })),
      ] };
      if (method === "file.open") {
        if (options.failPlanView) throw new Error("viewer unavailable");
        const id = viewSurfaces.get(params.path) ?? `markdown-${viewSurfaces.size + 1}`;
        viewSurfaces.set(params.path, id);
        return { surface_id: id, workspace_id: params.workspace_id, panel_type: "markdown", pane_id: options.viewerTab ? "terminal-pane" : `pane-${id}` };
      }
      if (method === "workspace.create") {
        return {
          workspace_id: "CCCCCCCC-CCCC-4CCC-8CCC-CCCCCCCCCCCC",
          surface_id: "DDDDDDDD-DDDD-4DDD-8DDD-DDDDDDDDDDDD",
        };
      }
      if (method === "window.list") return { windows: [] };
      if (method === "workspace.list") {
        return { workspaces: [{ id: process.env.CMUX_WORKSPACE_ID }, ...(options.openWorkspaceId ? [{ id: options.openWorkspaceId }] : [])] };
      }
      return {};
    },
    async command(command) {
      cmuxCalls.push({ kind: "command", command });
      if (options.failStatus) throw new Error("status unavailable");
      return "OK";
    },
  };
  extension(pi, { cmux });
  const ctx = {
    hasUI: true,
    cwd: repository,
    async waitForIdle() { effects.push("idle"); await options.waitForIdle?.(); },
    isIdle: () => !options.busy,
    hasPendingMessages: () => !!options.pending,
    shutdown() { effects.push("shutdown"); },
    sessionManager: {
      getSessionId: () => "session-test",
      getSessionFile: () => sessionFile,
      getLeafId: () => "assistant-entry",
      getBranch: () => [
        { id: "approval-entry", type: "message", message: { role: "user", content: "The plan looks good" } },
        { id: "assistant-entry", type: "message", message: { role: "assistant", content: [] } },
      ],
      getEntries: () => [],
      buildSessionContext: () => ({ messages: persistedContext }),
    },
    ui: {
      notify(message, level) { notifications.push({ message, level }); },
      setStatus() {},
      async confirm(...args) { confirmPrompts.push(args); return confirms.length ? confirms.shift() : false; },
      async select(...args) { selectionPrompts.push(args); return selections.shift(); },
      async input(...args) { inputPrompts.push(args); return inputs.shift(); },
    },
  };
  return {
    root,
    repository,
    pi,
    commands,
    tools,
    events,
    calls,
    cmuxCalls,
    cmux,
    effects,
    persistedContext,
    sessionFile,
    confirmPrompts,
    notifications,
    confirms,
    selections,
    selectionPrompts,
    inputs,
    inputPrompts,
    ctx,
    restore() {
      for (const [key, value] of Object.entries(oldEnvironment)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    },
  };
}

function fakeManagedWorkspace(app, workspaceRoot) {
  fs.mkdirSync(path.join(workspaceRoot, ".jj"), { recursive: true });
  fs.writeFileSync(path.join(workspaceRoot, ".jj", "repo"),
    path.relative(path.join(workspaceRoot, ".jj"), path.join(app.repository, ".jj", "repo")));
}

async function attach(app, name = "Pilot goal") {
  await app.commands.get("goal").handler(`${name} --repo ${app.repository}`, app.ctx);
  const goals = registry.listGoals();
  assert.equal(goals.length, 1);
  return goals[0];
}

async function closedTarget(app) {
  const source = await attach(app);
  const root = path.join(app.root, "target workspace");
  fs.mkdirSync(path.join(root, ".jj", "repo"), { recursive: true });
  const file = path.join(app.root, "target 'session.jsonl");
  fs.writeFileSync(file, JSON.stringify({ type: "session", id: "target-session", cwd: root }) + "\n");
  const target = registry.writeGoal({ ...source, id: "target-goal", name: "Target goal", slug: "target-goal", status: "parked",
    repositoryRoot: root, jj: { ...source.jj, workspaceRoot: root },
    pi: { sessionId: "target-session", sessionFile: file, cwd: root },
    cmux: { workspaceId: "EEEEEEEE-EEEE-4EEE-8EEE-EEEEEEEEEEEE" } });
  return { source, target };
}

test("park checkpoints and commits state before closing only its own workspace", async () => {
  const options = { runningJobs: 2 };
  const app = fixture(options);
  try {
    const goal = await attach(app);
    progressHelpers.addGoalTask(goal.id, "Retain unfinished work", "agent");
    options.rpc = async (method, params) => {
      if (method === "workspace.close") {
        assert.deepEqual(params, { workspace_id: goal.cmux.workspaceId, force: true });
        const saved = registry.readGoal(goal.id);
        assert.equal(saved.status, "parked");
        assert.equal(saved.pi.sessionFile, app.sessionFile);
        assert.match(fs.readFileSync(app.sessionFile, "utf8"), /goal-park-checkpoint/);
        assert.deepEqual(app.effects, ["idle", "goal-park-checkpoint"]);
        assert.equal(progressHelpers.readGoalProgress(goal.id).tasks.length, 1);
        assert.deepEqual(await app.events.get("tool_call")({}, app.ctx), { block: true, reason: "Goal runtime is unavailable or closing" });
      }
    };
    app.confirms.push(true);
    await app.commands.get("goal-park").handler("", app.ctx);
    assert.equal(app.cmuxCalls.filter((call) => call.method === "workspace.close").length, 1);
    assert.match(app.confirmPrompts[0][1], /2 supervised job/);
    assert.ok(fs.existsSync(app.repository));
    assert.throws(() => lifecycleState.assertGoalStopped(goal.id), /live Pi/);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("park cancellation preserves state; even an idle single-Pi pane confirms termination", async () => {
  for (const cancel of [true, false]) {
    const app = fixture(cancel ? { runningJobs: 1 } : { surfaces: [{ id: "BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB", type: "terminal" }] });
    try {
      const goal = await attach(app);
      app.confirms.push(!cancel);
      await app.commands.get("goal-park").handler("", app.ctx);
      assert.equal(registry.readGoal(goal.id).status, cancel ? "active" : "parked");
      assert.equal(app.cmuxCalls.some((call) => call.method === "workspace.close"), !cancel);
      assert.equal(app.confirmPrompts.length, 1);
    } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
  }
});

test("park fails safely on busy sessions, unsaved sessions, wrong identity, and close errors", async () => {
  for (const failure of ["busy", "unsaved", "identity", "close"]) {
    const options = { busy: failure === "busy" };
    const app = fixture(options);
    try {
      const goal = await attach(app);
      if (failure === "unsaved") app.ctx.sessionManager.getSessionFile = () => undefined;
      if (failure === "identity") app.ctx.sessionManager.getSessionId = () => "different-session";
      if (failure === "close") options.rpc = async (method) => { if (method === "workspace.close") throw new Error("protected: pinned workspace"); };
      app.confirms.push(true);
      await app.commands.get("goal-park").handler("", app.ctx);
      assert.ok(app.notifications.some((notice) => notice.level === "error"), failure);
      assert.equal(registry.readGoal(goal.id).status, failure === "close" ? "parked" : "active");
      assert.equal(app.cmuxCalls.some((call) => call.method === "workspace.close"), failure === "close");
      assert.equal(await app.events.get("tool_call")({}, app.ctx), undefined, "failed close releases tool guard");
    } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
  }
});

test("goal-done separately confirms closure, saving completion and session before closing only its own workspace", async () => {
  const options = { runningJobs: 2 };
  const app = fixture(options);
  try {
    const goal = await attach(app);
    progressHelpers.addGoalTask(goal.id, "Retained work", "agent");
    options.rpc = async (method, params) => {
      if (method !== "workspace.close") return;
      assert.deepEqual(params, { workspace_id: goal.cmux.workspaceId, force: true });
      const saved = registry.readGoal(goal.id);
      assert.equal(saved.status, "done");
      assert.equal(saved.pi.sessionFile, app.sessionFile);
      assert.match(fs.readFileSync(app.sessionFile, "utf8"), /goal-done-checkpoint/);
      assert.deepEqual(app.effects, ["idle", "goal-done-checkpoint"]);
      assert.equal(progressHelpers.readGoalProgress(goal.id).tasks.length, 1);
      assert.equal(stopStore.listGoalStopEvents({ goalId: goal.id })[0].reason, "accepted");
      assert.ok(app.cmuxCalls.some(call => call.command?.startsWith("clear_status ")));
      assert.deepEqual(await app.events.get("tool_call")({}, app.ctx), { block: true, reason: "Goal runtime is unavailable or closing" });
    };
    app.confirms.push(true, true);
    await app.commands.get("goal-done").handler("", app.ctx);
    assert.deepEqual(app.confirmPrompts.map(([title]) => title), ["Complete goal?", "Close completed goal workspace?"]);
    assert.match(app.confirmPrompts[1][1], /2 supervised job/);
    assert.match(app.confirmPrompts[1][1], /Other terminal panes/);
    assert.match(app.confirmPrompts[1][1], /stops Pi and all processes/);
    assert.match(app.confirmPrompts[1][1], /goal stays completed/);
    assert.equal(app.cmuxCalls.filter(call => call.method === "workspace.close").length, 1);
    assert.equal(app.notifications.some(notice => notice.level === "error"), false, JSON.stringify(app.notifications));
    assert.ok(fs.existsSync(app.repository));
    assert.equal(app.calls.some(call => call.args.includes("forget")), false);
    assert.throws(() => lifecycleState.assertGoalStopped(goal.id), /live Pi/);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("goal-done cancellation keeps the workspace open; declining or dismissing only closure retains completion", async () => {
  for (const cancellation of ["completion", "close", "dismiss", "no-ui"]) {
    const app = fixture();
    try {
      const goal = await attach(app);
      const beforeSession = fs.readFileSync(app.sessionFile, "utf8");
      const completed = cancellation === "close" || cancellation === "dismiss";
      app.confirms.push(completed, cancellation === "dismiss" ? undefined : false);
      if (cancellation === "no-ui") app.ctx.hasUI = false;
      await app.commands.get("goal-done").handler("", app.ctx);
      assert.equal(registry.readGoal(goal.id).status, completed ? "done" : "active", cancellation);
      assert.equal(app.cmuxCalls.some(call => call.method === "workspace.close"), false);
      assert.equal(fs.readFileSync(app.sessionFile, "utf8"), beforeSession);
      assert.equal(stopStore.listGoalStopEvents({ goalId: goal.id }).length, completed ? 1 : 0);
      assert.equal(app.confirmPrompts.length, cancellation === "no-ui" ? 0 : completed ? 2 : 1);
      assert.equal(await app.events.get("tool_call")({}, app.ctx), undefined);
    } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
  }
});

test("goal-done close failures preserve completion and release the lifecycle guard", async () => {
  for (const failure of ["busy", "pending", "unsaved", "invalid-file", "surface", "close"]) {
    const options = { busy: failure === "busy", pending: failure === "pending" };
    const app = fixture(options);
    try {
      const goal = await attach(app);
      if (failure === "unsaved") app.ctx.sessionManager.getSessionFile = () => undefined;
      if (failure === "invalid-file") fs.writeFileSync(app.sessionFile, JSON.stringify({ type: "session", id: "wrong-session" }) + "\n");
      options.rpc = async method => {
        if (method === "workspace.close" && failure === "close") throw new Error("close acknowledgement lost");
        if (method === "surface.list" && failure === "surface") throw new Error("socket unavailable");
      };
      app.confirms.push(true, true);
      await app.commands.get("goal-done").handler("", app.ctx);
      assert.equal(registry.readGoal(goal.id).status, "done", failure);
      assert.ok(app.notifications.some(notice => notice.level === "error" && /completion was saved/.test(notice.message)), failure);
      assert.equal(app.cmuxCalls.filter(call => call.method === "workspace.close").length, failure === "close" ? 1 : 0, failure);
      assert.equal(await app.events.get("tool_call")({}, app.ctx), undefined, "failed close releases tool guard");
      // A cancelled retry must be allowed, without automatically retrying the close.
      app.confirms.length = 0;
      const prompts = app.confirmPrompts.length;
      await app.commands.get("goal-done").handler("", app.ctx);
      assert.equal(app.confirmPrompts.length, prompts + 1);
    } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
  }
});

test("goal-done cannot complete another session's goal in the same workspace", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    app.ctx.sessionManager.getSessionId = () => "different-session";
    app.confirms.push(true, true);
    await app.commands.get("goal-done").handler("", app.ctx);
    assert.equal(registry.readGoal(goal.id).status, "active");
    assert.equal(app.confirmPrompts.length, 0);
    assert.equal(app.cmuxCalls.some(call => call.method === "workspace.close"), false);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("goal-done still offers optional closure if clearing native status fails", async () => {
  const options = {};
  const app = fixture(options);
  try {
    const goal = await attach(app);
    options.failStatus = true;
    app.confirms.push(true, true);
    await app.commands.get("goal-done").handler("", app.ctx);
    assert.equal(registry.readGoal(goal.id).status, "done");
    assert.ok(app.notifications.some(notice => notice.level === "warning" && /native status/.test(notice.message)));
    assert.equal(app.cmuxCalls.filter(call => call.method === "workspace.close").length, 1);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("goal-done refuses closure when the goal or session changes during close confirmation", async () => {
  for (const change of ["binding", "session", "reopened"]) {
    const app = fixture();
    try {
      const goal = await attach(app);
      app.ctx.ui.confirm = async title => {
        if (title === "Close completed goal workspace?") {
          if (change === "binding") registry.updateGoal(goal.id, current => ({ ...current, cmux: { workspaceId: "another-workspace" } }));
          if (change === "session") app.ctx.sessionManager.getSessionId = () => "another-session";
          if (change === "reopened") registry.updateGoal(goal.id, current => ({ ...current, status: "active" }));
        }
        return true;
      };
      await app.commands.get("goal-done").handler("", app.ctx);
      assert.equal(app.cmuxCalls.some(call => call.method === "workspace.close"), false, change);
      assert.ok(app.notifications.some(notice => notice.level === "error"));
      assert.deepEqual(app.effects, ["idle"]);
      assert.equal(registry.readGoal(goal.id).status, change === "reopened" ? "active" : "done");
    } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
  }
});

test("goal-done holds the lifecycle gate through both confirmations", async () => {
  for (const title of ["Complete goal?", "Close completed goal workspace?"]) {
    const app = fixture();
    try {
      await attach(app);
      let entered, confirm;
      const waiting = new Promise(resolve => { entered = resolve; });
      app.ctx.ui.confirm = async current => {
        if (current !== title) return true;
        entered();
        return new Promise(resolve => { confirm = resolve; });
      };
      const first = app.commands.get("goal-done").handler("", app.ctx);
      await waiting;
      await app.commands.get("goal-done").handler("", app.ctx);
      await app.commands.get("goal-park").handler("", app.ctx);
      await assert.rejects(agentFork(app), /already running/);
      confirm(false);
      await first;
      assert.equal(app.notifications.filter(notice => /already running/.test(notice.message)).length, 2);
      assert.equal(app.cmuxCalls.some(call => call.method === "workspace.close"), false);
    } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
  }
});

test("closed-goal resume preserves caller, saved session, jj files, progress, and creates atomic panes", async () => {
  const app = fixture();
  try {
    const { source, target } = await closedTarget(app);
    progressHelpers.addGoalTask(target.id, "Still unfinished", "agent");
    const beforeSession = fs.readFileSync(target.pi.sessionFile, "utf8");
    app.confirms.push(true);
    await app.commands.get("goal-resume").handler(target.id, app.ctx);
    const creation = app.cmuxCalls.find((call) => call.method === "workspace.create");
    assert.ok(creation, JSON.stringify(app.notifications));
    assert.equal(creation.params.layout.split, 2 / 3);
    const panes = creation.params.layout.children;
    const piCommand = panes[0].pane.surfaces[0].command;
    assert.ok(piCommand.includes(`exec '${process.execPath}' '${process.argv[1]}' --session `), "resume pins the current Pi interpreter and entry");
    assert.doesNotMatch(piCommand, /exec pi --session /);
    assert.ok(piCommand.includes("'\"'\"'"), "session path is shell quoted");
    assert.match(panes[1].pane.surfaces[0].command, /exec fish -l/);
    assert.equal(creation.params.workspace_env.PI_GOAL_ID, target.id);
    assert.equal(creation.params.operation_id, creation.params.workspace_env.PI_GOAL_RESUME_TOKEN);
    assert.equal(creation.params.working_directory, target.jj.workspaceRoot);
    assert.equal(registry.readGoal(source.id).cmux.workspaceId, source.cmux.workspaceId);
    assert.equal(registry.readGoal(source.id).status, "parked", "parking another goal remains logical, not physical closure");
    const resumed = registry.readGoal(target.id);
    assert.equal(resumed.pi.sessionId, target.pi.sessionId);
    assert.equal(resumed.pi.sessionFile, target.pi.sessionFile);
    assert.equal(resumed.status, "active");
    assert.notEqual(resumed.cmux.workspaceId, source.cmux.workspaceId);
    assert.equal(progressHelpers.readGoalProgress(target.id).tasks[0].text, "Still unfinished");
    assert.equal(fs.readFileSync(target.pi.sessionFile, "utf8"), beforeSession);
    assert.ok(!app.cmuxCalls.some((call) => call.method === "workspace.close"));
    assert.ok(!app.calls.some((call) => call.args.includes("add") || call.args.includes("forget")));
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("resume validates session, runtime, CLI entry, capabilities, cancellation, and inventory", async () => {
  for (const failure of ["missing-session", "mismatched-session", "missing-workspace", "runtime", "missing-cli", "capabilities", "cancel", "inventory"]) {
    const options = {};
    const app = fixture(options);
    const originalCli = process.argv[1];
    try {
      const { source, target } = await closedTarget(app);
      if (failure === "missing-session") fs.unlinkSync(target.pi.sessionFile);
      if (failure === "mismatched-session") fs.writeFileSync(target.pi.sessionFile, '{"type":"session","id":"other"}\n');
      if (failure === "missing-workspace") fs.rmSync(target.pi.cwd, { recursive: true });
      if (failure === "runtime") lifecycleState.claimGoalRuntime(target.id, target.pi.sessionId, target.cmux.workspaceId);
      if (failure === "missing-cli") process.argv[1] = path.join(app.root, "missing-pi-entry");
      options.rpc = async (method) => {
        if (failure === "capabilities" && method === "system.capabilities") return { capabilities: [] };
        if (failure === "inventory" && method === "window.list") return {};
      };
      app.confirms.push(failure !== "cancel");
      await app.commands.get("goal-resume").handler(target.id, app.ctx);
      assert.ok(!app.cmuxCalls.some((call) => call.method === "workspace.create"), failure);
      assert.equal(registry.readGoal(source.id).status, "active");
      assert.equal(registry.readGoal(target.id).status, "parked");
      if (failure !== "cancel") assert.ok(app.notifications.some((notice) => notice.level === "error"), failure);
      if (failure === "missing-cli") {
        const db = openWorkflowDatabase();
        try { assert.equal(db.prepare("SELECT count(*) AS n FROM goal_resume_claims WHERE goal_id = ?").get(target.id).n, 0); }
        finally { db.close(); }
      }
    } finally { process.argv[1] = originalCli; app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
  }
});

test("uncertain resume retries use the same operation; exhausted attempts need confirmed recovery", async () => {
  const options = {};
  const app = fixture(options);
  try {
    const { source, target } = await closedTarget(app);
    let failure = "socket timed out";
    options.rpc = async (method) => { if (method === "workspace.create" && failure) throw new Error(failure); };
    for (let attempt = 0; attempt < 2; attempt++) {
      app.confirms.push(true);
      await app.commands.get("goal-resume").handler(target.id, app.ctx);
    }
    let creates = app.cmuxCalls.filter((call) => call.method === "workspace.create");
    assert.equal(creates.length, 2);
    assert.equal(creates[0].params.operation_id, creates[1].params.operation_id);
    assert.equal(registry.readGoal(source.id).status, "active");
    failure = "already_completed: workspace.create operation already completed";
    app.confirms.push(true);
    await app.commands.get("goal-resume").handler(target.id, app.ctx);
    failure = undefined;
    app.confirms.push(true);
    await app.commands.get("goal-resume").handler(target.id, app.ctx);
    assert.equal(app.cmuxCalls.filter((call) => call.method === "workspace.create").length, 3, "no new launch without recovery approval");
    app.confirms.push(true);
    await app.commands.get("goal-resume").handler(`${target.id} --recover`, app.ctx);
    creates = app.cmuxCalls.filter((call) => call.method === "workspace.create");
    assert.equal(creates.length, 4);
    assert.notEqual(creates[0].params.operation_id, creates.at(-1).params.operation_id);
    assert.equal(registry.readGoal(target.id).status, "active");
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("runtime and launch claims reject duplicates, survive reload, and acknowledge startup races", async () => {
  const options = {};
  const app = fixture(options);
  try {
    const { source, target } = await closedTarget(app);
    const token = lifecycleState.reserveGoalResume(target.id);
    assert.throws(() => lifecycleState.reserveGoalResume(target.id), /in flight/);
    assert.throws(() => lifecycleState.claimGoalRuntime(target.id, target.pi.sessionId, "new-workspace", "wrong-token"), /owns this goal/);
    assert.throws(() => lifecycleState.claimGoalRuntime(target.id, "wrong-session", "new-workspace", token), /does not match/);
    lifecycleState.settleGoalResume(target.id, token);
    options.rpc = async (method, params) => {
      if (method === "workspace.create") {
        assert.equal(params.operation_id, token);
        lifecycleState.claimGoalRuntime(target.id, target.pi.sessionId, "CCCCCCCC-CCCC-4CCC-8CCC-CCCCCCCCCCCC", token);
      }
    };
    app.confirms.push(true);
    await app.commands.get("goal-resume").handler(target.id, app.ctx);
    assert.equal(registry.readGoal(target.id).status, "active");
    assert.equal(registry.readGoal(source.id).status, "parked");
    assert.throws(() => lifecycleState.claimGoalRuntime(target.id, target.pi.sessionId, "other", undefined, process.pid + 1), /live Pi/);
    lifecycleState.claimGoalRuntime(target.id, target.pi.sessionId, "CCCCCCCC-CCCC-4CCC-8CCC-CCCCCCCCCCCC", token);
    assert.throws(() => lifecycleState.assertGoalStopped(target.id), /live Pi/);
    const db = openWorkflowDatabase();
    db.prepare("DELETE FROM goal_runtimes WHERE goal_id = ?").run(target.id);
    lifecycleState.assertGoalStopped(target.id);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM goal_resume_claims").get().n, 0);
    assert.equal(db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get().v, 8);
    assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
    db.close();
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("open targets in another window are selected without creation or caller closure", async () => {
  const options = {};
  const app = fixture(options);
  try {
    const { target } = await closedTarget(app);
    options.rpc = async (method, params) => {
      if (method === "window.list") return { windows: [{ id: "window-a" }, { id: "window-b" }] };
      if (method === "workspace.list") return { workspaces: params.window_id === "window-b" ? [{ id: target.cmux.workspaceId.toLowerCase() }] : [] };
    };
    await app.commands.get("goal-resume").handler(target.id, app.ctx);
    const selected = app.cmuxCalls.find((call) => call.method === "workspace.select");
    assert.equal(selected.params.window_id, "window-b");
    assert.equal(app.confirmPrompts.length, 0);
    assert.ok(!app.cmuxCalls.some((call) => ["workspace.create", "workspace.close"].includes(call.method)));
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("one-shot Pi in an occupied goal workspace does not attach even with inherited PI_GOAL_ID", async () => {
  for (const inheritedGoalId of [false, true]) {
    const app = fixture();
    try {
      const goal = await attach(app);
      const before = registry.readGoal(goal.id);
      if (inheritedGoalId) process.env.PI_GOAL_ID = goal.id;
      app.ctx.sessionManager.getSessionId = () => "one-shot-session";
      app.ctx.sessionManager.getSessionFile = () => undefined;
      await app.events.get("session_start")({ reason: "startup" }, app.ctx);
      assert.equal(await app.events.get("tool_call")({ type: "read", input: {} }, app.ctx), undefined);
      assert.equal(app.effects.includes("shutdown"), false);
      assert.deepEqual(registry.readGoal(goal.id), before);
      const db = openWorkflowDatabase();
      try {
        assert.equal(db.prepare("SELECT session_id FROM goal_runtimes WHERE goal_id = ?").get(goal.id).session_id, "session-test");
      } finally { db.close(); }
    } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
  }
});

test("session identity wins over inherited selectors so duplicate goal runtimes stay blocked", async () => {
  for (const inheritedGoalId of [false, true]) {
    const app = fixture();
    try {
      const goalA = await attach(app);
      const goalB = registry.writeGoal({ ...goalA, id: "goal-b", name: "Goal B", slug: "goal-b",
        status: "parked", jj: { ...goalA.jj, workspaceRoot: `${app.repository}-b` },
        pi: { sessionId: "session-b", cwd: `${app.repository}-b` },
        cmux: { workspaceId: "CCCCCCCC-CCCC-4CCC-8CCC-CCCCCCCCCCCC" } });
      lifecycleState.claimGoalRuntime(goalB.id, "session-b", goalB.cmux.workspaceId, undefined, process.ppid);
      if (inheritedGoalId) process.env.PI_GOAL_ID = goalA.id;
      app.ctx.sessionManager.getSessionId = () => "session-b";
      assert.equal(registry.goalForContext(process.env.PI_GOAL_ID, process.env.CMUX_WORKSPACE_ID, "session-b")?.id, goalB.id);
      await app.events.get("session_start")({ reason: "startup" }, app.ctx);
      assert.ok(app.effects.includes("shutdown"));
      assert.equal((await app.events.get("tool_call")({ type: "read", input: {} }, app.ctx)).block, true);
      assert.equal(registry.readGoal(goalA.id).pi.sessionId, "session-test");
      assert.equal(registry.readGoal(goalB.id).pi.sessionId, "session-b");
      const db = openWorkflowDatabase();
      try {
        assert.equal(db.prepare("SELECT pid FROM goal_runtimes WHERE goal_id = ?").get(goalB.id).pid, process.ppid);
      } finally { db.close(); }
    } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
  }
});

test("plan mode agrees with goal lifecycle about one-shot attachment", async () => {
  for (const inheritedGoalId of [false, true]) {
    const app = fixture();
    try {
      const goal = await attach(app);
      planMode(app.pi);
      if (inheritedGoalId) process.env.PI_GOAL_ID = goal.id;
      app.ctx.sessionManager.getSessionId = () => "one-shot-session";
      await app.commands.get("plan").handler("", app.ctx);
      assert.match(app.notifications.at(-1).message, /No goal is attached/);
      const oneShotPrompt = await app.events.get("before_agent_start")({ systemPrompt: "Base" }, app.ctx);
      assert.match(oneShotPrompt.systemPrompt, /No goal is attached/);
      app.ctx.sessionManager.getSessionId = () => "session-test";
      await app.commands.get("plan").handler("", app.ctx);
      await app.commands.get("plan").handler("", app.ctx);
      assert.match(app.notifications.at(-1).message, /When a durable plan is useful/);
      const ownerPrompt = await app.events.get("before_agent_start")({ systemPrompt: "Base" }, app.ctx);
      assert.match(ownerPrompt.systemPrompt, /Small tasks can skip plan creation/);
    } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
  }
});

test("first goal startup with explicit goal ID binds its new session", async () => {
  const app = fixture();
  try {
    const now = new Date().toISOString();
    const goal = registry.writeGoal({
      version: 1, id: "new-goal", name: "New goal", slug: "new-goal", status: "creating",
      createdAt: now, updatedAt: now, repositoryRoot: app.repository,
      jj: { workspaceRoot: app.repository, workspaceName: "default", changeId: "sourcechange",
        commitId: "sourcecommit", ancestry: "existing" },
      pi: {}, cmux: { workspaceId: "pending-new-goal" }, externalRuns: [],
    });
    registry.updateGoal(goal.id, current => ({ ...current, cmux: { workspaceId: process.env.CMUX_WORKSPACE_ID } }));
    assert.equal(registry.goalForContext(undefined, process.env.CMUX_WORKSPACE_ID, "session-test"), null);
    await app.events.get("session_start")({ reason: "startup" }, app.ctx);
    assert.equal(registry.readGoal(goal.id).pi.sessionId, undefined);
    const db = openWorkflowDatabase();
    try {
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM goal_runtimes WHERE goal_id = ?").get(goal.id).n, 0);
    } finally { db.close(); }
    registry.updateGoal(goal.id, current => ({ ...current, cmux: { workspaceId: "pending-new-goal" } }));
    assert.equal(registry.goalForContext(undefined, process.env.CMUX_WORKSPACE_ID, "session-test"), null);
    process.env.PI_GOAL_ID = goal.id;
    await app.events.get("session_start")({ reason: "startup" }, app.ctx);
    assert.equal(registry.readGoal(goal.id).pi.sessionId, "session-test");
    assert.equal(registry.readGoal(goal.id).cmux.workspaceId, process.env.CMUX_WORKSPACE_ID);
    assert.equal(await app.events.get("tool_call")({ type: "read", input: {} }, app.ctx), undefined);
    assert.equal(app.effects.includes("shutdown"), false);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("resumed startup binds identity before projecting progress; duplicates cannot execute tools", async () => {
  for (const duplicate of [false, true]) {
    const app = fixture();
    try {
      const { target } = await closedTarget(app);
      progressHelpers.addGoalTask(target.id, "Resume this task", "agent");
      const token = duplicate ? undefined : lifecycleState.reserveGoalResume(target.id);
      if (duplicate) lifecycleState.claimGoalRuntime(target.id, target.pi.sessionId, target.cmux.workspaceId, undefined, process.ppid);
      process.env.PI_GOAL_ID = target.id;
      process.env.CMUX_WORKSPACE_ID = "CCCCCCCC-CCCC-4CCC-8CCC-CCCCCCCCCCCC";
      if (token) process.env.PI_GOAL_RESUME_TOKEN = token;
      app.ctx.cwd = target.pi.cwd;
      app.ctx.sessionManager.getSessionId = () => target.pi.sessionId;
      app.ctx.sessionManager.getSessionFile = () => target.pi.sessionFile;
      app.cmuxCalls.length = 0;
      await app.events.get("session_start")({ reason: "startup" }, app.ctx);
      if (duplicate) {
        assert.ok(app.effects.includes("shutdown"));
        assert.equal((await app.events.get("tool_call")({}, app.ctx)).block, true);
        assert.equal(registry.readGoal(target.id).cmux.workspaceId, target.cmux.workspaceId);
      } else {
        assert.equal(registry.readGoal(target.id).cmux.workspaceId, process.env.CMUX_WORKSPACE_ID);
        assert.equal(registry.readGoal(target.id).pi.sessionFile, target.pi.sessionFile);
        assert.ok(!app.cmuxCalls.some((call) => JSON.stringify(call).includes(target.cmux.workspaceId)), "no projection uses the old closed workspace");
        assert.ok(app.cmuxCalls.some((call) => JSON.stringify(call).includes(process.env.CMUX_WORKSPACE_ID)));
        await app.events.get("session_start")({ reason: "reload" }, app.ctx);
        assert.ok(!app.effects.includes("shutdown"), "the same process may reclaim ownership on reload");
      }
    } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
  }
});

test("registry validates, persists atomically, and resolves context", () => {
  const app = fixture();
  try {
    const now = new Date().toISOString();
    const goal = registry.writeGoal({
      version: 1,
      id: "goal-1",
      name: "Safe goal",
      slug: "safe-goal",
      status: "active",
      createdAt: now,
      updatedAt: now,
      repositoryRoot: app.repository,
      jj: {
        workspaceRoot: app.repository,
        workspaceName: "default",
        changeId: "change1",
        commitId: "commit1",
        ancestry: "existing",
      },
      pi: { sessionId: "session-test", cwd: app.repository },
      cmux: { workspaceId: process.env.CMUX_WORKSPACE_ID, surfaceId: process.env.CMUX_SURFACE_ID },
      externalRuns: [],
    });
    assert.equal(registry.readGoal(goal.id)?.name, "Safe goal");
    assert.equal(registry.goalForContext(undefined, process.env.CMUX_WORKSPACE_ID, undefined), null);
    assert.equal(registry.goalForContext(undefined, process.env.CMUX_WORKSPACE_ID, "session-test")?.id, goal.id);
    assert.equal(registry.findGoal("goal-")?.id, goal.id);
    const database = registry.workflowDatabasePath();
    const directoryMode = fs.statSync(path.dirname(database)).mode & 0o777;
    const fileMode = fs.statSync(database).mode & 0o777;
    assert.equal(directoryMode, 0o700);
    assert.equal(fileMode, 0o600);
  } finally {
    app.restore();
  }
});

test("goal command attaches, renames, parks, and completes without deleting workspaces", async () => {
  const app = fixture();
  try {
    let goal = await attach(app);
    assert.equal(goal.status, "active");
    assert.equal(goal.jj.changeId, "sourcechange");
    assert.equal(goal.cmux.workspaceId, process.env.CMUX_WORKSPACE_ID);
    assert.ok(app.cmuxCalls.some((call) => call.kind === "rpc" && call.method === "workspace.rename"));

    app.confirms.push(true);
    await app.commands.get("goal-park").handler("", app.ctx);
    goal = registry.readGoal(goal.id);
    assert.equal(goal.status, "parked");

    await app.commands.get("goal").handler("Renamed pilot", app.ctx);
    goal = registry.readGoal(goal.id);
    assert.equal(goal.name, "Renamed pilot");
    assert.equal(goal.status, "active");

    app.confirms.push(true);
    await app.commands.get("goal-done").handler("", app.ctx);
    goal = registry.readGoal(goal.id);
    assert.equal(goal.status, "done");
    assert.ok(app.cmuxCalls.some((call) => call.kind === "command" && call.command.startsWith("clear_status ")));
  } finally {
    app.restore();
  }
});

test("goal-delete forgets and removes a closed, clean, completed fork", async () => {
  const app = fixture({ workspaceNames: "default\ngoal-delete\n" });
  try {
    const source = await attach(app, "Source goal");
    const workspaceRoot = path.join(app.root, "workspaces", "repo", "delete-me");
    fs.mkdirSync(workspaceRoot, { recursive: true });
    const now = new Date().toISOString();
    const target = registry.writeGoal({
      ...source,
      id: "delete-goal",
      name: "Delete goal",
      slug: "delete-goal",
      status: "done",
      createdAt: now,
      updatedAt: now,
      jj: {
        ...source.jj,
        workspaceRoot,
        workspaceName: "goal-delete",
        changeId: "deletechange",
        commitId: "deletecommit",
        ancestry: "independent",
      },
      pi: { sessionId: "delete-session", cwd: workspaceRoot },
      cmux: { workspaceId: "13131313-1313-4313-8313-131313131313" },
    });
    progressHelpers.addGoalTask(target.id, "Disposable task", "agent");
    app.confirms.push(true);
    await app.commands.get("goal-delete").handler(target.id, app.ctx);

    assert.equal(registry.readGoal(target.id), null);
    assert.equal(fs.existsSync(workspaceRoot), false);
    assert.ok(app.calls.some((call) => call.command === "jj" && call.args.includes("forget") && call.args.includes("goal-delete") && call.args.includes("--ignore-working-copy")));
    assert.ok(app.calls.some((call) => call.command === "jj" && call.args.includes("list") && call.args.includes("--ignore-working-copy")));
    const checks = app.calls.filter((call) => call.args.includes("diff"));
    assert.equal(checks.length, 2, "recheck disk changes after confirmation");
    assert.ok(checks.every(call => call.args.includes("snapshot.auto-update-stale=false")), "never recover a checkout during a cleanliness check");
    assert.match(app.notifications.at(-1).message, /Deleted completed goal/);
  } finally {
    app.restore();
    fs.rmSync(app.root, { recursive: true, force: true });
  }
});

test("archiving a closed fork retains SQLite and chat history but blocks resume", async () => {
  const options = { workspaceNames: "default\narchive-goal\n" };
  const app = fixture(options);
  try {
    const source = await attach(app);
    const workspaceRoot = path.join(app.root, "workspaces", "repo", "archive-goal");
    fakeManagedWorkspace(app, workspaceRoot);
    const goal = registry.writeGoal({ ...source, id: "archive-goal", name: "Archive goal", slug: "archive-goal", status: "done",
      jj: { ...source.jj, workspaceRoot, workspaceName: "archive-goal", ancestry: "independent" },
      pi: { sessionId: "archive-session", sessionFile: app.sessionFile, cwd: workspaceRoot },
      cmux: { workspaceId: "17171717-1717-4717-8717-171717171717" } });
    progressHelpers.addGoalTask(goal.id, "Keep history", "user");
    assert.equal(registry.goalForContext(goal.id, goal.cmux.workspaceId, goal.pi.sessionId)?.id, goal.id);
    app.confirms.push(false);
    await app.commands.get("goal-archive").handler(goal.id, app.ctx);
    assert.match(app.confirmPrompts.at(-1)[1], /Only unbookmarked empty goal tips may be abandoned; bookmarks and nonempty work remain/);
    assert.equal(registry.readGoal(goal.id).archive, undefined);
    assert.equal(fs.existsSync(workspaceRoot), true);
    assert.ok(!app.calls.some((call) => call.args.includes("forget") || call.args.includes("abandon")));
    app.confirms.push(true);
    await app.commands.get("goal-archive").handler(goal.id, app.ctx);
    const archived = registry.readGoal(goal.id);
    assert.equal(archived.archive.state, "archived");
    assert.equal(archived.status, "done");
    assert.equal(fs.existsSync(workspaceRoot), false);
    assert.equal(fs.existsSync(app.sessionFile), true);
    assert.equal(progressHelpers.readGoalProgress(goal.id).tasks[0].text, "Keep history");
    assert.equal(registry.goalForContext(goal.id, goal.cmux.workspaceId, goal.pi.sessionId), null);
    assert.throws(() => lifecycleState.claimGoalRuntime(goal.id, goal.pi.sessionId, goal.cmux.workspaceId), /Archived goals/);
    assert.ok(app.calls.some((call) => call.args.includes("forget") && call.args.includes("archive-goal")));
    await app.commands.get("goal-archives").handler(goal.id, app.ctx);
    assert.match(app.notifications.at(-1).message, /Saved Pi session:.*saved-session\.jsonl/);
    assert.match(app.notifications.at(-1).message, /jj change: sourcechange/);
    await app.commands.get("goal-resume").handler(goal.id, app.ctx);
    assert.equal(app.cmuxCalls.some((call) => call.method === "workspace.create"), false);
    const replacement = path.join(app.root, "replacement-checkout");
    fakeManagedWorkspace(app, replacement);
    options.workspaceRoots = { "archive-goal": replacement };
    const callsBefore = app.calls.length;
    app.confirms.push(true);
    await app.commands.get("goal-delete").handler(goal.id, app.ctx);
    assert.equal(registry.readGoal(goal.id), null);
    assert.equal(fs.existsSync(replacement), true);
    assert.equal(app.calls.slice(callsBefore).filter((call) => call.args.includes("forget")).length, 0,
      "deleting an archived record must never forget a reused jj workspace name");
    const db = openWorkflowDatabase();
    try { assert.equal(db.prepare("SELECT count(*) AS n FROM goal_archives WHERE goal_id = ?").get(goal.id).n, 0); }
    finally { db.close(); }
    assert.equal(fs.existsSync(app.sessionFile), true, "deletion preserves the saved chat file");
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("agent archive lists goals and archives an explicit batch after one confirmation", async () => {
  const app = fixture({ workspaceNames: "default\nfirst-archive\nsecond-archive\n" });
  try {
    const source = await attach(app);
    const goals = ["first-archive", "second-archive"].map((id) => {
      const workspaceRoot = path.join(app.root, "workspaces", "repo", id);
      fakeManagedWorkspace(app, workspaceRoot);
      return registry.writeGoal({ ...source, id, name: id, slug: id, status: "done",
        jj: { ...source.jj, workspaceRoot, workspaceName: id, ancestry: "independent" },
        pi: { sessionId: `${id}-session`, sessionFile: app.sessionFile, cwd: workspaceRoot },
        cmux: { workspaceId: `cmux-${id}` } });
    });
    const listed = await app.tools.get("goal_archive_candidates").execute("list", {}, undefined, undefined, app.ctx);
    assert.deepEqual(goals.map((goal) => goal.id).sort(), listed.details.goals.filter((item) => goals.some((goal) => goal.id === item.id)).map((item) => item.id).sort());
    const archive = app.tools.get("goal_archive");
    app.confirms.push(false);
    const cancelled = await archive.execute("cancel", { selectors: goals.map((goal) => goal.id) }, undefined, undefined, app.ctx);
    assert.equal(cancelled.details.status, "cancelled");
    assert.ok(goals.every((goal) => fs.existsSync(goal.jj.workspaceRoot)));
    app.confirms.push(true);
    const result = await archive.execute("apply", { selectors: goals.map((goal) => goal.id) }, undefined, undefined, app.ctx);
    assert.equal(result.details.status, "completed");
    assert.deepEqual(result.details.results.map((entry) => entry.status), ["archived", "archived"]);
    assert.equal(app.confirmPrompts.length, 2, "one prompt per batch, including the cancelled attempt");
    assert.ok(app.confirmPrompts[1][1].includes(goals[0].id) && app.confirmPrompts[1][1].includes(goals[1].id));
    assert.ok(goals.every((goal) => !fs.existsSync(goal.jj.workspaceRoot) && registry.readGoal(goal.id).archive.state === "archived"));
    assert.ok(fs.existsSync(app.sessionFile));
    assert.equal(app.calls.filter((call) => call.args.includes("forget")).length, 2);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("agent archive stops a batch after an incomplete goal and reports remaining goals as skipped", async () => {
  const options = { workspaceNames: "default\nfirst-archive\nsecond-archive\n" };
  const app = fixture(options);
  try {
    const source = await attach(app);
    const goals = ["first-archive", "second-archive"].map((id) => {
      const workspaceRoot = path.join(app.root, "workspaces", "repo", id);
      fakeManagedWorkspace(app, workspaceRoot);
      return registry.writeGoal({ ...source, id, name: id, slug: id, status: "done",
        jj: { ...source.jj, workspaceRoot, workspaceName: id, ancestry: "independent" },
        pi: { sessionId: `${id}-session`, cwd: workspaceRoot }, cmux: { workspaceId: `cmux-${id}` } });
    });
    options.exec = async (_command, args) => args.includes("forget") && args.includes("first-archive")
      ? { code: 1, stdout: "", stderr: "forget failed" } : undefined;
    app.confirms.push(true);
    const result = await app.tools.get("goal_archive").execute("batch", { selectors: goals.map((goal) => goal.id) }, undefined, undefined, app.ctx);
    assert.equal(result.details.status, "partial");
    assert.deepEqual(result.details.results.map((entry) => entry.status), ["failed", "skipped"]);
    assert.equal(registry.readGoal(goals[0].id).archive.state, "archiving");
    assert.equal(fs.existsSync(goals[1].jj.workspaceRoot), true);
    assert.equal(registry.readGoal(goals[1].id).archive, undefined);
    assert.equal(app.confirmPrompts.length, 1);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("agent batch preflights every goal and rechecks each checkout after confirmation", async () => {
  for (const scenario of ["preflight", "after-confirmation", "resume-claim"]) {
    const options = { workspaceNames: "default\nfirst-archive\nsecond-archive\n" };
    const app = fixture(options);
    try {
      const source = await attach(app);
      const goals = ["first-archive", "second-archive"].map((id) => {
        const workspaceRoot = path.join(app.root, "workspaces", "repo", id);
        fakeManagedWorkspace(app, workspaceRoot);
        return registry.writeGoal({ ...source, id, name: id, slug: id, status: "done",
          jj: { ...source.jj, workspaceRoot, workspaceName: id, ancestry: "independent" },
          pi: { sessionId: `${id}-session`, cwd: workspaceRoot }, cmux: { workspaceId: `cmux-${id}` } });
      });
      const file = path.join(goals[1].jj.workspaceRoot, "late-untracked.txt");
      if (scenario === "preflight") fs.writeFileSync(file, "keep\n");
      if (scenario === "resume-claim") {
        const token = lifecycleState.reserveGoalResume(goals[1].id);
        lifecycleState.settleGoalResume(goals[1].id, token);
      }
      if (scenario === "after-confirmation") {
        const confirm = app.ctx.ui.confirm;
        app.ctx.ui.confirm = async (...args) => {
          const answer = await confirm(...args);
          fs.writeFileSync(file, "keep\n");
          return answer;
        };
      }
      app.confirms.push(true);
      const archive = app.tools.get("goal_archive");
      const selectors = goals.map((goal) => goal.id);
      if (scenario !== "after-confirmation") {
        await assert.rejects(archive.execute("batch", { selectors }, undefined, undefined, app.ctx),
          scenario === "preflight" ? /untracked or ignored file/ : /outcome is unresolved/);
        assert.equal(app.confirmPrompts.length, 0);
        assert.ok(goals.every((goal) => fs.existsSync(goal.jj.workspaceRoot) && !registry.readGoal(goal.id).archive));
        if (scenario === "preflight") {
          fs.rmSync(file);
          await assert.rejects(archive.execute("duplicates", { selectors: [selectors[0], selectors[0]] }, undefined, undefined, app.ctx), /distinct goals/);
          app.ctx.hasUI = false;
          await assert.rejects(archive.execute("no-ui", { selectors }, undefined, undefined, app.ctx), /interactive batch confirmation/);
          assert.equal(app.confirmPrompts.length, 0);
        }
      } else {
        const result = await archive.execute("batch", { selectors }, undefined, undefined, app.ctx);
        assert.deepEqual(result.details.results.map((item) => item.status), ["archived", "failed"]);
        assert.equal(fs.existsSync(goals[0].jj.workspaceRoot), false);
        assert.equal(fs.readFileSync(file, "utf8"), "keep\n");
        assert.equal(registry.readGoal(goals[1].id).archive, undefined);
        assert.equal(app.confirmPrompts.length, 1);
      }
    } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
  }
});

test("agent archive cancellation stops before confirmation or between completed removals", async () => {
  for (const scenario of ["before", "confirmation", "after-first"]) {
    const app = fixture({ workspaceNames: "default\nfirst-archive\nsecond-archive\n" });
    try {
      const source = await attach(app);
      const goals = ["first-archive", "second-archive"].map((id) => {
        const workspaceRoot = path.join(app.root, "workspaces", "repo", id);
        fakeManagedWorkspace(app, workspaceRoot);
        return registry.writeGoal({ ...source, id, name: id, slug: id, status: "done",
          jj: { ...source.jj, workspaceRoot, workspaceName: id, ancestry: "independent" },
          pi: { sessionId: `${id}-session`, cwd: workspaceRoot }, cmux: { workspaceId: `cmux-${id}` } });
      });
      const controller = new AbortController();
      if (scenario === "before") controller.abort();
      if (scenario === "confirmation") {
        const confirm = app.ctx.ui.confirm;
        app.ctx.ui.confirm = async (...args) => { const answer = await confirm(...args); controller.abort(); return answer; };
      }
      if (scenario === "after-first") {
        const notify = app.ctx.ui.notify;
        app.ctx.ui.notify = (...args) => {
          notify(...args);
          if (args[0].includes("Goal archived, but its empty jj tip was not abandoned")) controller.abort();
        };
      }
      app.confirms.push(true);
      const result = await app.tools.get("goal_archive").execute("cancel", { selectors: goals.map((goal) => goal.id) },
        controller.signal, undefined, app.ctx);
      if (scenario === "after-first") {
        assert.equal(result.details.status, "partial");
        assert.deepEqual(result.details.results.map((entry) => entry.status), ["archived", "skipped"]);
        assert.equal(fs.existsSync(goals[0].jj.workspaceRoot), false);
        assert.equal(fs.existsSync(goals[1].jj.workspaceRoot), true);
      } else {
        assert.equal(result.details.status, "cancelled");
        assert.equal(app.confirmPrompts.length, scenario === "before" ? 0 : 1);
        assert.ok(goals.every((goal) => fs.existsSync(goal.jj.workspaceRoot) && !registry.readGoal(goal.id).archive));
      }
    } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
  }
});

test("batch preflight protects saved sessions belonging to other and archived goals", async () => {
  const options = { workspaceNames: "default\nfirst-goal\nsecond-goal\n", fileList: "retained-session.jsonl\0" };
  const app = fixture(options);
  try {
    const source = await attach(app);
    const secondRoot = path.join(app.root, "workspaces", "repo", "second-goal");
    fakeManagedWorkspace(app, secondRoot);
    const retained = path.join(secondRoot, "retained-session.jsonl");
    fs.writeFileSync(retained, "retained chat\n");
    const firstRoot = path.join(app.root, "workspaces", "repo", "first-goal");
    fakeManagedWorkspace(app, firstRoot);
    const first = registry.writeGoal({ ...source, id: "first-goal", name: "First", slug: "first-goal", status: "done",
      jj: { ...source.jj, workspaceRoot: firstRoot, workspaceName: "first-goal", ancestry: "independent" },
      pi: { sessionId: "first-session", sessionFile: retained, cwd: firstRoot }, cmux: { workspaceId: "34343434-3434-4434-8434-343434343434" } });
    const second = registry.writeGoal({ ...source, id: "second-goal", name: "Second", slug: "second-goal", status: "done",
      jj: { ...source.jj, workspaceRoot: secondRoot, workspaceName: "second-goal", ancestry: "independent" },
      pi: { sessionId: "second-session", sessionFile: app.sessionFile, cwd: secondRoot }, cmux: { workspaceId: "35353535-3535-4535-8535-353535353535" } });
    await assert.rejects(app.tools.get("goal_archive").execute("cross", { selectors: [first.id, second.id] }, undefined, undefined, app.ctx),
      /saved Pi session resolves inside/);
    assert.equal(app.confirmPrompts.length, 0);
    assert.equal(fs.readFileSync(retained, "utf8"), "retained chat\n");
    assert.ok([first, second].every((goal) => fs.existsSync(goal.jj.workspaceRoot) && !registry.readGoal(goal.id).archive));
    const db = openWorkflowDatabase();
    try { db.prepare("INSERT INTO goal_archives(goal_id,state,original_status,started_at,archived_at) VALUES (?,?,?,?,?)")
      .run(first.id, "archived", "done", new Date().toISOString(), new Date().toISOString()); }
    finally { db.close(); }
    await assert.rejects(app.tools.get("goal_archive").execute("archived-owner", { selectors: [second.id] }, undefined, undefined, app.ctx),
      /saved Pi session resolves inside/);
    assert.equal(fs.readFileSync(retained, "utf8"), "retained chat\n");
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("manual archive accepts any status only when the goal workspace and Pi are closed", async () => {
  const options = { openWorkspaceId: "18181818-1818-4818-8818-181818181818", workspaceNames: "default\nactive-goal\n" };
  const app = fixture(options);
  try {
    const source = await attach(app);
    const workspaceRoot = path.join(app.root, "workspaces", "repo", "active-goal");
    fakeManagedWorkspace(app, workspaceRoot);
    const goal = registry.writeGoal({ ...source, id: "active-goal", name: "Active goal", slug: "active-goal", status: "active",
      jj: { ...source.jj, workspaceRoot, workspaceName: "active-goal", ancestry: "independent" },
      pi: { sessionId: "active-session", cwd: workspaceRoot },
      cmux: { workspaceId: options.openWorkspaceId } });
    await app.commands.get("goal-archive").handler(goal.id, app.ctx);
    assert.match(app.notifications.at(-1).message, /Close the goal's cmux workspace/);
    assert.equal(registry.readGoal(goal.id).archive, undefined);
    options.openWorkspaceId = undefined;
    options.exec = async (_command, args) => args.includes("diff") ? { code: 0, stdout: "M unsaved.txt\n", stderr: "" } : undefined;
    await app.commands.get("goal-archive").handler(goal.id, app.ctx);
    assert.match(app.notifications.at(-1).message, /not empty/);
    assert.equal(registry.readGoal(goal.id).archive, undefined);
    options.exec = undefined;
    fs.writeFileSync(path.join(workspaceRoot, "ignored-secret.txt"), "ignored but not disposable\n");
    await app.commands.get("goal-archive").handler(goal.id, app.ctx);
    assert.match(app.notifications.at(-1).message, /untracked or ignored file/);
    assert.equal(registry.readGoal(goal.id).archive, undefined);
    fs.rmSync(path.join(workspaceRoot, "ignored-secret.txt"));
    app.confirms.push(true);
    await app.commands.get("goal-archive").handler(goal.id, app.ctx);
    assert.equal(registry.readGoal(goal.id).archive.originalStatus, "active");
    assert.equal(registry.readGoal(goal.id).status, "parked", "archive must not claim an unfinished goal is done");
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("archived saved sessions are denied on startup before any tools can run", async () => {
  for (const state of ["archiving", "archived"]) {
    const app = fixture();
    try {
      const source = await attach(app);
      const goal = registry.writeGoal({ ...source, id: `startup-${state}`, name: `Startup ${state}`, slug: `startup-${state}`,
        status: "parked", jj: { ...source.jj, workspaceRoot: path.join(app.root, "workspaces", state), ancestry: "independent" },
        pi: { sessionId: `session-${state}`, cwd: path.join(app.root, "workspaces", state) },
        cmux: { workspaceId: `workspace-${state}` } });
      const db = openWorkflowDatabase();
      try { db.prepare("INSERT INTO goal_archives(goal_id,state,original_status,started_at,archived_at) VALUES (?,?,?,?,?)")
        .run(goal.id, state, "parked", new Date().toISOString(), state === "archived" ? new Date().toISOString() : null); }
      finally { db.close(); }
      process.env.PI_GOAL_ID = goal.id;
      process.env.CMUX_WORKSPACE_ID = goal.cmux.workspaceId;
      app.ctx.sessionManager.getSessionId = () => goal.pi.sessionId;
      await app.events.get("session_start")({ reason: "startup" }, app.ctx);
      assert.ok(app.effects.includes("shutdown"), state);
      assert.equal((await app.events.get("tool_call")({ type: "read", input: {} }, app.ctx)).block, true);
      assert.match(app.notifications.at(-1).message, /Refusing archived goal runtime/);
      assert.equal(registry.readGoal(goal.id).pi.sessionId, goal.pi.sessionId);
    } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
  }
});

test("archive refuses an unresolved resume claim even after its busy bit clears", async () => {
  const app = fixture({ workspaceNames: "default\nuncertain-goal\n" });
  try {
    const source = await attach(app);
    const workspaceRoot = path.join(app.root, "workspaces", "repo", "uncertain-goal");
    fakeManagedWorkspace(app, workspaceRoot);
    const goal = registry.writeGoal({ ...source, id: "uncertain-goal", name: "Uncertain goal", slug: "uncertain-goal", status: "done",
      jj: { ...source.jj, workspaceRoot, workspaceName: "uncertain-goal", ancestry: "independent" },
      pi: { sessionId: "uncertain-session", cwd: workspaceRoot }, cmux: { workspaceId: "26262626-2626-4262-8262-262626262626" } });
    const token = lifecycleState.reserveGoalResume(goal.id);
    lifecycleState.settleGoalResume(goal.id, token);
    app.confirms.push(true);
    await app.commands.get("goal-archive").handler(goal.id, app.ctx);
    assert.match(app.notifications.at(-1).message, /outcome is unresolved/);
    assert.equal(registry.readGoal(goal.id).archive, undefined);
    assert.equal(fs.existsSync(workspaceRoot), true);
    assert.ok(!app.calls.some((call) => call.args.includes("forget") || call.args.includes("abandon")));
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("archived goal paths stay reserved for new workspace destinations", async () => {
  const app = fixture();
  try {
    const source = await attach(app);
    const old = path.join(app.root, "workspaces", "repo", "repeat");
    const goal = registry.writeGoal({ ...source, id: "old-repeat", name: "Repeat", slug: "repeat", status: "done",
      jj: { ...source.jj, workspaceRoot: old, workspaceName: "old-repeat", ancestry: "independent" },
      pi: { sessionId: "old-repeat-session", cwd: old }, cmux: { workspaceId: "27272727-2727-4272-8272-272727272727" } });
    const db = openWorkflowDatabase();
    try { db.prepare("INSERT INTO goal_archives(goal_id,state,original_status,started_at,archived_at) VALUES (?,?,?,?,?)")
      .run(goal.id, "archived", "done", new Date().toISOString(), new Date().toISOString()); }
    finally { db.close(); }
    const destination = registry.deriveWorkspaceDestination(app.repository, "repeat", "new-repeat-goal");
    assert.notEqual(destination, old);
    assert.match(destination, /repeat-new-re/);
    assert.equal(registry.readGoal(goal.id).archive.state, "archived");
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("failed jj forget leaves a resumable archive checkpoint and retry preserves history", async () => {
  const options = { workspaceNames: "default\nretry-goal\n" };
  const app = fixture(options);
  try {
    const source = await attach(app);
    const workspaceRoot = path.join(app.root, "workspaces", "repo", "retry-goal");
    fakeManagedWorkspace(app, workspaceRoot);
    const goal = registry.writeGoal({ ...source, id: "retry-goal", name: "Retry goal", slug: "retry-goal", status: "parked",
      jj: { ...source.jj, workspaceRoot, workspaceName: "retry-goal", ancestry: "independent" },
      pi: { sessionId: "retry-session", cwd: workspaceRoot }, cmux: { workspaceId: "19191919-1919-4919-8919-191919191919" } });
    options.exec = async (_command, args) => args.includes("forget") ? { code: 1, stdout: "", stderr: "forget failed" } : undefined;
    app.confirms.push(true);
    await app.commands.get("goal-archive").handler(goal.id, app.ctx);
    assert.equal(registry.readGoal(goal.id).archive.state, "archiving");
    assert.equal(fs.existsSync(workspaceRoot), true, "a failed forget leaves the verified checkout intact for retry");
    assert.equal(registry.readGoal(goal.id).archive.tip.commitId, "a".repeat(40));
    assert.equal(registry.goalForContext(goal.id, goal.cmux.workspaceId, goal.pi.sessionId), null);
    assert.throws(() => lifecycleState.reserveGoalResume(goal.id), /Archived goals/);
    options.exec = undefined;
    app.confirms.push(true);
    await app.commands.get("goal-archive").handler(goal.id, app.ctx);
    assert.equal(registry.readGoal(goal.id).archive.state, "archived");
    assert.equal(fs.existsSync(workspaceRoot), false);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("archive refuses a replacement repository even with an empty working-copy change", async () => {
  const app = fixture({ workspaceNames: "default\nreplacement\n" });
  try {
    const source = await attach(app);
    const workspaceRoot = path.join(app.root, "workspaces", "repo", "replacement");
    fs.mkdirSync(workspaceRoot, { recursive: true });
    const initialized = spawnSync("jj", ["git", "init", workspaceRoot], { cwd: app.root, encoding: "utf8" });
    assert.equal(initialized.status, 0, initialized.stderr);
    fs.writeFileSync(path.join(workspaceRoot, "unique.txt"), "do not lose this repository\n");
    const status = spawnSync("jj", ["-R", workspaceRoot, "status"], { cwd: app.root, encoding: "utf8" });
    assert.equal(status.status, 0, status.stderr);
    const next = spawnSync("jj", ["-R", workspaceRoot, "new"], { cwd: app.root, encoding: "utf8" });
    assert.equal(next.status, 0, next.stderr);
    const goal = registry.writeGoal({ ...source, id: "replacement", name: "Replacement", slug: "replacement", status: "done",
      jj: { ...source.jj, workspaceRoot, workspaceName: "default", ancestry: "independent" },
      pi: { sessionId: "replacement-session", cwd: workspaceRoot }, cmux: { workspaceId: "24242424-2424-4242-8242-242424242424" } });
    await app.commands.get("goal-archive").handler(goal.id, app.ctx);
    assert.match(app.notifications.at(-1).message, /different jj repository/);
    assert.equal(app.confirmPrompts.length, 0);
    assert.equal(registry.readGoal(goal.id).archive, undefined);
    assert.equal(fs.readFileSync(path.join(workspaceRoot, "unique.txt"), "utf8"), "do not lose this repository\n");
    assert.ok(fs.existsSync(path.join(workspaceRoot, ".jj", "repo")));
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("partial archive removal resumes from an identity-pinned quarantine without touching a replacement", async () => {
  const options = { workspaceNames: "default\npartial-goal\n", fileList: "tracked.txt\0" };
  const app = fixture(options);
  const originalRemove = fs.rmSync;
  try {
    const source = await attach(app);
    const workspaceRoot = path.join(app.root, "workspaces", "repo", "partial-goal");
    fakeManagedWorkspace(app, workspaceRoot);
    fs.writeFileSync(path.join(workspaceRoot, "tracked.txt"), "tracked work\n");
    const goal = registry.writeGoal({ ...source, id: "partial-goal", name: "Partial goal", slug: "partial-goal", status: "done",
      jj: { ...source.jj, workspaceRoot, workspaceName: "partial-goal", ancestry: "independent" },
      pi: { sessionId: "partial-session", cwd: workspaceRoot }, cmux: { workspaceId: "25252525-2525-4252-8252-252525252525" } });
    const quarantine = path.join(app.root, "workspaces", ".goal-archive-quarantine", goal.id);
    let failOnce = true;
    fs.rmSync = (file, flags) => {
      if (file === quarantine && failOnce) {
        failOnce = false;
        originalRemove(path.join(file, "tracked.txt"));
        throw new Error("partial removal");
      }
      return originalRemove(file, flags);
    };
    app.confirms.push(true);
    await app.commands.get("goal-archive").handler(goal.id, app.ctx);
    fs.rmSync = originalRemove;
    assert.equal(registry.readGoal(goal.id).archive.state, "archiving");
    assert.equal(fs.existsSync(workspaceRoot), false);
    assert.equal(fs.existsSync(quarantine), true);
    assert.equal(registry.readGoal(goal.id).archive.removal.ino, fs.lstatSync(quarantine).ino);
    fs.mkdirSync(workspaceRoot, { recursive: true });
    fs.writeFileSync(path.join(workspaceRoot, "replacement.txt"), "keep this new path\n");
    await app.commands.get("goal-archive").handler(goal.id, app.ctx);
    assert.equal(fs.readFileSync(path.join(workspaceRoot, "replacement.txt"), "utf8"), "keep this new path\n");
    assert.equal(registry.readGoal(goal.id).archive.state, "archiving");
    originalRemove(workspaceRoot, { recursive: true });
    app.confirms.push(true);
    await app.commands.get("goal-archive").handler(goal.id, app.ctx);
    assert.equal(registry.readGoal(goal.id).archive.state, "archived");
    assert.equal(fs.existsSync(quarantine), false);
    assert.equal(fs.existsSync(app.sessionFile), true);
  } finally { fs.rmSync = originalRemove; app.restore(); originalRemove(app.root, { recursive: true, force: true }); }
});

test("archive rejects a separate .git store, unresolved creation, and session paths inside the checkout", async () => {
  for (const scenario of ["git-store", "pending-create", "session", "symlinked-session"]) {
    const options = { workspaceNames: "default\nprotected-goal\n", fileList: "saved.jsonl\0" };
    const app = fixture(options);
    try {
      const source = await attach(app);
      const workspaceRoot = path.join(app.root, "workspaces", "repo", "protected-goal");
      fakeManagedWorkspace(app, workspaceRoot);
      const saved = path.join(workspaceRoot, "saved.jsonl");
      fs.writeFileSync(saved, "saved chat\n");
      if (scenario === "git-store") {
        fs.mkdirSync(path.join(workspaceRoot, ".git", "refs"), { recursive: true });
        fs.writeFileSync(path.join(workspaceRoot, ".git", "refs", "important"), "git-only history\n");
      }
      const link = path.join(app.root, "session-link.jsonl");
      if (scenario === "symlinked-session") fs.symlinkSync(saved, link);
      const goal = registry.writeGoal({ ...source, id: "protected-goal", name: "Protected", slug: "protected-goal",
        status: scenario === "pending-create" ? "error" : "done",
        jj: { ...source.jj, workspaceRoot, workspaceName: "protected-goal", ancestry: "independent" },
        pi: { sessionId: "protected-session", sessionFile: scenario === "session" ? saved : scenario === "symlinked-session" ? link : app.sessionFile, cwd: workspaceRoot },
        cmux: { workspaceId: scenario === "pending-create" ? "pending-protected-goal" : "30303030-3030-4030-8030-303030303030" } });
      await app.commands.get("goal-archive").handler(goal.id, app.ctx);
      assert.equal(app.confirmPrompts.length, 0, scenario);
      assert.equal(registry.readGoal(goal.id).archive, undefined, scenario);
      assert.equal(fs.readFileSync(saved, "utf8"), "saved chat\n", scenario);
      assert.equal(fs.existsSync(workspaceRoot), true, scenario);
      assert.ok(!app.calls.some((call) => call.args.includes("forget")), scenario);
      assert.match(app.notifications.at(-1).message, scenario === "git-store" ? /separate .git/ : scenario === "pending-create" ? /creation is unresolved/ : /saved Pi session resolves inside/);
    } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
  }
});

test("archive retry refuses a replacement jj registration after a failed forget", async () => {
  const options = { workspaceNames: "default\nretry-goal\n" };
  const app = fixture(options);
  try {
    const source = await attach(app);
    const workspaceRoot = path.join(app.root, "workspaces", "repo", "retry-goal");
    fakeManagedWorkspace(app, workspaceRoot);
    const goal = registry.writeGoal({ ...source, id: "retry-goal", name: "Retry", slug: "retry-goal", status: "done",
      jj: { ...source.jj, workspaceRoot, workspaceName: "retry-goal", ancestry: "independent" },
      pi: { sessionId: "retry-session", cwd: workspaceRoot }, cmux: { workspaceId: "31313131-3131-4131-8131-313131313131" } });
    options.exec = async (_command, args) => args.includes("forget") ? { code: 1, stdout: "", stderr: "forget failed" } : undefined;
    app.confirms.push(true);
    await app.commands.get("goal-archive").handler(goal.id, app.ctx);
    assert.equal(registry.readGoal(goal.id).archive.state, "archiving");
    assert.equal(fs.existsSync(workspaceRoot), true);
    options.exec = undefined;
    const replacement = path.join(app.root, "other-workspace");
    fs.mkdirSync(replacement);
    options.workspaceRoots = { "retry-goal": replacement };
    await app.commands.get("goal-archive").handler(goal.id, app.ctx);
    assert.match(app.notifications.at(-1).message, /recorded root does not match/);
    assert.equal(fs.existsSync(workspaceRoot), true);
    assert.equal(fs.existsSync(replacement), true);
    assert.equal(app.calls.filter((call) => call.args.includes("forget")).length, 1);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("archiving preserves a bookmarked empty goal tip and the nonempty parent", async () => {
  const options = {};
  const app = fixture(options);
  try {
    const source = await attach(app);
    fs.rmSync(path.join(app.repository, ".jj"), { recursive: true });
    const runJj = (args) => {
      const result = spawnSync("jj", args, { cwd: app.root, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    runJj(["git", "init", app.repository]);
    const workspaceRoot = path.join(app.root, "workspaces", "repo", "archivable");
    fs.mkdirSync(path.dirname(workspaceRoot), { recursive: true });
    runJj(["-R", app.repository, "workspace", "add", workspaceRoot, "--name", "archivable"]);
    fs.writeFileSync(path.join(workspaceRoot, "kept.txt"), "completed work\n");
    runJj(["-R", workspaceRoot, "status"]);
    runJj(["-R", workspaceRoot, "new", "-m", "Empty goal tip\n\nDisposable scratch test change."]);
    const tip = runJj(["-R", workspaceRoot, "log", "-r", "@", "--no-graph", "-T", "change_id"]);
    const parent = runJj(["-R", workspaceRoot, "log", "-r", "@-", "--no-graph", "-T", "change_id"]);
    runJj(["-R", app.repository, "bookmark", "create", "archivable-local", "-r", tip]);
    const goal = registry.writeGoal({ ...source, id: "archivable", name: "Archivable", slug: "archivable", status: "done",
      jj: { ...source.jj, workspaceRoot, workspaceName: "archivable", ancestry: "independent" },
      pi: { sessionId: "archivable-session", cwd: workspaceRoot }, cmux: { workspaceId: "22222222-2222-4222-8222-222222222222" } });
    options.exec = async (command, args) => {
      const result = spawnSync(command, args, { cwd: app.root, encoding: "utf8" });
      return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
    };
    app.confirms.push(true);
    const result = await app.tools.get("goal_archive").execute("bookmarked", { selectors: [goal.id] }, undefined, undefined, app.ctx);
    assert.equal(result.details.results[0].status, "archived");
    assert.equal(result.details.results[0].pruning, "retained");
    assert.match(result.details.results[0].warning, /not abandoned/);
    assert.equal(registry.readGoal(goal.id).archive.state, "archived");
    assert.equal(fs.existsSync(workspaceRoot), false);
    assert.ok(app.notifications.some((notice) => /not abandoned/.test(notice.message)), JSON.stringify(app.notifications));
    assert.match(runJj(["-R", app.repository, "bookmark", "list", "-T", 'name ++ "\\n"']), /archivable-local/);
    const visible = runJj(["-R", app.repository, "log", "-r", "all()", "--no-graph", "-T", 'change_id ++ "\\n"']);
    assert.ok(visible.split("\n").includes(tip), "the bookmarked goal tip must remain visible");
    assert.ok(visible.split("\n").includes(parent), "nonempty completed work must remain recoverable");
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("archive abandons an unbookmarked empty tip without rewriting completed work", async () => {
  const options = {};
  const app = fixture(options);
  try {
    const source = await attach(app);
    fs.rmSync(path.join(app.repository, ".jj"), { recursive: true });
    const runJj = (args) => {
      const result = spawnSync("jj", args, { cwd: app.root, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    runJj(["git", "init", app.repository]);
    const workspaceRoot = path.join(app.root, "workspaces", "repo", "empty-tip");
    fs.mkdirSync(path.dirname(workspaceRoot), { recursive: true });
    runJj(["-R", app.repository, "workspace", "add", workspaceRoot, "--name", "empty-tip"]);
    fs.writeFileSync(path.join(workspaceRoot, "kept.txt"), "preserved work\n");
    runJj(["-R", workspaceRoot, "status"]);
    runJj(["-R", workspaceRoot, "new", "-m", "Empty tip\n\nDisposable scratch test."]);
    const tip = runJj(["-R", workspaceRoot, "log", "-r", "@", "--no-graph", "-T", "commit_id"]);
    const parent = runJj(["-R", workspaceRoot, "log", "-r", "@-", "--no-graph", "-T", "commit_id"]);
    const goal = registry.writeGoal({ ...source, id: "empty-tip", name: "Empty tip", slug: "empty-tip", status: "done",
      jj: { ...source.jj, workspaceRoot, workspaceName: "empty-tip", ancestry: "independent" },
      pi: { sessionId: "empty-session", cwd: workspaceRoot }, cmux: { workspaceId: "32323232-3232-4232-8232-323232323232" } });
    options.exec = async (command, args) => {
      const result = spawnSync(command, args, { cwd: app.root, encoding: "utf8" });
      return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
    };
    app.confirms.push(true);
    await app.commands.get("goal-archive").handler(goal.id, app.ctx);
    assert.equal(registry.readGoal(goal.id).archive.state, "archived");
    assert.ok(app.notifications.some((notice) => /Abandoned unbookmarked empty goal tip/.test(notice.message)));
    const visible = runJj(["-R", app.repository, "log", "-r", "all()", "--no-graph", "-T", 'commit_id ++ "\\n"']).split("\n");
    assert.ok(!visible.includes(tip));
    assert.ok(visible.includes(parent));
    assert.equal(fs.existsSync(workspaceRoot), false);
    assert.ok(!runJj(["-R", app.repository, "workspace", "list", "-T", 'name ++ "\\n"']).split("\n").includes("empty-tip"));
    assert.ok(!app.calls.some((call) => call.args.includes("bookmark")));
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("atomic prune guard preserves a new descendant or bookmark added just before abandon", async () => {
  for (const scenario of ["descendant", "bookmark"]) {
    const options = {};
    const app = fixture(options);
    try {
      const source = await attach(app);
      fs.rmSync(path.join(app.repository, ".jj"), { recursive: true });
      const runJj = (args) => {
        const result = spawnSync("jj", args, { cwd: app.root, encoding: "utf8" });
        assert.equal(result.status, 0, result.stderr);
        return result.stdout.trim();
      };
      runJj(["git", "init", app.repository]);
      const workspaceRoot = path.join(app.root, "workspaces", "repo", "race-tip");
      fs.mkdirSync(path.dirname(workspaceRoot), { recursive: true });
      runJj(["-R", app.repository, "workspace", "add", workspaceRoot, "--name", "race-tip"]);
      fs.writeFileSync(path.join(workspaceRoot, "kept.txt"), "valuable work\n");
      runJj(["-R", workspaceRoot, "status"]);
      runJj(["-R", workspaceRoot, "new", "-m", "Empty tip\n\nScratch race regression."]);
      const tip = runJj(["-R", workspaceRoot, "log", "-r", "@", "--no-graph", "-T", "commit_id"]);
      const goal = registry.writeGoal({ ...source, id: "race-tip", name: "Race tip", slug: "race-tip", status: "done",
        jj: { ...source.jj, workspaceRoot, workspaceName: "race-tip", ancestry: "independent" },
        pi: { sessionId: "race-session", cwd: workspaceRoot }, cmux: { workspaceId: "29292929-2929-4292-8292-292929292929" } });
      let injected = false;
      const otherRoot = path.join(app.root, "other-workspace");
      options.exec = async (command, args) => {
        if (args.includes("abandon") && !injected) {
          injected = true;
          if (scenario === "descendant") runJj(["-R", app.repository, "workspace", "add", otherRoot, "--name", "other", "-r", tip]);
          else runJj(["-R", app.repository, "bookmark", "create", "new-protected", "-r", tip]);
        }
        const result = spawnSync(command, args, { cwd: app.root, encoding: "utf8" });
        return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
      };
      app.confirms.push(true);
      await app.commands.get("goal-archive").handler(goal.id, app.ctx);
      assert.equal(registry.readGoal(goal.id).archive.state, "archived");
      assert.equal(injected, true);
      assert.ok(app.notifications.some((notice) => notice.level === "warning" && /not abandoned/.test(notice.message)), scenario);
      const bookmarks = runJj(["-R", app.repository, "bookmark", "list", "-r", tip, "-T", 'name ++ "\\n"']);
      if (scenario === "bookmark") assert.match(bookmarks, /new-protected/);
      else {
        assert.equal(bookmarks, "", "a new descendant alone must prevent abandonment");
        assert.equal(runJj(["-R", app.repository, "log", "-r", "parents(other@)", "--no-graph", "-T", "commit_id"]), tip);
      }
      assert.ok(runJj(["-R", app.repository, "log", "-r", "all()", "--no-graph", "-T", 'commit_id ++ "\\n"']).split("\n").includes(tip));
    } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
  }
});

test("archive never abandons a tip with descendants or an external-remote bookmark", async () => {
  for (const scenario of ["descendant", "external-remote"]) {
    const options = { workspaceNames: "default\nunsafe-tip\n" };
    const app = fixture(options);
    try {
      const source = await attach(app);
      const workspaceRoot = path.join(app.root, "workspaces", "repo", "unsafe-tip");
      fakeManagedWorkspace(app, workspaceRoot);
      const goal = registry.writeGoal({ ...source, id: "unsafe-tip", name: "Unsafe tip", slug: "unsafe-tip", status: "done",
        jj: { ...source.jj, workspaceRoot, workspaceName: "unsafe-tip", ancestry: "independent" },
        pi: { sessionId: "unsafe-session", cwd: workspaceRoot }, cmux: { workspaceId: "23232323-2323-4232-8232-232323232323" } });
      options.exec = async (_command, args) => {
        const revision = args[args.indexOf("-r") + 1];
        if (args.includes("log") && typeof revision === "string" && revision.includes("empty()")) {
          return { code: 0, stdout: `${"a".repeat(40)}\n`, stderr: "" };
        }
        if (args.includes("log") && typeof revision === "string" && revision.includes("descendants(")) {
          return { code: 0, stdout: scenario === "descendant" ? `${"b".repeat(40)}\n` : "", stderr: "" };
        }
        if (args.includes("bookmark") && args.includes("list") && args.includes("-r")) {
          return { code: 0, stdout: "unsafe-local\n", stderr: "" };
        }
        if (args.includes("bookmark") && args.includes("--all-remotes")) {
          return { code: 0, stdout: "origin\n", stderr: "" };
        }
        return undefined;
      };
      app.confirms.push(true);
      await app.commands.get("goal-archive").handler(goal.id, app.ctx);
      assert.equal(registry.readGoal(goal.id).archive.state, "archived");
      assert.equal(fs.existsSync(workspaceRoot), false);
      assert.ok(app.calls.some((call) => call.args.includes("abandon") && call.args.join(" ").includes("~bookmarks()")
        && call.args.join(" ").includes("~remote_bookmarks()")), scenario);
      assert.ok(!app.calls.some((call) => call.args.includes("bookmark") && call.args.includes("forget")), scenario);
      assert.ok(app.notifications.some((notice) => notice.level === "warning" && /not abandoned/.test(notice.message)), scenario);
    } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
  }
});

test("archive refuses a sparse checkout with excluded unsnapshotted tracked bytes", async () => {
  const options = {};
  const app = fixture(options);
  try {
    const source = await attach(app);
    fs.rmSync(path.join(app.repository, ".jj"), { recursive: true });
    const runJj = (args) => {
      const result = spawnSync("jj", args, { cwd: app.root, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    runJj(["git", "init", app.repository]);
    fs.writeFileSync(path.join(app.repository, "kept.txt"), "keep\n");
    fs.writeFileSync(path.join(app.repository, "excluded.txt"), "original\n");
    runJj(["-R", app.repository, "status"]);
    const workspaceRoot = path.join(app.root, "workspaces", "repo", "sparse-archive");
    fs.mkdirSync(path.dirname(workspaceRoot), { recursive: true });
    runJj(["-R", app.repository, "workspace", "add", workspaceRoot, "--name", "sparse-archive", "-r", "@"]);
    runJj(["-R", workspaceRoot, "new", "-m", "Empty goal tip\n\nSparse archive regression."]);
    runJj(["-R", workspaceRoot, "sparse", "set", "--clear", "--add", "kept.txt"]);
    const excluded = path.join(workspaceRoot, "excluded.txt");
    fs.writeFileSync(excluded, "unique unsnapshotted bytes\n");
    assert.equal(runJj(["-R", workspaceRoot, "--config", "snapshot.auto-update-stale=false", "diff", "--summary", "-r", "@"]), "");
    assert.match(runJj(["-R", workspaceRoot, "--ignore-working-copy", "file", "list", "-r", "@", "-T", 'path ++ "\\n"']), /excluded\.txt/);
    const goal = registry.writeGoal({ ...source, id: "sparse-archive", name: "Sparse archive", slug: "sparse-archive", status: "done",
      jj: { ...source.jj, workspaceRoot, workspaceName: "sparse-archive", ancestry: "independent" },
      pi: { sessionId: "sparse-session", cwd: workspaceRoot }, cmux: { workspaceId: "36363636-3636-4636-8636-363636363636" } });
    options.exec = async (command, args) => {
      const result = spawnSync(command, args, { cwd: app.root, encoding: "utf8" });
      return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
    };
    await app.commands.get("goal-archive").handler(goal.id, app.ctx);
    assert.match(app.notifications.at(-1).message, /non-full sparse checkout/);
    assert.equal(app.confirmPrompts.length, 0);
    assert.equal(registry.readGoal(goal.id).archive, undefined);
    assert.equal(fs.readFileSync(excluded, "utf8"), "unique unsnapshotted bytes\n");
    assert.ok(runJj(["-R", app.repository, "workspace", "list", "-T", 'name ++ "\\n"']).split("\n").includes("sparse-archive"));
    assert.ok(!app.calls.some((call) => call.args.includes("forget") || (call.args.includes("sparse") && call.args.includes("set"))));
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("goal-archive refuses stale jj workspaces without updating or deleting unsnapshotted files", async () => {
  const options = {};
  const app = fixture(options);
  try {
    const source = await attach(app);
    fs.rmSync(path.join(app.repository, ".jj"), { recursive: true });
    const runJj = (args) => {
      const result = spawnSync("jj", args, { cwd: app.root, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      return result;
    };
    runJj(["git", "init", app.repository]);
    const workspaceRoot = path.join(app.root, "workspaces", "repo", "stale-archive");
    fs.mkdirSync(path.dirname(workspaceRoot), { recursive: true });
    runJj(["-R", app.repository, "workspace", "add", workspaceRoot, "--name", "stale-archive"]);
    fs.writeFileSync(path.join(app.repository, "base.txt"), "base\n");
    runJj(["-R", app.repository, "status"]);
    runJj(["-R", app.repository, "rebase", "-r", "stale-archive@", "-d", "@"]);
    fs.writeFileSync(path.join(workspaceRoot, "local.txt"), "unsnapshotted work\n");
    const goal = registry.writeGoal({ ...source, id: "stale-archive", name: "Stale archive", slug: "stale-archive", status: "done",
      jj: { ...source.jj, workspaceRoot, workspaceName: "stale-archive", ancestry: "independent" },
      pi: { sessionId: "stale-session", cwd: workspaceRoot }, cmux: { workspaceId: "21212121-2121-4121-8121-212121212121" } });
    options.exec = async (command, args) => {
      const result = spawnSync(command, args, { cwd: app.root, encoding: "utf8" });
      return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
    };
    await app.commands.get("goal-archive").handler(goal.id, app.ctx);
    assert.match(app.notifications.at(-1).message, /working copy is stale/);
    assert.equal(app.confirmPrompts.length, 0);
    assert.equal(registry.readGoal(goal.id).archive, undefined);
    assert.equal(fs.readFileSync(path.join(workspaceRoot, "local.txt"), "utf8"), "unsnapshotted work\n");
    assert.ok(!app.calls.some((call) => call.args.includes("forget") || call.args.includes("update-stale")));
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("goal-delete rejects stale jj workspaces without implicit recovery or losing unsnapshotted work", async () => {
  for (const scenario of ["clean", "recorded-dirty", "disk-dirty"]) {
    const dirty = scenario === "recorded-dirty";
    const options = {};
    const app = fixture(options);
    try {
      const source = await attach(app, "Source goal");
      fs.rmSync(path.join(app.repository, ".jj"), { recursive: true });
      const runJj = (args) => {
        const result = spawnSync("jj", args, { cwd: app.root, encoding: "utf8" });
        assert.equal(result.status, 0, result.stderr);
        return result;
      };
      runJj(["git", "init", app.repository]);
      runJj(["-R", app.repository, "config", "set", "--repo", "snapshot.auto-update-stale", "true"]);
      const workspaceName = `stale-${scenario}`;
      const workspaceRoot = path.join(app.root, "workspaces", "repo", workspaceName);
      fs.mkdirSync(path.dirname(workspaceRoot), { recursive: true });
      runJj(["-R", app.repository, "workspace", "add", workspaceRoot, "--name", workspaceName]);
      fs.writeFileSync(path.join(app.repository, "base.txt"), "base\n");
      runJj(["-R", app.repository, "status"]);
      runJj(["-R", app.repository, "rebase", "-r", `${workspaceName}@`, "-d", "@"]);
      if (dirty) {
        runJj(["-R", app.repository, "new", "@"]);
        fs.writeFileSync(path.join(app.repository, "extra.txt"), "unsaved goal work\n");
        runJj(["-R", app.repository, "status"]);
        runJj(["-R", app.repository, "restore", "--from", "@", "--to", `${workspaceName}@`, "root:extra.txt"]);
      }
      if (scenario === "disk-dirty") fs.writeFileSync(path.join(workspaceRoot, "local.txt"), "unsnapshotted work\n");
      const stale = spawnSync("jj", ["-R", workspaceRoot, "--config", "snapshot.auto-update-stale=false", "diff", "--summary", "-r", "@"], { cwd: app.root, encoding: "utf8" });
      assert.equal(stale.status, 1);
      assert.match(stale.stderr, /working copy is stale/);
      const target = registry.writeGoal({
        ...source, id: workspaceName, name: workspaceName, slug: workspaceName, status: "done",
        jj: { ...source.jj, workspaceRoot, workspaceName, ancestry: "independent" },
        pi: { sessionId: `${workspaceName}-session`, cwd: workspaceRoot },
        cmux: { workspaceId: "16161616-1616-4616-8616-161616161616" },
      });
      options.exec = async (command, args) => {
        if (args[1] === app.repository && (args.includes("list") || args.includes("forget"))
          && !args.includes("--ignore-working-copy")) {
          return { code: 1, stdout: "", stderr: "Error: The working copy is stale" };
        }
        const result = spawnSync(command, args, { cwd: app.root, encoding: "utf8" });
        return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
      };
      await app.commands.get("goal-delete").handler(target.id, app.ctx);
      assert.equal(app.confirmPrompts.length, 0, "stale check must not auto-update before asking permission");
      assert.notEqual(registry.readGoal(target.id), null);
      assert.equal(fs.existsSync(workspaceRoot), true);
      assert.ok(!app.calls.some(call => call.args.includes("update-stale") || call.args.includes("forget")));
      assert.ok(app.calls.some(call => call.args.includes("diff") && call.args.includes("snapshot.auto-update-stale=false")));
      assert.match(app.notifications.at(-1).message, /working copy is stale/);
      if (scenario === "disk-dirty") assert.equal(fs.readFileSync(path.join(workspaceRoot, "local.txt"), "utf8"), "unsnapshotted work\n");
      if (scenario === "clean") assert.equal(fs.existsSync(path.join(workspaceRoot, "base.txt")), false, "stale checkout was not updated");
    } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
  }
});

test("goal-delete preserves work or replaced paths discovered after confirmation", async () => {
  for (const replacement of [false, true]) {
    const options = { workspaceNames: "default\nconfirmed-goal\n" };
    const app = fixture(options);
    try {
      const source = await attach(app, "Source goal");
      const workspaceRoot = path.join(app.root, "workspaces", "repo", "confirmed-goal");
      const originalRoot = `${workspaceRoot}-original`;
      fs.mkdirSync(workspaceRoot, { recursive: true });
      const target = registry.writeGoal({
        ...source, id: "confirmed-goal", name: "Confirmed goal", slug: "confirmed-goal", status: "done",
        jj: { ...source.jj, workspaceRoot, workspaceName: "confirmed-goal", ancestry: "independent" },
        pi: { sessionId: "confirmed-goal-session", cwd: workspaceRoot },
        cmux: { workspaceId: "17171717-1717-4717-8717-171717171717" },
      });
      options.exec = async (command, args) => {
        if (command !== "jj" || !args.includes("diff")) return;
        return { code: 0, stdout: fs.existsSync(path.join(workspaceRoot, "new.txt")) ? "A new.txt\n" : "", stderr: "" };
      };
      app.ctx.ui.confirm = async () => {
        if (replacement) {
          fs.renameSync(workspaceRoot, originalRoot);
          fs.mkdirSync(workspaceRoot);
        } else fs.writeFileSync(path.join(workspaceRoot, "new.txt"), "new work\n");
        return true;
      };
      await app.commands.get("goal-delete").handler(target.id, app.ctx);
      assert.notEqual(registry.readGoal(target.id), null);
      assert.equal(fs.existsSync(workspaceRoot), true);
      assert.ok(!app.calls.some(call => call.args.includes("forget") || call.args.includes("update-stale")));
      if (replacement) {
        assert.equal(fs.existsSync(originalRoot), true);
        assert.match(app.notifications.at(-1).message, /workspace path changed/);
      } else {
        assert.equal(fs.readFileSync(path.join(workspaceRoot, "new.txt"), "utf8"), "new work\n");
        assert.equal(app.calls.filter(call => call.args.includes("diff")).length, 2);
        assert.match(app.notifications.at(-1).message, /working-copy change is not empty/);
      }
    } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
  }
});

test("goal-delete refuses dirty or still-open workspaces", async () => {
  for (const options of [{ dirtyWorkspace: true }, { openWorkspaceId: "14141414-1414-4414-8414-141414141414" }]) {
    const app = fixture(options);
    try {
      const source = await attach(app, "Source goal");
      const workspaceRoot = path.join(app.root, "workspaces", "repo", "unsafe-delete");
      fs.mkdirSync(workspaceRoot, { recursive: true });
      const now = new Date().toISOString();
      const target = registry.writeGoal({
        ...source,
        id: `unsafe-${options.dirtyWorkspace ? "dirty" : "open"}`,
        name: "Unsafe goal",
        slug: "unsafe-goal",
        status: "done",
        createdAt: now,
        updatedAt: now,
        jj: { ...source.jj, workspaceRoot, workspaceName: "unsafe-goal", ancestry: "independent" },
        pi: { sessionId: `unsafe-${options.dirtyWorkspace ? "dirty" : "open"}-session`, cwd: workspaceRoot },
        cmux: { workspaceId: options.openWorkspaceId || "15151515-1515-4515-8515-151515151515" },
      });
      app.confirms.push(true);
      await app.commands.get("goal-delete").handler(target.id, app.ctx);
      assert.notEqual(registry.readGoal(target.id), null);
      assert.equal(fs.existsSync(workspaceRoot), true);
    } finally {
      app.restore();
      fs.rmSync(app.root, { recursive: true, force: true });
    }
  }
});

test("goal attachment remains successful when cmux status projection fails", async () => {
  const app = fixture({ failStatus: true });
  try {
    const goal = await attach(app, "Status failure goal");
    assert.equal(goal.status, "active");
    assert.ok(app.notifications.some((item) => item.level === "warning" && /state was saved/.test(item.message)));
    assert.ok(app.notifications.some((item) => item.level === "info" && /Attached goal/.test(item.message)));
  } finally {
    app.restore();
    fs.rmSync(app.root, { recursive: true, force: true });
  }
});

test("goal-resume parks the current goal and selects the target cmux workspace", async () => {
  const app = fixture({ openWorkspaceId: "EEEEEEEE-EEEE-4EEE-8EEE-EEEEEEEEEEEE" });
  try {
    const source = await attach(app);
    const now = new Date().toISOString();
    const target = registry.writeGoal({
      ...source,
      id: "target-goal",
      name: "Target goal",
      slug: "target-goal",
      status: "parked",
      createdAt: now,
      updatedAt: now,
      jj: { ...source.jj, workspaceRoot: `${app.repository}-workspace/target`, workspaceName: "target" },
      pi: { sessionId: "target-session", cwd: `${app.repository}-workspace/target` },
      cmux: { workspaceId: "EEEEEEEE-EEEE-4EEE-8EEE-EEEEEEEEEEEE", surfaceId: "FFFFFFFF-FFFF-4FFF-8FFF-FFFFFFFFFFFF" },
    });
    await app.commands.get("goal-resume").handler(target.id, app.ctx);
    assert.equal(registry.readGoal(source.id).status, "parked");
    assert.equal(registry.readGoal(target.id).status, "active");
    assert.ok(app.cmuxCalls.some((call) => call.kind === "rpc"
      && call.method === "workspace.select" && call.params.workspace_id === target.cmux.workspaceId));
  } finally {
    app.restore();
  }
});

test("goal-resume picker groups active, parked, then done goals and keeps recency within groups", async () => {
  const app = fixture({ openWorkspaceId: "workspace-parked-old" });
  try {
    const source = await attach(app, "Active source");
    const add = (id, name, status, updatedAt) => registry.writeGoal({
      ...source, id, name, slug: id, status, createdAt: updatedAt, updatedAt,
      jj: { ...source.jj, workspaceRoot: path.join(app.root, id), workspaceName: id },
      pi: { sessionId: `session-${id}`, cwd: path.join(app.root, id) },
      cmux: { workspaceId: `workspace-${id}` },
    });
    add("done-new", "Done new", "done", "2099-01-06T00:00:00.000Z");
    add("error-new", "Error new", "error", "2099-01-05T00:00:00.000Z");
    add("parked-new", "Parked new", "parked", "2099-01-04T00:00:00.000Z");
    add("creating-old", "Creating old", "creating", "2099-01-03T00:00:00.000Z");
    add("parked-old", "Parked old", "parked", "2099-01-02T00:00:00.000Z");
    assert.equal(registry.listGoals()[0].name, "Done new", "the registry remains newest-first");
    app.ctx.sessionManager.getSessionId = () => "unattached-session";
    await app.commands.get("goal-resume").handler("", app.ctx);
    const [title, labels] = app.selectionPrompts.at(-1);
    assert.equal(title, "Resume goal");
    assert.deepEqual(labels.map((label) => label.match(/^\[([^\]]+)\] ([^(]+) \(/).slice(1, 3)), [
      ["active", "Active source"], ["parked", "Parked new"], ["parked", "Parked old"],
      ["done", "Done new"], ["error", "Error new"], ["creating", "Creating old"],
    ]);
    assert.equal(app.cmuxCalls.some((call) => call.method === "workspace.select"), false);
    app.selections.push(labels[2]);
    await app.commands.get("goal-resume").handler("", app.ctx);
    assert.ok(app.cmuxCalls.some((call) => call.method === "workspace.select"
      && call.params.workspace_id === "workspace-parked-old"));
    assert.equal(registry.readGoal("parked-old").status, "active");
    assert.equal(registry.readGoal("done-new").status, "done");
    assert.equal(registry.readGoal("parked-new").status, "parked");
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("activating a goal transactionally parks every other active goal", async () => {
  const app = fixture();
  try {
    const source = await attach(app, "Source goal");
    const now = new Date().toISOString();
    const target = registry.writeGoal({
      ...source,
      id: "second-active-goal",
      name: "Second goal",
      slug: "second-goal",
      status: "active",
      createdAt: now,
      updatedAt: now,
      jj: { ...source.jj, workspaceRoot: `${app.repository}-workspace/second`, workspaceName: "second" },
      pi: { sessionId: "second-session", cwd: `${app.repository}-workspace/second` },
      cmux: { workspaceId: "12121212-1212-4212-8212-121212121212" },
    });
    assert.equal(registry.readGoal(source.id).status, "parked");
    assert.equal(registry.readGoal(target.id).status, "active");
    assert.equal(registry.listGoals().filter((goal) => goal.status === "active").length, 1);

    registry.updateGoal(source.id, (goal) => ({ ...goal, status: "active", updatedAt: new Date().toISOString() }));
    assert.equal(registry.readGoal(source.id).status, "active");
    assert.equal(registry.readGoal(target.id).status, "parked");
    assert.equal(registry.listGoals().filter((goal) => goal.status === "active").length, 1);
  } finally {
    app.restore();
    fs.rmSync(app.root, { recursive: true, force: true });
  }
});

test("goal-fork performs no mutation when creation is not confirmed", async () => {
  const app = fixture();
  try {
    await attach(app);
    app.inputs.push(""); app.confirms.push(false);
    await app.commands.get("goal-fork").handler("Other work --independent", app.ctx);
    assert.equal(registry.listGoals().length, 1);
    assert.equal(app.calls.some((call) => call.command === "jj" && call.args.includes("add")), false);
    assert.equal(app.cmuxCalls.some((call) => call.kind === "rpc" && call.method === "workspace.create"), false);
  } finally {
    app.restore();
  }
});

test("confirmed goal-fork creates an isolated jj workspace and native cmux Pi/Fish layout", async () => {
  const app = fixture();
  try {
    const source = await attach(app);
    app.inputs.push(""); app.confirms.push(true);
    await app.commands.get("goal-fork").handler("Other work --stacked", app.ctx);
    const goals = registry.listGoals();
    assert.equal(goals.length, 2);
    assert.equal(registry.readGoal(source.id).status, "parked");
    const child = goals.find((goal) => goal.id !== source.id);
    assert.equal(child.status, "active");
    assert.equal(child.jj.ancestry, "stacked");
    assert.equal(child.cmux.workspaceId, "CCCCCCCC-CCCC-4CCC-8CCC-CCCCCCCCCCCC");
    assert.equal(fs.existsSync(path.dirname(child.jj.workspaceRoot)), true);

    const add = app.calls.find((call) => call.command === "jj" && call.args.includes("add"));
    assert.ok(add.args.includes("--revision"));
    assert.equal(add.args[add.args.indexOf("--revision") + 1], "sourcecommit");
    const launch = app.cmuxCalls.find((call) => call.kind === "rpc" && call.method === "workspace.create");
    assert.equal(launch.params.workspace_env.PI_GOAL_ID, child.id);
    assert.equal(launch.params.focus, true);
    const layout = launch.params.layout;
    assert.equal(layout.direction, "vertical");
    assert.equal(layout.split, 2 / 3);
    assert.match(layout.children[0].pane.surfaces[0].command, /exec pi --name/);
    assert.equal(layout.children[1].pane.surfaces[0].command, "exec fish -l");
    assert.equal(app.cmuxCalls.some((call) => call.kind === "command" && call.command.includes("new-split")), false);
  } finally {
    app.restore();
  }
});

test("goal-new creates an independent jj/cmux workspace from a supplied repo without an attached goal", async () => {
  const app = fixture({ exec: async (_command, args) => {
    if (args.includes("add")) {
      const destination = args.at(-1);
      fs.mkdirSync(path.join(destination, ".jj"), { recursive: true });
      fs.writeFileSync(path.join(destination, ".jj", "repo"), path.relative(path.join(destination, ".jj"), path.join(app.repository, ".jj", "repo")));
    }
  } });
  try {
    app.confirms.push(true);
    await app.commands.get("goal-new").handler(`Fresh work --repo '${app.repository}' --description 'Explore options and boundaries'`, app.ctx);
    const [child] = registry.listGoals();
    assert.equal(child.name, "Fresh work");
    assert.equal(child.jj.ancestry, "independent");
    assert.equal(child.repositoryRoot, app.repository);
    const add = app.calls.find(c => c.args.includes("add"));
    assert.equal(add.args[add.args.indexOf("--revision") + 1], "sourcecommit-");
    assert.equal(handoffs.readGoalDescription(child.id), "Explore options and boundaries");
    const launch = app.cmuxCalls.find(c => c.method === "workspace.create");
    assert.match(launch.params.layout.children[0].pane.surfaces[0].command, /-- '\/goal-description-start'$/);
    assert.doesNotMatch(launch.params.layout.children[0].pane.surfaces[0].command, /Explore options/);
    assert.match(app.confirmPrompts[0][1], /use relevant available tools for read-only research.*remaining scope questions together/);
    assert.equal(app.notifications.at(-1).level, "info");
    assert.equal(app.inputPrompts.length, 0, "an explicit description bypasses the prompt");
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("equals-form quoted description stays out of jj and Pi process arguments", async () => {
  const app = fixture();
  try {
    app.confirms.push(true);
    await app.commands.get("goal-new").handler(`Task --repo="${app.repository}" --description="Ask about scope"`, app.ctx);
    const [goal] = registry.listGoals();
    assert.equal(goal.name, "Task");
    assert.equal(handoffs.readGoalDescription(goal.id), "Ask about scope");
    const add = app.calls.find(call => call.args.includes("add"));
    assert.equal(add.args[add.args.indexOf("--message") + 1], "Task");
    assert.doesNotMatch(add.args.join(" "), /Ask about scope/);
    const command = app.cmuxCalls.find(call => call.method === "workspace.create").params.layout.children[0].pane.surfaces[0].command;
    assert.match(command, /exec pi --name 'Task' -- '\/goal-description-start'$/);
    assert.doesNotMatch(command, /Ask about scope/);
    assert.equal(app.inputPrompts.length, 0);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("goal-new prompts for a description and launches a question-first turn", async () => {
  const app = fixture();
  try {
    app.inputs.push("  Clarify migration scope and exclusions  "); app.confirms.push(true);
    await app.commands.get("goal-new").handler(`Name --repo '${app.repository}'`, app.ctx);
    const [goal] = registry.listGoals();
    assert.equal(app.inputPrompts[0][0], "Goal description (optional)");
    assert.equal(handoffs.readGoalDescription(goal.id), "Clarify migration scope and exclusions");
    assert.match(app.confirmPrompts[0][1], /use relevant available tools for read-only research, then ask remaining scope questions together/);
    assert.match(app.confirmPrompts[0][1], /Clarify migration scope and exclusions/);
    assert.match(app.cmuxCalls.find(c => c.method === "workspace.create").params.layout.children[0].pane.surfaces[0].command,
      /-- '\/goal-description-start'$/);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("goal-fork prompts for a description when omitted; blank leaves the child idle", async () => {
  const app = fixture();
  try {
    await attach(app); app.inputs.push("  Ask about scope first  "); app.confirms.push(true);
    await app.commands.get("goal-fork").handler("Described --stacked", app.ctx);
    const described = registry.listGoals().find(goal => goal.name === "Described");
    assert.equal(handoffs.readGoalDescription(described.id), "Ask about scope first");
    assert.equal(app.inputPrompts.length, 1);
    assert.match(app.cmuxCalls.find(c => c.method === "workspace.create").params.layout.children[0].pane.surfaces[0].command,
      /-- '\/goal-description-start'$/);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
  const blank = fixture();
  try {
    await attach(blank); blank.inputs.push("   "); blank.confirms.push(true);
    await blank.commands.get("goal-fork").handler("Idle --independent", blank.ctx);
    const child = registry.listGoals().find(goal => goal.name === "Idle");
    assert.equal(handoffs.readGoalDescription(child.id), undefined);
    assert.doesNotMatch(blank.cmuxCalls.find(c => c.method === "workspace.create").params.layout.children[0].pane.surfaces[0].command,
      /goal-description-start/);
  } finally { blank.restore(); fs.rmSync(blank.root, { recursive: true, force: true }); }
});

test("cancelling or entering an invalid interactive description creates no goal", async () => {
  for (const value of [undefined, "é".repeat(2001)]) {
    const app = fixture();
    try {
      app.inputs.push(value);
      await app.commands.get("goal-new").handler(`Name --repo '${app.repository}'`, app.ctx);
      assert.equal(registry.listGoals().length, 0);
      assert.equal(app.calls.some(c => c.args.includes("add")), false);
      assert.equal(app.confirmPrompts.length, 0);
      assert.match(app.notifications.at(-1).message, value === undefined ? /cancelled/ : /Description/);
    } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
  }
});

test("goal-new offers up to ten distinct recently updated repository roots", async () => {
  const app = fixture();
  try {
    const source = await attach(app);
    registry.writeGoal({ ...source, updatedAt: "2024-01-01T00:00:00.000Z" });
    for (let i = 0; i < 12; i++) {
      registry.writeGoal({ ...source, id: `recent-${i}`, repositoryRoot: path.join(app.root, `repo-${i}`),
        updatedAt: new Date(Date.UTC(2025, 0, i + 1)).toISOString(), jj: { ...source.jj, workspaceRoot: path.join(app.root, `workspace-${i}`) },
        pi: {}, cmux: { workspaceId: `recent-workspace-${i}` } });
    }
    registry.writeGoal({ ...source, id: "duplicate", repositoryRoot: path.join(app.root, "repo-11"),
      updatedAt: new Date(Date.UTC(2025, 1, 1)).toISOString(), jj: { ...source.jj, workspaceRoot: path.join(app.root, "duplicate-workspace") },
      pi: {}, cmux: { workspaceId: "duplicate-workspace" } });
    const selected = path.join(app.root, "repo-10");
    app.selections.push(selected); app.confirms.push(false);
    await app.commands.get("goal-new").handler("New goal --description 'Ask scope'", app.ctx);
    const [title, labels] = app.selectionPrompts[0];
    assert.equal(title, "Choose a jj repository");
    assert.deepEqual(labels, [path.join(app.root, "repo-11"),
      selected,
      ...Array.from({ length: 8 }, (_, i) => path.join(app.root, `repo-${9 - i}`)),
      "Enter another path…"]);
    assert.equal(app.confirmPrompts[0][1].includes(`Repository: ${selected}`), true);
    assert.equal(app.inputPrompts.length, 0);
    assert.equal(app.calls.some(c => c.args.includes("add")), false);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("goal-new accepts a typed repository with no history or through the recent-repository picker", async () => {
  for (const withHistory of [false, true]) {
    const app = fixture();
    try {
      if (withHistory) {
        await attach(app);
        app.selections.push("Enter another path…");
      }
      app.inputs.push(`  ${app.repository}  `);
      app.confirms.push(false);
      await app.commands.get("goal-new").handler("New goal --description 'Ask scope'", app.ctx);
      assert.equal(app.selectionPrompts.length, withHistory ? 1 : 0);
      assert.equal(app.inputPrompts[0][0], "jj repository path");
      assert.match(app.confirmPrompts[0][1], /Repository: .*repo/);
      assert.equal(app.calls.some(c => c.args.includes("add")), false);
    } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
  }
});

test("goal-new cancels a missing-repository selection or path without creating a workspace", async () => {
  for (const withHistory of [false, true]) {
    const app = fixture();
    try {
      if (withHistory) await attach(app);
      await app.commands.get("goal-new").handler("New goal --description 'Ask scope'", app.ctx);
      assert.match(app.notifications.at(-1).message, /cancelled/);
      assert.equal(app.confirmPrompts.length, 0);
      assert.equal(app.calls.some(c => c.args.includes("add")), false);
      assert.equal(registry.listGoals().length, withHistory ? 1 : 0);
    } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
  }
});

test("goal-new skips repository selection with --repo and still requires confirmation", async () => {
  const app = fixture();
  try {
    await app.commands.get("goal-new").handler(`Name --repo '${app.repository}' --description ''`, app.ctx);
    assert.equal(app.notifications.at(-1).level, "error");
    app.confirms.push(false);
    await app.commands.get("goal-new").handler(`Name --repo '${app.repository}' --description 'Ask scope'`, app.ctx);
    assert.equal(app.selectionPrompts.length, 0);
    assert.equal(app.inputPrompts.length, 0);
    assert.equal(app.calls.some(c => c.args.includes("add")), false);
    assert.equal(registry.listGoals().length, 0);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("goal-new pins the confirmed repo commit and fails closed if it changes during confirmation", async () => {
  let changed = false;
  const app = fixture({ exec: async (_command, args) => changed && args.includes("log")
    ? { code: 0, stdout: "sourcechange\nchangedcommit\n", stderr: "" } : undefined });
  try {
    app.inputs.push("");
    app.ctx.ui.confirm = async () => { changed = true; return true; };
    await app.commands.get("goal-new").handler(`Name --repo '${app.repository}'`, app.ctx);
    assert.match(app.notifications.at(-1).message, /Source jj commit changed/);
    assert.equal(app.calls.some(c => c.args.includes("add")), false);
    assert.equal(registry.listGoals().length, 0);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("goal-new reports recoverable partial creation if description storage fails", async () => {
  const app = fixture();
  try {
    handoffs.readGoalDescription("absent");
    const db = openWorkflowDatabase();
    db.exec("CREATE TRIGGER deny_description BEFORE INSERT ON goal_start_descriptions BEGIN SELECT RAISE(ABORT, 'PRIVATE'); END");
    db.close(); app.confirms.push(true);
    await app.commands.get("goal-new").handler(`Name --repo '${app.repository}' --description 'Ask scope'`, app.ctx);
    const message = app.notifications.at(-1).message;
    assert.match(message, /Description could not be saved/);
    assert.match(message, /Creation may be partial/);
    assert.match(message, /Workspace: .*workspaces/);
    assert.doesNotMatch(message, /PRIVATE/);
    assert.equal(registry.listGoals()[0].status, "error");
    assert.equal(app.cmuxCalls.some(c => c.method === "workspace.create"), false);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("goal-fork description asks about scope even when a handoff accompanies it", async () => {
  const app = fixture();
  try {
    await attach(app); app.confirms.push(true);
    const result = await agentFork(app, { name: "Another", ancestry: "stacked", description: "Improve startup UX",
      handoff: { objective: "Keep existing tests" } });
    assert.equal(result.details.descriptionSaved, true);
    assert.equal(result.details.handoffSaved, true);
    assert.equal(result.details.kickoffRequested, true);
    assert.equal(handoffs.readGoalDescription(result.details.goalId), "Improve startup UX");
    assert.match(app.cmuxCalls.find(c => c.method === "workspace.create").params.layout.children[0].pane.surfaces[0].command,
      /-- '\/goal-description-start'$/);
    assert.equal(helpers.parseForkArgs("Some name --description 'Clarify the scope' --independent").description, "Clarify the scope");
    await assert.rejects(agentFork(app, { name: "Bad", ancestry: "stacked", description: "\u0000" }), /Description/);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

async function agentFork(app, params = { name: "Other work", ancestry: "independent" }, signal) {
  return app.tools.get("goal_fork").execute("fork-call", params, signal, undefined, app.ctx);
}

for (const ancestry of ["independent", "stacked"]) {
  test(`goal_fork tool shares the confirmed workflow for ${ancestry}, without closing caller or copying history`, async () => {
    const app = fixture();
    try {
      const source = await attach(app); app.confirms.push(true);
      // A tool runs during the agent turn, not from an idle command context.
      app.ctx.isIdle = () => false;
      app.ctx.waitForIdle = () => { throw Error("Tool must not wait for its own turn"); };
      const result = await agentFork(app, { name: "Quote ' --stacked $(touch nope)", ancestry });
      assert.equal(app.inputPrompts.length, 0, "agent tool calls do not prompt for an omitted description");
      const receipt = result.details; assert.deepEqual(JSON.parse(result.content[0].text), receipt);
      assert.equal(receipt.status, "created"); assert.equal(receipt.ancestry, ancestry);
      const child = registry.readGoal(receipt.goalId); assert.equal(child.jj.workspaceRoot, receipt.workspaceRoot);
      assert.equal(child.cmux.workspaceId, receipt.workspaceId); assert.equal(child.jj.ancestry, ancestry);
      assert.equal(registry.readGoal(source.id).status, "parked");
      const add = app.calls.find(c => c.args.includes("add"));
      assert.equal(add.args[add.args.indexOf("--message") + 1], "Quote ' --stacked $(touch nope)");
      assert.equal(add.args[add.args.indexOf("--revision") + 1], ancestry === "stacked" ? "sourcecommit" : "sourcecommit-");
      assert.equal(app.confirmPrompts.length, 1);
      assert.match(app.confirmPrompts[0][1], new RegExp(`Ancestry: ${ancestry}`));
      const launch = app.cmuxCalls.find(c => c.method === "workspace.create");
      assert.equal(launch.params.layout.split, 2 / 3); assert.equal(launch.params.workspace_env.PI_GOAL_ID, receipt.goalId);
      assert.doesNotMatch(launch.params.layout.children[0].pane.surfaces[0].command, /--session|--continue/);
      assert.equal(app.cmuxCalls.some(c => c.method === "workspace.close"), false);
      assert.equal(app.effects.includes("shutdown"), false); assert.equal(app.effects.includes("idle"), false);
    } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
  });
}

test("goal_fork omitted ancestry asks rather than assuming, and cancellation performs no mutation", async () => {
  const app = fixture();
  try {
    await attach(app); app.selections.push("Cancel");
    assert.equal((await agentFork(app, { name: "Other work" })).details.status, "cancelled");
    app.selections.push("Independent — share the current change's parent(s)"); app.confirms.push(false);
    assert.equal((await agentFork(app, { name: "Other work" })).details.status, "cancelled");
    assert.equal(registry.listGoals().length, 1); assert.equal(app.calls.some(c => c.args.includes("add")), false);
    assert.equal(app.cmuxCalls.some(c => c.method === "workspace.create"), false);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("goal_fork validates names, UI and attachment before prompting or mutating", async () => {
  const app = fixture();
  try {
    await assert.rejects(agentFork(app), /Attach the current workspace/);
    await attach(app);
    for (const name of ["", " ", "x\nsecret", "é".repeat(41)]) await assert.rejects(agentFork(app, { name }), /Goal names/);
    await assert.rejects(agentFork(app, { name: "Name", ancestry: "unexpected" }), /Choose independent or stacked/);
    app.ctx.hasUI = false; await assert.rejects(agentFork(app), /interactive confirmation/);
    assert.equal(app.confirmPrompts.length, 0); assert.equal(registry.listGoals().length, 1);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("goal_fork honors pre-abort and abort during confirmation before any creation", async () => {
  const app = fixture();
  try {
    await attach(app); const pre = new AbortController(); pre.abort();
    assert.equal((await agentFork(app, undefined, pre.signal)).details.status, "cancelled"); assert.equal(app.confirmPrompts.length, 0);
    const controller = new AbortController();
    app.ctx.ui.confirm = async (_title, _text, options) => { assert.equal(options.signal, controller.signal); controller.abort(); return true; };
    assert.equal((await agentFork(app, undefined, controller.signal)).details.status, "cancelled");
    assert.equal(app.calls.some(c => c.args.includes("add")), false); assert.equal(registry.listGoals().length, 1);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("goal_fork serializes simultaneous tool/command/park requests through the lifecycle gate", async () => {
  const app = fixture();
  try {
    await attach(app); let entered; const waiting = new Promise(resolve => { entered = resolve; }); let confirm;
    app.ctx.ui.confirm = () => { entered(); return new Promise(resolve => { confirm = resolve; }); };
    const first = agentFork(app); await waiting;
    await assert.rejects(agentFork(app), /already running/);
    await app.commands.get("goal-fork").handler("Another --stacked", app.ctx);
    await app.commands.get("goal-park").handler("", app.ctx);
    await app.commands.get("goal-done").handler("", app.ctx);
    assert.equal(registry.listGoals()[0].status, "active");
    assert.equal(app.calls.some(c => c.args.includes("add")), false);
    confirm(false); assert.equal((await first).details.status, "cancelled");
    app.ctx.ui.confirm = async () => true;
    assert.equal((await agentFork(app)).details.status, "created");
    assert.equal(app.calls.filter(c => c.args.includes("add")).length, 1);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("goal_fork rejects a source change rewritten while confirmation was open", async () => {
  let changed = false;
  const app = fixture({ exec: async (_command, args) => changed && args.includes("log") ? { code: 0, stdout: "sourcechange\nchangedcommit\n", stderr: "" } : undefined });
  try {
    await attach(app); app.ctx.ui.confirm = async () => { changed = true; return true; };
    await assert.rejects(agentFork(app), /Source jj commit changed/);
    assert.equal(app.calls.some(c => c.args.includes("add")), false); assert.equal(registry.listGoals().length, 1);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

for (const stage of ["add", "inspect", "launch"]) {
  test(`goal_fork ${stage} failure reports partial/uncertain recovery and does not retry or delete`, async () => {
    let created = false;
    const app = fixture({
      exec: async (_command, args) => {
        if (args.includes("add")) { created = true; if (stage === "add") return { code: 1, stdout: "", stderr: "creation failed" }; }
        if (stage === "inspect" && created && args.includes("root")) return { code: 1, stdout: "", stderr: "inspection failed" };
      },
      rpc: async method => { if (stage === "launch" && method === "workspace.create") throw Error("launch uncertain"); },
    });
    try {
      await attach(app); app.confirms.push(true);
      await assert.rejects(agentFork(app), error => {
        const receipt = JSON.parse(error.message);
        assert.equal(receipt.status, "failed"); assert.equal(receipt.recoveryRequired, true);
        assert.ok(receipt.workspaceRoot); assert.ok(receipt.goalId); assert.match(receipt.message, /Do not automatically retry/);
        if (stage !== "add") assert.equal(registry.readGoal(receipt.goalId).status, "error");
        return true;
      });
      assert.equal(app.calls.filter(c => c.args.includes("add")).length, 1);
      assert.equal(app.cmuxCalls.filter(c => c.method === "workspace.create").length, stage === "launch" ? 1 : 0);
      assert.equal(app.calls.some(c => c.args.includes("forget")), false);
      assert.equal(app.cmuxCalls.some(c => c.method === "workspace.close"), false);
    } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
  });
}

test("goal_fork cancellation after jj creation retains recovery state without launching cmux", async () => {
  const controller = new AbortController();
  const app = fixture({ exec: async (_command, args) => { if (args.includes("add")) controller.abort(); } });
  try {
    await attach(app); app.confirms.push(true);
    await assert.rejects(agentFork(app, undefined, controller.signal), error => {
      const result = JSON.parse(error.message);
      assert.equal(result.status, "failed"); assert.equal(result.recoveryRequired, true);
      assert.equal(registry.readGoal(result.goalId).status, "error");
      assert.match(result.message, /cmux launch was not started/); return true;
    });
    assert.equal(app.calls.filter(c => c.args.includes("add")).length, 1);
    assert.equal(app.cmuxCalls.some(c => c.method === "workspace.create"), false);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("goal_fork preserves child startup bindings written before cmux acknowledges creation", async () => {
  const app = fixture({ rpc: async (method, params) => {
    if (method !== "workspace.create") return;
    registry.updateGoal(params.workspace_env.PI_GOAL_ID, goal => ({ ...goal,
      pi: { sessionId: "new-session", sessionFile: "/saved/child.jsonl", cwd: params.cwd },
      cmux: { workspaceId: "CCCCCCCC-CCCC-4CCC-8CCC-CCCCCCCCCCCC", surfaceId: "startup-surface" },
    }));
  } });
  try {
    await attach(app); app.confirms.push(true); const result = await agentFork(app);
    const goal = registry.readGoal(result.details.goalId);
    assert.equal(goal.pi.sessionId, "new-session"); assert.equal(goal.pi.sessionFile, "/saved/child.jsonl");
    assert.equal(goal.cmux.surfaceId, "startup-surface"); assert.equal(goal.status, "active");
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

for (const ancestry of ["stacked", "independent"]) {
  test(`goal_fork persists ${ancestry} handoff before launch and requests a one-shot child turn`, async () => {
    const input = { objective: "Evaluate selectors", context: "Baseline is estimated, not exact", constraints: ["No paid experiments yet"],
      nextAction: "Prepare a draft for review", references: ["README.md"] };
    let launchHandoff;
    const app = fixture({ rpc: async (method, params) => {
      if (method === "workspace.create") launchHandoff = handoffs.readGoalHandoff(params.workspace_env.PI_GOAL_ID);
    } });
    try {
      const source = await attach(app); app.confirms.push(true);
      const result = await agentFork(app, { name: "Select skills", ancestry, handoff: input });
      assert.equal(result.details.handoffSaved, true); assert.equal(result.details.kickoffRequested, true);
      assert.deepEqual(launchHandoff.data, input); assert.equal(launchHandoff.sourceGoalId, source.id);
      assert.equal(launchHandoff.sourceSessionId, "session-test"); assert.equal(launchHandoff.sourceEntryId, "assistant-entry");
      assert.match(app.confirmPrompts[0][1], /automatically start an agent turn/);
      assert.match(app.confirmPrompts[0][1], /No paid experiments yet/);
      const launch = app.cmuxCalls.find(c => c.method === "workspace.create");
      const command = launch.params.layout.children[0].pane.surfaces[0].command;
      assert.match(command, /-- '\/goal-handoff-start'$/);
      assert.doesNotMatch(command, /Baseline|No paid|selectors/);
      assert.deepEqual(Object.keys(launch.params.workspace_env), ["PI_GOAL_ID"]);
      assert.equal(handoffs.readGoalHandoff(source.id), undefined);
    } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
  });
}

test("invalid and declined handoffs do not create workspaces, and confirmation freezes a copy", async () => {
  const app = fixture();
  try {
    await attach(app);
    await assert.rejects(agentFork(app, { name: "Bad", ancestry: "stacked", handoff: { objective: "x".repeat(1001) } }), /Handoff text/);
    assert.equal(app.confirmPrompts.length, 0);
    app.confirms.push(false);
    const input = { objective: "original", constraints: ["original constraint"] };
    assert.equal((await agentFork(app, { name: "Cancel", ancestry: "stacked", handoff: input })).details.status, "cancelled");
    assert.equal(app.calls.some(c => c.args.includes("add")), false);
    app.ctx.ui.confirm = async () => { input.objective = "mutated"; input.constraints[0] = "mutated"; return true; };
    const result = await agentFork(app, { name: "Frozen", ancestry: "stacked", handoff: input });
    assert.deepEqual(handoffs.readGoalHandoff(result.details.goalId).data, { objective: "original", constraints: ["original constraint"] });
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("failed handoff persistence stops before cmux launch and retains recovery state", async () => {
  const app = fixture();
  try {
    await attach(app); const db = openWorkflowDatabase();
    db.exec("CREATE TRIGGER deny_handoff BEFORE INSERT ON goal_handoffs BEGIN SELECT RAISE(ABORT, 'PRIVATE'); END"); db.close();
    app.confirms.push(true);
    await assert.rejects(agentFork(app, { name: "Handoff", ancestry: "stacked", handoff: { objective: "test" } }), error => {
      const receipt = JSON.parse(error.message); assert.equal(receipt.recoveryRequired, true);
      assert.equal(receipt.handoffSaved, undefined); assert.equal(registry.readGoal(receipt.goalId).status, "error");
      assert.match(receipt.message, /Handoff could not be saved/); assert.doesNotMatch(receipt.message, /PRIVATE/); return true;
    });
    assert.equal(app.cmuxCalls.some(c => c.method === "workspace.create"), false);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("lost cmux acknowledgement preserves the handoff without claiming kickoff completion", async () => {
  const app = fixture({ rpc: async method => { if (method === "workspace.create") throw Error("uncertain"); } });
  try {
    await attach(app); app.confirms.push(true);
    await assert.rejects(agentFork(app, { name: "Handoff", ancestry: "stacked", handoff: { objective: "test" } }), error => {
      const receipt = JSON.parse(error.message); assert.equal(receipt.handoffSaved, true); assert.equal(receipt.kickoffRequested, undefined);
      assert.equal(handoffs.readGoalHandoff(receipt.goalId).data.objective, "test"); return true;
    });
    assert.equal(app.cmuxCalls.filter(c => c.method === "workspace.create").length, 1);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("pinned jj ancestry preserves both merge parents for independent forks and the source for stacked forks", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "goal-fork-jj-"));
  const repo = path.join(root, "repo"); const config = path.join(root, "config.toml");
  fs.writeFileSync(config, '[user]\nname = "Test"\nemail = "test@example.invalid"\n[signing]\nbehavior = "drop"\n');
  const run = (...args) => {
    const result = spawnSync("jj", args, { cwd: root, encoding: "utf8", timeout: 10000, env: { ...process.env, JJ_CONFIG: config } });
    assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
  };
  try {
    run("git", "init", repo);
    run("-R", repo, "describe", "-m", "left"); const left = run("-R", repo, "log", "-r", "@", "--no-graph", "-T", "commit_id");
    run("-R", repo, "new", "root()", "-m", "right"); const right = run("-R", repo, "log", "-r", "@", "--no-graph", "-T", "commit_id");
    run("-R", repo, "new", left, right, "-m", "merge"); const source = run("-R", repo, "log", "-r", "@", "--no-graph", "-T", "commit_id");
    // Even if @ advances after confirmation, the revision supplied to workspace add stays pinned.
    run("-R", repo, "new", "-m", "later work");
    for (const ancestry of ["independent", "stacked"]) {
      const destination = path.join(root, ancestry);
      const revision = ancestry === "stacked" ? source.slice(0, 12) : `${source.slice(0, 12)}-`;
      run("-R", repo, "workspace", "add", "--name", ancestry, "--revision", revision, destination);
      const parents = run("-R", destination, "log", "-r", "@-", "--no-graph", "-T", 'commit_id ++ "\\n"').split("\n").sort();
      assert.deepEqual(parents, (ancestry === "stacked" ? [source] : [left, right]).sort());
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("direct cmux transport sends capability-wrapped newline-delimited v2 RPC", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "goal-cmux-rpc-"));
  const socketPath = path.join(root, "cmux.sock");
  const capability = "v1.test-capability.signature";
  const previousPath = process.env.CMUX_SOCKET_PATH;
  const previousCapability = process.env.CMUX_SOCKET_CAPABILITY;
  let received = "";
  const server = net.createServer((socket) => {
    let request = "";
    socket.on("data", (chunk) => {
      request += chunk.toString("utf8");
      const newline = request.indexOf("\n");
      if (newline < 0) return;
      received = request.slice(0, newline);
      const prefix = `_cmux_capability_v1 ${capability} `;
      const envelope = JSON.parse(received.slice(prefix.length));
      socket.end(`${JSON.stringify({ id: envelope.id, ok: true, result: { workspace_id: "socket-workspace" } })}\n`);
    });
  });
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
    process.env.CMUX_SOCKET_PATH = socketPath;
    process.env.CMUX_SOCKET_CAPABILITY = capability;
    const transport = new cmuxHelpers.DirectCmuxTransport();
    const result = await transport.rpc("workspace.select", { workspace_id: "target" });
    assert.equal(result.workspace_id, "socket-workspace");
    assert.ok(received.startsWith(`_cmux_capability_v1 ${capability} `));
    const request = JSON.parse(received.slice(`_cmux_capability_v1 ${capability} `.length));
    assert.equal(request.method, "workspace.select");
    assert.deepEqual(request.params, { workspace_id: "target" });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (previousPath === undefined) delete process.env.CMUX_SOCKET_PATH;
    else process.env.CMUX_SOCKET_PATH = previousPath;
    if (previousCapability === undefined) delete process.env.CMUX_SOCKET_CAPABILITY;
    else process.env.CMUX_SOCKET_CAPABILITY = previousCapability;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a small goal needs no plan, checklist, progress mutation, or cmux todo; an optional note survives reload", async () => {
  const app = fixture();
  try {
    const goal = await attach(app, "Small goal");
    app.cmuxCalls.length = 0;
    assert.deepEqual((await app.events.get("context")({ messages: [] }, app.ctx)).messages, []);
    assert.equal(planHelpers.readGoalPlans(goal.id).length, 0);
    assert.equal(progressHelpers.readGoalProgress(goal.id).tasks.length, 0);
    assert.equal(app.cmuxCalls.filter((call) => call.method?.startsWith("workspace.todo.")).length, 0);
    await app.tools.get("goal_progress").execute("note", {
      action: "set_summary", objective: "Finish the small change", nextAction: "Verify the result after resume",
    }, undefined, undefined, app.ctx);
    assert.equal(app.cmuxCalls.filter((call) => call.method?.startsWith("workspace.todo.")).length, 0);
    app.events.clear(); app.tools.clear(); app.commands.clear();
    extension(app.pi, { cmux: app.cmux });
    await app.events.get("session_start")({ reason: "resume" }, app.ctx);
    const context = await app.events.get("context")({ messages: [] }, app.ctx);
    assert.match(context.messages.at(-1).content, /Verify the result after resume/);
    assert.doesNotMatch(context.messages.at(-1).content, /Tasks:|create a checklist/);
    assert.equal(app.cmuxCalls.filter((call) => call.method?.startsWith("workspace.todo.")).length, 0);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("durable goal progress tracks done, current, next, blockers, and decisions", async () => {
  const app = fixture();
  try {
    const goal = await attach(app, "Progress goal");
    progressHelpers.setGoalProgressSummary(goal.id, {
      objective: "Ship durable goal tracking",
      blocker: "Waiting for API confirmation",
    });
    let progress = progressHelpers.addGoalTask(goal.id, "Create the schema", "user");
    progress = progressHelpers.addGoalTask(goal.id, "Wire the agent tool", "agent");
    progress = progressHelpers.updateGoalTask(goal.id, "1", "in_progress");
    assert.equal(progress.currentStep, "Create the schema");
    assert.equal(progress.nextAction, "Wire the agent tool");

    progress = progressHelpers.updateGoalTask(goal.id, progress.tasks[0].id.slice(0, 8), "completed");
    progress = progressHelpers.addGoalDecision(goal.id, "SQLite is the canonical source of truth");
    assert.equal(progress.tasks[0].state, "completed");
    assert.equal(progress.currentStep, undefined);
    assert.equal(progress.nextAction, "Wire the agent tool");
    assert.equal(progress.decisions[0].text, "SQLite is the canonical source of truth");

    const toolResult = await app.tools.get("goal_progress").execute(
      "call-1",
      { action: "start_task", task: "2" },
      undefined,
      undefined,
      app.ctx,
    );
    assert.match(toolResult.content[0].text, /\[>\] Wire the agent tool/);
    assert.ok(app.cmuxCalls.some((call) => call.method === "workspace.todo.list"));
    const todoSet = app.cmuxCalls.findLast((call) => call.method === "workspace.todo.set");
    assert.equal(todoSet.params.items.length, 2);
    assert.match(todoSet.params.items[0].text, /^\[goal:/);

    const prompt = await app.events.get("before_agent_start")({ systemPrompt: "base" }, app.ctx);
    assert.match(prompt.systemPrompt, /Saved goal notes and plans/);
    assert.match(prompt.systemPrompt, /goal-working-state/);
    const context = await app.events.get("context")({ messages: [] }, app.ctx);
    assert.match(context.messages[0].content, /SQLite is the canonical source of truth/);

    await app.commands.get("goal-plan").handler("", app.ctx);
    assert.equal(app.notifications.at(-1).message, "Opened read-only plan view in cmux");
    const viewFile = app.cmuxCalls.findLast((call) => call.method === "file.open").params.path;
    assert.match(fs.readFileSync(viewFile, "utf8"), /\*\*Objective:\*\* Ship durable goal tracking/);
  } finally {
    app.restore();
    fs.rmSync(app.root, { recursive: true, force: true });
  }
});

test("bulk task creation preserves order and existing tasks with one projection refresh", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    const tool = app.tools.get("goal_progress");
    app.cmuxCalls.length = 0;
    const result = await tool.execute("bulk", { action: "add_tasks", tasks: [
      { text: "  First   task  " }, { text: "Second task" },
    ] }, undefined, undefined, app.ctx);
    let progress = progressHelpers.readGoalProgress(goal.id);
    assert.deepEqual(progress.tasks.map((task) => [task.position, task.text, task.state, task.origin]), [
      [0, "First task", "pending", "agent"], [1, "Second task", "pending", "agent"],
    ]);
    assert.equal(new Set(progress.tasks.map((task) => task.id)).size, 2);
    assert.equal(progress.tasks[0].createdAt, progress.tasks[1].createdAt);
    assert.equal(progress.nextAction, "First task");
    assert.equal(result.details.taskCount, 2);
    assert.match(result.content[0].text, /Second task/);
    assert.equal(app.cmuxCalls.filter((call) => call.method === "workspace.todo.list").length, 1);
    assert.equal(app.cmuxCalls.filter((call) => call.method === "workspace.todo.set").length, 1);

    progress = progressHelpers.addGoalTask(goal.id, "Existing user task", "user");
    const existing = progress.tasks;
    progressHelpers.updateGoalTask(goal.id, "1", "in_progress");
    progress = progressHelpers.addGoalTasks(goal.id, [{ text: "Fourth task" }, { text: "Fifth task" }], "agent");
    assert.deepEqual(progress.tasks.slice(1, 3), existing.slice(1));
    assert.equal(progress.tasks[0].id, existing[0].id);
    assert.equal(progress.currentStep, "First task");
    assert.equal(progress.nextAction, "Second task");
    assert.deepEqual(progress.tasks.map((task) => task.position), [0, 1, 2, 3, 4]);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("bulk task phase defaults support per-item phases, revisions, and unassigned overrides", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    const plan = draftPlan(goal.id);
    const other = changePlan(draftPlan(goal.id), { action: "update", content: { risks: "Recorded risk" } });
    await app.tools.get("goal_progress").execute("bulk", {
      action: "add_tasks", phaseId: plan.phases[0].id, planRevision: plan.revision,
      tasks: [
        { text: "Default phase" },
        { text: "Another phase", phaseId: plan.phases[1].id },
        { text: "Unassigned task", phaseId: "" },
        { text: "Another plan", phaseId: other.phases[0].id, planRevision: other.revision },
      ],
    }, undefined, undefined, app.ctx);
    const progress = progressHelpers.readGoalProgress(goal.id);
    assert.deepEqual(progress.tasks.map((task) => task.phaseId), [plan.phases[0].id, plan.phases[1].id, undefined, other.phases[0].id]);
    assert.deepEqual(planHelpers.readGoalPlans(goal.id).map((item) => item.revision), [plan.revision, other.revision]);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("invalid bulk phase links roll back tasks, links, and summary without projection", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    let plan = draftPlan(goal.id);
    plan = changePlan(plan, { action: "update_phase", phase: "1", phaseData: { state: "completed", note: "Verified completion" } });
    const foreignGoal = registry.writeGoal({ ...goal, id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", name: "Other goal", status: "parked",
      cmux: { ...goal.cmux, workspaceId: "ffffffff-ffff-4fff-8fff-ffffffffffff" }, pi: { ...goal.pi, sessionId: "foreign-session" },
      jj: { ...goal.jj, workspaceRoot: path.join(app.root, "foreign-workspace") } });
    const foreign = draftPlan(foreignGoal.id);
    const baseline = progressHelpers.readGoalProgress(goal.id);
    const valid = { text: "Must roll back", phaseId: plan.phases[1].id, planRevision: plan.revision };
    const cases = [
      [{ text: "Stale", phaseId: plan.phases[1].id, planRevision: 1 }, /revision conflict/],
      [{ text: "Missing revision", phaseId: plan.phases[1].id }, /revision conflict/],
      [{ text: "Unknown", phaseId: "missing", planRevision: plan.revision }, /full phase ID/],
      [{ text: "Wrong goal", phaseId: foreign.phases[0].id, planRevision: foreign.revision }, /full phase ID/],
      [{ text: "Completed", phaseId: plan.phases[0].id, planRevision: plan.revision }, /Reopen/],
    ];
    app.cmuxCalls.length = 0;
    for (const [invalid, expected] of cases) {
      await assert.rejects(app.tools.get("goal_progress").execute("bulk", {
        action: "add_tasks", tasks: [valid, invalid],
      }, undefined, undefined, app.ctx), expected);
      assert.deepEqual(progressHelpers.readGoalProgress(goal.id), baseline);
      const db = openWorkflowDatabase();
      try { assert.equal(db.prepare("SELECT count(*) AS n FROM goal_task_phases WHERE goal_id = ?").get(goal.id).n, 0); }
      finally { db.close(); }
    }
    assert.equal(app.cmuxCalls.length, 0);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("bulk input and total checklist bounds are enforced without partial writes", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    const baseline = progressHelpers.readGoalProgress(goal.id);
    const invalidBatches = [undefined, [], Array.from({ length: 51 }, () => ({ text: "Task" })),
      [{ text: "Valid" }, {}], [{ text: "Valid" }, { text: " " }],
      [{ text: "Valid" }, { text: "🙂".repeat(61) }], [{ text: "Valid" }, { text: "Bad\u0000control" }],
      [{ text: "Valid", phaseId: 1 }], [{ text: "Valid", planRevision: 0 }]];
    for (const tasks of invalidBatches) {
      assert.throws(() => progressHelpers.addGoalTasks(goal.id, tasks, "agent"));
      assert.deepEqual(progressHelpers.readGoalProgress(goal.id), baseline);
    }
    await assert.rejects(app.tools.get("goal_progress").execute("bulk", { action: "add_tasks" }, undefined, undefined, app.ctx), /requires tasks/);
    let progress = progressHelpers.addGoalTasks(goal.id, Array.from({ length: 49 }, (_, index) => ({ text: index === 0 ? "🙂".repeat(60) : `Task ${index}` })), "agent");
    assert.throws(() => progressHelpers.addGoalTasks(goal.id, [{ text: "Overflow one" }, { text: "Overflow two" }], "agent"), /at most 50/);
    assert.deepEqual(progressHelpers.readGoalProgress(goal.id), progress);
    progress = progressHelpers.addGoalTask(goal.id, "Last task", "user");
    assert.equal(progress.tasks.length, 50);
    assert.throws(() => progressHelpers.addGoalTask(goal.id, "Overflow", "agent"), /at most 50/);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("bulk creation remains saved when the single cmux refresh fails", async () => {
  const app = fixture({ rpc: (method) => { if (method === "workspace.todo.set") throw new Error("unavailable"); } });
  try {
    const goal = await attach(app);
    app.cmuxCalls.length = 0;
    const result = await app.tools.get("goal_progress").execute("bulk", {
      action: "add_tasks", tasks: [{ text: "One" }, { text: "Two" }],
    }, undefined, undefined, app.ctx);
    assert.equal(progressHelpers.readGoalProgress(goal.id).tasks.length, 2);
    assert.match(result.content[0].text, /cmux todo sync failed/);
    assert.equal(app.cmuxCalls.filter((call) => call.method === "workspace.todo.set").length, 1);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("a plan without a checklist does not create todos, and old phase-only projections are cleaned safely", async () => {
  const app = fixture();
  try {
    const goal = await attach(app, "Plan without todos");
    app.cmuxCalls.length = 0;
    const created = await planTool(app, { action: "create", content: planInput,
      phases: [{ title: "Phase", acceptance: "Verified" }] });
    assert.match(created.content[0].text, /Saved goal_plan create/);
    assert.equal(planHelpers.readGoalPlans(goal.id).length, 1);
    assert.equal(progressHelpers.readGoalProgress(goal.id).tasks.length, 0);
    assert.equal(app.cmuxCalls.filter((call) => call.method === "workspace.todo.set").length, 0);
    await app.commands.get("goal-plan").handler("", app.ctx);
    const viewPath = app.cmuxCalls.findLast((call) => call.method === "file.open").params.path;
    assert.doesNotMatch(fs.readFileSync(viewPath, "utf8"), /0\/0 completed|## Tasks/);
    const unrelated = { id: "user-item", text: "Personal reminder", state: "pending", origin: "user" };
    const legacy = { text: `[goal:${goal.id.slice(0, 8)}] Phase [pending]: Phase`, state: "pending", origin: "agent" };
    let projected;
    const cmux = { async rpc(method, params) {
      if (method === "workspace.todo.list") return { items: [unrelated, legacy] };
      if (method === "workspace.todo.set") { projected = params.items; return {}; }
      throw Error(`Unexpected method ${method}`);
    } };
    await progressHelpers.syncGoalProgressToCmux(cmux, goal);
    assert.deepEqual(projected, [unrelated]);
    assert.equal(planHelpers.readGoalPlans(goal.id).length, 1, "cleanup does not delete a plan");
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("resuming a legacy plan-only goal removes stale phase todos without erasing user todos or the plan", async () => {
  let items = [];
  const app = fixture({ rpc(method, params) {
    if (method === "workspace.todo.list") return { items };
    if (method === "workspace.todo.set") { items = params.items; return {}; }
  } });
  try {
    const goal = await attach(app);
    const plan = draftPlan(goal.id);
    const personal = { id: "personal", text: "Personal reminder", state: "pending", origin: "user" };
    items = [personal, { text: `[goal:${goal.id.slice(0, 8)}] Phase [pending]: ${plan.phases[0].title}`,
      state: "pending", origin: "agent" }];
    await app.events.get("session_start")({ reason: "resume" }, app.ctx);
    assert.deepEqual(items, [personal]);
    assert.equal(planHelpers.readGoalPlans(goal.id)[0].id, plan.id);
    assert.equal(progressHelpers.readGoalProgress(goal.id).tasks.length, 0);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("removing the last optional checklist item clears only goal-owned cmux todos", async () => {
  let items = [{ id: "user-item", text: "Personal reminder", state: "pending", origin: "user" }];
  const app = fixture({ rpc(method, params) {
    if (method === "workspace.todo.list") return { items };
    if (method === "workspace.todo.set") { items = params.items; return {}; }
  } });
  try {
    const goal = await attach(app);
    const tool = app.tools.get("goal_progress");
    await tool.execute("add", { action: "add_task", text: "Useful checklist task" }, undefined, undefined, app.ctx);
    assert.equal(items.length, 2);
    assert.match(items[1].text, /^\[goal:/);
    await tool.execute("remove", { action: "remove_task", task: "1" }, undefined, undefined, app.ctx);
    assert.deepEqual(items, [{ id: "user-item", text: "Personal reminder", state: "pending", origin: "user" }]);
    assert.equal(progressHelpers.readGoalProgress(goal.id).tasks.length, 0);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("cmux todo projection preserves todos not owned by the goal", async () => {
  const app = fixture();
  try {
    const goal = await attach(app, "Projection goal");
    const progress = progressHelpers.addGoalTask(goal.id, "Owned task", "agent");
    const cmux = {
      async rpc(method, params) {
        if (method === "workspace.todo.list") {
          return { items: [{ id: "user-item", text: "Personal reminder", state: "pending", origin: "user" }] };
        }
        if (method === "workspace.todo.set") {
          assert.equal(params.items.length, 2);
          assert.deepEqual(params.items[0], { id: "user-item", text: "Personal reminder", state: "pending", origin: "user" });
          assert.match(params.items[1].text, /^\[goal:/);
          return {};
        }
        throw new Error(`Unexpected method ${method}`);
      },
      async command() { return "OK"; },
    };
    await progressHelpers.syncGoalProgressToCmux(cmux, goal, progress);
  } finally {
    app.restore();
    fs.rmSync(app.root, { recursive: true, force: true });
  }
});

const planSource = { sessionId: "session-test", entryId: "assistant-entry" };
const planInput = {
  title: "Reliable long-running work", summary: "Persist the approach and retrieve older details on demand",
  constraints: "No manual handoff", acceptance: "Unfinished phases survive compaction",
};
function draftPlan(goalId) {
  return planHelpers.createGoalPlan(goalId, planInput, [
    { title: "Durable plans", acceptance: "Migration and restoration pass" },
    { title: "Local recovery", acceptance: "Older facts are retrievable", dependencies: ["1"] },
    { title: "Automatic compaction", acceptance: "Brief stays bounded", dependencies: ["2"] },
  ], planSource);
}
function changePlan(plan, change, reason = "Recorded visible progress") {
  return planHelpers.changeGoalPlan(plan.goalId, plan.id, plan.revision, change, planSource, reason);
}
async function planTool(app, params) {
  return app.tools.get("goal_plan").execute("plan-call", params, undefined, undefined, app.ctx);
}

function planSnapshot(goalId) {
  const db = openWorkflowDatabase();
  try {
    return {
      plans: planHelpers.readGoalPlans(goalId),
      revisions: db.prepare("SELECT * FROM goal_plan_revisions ORDER BY plan_id, revision").all(),
      links: db.prepare("SELECT * FROM goal_task_phases ORDER BY task_id").all(),
    };
  } finally { db.close(); }
}

async function batchTool(app, plan, operations, extra = {}) {
  return planTool(app, { action: "batch", plan: plan.id, expectedRevision: plan.revision,
    operations, reason: "Related verified changes", ...extra });
}

test("goal plan guidance separates confirmed constraints from nonblocking assumptions", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    const tool = app.tools.get("goal_plan");
    const guidance = tool.promptGuidelines.join(" ");
    assert.match(guidance, /constraints optional and limited to confirmed, goal-relevant requirements/);
    assert.match(guidance, /unconfirmed assumptions and open questions as risks or details/);
    assert.match(guidance, /ask before major scope expansions or unrelated tasks/);
    assert.match(tool.parameters.properties.content.properties.constraints.description, /Do not invent a list of permissions/);
    assert.match(tool.parameters.properties.content.properties.risks.description, /not automatic blockers/);
    const draft = planHelpers.createGoalPlan(goal.id, { title: "Small plan", summary: "Stay on task" }, [], planSource);
    assert.equal(draft.content.constraints, "");
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("plan batch completes a phase and starts its successor in one revision and projection", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    let plan = draftPlan(goal.id);
    plan = changePlan(plan, { action: "update_phase", phase: "1", phaseData: { state: "in_progress" } });
    let projections = 0;
    planHelpers.registerGoalPlans({ registerTool: (tool) => app.tools.set(tool.name, tool) }, () => goal, async () => { projections++; return ""; });
    const result = await batchTool(app, plan, [
      { action: "update_phase", phase: "1", phaseData: { state: "completed", note: "Local tests passed" } },
      { action: "update_phase", phase: "2", phaseData: { state: "in_progress" } },
    ]);
    const saved = planHelpers.readGoalPlans(goal.id)[0];
    assert.equal(saved.revision, plan.revision + 1);
    assert.equal(saved.phases[0].state, "completed");
    assert.equal(saved.phases[1].state, "in_progress");
    assert.equal(saved.state, "draft");
    assert.equal(projections, 1);
    assert.equal(result.details.operationCount, 2);
    assert.equal(result.details.committed, true);
    assert.equal(planSnapshot(goal.id).revisions.length, 3);
    assert.match(result.content[0].text, /Saved goal_plan batch/);
    assert.match(result.content[0].text, /Local tests passed/);
    assert.doesNotMatch(result.content[0].text, /No manual handoff/);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

for (const [label, operations, extra, pattern] of [
  ["empty", [], {}, /1–20/],
  ["oversized", Array.from({ length: 21 }, () => ({ action: "update", content: { risks: "x" } })), {}, /1–20/],
  ["stale", [{ action: "update", content: { risks: "x" } }], { expectedRevision: 100 }, /revision conflict/],
  ["mixed top-level fields", [{ action: "update", content: { risks: "x" } }], { state: "active" }, /inside batch/],
  ["missing approval", [{ action: "update", content: { risks: "x" } }, { action: "set_state", state: "active" }], {}, /Approval/],
  ["assistant approval", [{ action: "set_state", state: "active", approvalEntryId: "assistant-entry" }], {}, /Approval/],
  ["nested batch", [{ action: "batch", operations: [] }], {}, /Batch operations/],
  ["other plan", [{ action: "update", plan: "other", content: { risks: "x" } }], {}, /Batch operations/],
  ["ignored fields", [{ action: "update", state: "active", content: { risks: "x" } }], {}, /Batch operations/],
  ["invalid final phase", [{ action: "update", content: { risks: "x" } }, { action: "update_phase", phase: "missing", phaseData: { note: "x" } }], {}, /No unique phase/],
  ["dependency order", [{ action: "update_phase", phase: "2", phaseData: { state: "in_progress" } }, { action: "update_phase", phase: "1", phaseData: { state: "completed", note: "Too late" } }], {}, /dependencies first/],
  ["cycle", [{ action: "update", content: { risks: "x" } }, { action: "update_phase", phase: "1", phaseData: { dependencies: ["2"] } }], {}, /cycle/],
  ["completion evidence", [{ action: "update", content: { risks: "x" } }, { action: "update_phase", phase: "1", phaseData: { state: "completed" } }], {}, /evidence/],
  ["premature completion", [{ action: "update", content: { risks: "x" } }, { action: "set_state", state: "completed" }], {}, /Every phase/],
  ["invalid revision reason", [{ action: "update", content: { risks: "x" } }], { reason: "" }, /revision reason/],
]) {
  test(`plan batch rolls back everything: ${label}`, async () => {
    const app = fixture();
    try {
      const goal = await attach(app);
      const plan = draftPlan(goal.id);
      const before = planSnapshot(goal.id);
      app.cmuxCalls.length = 0;
      await assert.rejects(batchTool(app, plan, operations, extra), pattern);
      assert.deepEqual(planSnapshot(goal.id), before);
      assert.equal(app.cmuxCalls.length, 0);
    } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
  });
}

test("plan batch activation follows the last scope edit and records the committed revision", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    let plan = draftPlan(goal.id);
    await batchTool(app, plan, [
      { action: "update", content: { approach: "Approved revised approach" } },
      { action: "add_phase", phaseData: { title: "Fourth", acceptance: "Verified", dependencies: ["3"] } },
      { action: "update_phase", phase: "4", phaseData: { note: "Newly added by number" } },
      { action: "set_state", state: "active", approvalEntryId: "latest" },
    ]);
    plan = planHelpers.readGoalPlans(goal.id)[0];
    assert.equal(plan.state, "active");
    assert.equal(plan.approval.revision, plan.revision);
    assert.equal(plan.approval.entryId, "approval-entry");
    assert.equal(plan.phases[3].note, "Newly added by number");
    assert.deepEqual(plan.phases[3].dependencies, [plan.phases[2].id]);
    await batchTool(app, plan, [
      { action: "set_state", state: "active", approvalEntryId: "approval-entry" },
      { action: "update", content: { scope: "Changed after approval" } },
    ]);
    plan = planHelpers.readGoalPlans(goal.id)[0];
    assert.equal(plan.state, "draft");
    assert.equal(plan.approval, undefined);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("plan batches retain linked-task, active-plan, terminal-state and in-progress guards", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    let plan = draftPlan(goal.id);
    const task = progressHelpers.addGoalTask(goal.id, "Not done", "user", plan.phases[0].id, plan.revision).tasks[0];
    const before = planSnapshot(goal.id);
    await assert.rejects(batchTool(app, plan, [
      { action: "update", content: { risks: "Must roll back" } },
      { action: "update_phase", phase: "1", phaseData: { state: "completed", note: "Not true" } },
    ]), /linked tasks/);
    assert.deepEqual(planSnapshot(goal.id), before);
    assert.equal(progressHelpers.readGoalProgress(goal.id).tasks[0].id, task.id);
    let other = changePlan(draftPlan(goal.id), { action: "set_state", state: "active", approval: planSource });
    await assert.rejects(batchTool(app, plan, [{ action: "set_state", state: "active", approvalEntryId: "latest" }]), /active plan/);
    other = changePlan(other, { action: "set_state", state: "superseded" });
    await assert.rejects(batchTool(app, other, [{ action: "update", content: { risks: "x" } }]), /Reopen/);
    await batchTool(app, other, [
      { action: "set_state", state: "draft" }, { action: "update", content: { risks: "Reopened explicitly" } },
    ]);
    plan = changePlan(plan, { action: "update_phase", phase: "2", phaseData: { dependencies: [] } });
    plan = changePlan(plan, { action: "update_phase", phase: "1", phaseData: { state: "in_progress" } });
    await assert.rejects(batchTool(app, plan, [
      { action: "update_phase", phase: "2", phaseData: { state: "in_progress" } },
      { action: "update_phase", phase: "1", phaseData: { state: "pending" } },
    ]), /Finish or pause/);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("plan batch rolls back database writes when snapshot insertion fails", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    const plan = draftPlan(goal.id);
    const before = planSnapshot(goal.id);
    const db = openWorkflowDatabase();
    db.exec("CREATE TRIGGER reject_revision BEFORE INSERT ON goal_plan_revisions BEGIN SELECT RAISE(ABORT, 'snapshot failure'); END");
    db.close();
    await assert.rejects(batchTool(app, plan, [
      { action: "update", content: { risks: "Must not persist" } },
      { action: "add_phase", phaseData: { title: "Must not persist", acceptance: "Test" } },
    ]), /snapshot failure/);
    assert.deepEqual(planSnapshot(goal.id), before);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("plan batch commits despite projection failure and rejects replay of the stale revision", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    const plan = draftPlan(goal.id);
    planHelpers.registerGoalPlans({ registerTool: (tool) => app.tools.set(tool.name, tool) }, () => goal, async () => { throw Error("offline"); });
    const operations = [{ action: "update", content: { risks: "Saved once" } }];
    const result = await batchTool(app, plan, operations);
    assert.equal(result.details.committed, true);
    assert.match(result.content[0].text, /projection refresh failed/);
    await assert.rejects(batchTool(app, plan, operations), /revision conflict/);
    assert.equal(planHelpers.readGoalPlans(goal.id)[0].revision, 2);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("v4 migration preserves existing task IDs and is repeatable", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    const task = progressHelpers.addGoalTask(goal.id, "Original user task", "user").tasks[0];
    let db = openWorkflowDatabase();
    db.exec(`DROP TABLE goal_task_phases; DROP TABLE goal_plan_revisions; DROP TABLE goal_plan_phases;
      DROP TABLE goal_plans; DELETE FROM schema_migrations WHERE version = 4`);
    db.close();
    for (let i = 0; i < 2; i++) {
      db = openWorkflowDatabase();
      assert.equal(db.prepare("SELECT count(*) AS n FROM schema_migrations WHERE version = 4").get().n, 1);
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
      db.close();
    }
    assert.deepEqual(progressHelpers.readGoalProgress(goal.id).tasks[0], task);
    assert.deepEqual(planHelpers.readGoalPlans(goal.id), []);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("plan tool validates approval provenance and rejects stale revisions", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    const created = await planTool(app, { action: "create", content: planInput, phases: [
      { title: "Plans", acceptance: "Persist and restore" },
    ] });
    let plan = planHelpers.readGoalPlans(goal.id)[0];
    assert.equal(plan.state, "draft");
    assert.equal(created.details.revision, 1);
    for (const approvalEntryId of [undefined, "assistant-entry", "missing"]) {
      await assert.rejects(planTool(app, { action: "set_state", plan: plan.id, expectedRevision: 1,
        state: "active", approvalEntryId, reason: "Approved" }), /Approval must reference a user message/);
    }
    await planTool(app, { action: "set_state", plan: plan.id, expectedRevision: 1, state: "active",
      approvalEntryId: "latest", reason: "User accepted this approach" });
    plan = planHelpers.readGoalPlans(goal.id)[0];
    assert.equal(plan.approval.entryId, "approval-entry");
    assert.equal(plan.state, "active");
    await assert.rejects(planTool(app, { action: "update", plan: plan.id, expectedRevision: 1,
      content: { approach: "Stale" }, reason: "Stale edit" }), /revision conflict/);
    await planTool(app, { action: "update", plan: plan.id, expectedRevision: 2,
      content: { approach: "Revised approach for review" }, reason: "Scope changed" });
    plan = planHelpers.readGoalPlans(goal.id)[0];
    assert.equal(plan.state, "draft");
    assert.equal(plan.approval, undefined);
    const history = await planTool(app, { action: "revisions", plan: plan.id, revision: 2 });
    assert.match(history.content[0].text, /Approval source: session-test\/approval-entry/);
    assert.match((await planTool(app, { action: "list" })).content[0].text, /draft/);
    await app.commands.get("goal-plan").handler(plan.id, app.ctx);
    assert.equal(app.notifications.at(-1).message, "Opened read-only plan view in cmux");
    const viewFile = app.cmuxCalls.findLast((call) => call.method === "file.open").params.path;
    assert.match(fs.readFileSync(viewFile, "utf8"), /Revised approach for review/);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

for (const retiredState of ["deferred", "superseded"]) {
  test(`automatic next actions skip ${retiredState} plans without hiding their tasks`, async () => {
    const app = fixture();
    try {
      const goal = await attach(app);
      let plan = draftPlan(goal.id);
      const retired = progressHelpers.addGoalTask(goal.id, "Retired research", "user", plan.phases[0].id, plan.revision).tasks[0];
      plan = changePlan(plan, { action: "set_state", state: retiredState });
      const added = progressHelpers.addGoalTasks(goal.id, [{ text: "Current fix" }, { text: "Verify fix" }], "agent");
      const [current, verify] = added.tasks.slice(1);
      let progress = progressHelpers.updateGoalTask(goal.id, current.id, "in_progress");
      assert.equal(progress.nextAction, verify.text);
      const result = await app.tools.get("goal_progress").execute("complete-fix", { action: "complete_task", task: current.id }, undefined, undefined, app.ctx);
      progress = progressHelpers.readGoalProgress(goal.id);
      assert.equal(progress.nextAction, verify.text);
      assert.deepEqual(progress.tasks[0], retired);
      assert.equal(planHelpers.readGoalPlans(goal.id).find((item) => item.id === plan.id).state, retiredState);
      assert.doesNotMatch(result.content[0].text, /nextAction: Retired research/);
      progress = progressHelpers.updateGoalTask(goal.id, verify.id, "completed");
      assert.equal(progress.nextAction, undefined);
      assert.equal(progress.tasks[0].state, "pending");
    } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
  });
}

test("automatic next actions skip deferred phases inside an active plan", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    let plan = draftPlan(goal.id);
    const retired = progressHelpers.addGoalTask(goal.id, "Deferred phase task", "user", plan.phases[0].id, plan.revision).tasks[0];
    plan = changePlan(plan, { action: "update_phase", phase: "1", phaseData: { state: "deferred", note: "Retired experiment" } });
    plan = changePlan(plan, { action: "set_state", state: "active", approval: { sessionId: "session-test", entryId: "approval-entry" } });
    const progress = progressHelpers.addGoalTasks(goal.id, [{ text: "Current fix" }, { text: "Next fix" }], "agent");
    const done = progressHelpers.updateGoalTask(goal.id, progress.tasks[1].id, "completed");
    assert.equal(done.nextAction, "Next fix");
    assert.deepEqual(done.tasks[0], retired);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("bulk additions select only eligible new tasks and preserve explicit summaries", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    let plan = changePlan(draftPlan(goal.id), { action: "set_state", state: "deferred" });
    let progress = progressHelpers.addGoalTask(goal.id, "Retired only", "user", plan.phases[0].id, plan.revision);
    assert.equal(progress.nextAction, undefined);
    progress = progressHelpers.addGoalTasks(goal.id, [
      { text: "More retired work", phaseId: plan.phases[0].id, planRevision: plan.revision },
      { text: "New standalone work" },
    ], "agent");
    assert.equal(progress.nextAction, "New standalone work");
    progressHelpers.setGoalProgressSummary(goal.id, { nextAction: "Explicit next action" });
    progress = progressHelpers.addGoalTask(goal.id, "Another task", "agent");
    assert.equal(progress.nextAction, "Explicit next action");
    progressHelpers.setGoalProgressSummary(goal.id, { nextAction: "" });
    progress = progressHelpers.addGoalTask(goal.id, "Newest task", "agent");
    assert.equal(progress.nextAction, "Newest task", "adding still selects from the new batch only");
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("removal and reopening do not automatically suggest deferred work", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    let plan = draftPlan(goal.id);
    const retired = progressHelpers.addGoalTask(goal.id, "Retired task", "user", plan.phases[0].id, plan.revision).tasks[0];
    plan = changePlan(plan, { action: "set_state", state: "deferred" });
    let progress = progressHelpers.addGoalTasks(goal.id, [{ text: "Remove me" }, { text: "Remaining work" }], "agent");
    progressHelpers.setGoalProgressSummary(goal.id, { nextAction: "Remove me" });
    progress = progressHelpers.removeGoalTask(goal.id, progress.tasks[1].id);
    assert.equal(progress.nextAction, "Remaining work");
    progressHelpers.updateGoalTask(goal.id, retired.id, "completed");
    progressHelpers.setGoalProgressSummary(goal.id, { nextAction: "" });
    progress = progressHelpers.updateGoalTask(goal.id, retired.id, "pending");
    assert.notEqual(progress.nextAction, retired.text);
    assert.equal(progress.tasks[0].state, "pending", "explicit reopening still preserves the task");
    progressHelpers.setGoalProgressSummary(goal.id, { nextAction: "Explicit review" });
    progress = progressHelpers.removeGoalTask(goal.id, progress.tasks[1].id);
    assert.equal(progress.nextAction, "Explicit review");
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("automatic selection rechecks current state and preserves eligible reopening behavior", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    let plan = draftPlan(goal.id);
    const linked = progressHelpers.addGoalTask(goal.id, "Temporarily deferred", "user", plan.phases[0].id, plan.revision).tasks[0];
    plan = changePlan(plan, { action: "set_state", state: "deferred" });
    const tasks = progressHelpers.addGoalTasks(goal.id, [{ text: "Earlier standalone" }, { text: "Reopened standalone" }], "agent").tasks;
    progressHelpers.updateGoalTask(goal.id, tasks[2].id, "completed");
    progressHelpers.setGoalProgressSummary(goal.id, { nextAction: "" });
    let progress = progressHelpers.updateGoalTask(goal.id, tasks[2].id, "pending");
    assert.equal(progress.nextAction, tasks[2].text, "reopening still prefers the reopened task");
    plan = changePlan(plan, { action: "set_state", state: "active", approval: { sessionId: "session-test", entryId: "approval-entry" } });
    progress = progressHelpers.updateGoalTask(goal.id, tasks[2].id, "completed");
    assert.equal(progress.nextAction, linked.text, "reactivated plan is eligible again");
    assert.deepEqual(progress.tasks[0], linked);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

for (const [planState, phaseState, eligible] of [
  ["draft", "pending", true], ["active", "pending", true], ["active", "in_progress", true],
  ["active", "blocked", true], ["active", "deferred", false], ["active", "completed", false],
  ["deferred", "pending", false], ["superseded", "pending", false], ["completed", "pending", false],
]) {
  test(`automatic selection state policy: ${planState}/${phaseState}`, async () => {
    const app = fixture();
    try {
      const goal = await attach(app), plan = draftPlan(goal.id);
      const linked = progressHelpers.addGoalTask(goal.id, "Linked candidate", "user", plan.phases[0].id, plan.revision).tasks[0];
      const added = progressHelpers.addGoalTasks(goal.id, [{ text: "Standalone candidate" }, { text: "Finishing task" }], "agent");
      // Include legacy inconsistent completed rows that normal mutation guards now prevent.
      const db = openWorkflowDatabase();
      try {
        db.prepare("UPDATE goal_plans SET state = ? WHERE id = ?").run(planState, plan.id);
        db.prepare("UPDATE goal_plan_phases SET state = ? WHERE id = ?").run(phaseState, plan.phases[0].id);
      } finally { db.close(); }
      const progress = progressHelpers.updateGoalTask(goal.id, added.tasks[2].id, "completed");
      assert.equal(progress.nextAction, eligible ? linked.text : "Standalone candidate");
      assert.deepEqual(progress.tasks.slice(0, 2), added.tasks.slice(0, 2));
    } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
  });
}

test("saved goal snapshots persist once, refresh on changes, and recover after compaction or branch navigation", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    handoffs.saveGoalDescription(goal.id, "Clarify scope before work");
    handoffs.saveGoalHandoff(goal.id, { objective: "Keep the goal context" },
      { sourceGoalId: goal.id, sourceSessionId: "session-test", sourceEntryId: null });
    progressHelpers.setGoalProgressSummary(goal.id, { objective: "Implement context refresh" });
    const start = () => app.events.get("before_agent_start")({ systemPrompt: "Base" }, app.ctx);
    const context = messages => app.events.get("context")({ messages }, app.ctx).then(result => result.messages);
    await start();
    assert.deepEqual(app.persistedContext.map(m => m.customType),
      ["goal-start-description", "goal-fork-handoff", "goal-working-state"]);
    let messages = await context([...app.persistedContext, { role: "user", content: "Continue", timestamp: 1 }]);
    assert.equal(messages.filter(m => m.customType?.startsWith("goal-")).length, 3);
    assert.equal(messages.at(-1).role, "user", "old snapshots stay in the cached prefix, not after every turn");
    await start();
    await context(messages);
    assert.equal(app.persistedContext.length, 3, "ordinary requests never append more messages");

    progressHelpers.setGoalProgressSummary(goal.id, { objective: "Updated goal" });
    messages = await context([...app.persistedContext, { role: "user", content: "Next", timestamp: 2 }]);
    assert.equal(messages.filter(m => m.customType === "goal-working-state").length, 1);
    assert.match(messages.at(-1).content, /Updated goal/);
    assert.equal(app.persistedContext.length, 3, "the context fallback does not mutate a streaming session");
    await app.events.get("agent_before_settle")({}, app.ctx);
    assert.equal(app.persistedContext.length, 4);
    messages = await context([...app.persistedContext]);
    assert.equal(messages.filter(m => m.customType === "goal-working-state").length, 1);
    assert.equal(messages.at(-1).content, app.persistedContext.at(-1).content);

    // A compacted or navigated branch can lose the old snapshot entirely.
    app.persistedContext.length = 0;
    messages = await context([]);
    assert.equal(messages.filter(m => m.customType?.startsWith("goal-")).length, 3);
    assert.equal(app.persistedContext.length, 0, "a streaming compaction does not queue duplicate saved messages");
    await app.events.get("agent_before_settle")({}, app.ctx);
    assert.equal(app.persistedContext.length, 3);
    await start();
    assert.equal(app.persistedContext.length, 3);
    app.persistedContext.length = 0;
    await app.events.get("session_tree")({}, app.ctx);
    assert.equal(app.persistedContext.length, 3);
    app.ctx.sessionManager.getSessionId = () => "unbound-session";
    messages = await context([...app.persistedContext]);
    assert.equal(messages.length, 0, "a detached session never receives another goal's saved context");
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("goal context separates deferred work without changing the ledger or full show", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    let plan = draftPlan(goal.id);
    const retired = progressHelpers.addGoalTask(goal.id, "Preserved research task", "user", plan.phases[0].id, plan.revision).tasks[0];
    progressHelpers.updateGoalTask(goal.id, retired.id, "in_progress");
    plan = changePlan(plan, { action: "set_state", state: "deferred" });
    progressHelpers.setGoalProgressSummary(goal.id, { currentStep: "", nextAction: "" });
    const before = progressHelpers.readGoalProgress(goal.id);
    const full = progressHelpers.formatGoalProgress(goal, before);
    let context = await app.events.get("context")({ messages: [] }, app.ctx);
    const body = context.messages.at(-1).content;
    assert.match(body, /Existing current tasks: none/);
    assert.match(body, /Deferred\/retired tasks: 1/);
    assert.ok(body.indexOf(retired.text) > body.indexOf("Deferred/retired tasks:"));
    assert.doesNotMatch(body, /0\/1 completed/);
    assert.deepEqual(progressHelpers.readGoalProgress(goal.id), before);
    assert.equal(progressHelpers.formatGoalProgress(goal, progressHelpers.readGoalProgress(goal.id)), full);
    plan = changePlan(plan, { action: "set_state", state: "active", approval: { sessionId: "session-test", entryId: "approval-entry" } });
    context = await app.events.get("context")({ messages: context.messages }, app.ctx);
    assert.equal(context.messages.filter((message) => message.customType === "goal-working-state").length, 1);
    assert.match(context.messages.at(-1).content, /Existing unfinished tasks: 1 current/);
    assert.doesNotMatch(context.messages.at(-1).content, /Deferred\/retired tasks:/);
    assert.equal(app.ctx.sessionManager.getEntries().length, 0);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

for (const [planState, phaseState, deferred] of [
  ["draft", "pending", false], ["active", "blocked", false], ["active", "deferred", true],
  ["deferred", "in_progress", true], ["superseded", "pending", true],
  ["completed", "pending", true], ["active", "completed", true],
]) {
  test(`goal context task grouping: ${planState}/${phaseState}`, async () => {
    const app = fixture();
    try {
      const goal = await attach(app), plan = draftPlan(goal.id);
      const task = progressHelpers.addGoalTask(goal.id, "Linked unfinished task", "user", plan.phases[0].id, plan.revision).tasks[0];
      progressHelpers.addGoalTask(goal.id, "Standalone unfinished task", "agent");
      const db = openWorkflowDatabase();
      try {
        db.prepare("UPDATE goal_plans SET state = ? WHERE id = ?").run(planState, plan.id);
        db.prepare("UPDATE goal_plan_phases SET state = ? WHERE id = ?").run(phaseState, plan.phases[0].id);
      } finally { db.close(); }
      const context = await app.events.get("context")({ messages: [] }, app.ctx);
      const body = context.messages.at(-1).content.split("## Durable plans")[0];
      assert.match(body, new RegExp(`Existing unfinished tasks: ${deferred ? 1 : 2} current`));
      if (deferred) assert.match(body, /Deferred\/retired tasks: 1/);
      else assert.doesNotMatch(body, /Deferred\/retired tasks:/);
      const row = body.indexOf(`[ ] ${task.text}`), boundary = body.indexOf("Deferred/retired tasks:");
      assert.ok(deferred ? row > boundary : row >= 0 && boundary === -1);
    } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
  });
}

test("goal context shares twelve task rows across groups and prioritizes current work", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    let plan = draftPlan(goal.id);
    progressHelpers.addGoalTasks(goal.id, Array.from({ length: 15 }, (_, i) => ({ text: `Deferred ${i}` })), "user", { phaseId: plan.phases[0].id, planRevision: plan.revision });
    plan = changePlan(plan, { action: "set_state", state: "deferred" });
    let progress = progressHelpers.addGoalTasks(goal.id, Array.from({ length: 3 }, (_, i) => ({ text: `Current ${i}` })), "agent");
    progressHelpers.updateGoalTask(goal.id, progress.tasks.at(-1).id, "in_progress");
    let context = await app.events.get("context")({ messages: [] }, app.ctx);
    let body = context.messages.at(-1).content.split("## Durable plans")[0];
    assert.equal(body.split("\n").filter((line) => /^\[[ >]\] /.test(line)).length, 12);
    assert.match(body, /Existing unfinished tasks: 3 current/);
    assert.match(body, /Deferred\/retired tasks: 15/);
    assert.ok(body.indexOf("[>] Current 2") < body.indexOf("[ ] Current 0"));
    assert.ok(body.indexOf("[ ] Current 1") < body.indexOf("[ ] Deferred 0"));
    assert.match(body, /6 unfinished tasks omitted/);
    progressHelpers.addGoalTasks(goal.id, Array.from({ length: 10 }, (_, i) => ({ text: `More current ${i}` })), "agent");
    context = await app.events.get("context")({ messages: context.messages }, app.ctx);
    body = context.messages.at(-1).content.split("## Durable plans")[0];
    assert.equal(body.split("\n").filter((line) => /^\[[ >]\] /.test(line)).length, 12);
    assert.doesNotMatch(body, /\[ \] Deferred /);
    assert.match(body, /Deferred\/retired tasks: 15/);
    assert.match(body, /16 unfinished tasks omitted/);
    assert.equal(progressHelpers.readGoalProgress(goal.id).tasks.length, 28);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("goal context omits completed task ceremony while keeping the full legacy ledger", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    const task = progressHelpers.addGoalTask(goal.id, "Completed task", "agent").tasks[0];
    progressHelpers.updateGoalTask(goal.id, task.id, "completed");
    const context = await app.events.get("context")({ messages: [] }, app.ctx);
    const body = context.messages.at(-1).content;
    assert.match(body, /Goal resume note/);
    assert.doesNotMatch(body, /1\/1 completed|Existing unfinished tasks|Completed task/);
    assert.match(progressHelpers.formatGoalProgress(goal, progressHelpers.readGoalProgress(goal.id)), /Completed task/);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("phase links are transactional and completion does not hide future scope", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    let plan = draftPlan(goal.id);
    assert.throws(() => progressHelpers.addGoalTask(goal.id, "Must roll back", "agent", plan.phases[0].id, 999), /revision conflict/);
    assert.equal(progressHelpers.readGoalProgress(goal.id).tasks.length, 0);
    let progress = progressHelpers.addGoalTask(goal.id, "Schema migration", "user", plan.phases[0].id, plan.revision);
    const taskId = progress.tasks[0].id;
    assert.equal(progress.tasks[0].phaseTitle, "Durable plans");
    assert.throws(() => changePlan(plan, { action: "update_phase", phase: "1", phaseData: { state: "completed", note: "Passed" } }), /Complete linked tasks/);
    progress = progressHelpers.updateGoalTask(goal.id, taskId, "completed");
    assert.equal(progress.tasks[0].id, taskId);
    assert.equal(planHelpers.readGoalPlans(goal.id)[0].phases[0].state, "pending");
    assert.throws(() => changePlan(plan, { action: "update_phase", phase: "1", phaseData: { state: "completed" } }), /evidence/);
    plan = changePlan(plan, { action: "update_phase", phase: "1", phaseData: { state: "completed", note: "Migration tests passed" } });
    assert.throws(() => progressHelpers.updateGoalTask(goal.id, taskId, "pending"), /Reopen/);
    assert.throws(() => changePlan(plan, { action: "set_state", state: "completed" }), /Every phase/);
    const context = await app.events.get("context")({ messages: [{ role: "user", content: "Continue", timestamp: 1 }] }, app.ctx);
    assert.match(context.messages.at(-1).content, /Local recovery/);
    assert.match(context.messages.at(-1).content, /Automatic compaction/);
    assert.doesNotMatch(context.messages.at(-1).content, /1\/1 completed/);
    const next = await app.events.get("context")({ messages: context.messages }, app.ctx);
    assert.equal(next.messages.filter((message) => message.customType === "goal-working-state").length, 1);
    assert.deepEqual(context.messages[0], next.messages[0]);
    plan = changePlan(plan, { action: "update_phase", phase: "2", phaseData: { state: "in_progress" } });
    const refreshed = await app.events.get("context")({ messages: next.messages }, app.ctx);
    assert.match(refreshed.messages.at(-1).content, /\[in_progress\] Local recovery/);
    assert.equal(app.ctx.sessionManager.getEntries().length, 0, "working state is not appended to session storage");
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("plan dependencies, single active plan, and explicit deferral are enforced", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    let plan = draftPlan(goal.id);
    assert.throws(() => changePlan(plan, { action: "update_phase", phase: "1", phaseData: { dependencies: ["3"] } }), /cycle/);
    assert.throws(() => changePlan(plan, { action: "update_phase", phase: "2", phaseData: { state: "in_progress" } }), /dependencies first/);
    plan = changePlan(plan, { action: "set_state", state: "active", approval: { sessionId: "session-test", entryId: "approval-entry" } });
    let other = draftPlan(goal.id);
    assert.throws(() => changePlan(other, { action: "set_state", state: "active", approval: plan.approval }), /Defer or supersede/);
    assert.equal(planHelpers.readGoalPlans(goal.id).filter((item) => item.state === "active").length, 1);
    plan = changePlan(plan, { action: "set_state", state: "deferred" }, "Prioritize the new approach");
    other = changePlan(other, { action: "set_state", state: "active", approval: plan.approval });
    assert.equal(other.state, "active");
    const brief = planHelpers.formatPlanBrief(planHelpers.readGoalPlans(goal.id));
    assert.match(brief, /deferred/);
    assert.equal((brief.match(/Automatic compaction/g) ?? []).length, 2);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("task reassignment checks goal ownership and plan revisions", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    let plan = draftPlan(goal.id);
    const task = progressHelpers.addGoalTask(goal.id, "Standalone task", "user").tasks[0];
    progressHelpers.assignGoalTaskPhase(goal.id, task.id, plan.phases[0].id, 1);
    plan = changePlan(plan, { action: "update", content: { risks: "New risk" } });
    assert.throws(() => progressHelpers.assignGoalTaskPhase(goal.id, task.id, "", 1), /revision conflict/);
    assert.throws(() => progressHelpers.assignGoalTaskPhase("another-goal", task.id, plan.phases[0].id, 2), /No unique goal task/);
    const db = openWorkflowDatabase();
    try {
      assert.throws(() => db.prepare("UPDATE goal_task_phases SET goal_id = 'another-goal' WHERE task_id = ?").run(task.id), /FOREIGN KEY/);
    } finally { db.close(); }
    const unlinked = progressHelpers.assignGoalTaskPhase(goal.id, task.id, "", plan.revision);
    assert.equal(unlinked.tasks[0].phaseId, undefined);
    assert.equal(unlinked.tasks[0].id, task.id);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("plan revision snapshots are bounded and goal deletion cascades", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    let plan = draftPlan(goal.id);
    const phaseId = plan.phases[0].id;
    for (let i = 0; i < 24; i++) plan = changePlan(plan, { action: "update", content: { risks: `Known risk ${i}` } });
    assert.equal(plan.phases[0].id, phaseId);
    const db = openWorkflowDatabase();
    try {
      assert.equal(db.prepare("SELECT count(*) AS n FROM goal_plan_revisions WHERE plan_id = ?").get(plan.id).n, 20);
      assert.equal(db.prepare("SELECT min(revision) AS r FROM goal_plan_revisions WHERE plan_id = ?").get(plan.id).r, 6);
    } finally { db.close(); }
    await assert.rejects(planTool(app, { action: "revisions", revision: 1, plan: plan.id }), /not retained/);
    registry.updateGoal(goal.id, (item) => ({ ...item, status: "done" }));
    assert.equal(registry.deleteDoneGoal(goal.id), true);
    assert.deepEqual(planHelpers.readGoalPlans(goal.id), []);
    const after = openWorkflowDatabase();
    try {
      assert.equal(after.prepare("SELECT count(*) AS n FROM goal_plan_revisions").get().n, 0);
      assert.deepEqual(after.prepare("PRAGMA foreign_key_check").all(), []);
    } finally { after.close(); }
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("plan brief reuses one full read per revision and finished plans do not urge redundant shows", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    let plan = draftPlan(goal.id);
    const brief = planHelpers.formatPlanBrief(planHelpers.readGoalPlans(goal.id));
    assert.match(brief, /r1 \[draft\]/);
    assert.match(brief, /once per revision/);
    assert.match(brief, /not repeatedly for an unchanged plan/);
    assert.doesNotMatch(brief, /Use goal_plan show for full details|read full plan before acting/);
    assert.match(brief, /Constraints: No manual handoff/);
    const shown = await planTool(app, { action: "show", plan: plan.id });
    assert.match(shown.content[0].text, /## constraints\nNo manual handoff/);
    for (let i = 1; i <= plan.phases.length; i++) {
      plan = changePlan(plan, { action: "update_phase", phase: String(i), phaseData: { state: "completed", note: "Verified" } });
    }
    plan = changePlan(plan, { action: "set_state", state: "completed" }, "All phases verified");
    const finished = planHelpers.formatPlanBrief(planHelpers.readGoalPlans(goal.id));
    assert.match(finished, /\[completed\]/);
    assert.doesNotMatch(finished, /once per revision|goal_plan show|read full plan/i);
    const context = await app.events.get("context")({ messages: [] }, app.ctx);
    assert.doesNotMatch(context.messages.at(-1).content, /goal_plan show|read full plan/i);
    const listed = await planTool(app, { action: "list" });
    assert.match(listed.content[0].text, /\[completed\]/);
    assert.match((await planTool(app, { action: "show", plan: plan.id })).content[0].text, /All phases verified/);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("plan bounds retain all unfinished phase names within a 16KiB brief", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    for (let i = 0; i < 5; i++) {
      planHelpers.createGoalPlan(goal.id, { ...planInput, title: "t".repeat(160), constraints: "c".repeat(2400), acceptance: "a".repeat(3000) },
        Array.from({ length: 12 }, (_, j) => ({ title: `${i}-${j}-` + "p".repeat(90), acceptance: "x".repeat(800) })), planSource);
    }
    const brief = planHelpers.formatPlanBrief(planHelpers.readGoalPlans(goal.id));
    assert.ok(Buffer.byteLength(brief) < 16384);
    assert.equal((brief.match(/\[pending\]/g) ?? []).length, 60);
    assert.throws(() => draftPlan(goal.id), /At most 5 plans/);
    const plan = planHelpers.readGoalPlans(goal.id)[0];
    assert.throws(() => changePlan(plan, { action: "add_phase", phaseData: { title: "Too many", acceptance: "No" } }), /At most 12/);
    assert.throws(() => changePlan(plan, { action: "update", content: { details: "x".repeat(24001) } }), /24000/);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("plan mode allows a small attached goal to explore without requiring a saved plan", async () => {
  const app = fixture();
  try {
    const goal = await attach(app, "Small exploration goal");
    planMode(app.pi);
    await app.commands.get("plan").handler("", app.ctx);
    const prompt = await app.events.get("before_agent_start")({ systemPrompt: "base" }, app.ctx);
    assert.match(prompt.systemPrompt, /Small tasks can skip plan creation/);
    assert.match(prompt.systemPrompt, /Persist a plan only when the task warrants one/);
    assert.doesNotMatch(prompt.systemPrompt, /and save the plan\.|must save|always save/i);
    assert.match(prompt.systemPrompt, /actual user approval before activation/);
    assert.equal((await app.events.get("tool_call")({ toolName: "write", input: { path: "code.ts" } }, app.ctx)).block, true);
    assert.equal(planHelpers.readGoalPlans(goal.id).length, 0);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("plan mode uses durable plan bookkeeping without temporary Markdown authority", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    draftPlan(goal.id);
    const originalTools = app.pi.getActiveTools();
    planMode(app.pi);
    await app.commands.get("plan").handler("", app.ctx);
    assert.ok(app.pi.getActiveTools().includes("goal_plan"));
    const prompt = await app.events.get("before_agent_start")({ systemPrompt: "base" }, app.ctx);
    assert.match(prompt.systemPrompt, /Small tasks can skip plan creation/);
    assert.match(prompt.systemPrompt, /once per revision/);
    assert.doesNotMatch(prompt.systemPrompt, /pi-plans-/);
    assert.equal(prompt.message, undefined);
    assert.equal((await app.events.get("tool_call")({ toolName: "write", input: { path: "code.ts" } }, app.ctx)).block, true);
    assert.equal(await app.events.get("tool_call")({ toolName: "goal_plan", input: { action: "create" } }, app.ctx), undefined);
    const context = await app.events.get("context")({ messages: [] }, app.ctx);
    assert.match(context.messages.at(-1).content, /Durable plans/);
    await app.commands.get("plan").handler("", app.ctx);
    assert.deepEqual(app.pi.getActiveTools(), originalTools);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("new extension instances restore plans on reload/resume and after compaction", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    let plan = draftPlan(goal.id);
    for (let i = 1; i <= 3; i++) {
      plan = changePlan(plan, { action: "update_phase", phase: String(i), phaseData: { state: "completed", note: "Acceptance fixture passed" } });
    }
    assert.equal(plan.state, "draft", "finishing phases does not complete the plan");
    plan = changePlan(plan, { action: "set_state", state: "completed" }, "All acceptance fixtures passed");
    assert.equal(registry.readGoal(goal.id).status, "active", "plan completion is not goal completion");
    const nextPlan = draftPlan(goal.id);
    for (const reason of ["reload", "resume"]) {
      app.events.clear(); app.tools.clear(); app.commands.clear();
      extension(app.pi, { cmux: { rpc: async () => ({}), command: async () => "OK" } });
      await app.events.get("session_start")({ reason }, app.ctx);
      const messages = [{ role: "compactionSummary", summary: "Old brief", tokensBefore: 200000, timestamp: 1 }];
      const context = await app.events.get("context")({ messages }, app.ctx);
      assert.match(context.messages.at(-1).content, /Local recovery/);
      assert.match(context.messages.at(-1).content, /Automatic compaction/);
      assert.equal(planHelpers.readGoalPlans(goal.id).find((item) => item.id === nextPlan.id).phases[0].id, nextPlan.phases[0].id);
      assert.deepEqual(messages, [context.messages[0]], "stored compaction message is unchanged");
    }
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("cmux projection keeps unrelated todos and saves plans when projection fails", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    const plan = draftPlan(goal.id);
    const task = progressHelpers.addGoalTask(goal.id, "Current task", "agent", plan.phases[0].id, 1).tasks[0];
    const unrelated = Array.from({ length: 49 }, (_, i) => ({ id: `user-${i}`, text: `Reminder ${i}`, state: "pending", origin: "user" }));
    await progressHelpers.syncGoalProgressToCmux({
      rpc: async (method, params) => {
        if (method === "workspace.todo.list") return { items: unrelated };
        assert.equal(params.items.length, 50);
        assert.deepEqual(params.items.slice(0, 49), unrelated);
        assert.match(params.items[49].text, /Phase \[pending\]: Durable plans/);
        return {};
      }, command: async () => "OK",
    }, goal);
    assert.equal(progressHelpers.readGoalProgress(goal.id).tasks[0].id, task.id);
    app.events.clear(); app.tools.clear(); app.commands.clear();
    extension(app.pi, { cmux: { rpc: async () => { throw new Error("offline"); }, command: async () => "OK" } });
    const result = await planTool(app, { action: "update", plan: plan.id, expectedRevision: 1, content: { risks: "Known issue" }, reason: "Documented risk" });
    assert.match(result.content[0].text, /cmux todo sync failed: offline/);
    assert.equal(planHelpers.readGoalPlans(goal.id)[0].revision, 2);
    await assert.rejects(app.tools.get("goal_progress").execute("x", { action: "link_task", task: task.id, phaseId: plan.phases[0].id, planRevision: 1 }, undefined, undefined, app.ctx), /revision conflict/);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("goal-plan opens and reuses a native Markdown split without printing the plan", async () => {
  const app = fixture({ viewerTab: true });
  try {
    const goal = await attach(app);
    const plan = draftPlan(goal.id);
    await app.commands.get("goal-plan").handler("", app.ctx);
    const file = planView.goalPlanViewPath(goal.id);
    assert.match(fs.readFileSync(file, "utf8"), /Reliable long-running work/);
    assert.equal(fs.statSync(file).mode & 0o777, 0o400);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    assert.equal(app.notifications.at(-1).message, "Opened read-only plan view in cmux");
    const firstMtime = fs.statSync(file).mtimeMs;
    await app.commands.get("goal-plan").handler("open", app.ctx);
    assert.equal(app.cmuxCalls.filter((call) => call.method === "surface.split_off").length, 1);
    assert.equal(app.cmuxCalls.filter((call) => call.method === "surface.focus").length, 1);
    assert.equal(fs.statSync(file).mtimeMs, firstMtime, "unchanged views do not reload needlessly");
    assert.ok(app.cmuxCalls.every((call) => !["surface.send_text", "surface.read_text"].includes(call.method)));
    await app.commands.get("goal-plan").handler(plan.id, app.ctx);
    assert.equal(app.cmuxCalls.findLast((call) => call.method === "file.open").params.path, planView.goalPlanViewPath(goal.id, plan.id));
    await app.commands.get("goal-plan").handler("todos", app.ctx);
    assert.equal(app.cmuxCalls.at(-1).method, "workspace.todo.open");
    assert.equal(planHelpers.readGoalPlans(goal.id)[0].revision, 1);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("an already dedicated preview pane is focused without splitting it again", async () => {
  const app = fixture();
  try {
    await attach(app);
    await app.commands.get("goal-plan").handler("", app.ctx);
    assert.equal(app.notifications.at(-1).message, "Opened read-only plan view in cmux");
    assert.equal(app.cmuxCalls.filter((call) => call.method === "surface.split_off").length, 0);
    assert.equal(app.cmuxCalls.filter((call) => call.method === "surface.focus").length, 1);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("existing Markdown views refresh on mutations without importing file edits", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    const plan = draftPlan(goal.id);
    await app.commands.get("goal-plan").handler("", app.ctx);
    await app.commands.get("goal-plan").handler(plan.id, app.ctx);
    const file = planView.goalPlanViewPath(goal.id);
    fs.chmodSync(file, 0o600);
    fs.writeFileSync(file, "An edit to a disposable view is not a plan change");
    await planTool(app, { action: "update", plan: plan.id, expectedRevision: 1,
      content: { approach: "Updated canonical approach" }, reason: "Recorded refinement" });
    for (const f of [file, planView.goalPlanViewPath(goal.id, plan.id)]) {
      assert.match(fs.readFileSync(f, "utf8"), /Updated canonical approach/);
      assert.doesNotMatch(fs.readFileSync(f, "utf8"), /An edit to a disposable view/);
    }
    const taskResult = await app.tools.get("goal_progress").execute("x", { action: "add_task", text: "Visible task update" }, undefined, undefined, app.ctx);
    assert.match(taskResult.content[0].text, /Visible task update/);
    assert.match(fs.readFileSync(file, "utf8"), /- \[ \] Visible task update/);
    assert.equal(fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith(".tmp")).length, 0);
    assert.doesNotMatch(planHelpers.readGoalPlans(goal.id)[0].content.approach, /disposable/);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("plan viewer fails visibly without a shell fallback or overwriting symlinks", async () => {
  const app = fixture({ failPlanView: true });
  try {
    const goal = await attach(app);
    draftPlan(goal.id);
    await app.commands.get("goal-plan").handler("", app.ctx);
    assert.equal(app.notifications.at(-1).level, "error");
    assert.match(app.notifications.at(-1).message, /viewer unavailable/);
    assert.equal(app.calls.some((call) => call.command === "cmux"), false);
    const file = planView.goalPlanViewPath(goal.id);
    fs.unlinkSync(file);
    const outside = path.join(app.root, "unrelated.md");
    fs.writeFileSync(outside, "Do not touch");
    fs.symlinkSync(outside, file);
    await app.commands.get("goal-plan").handler("", app.ctx);
    assert.match(app.notifications.at(-1).message, /regular file/);
    assert.equal(fs.readFileSync(outside, "utf8"), "Do not touch");
    assert.equal(planHelpers.readGoalPlans(goal.id)[0].revision, 1);
    fs.unlinkSync(file);
    fs.rmdirSync(path.dirname(file));
    fs.symlinkSync(app.root, path.dirname(file));
    await app.commands.get("goal-plan").handler("", app.ctx);
    assert.match(app.notifications.at(-1).message, /not a symlink/);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("compact progress receipts retain IDs, implicit changes, removals and full show", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    const tool = (params) => app.tools.get("goal_progress").execute("receipt", params, undefined, undefined, app.ctx);
    const added = await tool({ action: "add_tasks", tasks: [{ text: "One" }, { text: "Two" }, { text: "Three" }] });
    const tasks = progressHelpers.readGoalProgress(goal.id).tasks;
    for (const task of tasks) assert.ok(added.content[0].text.includes(task.id));
    assert.equal(added.details.committed, true);
    await tool({ action: "start_task", task: tasks[0].id });
    const started = (await tool({ action: "start_task", task: tasks[1].id })).content[0].text;
    assert.ok(started.includes(`Updated [ ] One (id ${tasks[0].id}`));
    assert.ok(started.includes(`Updated [>] Two (id ${tasks[1].id}`));
    assert.match(started, /currentStep: Two/);
    assert.doesNotMatch(started, /Three/);
    const completed = (await tool({ action: "complete_task", task: tasks[1].id })).content[0].text;
    assert.match(completed, /currentStep: \(cleared\)/);
    assert.match(completed, /Updated \[x\] Two/);
    const removed = (await tool({ action: "remove_task", task: tasks[0].id })).content[0].text;
    assert.ok(removed.includes(`Removed [ ] One (id ${tasks[0].id}`));
    assert.match(removed, /renumbered; stable IDs are unchanged/);
    const decision = (await tool({ action: "add_decision", text: "Do not publish without permission" })).content[0].text;
    assert.match(decision, /Decision [\da-f-]+: Do not publish without permission/);
    const shown = await tool({ action: "show" });
    assert.match(shown.content[0].text, /Two/); assert.match(shown.content[0].text, /Three/);
    assert.match(shown.content[0].text, /Do not publish without permission/);
    assert.equal(shown.details.committed, false);
    assert.match((await tool({ action: "clear_blocker" })).content[0].text, /No value changes/);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("compact plan receipts preserve full phase IDs, approval changes and changed permissions", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    const created = await planTool(app, { action: "create", content: planInput,
      phases: [{ title: "First", acceptance: "Tests pass" }, { title: "Later", acceptance: "Not forgotten", dependencies: ["1"] }] });
    let plan = planHelpers.readGoalPlans(goal.id)[0];
    for (const phase of plan.phases) assert.ok(created.content[0].text.includes(phase.id));
    assert.match(created.content[0].text, /Draft storage does not authorize/);
    const active = await planTool(app, { action: "set_state", plan: plan.id, expectedRevision: 1,
      state: "active", approvalEntryId: "latest", reason: "Actual user approval" });
    assert.match(active.content[0].text, /Approval source: session-test\/approval-entry/);
    assert.doesNotMatch(active.content[0].text, /Not forgotten/);
    const state = await planTool(app, { action: "update_phase", plan: plan.id, expectedRevision: 2, phase: "1",
      phaseData: { state: "in_progress", note: "Checking tests" }, reason: "Begin first phase" });
    assert.ok(state.content[0].text.includes(plan.phases[0].id));
    assert.match(state.content[0].text, /\[in_progress\] First/);
    assert.match(state.content[0].text, /Note: Checking tests/);
    const updated = await planTool(app, { action: "update", plan: plan.id, expectedRevision: 3,
      content: { constraints: "Do not send session data", scope: "Do not delete saved history" }, reason: "Clarified boundaries" });
    assert.match(updated.content[0].text, /Approval cleared/);
    assert.match(updated.content[0].text, /constraints: Do not send session data/);
    assert.match(updated.content[0].text, /scope: Do not delete saved history/);
    assert.equal(updated.details.state, "draft");
    assert.equal(updated.details.revision, 4);
    assert.equal(updated.details.committed, true);
    const full = await planTool(app, { action: "show", plan: plan.id });
    assert.match(full.content[0].text, /Not forgotten/);
    plan = planHelpers.readGoalPlans(goal.id)[0];
    assert.equal(plan.phases[1].state, "pending");
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("committed plan receipts survive thrown projection callbacks without false mutation failure", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    planHelpers.registerGoalPlans(app.pi, () => goal, async () => { throw Error("projection unavailable"); });
    const result = await planTool(app, { action: "create", content: planInput, phases: [{ title: "First", acceptance: "Pass" }] });
    assert.equal(result.details.committed, true);
    assert.equal(planHelpers.readGoalPlans(goal.id).length, 1);
    assert.match(result.content[0].text, /Database change committed; do not repeat the mutation/);
    assert.match(result.content[0].text, /projection refresh failed/);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("routine mutation receipts reduce synthetic long-ledger output by at least 80 percent", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    progressHelpers.addGoalTasks(goal.id, Array.from({ length: 35 }, (_, i) => ({ text: `${i}: ${"Existing task outcome ".repeat(8)}` })), "agent");
    let before = progressHelpers.readGoalProgress(goal.id);
    let after = progressHelpers.setGoalProgressSummary(goal.id, { currentStep: "Measure pressure", nextAction: "Verify usage" });
    let compact = Buffer.byteLength(receipts.progressReceipt("set_summary", before, after));
    let full = Buffer.byteLength(progressHelpers.formatGoalProgress(goal, after));
    assert.ok(compact / full < 0.2, `${compact}/${full}`);
    const progressBytes = { full, receipt: compact };
    let plan = planHelpers.createGoalPlan(goal.id, { ...planInput, details: "Existing detailed design.\n".repeat(400) },
      [{ title: "First", acceptance: "Tests pass" }, { title: "Later", acceptance: "Protected scope", dependencies: ["1"] }], planSource);
    const previous = plan;
    plan = changePlan(plan, { action: "update_phase", phase: "1", phaseData: { state: "in_progress" } });
    compact = Buffer.byteLength(receipts.planReceipt("update_phase", previous, plan, "Start first phase"));
    full = Buffer.byteLength(planHelpers.formatGoalPlan(plan));
    assert.ok(compact / full < 0.2, `${compact}/${full}`);
    console.log(JSON.stringify({ syntheticReceiptBytes: { progress: progressBytes, plan: { full, receipt: compact } } }));
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("receipt decision retention and unlinks expose removed state rather than silently losing it", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    const plan = draftPlan(goal.id);
    let before = progressHelpers.addGoalTask(goal.id, "Linked task", "agent", plan.phases[0].id, plan.revision);
    let after = progressHelpers.assignGoalTaskPhase(goal.id, before.tasks[0].id, "", plan.revision);
    assert.match(receipts.progressReceipt("link_task", before, after), /phase unassigned/);
    before = { ...after, decisions: [{ id: "old-id", text: "No deletion", createdAt: "1" }] };
    after = { ...after, decisions: [{ id: "new-id", text: "No publishing", createdAt: "2" }] };
    const receipt = receipts.progressReceipt("add_decision", before, after);
    assert.match(receipt, /Decision new-id: No publishing/);
    assert.match(receipt, /Decision removed by retention old-id: No deletion/);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("goal stops are goal/session linked, distinct from turns, derived categories, and deduplicated", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    await app.events.get("session_start")({}, app.ctx);
    await app.events.get("turn_end")({ messageEntryId: "assistant-entry", outcome: "completed" }, app.ctx);
    await app.tools.get("goal_stop").execute("stop", { reason: "permission_required" }, undefined, undefined, app.ctx);
    await app.events.get("agent_before_settle")({ outcome: "completed" }, app.ctx);
    await app.events.get("agent_settled")({}, app.ctx);
    await app.events.get("agent_settled")({}, app.ctx); // Duplicate notification must not create another stop.
    const rows = stopStore.listGoalStopEvents({ goalId: goal.id });
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((row) => row.eventType), ["execution_stop", "turn_end"]);
    assert.equal(rows[0].reason, "permission_required");
    assert.equal(rows[0].category, "needs_a_person");
    assert.equal(rows[1].turnStatus, "normal");
    assert.equal(rows[0].goalId, goal.id);
    assert.equal(rows[0].sessionId, "session-test");
    assert.equal(rows[0].entryId, "assistant-entry");
    assert.deepEqual(JSON.parse((await app.tools.get("goal_stop_log").execute("query", { action: "list", goalId: goal.id }, undefined, undefined, app.ctx)).content[0].text), rows);
    assert.deepEqual(stopStore.listGoalStopEvents({ goalId: goal.id, before: rows[0].cursor }).map((row) => row.eventType), ["turn_end"]);
    assert.equal(stopStore.summarizeGoalStops(goal.id).find((row) => row.reason === "permission_required").count, 1);
    const db = openWorkflowDatabase();
    try {
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM schema_migrations WHERE version=9").get().n, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM goal_stop_event_sources").get().n, 2);
      assert.doesNotMatch(JSON.stringify(db.prepare("SELECT * FROM goal_stop_events").all()), /The plan looks good/);
    } finally { db.close(); }
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("undeclared, interrupted, and shutdown events never invent completion; acceptance requires user action", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    await app.events.get("session_start")({}, app.ctx);
    await assert.rejects(app.tools.get("goal_stop").execute("stop", { reason: "accepted" }, undefined, undefined, app.ctx), /Acceptance requires/);
    await assert.rejects(app.tools.get("goal_stop").execute("stop", { reason: "plan_complete" }, undefined, undefined, app.ctx), /completed plan/);
    await app.tools.get("goal_stop").execute("stop", { reason: "ready_for_review" }, undefined, undefined, app.ctx);
    await app.events.get("turn_end")({ messageEntryId: "assistant-entry", outcome: "aborted" }, app.ctx);
    await app.events.get("agent_before_settle")({ outcome: "aborted" }, app.ctx);
    await app.events.get("agent_settled")({}, app.ctx);
    assert.equal(stopStore.listGoalStopEvents({ goalId: goal.id })[0].reason, "unknown");
    await app.events.get("session_shutdown")({ reason: "reload" }, app.ctx);
    await app.events.get("session_shutdown")({ reason: "reload" }, app.ctx);
    const rows = stopStore.listGoalStopEvents({ goalId: goal.id });
    assert.equal(rows.length, 2);
    assert.equal(rows[0].category, "uncertain");
    assert.equal(rows[1].turnStatus, "aborted");
    app.confirms.push(true);
    await app.commands.get("goal-done").handler("", app.ctx);
    assert.equal(stopStore.listGoalStopEvents({ goalId: goal.id })[0].reason, "accepted");
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("plan_complete requires an explicitly completed plan, not a completed task or phase", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    let plan = planHelpers.createGoalPlan(goal.id, planInput, [{ title: "Deliver", acceptance: "Verified" }], planSource);
    plan = changePlan(plan, { action: "set_state", state: "active", approval: { sessionId: "session-test", entryId: "approval-entry" } });
    plan = changePlan(plan, { action: "update_phase", phase: "1", phaseData: { state: "in_progress" } });
    plan = changePlan(plan, { action: "update_phase", phase: "1", phaseData: { state: "completed", note: "Verified" } });
    await assert.rejects(app.tools.get("goal_stop").execute("stop", { reason: "plan_complete" }, undefined, undefined, app.ctx), /completed plan/);
    plan = changePlan(plan, { action: "set_state", state: "completed" });
    assert.equal(plan.state, "completed");
    await app.tools.get("goal_stop").execute("stop", { reason: "plan_complete" }, undefined, undefined, app.ctx);
    await app.events.get("turn_end")({ messageEntryId: "assistant-entry", outcome: "completed" }, app.ctx);
    await app.events.get("agent_settled")({}, app.ctx);
    const rows = stopStore.listGoalStopEvents({ goalId: goal.id });
    assert.equal(rows[0].reason, "plan_complete");
    assert.equal(rows[0].category, "finished");
    assert.equal(rows[1].turnStatus, "normal");
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("pre-existing goal telemetry schema and historical events remain readable without claiming its migration version", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    const db = openWorkflowDatabase();
    try {
      db.exec(`CREATE TABLE goal_stop_events (
        sequence INTEGER PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL, occurred_at TEXT NOT NULL,
        event_kind TEXT NOT NULL CHECK(event_kind IN ('execution_stop','turn_end')),
        reason_code TEXT NOT NULL, execution_state TEXT, execution_revision INTEGER,
        dedupe_key TEXT NOT NULL UNIQUE) STRICT`);
      db.prepare(`INSERT INTO goal_stop_events(goal_id,session_id,occurred_at,event_kind,reason_code,dedupe_key)
        VALUES (?,?,?,?,?,?)`).run(goal.id, "prior-session", "2026-09-20T12:00:00.000Z", "execution_stop", "blocked_question", "a".repeat(64));
      db.prepare("INSERT INTO schema_migrations(version,applied_at) VALUES (9,?)").run(new Date().toISOString());
      stopStore.migrateGoalStops(db);
    } finally { db.close(); }
    assert.equal(stopStore.listGoalStopEvents({ goalId: goal.id })[0].category, "needs_a_person");
    assert.equal(stopStore.listGoalStopEvents({ goalId: goal.id })[0].entryId, null);
    assert.equal(stopStore.existingGoalStopCollector(), true);
    const registered = [];
    const stop = await jiti.import("./stop-telemetry.ts");
    stop.registerGoalStopTelemetry({ registerTool: (tool) => registered.push(tool.name), on() {} }, () => goal);
    assert.deepEqual(registered, ["goal_stop_log"]);
    await app.events.get("agent_settled")({}, app.ctx);
    assert.equal(stopStore.listGoalStopEvents({ goalId: goal.id }).length, 1);
    await assert.rejects(app.tools.get("goal_stop").execute("stop", { reason: "permission_required" }, undefined, undefined, app.ctx), /existing goal telemetry collector/);
    const rows = stopStore.listGoalStopEvents({ goalId: goal.id });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].reason, "blocked_question");
    const inspect = openWorkflowDatabase();
    try { assert.equal(inspect.prepare("SELECT COUNT(*) AS n FROM schema_migrations WHERE version=9").get().n, 1); }
    finally { inspect.close(); }
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("goal stop migration is idempotent, malformed events are rejected, and deletion cascades", async () => {
  const app = fixture();
  try {
    const goal = await attach(app);
    const db = openWorkflowDatabase();
    try { stopStore.migrateGoalStops(db); stopStore.migrateGoalStops(db); }
    finally { db.close(); }
    assert.throws(() => stopStore.appendGoalStopEvent({ id: "bad", goalId: goal.id, sessionId: "session-test",
      occurredAt: new Date().toISOString(), eventType: "execution_stop", reason: "arbitrary_private_text" }), /Invalid stop/);
    await app.events.get("agent_settled")({}, app.ctx);
    assert.equal(stopStore.listGoalStopEvents({ goalId: goal.id }).length, 1);
    app.ctx.sessionManager.getLeafId = () => null;
    await app.events.get("agent_settled")({}, app.ctx);
    await app.events.get("agent_settled")({}, app.ctx);
    assert.equal(stopStore.listGoalStopEvents({ goalId: goal.id }).length, 3);
    assert.equal(stopStore.listGoalStopEvents({ goalId: goal.id })[0].entryId, null);
    const db2 = openWorkflowDatabase();
    try { db2.prepare("DELETE FROM goals WHERE id=?").run(goal.id); }
    finally { db2.close(); }
    assert.equal(stopStore.listGoalStopEvents({ goalId: goal.id }).length, 0);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("stop references survive missing history and do not collide across goals", async () => {
  const app = fixture();
  try {
    const first = await attach(app);
    const second = { ...first, id: "goal-two", name: "Second goal", status: "parked",
      jj: { ...first.jj, workspaceRoot: `${first.jj.workspaceRoot}-two` },
      cmux: { workspaceId: "CCCCCCCC-CCCC-4CCC-8CCC-CCCCCCCCCCCC" }, pi: {} };
    registry.writeGoal(second);
    const stop = await jiti.import("./stop-telemetry.ts");
    stop.recordGoalStop(first, app.ctx, "external_dependency");
    stop.recordGoalStop(second, app.ctx, "clarification_required");
    fs.rmSync(app.sessionFile);
    assert.deepEqual(stopStore.listGoalStopEvents({ goalId: first.id }).map((row) => row.reason), ["external_dependency"]);
    assert.deepEqual(stopStore.listGoalStopEvents({ goalId: second.id }).map((row) => row.reason), ["clarification_required"]);
    assert.equal(stopStore.listGoalStopEvents({ goalId: first.id })[0].entryId, "assistant-entry");
    assert.equal(stopStore.listGoalStopEvents().length, 2);
    assert.equal(stopStore.summarizeGoalStops().filter((row) => row.eventType === "execution_stop").length, 2);
  } finally { app.restore(); fs.rmSync(app.root, { recursive: true, force: true }); }
});

test("argument parsing keeps names semantic and rejects conflicting ancestry", () => {
  assert.deepEqual(helpers.parseGoalArgs('"Deploy API" --repo ~/mono'), { name: "Deploy API", repository: "~/mono" });
  assert.deepEqual(helpers.parseForkArgs("Fix canary --independent"), { name: "Fix canary", ancestry: "independent" });
  assert.deepEqual(helpers.parseForkArgs("Fix user's canary --stacked"), { name: "Fix user's canary", ancestry: "stacked" });
  assert.deepEqual(helpers.parseForkArgs('Task --independent --description="Ask about scope"'),
    { name: "Task", ancestry: "independent", description: "Ask about scope" });
  assert.deepEqual(helpers.parseForkArgs("Task --stacked --description='Ask about scope'"),
    { name: "Task", ancestry: "stacked", description: "Ask about scope" });
  assert.deepEqual(helpers.parseNewArgs('Task --repo="/repo with spaces" --description="Ask about scope"'),
    { name: "Task", repository: "/repo with spaces", description: "Ask about scope" });
  assert.deepEqual(helpers.parseNewArgs("Task --repo='/repo with spaces'"),
    { name: "Task", repository: "/repo with spaces" });
  assert.throws(() => helpers.parseForkArgs("bad --independent --stacked"));
  assert.equal(registry.slugifyGoalName(" Fix: Canary! "), "fix-canary");
  const destination = registry.deriveWorkspaceDestination("/Users/example/projects/mono", "fix-canary", "12345678-rest");
  assert.equal(destination, path.join(os.homedir(), "workspaces", "mono", "fix-canary"));
  assert.deepEqual(
    cmuxHelpers.workspaceResult({
      workspace_id: "11111111-1111-4111-8111-111111111111",
      surface_id: "22222222-2222-4222-8222-222222222222",
    }),
    { workspaceId: "11111111-1111-4111-8111-111111111111", surfaceId: "22222222-2222-4222-8222-222222222222" },
  );
});
