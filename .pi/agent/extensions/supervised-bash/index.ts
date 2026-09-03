import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

const EXTENSION_ID = "supervised-bash";
const CACHE_DIR = join(homedir(), ".cache", "pi-supervised-bash");
const SUPERVISOR_PATH = join(dirname(fileURLToPath(import.meta.url)), "supervisor.mjs");
const DEFAULT_PROMOTION_SECONDS = positiveNumber(process.env.PI_BASH_PROMOTE_SECONDS, 30);
const LOG_SEGMENT_BYTES = positiveNumber(process.env.PI_BASH_LOG_SEGMENT_BYTES, 5 * 1024 * 1024);
const STOP_GRACE_MS = positiveNumber(process.env.PI_BASH_STOP_GRACE_MS, 5_000);
const MAX_TIMEOUT_SECONDS = 2_147_483_647 / 1000;
const MAX_COMPLETED_JOBS = 100;
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const BashParams = Type.Object({
  command: Type.String({ description: "Bash command to execute" }),
  timeout: Type.Optional(Type.Number({ description: "Stop the command after this many seconds" })),
  background: Type.Optional(
    Type.Boolean({ description: "Start as a supervised background job immediately" }),
  ),
  promoteAfter: Type.Optional(
    Type.Number({
      description: "Promote to the background after this many seconds; 0 disables automatic promotion",
    }),
  ),
  name: Type.Optional(Type.String({ description: "Short name for the job" })),
});

const JobIdParams = Type.Object({
  id: Type.Optional(Type.String({ description: "Job id; omit to list every job" })),
});

const JobLogsParams = Type.Object({
  id: Type.String({ description: "Job id" }),
  lines: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000, description: "Number of trailing lines" })),
});

const JobStopParams = Type.Object({
  id: Type.String({ description: "Job id" }),
  reason: Type.Optional(Type.String({ description: "Why the job is being stopped" })),
});

type PromotionReason = "requested" | "threshold" | "shortcut";
type JobPhase = "starting" | "foreground" | "background" | "stopping" | "exited";

interface ExitEvent {
  type: "exit";
  reason: string;
  exitCode: number | null;
  signal: string | null;
  finishedAt: string;
  logRotated?: boolean;
  error?: string;
}

interface JobDetails {
  jobId?: string;
  name?: string;
  pid?: number;
  phase?: JobPhase;
  promoted?: boolean;
  promotionReason?: PromotionReason;
  logPath?: string;
  truncation?: {
    truncated: boolean;
    totalLines: number;
    outputLines: number;
    totalBytes: number;
    outputBytes: number;
  };
}

class TailBuffer {
  private readonly decoder = new StringDecoder("utf8");
  private text = "";
  private ended = false;
  totalBytes = 0;
  totalLines = 0;
  truncated = false;

  append(data: Buffer): void {
    this.totalBytes += data.length;
    const decoded = this.decoder.write(data);
    this.totalLines += countNewlines(decoded);
    this.text += decoded;
    this.trim();
  }

  finish(): void {
    if (this.ended) return;
    this.ended = true;
    const remainder = this.decoder.end();
    this.totalLines += countNewlines(remainder);
    this.text += remainder;
    this.trim();
  }

  snapshot(): string {
    return this.text;
  }

  details() {
    const outputBytes = Buffer.byteLength(this.text);
    const outputLines = this.text.length === 0 ? 0 : this.text.split("\n").length;
    return {
      truncated: this.truncated,
      totalLines: Math.max(this.totalLines + (this.totalBytes > 0 ? 1 : 0), outputLines),
      outputLines,
      totalBytes: this.totalBytes,
      outputBytes,
    };
  }

  private trim(): void {
    let lines = this.text.split("\n");
    if (lines.length > DEFAULT_MAX_LINES) {
      lines = lines.slice(-DEFAULT_MAX_LINES);
      this.text = lines.join("\n");
      this.truncated = true;
    }

    const bytes = Buffer.from(this.text);
    if (bytes.length > DEFAULT_MAX_BYTES) {
      this.text = bytes.subarray(bytes.length - DEFAULT_MAX_BYTES).toString("utf8").replace(/^\uFFFD/, "");
      this.truncated = true;
    }
  }
}

