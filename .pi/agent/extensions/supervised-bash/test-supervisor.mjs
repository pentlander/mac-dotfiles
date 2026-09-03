import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const supervisorPath = join(dirname(fileURLToPath(import.meta.url)), "supervisor.mjs");

function processGroupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(25);
  }
  assert.fail("condition was not met before timeout");
}

function launch(command, overrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), "supervised-bash-test-"));
  const specPath = join(directory, "spec.json");
  writeFileSync(
    specPath,
    JSON.stringify({
      version: 1,
      id: "test-job",
      name: "test",
      command,
      cwd: directory,
      sessionId: "test-session",
      shell: "/bin/bash",
      background: false,
      logSegmentBytes: 64 * 1024,
      stopGraceMs: 200,
      ...overrides,
    }),
    { mode: 0o600 },
  );

  const child = spawn(process.execPath, [supervisorPath, specPath], {
    stdio: ["ignore", "pipe", "pipe", "pipe"],
  });
  const events = [];
  let stdout = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    for (;;) {
      const newline = stdout.indexOf("\n");
      if (newline < 0) break;
      const line = stdout.slice(0, newline);
      stdout = stdout.slice(newline + 1);
      if (line) events.push(JSON.parse(line));
    }
  });

  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  return { child, control: child.stdio[3], directory, events, exited };
}

test("captures output and records successful completion", async () => {
  const run = launch("printf 'hello\\n'");
  const result = await run.exited;
  assert.deepEqual(result, { code: 0, signal: null });
  assert.equal(readFileSync(join(run.directory, "output.log"), "utf8"), "hello\n");
  const state = JSON.parse(readFileSync(join(run.directory, "state.json"), "utf8"));
  assert.equal(state.phase, "exited");
  assert.equal(state.reason, "completed");
  assert.equal(state.exitCode, 0);
});

test("lifeline closure terminates the complete worker process group", async () => {
  const run = launch("trap '' TERM; sleep 30 & wait");
  await waitUntil(() => run.events.some((event) => event.type === "started"));
  const pid = run.events.find((event) => event.type === "started").pid;
  assert.equal(processGroupAlive(pid), true);

  run.control.end();
  await run.exited;
  await waitUntil(() => !processGroupAlive(pid));

  const state = JSON.parse(readFileSync(join(run.directory, "state.json"), "utf8"));
  assert.equal(state.phase, "exited");
  assert.equal(state.reason, "owner_lost");
});

test("explicit stop escalates when the command ignores SIGTERM", async () => {
  const run = launch("trap '' TERM; echo ready; while :; do sleep 1; done");
  await waitUntil(() => run.events.some((event) => event.type === "started"));
  await waitUntil(() =>
    run.events.some(
      (event) => event.type === "output" && Buffer.from(event.data, "base64").toString().includes("ready"),
    ),
  );
  const pid = run.events.find((event) => event.type === "started").pid;
  const stoppedAt = Date.now();

  run.control.write(`${JSON.stringify({ type: "stop", reason: "test_stop" })}\n`);
  await run.exited;
  await waitUntil(() => !processGroupAlive(pid));

  const state = JSON.parse(readFileSync(join(run.directory, "state.json"), "utf8"));
  assert.equal(state.reason, "test_stop");
  assert.equal(state.signal, "SIGKILL");
  assert.ok(Date.now() - stoppedAt >= 150, "SIGKILL should follow the TERM grace period");
});

test("cleans descendants that try to outlive a completed shell", async () => {
  const run = launch("(trap '' TERM; sleep 30) >/dev/null 2>&1 & exit 0");
  await waitUntil(() => run.events.some((event) => event.type === "started"));
  const pid = run.events.find((event) => event.type === "started").pid;

  await run.exited;
  await waitUntil(() => !processGroupAlive(pid));
  const state = JSON.parse(readFileSync(join(run.directory, "state.json"), "utf8"));
  assert.equal(state.reason, "completed");
});
