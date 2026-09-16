#!/usr/bin/env node

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-audit-test-"));
const home = path.join(root, "home");
const sessions = path.join(home, ".pi/agent/sessions/project");
const fish = path.join(home, ".local/share/fish/fish_history");
fs.mkdirSync(sessions, { recursive: true });
fs.mkdirSync(path.dirname(fish), { recursive: true });

const now = new Date().toISOString();
const parent = path.join(sessions, `parent.jsonl`);
const parentEntries = [
  { type: "session", id: "parent-session", timestamp: now, cwd: "/tmp/project" },
  { type: "message", id: "u1", timestamp: now, message: { role: "user", content: [{ type: "text", text: "Run the build" }] } },
  { type: "message", id: "a1", timestamp: now, message: { role: "assistant", provider: "test", model: "test", usage: { input: 10, cacheRead: 20, cost: { total: 0.1 } }, content: [{ type: "toolCall", id: "c1", name: "bg_status", arguments: { id: "job" } }] } },
  { type: "message", id: "r1", timestamp: now, message: { role: "toolResult", toolCallId: "c1", toolName: "bg_status", isError: false, content: [{ type: "text", text: "running" }] } },
  { type: "compaction", id: "compact1", timestamp: now, summary: "summary" },
  { type: "session_info", id: "name1", timestamp: now, name: "Build" },
];
fs.writeFileSync(parent, `${parentEntries.map(JSON.stringify).join("\n")}\n`);

const child = path.join(sessions, `child.jsonl`);
const childEntries = [
  { type: "session", id: "child-session", timestamp: now, cwd: "/tmp/project", parentSession: parent },
  ...parentEntries.slice(1),
  { type: "message", id: "u2", timestamp: now, message: { role: "user", content: [{ type: "text", text: "continue with the private task wording" }] } },
  { type: "message", id: "a2", timestamp: now, message: { role: "assistant", provider: "test", model: "test", usage: { input: 40, cacheRead: 5, cost: { total: 0.2 } }, content: [{ type: "toolCall", id: "c2", name: "read", arguments: { path: "/private/file" } }] } },
  { type: "message", id: "r2", timestamp: now, message: { role: "toolResult", toolCallId: "c2", toolName: "read", isError: true, content: [{ type: "text", text: "No such file" }] } },
];
fs.writeFileSync(child, `${childEntries.map(JSON.stringify).join("\n")}\n`);

const secret = "WORKFLOW_AUDIT_TEST_SUPER_SECRET";
fs.writeFileSync(fish, [
  `- cmd: jj status`,
  `  when: ${Math.floor(Date.now() / 1000)}`,
  `- cmd: API_TOKEN=${secret} curl https://example.invalid`,
  `  when: ${Math.floor(Date.now() / 1000)}`,
  "",
].join("\n"));

const script = path.join(path.dirname(new URL(import.meta.url).pathname), "audit.mjs");
const output = execFileSync(process.execPath, [
  script,
  "--days", "1",
  "--sessions-dir", path.join(home, ".pi/agent/sessions"),
  "--fish-history", fish,
  "--state-dir", path.join(home, ".local/state/pi-workflow-audit"),
  "--session", "child-session",
  "--no-save",
  "--json",
], { encoding: "utf8", env: { ...process.env, HOME: home } });

assert.equal(output.includes(secret), false, "secret-like command content must not be emitted");
assert.equal(output.includes("private task wording"), false, "prompt text must not be emitted");
assert.equal(output.includes("/private/file"), false, "tool arguments must not be emitted");

const audit = JSON.parse(output);
assert.equal(audit.sessions.files, 2);
assert.equal(audit.sessions.rawEntries, 13);
assert.equal(audit.sessions.exactUniqueEntries, 8);
assert.equal(audit.sessions.duplicateEntryCopies, 5);
assert.equal(audit.sessions.recent.userMessages, 2);
assert.equal(audit.sessions.recent.toolCalls, 2);
assert.equal(audit.sessions.recent.backgroundPollingCalls, 1);
assert.equal(audit.sessions.recent.friction.continuationPrompts, 1);
assert.equal(audit.sessions.recent.errorClasses["missing-path-or-tool"], 1);
assert.equal(audit.sessions.selected.length, 1);
assert.equal(audit.sessions.selected[0].uniqueFromParentEntries, 3);
assert.equal(audit.fish.sensitivePatternCounts.inlineSecretAssignment, 1);

const stateDir = path.join(home, ".local/state/pi-workflow-audit");
const savedOutput = execFileSync(process.execPath, [
  script,
  "--days", "1",
  "--sessions-dir", path.join(home, ".pi/agent/sessions"),
  "--fish-history", fish,
  "--state-dir", stateDir,
  "--json",
], { encoding: "utf8", env: { ...process.env, HOME: home } });
const saved = JSON.parse(savedOutput);
assert.equal(fs.existsSync(path.join(stateDir, "latest.json")), true);
assert.equal(fs.existsSync(path.join(stateDir, "latest.md")), true);
assert.equal(saved.comparison, null);
const compared = JSON.parse(execFileSync(process.execPath, [
  script,
  "--days", "1",
  "--sessions-dir", path.join(home, ".pi/agent/sessions"),
  "--fish-history", fish,
  "--state-dir", stateDir,
  "--json",
], { encoding: "utf8", env: { ...process.env, HOME: home } }));
assert.equal(compared.comparison.comparableWindow, true);
assert.equal(compared.comparison.baselineWindowDays, 1);

console.log("workflow audit tests passed");
