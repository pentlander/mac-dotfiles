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
const extension = await jiti.import("./index.ts", { default: true });
const helpers = await jiti.import("./index.ts");

function fixture() {
  const commands = new Map();
  const shortcuts = new Map();
  const events = new Map();
  const sent = [];
  const cmuxCalls = [];
  const statuses = [];
  const notifications = [];
  let idle = true;
  let aborted = false;
  const pi = {
    registerCommand(name, definition) { commands.set(name, definition); },
    registerShortcut(key, definition) { shortcuts.set(key, definition); },
    on(name, handler) { events.set(name, handler); },
    sendUserMessage(message, options) { sent.push({ message, options }); },
  };
  const cmux = {
    async rpc() { return {}; },
    async command(command) { cmuxCalls.push(command); return "OK"; },
  };
  extension(pi, { cmux });
  const ctx = {
    mode: "json",
    cwd: "/tmp/project",
    isIdle: () => idle,
    abort: () => { aborted = true; },
    ui: {
      theme: { fg: (_color, text) => text },
      setStatus(key, value) { statuses.push({ key, value }); },
      notify(message, level) { notifications.push({ message, level }); },
    },
  };
  return {
    commands,
    shortcuts,
    events,
    sent,
    cmuxCalls,
    statuses,
    notifications,
    ctx,
    setIdle(value) { idle = value; },
    get aborted() { return aborted; },
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("activity lifecycle reports sanitized work and clears when settled", async () => {
  const app = fixture();
  await app.events.get("session_start")({}, app.ctx);
  await app.events.get("agent_start")({}, app.ctx);
  app.setIdle(false);
  await app.events.get("message_update")({
    assistantMessageEvent: {
      type: "thinking_end",
      contentIndex: 0,
      content: "Verifying workspace and pane state APIs.",
      partial: { content: [{ type: "thinking", thinking: "Verifying workspace and pane state APIs." }] },
    },
  }, app.ctx);
  assert.match(app.statuses.at(-1).value, /Verifying workspace and pane state APIs/);

  await app.events.get("tool_execution_start")({
    toolCallId: "tool-1",
    toolName: "edit",
    args: { path: "/private/project/src/index.ts", oldText: "secret source" },
  }, app.ctx);
  await tick();

  assert.match(app.statuses.at(-1).value, /Editing src\/index\.ts/);
  assert.ok(app.cmuxCalls.some((command) => command.includes("set_status") && command.includes("Editing src/index.ts")));
  assert.equal(app.cmuxCalls.some((command) => command.includes("secret source")), false);

  await app.events.get("tool_execution_end")({ toolCallId: "tool-1", toolName: "edit", isError: false }, app.ctx);
  assert.match(app.statuses.at(-1).value, /Verifying workspace and pane state APIs/);
  await app.commands.get("activity").handler("", app.ctx);
  assert.match(app.notifications.at(-1).message, /✓ Editing src\/index\.ts/);

  await app.events.get("agent_settled")({}, app.ctx);
  await tick();
  assert.equal(app.statuses.at(-1).value, undefined);
  assert.ok(app.cmuxCalls.some((command) => command.startsWith("clear_status ")));
});

test("check-in steers a busy run without aborting it", async () => {
  const app = fixture();
  app.setIdle(false);
  await app.commands.get("check-in").handler("", app.ctx);
  assert.equal(app.sent.length, 1);
  assert.deepEqual(app.sent[0].options, { deliverAs: "steer" });
  assert.match(app.sent[0].message, /next safe boundary/);
  assert.match(app.sent[0].message, /wait for my direction/);
  assert.equal(app.aborted, false);
  assert.match(app.notifications.at(-1).message, /queued/);
  assert.ok(app.shortcuts.has("ctrl+shift+a"));
});

test("thinking summaries use the latest bounded status heading", () => {
  assert.equal(
    helpers.summarizeThinking("Checking state\n\n**Verifying workspace and pane state APIs.**"),
    "Verifying workspace and pane state APIs",
  );
  assert.equal(
    helpers.summarizeThinking("**Verifying workspace state**\nNeed run a command with private arguments next."),
    "Verifying workspace state",
  );
  assert.equal(helpers.summarizeThinking("```\n$ secret command\n```"), undefined);
  assert.equal(helpers.summarizeThinking("Planning\nraw reasoning detail"), undefined);
  assert.ok(helpers.summarizeThinking("x".repeat(200)).length <= 80);
});

test("tool descriptions expose targets but not commands or search text", () => {
  assert.equal(helpers.describeToolActivity("read", { path: "/Users/example/project/src/file.ts" }), "Reading src/file.ts");
  assert.equal(helpers.describeToolActivity("bash", { command: "printenv SECRET" }), "Running shell command");
  assert.equal(helpers.describeToolActivity("semantic_search", { path: "/repo", query: "private query" }), "Searching code in repo");
});
