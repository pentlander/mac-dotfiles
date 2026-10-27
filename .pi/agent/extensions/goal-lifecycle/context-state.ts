import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

/** Persist only at safe lifecycle boundaries, never while a context transform is running. */
export function persistGoalContext(pi: ExtensionAPI, ctx: ExtensionContext, goalId: string, customType: string, content?: string): void {
  if (!content) return;
  const previous = ctx.sessionManager.buildSessionContext().messages.findLast((message) =>
    message.role === "custom" && message.customType === customType &&
    (message.details as { goalId?: string } | undefined)?.goalId === goalId);
  if (previous?.role === "custom" && previous.content === content) return;
  pi.sendMessage({ customType, content, display: false, details: { goalId } }, { triggerTurn: false });
}

/** Preserve the existing snapshot in place; temporarily refresh only if state changed mid-run. */
export function projectGoalContext(messages: AgentMessage[], goalId: string, customType: string, content?: string): AgentMessage[] {
  const own = (message: AgentMessage) => message.role === "custom" && message.customType === customType;
  const current = content && messages.findLast((message) => own(message) && message.role === "custom" &&
    (message.details as { goalId?: string } | undefined)?.goalId === goalId && message.content === content);
  const kept = messages.filter((message) => !own(message) || message === current);
  if (!content || current) return kept;
  return [...kept, { role: "custom", customType, content, display: false, details: { goalId }, timestamp: Date.now() }];
}
