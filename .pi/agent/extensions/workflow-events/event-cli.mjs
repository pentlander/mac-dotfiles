#!/usr/bin/env node

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const VERSION = 1;
const PR_ACTIONS = new Set(["created", "updated", "unchanged", "merged"]);
const JJ_REASONS = new Set([
  "abandon", "absorb", "bookmark", "describe", "edit", "new", "rebase",
  "restore", "split", "squash", "undo",
]);

function usage(exitCode = 0) {
  const output = exitCode === 0 ? process.stdout : process.stderr;
  output.write(`Usage:\n`);
  output.write(`  pi-workflow-event pr --action <created|updated|unchanged|merged> --repo OWNER/REPO --url URL [--branch NAME] [--change ID]\n`);
  output.write(`  pi-workflow-event jj-state --reason <operation>\n`);
  process.exit(exitCode);
}

function optionMap(args) {
  const result = new Map();
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    if (!key.startsWith("--") || index + 1 >= args.length) throw new Error(`Invalid option: ${key}`);
    result.set(key.slice(2), args[index + 1]);
    index += 1;
  }
  return result;
}

function bounded(value, maximum, label) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (Buffer.byteLength(trimmed, "utf8") > maximum) throw new Error(`${label} is too long`);
  if (/\p{Cc}/u.test(trimmed)) throw new Error(`${label} contains control characters`);
  return trimmed;
}

function safeWorkspaceId(value) {
  const candidate = bounded(value, 128, "workspace ID");
  if (!candidate) return null;
  if (/^[A-Za-z0-9_-]+$/.test(candidate)) return candidate;
  return crypto.createHash("sha256").update(candidate).digest("hex");
}

function stateRoot() {
  return process.env.PI_WORKFLOW_EVENT_STATE_DIR
    ? path.resolve(process.env.PI_WORKFLOW_EVENT_STATE_DIR)
    : path.join(os.homedir(), ".local/state/pi-workflow");
}

function eventFile(workspaceId) {
  return path.join(stateRoot(), "events", `${safeWorkspaceId(workspaceId)}.jsonl`);
}

function runJj(args, cwd) {
  return execFileSync("jj", args, {
    cwd,
    encoding: "utf8",
    timeout: 3000,
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

function jjState(reason) {
  if (!JJ_REASONS.has(reason)) throw new Error(`Unsupported jj reason: ${reason}`);
  const cwd = process.cwd();
  const root = bounded(runJj(["root"], cwd), 4096, "repository root");
  const identity = runJj([
    "log", "--no-graph", "-r", "@", "-T",
    'change_id.short() ++ "\\n" ++ commit_id.short()',
  ], cwd).split("\n");
  const changeId = bounded(identity[0], 128, "change ID");
  const commitId = bounded(identity[1], 128, "commit ID");
  if (!root || !changeId || !commitId) throw new Error("Unable to resolve the current jj change");
  const bookmarks = runJj(["bookmark", "list", "-r", "@", "-T", 'name ++ "\\n"'], cwd)
    .split("\n")
    .map((name) => bounded(name, 256, "bookmark"))
    .filter(Boolean)
    .slice(0, 20);
  return {
    type: "jj-state-changed",
    data: { reason, repositoryRoot: root, changeId, commitId, bookmarks },
  };
}

function prState(options) {
  const action = bounded(options.get("action"), 32, "PR action");
  if (!action || !PR_ACTIONS.has(action)) throw new Error(`Unsupported PR action: ${action || "missing"}`);
  const repo = bounded(options.get("repo"), 256, "repository");
  if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error("Invalid GitHub repository");
  const url = bounded(options.get("url"), 1024, "PR URL");
  const escapedRepo = repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = url?.match(new RegExp(`^https://github\\.com/${escapedRepo}/pull/(\\d+)(?:[/?#].*)?$`, "i"));
  if (!match) throw new Error("PR URL does not match the GitHub repository");
  const number = Number(match[1]);
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error("Invalid PR number");
  const branch = bounded(options.get("branch"), 256, "branch");
  const changeId = bounded(options.get("change"), 128, "change ID");
  if (branch && !/^[A-Za-z0-9._/-]+$/.test(branch)) throw new Error("Invalid branch name");
  if (changeId && !/^[A-Za-z0-9_-]+$/.test(changeId)) throw new Error("Invalid change ID");
  return {
    type: `pr-${action}`,
    data: {
      action,
      repository: repo,
      number,
      url: `https://github.com/${repo}/pull/${number}`,
      ...(branch ? { branch } : {}),
      ...(changeId ? { changeId } : {}),
    },
  };
}

function appendEvent(payload) {
  const workspaceId = safeWorkspaceId(process.env.CMUX_WORKSPACE_ID);
  if (!workspaceId) return { recorded: false, reason: "outside-cmux" };
  const sourceSurfaceId = bounded(process.env.CMUX_SURFACE_ID, 128, "surface ID");
  const event = {
    version: VERSION,
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    workspaceId,
    ...(sourceSurfaceId ? { sourceSurfaceId } : {}),
    type: payload.type,
    data: payload.data,
  };
  const directory = path.dirname(eventFile(workspaceId));
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(directory, 0o700);
  const file = eventFile(workspaceId);
  const descriptor = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_WRONLY, 0o600);
  try {
    fs.fchmodSync(descriptor, 0o600);
    fs.writeSync(descriptor, `${JSON.stringify(event)}\n`, null, "utf8");
  } finally {
    fs.closeSync(descriptor);
  }
  return { recorded: true, file, event };
}

function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === "--help" || command === "-h") usage(0);
  let payload;
  if (command === "pr") payload = prState(optionMap(rest));
  else if (command === "jj-state") {
    const options = optionMap(rest);
    payload = jjState(bounded(options.get("reason"), 32, "jj reason"));
  } else throw new Error(`Unknown command: ${command}`);

  const result = appendEvent(payload);
  if (process.env.PI_WORKFLOW_EVENT_JSON === "1") process.stdout.write(`${JSON.stringify(result)}\n`);
}

try {
  main();
} catch (error) {
  process.stderr.write(`pi-workflow-event: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
