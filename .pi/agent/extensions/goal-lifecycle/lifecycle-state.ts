import { randomUUID } from "node:crypto";
import { openWorkflowDatabase } from "../../lib/workflow-store.mjs";
import { ensureGoalArchiveSchema } from "../../lib/workflow-archive-schema.mjs";

export function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

type Database = ReturnType<typeof openWorkflowDatabase>;
function transaction<T>(run: (db: Database) => T): T {
  const db = openWorkflowDatabase();
  try {
    ensureGoalArchiveSchema(db);
    db.exec("BEGIN IMMEDIATE");
    const result = run(db);
    db.exec("COMMIT");
    return result;
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  finally { db.close(); }
}

function assertNoRuntime(db: Database, goalId: string, ownPid?: number): void {
  const runtime = db.prepare("SELECT pid FROM goal_runtimes WHERE goal_id = ?").get(goalId);
  if (runtime && runtime.pid !== ownPid && processAlive(Number(runtime.pid))) {
    throw new Error("This goal still has a live Pi process. Wait for it to exit; no second Pi was launched.");
  }
}

/** Keep ownership through shutdown/reload: a closing process must actually exit before recreation. */
export function claimGoalRuntime(goalId: string, sessionId: string, workspaceId: string, launchToken?: string, pid = process.pid): void {
  transaction((db) => {
    assertNoRuntime(db, goalId, pid);
    if (db.prepare("SELECT 1 FROM goal_archives WHERE goal_id = ?").get(goalId)) throw new Error("Archived goals cannot start a Pi runtime");
    const launch = db.prepare("SELECT operation_id FROM goal_resume_claims WHERE goal_id = ?").get(goalId);
    if (launch && launch.operation_id !== launchToken) throw new Error("Another resume attempt owns this goal");
    if (launch && db.prepare("SELECT pi_session_id FROM goals WHERE id = ?").get(goalId)?.pi_session_id !== sessionId) {
      throw new Error("The launched Pi session does not match the saved goal session");
    }
    db.prepare(`INSERT INTO goal_runtimes(goal_id, pid, session_id, workspace_id) VALUES (?, ?, ?, ?)
      ON CONFLICT(goal_id) DO UPDATE SET pid=excluded.pid, session_id=excluded.session_id, workspace_id=excluded.workspace_id`)
      .run(goalId, pid, sessionId, workspaceId);
    if (launch) {
      db.prepare("UPDATE goals SET status = 'parked' WHERE status = 'active' AND id <> ?").run(goalId);
      db.prepare("UPDATE goals SET status = 'active', cmux_workspace_id = ?, updated_at = ? WHERE id = ?")
        .run(workspaceId, new Date().toISOString(), goalId);
      db.prepare("DELETE FROM goal_resume_claims WHERE goal_id = ?").run(goalId);
    }
  });
}

export function assertGoalStopped(goalId: string): void {
  transaction((db) => assertNoRuntime(db, goalId));
}

export function assertGoalArchiveEligible(goalId: string): void {
  transaction((db) => {
    assertNoRuntime(db, goalId);
    if (db.prepare("SELECT 1 FROM goal_resume_claims WHERE goal_id = ? AND (busy = 1 OR exhausted = 0)").get(goalId)) {
      throw new Error("A resume request is in flight or its outcome is unresolved");
    }
  });
}

/** Reserve before destructive removal so concurrent resumes cannot claim the goal. */
export function reserveGoalArchive(goalId: string, updatedAt: string, workspaceRoot: string,
  tip?: { changeId: string; commitId: string }, removal?: { path: string; dev: number; ino: number }): void {
  transaction((db) => {
    assertNoRuntime(db, goalId);
    if (db.prepare("SELECT 1 FROM goal_resume_claims WHERE goal_id = ? AND (busy = 1 OR exhausted = 0)").get(goalId)) {
      throw new Error("A resume request is in flight or its outcome is unresolved");
    }
    const goal = db.prepare("SELECT status, updated_at, jj_workspace_root FROM goals WHERE id = ?").get(goalId);
    if (!goal || goal.jj_workspace_root !== workspaceRoot) throw new Error("Goal workspace identity changed");
    const archive = db.prepare("SELECT state, tip_commit_id, removal_path, root_dev, root_ino FROM goal_archives WHERE goal_id = ?").get(goalId);
    if (archive?.state === "archived") throw new Error("Goal is already archived");
    if (archive) {
      if (tip && archive.tip_commit_id && archive.tip_commit_id !== tip.commitId) throw new Error("Archived goal tip changed");
      if (removal && (archive.removal_path !== removal.path || Number(archive.root_dev) !== removal.dev
        || Number(archive.root_ino) !== removal.ino)) throw new Error("Archive removal target changed");
      return; // Retry an incomplete archive without restoring runtime access.
    }
    if (goal.updated_at !== updatedAt) throw new Error("Goal changed during archive confirmation");
    db.prepare("INSERT INTO goal_archives(goal_id, state, original_status, started_at, tip_change_id, tip_commit_id, removal_path, root_dev, root_ino) VALUES (?, 'archiving', ?, ?, ?, ?, ?, ?, ?)")
      .run(goalId, goal.status, new Date().toISOString(), tip?.changeId ?? null, tip?.commitId ?? null,
        removal?.path ?? null, removal?.dev ?? null, removal?.ino ?? null);
  });
}

export function finishGoalArchive(goalId: string): void {
  transaction((db) => {
    const archive = db.prepare("SELECT state FROM goal_archives WHERE goal_id = ?").get(goalId);
    if (archive?.state !== "archiving") throw new Error("No pending archive for this goal");
    const now = new Date().toISOString();
    db.prepare("UPDATE goals SET status = 'parked', updated_at = ? WHERE id = ? AND status = 'active'").run(now, goalId);
    db.prepare("UPDATE goal_archives SET state = 'archived', archived_at = ? WHERE goal_id = ?").run(now, goalId);
  });
}

/** Retry uncertain requests with the SAME cmux operation_id, never with a new launch. */
export function reserveGoalResume(goalId: string, recover = false): string {
  return transaction((db) => {
    assertNoRuntime(db, goalId);
    if (db.prepare("SELECT 1 FROM goal_archives WHERE goal_id = ?").get(goalId)) throw new Error("Archived goals cannot be resumed");
    const previous = db.prepare("SELECT * FROM goal_resume_claims WHERE goal_id = ?").get(goalId);
    if (previous?.busy && processAlive(Number(previous.owner_pid))) throw new Error("A resume request is already in flight");
    if (previous?.exhausted && !recover) throw new Error("The previous launch was accepted but its workspace is gone. Use /goal-resume <goal> --recover to confirm a fresh attempt.");
    const token = previous && !previous.exhausted ? String(previous.operation_id) : randomUUID();
    db.prepare(`INSERT INTO goal_resume_claims(goal_id, operation_id, owner_pid, busy) VALUES (?, ?, ?, 1)
      ON CONFLICT(goal_id) DO UPDATE SET operation_id=excluded.operation_id, owner_pid=excluded.owner_pid, busy=1, exhausted=0`)
      .run(goalId, token, process.pid);
    return token;
  });
}

export function settleGoalResume(goalId: string, token: string, exhausted?: boolean): void {
  transaction((db) => {
    db.prepare("UPDATE goal_resume_claims SET busy = 0, exhausted = COALESCE(?, exhausted) WHERE goal_id = ? AND operation_id = ?")
      .run(exhausted === undefined ? null : exhausted ? 1 : 0, goalId, token);
  });
}
