import { randomUUID } from "node:crypto";
import { openWorkflowDatabase } from "../../lib/workflow-store.mjs";

export function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

type Database = ReturnType<typeof openWorkflowDatabase>;
function transaction<T>(run: (db: Database) => T): T {
  const db = openWorkflowDatabase();
  try {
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

/** Retry uncertain requests with the SAME cmux operation_id, never with a new launch. */
export function reserveGoalResume(goalId: string, recover = false): string {
  return transaction((db) => {
    assertNoRuntime(db, goalId);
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
