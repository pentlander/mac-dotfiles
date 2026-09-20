import type { CmuxTransport } from "../../lib/cmux-rpc.js";
import { mapBounded, request, type Reply } from "./transport.js";

export interface Identity {
  instanceId: string;
  workspaceId: string;
  surfaceId: string;
  sessionId: string;
}
export interface Target { workspaceId: string; surfaceId: string; sessionId: string; label: string }
export const statuses = ["ready", "busy", "jobs", "job-state-unknown", "draft", "dialog", "reloading", "unavailable", "accepted"] as const;
export type Status = typeof statuses[number];
export const uuid = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
const id = (value: unknown): string => { if (!uuid(value)) throw new Error("Invalid cmux identity"); return value.toLowerCase(); };
function rows(value: unknown): Reply[] {
  if (!Array.isArray(value) || value.length > 256 || value.some(row => !row || typeof row !== "object" || Array.isArray(row))) {
    throw new Error("Invalid or oversized cmux inventory");
  }
  return value;
}

export async function listTargets(cmux: CmuxTransport): Promise<Target[]> {
  const targets: Target[] = [];
  const seen = new Set<string>();
  const workspaces = new Set<string>();
  const windows = rows((await cmux.rpc("window.list")).windows);
  if (windows.length > 32) throw new Error("Too many cmux windows");
  for (const window of windows) {
    const window_id = id(window.id);
    for (const workspace of rows((await cmux.rpc("workspace.list", { window_id })).workspaces)) {
      const workspaceId = id(workspace.id);
      if (workspaces.has(workspaceId) || workspaces.size === 256) throw new Error("Ambiguous or oversized workspace inventory");
      workspaces.add(workspaceId);
      for (const surface of rows((await cmux.rpc("surface.list", { window_id, workspace_id: workspaceId })).surfaces)) {
        const binding = surface.resume_binding as Reply | undefined;
        if (surface.type !== "terminal" || binding?.kind !== "pi" || binding.execution_location !== "local") continue;
        const surfaceId = id(surface.id);
        if (seen.has(surfaceId)) throw new Error("Ambiguous cmux surface inventory");
        seen.add(surfaceId);
        const sessionId = id(binding.checkpoint_id);
        if (targets.length === 256) throw new Error("Too many Pi surfaces");
        const ref = (value: unknown, fallback: string) => typeof value === "string" && /^(workspace|surface):\d+$/.test(value) ? value : fallback.slice(0, 8);
        targets.push({ workspaceId, surfaceId, sessionId,
          label: `${ref(workspace.ref, workspaceId)}/${ref(surface.ref, surfaceId)}` });
      }
    }
  }
  return targets;
}

export function isPeer(reply: Reply): reply is Reply & Identity & { status: Status } {
  return reply.version === 1 && typeof reply.instanceId === "string" && /^[a-f0-9]{32}$/.test(reply.instanceId)
    && uuid(reply.workspaceId) && uuid(reply.surfaceId) && uuid(reply.sessionId)
    && statuses.includes(reply.status as Status);
}
export function sameTarget(a: Target | Identity, b: Target | Identity): boolean {
  return a.workspaceId.toLowerCase() === b.workspaceId.toLowerCase()
    && a.surfaceId.toLowerCase() === b.surfaceId.toLowerCase() && a.sessionId.toLowerCase() === b.sessionId.toLowerCase();
}

export async function inspectPeers(files: string[], ask = request) {
  return (await mapBounded(files, async file => {
    try { const peer = await ask(file, { version: 1, action: "status" }); return isPeer(peer) ? { file, peer } : undefined; }
    catch { return undefined; }
  })).filter(item => item !== undefined);
}

export async function reloadTargets(targets: Target[], peers: Awaited<ReturnType<typeof inspectPeers>>,
  own: Identity, statusOnly: boolean, ask = request): Promise<{ target: Target; status: Status | "ambiguous" | "unconfirmed" }[]> {
  return mapBounded(targets.filter(target => !sameTarget(target, own)), async target => {
    const matches = peers.filter(item => sameTarget(item.peer, target));
    if (matches.length !== 1) return { target, status: matches.length ? "ambiguous" : "unavailable" };
    const { file, peer } = matches[0]!;
    if (statusOnly || peer.status !== "ready") return { target, status: peer.status };
    try {
      const reply = await ask(file, { version: 1, action: "reload", instanceId: peer.instanceId,
        workspaceId: peer.workspaceId, surfaceId: peer.surfaceId, sessionId: peer.sessionId });
      if (!isPeer(reply) || !sameTarget(reply, peer) || reply.instanceId !== peer.instanceId) throw new Error("Receiver changed");
      return { target, status: reply.status };
    } catch { return { target, status: "unconfirmed" }; }
  });
}
