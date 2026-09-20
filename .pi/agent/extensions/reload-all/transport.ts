import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { createHash } from "node:crypto";

const LIMIT = 4096;
const TIMEOUT = 2000;
const SOCKET_NAME = /^[a-f0-9]{32}\.sock$/;
export type Reply = Record<string, unknown>;
export type Respond = (reply: Reply) => Promise<boolean>;

export function receiverDirectory(agentDir: string, cmuxSocket: string): string {
  const scope = createHash("sha256").update(fs.realpathSync(agentDir)).update("\0")
    .update(fs.realpathSync(cmuxSocket)).digest("hex").slice(0, 16);
  return `/tmp/pi-reload-${process.getuid!()}-${scope}`;
}

export function ensurePrivateDirectory(directory: string): void {
  try { fs.mkdirSync(directory, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const info = fs.lstatSync(directory);
  if (!info.isDirectory() || info.uid !== process.getuid!() || (info.mode & 0o077) !== 0) {
    throw new Error("Reload receiver directory must be owned by this user and private");
  }
}

export function receiverPaths(directory: string): string[] {
  ensurePrivateDirectory(directory);
  const result: string[] = [];
  // Bound enumeration too, not just the number of successful connections.
  const dir = fs.opendirSync(directory);
  try {
    let count = 0;
    for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
      if (++count > 512) throw new Error("Too many reload receiver entries");
      if (!SOCKET_NAME.test(entry.name) || !entry.isSocket()) continue;
      const file = path.join(directory, entry.name);
      try {
        const info = fs.lstatSync(file);
        if (info.isSocket() && info.uid === process.getuid!() && (info.mode & 0o077) === 0) result.push(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  } finally { dir.closeSync(); }
  return result;
}

export async function listen(directory: string, instanceId: string,
  receive: (request: Reply, respond: Respond) => void): Promise<{ close(): void }> {
  ensurePrivateDirectory(directory);
  if (!/^[a-f0-9]{32}$/.test(instanceId)) throw new Error("Invalid reload instance ID");
  const file = path.join(directory, `${instanceId}.sock`);
  if (Buffer.byteLength(file) > 100) throw new Error("Reload socket path is too long");
  const clients = new Set<net.Socket>();
  const server = net.createServer(socket => {
    clients.add(socket);
    let chunks: Buffer[] = [];
    let bytes = 0;
    let received = false;
    let responded = false;
    const timer = setTimeout(() => socket.destroy(), TIMEOUT);
    socket.on("error", () => {});
    socket.once("close", () => { clearTimeout(timer); clients.delete(socket); });
    const respond: Respond = reply => new Promise(resolve => {
      if (responded || socket.destroyed) { resolve(false); return; }
      responded = true;
      const line = JSON.stringify(reply) + "\n";
      if (Buffer.byteLength(line) > LIMIT) { socket.destroy(); resolve(false); return; }
      const closed = () => resolve(false);
      socket.once("close", closed);
      socket.end(line, () => { socket.removeListener("close", closed); resolve(true); });
    });
    socket.on("data", (chunk: Buffer) => {
      if (received) { socket.destroy(); return; }
      bytes += chunk.length;
      if (bytes > LIMIT) { socket.destroy(); return; }
      chunks.push(chunk);
      if (!chunk.includes(10)) return;
      received = true;
      const line = Buffer.concat(chunks).toString("utf8"); chunks = [];
      try {
        if (line.indexOf("\n") !== line.length - 1) throw new Error("Invalid frame");
        const request: unknown = JSON.parse(line);
        if (!request || typeof request !== "object" || Array.isArray(request)) throw new Error("Invalid request");
        receive(request as Reply, respond);
      } catch { void respond({ status: "invalid" }); }
    });
  });
  server.maxConnections = 16;
  server.on("error", () => {});
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(file, () => { server.removeListener("error", reject); resolve(); });
  });
  try { fs.chmodSync(file, 0o600); }
  catch (error) { server.close(); throw error; }
  server.unref();
  return { close() { for (const socket of clients) socket.destroy(); server.close(); } };
}

export function request(file: string, payload: Reply, timeout = TIMEOUT): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(file);
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const timer = setTimeout(() => finish(), timeout);
    function finish(reply?: Reply): void {
      if (settled) return;
      settled = true; clearTimeout(timer); socket.destroy();
      if (reply) resolve(reply); else reject(new Error("Reload receiver did not confirm the request"));
    }
    socket.once("connect", () => socket.write(JSON.stringify(payload) + "\n"));
    socket.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > LIMIT) { finish(); return; }
      chunks.push(chunk);
      if (!chunk.includes(10)) return;
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        if (text.indexOf("\n") !== text.length - 1) throw new Error("Invalid frame");
        const reply: unknown = JSON.parse(text);
        if (!reply || typeof reply !== "object" || Array.isArray(reply)) throw new Error("Invalid reply");
        finish(reply as Reply);
      } catch { finish(); }
    });
    socket.once("error", () => finish()); socket.once("end", () => finish());
  });
}

export async function mapBounded<T, R>(items: T[], operation: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(8, items.length) }, async () => {
    while (next < items.length) { const index = next++; results[index] = await operation(items[index]!); }
  }));
  return results;
}
