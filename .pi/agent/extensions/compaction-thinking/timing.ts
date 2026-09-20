import type { ExtensionAPI, ExtensionContext, SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";

const REPORT = "compaction-timing-v1";
type Outcome = "completed" | "failed" | "aborted";
type Reason = SessionBeforeCompactEvent["reason"];
interface Timing {
  version: 1;
  durationMs: number;
  reason: Reason;
  outcome: Outcome;
  compactionEntryId?: string;
}

export function createCompactionTiming(pi: ExtensionAPI, now: () => number = () => performance.now()) {
  let pending: { start: number; reason: Reason; overrideFailed: boolean } | undefined;
  let overlapping = 0;
  let last: Timing | undefined;
  let saveFailed = false;

  function restore(ctx: ExtensionContext): void {
    pending = undefined;
    overlapping = 0;
    last = undefined;
    saveFailed = false;
    const entry = ctx.sessionManager.getBranch().findLast(item => item.type === "custom" && item.customType === REPORT);
    const data = entry?.type === "custom" ? entry.data as Partial<Timing> | null : undefined;
    if (data?.version === 1 && typeof data.durationMs === "number" && Number.isFinite(data.durationMs) && data.durationMs >= 0
      && ["manual", "threshold", "overflow"].includes(data.reason ?? "")
      && ["completed", "failed", "aborted"].includes(data.outcome ?? "")) {
      last = { version: 1, durationMs: data.durationMs, reason: data.reason!, outcome: data.outcome! };
    }
  }
  function finish(outcome: Outcome, reason: Reason, compactionEntryId?: string): void {
    // Terminal events have no attempt ID. Never guess a pairing for overlapping attempts.
    if (overlapping) { overlapping--; return; }
    const attempt = pending;
    pending = undefined;
    if (!attempt || attempt.reason !== reason) return;
    const durationMs = now() - attempt.start;
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    const report: Timing = { version: 1, durationMs, reason,
      outcome: outcome !== "completed" && attempt.overrideFailed ? "failed" : outcome,
      ...(compactionEntryId ? { compactionEntryId } : {}),
    };
    try {
      pi.appendEntry(REPORT, report);
      last = report;
      saveFailed = false;
    } catch {
      // An uncertain append is not retried; telemetry must not fail compaction.
      saveFailed = true;
    }
  }
  pi.on("session_compact", event => { finish("completed", event.reason, event.compactionEntry.id); });
  pi.on("session_compact_failed", event => { finish(event.aborted ? "aborted" : "failed", event.reason); });
  pi.on("session_shutdown", () => { pending = undefined; overlapping = 0; });

  return {
    restore,
    begin(reason: Reason): void {
      if (pending || overlapping) {
        overlapping = overlapping ? overlapping + 1 : 2;
        pending = undefined;
      } else {
        pending = { start: now(), reason, overrideFailed: false };
      }
    },
    overrideFailed(): void { if (pending) pending.overrideFailed = true; },
    status(): string {
      const status = last
        ? `Last timed compaction: ${last.outcome} (${last.reason}), ${(last.durationMs / 1000).toFixed(3)}s hook-to-terminal elapsed.`
        : "No saved compaction timing on this branch.";
      return status + (saveFailed ? " Latest timing could not be saved; no retry attempted." : "");
    },
  };
}
