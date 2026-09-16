import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { DatabaseSync } from "node:sqlite";
import { DirectCmuxTransport, cmuxCommand, type CmuxTransport } from "../../lib/cmux-rpc.js";
import {
  latestWorkflowEventSequence,
  openWorkflowDatabase,
  workflowDatabasePath,
  workflowEventsAfter,
} from "../../lib/workflow-store.mjs";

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
  version: 2;
  workspaceId: string;
  lastSequence: number;
  pending: WorkflowEvent[];
}

const STATE_ENTRY_TYPE = "workflow-events-state";
const STATUS_KEY = "terminal-events";
const MAX_PENDING_EVENTS = 20;
const READ_BATCH_SIZE = 1000;
const MAX_BATCHES_PER_READ = 10;
const PENDING_EVENT_TTL_MS = 24 * 60 * 60 * 1000;

function firstString(value: unknown, maximum = 4096): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || Buffer.byteLength(trimmed, "utf8") > maximum || /\p{Cc}/u.test(trimmed)) return undefined;
  return trimmed;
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

function sameExternalRun(left: WorkflowEvent, right: WorkflowEvent): boolean {
  return left.type === "external-run-status"
    && right.type === "external-run-status"
    && left.data.provider === right.data.provider
    && left.data.runId === right.data.runId;
}

function eventIsFresh(event: WorkflowEvent, now = Date.now()): boolean {
  const timestamp = Date.parse(event.timestamp);
  return Number.isFinite(timestamp) && now - timestamp <= PENDING_EVENT_TTL_MS;
}

function addPending(pending: WorkflowEvent[], event: WorkflowEvent): WorkflowEvent[] {
  const fresh = pending.filter((candidate) => eventIsFresh(candidate));
  if (!eventIsFresh(event) || fresh.some((candidate) => candidate.id === event.id)) return fresh;
  let next = fresh;
  if (event.type === "jj-state-changed") next = next.filter((candidate) => candidate.type !== "jj-state-changed");
  if (event.type.startsWith("pr-")) next = next.filter((candidate) => !samePr(candidate, event));
  if (event.type === "external-run-status") next = next.filter((candidate) => !sameExternalRun(candidate, event));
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
  if (event.type === "external-run-status") {
    const provider = stringData(event, "provider", 64) || "external";
    const runId = stringData(event, "runId", 256) || "unknown";
    const status = stringData(event, "status", 64) || "updated";
    return `${provider} run ${runId} is now ${status}.`;
  }
  return `The sibling terminal recorded a ${event.type} workflow event.`;
}

interface WorkflowEventDependencies {
  cmux?: CmuxTransport | null;
}

