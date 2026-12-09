/**
 * Plan Mode Extension
 *
 * Read-only exploration mode. When enabled:
 * - Only read-only tools available (no edit/write)
 * - Bash restricted to safe read-only commands
 * - Exception: .md files can always be written/edited
 *
 * Attached goals use SQLite plans. Unattached drafts use the workspace plans/ directory.
 *
 * Toggle: /plan or Ctrl+Alt+P
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key } from "@earendil-works/pi-tui";
import { resolve } from "node:path";
import { goalForContext } from "../goal-lifecycle/registry.js";
import { isSafeCommand } from "./utils.js";

const PLAN_MODE_TOOLS = [
	"read", "bash", "write", "edit", "grep", "find", "ls",
	// Read-only extension tools
	"code_nav", "find_identifiers", "semantic_search", "commit_search", "history_lookup", "jb_symbol", "jb_problems",
	// Durable plan bookkeeping is allowed, like editing a design document.
	"goal_plan", "auto_review",
];

export default function planModeExtension(pi: ExtensionAPI): void {
	let planModeEnabled = false;
	let savedActiveTools: string[] | null = null;
	function planLocation(ctx: ExtensionContext): string {
		const goal = goalForContext(process.env.PI_GOAL_ID, process.env.CMUX_WORKSPACE_ID, ctx.sessionManager.getSessionId());
		return goal
			? `When a durable plan is useful for the attached goal, use goal_plan for drafts, phases, constraints, and acceptance criteria rather than a second authoritative Markdown plan. Small tasks can skip plan creation. Read an existing plan once per revision when needed; reuse that result until it changes or leaves context. Record actual user approval before activation.`
			: `No goal is attached. Draft Markdown may be saved under ${resolve(ctx.cwd, "plans")}; attach a goal to use durable SQLite plans. Never use temporary directories for plans.`;
	}

	function enablePlanTools(): void {
		const available = new Set(pi.getAllTools().map((tool) => tool.name));
		pi.setActiveTools(PLAN_MODE_TOOLS.filter((name) => available.has(name)));
	}

	function isMdPath(path: string): boolean {
		return path.endsWith(".md");
	}

	function togglePlanMode(ctx: ExtensionContext): void {
		planModeEnabled = !planModeEnabled;

		if (planModeEnabled) {
			savedActiveTools = pi.getActiveTools();
			enablePlanTools();
			ctx.ui.notify(`Plan mode on. Code writes blocked; plan bookkeeping allowed. ${planLocation(ctx)}`);
		} else {
			pi.setActiveTools(savedActiveTools ?? pi.getActiveTools());
			savedActiveTools = null;
			ctx.ui.notify("Plan mode off. Full access restored.");
		}
		updateStatus(ctx);
	}

	function updateStatus(ctx: ExtensionContext): void {
		ctx.ui.setStatus("plan-mode", planModeEnabled ? "⏸ plan" : undefined);
	}

	pi.registerFlag("plan", {
		description: "Start in plan mode (read-only exploration)",
		type: "boolean",
		default: false,
	});

	pi.registerCommand("plan", {
		description: "Toggle plan mode (read-only, .md files only)",
		handler: async (_args, ctx) => togglePlanMode(ctx),
	});

	pi.registerShortcut(Key.ctrlAlt("p"), {
		description: "Toggle plan mode",
		handler: async (ctx) => togglePlanMode(ctx),
	});

	// Block non-md writes and edits in plan mode
	pi.on("tool_call", async (event) => {
		if (!planModeEnabled) return;

		if (event.toolName === "write" || event.toolName === "edit") {
			const path = event.input.path as string;
			if (!isMdPath(path)) {
				return {
					block: true,
					reason: `Plan mode: can only write .md files. Blocked: ${path}`,
				};
			}
			return;
		}

		if (event.toolName === "bash") {
			const command = event.input.command as string;
			if (!isSafeCommand(command)) {
				return {
					block: true,
					reason: `Plan mode: command blocked (not in allowlist). Use /plan to disable.\nCommand: ${command}`,
				};
			}
		}
	});

	// Inject plan mode context
	pi.on("before_agent_start", async (event, ctx) => {
		if (!planModeEnabled) return;

		return {
			systemPrompt: `${event.systemPrompt}\n\n[PLAN MODE ACTIVE]
You are in plan mode — a read-only exploration mode for safe code analysis.

Restrictions:
- You can ONLY write/edit .md files (all other writes are blocked)
- Bash is restricted to read-only commands
- Durable plan bookkeeping with goal_plan is allowed; it does not authorize implementation.
- ${planLocation(ctx)}

Explore the code and ask clarifying questions as needed. Persist a plan only when the task warrants one or the user asks; a saved draft is not approval.`,
		};
	});

	// Filter stale plan context when not in plan mode
	pi.on("context", async (event) => {
		if (planModeEnabled) return;
		return {
			messages: event.messages.filter((m) => {
				const msg = m as typeof m & { customType?: string };
				return msg.customType !== "plan-mode-context";
			}),
		};
	});

	// Restore state on session start/resume
	pi.on("session_start", async (_event, ctx) => {
		if (pi.getFlag("plan") === true) {
			planModeEnabled = true;
			savedActiveTools = pi.getActiveTools();
			enablePlanTools();
		}
		updateStatus(ctx);
	});
}
