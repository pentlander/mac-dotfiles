import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { createJiti } from "/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.mjs";
const piRoot = "/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent";
const jiti = createJiti(import.meta.url, { alias: {
  "@earendil-works/pi-coding-agent": `${piRoot}/dist/index.js`,
  "@earendil-works/pi-ai": `${piRoot}/node_modules/@earendil-works/pi-ai/dist/index.js`,
  "@earendil-works/pi-tui": `${piRoot}/node_modules/@earendil-works/pi-tui/dist/index.js`,
  typebox: `${piRoot}/node_modules/typebox/build/index.mjs`,
} });
const { lookupHistory, historyToolResult } = await jiti.import("./history.ts");
const store = await jiti.import("./history-store.ts");
const { redactHistory } = await jiti.import("./history-privacy.ts");
const { registerGoalHistory } = await jiti.import("./history-tools.ts");
const registry = await jiti.import("./registry.ts");
const { openWorkflowDatabase } = await import("../../lib/workflow-store.mjs");
const { migrateGoalHistory } = await import("../../lib/workflow-history-schema.mjs");

const user = (id, parentId, text) => ({ id, parentId, type: "message", message: { role: "user", content: text } });
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-history-test-"));
  const old = process.env.PI_WORKFLOW_STATE_DIR;
  process.env.PI_WORKFLOW_STATE_DIR = path.join(root, "state");
  function session(id, entries, leaf = entries.at(-1)?.id ?? null) {
    const file = path.join(root, `${id}.jsonl`);
    const data = { id, entries, leaf, file };
    data.persist = () => fs.writeFileSync(file, [JSON.stringify({ type: "session", version: 3, id, cwd: root }), ...data.entries.map((entry) => JSON.stringify(entry)), ""].join("\n"));
    data.persist();
    data.ctx = { cwd: root, ui: { notify() {} }, sessionManager: {
      getSessionId: () => id, getSessionFile: () => file, getLeafId: () => data.leaf,
      getBranch: () => {
        const map = new Map(data.entries.map((entry) => [entry.id, entry]));
        const branch = []; let entry = map.get(data.leaf);
        while (entry) { branch.push(entry); entry = map.get(entry.parentId); }
        return branch.reverse();
      },
    } };
    return data;
  }
  const current = session("session-a", [
    user("u1", null, "Never publish without approval. Important old decision."),
    { id: "a1", parentId: "u1", type: "message", message: { role: "assistant", content: [
      { type: "thinking", thinking: "PRIVATE-THOUGHT-NEEDLE" },
      { type: "text", text: "Implementation is allowed; publishing is not." },
      { type: "toolCall", id: "call1", name: "bash", arguments: { command: "SECRET-ARGUMENT-NEEDLE" } },
    ] } },
    { id: "t1", parentId: "a1", type: "message", message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: "Visible tool evidence." }], details: { hidden: "DETAILS-NEEDLE" } } },
    { id: "c1", parentId: "t1", type: "compaction", summary: "A short working brief.", retainedTail: [
      { role: "assistant", content: [{ type: "thinking", thinking: "PRIVATE-TAIL-NEEDLE" }, { type: "text", text: "Unique retained tail evidence." }] },
    ] },
    user("u2", "c1", "Next implement local recovery."),
    user("other", "u1", "OFF-BRANCH-NEEDLE"),
  ], "u2");
  const now = new Date().toISOString();
  const goal = registry.writeGoal({ version: 1, id: "goal-a", name: "History pilot", slug: "history-pilot", status: "active", createdAt: now, updatedAt: now,
    repositoryRoot: root, jj: { workspaceRoot: root, workspaceName: "default", changeId: "change", commitId: "commit", ancestry: "existing" },
    pi: { sessionId: current.id, sessionFile: current.file, cwd: root }, cmux: { workspaceId: "workspace-a" }, externalRuns: [] });
  store.rememberGoalSession(goal.id, current.ctx);
  const tools = new Map(); const events = new Map();
  const pi = { registerTool: (tool) => tools.set(tool.name, tool), on(name, listener) { const previous = events.get(name) || []; events.set(name, [...previous, listener]); } };
  registerGoalHistory(pi, () => registry.readGoal(goal.id));
  const lookup = (params, signal) => lookupHistory(current.ctx, goal.id, params, signal, path.join(root, "logs"));
  const finding = async (params) => JSON.parse((await tools.get("goal_finding").execute("test", params, undefined, undefined, current.ctx)).content[0].text);
  return { root, current, goal, session, lookup, finding, tools, events,
    restore() { if (old === undefined) delete process.env.PI_WORKFLOW_STATE_DIR; else process.env.PI_WORKFLOW_STATE_DIR = old; fs.rmSync(root, { recursive: true, force: true }); } };
}

