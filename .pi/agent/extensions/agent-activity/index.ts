import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DynamicBorder } from "@earendil-works/pi-coding-agent";
import { Container, SelectList, Text, type SelectItem } from "@earendil-works/pi-tui";
import {
  DirectCmuxTransport,
  cmuxCommand,
  type CmuxTransport,
} from "../../lib/cmux-rpc.js";

interface ActivityItem {
  id: string;
  description: string;
  startedAt: number;
}

interface RecentActivity {
  description: string;
  failed: boolean;
  completedAt: number;
}

interface ActivityState {
  running: boolean;
  phase: string;
  lastThinking?: string;
  startedAt?: number;
  activeTools: Map<string, ActivityItem>;
  recent: RecentActivity[];
}

interface AgentActivityDependencies {
  cmux?: CmuxTransport;
}

const STATUS_KEY = "pi_activity";
const SHORTCUT = "ctrl+shift+a";
const CHECK_IN_PROMPT = [
  "Progress check: At the next safe boundary, briefly summarize:",
  "1. what you are doing now,",
  "2. what you have completed,",
  "3. what remains, and",
  "4. any decision or risk I should know about.",
  "Do not call more tools after the summary; wait for my direction.",
].join("\n");

function firstString(value: unknown, maximum = 1024): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || Buffer.byteLength(trimmed, "utf8") > maximum || /\p{Cc}/u.test(trimmed)) return undefined;
  return trimmed;
}

function inputRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function compactPath(value: unknown): string | undefined {
  const candidate = firstString(value);
  if (!candidate) return undefined;
  const parts = candidate.replaceAll("\\", "/").split("/").filter((part) => part && part !== "." && part !== "..");
  if (!parts.length) return undefined;
  return parts.slice(-2).join("/").slice(-80);
}

function targetPath(args: Record<string, unknown>): string | undefined {
  for (const key of ["path", "filePath", "file", "cwd"]) {
    const value = compactPath(args[key]);
    if (value) return value;
  }
  return undefined;
}

