import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { goalHistorySessions } from "./history-store.js";
import { boundedText, containsSerializedReasoning, digest, HISTORY_NOTICE, redactHistory } from "./history-privacy.js";
import { checkCancelled, currentHistorySource, fileHistorySource, fileVersion, MAX_ENTRIES, openPrivateFile, type HistoryEntry, type HistorySource } from "./history-sources.js";

export interface HistoryParams {
  action?: "sources" | "search" | "read";
  scope?: "branch" | "goal";
  query?: string; ref?: string; cursor?: string; maxResults?: number; maxBytes?: number;
}
interface Part { ref: string; entryId: string; kind: string; text: string; logRefs?: string[]; }
interface Anchor { sessionId: string; leafId: string | null; version: string; }
interface Cursor { v: 1; request: string; anchors: Anchor[]; skip: number; version?: string; }
const MAX_TEXT_BYTES = 512 * 1024;
const MAX_LOG_BYTES = 16 * 1024 * 1024;
const MAX_SCANNED = 5000;
const MAX_REPLY_BYTES = 32 * 1024;
const REF = /^(session|log):([\w-]{1,128}):([\w-]{1,128}):(body|tail\d+|current|previous):([a-f0-9]{24})(?::([a-f0-9]{24}))?$/;

function readCursor(encoded: string | undefined, request: string): Cursor | undefined {
  if (!encoded) return;
  if (encoded.length > 12_000) throw new Error("Invalid history cursor");
  let value: Cursor;
  try { value = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")); }
  catch { throw new Error("Invalid history cursor"); }
  if (!value || value.v !== 1 || value.request !== request || !Number.isSafeInteger(value.skip) || value.skip < 0
    || value.skip > MAX_LOG_BYTES * 2 || !Array.isArray(value.anchors) || value.anchors.length > 16
    || value.anchors.some((anchor) => !anchor || typeof anchor.sessionId !== "string" || typeof anchor.version !== "string"
      || !(anchor.leafId === null || typeof anchor.leafId === "string"))) throw new Error("History cursor does not match this lookup");
  return value;
}
function cursorFor(request: string, anchors: Anchor[], skip: number, version?: string): string {
  return Buffer.from(JSON.stringify({ v: 1, request, anchors, skip, ...(version ? { version } : {}) })).toString("base64url");
}
function visibleMessage(message: HistoryEntry): { kind: string; text: string } | undefined {
  if (["history_lookup", "goal_finding"].includes(message.toolName) || message.excludeFromContext) return;
  if (!["user", "assistant", "toolResult", "bashExecution"].includes(message.role)) return;
  let text: string;
  if (message.role === "bashExecution") text = typeof message.output === "string" ? message.output : "";
  else if (typeof message.content === "string") text = message.content;
  else text = Array.isArray(message.content) ? message.content.filter((part: HistoryEntry) => part?.type === "text" && typeof part.text === "string").map((part: HistoryEntry) => part.text).join("\n") : "";
  if (!text) return;
  if (Buffer.byteLength(text) > MAX_TEXT_BYTES) throw new Error("Visible history entry exceeds the 512 KiB recovery limit");
  // Raw transcript reads can nest reasoning-bearing JSON inside otherwise ordinary tool text.
  if (message.role === "toolResult" && containsSerializedReasoning(text)) {
    text = "[OMITTED: tool output contains serialized private-reasoning fields]";
  }
  return { kind: message.role, text: redactHistory(text) };
}
function logIdentity(sessionId: string, entry: HistoryEntry, logRoot: string): { file: string; ownerSession: string; key: string } | undefined {
  const message = entry.message;
  if (entry.type !== "message" || message?.role !== "toolResult" || !["bash", "bg_logs", "bg_watch", "bg_status"].includes(message.toolName)) return;
  const details = message.details;
  if (typeof details?.jobId !== "string" || !/^[\w-]{1,128}$/.test(details.jobId)) return;
  if (typeof details.logPath !== "string") return;
  const segments = path.relative(logRoot, details.logPath).split(path.sep);
  const ownerSession = segments[0];
  if (segments.length !== 3 || !ownerSession || !/^[\w-]{1,128}$/.test(ownerSession)
    || segments[1] !== details.jobId || segments[2] !== "output.log") return;
  const file = path.join(logRoot, ownerSession, details.jobId, "output.log");
  if (details.logPath !== file) return;
  // A copied branch can retain a tool result pointing to its parent's supervised job.
  return { file, ownerSession, key: digest(`${sessionId}/${entry.id}/${ownerSession}/${details.jobId}`) };
}
function* parts(sessionId: string, entry: HistoryEntry, logRoot: string): Generator<Part> {
  const candidates: [string, { kind: string; text: string } | undefined][] = [];
  if (entry.type === "message") candidates.push(["body", visibleMessage(entry.message || {})]);
  if (["compaction", "branch_summary"].includes(entry.type) && typeof entry.summary === "string") {
    if (Buffer.byteLength(entry.summary) > MAX_TEXT_BYTES) throw new Error("History summary exceeds the recovery limit");
    candidates.push(["body", { kind: entry.type, text: redactHistory(entry.summary) }]);
  }
  for (const [slot, part] of candidates) {
    if (!part) continue;
    const log = logIdentity(sessionId, entry, logRoot);
    yield { ...part, entryId: entry.id, ref: `session:${sessionId}:${entry.id}:${slot}:${digest(`${part.kind}\0${part.text}`)}`,
      ...(log ? { logRefs: [`log:${sessionId}:${entry.id}:current:${log.key}`, `log:${sessionId}:${entry.id}:previous:${log.key}`] } : {}) };
  }
  if (entry.type === "compaction" && Array.isArray(entry.retainedTail)) {
    if (entry.retainedTail.length > 2000) throw new Error("Retained history tail exceeds the recovery limit");
    for (let index = 0; index < entry.retainedTail.length; index++) {
      const part = visibleMessage(entry.retainedTail[index] || {});
      if (part) yield { ...part, entryId: `${entry.id}/tail${index}`, ref: `session:${sessionId}:${entry.id}:tail${index}:${digest(`${part.kind}\0${part.text}`)}` };
    }
  }
}

function page(text: string, offset: number, maxBytes: number): { text: string; next: number | undefined } {
  if (offset > text.length) throw new Error("History cursor offset is outside the source");
  const result = boundedText(text.slice(offset), maxBytes);
  const end = offset + result.length;
  return { text: result, next: end < text.length ? end : undefined };
}
function literalIndex(text: string, query: string, from = 0): number {
  const expression = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
  const match = expression.exec(text.slice(from));
  return match ? from + match.index : -1;
}
function excerpt(text: string, query: string, maximum: number): string {
  const found = literalIndex(text, query);
  let start = Math.max(0, found - 120);
  if (start && /[\uDC00-\uDFFF]/.test(text[start]!)) start--;
  const prefix = start ? "…" : "";
  return `${prefix}${boundedText(text.slice(start), maximum - Buffer.byteLength(prefix))}`;
}

/** Local evidence only. No query/excerpt telemetry, network calls, or transcript cache. */
export async function lookupHistory(ctx: ExtensionContext, goalId: string | undefined, params: HistoryParams, signal?: AbortSignal,
  logRoot = path.join(os.homedir(), ".cache", "pi-supervised-bash")) {
  checkCancelled(signal);
  const action = params.action || "search";
  const scope = params.scope || "branch";
  if (!["sources", "search", "read"].includes(action) || !["branch", "goal"].includes(scope)) throw new Error("Invalid history operation or scope");
  const limit = params.maxResults ?? 5;
  const maxBytes = params.maxBytes ?? 1600;
  if (!Number.isInteger(limit) || limit < 1 || limit > 8 || !Number.isInteger(maxBytes) || maxBytes < 256 || maxBytes > 4096) throw new Error("History bounds: 1–8 results and 256–4096 bytes per excerpt/page");
  const query = (params.query || "").trim();
  if (action === "search" && (!query || Buffer.byteLength(query) > 512)) throw new Error("Search requires a literal query of 1–512 bytes");
  const match = params.ref ? REF.exec(params.ref) : undefined;
  if ((action === "read" && !match) || (params.ref && !match) || (match?.[1] === "session" && match[6])) throw new Error("Use a source reference returned by history_lookup");
  const request = digest(JSON.stringify({ action, scope, query, ref: params.ref || null }));
  const cursor = readCursor(params.cursor, request);
  const sources: HistorySource[] = [];
  const warnings: string[] = [];
  const issue = (text: string) => { if (warnings.length < 16 && !warnings.includes(text)) warnings.push(text); };
  const currentId = ctx.sessionManager.getSessionId();
  if (scope === "goal" && !goalId) throw new Error("Goal-wide lookup requires an attached goal");
  const links = scope === "goal" ? goalHistorySessions(goalId!) : [];
  const allowed = new Set([currentId, ...links.map((link) => link.sessionId)]);
  if (match && !allowed.has(match[2]!)) throw new Error("Source is outside this lookup scope; goal scope only includes explicitly linked sessions");
  try {
    const currentAnchor = cursor?.anchors.find((anchor) => anchor.sessionId === currentId);
    if (cursor && !currentAnchor) throw new Error("History cursor belongs to a different session");
    sources.push(currentHistorySource(ctx, currentAnchor?.leafId));
    for (const link of links.filter((candidate) => candidate.sessionId !== currentId && (!match || match[2] === candidate.sessionId))) {
      try { sources.push(await fileHistorySource(link, signal)); }
      catch (error) {
        checkCancelled(signal);
        if (match?.[2] === link.sessionId || cursor?.anchors.some((anchor) => anchor.sessionId === link.sessionId)) {
          throw new Error(`History source ${link.sessionId} is missing, changed, or unreadable; start a new search after resolving it`);
        }
        issue(`Session ${link.sessionId}: missing, changed, oversized, or unreadable; not searched`);
      }
    }
    if (sources.reduce((count, source) => count + source.ids.length, 0) > MAX_ENTRIES) throw new Error("Combined history scope exceeds 100,000 entries; narrow the lookup");
    const anchors = sources.map(({ sessionId, leafId, version }) => ({ sessionId, leafId, version }));
    if (cursor && JSON.stringify(cursor.anchors) !== JSON.stringify(anchors)) throw new Error("History sources or branches changed; start a new lookup");
    if (action === "sources") return { notice: HISTORY_NOTICE, scope, sources: anchors, warnings };
    const hits: { ref: string; kind: string; text: string; logRefs?: string[] }[] = [];
    if (match) {
      const source = sources.find((candidate) => candidate.sessionId === match[2]);
      if (!source || !source.ids.includes(match[3]!)) throw new Error("Source entry is missing or outside the selected branch");
      const entry = await source.get(match[3]!);
      let text: string;
      let version: string | undefined;
      let snapshotRef: string | undefined;
      let kind: string;
      let logRefs: string[] | undefined;
      if (match[1] === "log") {
        const log = logIdentity(source.sessionId, entry, logRoot);
        if (!log || log.key !== match[5] || !["current", "previous"].includes(match[4]!)) throw new Error("Log is not owned by this source entry");
        const file = log.file + (match[4] === "previous" ? ".1" : "");
        try {
          const base = await fs.promises.realpath(logRoot);
          const directory = await fs.promises.realpath(path.dirname(file));
          if (directory !== path.join(base, log.ownerSession, path.basename(path.dirname(file)))) throw new Error("Log path escapes its owned directory");
          const handle = await openPrivateFile(file, MAX_LOG_BYTES);
          try {
            version = await fileVersion(handle);
            if ((cursor?.version && cursor.version !== version) || (match[6] && match[6] !== digest(version))) throw new Error("Rolling log snapshot changed");
            const raw = await handle.readFile("utf8");
            text = containsSerializedReasoning(raw)
              ? "[OMITTED: log contains serialized private-reasoning fields]" : redactHistory(raw);
            if (await fileVersion(handle) !== version) throw new Error("Rolling log changed during reading");
            snapshotRef = `log:${source.sessionId}:${entry.id}:${match[4]}:${log.key}:${digest(version)}`;
          } finally { await handle.close(); }
        } catch { checkCancelled(signal); throw new Error("Log source is missing, expired, changed, or unsafe; refresh from its session entry"); }
        kind = "rolling_log";
      } else {
        let part: Part | undefined;
        for (const candidate of parts(source.sessionId, entry, logRoot)) {
          if (candidate.ref === params.ref) { part = candidate; break; }
        }
        if (!part) throw new Error("Source content changed, is private, or is no longer available");
        ({ text, kind, logRefs } = part);
      }
      checkCancelled(signal);
      if (action === "search") {
        const index = literalIndex(text, query, cursor?.skip || 0);
        if (index >= 0) hits.push({ ref: snapshotRef || params.ref!, kind, text: excerpt(text.slice(Math.max(0, index - 120)), query, maxBytes), ...(logRefs ? { logRefs } : {}) });
        return { notice: HISTORY_NOTICE, scope, hits, warnings, ...(index >= 0 && index + query.length < text.length ? { nextCursor: cursorFor(request, anchors, index + query.length, version) } : {}) };
      }
      const result = page(text, cursor?.skip || 0, maxBytes);
      return { notice: HISTORY_NOTICE, scope, ref: params.ref, ...(snapshotRef ? { snapshotRef } : {}), kind, text: result.text, ...(logRefs ? { logRefs } : {}), warnings,
        ...(result.next !== undefined ? { nextCursor: cursorFor(request, anchors, result.next, version) } : {}) };
    }
    const seen = new Set<string>();
    let visited = 0;
    let scanned = 0;
    for (const source of sources) {
      for (const id of source.ids) {
        checkCancelled(signal);
        if (++scanned % 128 === 0) await setImmediate(undefined, { signal });
        const entry = await source.get(id);
        try {
          for (const part of parts(source.sessionId, entry, logRoot)) {
            const identity = `${part.entryId}:${digest(`${part.kind}\0${part.text}`)}`;
            if (seen.has(identity)) continue;
            seen.add(identity);
            if (visited++ < (cursor?.skip || 0)) continue;
            if (literalIndex(part.text, query) >= 0) {
              hits.push({ ref: part.ref, kind: part.kind, text: excerpt(part.text, query, Math.min(maxBytes, 1600)), ...(part.logRefs ? { logRefs: part.logRefs } : {}) });
            }
            if (hits.length >= limit || visited - (cursor?.skip || 0) >= MAX_SCANNED) {
              return { notice: HISTORY_NOTICE, scope, hits, warnings, nextCursor: cursorFor(request, anchors, visited) };
            }
          }
        } catch (error) {
          checkCancelled(signal);
          if (error instanceof Error && /exceeds.*limit/.test(error.message)) issue(`Entry ${source.sessionId}/${id} exceeds recovery bounds; not fully searched`);
          else throw error;
        }
      }
    }
    return { notice: HISTORY_NOTICE, scope, hits, warnings };
  } finally { await Promise.all(sources.map((source) => source.close())); }
}

export function historyToolResult(value: unknown) {
  const text = JSON.stringify(value, null, 2);
  if (Buffer.byteLength(text) > MAX_REPLY_BYTES) throw new Error("History response exceeds 32 KiB; use narrower scope or smaller pages");
  return { content: [{ type: "text" as const, text }], details: {} };
}