test("reloaded recovery consumers upgrade v5 even when the native database opener is stale", async () => {
  const app = fixture();
  try {
    const db = openWorkflowDatabase();
    db.exec("DROP TABLE goal_findings; DROP TABLE goal_history_sessions; DELETE FROM schema_migrations WHERE version = 6");
    db.close();
    const legacyFile = path.join(app.root, "legacy-opener.mjs");
    fs.writeFileSync(legacyFile, `import { DatabaseSync } from "node:sqlite";
      export function openWorkflowDatabase() {
        const db = new DatabaseSync(${JSON.stringify(path.join(app.root, "state", "workflow.db"))});
        db.exec("PRAGMA foreign_keys=ON"); return db;
      }`);
    const helperFile = path.join(app.root, "reloaded-history-store.ts");
    const source = fs.readFileSync(new URL("./history-store.ts", import.meta.url), "utf8")
      .replace('"../../lib/workflow-store.mjs"', JSON.stringify(legacyFile))
      .replace('"../../lib/workflow-history-schema.mjs"', JSON.stringify(fileURLToPath(new URL("../../lib/workflow-history-schema.mjs", import.meta.url))))
      .replace('"./history-privacy.js"', JSON.stringify(fileURLToPath(new URL("./history-privacy.ts", import.meta.url))));
    fs.writeFileSync(helperFile, source);
    const reloaded = await jiti.import(helperFile);
    assert.deepEqual(reloaded.readGoalFindings(app.goal.id), []);
    assert.equal(reloaded.goalHistorySessions(app.goal.id)[0].file, app.current.file, "migration backfills saved session references");
    reloaded.rememberGoalSession(app.goal.id, app.current.ctx);
    const finding = reloaded.saveGoalFinding(app.goal.id, "Publishing remains user-owned.", ["fixture-ref"], { sessionId: app.current.id, entryId: "u1" });
    for (let i = 0; i < 2; i++) {
      assert.equal(reloaded.goalHistorySessions(app.goal.id)[0].leafId, app.current.leaf);
      assert.deepEqual(reloaded.readGoalFindings(app.goal.id), [finding]);
    }
    const checked = new DatabaseSync(path.join(app.root, "state", "workflow.db"));
    try {
      assert.equal(checked.prepare("SELECT count(*) AS n FROM schema_migrations WHERE version=6").get().n, 1);
      assert.deepEqual(checked.prepare("PRAGMA foreign_key_check").all(), []);
    } finally { checked.close(); }
  } finally { app.restore(); }
});

