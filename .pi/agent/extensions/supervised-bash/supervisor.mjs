#!/usr/bin/env node

import {
  appendFileSync,
  existsSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { Socket } from "node:net";
import { dirname, join } from "node:path";

const specPath = process.argv[2];
if (!specPath) {
  process.stderr.write("supervised-bash: missing job specification\n");
  process.exit(2);
}

const spec = JSON.parse(readFileSync(specPath, "utf8"));
const jobDir = dirname(specPath);
const statePath = join(jobDir, "state.json");
const logPath = join(jobDir, "output.log");
const oldLogPath = join(jobDir, "output.log.1");
const segmentBytes = Math.max(64 * 1024, spec.logSegmentBytes ?? 5 * 1024 * 1024);
const stopGraceMs = Math.max(100, spec.stopGraceMs ?? 5_000);

let state = {
  version: 1,
  id: spec.id,
  name: spec.name,
  command: spec.command,
  cwd: spec.cwd,
  sessionId: spec.sessionId,
  supervisorPid: process.pid,
  workerPid: null,
  phase: "starting",
  promoted: false,
  startedAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  logPath,
};

function persist(patch = {}) {
  state = { ...state, ...patch, updatedAt: new Date().toISOString() };
  const temporary = `${statePath}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, statePath);
}

function emit(event) {
  try {
    writeSync(1, `${JSON.stringify(event)}\n`);
  } catch {
    // The owner may already be gone. The lifeline handler still performs cleanup.
  }
}

process.stdout.on("error", () => {});
process.stderr.on("error", () => {});

let currentLogBytes = existsSync(logPath) ? statSync(logPath).size : 0;
let logRotated = existsSync(oldLogPath);

function rotateLog() {
  try {
    if (existsSync(logPath)) renameSync(logPath, oldLogPath);
    currentLogBytes = 0;
    logRotated = true;
  } catch (error) {
    emit({ type: "diagnostic", message: `Could not rotate log: ${String(error)}` });
  }
}

function appendLog(chunk) {
  let data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  if (data.length > segmentBytes) {
    data = data.subarray(data.length - segmentBytes);
    rotateLog();
  } else if (currentLogBytes > 0 && currentLogBytes + data.length > segmentBytes) {
    rotateLog();
  }

  try {
    appendFileSync(logPath, data, { mode: 0o600 });
    currentLogBytes += data.length;
  } catch (error) {
    emit({ type: "diagnostic", message: `Could not write log: ${String(error)}` });
  }

  emit({ type: "output", data: data.toString("base64") });
}

persist();

let worker;
let timeoutHandle;
let escalationHandle;
let stopReason;
let finalised = false;
let controlBuffer = "";

function groupExists(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function signalGroup(signal) {
  if (!worker?.pid) return;
  try {
    process.kill(-worker.pid, signal);
  } catch (error) {
    if (error?.code !== "ESRCH") {
      emit({ type: "diagnostic", message: `Could not send ${signal}: ${String(error)}` });
    }
  }
}

function requestStop(reason = "stopped") {
  if (finalised || stopReason) return;
  stopReason = reason;
  persist({ phase: "stopping", stopReason });
  signalGroup("SIGTERM");
  escalationHandle = setTimeout(() => signalGroup("SIGKILL"), stopGraceMs);
  escalationHandle.unref?.();
}

function handleControl(line) {
  if (!line.trim()) return;
  try {
    const message = JSON.parse(line);
    if (message.type === "stop") requestStop(message.reason);
    if (message.type === "promote") persist({ phase: "background", promoted: true });
  } catch (error) {
    emit({ type: "diagnostic", message: `Invalid control message: ${String(error)}` });
  }
}

let control;
try {
  control = new Socket({ fd: 3, readable: true, writable: false });
  control.setEncoding("utf8");
  control.on("data", (chunk) => {
    controlBuffer += chunk;
    for (;;) {
      const newline = controlBuffer.indexOf("\n");
      if (newline < 0) break;
      handleControl(controlBuffer.slice(0, newline));
      controlBuffer = controlBuffer.slice(newline + 1);
    }
  });
  control.on("end", () => requestStop("owner_lost"));
  control.on("close", () => requestStop("owner_lost"));
  control.on("error", () => requestStop("owner_lost"));
} catch {
  requestStop("owner_lost");
}

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => requestStop("supervisor_signalled"));
}

function finish(exitCode, signal, failure) {
  if (finalised) return;
  finalised = true;
  if (timeoutHandle) clearTimeout(timeoutHandle);
  if (escalationHandle) clearTimeout(escalationHandle);

  const reason = stopReason ?? (failure ? "supervisor_error" : exitCode === 0 ? "completed" : "failed");
  const finishedAt = new Date().toISOString();
  persist({
    phase: "exited",
    reason,
    exitCode: exitCode ?? null,
    signal: signal ?? null,
    finishedAt,
    logRotated,
    ...(failure ? { error: failure } : {}),
  });
  emit({
    type: "exit",
    reason,
    exitCode: exitCode ?? null,
    signal: signal ?? null,
    finishedAt,
    logRotated,
    ...(failure ? { error: failure } : {}),
  });
  // Process exit closes the lifeline atomically.
  process.exit(failure ? 1 : 0);
}

try {
  worker = spawn(spec.shell, ["-c", spec.command], {
    cwd: spec.cwd,
    detached: true,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
} catch (error) {
  finish(null, null, `Could not spawn command: ${String(error)}`);
}

if (worker) {
  worker.once("spawn", () => {
    persist({ workerPid: worker.pid, phase: spec.background ? "background" : "foreground", promoted: Boolean(spec.background) });
    emit({ type: "started", pid: worker.pid, supervisorPid: process.pid, logPath });

    if (spec.timeoutMs) {
      timeoutHandle = setTimeout(() => requestStop("timeout"), spec.timeoutMs);
      timeoutHandle.unref?.();
    }
  });

  worker.stdout?.on("data", appendLog);
  worker.stderr?.on("data", appendLog);
  worker.once("error", (error) => finish(null, null, `Could not run command: ${String(error)}`));

  // `close` normally waits for inherited output descriptors. If the shell exits
  // while a background descendant remains in the group with redirected output,
  // terminate that residual descendant rather than silently orphaning it.
  worker.once("exit", () => {
    if (!finalised && worker?.pid && groupExists(worker.pid)) {
      signalGroup("SIGTERM");
      escalationHandle ??= setTimeout(() => signalGroup("SIGKILL"), stopGraceMs);
      escalationHandle.unref?.();
    }
  });

  worker.once("close", (code, signal) => {
    // Descendants with redirected stdio can outlive the shell without delaying
    // `close`. At this point the command is over, so remove any residual group.
    if (worker?.pid && groupExists(worker.pid)) signalGroup("SIGKILL");
    finish(code, signal);
  });
}