export function summarizeThinking(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const lines = value.split("\n").map((line) => line.trim()).filter(Boolean);
  const headings = lines.flatMap((line) => {
    const heading = line.match(/^#{1,6}\s+(.+)$/)?.[1];
    const bold = line.match(/^\*\*(.+)\*\*$/)?.[1];
    const candidate = (heading || bold)?.replace(/\s+/g, " ").trim();
    return candidate ? [candidate] : [];
  });
  const plain = lines.length === 1 && !/^[`$]|[{};]/.test(lines[0]!)
    ? lines[0]!.replace(/\s+/g, " ").trim()
    : undefined;
  const candidate = headings.at(-1) || plain;
  if (!candidate || candidate.length < 3) return undefined;
  const bounded = candidate.length > 80 ? `${candidate.slice(0, 77).trimEnd()}…` : candidate;
  return bounded.replace(/[.:;,]+$/, "");
}

function thinkingTextFromUpdate(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const update = value as {
    type?: unknown;
    content?: unknown;
    contentIndex?: unknown;
    partial?: { content?: unknown };
  };
  if (update.type !== "thinking_delta" && update.type !== "thinking_end") return undefined;
  if (update.type === "thinking_end" && typeof update.content === "string") return update.content;
  if (!Number.isInteger(update.contentIndex) || !Array.isArray(update.partial?.content)) return undefined;
  const block = update.partial.content[update.contentIndex as number];
  if (!block || typeof block !== "object" || Array.isArray(block)) return undefined;
  const thinking = block as { type?: unknown; thinking?: unknown };
  return thinking.type === "thinking" && typeof thinking.thinking === "string" ? thinking.thinking : undefined;
}

function titleCaseTool(name: string): string {
  return name
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (character) => character.toUpperCase())
    .slice(0, 60);
}

export function describeToolActivity(toolName: string, rawArgs: unknown): string {
  const args = inputRecord(rawArgs);
  const target = targetPath(args);
  const suffix = target ? ` ${target}` : "";
  switch (toolName) {
    case "read": return `Reading${suffix}`;
    case "edit": return `Editing${suffix}`;
    case "write": return `Writing${suffix}`;
    case "code_nav": return `Inspecting${suffix}`;
    case "find_identifiers": return `Finding symbols${target ? ` in ${target}` : ""}`;
    case "semantic_search": return `Searching code${target ? ` in ${target}` : ""}`;
    case "commit_search": return `Searching commit history${target ? ` in ${target}` : ""}`;
    case "bash": return "Running shell command";
    case "bg_watch": return "Waiting for background job";
    case "bg_status":
    case "bg_logs": return "Checking background job";
    case "buildkite_watch": return "Watching CI";
    case "mcp":
    case "mcpScript": return "Using integration";
    default: return `Using ${titleCaseTool(toolName)}`;
  }
}

function elapsed(startedAt: number | undefined, now = Date.now()): string {
  if (!startedAt) return "";
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return minutes < 60 ? `${minutes}m ${remainder}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function currentDescription(state: ActivityState): string {
  const active = [...state.activeTools.values()];
  if (active.length === 1) return active[0]!.description;
  if (active.length > 1) return `Running ${active.length} tools`;
  return state.phase;
}

function statusText(state: ActivityState): string | undefined {
  if (!state.running) return undefined;
  return `◉ ${currentDescription(state)} · ${SHORTCUT}`;
}

class CmuxActivityPublisher {
  private pending: string | null | undefined;
  private draining: Promise<void> | null = null;
  private warned = false;

  constructor(private readonly cmux: CmuxTransport | null) {}

  publish(label: string | undefined, ctx: ExtensionContext): void {
    if (!this.cmux) return;
    this.pending = label ?? null;
    this.startDrain(ctx);
  }

  async clear(ctx: ExtensionContext): Promise<void> {
    if (!this.cmux) return;
    this.pending = null;
    this.startDrain(ctx);
    await this.draining;
  }

  private startDrain(ctx: ExtensionContext): void {
    if (this.draining) return;
    this.draining = this.drain(ctx).finally(() => {
      this.draining = null;
      if (this.pending !== undefined) this.startDrain(ctx);
    });
  }

  private async drain(ctx: ExtensionContext): Promise<void> {
    while (this.pending !== undefined) {
      const label = this.pending;
      this.pending = undefined;
      try {
        if (label === null) {
          await this.cmux!.command(cmuxCommand("clear_status", [STATUS_KEY, `--tab=${process.env.CMUX_WORKSPACE_ID}`]));
        } else {
          await this.cmux!.command(cmuxCommand("set_status", [
            STATUS_KEY,
            label.slice(0, 80),
            "--icon=waveform.path.ecg",
            "--color=#64D2FF",
            "--priority=70",
            `--tab=${process.env.CMUX_WORKSPACE_ID}`,
          ]));
        }
      } catch (error) {
        if (!this.warned) {
          this.warned = true;
          ctx.ui.notify(`cmux activity status failed: ${error instanceof Error ? error.message : String(error)}`, "warning");
        }
      }
    }
  }
}

function activityLines(state: ActivityState): string[] {
  const lines = [
    `State: ${state.running ? currentDescription(state) : "Idle"}`,
  ];
  if (state.running && state.startedAt) lines.push(`Elapsed: ${elapsed(state.startedAt)}`);
  if (state.activeTools.size > 1) {
    lines.push("", "Active tools:");
    for (const item of state.activeTools.values()) lines.push(`  • ${item.description} (${elapsed(item.startedAt)})`);
  }
  if (state.recent.length) {
    lines.push("", "Recent activity:");
    for (const item of state.recent.slice(-5).reverse()) {
      lines.push(`  ${item.failed ? "✗" : "✓"} ${item.description}`);
    }
  }
  return lines;
}

export default function agentActivityExtension(pi: ExtensionAPI, dependencies: AgentActivityDependencies = {}): void {
  const state: ActivityState = {
    running: false,
    phase: "Idle",
    activeTools: new Map(),
    recent: [],
  };
  const socketAvailable = Boolean(process.env.CMUX_SOCKET_PATH && process.env.CMUX_SOCKET_CAPABILITY && process.env.CMUX_WORKSPACE_ID);
  const publisher = new CmuxActivityPublisher(dependencies.cmux ?? (socketAvailable ? new DirectCmuxTransport() : null));
  let activityOverlayOpen = false;
  let thinkingStatusTimer: NodeJS.Timeout | undefined;

  function renderStatus(ctx: ExtensionContext): void {
    const text = statusText(state);
    ctx.ui.setStatus("agent-activity", text ? ctx.ui.theme.fg("accent", text) : undefined);
    publisher.publish(text ? currentDescription(state) : undefined, ctx);
  }

  function beginWork(ctx: ExtensionContext): void {
    state.running = true;
    state.startedAt ||= Date.now();
    state.phase = state.lastThinking || "Thinking";
    renderStatus(ctx);
  }

  function publishThinkingStatus(ctx: ExtensionContext, immediate = false): void {
    if (state.activeTools.size > 0) return;
    if (thinkingStatusTimer) clearTimeout(thinkingStatusTimer);
    const publish = () => {
      thinkingStatusTimer = undefined;
      if (!state.running || state.activeTools.size > 0 || !state.lastThinking) return;
      state.phase = state.lastThinking;
      renderStatus(ctx);
    };
    if (immediate) publish();
    else thinkingStatusTimer = setTimeout(publish, 250);
  }

  function sendUserMessage(message: string, ctx: ExtensionContext): void {
    if (ctx.isIdle()) pi.sendUserMessage(message);
    else pi.sendUserMessage(message, { deliverAs: "steer" });
  }

  async function checkIn(ctx: ExtensionContext): Promise<void> {
    const wasIdle = ctx.isIdle();
    sendUserMessage(CHECK_IN_PROMPT, ctx);
    ctx.ui.notify(wasIdle ? "Progress check started" : "Progress check queued for the next safe boundary", "info");
  }

  async function showActivity(ctx: ExtensionContext): Promise<void> {
    if (activityOverlayOpen) return;
    if (ctx.mode !== "tui") {
      ctx.ui.notify(activityLines(state).join("\n"), "info");
      return;
    }

    activityOverlayOpen = true;
    let choice: string | null = null;
    try {
      choice = await ctx.ui.custom<string | null>((tui, theme, _keybindings, done) => {
        const container = new Container();
        container.addChild(new DynamicBorder((text: string) => theme.fg("accent", text)));
        container.addChild(new Text(theme.fg("accent", theme.bold("Pi activity")), 1, 0));
        container.addChild(new Text(activityLines(state).join("\n"), 1, 1));

        const items: SelectItem[] = [
          { value: "continue", label: "Continue", description: "Close without changing the current work" },
          { value: "check-in", label: "Check in", description: "Summarize and pause at the next safe boundary" },
          { value: "redirect", label: "Redirect", description: "Send new direction at the next safe boundary" },
          ...(state.running
            ? [{ value: "stop", label: "Stop now", description: "Abort the current agent run" }]
            : []),
        ];
        const select = new SelectList(items, items.length, {
          selectedPrefix: (text) => theme.fg("accent", text),
          selectedText: (text) => theme.fg("accent", text),
          description: (text) => theme.fg("muted", text),
          scrollInfo: (text) => theme.fg("dim", text),
          noMatch: (text) => theme.fg("warning", text),
        });
        select.onSelect = (item) => done(item.value);
        select.onCancel = () => done(null);
        container.addChild(select);
        container.addChild(new Text(theme.fg("dim", "↑↓ choose • Enter select • Esc close"), 1, 0));
        container.addChild(new DynamicBorder((text: string) => theme.fg("accent", text)));
        return {
          render: (width: number) => container.render(width),
          invalidate: () => container.invalidate(),
          handleInput: (data: string) => {
            select.handleInput(data);
            tui.requestRender();
          },
        };
      }, { overlay: true, overlayOptions: { anchor: "center", width: "70%", minWidth: 56, maxHeight: "80%" } });
    } finally {
      activityOverlayOpen = false;
    }

    if (choice === "check-in") {
      await checkIn(ctx);
    } else if (choice === "redirect") {
      const direction = firstString(await ctx.ui.input("Redirect Pi", "What should change?"), 4000);
      if (direction) {
        const wasIdle = ctx.isIdle();
        sendUserMessage(`Direction update: ${direction}`, ctx);
        ctx.ui.notify(wasIdle ? "Direction sent" : "Direction queued for the next safe boundary", "info");
      }
    } else if (choice === "stop") {
      const confirmed = await ctx.ui.confirm("Stop current work?", "Abort the active agent run now?");
      if (confirmed) ctx.abort();
    }
  }

  pi.registerCommand("activity", {
    description: "Show what Pi is doing and optionally check in, redirect, or stop",
    handler: async (_args, ctx) => showActivity(ctx),
  });

  pi.registerCommand("check-in", {
    description: "Ask Pi to summarize and pause at the next safe boundary",
    handler: async (_args, ctx) => checkIn(ctx),
  });

  pi.registerShortcut(SHORTCUT, {
    description: "Show Pi activity",
    handler: async (ctx) => showActivity(ctx),
  });

  pi.on("session_start", async (_event, ctx) => {
    state.running = false;
    state.phase = "Idle";
    state.lastThinking = undefined;
    state.startedAt = undefined;
    state.activeTools.clear();
    state.recent = [];
    renderStatus(ctx);
  });

  pi.on("agent_start", async (_event, ctx) => {
    state.lastThinking = undefined;
    beginWork(ctx);
  });

  pi.on("turn_start", async (_event, ctx) => {
    beginWork(ctx);
    state.phase = state.lastThinking || "Thinking";
    renderStatus(ctx);
  });

  pi.on("message_update", async (event, ctx) => {
    const thinking = summarizeThinking(thinkingTextFromUpdate(event.assistantMessageEvent));
    if (!thinking) return;
    state.lastThinking = thinking;
    publishThinkingStatus(ctx, event.assistantMessageEvent.type === "thinking_end");
  });

  pi.on("tool_execution_start", async (event, ctx) => {
    beginWork(ctx);
    state.activeTools.set(event.toolCallId, {
      id: event.toolCallId,
      description: describeToolActivity(event.toolName, event.args),
      startedAt: Date.now(),
    });
    renderStatus(ctx);
  });

  pi.on("tool_execution_end", async (event, ctx) => {
    const activity = state.activeTools.get(event.toolCallId);
    state.activeTools.delete(event.toolCallId);
    if (activity) {
      state.recent.push({ description: activity.description, failed: event.isError, completedAt: Date.now() });
      state.recent = state.recent.slice(-8);
    }
    state.phase = state.lastThinking || "Thinking";
    renderStatus(ctx);
  });

  pi.on("turn_end", async (_event, ctx) => {
    if (state.running && state.activeTools.size === 0) {
      state.phase = state.lastThinking || "Continuing";
      renderStatus(ctx);
    }
  });

  pi.on("agent_settled", async (_event, ctx) => {
    state.running = false;
    state.phase = "Idle";
    state.lastThinking = undefined;
    state.startedAt = undefined;
    state.activeTools.clear();
    renderStatus(ctx);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    if (thinkingStatusTimer) clearTimeout(thinkingStatusTimer);
    thinkingStatusTimer = undefined;
    ctx.ui.setStatus("agent-activity", undefined);
    await publisher.clear(ctx);
  });
}