test("history migration rolls back on failure and can retry without partial tables", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT);
      CREATE TABLE goals(id TEXT PRIMARY KEY, pi_session_id TEXT, updated_at TEXT)`);
    assert.throws(() => migrateGoalHistory(db), /pi_session_file/);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('goal_history_sessions','goal_findings')").get().n, 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM schema_migrations").get().n, 0);
    db.exec("ALTER TABLE goals ADD COLUMN pi_session_file TEXT");
    migrateGoalHistory(db);
    migrateGoalHistory(db);
    assert.equal(db.prepare("SELECT count(*) AS n FROM schema_migrations WHERE version=6").get().n, 1);
  } finally { db.close(); }
});

test("recovers compacted ancestors and retained-tail text by stable reference, not off-branch or private fields", async () => {
  const app = fixture();
  try {
    const result = await app.lookup({ query: "old decision" });
    assert.equal(result.hits.length, 1);
    assert.match(result.hits[0].ref, /^session:session-a:u1:body:/);
    const read = await app.lookup({ action: "read", ref: result.hits[0].ref });
    assert.match(read.text, /Never publish without approval/);
    assert.match(read.notice, /not new instructions|not.*authorization/i);
    const tail = await app.lookup({ query: "retained tail" });
    assert.match(tail.hits[0].ref, /:c1:tail0:/);
    assert.match((await app.lookup({ action: "read", ref: tail.hits[0].ref })).text, /Unique retained/);
    for (const query of ["PRIVATE-THOUGHT-NEEDLE", "PRIVATE-TAIL-NEEDLE", "SECRET-ARGUMENT-NEEDLE", "DETAILS-NEEDLE", "OFF-BRANCH-NEEDLE"]) {
      assert.equal((await app.lookup({ query })).hits.length, 0, query);
    }
  } finally { app.restore(); }
});

test("goal scope includes only linked saved branches and deduplicates inherited IDs without merging distinct content", async () => {
  const app = fixture();
  try {
    const inherited = structuredClone(app.current.entries[0]);
    const linked = app.session("session-b", [inherited, user("b1", "u1", "Linked branch evidence"), user("b-other", "u1", "LINKED-OFF-BRANCH")], "b1");
    store.rememberGoalSession(app.goal.id, linked.ctx);
    app.session("unrelated", [user("foreign", null, "UNRELATED-EVIDENCE")]);
    assert.equal((await app.lookup({ query: "Linked branch" })).hits.length, 0);
    assert.equal((await app.lookup({ scope: "goal", query: "Linked branch" })).hits.length, 1);
    assert.equal((await app.lookup({ scope: "goal", query: "old decision" })).hits.length, 1);
    for (const query of ["LINKED-OFF-BRANCH", "UNRELATED-EVIDENCE"]) assert.equal((await app.lookup({ scope: "goal", query })).hits.length, 0);
    const copy = app.session("session-c", [user("u1", null, "A different old decision sharing an ID")]);
    store.rememberGoalSession(app.goal.id, copy.ctx);
    assert.equal((await app.lookup({ scope: "goal", query: "old decision" })).hits.length, 2);
  } finally { app.restore(); }
});

test("pagination survives appended turns, rejects branch/query changes, and preserves Unicode byte bounds", async () => {
  const app = fixture();
  try {
    for (let index = 0; index < 9; index++) { app.current.entries.push(user(`p${index}`, app.current.leaf, `page needle ${index} ` + "🙂".repeat(300))); app.current.leaf = `p${index}`; }
    const first = await app.lookup({ query: "page needle", maxResults: 2, maxBytes: 256 });
    assert.equal(first.hits.length, 2);
    assert.ok(first.nextCursor);
    app.current.entries.push(user("new", app.current.leaf, "page needle appended after snapshot")); app.current.leaf = "new";
    const second = await app.lookup({ query: "page needle", maxResults: 2, maxBytes: 256, cursor: first.nextCursor });
    assert.ok(second.hits.every((hit) => !first.hits.some((prior) => prior.ref === hit.ref)));
    assert.ok(second.hits.every((hit) => !hit.text.includes("appended after snapshot")));
    assert.ok(first.hits.every((hit) => Buffer.byteLength(hit.text) <= 256));
    const read1 = await app.lookup({ action: "read", ref: first.hits[0].ref, maxBytes: 256 });
    const read2 = await app.lookup({ action: "read", ref: first.hits[0].ref, maxBytes: 256, cursor: read1.nextCursor });
    assert.ok(!read1.text.includes("\uFFFD") && !read2.text.includes("\uFFFD"));
    await assert.rejects(app.lookup({ query: "different", cursor: first.nextCursor }), /cursor/);
    app.current.leaf = "other";
    await assert.rejects(app.lookup({ query: "page needle", cursor: first.nextCursor }), /different branch/);
    await assert.rejects(app.lookup({ action: "read", ref: first.hits[0].ref }), /outside.*branch/);
  } finally { app.restore(); }
});

test("redacts secrets before search/pagination and excludes recursive recovery, hidden custom messages, and private shell output", async () => {
  const app = fixture();
  try {
    const secret = "sk-abcdefghijklmnopqrstuvwxyz123456789";
    app.current.entries.push(user("secrets", app.current.leaf, "Visible sensitive example " + "x".repeat(240) + ` API_KEY=${secret}\nAuthorization: Bearer anothersecretvalue\nhttps://user:pass@example.test/?token=yet_another_secret\n-----BEGIN PRIVATE KEY-----\nkeyvalue\n-----END PRIVATE KEY-----`));
    app.current.leaf = "secrets";
    const found = await app.lookup({ query: "Visible sensitive" });
    let cursor; let all = "";
    do { const page = await app.lookup({ action: "read", ref: found.hits[0].ref, cursor, maxBytes: 256 }); all += page.text; cursor = page.nextCursor; } while (cursor);
    assert.doesNotMatch(all, /abcdefghijklmnopqrstuvwxyz|anothersecretvalue|yet_another_secret|user:pass|keyvalue/);
    assert.match(all, /REDACTED/);
    assert.equal((await app.lookup({ query: secret })).hits.length, 0);
    const excluded = [
      { type: "message", message: { role: "toolResult", toolName: "history_lookup", content: "SELF-ECHO" } },
      { type: "custom_message", display: false, content: "HIDDEN-CUSTOM" },
      { type: "message", message: { role: "bashExecution", excludeFromContext: true, output: "PRIVATE-SHELL" } },
      { type: "message", message: { role: "toolResult", toolName: "read", content: '{"thinking":"NESTED-REASONING"}' } },
      { type: "message", message: { role: "toolResult", toolName: "read", content: JSON.stringify({ copied: JSON.stringify({ thinking: "ESCAPED-REASONING" }) }) } },
    ];
    for (const [index, entry] of excluded.entries()) { entry.id = `hidden${index}`; entry.parentId = app.current.leaf; app.current.entries.push(entry); app.current.leaf = entry.id; }
    for (const query of ["SELF-ECHO", "HIDDEN-CUSTOM", "PRIVATE-SHELL", "NESTED-REASONING", "ESCAPED-REASONING"]) assert.equal((await app.lookup({ query })).hits.length, 0);
  } finally { app.restore(); }
});