export default function workflowEventsExtension(pi: ExtensionAPI, dependencies: WorkflowEventDependencies = {}): void {
  const resolvedWorkspaceId = firstString(process.env.CMUX_WORKSPACE_ID, 128);
  const surfaceId = firstString(process.env.CMUX_SURFACE_ID, 128);
  if (!resolvedWorkspaceId) return;
  const workspaceId: string = resolvedWorkspaceId;
  const cmux = "cmux" in dependencies
    ? dependencies.cmux ?? null
    : process.env.CMUX_SOCKET_PATH && process.env.CMUX_SOCKET_CAPABILITY
      ? new DirectCmuxTransport()
      : null;

  let database: DatabaseSync | undefined;
  let lastSequence = 0;
  let pending: WorkflowEvent[] = [];
  let initialized = false;
  let watchTimer: NodeJS.Timeout | undefined;
  let pendingNativeStatus: string | null | undefined;
  let nativeStatusDrain: Promise<void> | undefined;
  let nativeStatusWarningShown = false;

  function persist(): void {
    const state: PersistedState = { version: 2, workspaceId, lastSequence, pending };
    pi.appendEntry(STATE_ENTRY_TYPE, state);
  }

  function startNativeStatusDrain(): void {
    if (!cmux || nativeStatusDrain) return;
    nativeStatusDrain = (async () => {
      while (pendingNativeStatus !== undefined) {
        const label = pendingNativeStatus;
        pendingNativeStatus = undefined;
        try {
          if (label === null) {
            await cmux.command(cmuxCommand("clear_status", [STATUS_KEY, `--tab=${workspaceId}`]));
          } else {
            await cmux.command(cmuxCommand("set_status", [
              STATUS_KEY,
              label,
              "--color=#FF9F0A",
              "--priority=70",
              `--tab=${workspaceId}`,
            ]));
          }
        } catch (error) {
          if (!nativeStatusWarningShown) {
            nativeStatusWarningShown = true;
            process.emitWarning(`Could not update cmux workflow-event status: ${String(error)}`);
          }
        }
      }
    })().finally(() => {
      nativeStatusDrain = undefined;
      if (pendingNativeStatus !== undefined) startNativeStatusDrain();
    });
  }

  function updateNativeStatus(): void {
    if (!cmux) return;
    pendingNativeStatus = pending.length === 0
      ? null
      : pending.length === 1 ? "1 workflow event" : `${pending.length} workflow events`;
    startNativeStatusDrain();
  }

  function restore(ctx: ExtensionContext): void {
    if (!database) return;
    const entries = ctx.sessionManager.getEntries();
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index] as typeof entries[number] & { customType?: string; data?: unknown };
      if (entry.type !== "custom" || entry.customType !== STATE_ENTRY_TYPE) continue;
      const saved = entry.data as Partial<PersistedState> | undefined;
      if (saved?.version !== 2 || saved.workspaceId !== workspaceId || typeof saved.lastSequence !== "number" || !Number.isSafeInteger(saved.lastSequence)) continue;
      lastSequence = Math.max(0, saved.lastSequence);
      pending = Array.isArray(saved.pending)
        ? saved.pending.filter((event) => eventIsValid(event, workspaceId)).map(boundedEvent).filter((event): event is WorkflowEvent => event !== null).filter((event) => eventIsFresh(event)).slice(-MAX_PENDING_EVENTS)
        : [];
      initialized = true;
      break;
    }
    const latest = latestWorkflowEventSequence(database, workspaceId);
    if (!initialized || lastSequence > latest) {
      lastSequence = latest;
      if (!initialized) pending = [];
      initialized = true;
      persist();
    }
    updateNativeStatus();
  }

  function readAvailable(): void {
    if (!initialized || !database) return;
    let advanced = false;
    let changed = false;
    for (let batch = 0; batch < MAX_BATCHES_PER_READ; batch += 1) {
      const rows = workflowEventsAfter(database, workspaceId, lastSequence, READ_BATCH_SIZE);
      if (!rows.length) break;
      for (const row of rows) {
        lastSequence = row.sequence;
        advanced = true;
        if (!eventIsValid(row.event, workspaceId)) continue;
        const event = boundedEvent(row.event);
        if (!event || event.sourceSurfaceId === surfaceId) continue;
        const next = addPending(pending, event);
        if (next !== pending) {
          pending = next;
          changed = true;
        }
      }
      if (rows.length < READ_BATCH_SIZE) break;
    }
    if (advanced) persist();
    if (changed) updateNativeStatus();
  }

  function tryReadAvailable(): void {
    try {
      readAvailable();
    } catch {
      // A later tick or user turn retries transient SQLite contention.
    }
  }

  function startWatching(): void {
    if (watchTimer) return;
    watchTimer = setInterval(tryReadAvailable, 500);
    watchTimer.unref();
    tryReadAvailable();
  }

  function stopWatching(): void {
    if (watchTimer) clearInterval(watchTimer);
    watchTimer = undefined;
    database?.close();
    database = undefined;
  }

  pi.registerCommand("terminal-events", {
    description: "Show sanitized workflow events pending from sibling cmux terminal surfaces",
    handler: async (_args, ctx) => {
      tryReadAvailable();
      if (!pending.length) {
        ctx.ui.notify("No pending terminal workflow events", "info");
        return;
      }
      ctx.ui.notify(pending.map(formatEvent).join("\n"), "info");
    },
  });

  pi.on("session_start", (_event, ctx) => {
    database = openWorkflowDatabase();
    restore(ctx);
    startWatching();
  });

  pi.on("before_agent_start", (_event, _ctx) => {
    tryReadAvailable();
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

export { addPending, eventIsValid, formatEvent, workflowDatabasePath };
