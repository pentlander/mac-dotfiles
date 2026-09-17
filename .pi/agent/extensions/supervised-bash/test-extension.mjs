import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EventEmitter } from "node:events";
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

function createHarness() {
  const tools = new Map();
  const events = new Map();
  const messages = [];
  const notifications = [];
  const bus = new EventEmitter();
  const pi = {
    events: { on(name, listener) { bus.on(name, listener); return () => bus.off(name, listener); }, emit: (...args) => bus.emit(...args) },
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    registerCommand() {},
    registerShortcut() {},
    on(name, handler) {
      events.set(name, handler);
    },
    sendMessage(message, options) {
      messages.push({ message, options });
    },
  };
  extension(pi);

  const cwd = mkdtempSync(join(tmpdir(), "supervised-bash-extension-test-"));
  const ctx = {
    cwd,
    model: undefined,
    thinkingLevel: "off",
    sessionManager: {
      getSessionId: () => `test-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      getSessionFile: () => undefined,
    },
    ui: {
      notify(message, level) {
        notifications.push({ message, level });
      },
      setStatus() {},
    },
  };
  events.get("session_start")({}, ctx);
  return { tools, events, messages, notifications, ctx, bus };
}

async function execute(tool, params, ctx, signal, onUpdate) {
  const prepared = tool.prepareArguments ? tool.prepareArguments(params) : params;
  return tool.execute("test-call", prepared, signal, onUpdate, ctx);
}

function text(result) {
  return result.content.map((item) => item.text ?? "").join("");
}

test("lifecycle queries expose only job counts and unregister on shutdown", async () => {
  const harness = createHarness();
  const count = () => {
    let value;
    harness.bus.emit("supervised-bash:query-running", { reply: (running) => { value = running; } });
    return value;
  };
  try {
    assert.equal(count(), 0);
    await execute(harness.tools.get("bash"), { command: "sleep 30", background: true }, harness.ctx);
    assert.equal(count(), 1);
    await harness.events.get("session_shutdown")({ reason: "quit" });
    assert.equal(count(), undefined);
  } finally { await harness.events.get("session_shutdown")({ reason: "quit" }); }
});

test("bg_watch waits once for exit while streaming progress to the TUI", async () => {
  const harness = createHarness();
  const launch = await execute(
    harness.tools.get("bash"),
    {
      command: "printf 'one\\n'; sleep 0.4; printf 'two\\n'; sleep 0.4",
      background: true,
      name: "watch-completion",
    },
    harness.ctx,
  );
  const updates = [];
  const result = await execute(
    harness.tools.get("bg_watch"),
    { id: launch.details.jobId, cursor: 0 },
    harness.ctx,
    undefined,
    (update) => updates.push(update),
  );
  assert.match(text(result), /one/);
  assert.match(text(result), /two/);
  assert.match(text(result), /exited: completed/);
  assert.ok(updates.some((update) => text(update).includes("one")), "expected a streamed progress update");

  const migrated = harness.tools.get("bg_watch").prepareArguments({
    id: launch.details.jobId,
    until: "output",
    settleMs: 1000,
    timeout: 12,
  });
  assert.deepEqual(migrated, { id: launch.details.jobId, timeout: 12 });

  await harness.events.get("session_shutdown")({ reason: "quit" }, harness.ctx);
});

test("cancelling bg_watch leaves the job running", async () => {
  const harness = createHarness();
  const launch = await execute(
    harness.tools.get("bash"),
    { command: "sleep 30", background: true, name: "cancel-watch" },
    harness.ctx,
  );
  const id = launch.details.jobId;
  const controller = new AbortController();
  const watching = execute(
    harness.tools.get("bg_watch"),
    { id, cursor: 0, timeout: 2 },
    harness.ctx,
    controller.signal,
  );
  setTimeout(() => controller.abort(), 25);
  await assert.rejects(watching, /job is still running/);

  const status = await execute(harness.tools.get("bg_status"), { id }, harness.ctx);
  assert.match(text(status), /background/);
  await execute(harness.tools.get("bg_stop"), { id, reason: "test cleanup" }, harness.ctx);
  await harness.events.get("session_shutdown")({ reason: "quit" }, harness.ctx);
});

test("completion signals are explicit, expiring, and supersedable", async () => {
  const harness = createHarness();
  const launch = await execute(
    harness.tools.get("bash"),
    {
      command: "sleep 0.05; echo final-signal",
      background: true,
      name: "signal-success",
      notify: "next-turn",
    },
    harness.ctx,
  );
  await execute(
    harness.tools.get("bg_watch"),
    { id: launch.details.jobId, timeout: 2 },
    harness.ctx,
  );
  assert.equal(harness.messages.length, 1);
  assert.equal(harness.messages[0].options.deliverAs, "nextTurn");
  assert.match(harness.messages[0].message.content, /final-signal/);

  const failed = await execute(
    harness.tools.get("bash"),
    { command: "sleep 0.05; echo failed-signal; exit 7", background: true, name: "signal-failure" },
    harness.ctx,
  );
  await execute(
    harness.tools.get("bg_watch"),
    { id: failed.details.jobId, timeout: 2 },
    harness.ctx,
  );
  assert.equal(harness.messages.length, 1, "default UI notifications must not enter model context");

  const completion = {
    role: "custom",
    timestamp: harness.messages[0].message.details.createdAt,
    ...harness.messages[0].message,
  };
  const initialContext = harness.events.get("context")({ messages: [completion] }, harness.ctx);
  assert.equal(initialContext, undefined, "fresh unobserved completion should remain in context");
  await execute(harness.tools.get("bg_status"), { id: launch.details.jobId }, harness.ctx);
  const observedContext = harness.events.get("context")({ messages: [completion] }, harness.ctx);
  assert.deepEqual(observedContext.messages, [], "explicit status inspection supersedes the completion message");

  const expired = {
    ...completion,
    details: { ...completion.details, expiresAt: Date.now() - 1 },
  };
  const expiredContext = harness.events.get("context")({ messages: [expired] }, harness.ctx);
  assert.deepEqual(expiredContext.messages, []);

  const wake = await execute(
    harness.tools.get("bash"),
    { command: "sleep 0.05", background: true, name: "signal-wake", notify: "wake" },
    harness.ctx,
  );
  await execute(
    harness.tools.get("bg_watch"),
    { id: wake.details.jobId, timeout: 2 },
    harness.ctx,
  );
  assert.equal(harness.messages.length, 2);
  assert.deepEqual(harness.messages[1].options, { deliverAs: "followUp", triggerTurn: true });

  await harness.events.get("session_shutdown")({ reason: "quit" }, harness.ctx);
});