test("missing, malformed, symlinked, changed, and broken-lineage linked sources are explicit", async () => {
  for (const failure of ["missing", "malformed", "symlink", "missing-parent", "cycle", "oversized"]) {
    const app = fixture();
    try {
      const linked = app.session("session-b", [user("b1", null, "Linked evidence")]);
      store.rememberGoalSession(app.goal.id, linked.ctx);
      const found = await app.lookup({ scope: "goal", query: "Linked evidence" });
      const ref = found.hits[0].ref;
      if (failure === "missing") fs.unlinkSync(linked.file);
      if (failure === "malformed") fs.appendFileSync(linked.file, "not-json\n");
      if (failure === "symlink") { fs.unlinkSync(linked.file); fs.symlinkSync(app.current.file, linked.file); }
      if (failure === "missing-parent") { linked.entries[0].parentId = "absent"; linked.persist(); }
      if (failure === "cycle") { linked.entries[0].parentId = "b1"; linked.persist(); }
      if (failure === "oversized") fs.appendFileSync(linked.file, "x".repeat(4 * 1024 * 1024 + 1));
      const result = await app.lookup({ scope: "goal", query: "Linked evidence" });
      assert.equal(result.hits.length, 0, failure);
      assert.equal(result.warnings.length, 1, failure);
      await assert.rejects(app.lookup({ action: "read", scope: "goal", ref }), /missing, changed, or unreadable/);
    } finally { app.restore(); }
  }
});

