import path from "node:path";
import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { openWorkflowDatabase as openBaseWorkflowDatabase } from "../../lib/workflow-store.mjs";
import { migrateGoalHistory } from "../../lib/workflow-history-schema.mjs";
import { findingText } from "./history-privacy.js";

function openWorkflowDatabase() {
  const db = openBaseWorkflowDatabase();
  try {
    // A native initializer cached before /reload may only know schema v5.
    migrateGoalHistory(db);
    return db;
  } catch (error) { db.close(); throw error; }
}

export const MAX_HISTORY_SESSIONS = 16;
export interface HistorySession { sessionId: string; file: string; leafId: string | null; }
export interface GoalFinding {
  id: string; revision: number; text: string; refs: string[]; updatedAt: string;
}
export function rememberGoalSession(goalId: string, ctx: ExtensionContext): void {
  const file = ctx.sessionManager.getSessionFile();
  if (!file) return;
  const sessionId = ctx.sessionManager.getSessionId();
  const leafId = ctx.sessionManager.getLeafId();
  if (!path.isAbsolute(file) || file.length > 4096 || !/^[\w-]{1,128}$/.test(sessionId)) throw new Error("Invalid history session identity");
  const db = openWorkflowDatabase();
  try {
    db.exec("BEGIN IMMEDIATE");
    const existing = db.prepare("SELECT 1 FROM goal_history_sessions WHERE goal_id=? AND session_id=?").get(goalId, sessionId);
    const count = db.prepare("SELECT COUNT(*) AS n FROM goal_history_sessions WHERE goal_id=?").get(goalId)!;
    if (!existing && Number(count.n) >= MAX_HISTORY_SESSIONS) throw new Error("Goal history session limit reached; existing references were retained");
    db.prepare(`INSERT INTO goal_history_sessions(goal_id, session_id, file_path, leaf_id, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(goal_id, session_id) DO UPDATE SET file_path=excluded.file_path, leaf_id=excluded.leaf_id, updated_at=excluded.updated_at
      WHERE file_path <> excluded.file_path OR leaf_id IS NOT excluded.leaf_id`)
      .run(goalId, sessionId, file, leafId, new Date().toISOString());
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  finally { db.close(); }
}

export function goalHistorySessions(goalId: string): HistorySession[] {
  const db = openWorkflowDatabase();
  try {
    return db.prepare("SELECT * FROM goal_history_sessions WHERE goal_id=? ORDER BY session_id LIMIT ?").all(goalId, MAX_HISTORY_SESSIONS)
      .map((row) => ({ sessionId: String(row.session_id), file: String(row.file_path), leafId: row.leaf_id === null ? null : String(row.leaf_id) }));
  } finally { db.close(); }
}

export function retainedGoalSessionPaths(): string[] {
  const db = openWorkflowDatabase();
  try {
    return db.prepare(`SELECT pi_session_file AS file FROM goals WHERE pi_session_file IS NOT NULL
      UNION SELECT file_path AS file FROM goal_history_sessions`).all().map((row) => String(row.file));
  } finally { db.close(); }
}

export function readGoalFindings(goalId: string): GoalFinding[] {
  const db = openWorkflowDatabase();
  try {
    return db.prepare("SELECT * FROM goal_findings WHERE goal_id=? ORDER BY updated_at DESC, id LIMIT 20").all(goalId)
      .map((row) => ({ id: String(row.id), revision: Number(row.revision), text: String(row.text), refs: JSON.parse(String(row.refs_json)), updatedAt: String(row.updated_at) }));
  } finally { db.close(); }
}

/** The caller must validate references in the authorized history scope before saving. */
export function saveGoalFinding(goalId: string, text: string, refs: string[], source: { sessionId: string; entryId: string | null }, id?: string, revision?: number): GoalFinding {
  text = findingText(text);
  if (!refs.length || refs.length > 4 || refs.some((ref) => ref.length > 400)) throw new Error("A finding needs 1–4 bounded source references");
  const db = openWorkflowDatabase();
  try {
    db.exec("BEGIN IMMEDIATE");
    const existing = id ? db.prepare("SELECT revision FROM goal_findings WHERE goal_id=? AND id=?").get(goalId, id) : undefined;
    if (id && (!existing || Number(existing.revision) !== revision)) throw new Error("Finding not found in this goal or revision is stale");
    if (!id && Number(db.prepare("SELECT COUNT(*) AS n FROM goal_findings WHERE goal_id=?").get(goalId)!.n) >= 20) throw new Error("A goal may retain at most 20 findings");
    const finding = { id: id || randomUUID(), revision: Number(existing?.revision || 0) + 1, text, refs: [...new Set(refs)], updatedAt: new Date().toISOString() };
    db.prepare(`INSERT INTO goal_findings(id, goal_id, revision, text, refs_json, source_session_id, source_entry_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision, text=excluded.text,
      refs_json=excluded.refs_json, source_session_id=excluded.source_session_id, source_entry_id=excluded.source_entry_id, updated_at=excluded.updated_at`)
      .run(finding.id, goalId, finding.revision, text, JSON.stringify(finding.refs), source.sessionId, source.entryId, finding.updatedAt, finding.updatedAt);
    db.exec("COMMIT");
    return finding;
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  finally { db.close(); }
}

export function removeGoalFinding(goalId: string, id: string, revision: number): void {
  const db = openWorkflowDatabase();
  try {
    if (!db.prepare("DELETE FROM goal_findings WHERE goal_id=? AND id=? AND revision=?").run(goalId, id, revision).changes) {
      throw new Error("Finding not found in this goal or revision is stale");
    }
  } finally { db.close(); }
}
