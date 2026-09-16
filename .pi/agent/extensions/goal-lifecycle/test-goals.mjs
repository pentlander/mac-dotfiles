import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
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
const cmuxHelpers = await jiti.import("../../lib/cmux-rpc.ts");

function fixture(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "goal-lifecycle-"));
  const repository = path.join(root, "repo");
  fs.mkdirSync(path.join(repository, ".jj", "repo"), { recursive: true });
  const oldEnvironment = {
    PI_WORKFLOW_STATE_DIR: process.env.PI_WORKFLOW_STATE_DIR,
    CMUX_WORKSPACE_ID: process.env.CMUX_WORKSPACE_ID,
    CMUX_SURFACE_ID: process.env.CMUX_SURFACE_ID,
    PI_GOAL_ID: process.env.PI_GOAL_ID,
    PI_GOAL_WORKSPACES_DIR: process.env.PI_GOAL_WORKSPACES_DIR,
  };
  Object.assign(process.env, {
    PI_WORKFLOW_STATE_DIR: path.join(root, "state"),
    PI_GOAL_WORKSPACES_DIR: path.join(root, "workspaces"),
    CMUX_WORKSPACE_ID: "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA",
    CMUX_SURFACE_ID: "BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB",
  });
  delete process.env.PI_GOAL_ID;

  const commands = new Map();
  const tools = new Map();
  const events = new Map();
  const calls = [];
  const cmuxCalls = [];
  const notifications = [];
  const confirms = [];
  const selections = [];
  const inputs = [];
  const pi = {
    registerCommand(name, definition) { commands.set(name, definition); },
    registerTool(definition) { tools.set(definition.name, definition); },
    on(name, handler) { events.set(name, handler); },
    async exec(command, args) {
      calls.push({ command, args: [...args] });
      if (command === "jj") {
        const requestedRoot = args[1];
        const operation = args.slice(2);
        if (operation[0] === "workspace" && operation[1] === "root") {
          return { code: 0, stdout: `${requestedRoot}\n`, stderr: "" };
        }
        if (operation[0] === "log") {
          const child = requestedRoot !== repository;
          return { code: 0, stdout: child ? "childchange1\nchildcommit1\n" : "sourcechange\nsourcecommit\n", stderr: "" };
        }
        if (operation[0] === "workspace" && operation[1] === "list") {
          if (operation.includes("-T")) return { code: 0, stdout: options.workspaceNames || "default\n", stderr: "" };
          const child = requestedRoot !== repository;
          return { code: 0, stdout: child ? "child-workspace\tchildcommit1\n" : "default\tsourcecommit\n", stderr: "" };
        }
        if (operation[0] === "workspace" && operation[1] === "add") {
          return { code: 0, stdout: "created\n", stderr: "" };
        }
        if (operation[0] === "workspace" && operation[1] === "forget") {
          return { code: 0, stdout: "forgotten\n", stderr: "" };
        }
        if (operation[0] === "diff") {
          return { code: 0, stdout: options.dirtyWorkspace ? "M changed.txt\n" : "", stderr: "" };
        }
      }
      return { code: 1, stdout: "", stderr: "unexpected command" };
    },
  };
  const cmux = {
    async rpc(method, params = {}) {
      cmuxCalls.push({ kind: "rpc", method, params });
      if (method === "workspace.create") {
        return {
          workspace_id: "CCCCCCCC-CCCC-4CCC-8CCC-CCCCCCCCCCCC",
          surface_id: "DDDDDDDD-DDDD-4DDD-8DDD-DDDDDDDDDDDD",
        };
      }
      if (method === "window.list") return { windows: [] };
      if (method === "workspace.list") {
        return { workspaces: options.openWorkspaceId ? [{ id: options.openWorkspaceId }] : [] };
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
    cwd: repository,
    sessionManager: {
      getSessionId: () => "session-test",
      getEntries: () => [],
    },
    ui: {
      notify(message, level) { notifications.push({ message, level }); },
      async confirm(...args) { return confirms.length ? confirms.shift() : false; },
      async select(...args) { return selections.shift(); },
      async input(...args) { return inputs.shift(); },
    },
  };
  return {
    root,
    repository,
    commands,
    tools,
    events,
    calls,
    cmuxCalls,
    notifications,
    confirms,
    selections,
    inputs,
    ctx,
    restore() {
      for (const [key, value] of Object.entries(oldEnvironment)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    },
  };
}

async function attach(app, name = "Pilot goal") {
  await app.commands.get("goal").handler(`${name} --repo ${app.repository}`, app.ctx);
  const goals = registry.listGoals();
  assert.equal(goals.length, 1);
  return goals[0];
}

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
    assert.equal(registry.goalForContext(undefined, process.env.CMUX_WORKSPACE_ID, undefined)?.id, goal.id);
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
    assert.ok(app.calls.some((call) => call.command === "jj" && call.args.includes("forget") && call.args.includes("goal-delete")));
    assert.match(app.notifications.at(-1).message, /Deleted completed goal/);
  } finally {
    app.restore();
    fs.rmSync(app.root, { recursive: true, force: true });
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
  const app = fixture();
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
    app.confirms.push(false);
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
    app.confirms.push(true);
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
    assert.ok(add.args.includes("@"));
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
    assert.match(prompt.systemPrompt, /Durable goal progress/);
    assert.match(prompt.systemPrompt, /SQLite is the canonical source of truth/);

    await app.commands.get("goal-plan").handler("", app.ctx);
    assert.match(app.notifications.at(-1).message, /Objective: Ship durable goal tracking/);
  } finally {
    app.restore();
    fs.rmSync(app.root, { recursive: true, force: true });
  }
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

test("argument parsing keeps names semantic and rejects conflicting ancestry", () => {
  assert.deepEqual(helpers.parseGoalArgs('"Deploy API" --repo ~/mono'), { name: "Deploy API", repository: "~/mono" });
  assert.deepEqual(helpers.parseForkArgs("Fix canary --independent"), { name: "Fix canary", ancestry: "independent" });
  assert.deepEqual(helpers.parseForkArgs("Fix user's canary --stacked"), { name: "Fix user's canary", ancestry: "stacked" });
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
