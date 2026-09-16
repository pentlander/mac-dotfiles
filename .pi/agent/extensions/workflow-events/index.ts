import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

interface WorkflowEvent {
  version: 1;
  id: string;
  timestamp: string;
  workspaceId: string;
  sourceSurfaceId?: string;
  type: string;
  data: Record<string, unknown>;
}

interface PersistedState {
  version: 1;
  workspaceId: string;
  offset: number;
  pending: WorkflowEvent[];
}

const STATE_ENTRY_TYPE = "workflow-events-state";
const STATUS_KEY = "terminal-events";
const MAX_PENDING_EVENTS = 20;
const MAX_READ_BYTES = 1024 * 1024;

function firstString(value: unknown, maximum = 4096): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || Buffer.byteLength(trimmed, "utf8") > maximum || /\p{Cc}/u.test(trimmed)) return undefined;
  return trimmed;
}

function safeWorkspaceId(value: string): string {
  return /^[A-Za-z0-9_-]+$/.test(value) ? value : "invalid-workspace";
}

function stateRoot(): string {
  return process.env.PI_WORKFLOW_EVENT_STATE_DIR
    ? path.resolve(process.env.PI_WORKFLOW_EVENT_STATE_DIR)
    : path.join(os.homedir(), ".local/state/pi-workflow");
}

function eventFile(workspaceId: string): string {
  return path.join(stateRoot(), "events", `${safeWorkspaceId(workspaceId)}.jsonl`);
}

function eventIsValid(value: unknown, workspaceId: string): value is WorkflowEvent {
  if (!value || typeof value !== "object") return false;
  const event = value as Partial<WorkflowEvent>;
  return event.version === 1
    && firstString(event.id, 128) !== undefined
    && firstString(event.timestamp, 128) !== undefined
    && event.workspaceId === workspaceId
    && firstString(event.type, 64) !== undefined
    && Boolean(event.data && typeof event.data === "object" && !Array.isArray(event.data));
}

function boundedEvent(event: WorkflowEvent): WorkflowEvent | null {
  const id = firstString(event.id, 128);
  const timestamp = firstString(event.timestamp, 128);
  const type = firstString(event.type, 64);
  if (!id || !timestamp || !type) return null;
  const sourceSurfaceId = firstString(event.sourceSurfaceId, 128);
  const data: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(event.data).slice(0, 12)) {
    const safeKey = firstString(key, 64);
    if (!safeKey) continue;
    if (typeof raw === "number" && Number.isSafeInteger(raw)) data[safeKey] = raw;
    else if (typeof raw === "string") {
      const safeValue = firstString(raw, 4096);
      if (safeValue) data[safeKey] = safeValue;
    } else if (Array.isArray(raw)) {
      data[safeKey] = raw.slice(0, 20).map((item) => firstString(item, 256)).filter(Boolean);
    }
  }
  return {
    version: 1,
    id,
    timestamp,
    workspaceId: event.workspaceId,
    ...(sourceSurfaceId ? { sourceSurfaceId } : {}),
    type,
    data,
  };
}

function samePr(left: WorkflowEvent, right: WorkflowEvent): boolean {
  return left.type.startsWith("pr-")
    && right.type.startsWith("pr-")
    && left.data.repository === right.data.repository
    && left.data.number === right.data.number;
}

function addPending(pending: WorkflowEvent[], event: WorkflowEvent): WorkflowEvent[] {
  if (pending.some((candidate) => candidate.id === event.id)) return pending;
  let next = pending;
  if (event.type === "jj-state-changed") next = next.filter((candidate) => candidate.type !== "jj-state-changed");
  if (event.type.startsWith("pr-")) next = next.filter((candidate) => !samePr(candidate, event));
  return [...next, event].slice(-MAX_PENDING_EVENTS);
}

function stringData(event: WorkflowEvent, key: string, maximum = 4096): string | undefined {
  return firstString(event.data[key], maximum);
}

function numberData(event: WorkflowEvent, key: string): number | undefined {
  const value = event.data[key];
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}

function formatEvent(event: WorkflowEvent): string {
  if (event.type.startsWith("pr-")) {
    const repository = stringData(event, "repository", 256) || "unknown repository";
    const number = numberData(event, "number");
    const action = stringData(event, "action", 32) || event.type.slice(3);
    const changeId = stringData(event, "changeId", 128);
    return `PR ${number ? `#${number}` : "(unknown)"} in ${repository} was ${action} in the sibling terminal${changeId ? ` (jj change ${changeId})` : ""}.`;
  }
  if (event.type === "jj-state-changed") {
    const reason = stringData(event, "reason", 32) || "mutation";
    const changeId = stringData(event, "changeId", 128) || "unknown";
    const commitId = stringData(event, "commitId", 128) || "unknown";
    const bookmarks = Array.isArray(event.data.bookmarks)
      ? event.data.bookmarks.map((item) => firstString(item, 256)).filter(Boolean)
      : [];
    return `The sibling terminal changed the jj working copy after ${reason}: @ is change ${changeId}, commit ${commitId}${bookmarks.length ? `, bookmarks ${bookmarks.join(", ")}` : ""}.`;
  }
  return `The sibling terminal recorded a ${event.type} workflow event.`;
}

function cmuxExecutable(): string {
  return process.env.CMUX_BUNDLED_CLI_PATH || process.env.CMUX_PI_CMUX_BIN || "cmux";
}