interface Job {
  id: string;
  name: string;
  command: string;
  cwd: string;
  sessionId: string;
  startedAt: number;
  phase: JobPhase;
  promoted: boolean;
  promotionReason?: PromotionReason;
  pid?: number;
  supervisorPid?: number;
  logPath: string;
  oldLogPath: string;
  host: ChildProcess;
  control: Writable;
  output: TailBuffer;
  diagnostics: TailBuffer;
  done: Promise<ExitEvent>;
  resolveDone: (event: ExitEvent) => void;
  started: Promise<void>;
  resolveStarted: () => void;
  rejectStarted: (error: Error) => void;
  promotion: Promise<PromotionReason>;
  resolvePromotion: (reason: PromotionReason) => void;
  emitUpdate?: () => void;
  settled: boolean;
}

function positiveNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function countNewlines(value: string): number {
  let count = 0;
  for (const character of value) if (character === "\n") count += 1;
  return count;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeJobId(): string {
  return `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
}

function sanitiseName(value: string | undefined, command: string): string {
  const candidate = value?.trim() || basename(command.trim().split(/\s+/)[0] || "command");
  return candidate.replace(/[^a-zA-Z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "command";
}

function validateSeconds(value: number | undefined, label: string, allowZero = false): void {
  if (value === undefined) return;
  if (!Number.isFinite(value) || (allowZero ? value < 0 : value <= 0)) {
    throw new Error(`${label} must be ${allowZero ? "zero or " : ""}a positive finite number`);
  }
  if (value > MAX_TIMEOUT_SECONDS) throw new Error(`${label} is too large`);
}

function tailLines(text: string, count: number): string {
  const lines = text.split("\n");
  return lines.slice(-count).join("\n");
}

function formatDuration(milliseconds: number): string {
  if (milliseconds < 60_000) return `${(milliseconds / 1000).toFixed(1)}s`;
  return `${Math.floor(milliseconds / 60_000)}m ${Math.floor((milliseconds % 60_000) / 1000)}s`;
}

function isProcessGroupAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function signalProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

function readJobLog(job: Job): string {
  const pieces: string[] = [];
  if (existsSync(job.oldLogPath)) pieces.push(readFileSync(job.oldLogPath, "utf8"));
  if (existsSync(job.logPath)) pieces.push(readFileSync(job.logPath, "utf8"));
  return pieces.join("");
}

function sweepExpiredCache(now = Date.now()): void {
  if (!existsSync(CACHE_DIR)) return;
  for (const sessionName of readdirSync(CACHE_DIR)) {
    const sessionDir = join(CACHE_DIR, sessionName);
    let sessionEntries: string[];
    try {
      if (!statSync(sessionDir).isDirectory()) continue;
      sessionEntries = readdirSync(sessionDir);
    } catch {
      continue;
    }
    for (const jobName of sessionEntries) {
      const jobDir = join(sessionDir, jobName);
      try {
        const state = JSON.parse(readFileSync(join(jobDir, "state.json"), "utf8")) as {
          phase?: string;
          finishedAt?: string;
        };
        const finishedAt = state.finishedAt ? Date.parse(state.finishedAt) : Number.NaN;
        if (state.phase === "exited" && Number.isFinite(finishedAt) && now - finishedAt > CACHE_TTL_MS) {
          rmSync(jobDir, { recursive: true, force: true });
        }
      } catch {}
    }
    try {
      if (readdirSync(sessionDir).length === 0) rmSync(sessionDir, { recursive: true, force: true });
    } catch {}
  }
}

class JobManager {
  readonly jobs = new Map<string, Job>();
  private context?: ExtensionContext;
  private shuttingDown = false;

  setContext(ctx: ExtensionContext): void {
    this.context = ctx;
    this.refreshStatus();
  }

  running(): Job[] {
    return [...this.jobs.values()].filter((job) => job.phase !== "exited");
  }

  foreground(): Job[] {
    return this.running().filter((job) => !job.promoted && job.phase === "foreground");
  }

  find(id: string): Job | undefined {
    if (this.jobs.has(id)) return this.jobs.get(id);
    const matches = [...this.jobs.values()].filter((job) => job.id.startsWith(id) || job.name === id);
    return matches.length === 1 ? matches[0] : undefined;
  }

  async start(params: {
    command: string;
    cwd: string;
    sessionId: string;
    timeout?: number;
    background: boolean;
    name?: string;
    env: NodeJS.ProcessEnv;
    signal?: AbortSignal;
  }): Promise<Job> {
    if (this.shuttingDown) throw new Error("The session is shutting down");

    const id = makeJobId();
    const name = sanitiseName(params.name, params.command);
    const jobDir = join(CACHE_DIR, params.sessionId, id);
    mkdirSync(jobDir, { recursive: true, mode: 0o700 });
    const specPath = join(jobDir, "spec.json");
    const logPath = join(jobDir, "output.log");
    const oldLogPath = join(jobDir, "output.log.1");
    writeFileSync(
      specPath,
      `${JSON.stringify(
        {
          version: 1,
          id,
          name,
          command: params.command,
          cwd: params.cwd,
          sessionId: params.sessionId,
          shell: process.env.SHELL || "/bin/bash",
          timeoutMs: params.timeout === undefined ? undefined : params.timeout * 1000,
          background: params.background,
          logSegmentBytes: LOG_SEGMENT_BYTES,
          stopGraceMs: STOP_GRACE_MS,
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );

    const host = spawn(process.execPath, [SUPERVISOR_PATH, specPath], {
      cwd: params.cwd,
      env: { ...params.env, PI_BACKGROUND_JOB_ID: id },
      stdio: ["ignore", "pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const control = host.stdio[3] as Writable;
    control.on("error", () => {});
    const done = deferred<ExitEvent>();
    const started = deferred<void>();
    const promotion = deferred<PromotionReason>();

    const job: Job = {
      id,
      name,
      command: params.command,
      cwd: params.cwd,
      sessionId: params.sessionId,
      startedAt: Date.now(),
      phase: "starting",
      promoted: false,
      logPath,
      oldLogPath,
      host,
      control,
      output: new TailBuffer(),
      diagnostics: new TailBuffer(),
      done: done.promise,
      resolveDone: done.resolve,
      started: started.promise,
      resolveStarted: started.resolve,
      rejectStarted: started.reject,
      promotion: promotion.promise,
      resolvePromotion: promotion.resolve,
      settled: false,
    };
    this.jobs.set(id, job);
    this.refreshStatus();

    let stdoutBuffer = "";
    host.stdout?.setEncoding("utf8");
    host.stdout?.on("data", (chunk: string) => {
      stdoutBuffer += chunk;
      for (;;) {
        const newline = stdoutBuffer.indexOf("\n");
        if (newline < 0) break;
        const line = stdoutBuffer.slice(0, newline);
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        this.handleEvent(job, line);
      }
    });
    host.stderr?.on("data", (chunk: Buffer) => job.diagnostics.append(chunk));
    host.once("error", (error) => this.failHost(job, error));
    host.once("exit", (code, signal) => {
      if (job.settled) return;
      const diagnostics = job.diagnostics.snapshot().trim();
      this.failHost(job, new Error(`Supervisor exited unexpectedly (${signal ?? code ?? "unknown"})${diagnostics ? `: ${diagnostics}` : ""}`));
    });

    const startupTimer = setTimeout(
      () => job.rejectStarted(new Error(`Supervisor did not start job ${id} within 10 seconds`)),
      10_000,
    );
    const abortStartup = () => void this.stop(job, "cancelled");
    if (params.signal?.aborted) abortStartup();
    else params.signal?.addEventListener("abort", abortStartup, { once: true });
    try {
      await job.started;
    } catch (error) {
      await this.stop(job, "startup_failed");
      throw error;
    } finally {
      clearTimeout(startupTimer);
      params.signal?.removeEventListener("abort", abortStartup);
    }
    return job;
  }

  promote(job: Job, reason: PromotionReason): boolean {
    if (job.settled || job.promoted || job.phase !== "foreground") return false;
    job.promoted = true;
    job.promotionReason = reason;
    job.phase = "background";
    this.send(job, { type: "promote" });
    job.resolvePromotion(reason);
    job.emitUpdate = undefined;
    this.refreshStatus();
    return true;
  }

  async stop(job: Job, reason = "stopped"): Promise<ExitEvent> {
    if (job.settled) return job.done;
    job.phase = "stopping";
    this.send(job, { type: "stop", reason });
    this.refreshStatus();

    const fallback = setTimeout(() => {
      try {
        signalProcessGroup(job.pid, "SIGKILL");
      } catch {}
      job.host.kill("SIGKILL");
    }, STOP_GRACE_MS + 2_000);
    fallback.unref?.();
    try {
      return await job.done;
    } finally {
      clearTimeout(fallback);
    }
  }

  async shutdown(reason: string): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    const active = this.running();
    await Promise.allSettled(active.map((job) => this.stop(job, `session_${reason}`)));
    this.context?.ui.setStatus(EXTENSION_ID, undefined);
  }

  formatJobs(id?: string): string {
    const jobs = id ? ([this.find(id)].filter(Boolean) as Job[]) : [...this.jobs.values()];
    if (id && jobs.length === 0) return `No job matches ${id}`;
    if (jobs.length === 0) return "No supervised bash jobs in this session.";
    return jobs
      .sort((a, b) => b.startedAt - a.startedAt)
      .map((job) => {
        const duration = formatDuration((job.settled ? Date.parse((job as Job & { finishedAt?: string }).finishedAt ?? "") || Date.now() : Date.now()) - job.startedAt);
        const pid = job.pid ? ` pid ${job.pid}` : "";
        return `${job.id}  ${job.phase.padEnd(10)} ${job.name}${pid}  ${duration}\n  ${job.command}`;
      })
      .join("\n");
  }

  logs(job: Job, lines = 200): string {
    const text = readJobLog(job);
    return text ? tailLines(text, lines) : "(no output yet)";
  }

  private handleEvent(job: Job, line: string): void {
    if (!line) return;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line);
    } catch {
      job.diagnostics.append(Buffer.from(`${line}\n`));
      return;
    }

    if (event.type === "started") {
      job.pid = event.pid as number;
      job.supervisorPid = event.supervisorPid as number;
      job.phase = job.promoted ? "background" : "foreground";
      job.resolveStarted();
      this.refreshStatus();
      return;
    }

    if (event.type === "output") {
      job.output.append(Buffer.from(event.data as string, "base64"));
      job.emitUpdate?.();
      return;
    }

    if (event.type === "diagnostic") {
      job.diagnostics.append(Buffer.from(`${String(event.message)}\n`));
      return;
    }

    if (event.type === "exit") this.complete(job, event as unknown as ExitEvent);
  }

  private complete(job: Job, event: ExitEvent): void {
    if (job.settled) return;
    job.settled = true;
    job.phase = "exited";
    job.output.finish();
    (job as Job & { finishedAt?: string }).finishedAt = event.finishedAt;
    job.resolveStarted();
    job.resolveDone(event);
    job.control.end();
    this.refreshStatus();

    if (job.promoted && !this.shuttingDown && this.context) {
      const success = event.reason === "completed" && event.exitCode === 0;
      const unexpected = ["failed", "timeout", "supervisor_error", "owner_lost"].includes(event.reason);
      this.context.ui.notify(
        `${job.name} (${job.id}) ${success ? "completed" : `stopped: ${event.reason}`}. Log: ${job.logPath}`,
        unexpected ? "warning" : "info",
      );
    }
    this.pruneCompleted();
  }

  private failHost(job: Job, error: Error): void {
    if (job.settled) return;
    try {
      if (isProcessGroupAlive(job.pid)) signalProcessGroup(job.pid, "SIGKILL");
    } catch {}
    job.rejectStarted(error);
    this.complete(job, {
      type: "exit",
      reason: "supervisor_error",
      exitCode: null,
      signal: null,
      finishedAt: new Date().toISOString(),
      error: error.message,
    });
  }

  private send(job: Job, message: Record<string, unknown>): void {
    if (job.control.destroyed) return;
    job.control.write(`${JSON.stringify(message)}\n`);
  }

  private pruneCompleted(): void {
    const completed = [...this.jobs.values()]
      .filter((job) => job.settled)
      .sort((a, b) => b.startedAt - a.startedAt);
    for (const job of completed.slice(MAX_COMPLETED_JOBS)) {
      this.jobs.delete(job.id);
      try {
        rmSync(dirname(job.logPath), { recursive: true, force: true });
      } catch {}
    }
  }

  private refreshStatus(): void {
    if (!this.context) return;
    const active = this.running();
    const background = active.filter((job) => job.promoted).length;
    this.context.ui.setStatus(
      EXTENSION_ID,
      active.length === 0 ? undefined : `jobs: ${active.length}${background ? ` (${background} bg)` : ""}`,
    );
  }
}

function makeEnvironment(ctx: ExtensionContext): NodeJS.ProcessEnv {
  const env = { ...process.env };
  env.PI_SESSION_ID = ctx.sessionManager.getSessionId();
  const sessionFile = ctx.sessionManager.getSessionFile();
  if (sessionFile) env.PI_SESSION_FILE = sessionFile;
  if (ctx.model) {
    env.PI_PROVIDER = ctx.model.provider;
    env.PI_MODEL = ctx.model.id;
  }
  if (ctx.thinkingLevel) env.PI_REASONING_LEVEL = ctx.thinkingLevel;
  return env;
}

function jobDetails(job: Job): JobDetails {
  const truncation = job.output.details();
  return {
    jobId: job.id,
    name: job.name,
    pid: job.pid,
    phase: job.phase,
    promoted: job.promoted,
    promotionReason: job.promotionReason,
    logPath: job.logPath,
    truncation: truncation.truncated ? truncation : undefined,
  };
}

function formatOutput(job: Job, empty = "(no output)"): string {
  const output = job.output.snapshot().trimEnd() || empty;
  const truncation = job.output.details();
  if (!truncation.truncated) return output;
  return `${output}\n\n[Showing the last ${truncation.outputLines} of ${truncation.totalLines} lines (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}). Rolling log: ${job.logPath}]`;
}

function parseJobsCommand(args: string): { action: string; id?: string; lines?: number; reason?: string } {
  const [action = "list", id, third, ...rest] = args.trim().split(/\s+/).filter(Boolean);
  if (action === "logs") return { action, id, lines: third ? Number(third) : undefined };
  if (action === "stop") return { action, id, reason: [third, ...rest].filter(Boolean).join(" ") || undefined };
  if (action === "status") return { action, id };
  return { action: args.trim() ? action : "list", id };
}

export default function supervisedBashExtension(pi: ExtensionAPI) {
  const manager = new JobManager();

  pi.on("session_start", (_event, ctx) => {
    sweepExpiredCache();
    manager.setContext(ctx);
  });
  pi.on("session_shutdown", (event) => manager.shutdown(event.reason));

  pi.registerShortcut("ctrl+shift+b", {
    description: "Promote the newest foreground bash command to the background",
    handler: async (ctx) => {
      const foreground = manager.foreground().sort((a, b) => b.startedAt - a.startedAt);
      const job = foreground[0];
      if (!job) {
        ctx.ui.notify("No foreground bash command is running.", "info");
        return;
      }
      manager.promote(job, "shortcut");
      ctx.ui.notify(`Promoted ${job.name} (${job.id}) to the background.`, "info");
    },
  });

  pi.registerTool({
    name: "bash",
    label: "bash (supervised)",
    description: `Execute a shell command under supervision. Commands return normally when short, can start with background=true, and are automatically promoted after ${DEFAULT_PROMOTION_SECONDS} seconds unless promoteAfter=0. Background jobs remain owned by this Pi session and are stopped on reload or shutdown. Output is limited to the last ${DEFAULT_MAX_LINES} lines or ${formatSize(DEFAULT_MAX_BYTES)}; rolling logs are kept on disk.`,
    promptSnippet: "Execute shell commands with automatic promotion to supervised background jobs",
    promptGuidelines: [
      "Use bash with background=true for dev servers, watchers, and commands already known to be long-running.",
      "Do not use nohup, disown, setsid, or self-daemonization with supervised bash because background jobs must remain owned by Pi.",
      "Use bg_status, bg_logs, and bg_stop to inspect or stop supervised bash jobs.",
    ],
    parameters: BashParams,

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      validateSeconds(params.timeout, "timeout");
      validateSeconds(params.promoteAfter, "promoteAfter", true);
      if (!existsSync(ctx.cwd)) throw new Error(`Working directory does not exist: ${ctx.cwd}`);

      const job = await manager.start({
        command: params.command,
        cwd: ctx.cwd,
        sessionId: ctx.sessionManager.getSessionId(),
        timeout: params.timeout,
        background: params.background === true,
        name: params.name,
        env: makeEnvironment(ctx),
        signal,
      });

      let updateTimer: NodeJS.Timeout | undefined;
      const update = () => {
        if (!onUpdate || updateTimer) return;
        updateTimer = setTimeout(() => {
          updateTimer = undefined;
          onUpdate({
            content: [{ type: "text", text: job.output.snapshot() }],
            details: jobDetails(job),
          });
        }, 100);
      };
      job.emitUpdate = update;
      onUpdate?.({ content: [], details: jobDetails(job) });

      if (params.background) manager.promote(job, "requested");
      const promotionSeconds = params.promoteAfter ?? DEFAULT_PROMOTION_SECONDS;
      const promotionTimer =
        !params.background && promotionSeconds > 0
          ? setTimeout(() => manager.promote(job, "threshold"), promotionSeconds * 1000)
          : undefined;
      promotionTimer?.unref?.();

      let aborted = false;
      const onAbort = () => {
        aborted = true;
        void manager.stop(job, "cancelled");
      };
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });

      try {
        if (job.promoted) {
          return {
            content: [{ type: "text", text: `Started background job ${job.name} (${job.id}), pid ${job.pid}.\nLog: ${job.logPath}` }],
            details: jobDetails(job),
          };
        }

        const outcome = await Promise.race([
          job.done.then((event) => ({ kind: "exit" as const, event })),
          job.promotion.then((reason) => ({ kind: "promoted" as const, reason })),
        ]);

        if (outcome.kind === "promoted") {
          return {
            content: [
              {
                type: "text",
                text: `${outcome.reason === "shortcut" ? "Promoted" : "Still running; promoted"} ${job.name} (${job.id}) to the background, pid ${job.pid}.\nLog: ${job.logPath}`,
              },
            ],
            details: jobDetails(job),
          };
        }

        const output = formatOutput(job, "(no output)");
        if (aborted || outcome.event.reason === "cancelled") throw new Error(`${output}\n\nCommand aborted`);
        if (outcome.event.reason === "timeout") throw new Error(`${output}\n\nCommand timed out after ${params.timeout} seconds`);
        if (outcome.event.error) throw new Error(`${output}\n\n${outcome.event.error}`);
        if (outcome.event.exitCode !== 0 && outcome.event.exitCode !== null) {
          throw new Error(`${output}\n\nCommand exited with code ${outcome.event.exitCode}`);
        }
        if (outcome.event.signal) throw new Error(`${output}\n\nCommand exited on signal ${outcome.event.signal}`);

        return { content: [{ type: "text", text: output }], details: jobDetails(job) };
      } finally {
        if (promotionTimer) clearTimeout(promotionTimer);
        if (updateTimer) clearTimeout(updateTimer);
        job.emitUpdate = undefined;
        signal?.removeEventListener("abort", onAbort);
      }
    },

    renderCall(args, theme) {
      const flags = [
        args.background ? "background" : undefined,
        args.promoteAfter !== undefined ? `promote ${args.promoteAfter}s` : undefined,
        args.timeout !== undefined ? `timeout ${args.timeout}s` : undefined,
      ].filter(Boolean);
      const suffix = flags.length ? theme.fg("muted", ` (${flags.join(", ")})`) : "";
      return new Text(theme.fg("toolTitle", theme.bold(`$ ${args.command || "…"}`)) + suffix, 0, 0);
    },

    renderResult(result, { expanded, isPartial }, theme) {
      const details = result.details as JobDetails | undefined;
      const raw = result.content.find((item) => item.type === "text")?.text ?? "";
      if (details?.promoted && !isPartial) {
        return new Text(theme.fg("accent", `● ${details.name} · ${details.jobId} · background`), 0, 0);
      }
      const lines = raw.trimEnd().split("\n");
      const visible = expanded ? lines : lines.slice(-5);
      return new Text(visible.map((line) => theme.fg("toolOutput", line)).join("\n"), 0, 0);
    },
  });

  pi.registerTool({
    name: "bg_status",
    label: "Background status",
    description: "List supervised bash jobs in this Pi session or inspect one job.",
    parameters: JobIdParams,
    async execute(_id, params) {
      return { content: [{ type: "text", text: manager.formatJobs(params.id) }], details: {} };
    },
  });

  pi.registerTool({
    name: "bg_logs",
    label: "Background logs",
    description: "Read the trailing output of a supervised bash job.",
    parameters: JobLogsParams,
    async execute(_id, params) {
      const job = manager.find(params.id);
      if (!job) throw new Error(`No unique job matches ${params.id}`);
      return {
        content: [{ type: "text", text: manager.logs(job, params.lines ?? 200) }],
        details: { jobId: job.id, logPath: job.logPath },
      };
    },
  });

  pi.registerTool({
    name: "bg_stop",
    label: "Stop background job",
    description: "Stop a supervised bash job, terminating its complete process group.",
    parameters: JobStopParams,
    async execute(_id, params) {
      const job = manager.find(params.id);
      if (!job) throw new Error(`No unique job matches ${params.id}`);
      const event = await manager.stop(job, params.reason ?? "requested");
      return {
        content: [{ type: "text", text: `Stopped ${job.name} (${job.id}): ${event.reason}` }],
        details: jobDetails(job),
      };
    },
  });

  pi.registerCommand("jobs", {
    description: "List jobs, show status/logs, or stop one: /jobs [status|logs|stop] [id]",
    handler: async (args, ctx) => {
      const command = parseJobsCommand(args);
      if (command.action === "list" || command.action === "status") {
        ctx.ui.notify(manager.formatJobs(command.id), "info");
        return;
      }
      if (!command.id) {
        ctx.ui.notify(`Usage: /jobs ${command.action} <job-id>`, "error");
        return;
      }
      const job = manager.find(command.id);
      if (!job) {
        ctx.ui.notify(`No unique job matches ${command.id}`, "error");
        return;
      }
      if (command.action === "logs") {
        ctx.ui.notify(manager.logs(job, command.lines ?? 100), "info");
        return;
      }
      if (command.action === "stop") {
        await manager.stop(job, command.reason ?? "requested");
        ctx.ui.notify(`Stopped ${job.name} (${job.id}).`, "info");
        return;
      }
      ctx.ui.notify("Usage: /jobs [status|logs|stop] [job-id]", "error");
    },
  });
}