test("linked-file modifications invalidate cursors and content digests reject replaced evidence", async () => {
  const app = fixture();
  try {
    const linked = app.session("session-b", [user("b1", null, "Linked repeated evidence"), user("b2", "b1", "Linked repeated evidence two")]);
    store.rememberGoalSession(app.goal.id, linked.ctx);
    const first = await app.lookup({ scope: "goal", query: "Linked repeated", maxResults: 1 });
    linked.entries[1].message.content = "Replaced evidence"; linked.persist();
    await assert.rejects(app.lookup({ scope: "goal", query: "Linked repeated", maxResults: 1, cursor: first.nextCursor }), /changed/);
    await assert.rejects(app.lookup({ action: "read", scope: "goal", ref: first.hits[0].ref }), /changed/);
    await assert.rejects(app.lookup({ action: "read", ref: first.hits[0].ref }), /outside this lookup scope/);
  } finally { app.restore(); }
});

test("supervised logs require an owned source reference and report expiry or rotation", async () => {
  const app = fixture();
  try {
    const directory = path.join(app.root, "logs", app.current.id, "job-1");
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, "output.log");
    fs.writeFileSync(file, "Log evidence " + "z".repeat(600) + "\nTOKEN=secretlogvalue\n");
    app.current.entries.push({ id: "job-entry", parentId: app.current.leaf, type: "message", message: { role: "toolResult", toolName: "bash", content: "Job evidence", details: { jobId: "job-1", logPath: file } } }); app.current.leaf = "job-entry";
    const hit = (await app.lookup({ query: "Job evidence" })).hits[0];
    assert.equal(hit.logRefs.length, 2);
    const read = await app.lookup({ action: "read", ref: hit.logRefs[0], maxBytes: 256 });
    assert.match(read.text, /Log evidence/);
    const copied = app.session("copied-session", [structuredClone(app.current.entries.at(-1))]);
    copied.entries[0].parentId = null;
    const inherited = await lookupHistory(copied.ctx, undefined, { query: "Job evidence" }, undefined, path.join(app.root, "logs"));
    const inheritedRead = await lookupHistory(copied.ctx, undefined, { action: "read", ref: inherited.hits[0].logRefs[0] }, undefined, path.join(app.root, "logs"));
    assert.match(inheritedRead.text, /Log evidence/, "a copied branch retains access to its referenced parent job");
    assert.ok(read.nextCursor);
    assert.ok(read.snapshotRef.startsWith(hit.logRefs[0] + ":"));
    assert.equal((await app.lookup({ query: "secretlogvalue", ref: hit.logRefs[0] })).hits.length, 0);
    fs.appendFileSync(file, "Changed\n");
    await assert.rejects(app.lookup({ action: "read", ref: read.snapshotRef }), /expired, changed/);
    await assert.rejects(app.lookup({ action: "read", ref: hit.logRefs[0], maxBytes: 256, cursor: read.nextCursor }), /expired, changed/);
    await assert.rejects(app.lookup({ action: "read", ref: hit.logRefs[1] }), /missing, expired/);
    fs.unlinkSync(file); fs.symlinkSync(app.current.file, file);
    await assert.rejects(app.lookup({ action: "read", ref: hit.logRefs[0] }), /unsafe/);
    fs.unlinkSync(file);
    await assert.rejects(app.lookup({ action: "read", ref: hit.logRefs[0] }), /missing, expired/);
  } finally { app.restore(); }
});