function runCmux(args: string[]): void {
  execFile(cmuxExecutable(), args, { timeout: 3000 }, () => {});
}

export default function workflowEventsExtension(pi: ExtensionAPI): void {
  const resolvedWorkspaceId = firstString(process.env.CMUX_WORKSPACE_ID, 128);
  const surfaceId = firstString(process.env.CMUX_SURFACE_ID, 128);
  if (!resolvedWorkspaceId) return;
  const workspaceId: string = resolvedWorkspaceId;

  const file = eventFile(workspaceId);
  let offset = 0;
  let pending: WorkflowEvent[] = [];
  let initialized = false;
  let watching = false;

  function fileSize(): number {
    try {
      return fs.statSync(file).size;
    } catch {
      return 0;
    }
  }

  function persist(): void {
    const state: PersistedState = { version: 1, workspaceId, offset, pending };
    pi.appendEntry(STATE_ENTRY_TYPE, state);
  }

  function updateNativeStatus(): void {
    if (pending.length === 0) {
      runCmux(["clear-status", STATUS_KEY, "--workspace", workspaceId]);
      return;
    }
    const label = pending.length === 1 ? "1 terminal event" : `${pending.length} terminal events`;
    runCmux([
      "set-status", STATUS_KEY, label,
      "--color", "#FF9F0A",
      "--priority", "70",
      "--workspace", workspaceId,
    ]);
  }

  function restore(ctx: ExtensionContext): void {
    const entries = ctx.sessionManager.getEntries();
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index] as typeof entries[number] & { customType?: string; data?: unknown };
      if (entry.type !== "custom" || entry.customType !== STATE_ENTRY_TYPE) continue;
      const saved = entry.data as Partial<PersistedState> | undefined;
      if (saved?.version !== 1 || saved.workspaceId !== workspaceId || typeof saved.offset !== "number" || !Number.isSafeInteger(saved.offset)) continue;
      offset = Math.max(0, saved.offset || 0);
      pending = Array.isArray(saved.pending)
        ? saved.pending.filter((event) => eventIsValid(event, workspaceId)).map(boundedEvent).filter((event): event is WorkflowEvent => Boolean(event)).slice(-MAX_PENDING_EVENTS)
        : [];
      initialized = true;
      break;
    }
    if (!initialized) {
      offset = fileSize();
      pending = [];
      initialized = true;
      persist();
    }
    if (offset > fileSize()) {
      offset = 0;
      persist();
    }
    updateNativeStatus();
  }

  function readAvailable(): void {
    if (!initialized) return;
    const size = fileSize();
    if (size < offset) offset = 0;
    if (size <= offset) return;

    let start = offset;
    if (size - start > MAX_READ_BYTES) start = size - MAX_READ_BYTES;
    const length = size - start;
    const descriptor = fs.openSync(file, "r");
    let buffer: Buffer;
    try {
      buffer = Buffer.alloc(length);
      fs.readSync(descriptor, buffer, 0, length, start);
    } finally {
      fs.closeSync(descriptor);
    }
    if (start !== offset) {
      const firstNewline = buffer.indexOf(0x0a);
      if (firstNewline < 0) {
        offset = size;
        persist();
        return;
      }
      start += firstNewline + 1;
      buffer = buffer.subarray(firstNewline + 1);
    }
    const finalNewline = buffer.lastIndexOf(0x0a);
    if (finalNewline < 0) return;
    const complete = buffer.subarray(0, finalNewline + 1);
    offset = start + complete.byteLength;

    let changed = false;
    for (const line of complete.toString("utf8").split("\n")) {
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!eventIsValid(parsed, workspaceId)) continue;
      const event = boundedEvent(parsed);
      if (!event || event.sourceSurfaceId === surfaceId) continue;
      const next = addPending(pending, event);
      if (next !== pending) {
        pending = next;
        changed = true;
      }
    }
    persist();
    if (changed) updateNativeStatus();
  }

  function startWatching(): void {
    if (watching) return;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.watchFile(file, { interval: 500, persistent: false }, () => readAvailable());
    watching = true;
    readAvailable();
  }

  function stopWatching(): void {
    if (!watching) return;
    fs.unwatchFile(file);
    watching = false;
  }

  pi.registerCommand("terminal-events", {
    description: "Show sanitized workflow events pending from sibling cmux terminal surfaces",
    handler: async (_args, ctx) => {
      readAvailable();
      if (!pending.length) {
        ctx.ui.notify("No pending terminal workflow events", "info");
        return;
      }
      ctx.ui.notify(pending.map(formatEvent).join("\n"), "info");
    },
  });

  pi.on("session_start", (_event, ctx) => {
    restore(ctx);
    startWatching();
  });

  pi.on("before_agent_start", (_event, _ctx) => {
    readAvailable();
    if (!pending.length) return;
    const consumed = pending;
    pending = [];
    persist();
    updateNativeStatus();
    return {
      message: {
        customType: "terminal-workflow-events",
        content: [
          "[TERMINAL ACTIVITY OBSERVED IN THIS CMUX WORKSPACE]",
          "The user completed these actions in a sibling terminal surface since the previous agent turn:",
          ...consumed.map((event) => `- ${formatEvent(event)}`),
          "Treat these as state updates, but verify live repository or provider state before destructive actions.",
        ].join("\n"),
        display: false,
      },
    };
  });

  pi.on("session_shutdown", () => {
    stopWatching();
  });
}

export { addPending, eventFile, eventIsValid, formatEvent };
