import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.mjs";
const jiti = createJiti(import.meta.url);
const { measureJson, measureContext, measurePayload, DEFAULT_LIMITS, newMetrics, usage } = await jiti.import("./measurement.ts");
const extension = await jiti.import("./index.ts", { default: true });
const relaxed = { ...DEFAULT_LIMITS, maxMs: 1000 };

function fixture(branch = []) {
  const events = new Map(), commands = new Map(), entries = [], notices = [];
  const pi = {
    on(name, handler) { events.set(name, handler); },
    registerCommand(name, command) { commands.set(name, command); },
    appendEntry(customType, data) { entries.push({ type: "custom", customType, data }); },
  };
  const ctx = {
    hasUI: true, getContextUsage: () => ({ tokens: 1234, contextWindow: 10000 }),
    sessionManager: { getBranch: () => [...branch, ...entries] },
    ui: { notify: (...args) => notices.push(args) },
  };
  extension(pi);
  return { pi, ctx, entries, notices, events, commands,
    fire: (name, event = {}) => events.get(name)?.(event, ctx),
    command: (args) => commands.get("context-pressure").handler(args, ctx),
  };
}

test("JSON bytes match serialization for Unicode, escaping, holes, and shared noncyclic objects", () => {
  const shared = { text: 'a\\b\n\r\t\u0000🙂İ\ud800\udc00\ud800' };
  const values = [null, false, 1.25, -0, Infinity, [undefined, , null], { x: undefined, y: NaN },
    [shared, shared], { text: "a".repeat(4095) + "🙂" + "\ud800", quoted: '"\u000b' }];
  for (const value of values) {
    assert.deepEqual(measureJson(value, relaxed), { bytes: Buffer.byteLength(JSON.stringify(value)), complete: true });
  }
});

test("bounds depth, node count, bytes, duration and cycles without mutating input", () => {
  const cycle = {}; cycle.self = cycle;
  assert.equal(measureJson(cycle, relaxed).complete, false);
  assert.equal(measureJson({ a: { b: 1 } }, { ...relaxed, maxDepth: 1 }).complete, false);
  assert.equal(measureJson(Array(1000).fill(null), { ...relaxed, maxNodes: 10 }).complete, false);
  const value = Object.freeze({ huge: "🦊".repeat(100_000) });
  const size = measureJson(value, { ...relaxed, maxBytes: 1000 });
  assert.equal(size.bytes, 1000);
  assert.equal(size.complete, false);
  assert.equal(measureJson(value, { ...relaxed, maxMs: -1 }).complete, false);
  assert.equal(value.huge.length, 200_000);
});

test("does not read headers, invoke getters or toJSON, or expose exception bodies", () => {
  let invoked = 0;
  const value = { plain: "credential-private-text", get headers() { invoked++; throw Error("SECRET"); },
    nested: { get authorization() { invoked++; throw Error("SECRET"); } },
    get computed() { invoked++; throw Error("SECRET"); } };
  const result = measurePayload(value, relaxed);
  assert.equal(result.complete, false);
  assert.equal(invoked, 0);
  assert.equal(JSON.stringify(result).includes("credential"), false);
  assert.equal(measureJson({ toJSON() { invoked++; } }, relaxed).complete, false);
  assert.equal(invoked, 0);
});

test("context components exclude details and hidden shell output, account opaque blocks and goals", () => {
  const messages = [
    { role: "custom", customType: "goal-working-state", content: "durable constraints" },
    { role: "compactionSummary", summary: "summary", tokensBefore: 50000 },
    { role: "user", content: [{ type: "text", text: "request" }, { type: "image", data: "opaque-image" }] },
    { role: "assistant", content: [{ type: "toolCall", arguments: { path: "private-path" } }, { type: "thinking", thinking: "PRIVATE" }] },
    { role: "toolResult", content: [{ type: "text", text: "result" }], details: { data: "not sent".repeat(500) } },
    { role: "bashExecution", command: "secret command", output: "hidden", excludeFromContext: true },
  ];
  const before = JSON.stringify(messages);
  const result = measureContext(messages, relaxed);
  assert.equal(result.complete, true);
  assert.equal(result.buckets.durable, Buffer.byteLength(JSON.stringify(messages[0].content)));
  assert.equal(result.buckets.summary, 9);
  assert.equal(result.buckets.toolResults, 8);
  assert.ok(result.buckets.opaque > 0);
  assert.equal(result.bytes, Object.values(result.buckets).reduce((a, b) => a + b, 0));
  assert.equal(JSON.stringify(messages), before);
  assert.equal(JSON.stringify(result).includes("PRIVATE"), false);
  assert.equal(measureContext(Array(2001).fill({}), relaxed).complete, false);
});