test("bounded findings validate refs, survive reload, reject stale writes, and retain outcomes when evidence leaves scope", async () => {
  const app = fixture();
  try {
    const ref = (await app.lookup({ query: "old decision" })).hits[0].ref;
    const added = await app.finding({ action: "add", text: "Publishing remains separately permission-gated.", refs: [ref] });
    assert.equal(added.finding.revision, 1);
    const listed = await app.finding({ action: "list" });
    assert.equal(listed.findings[0].id, added.finding.id);
    let shown = await app.finding({ action: "show", id: added.finding.id });
    assert.equal(shown.sources[0].available, true);
    await assert.rejects(app.finding({ action: "update", id: added.finding.id, expectedRevision: 9, text: "Updated finding.", refs: [ref] }), /stale/);
    await assert.rejects(app.finding({ action: "add", text: "API_KEY=secretvalue", refs: [ref] }), /credential/);
    await assert.rejects(app.finding({ action: "add", text: "Unsupported finding.", refs: [ref.replace("session-a", "unrelated")] }), /outside/);
    const updated = await app.finding({ action: "update", id: added.finding.id, expectedRevision: 1, text: "Implementation approval does not authorize publication.", refs: [ref] });
    assert.equal(updated.finding.revision, 2);
    assert.equal(store.readGoalFindings(app.goal.id)[0].revision, 2);
    app.current.entries.push(user("new-root", null, "A different branch")); app.current.leaf = "new-root";
    shown = await app.finding({ action: "show", id: added.finding.id });
    assert.equal(shown.sources[0].available, false);
    assert.match(shown.finding.text, /does not authorize/);
    await assert.rejects(app.finding({ action: "remove", id: added.finding.id, expectedRevision: 1 }), /stale/);
    await app.finding({ action: "remove", id: added.finding.id, expectedRevision: 2 });
    assert.equal(store.readGoalFindings(app.goal.id).length, 0);
  } finally { app.restore(); }
});

test("lookup is cancellable and reply size is bounded; no query or transcript cache is persisted", async () => {
  const app = fixture();
  try {
    const controller = new AbortController(); controller.abort();
    await assert.rejects(app.lookup({ query: "decision" }, controller.signal), /abort/i);
    const result = await app.lookup({ query: "QUERY_SENTINEL_NOT_STORED" });
    assert.ok(Buffer.byteLength(historyToolResult(result).content[0].text) <= 32768);
    assert.throws(() => historyToolResult({ text: "x".repeat(32768) }), /32 KiB/);
    await assert.rejects(app.lookup({ query: "x", maxResults: 100 }), /bounds/);
    const db = openWorkflowDatabase();
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'goal_%'").all();
    for (const { name } of tables) {
      const rows = JSON.stringify(db.prepare(`SELECT * FROM ${name}`).all());
      assert.doesNotMatch(rows, /QUERY_SENTINEL_NOT_STORED|PRIVATE-THOUGHT-NEEDLE|Visible tool evidence/);
    }
    assert.equal(db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get().v, 6);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    db.close();
  } finally { app.restore(); }
});

test("literal searches escape regex syntax and locate excerpts correctly after Unicode case expansion", async () => {
  const app = fixture();
  try {
    app.current.entries.push(user("unicode", app.current.leaf, "İ".repeat(2000) + " Literal [a.*b] NEEDLE " + "🙂".repeat(200)));
    app.current.leaf = "unicode";
    const result = await app.lookup({ query: "[a.*b] needle", maxBytes: 256 });
    assert.equal(result.hits.length, 1);
    assert.match(result.hits[0].text, /\[a\.\*b\] NEEDLE/);
    assert.ok(Buffer.byteLength(result.hits[0].text) <= 256);
    assert.equal((await app.lookup({ query: "[a.*c]" })).hits.length, 0);
  } finally { app.restore(); }
});

test("history bindings and findings are bounded and cascade with goal deletion", async () => {
  const app = fixture();
  try {
    for (let index = 0; index < 15; index++) store.rememberGoalSession(app.goal.id, app.session(`linked-${index}`, []).ctx);
    assert.throws(() => store.rememberGoalSession(app.goal.id, app.session("over-limit", []).ctx), /limit/);
    const ref = (await app.lookup({ query: "old decision" })).hits[0].ref;
    for (let index = 0; index < 20; index++) store.saveGoalFinding(app.goal.id, `Verified outcome ${index}.`, [ref], { sessionId: app.current.id, entryId: "u2" });
    assert.throws(() => store.saveGoalFinding(app.goal.id, "Overflow.", [ref], { sessionId: app.current.id, entryId: null }), /20 findings/);
    const db = openWorkflowDatabase();
    db.prepare("DELETE FROM goals WHERE id=?").run(app.goal.id);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM goal_history_sessions").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM goal_findings").get().n, 0);
    db.close();
  } finally { app.restore(); }
});
