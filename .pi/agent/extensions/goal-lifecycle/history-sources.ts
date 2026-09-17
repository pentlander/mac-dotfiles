import fs from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HistorySession } from "./history-store.js";

export type HistoryEntry = Record<string, any>;
export interface HistorySource {
  sessionId: string;
  leafId: string | null;
  version: string;
  ids: string[]; // Newest first, restricted to the selected branch.
  get(id: string): Promise<HistoryEntry>;
  close(): Promise<void>;
}
const MAX_FILE_BYTES = 256 * 1024 * 1024;
const MAX_LINE_BYTES = 4 * 1024 * 1024;
export const MAX_ENTRIES = 100_000;
export function checkCancelled(signal?: AbortSignal): void { signal?.throwIfAborted(); }

export async function openPrivateFile(file: string, maximum: number): Promise<FileHandle> {
  const handle = await open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid())) throw new Error("History source must be a regular file owned by this user");
    if (stat.size > maximum) throw new Error("History source exceeds the bounded reader limit");
    return handle;
  } catch (error) { await handle.close(); throw error; }
}
export async function fileVersion(handle: FileHandle): Promise<string> {
  const stat = await handle.stat();
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

/** The live SessionManager already holds the transcript; retain only branch references. */
export function currentHistorySource(ctx: ExtensionContext, anchor?: string | null): HistorySource {
  const branch = ctx.sessionManager.getBranch();
  if (branch.length > MAX_ENTRIES) throw new Error("Current branch exceeds the bounded history entry limit");
  const end = anchor === null ? -1 : anchor === undefined ? branch.length - 1 : branch.findIndex((entry) => entry.id === anchor);
  if (anchor && end < 0) throw new Error("History cursor belongs to a different branch; start a new search");
  const entries = new Map(branch.slice(0, end + 1).map((entry) => [entry.id, entry as HistoryEntry]));
  const ids = [...entries.keys()].reverse();
  return {
    sessionId: ctx.sessionManager.getSessionId(), leafId: ids[0] || null, version: "live",
    ids, async get(id) { const entry = entries.get(id); if (!entry) throw new Error("Entry is not on the selected branch"); return entry; },
    async close() {},
  };
}

/** Index offsets and parent links, not transcript bodies. Never follow arbitrary parentSession paths. */
export async function fileHistorySource(link: HistorySession, signal?: AbortSignal): Promise<HistorySource> {
  const handle = await openPrivateFile(link.file, MAX_FILE_BYTES);
  try {
    const version = await fileVersion(handle);
    const size = (await handle.stat()).size;
    const nodes = new Map<string, { parent: string | null; offset: number; length: number }>();
    let pending = Buffer.alloc(0);
    let offset = 0;
    let last: string | null = null;
    let headerSeen = false;
    for (let position = 0; position < size;) {
      checkCancelled(signal);
      const chunk = Buffer.alloc(Math.min(64 * 1024, size - position));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
      if (!bytesRead) throw new Error("History file changed during indexing");
      position += bytesRead;
      pending = Buffer.concat([pending, chunk.subarray(0, bytesRead)]);
      let start = 0;
      for (let newline = pending.indexOf(10, start); newline >= 0; newline = pending.indexOf(10, start)) {
        checkCancelled(signal);
        const length = newline - start;
        if (length > MAX_LINE_BYTES) throw new Error("History entry exceeds the bounded reader limit");
        let entry: HistoryEntry;
        try { entry = JSON.parse(pending.subarray(start, newline).toString("utf8")); }
        catch { throw new Error("Malformed history JSON; source was not searched"); }
        if (!headerSeen) {
          if (entry?.type !== "session" || entry.id !== link.sessionId || ![2, 3].includes(entry.version)) throw new Error("Unsupported or mismatched history session header");
          headerSeen = true;
        } else {
          if (!entry || typeof entry.id !== "string" || !/^[\w-]{1,128}$/.test(entry.id)
            || !(entry.parentId === null || typeof entry.parentId === "string")) throw new Error("Malformed history entry identity");
          if (nodes.has(entry.id)) throw new Error("Duplicate entry ID inside one history file");
          nodes.set(entry.id, { parent: entry.parentId, offset: offset + start, length });
          if (nodes.size > MAX_ENTRIES) throw new Error("History source exceeds the bounded entry limit");
          last = entry.id;
        }
        start = newline + 1;
      }
      offset += start;
      pending = Buffer.from(pending.subarray(start));
      if (pending.length > MAX_LINE_BYTES) throw new Error("History entry exceeds the bounded reader limit");
    }
    if (pending.length || !headerSeen) throw new Error("History source is incomplete; retry after its writer settles");
    if (await fileVersion(handle) !== version) throw new Error("History file changed during indexing");
    const ids: string[] = [];
    const seen = new Set<string>();
    let id = link.leafId || last;
    while (id) {
      if (seen.has(id)) throw new Error("History parent chain contains a cycle");
      const node = nodes.get(id);
      if (!node) throw new Error("Selected history branch has a missing ancestor");
      ids.push(id); seen.add(id); id = node.parent;
    }
    const allowed = new Set(ids);
    return {
      sessionId: link.sessionId, leafId: ids[0] || null, version, ids,
      async get(id) {
        checkCancelled(signal);
        const node = nodes.get(id);
        if (!node || !allowed.has(id)) throw new Error("Entry is not on the selected branch");
        const buffer = Buffer.alloc(node.length);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, node.offset);
        if (bytesRead !== buffer.length || await fileVersion(handle) !== version) throw new Error("History file changed; start a new lookup");
        try { return JSON.parse(buffer.toString("utf8")); }
        catch { throw new Error("History entry is no longer readable"); }
      },
      async close() { await handle.close(); },
    };
  } catch (error) { await handle.close(); throw error; }
}
