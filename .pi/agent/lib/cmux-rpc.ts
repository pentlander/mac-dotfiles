import fs from "node:fs";
import net from "node:net";
import { randomUUID } from "node:crypto";

const CAPABILITY_PREFIX = "_cmux_capability_v1";
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;

export interface CmuxWorkspaceResult {
  workspaceId: string;
  surfaceId?: string;
}

export interface CmuxTransport {
  rpc(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  command(command: string): Promise<string>;
}

function requiredEnvironment(name: "CMUX_SOCKET_PATH" | "CMUX_SOCKET_CAPABILITY"): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required for direct cmux socket control`);
  if (name === "CMUX_SOCKET_CAPABILITY" && /\s/.test(value)) {
    throw new Error("CMUX_SOCKET_CAPABILITY is malformed");
  }
  return value;
}

function boundedMessage(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const normalized = value.trim().replace(/[\r\n]+/g, " ");
  return normalized ? normalized.slice(0, 500) : fallback;
}

function sendLine(command: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<string> {
  if (!command || /[\r\n]/.test(command)) throw new Error("cmux socket commands must be one non-empty line");
  const socketPath = requiredEnvironment("CMUX_SOCKET_PATH");
  const capability = requiredEnvironment("CMUX_SOCKET_CAPABILITY");
  let socketMetadata: fs.Stats;
  try {
    socketMetadata = fs.statSync(socketPath);
  } catch (error) {
    throw new Error(`cmux socket is unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!socketMetadata.isSocket()) throw new Error("CMUX_SOCKET_PATH is not a Unix socket");
  if (typeof process.getuid === "function" && socketMetadata.uid !== process.getuid()) {
    throw new Error("Refusing to connect to a cmux socket owned by another user");
  }
  const payload = `${CAPABILITY_PREFIX} ${capability} ${command}\n`;

  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    const chunks: Buffer[] = [];
    let byteCount = 0;
    let settled = false;
    const timer = setTimeout(() => finish(new Error(`cmux socket request timed out after ${timeoutMs}ms`)), timeoutMs);

    function finish(error?: Error, response?: string): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(response || "");
    }

    socket.once("connect", () => socket.write(payload));
    socket.on("data", (chunk: Buffer) => {
      byteCount += chunk.length;
      if (byteCount > MAX_RESPONSE_BYTES) {
        finish(new Error("cmux socket response exceeded 1 MiB"));
        return;
      }
      chunks.push(chunk);
      const response = Buffer.concat(chunks).toString("utf8");
      const newline = response.indexOf("\n");
      if (newline >= 0) finish(undefined, response.slice(0, newline));
    });
    socket.once("end", () => {
      if (!settled) finish(new Error("cmux socket closed before a complete response"));
    });
    socket.once("error", (error) => finish(new Error(`cmux socket error: ${error.message}`)));
  });
}

export class DirectCmuxTransport implements CmuxTransport {
  async rpc(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (!method || /[\r\n]/.test(method)) throw new Error("Invalid cmux RPC method");
    const id = randomUUID();
    const raw = await sendLine(JSON.stringify({ id, method, params }));
    if (raw.startsWith("ERROR:")) throw new Error(boundedMessage(raw.slice(6), "cmux rejected the RPC request"));

    let response: unknown;
    try {
      response = JSON.parse(raw);
    } catch {
      throw new Error(`Invalid cmux RPC response: ${boundedMessage(raw, "empty response")}`);
    }
    if (!response || typeof response !== "object" || Array.isArray(response)) {
      throw new Error("Invalid cmux RPC response object");
    }
    const envelope = response as Record<string, unknown>;
    if (typeof envelope.id === "string" && envelope.id !== id) throw new Error("Mismatched cmux RPC response ID");
    if (envelope.ok === true) {
      const result = envelope.result;
      if (result === undefined || result === null) return {};
      if (typeof result !== "object" || Array.isArray(result)) throw new Error("Invalid cmux RPC result");
      return result as Record<string, unknown>;
    }
    const error = envelope.error;
    if (error && typeof error === "object" && !Array.isArray(error)) {
      const detail = error as Record<string, unknown>;
      const code = boundedMessage(detail.code, "cmux_error");
      const message = boundedMessage(detail.message, "cmux RPC request failed");
      throw new Error(`${code}: ${message}`);
    }
    throw new Error("cmux RPC request failed");
  }

  async command(command: string): Promise<string> {
    const response = await sendLine(command);
    if (response.startsWith("ERROR:")) throw new Error(boundedMessage(response.slice(6), "cmux command failed"));
    return response;
  }
}

export function shellQuoteCmuxArgument(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export function cmuxCommand(name: string, args: string[]): string {
  return [name, ...args].map(shellQuoteCmuxArgument).join(" ");
}

export function workspaceResult(result: Record<string, unknown>): CmuxWorkspaceResult {
  const workspaceId = typeof result.workspace_id === "string" ? result.workspace_id.trim() : "";
  const surfaceId = typeof result.surface_id === "string" ? result.surface_id.trim() : "";
  if (!workspaceId) throw new Error("workspace.create did not return workspace_id");
  return { workspaceId, ...(surfaceId ? { surfaceId } : {}) };
}