test("measurement is off until explicit per-branch enablement; hooks leave inputs unchanged", async () => {
  const f = fixture();
  const messages = [{ role: "user", content: "SECRET request" }];
  const payload = { instructions: "SECRET system", input: messages, tools: [{ name: "SECRET tool" }] };
  const original = JSON.stringify(payload);
  await f.fire("session_start");
  assert.equal(await f.fire("context", { messages }), undefined);
  assert.equal(await f.fire("before_provider_request", { payload }), undefined);
  await f.fire("agent_settled");
  assert.equal(f.entries.length, 0);
  await f.command("on");
  assert.equal(await f.fire("context", { messages }), undefined);
  assert.equal(await f.fire("before_provider_request", { payload }), undefined);
  await f.fire("message_end", { message: { role: "assistant", content: [{ type: "thinking", thinking: "SECRET" }], usage: {
    input: 100, output: 20, cacheRead: 80, cacheWrite: 30, cost: { total: 0.001 },
  }, stopReason: "stop" } });
  await f.fire("tool_execution_start", { toolName: "history_lookup", args: { query: "SECRET" } });
  await f.fire("agent_settled");
  const report = f.entries.at(-1).data;
  assert.equal(report.payloadBytes.last, Buffer.byteLength(original));
  assert.equal(report.contextBytes.count, 1);
  assert.equal(report.hostEstimatedTokens.last, 1234);
  assert.equal(report.cacheReadTokens.sum, 80);
  assert.equal(report.recoveryCalls, 1);
  assert.equal(JSON.stringify(f.entries).includes("SECRET"), false);
  assert.equal(JSON.stringify(payload), original);
  const length = f.entries.length;
  await f.fire("agent_settled"); await f.fire("session_shutdown");
  assert.equal(f.entries.length, length); // no duplicate intervals
});

test("reload and tree navigation restore only branch-local mode, not old aggregates", async () => {
  const f = fixture([{ type: "custom", customType: "context-pressure-config-v1", data: { version: 1, enabled: true } }]);
  await f.fire("session_start");
  await f.fire("before_provider_request", { payload: { input: [] } });
  await f.fire("session_shutdown");
  assert.equal(f.entries.at(-1).data.payloadBytes.count, 1);
  const resumed = fixture(f.entries);
  await resumed.fire("session_start"); // no config in this branch slice
  await resumed.fire("before_provider_request", { payload: {} });
  await resumed.fire("agent_settled");
  assert.equal(resumed.entries.length, 0);
  await f.command("off"); await f.fire("session_tree");
  const length = f.entries.length;
  await f.fire("context", { messages: [] }); await f.fire("agent_settled");
  assert.equal(f.entries.length, length);
});

test("errors/aborts, provider attempts, and compaction usage remain separate numeric observations", async () => {
  const f = fixture(); await f.command("on");
  await f.fire("before_provider_request", { payload: {} });
  await f.fire("before_provider_request", { payload: {} }); // retries need not equal responses
  await f.fire("message_end", { message: { role: "assistant", stopReason: "aborted", errorMessage: "SECRET", usage: {} } });
  await f.fire("session_compact_failed", { aborted: false, errorMessage: "SECRET" });
  await f.fire("session_compact_failed", { aborted: true });
  await f.fire("session_compact", { compactionEntry: { summary: "SECRET", usage: { input: 5, output: 4, cacheRead: 3, cacheWrite: 2, cost: { total: 1 } } } });
  await f.fire("agent_settled");
  const report = f.entries.at(-1).data;
  assert.equal(report.payloadBytes.count, 2);
  assert.equal(report.assistantResponses, 1);
  assert.equal(report.assistantAborts, 1);
  assert.equal(report.compactionFailures, 1);
  assert.equal(report.compactionAborts, 1);
  assert.equal(report.compactionCacheReadTokens.sum, 3);
  assert.equal(report.compactionCost.sum, 1);
  assert.equal(JSON.stringify(f.entries).includes("SECRET"), false);
  const check = (value) => { for (const item of Object.values(value)) typeof item === "object" ? check(item) : assert.equal(typeof item, "number"); };
  check(report);
});

test("installed Pi runs observers sequentially without treating undefined as payload replacement", async () => {
  const { ExtensionRunner } = await import("/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/runner.js");
  const f = fixture(); await f.command("on");
  const observed = { instructions: "before" };
  const errors = [];
  const runner = {
    createContext: () => f.ctx, emitError: (error) => errors.push(error),
    extensions: [
      { handlers: new Map([["context", [f.events.get("context")]], ["before_provider_request", [f.events.get("before_provider_request")]]]) },
      { handlers: new Map([
        ["context", [(event) => ({ messages: [...event.messages, { role: "custom", customType: "goal-working-state", content: "late state" }] })]],
        ["before_provider_request", [(event) => ({ ...event.payload, instructions: "after" })]],
      ]) },
    ],
  };
  const input = [{ role: "user", content: "request" }];
  const result = await ExtensionRunner.prototype.emitContext.call(runner, input);
  assert.equal(result.length, 2); assert.equal(input.length, 1);
  const payload = await ExtensionRunner.prototype.emitBeforeProviderRequest.call(runner, observed);
  assert.equal(payload.instructions, "after"); assert.equal(observed.instructions, "before");
  await f.fire("agent_settled");
  assert.equal(f.entries.at(-1).data.buckets.durable.last, 0, "late projection was not observed");
  assert.equal(f.entries.at(-1).data.payloadBytes.last, Buffer.byteLength(JSON.stringify(observed)));
  assert.deepEqual(errors, []);
});

test("unknown/corrupt numeric usage is omitted, failed measurement and persistence never expose payloads", async () => {
  const m = newMetrics(); usage(m, { input: NaN, output: -1, cacheRead: "SECRET", cacheWrite: Infinity, cost: { total: 2 } });
  assert.equal(m.inputTokens.count, 0); assert.equal(m.cost.sum, 2);
  const f = fixture(); await f.command("on");
  const payload = new Proxy({}, { getPrototypeOf() { throw Error("SECRET"); } });
  assert.equal(await f.fire("before_provider_request", { payload }), undefined);
  f.pi.appendEntry = () => { throw Error("SECRET"); };
  await f.fire("agent_settled"); await f.fire("session_shutdown");
  assert.equal(f.notices.filter(([message]) => message.includes("discarded")).length, 1);
  assert.equal(JSON.stringify(f.notices).includes("SECRET"), false);
});
