import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { openWorkflowDatabase, workflowDatabasePath } from "./workflow-store.mjs";

// Category is a reporting projection, never an independently asserted event field.
export const STOP_CATEGORIES = Object.freeze({
  ready_for_review: "finished", accepted: "finished", plan_complete: "finished",
  permission_required: "needs_a_person", clarification_required: "needs_a_person", user_review_required: "needs_a_person",
  external_dependency: "waiting_or_blocked", authentication_required: "waiting_or_blocked",
  blocked_investigation: "waiting_or_blocked", validation_failed: "waiting_or_blocked",
  tool_or_environment_failure: "waiting_or_blocked", resource_limit: "waiting_or_blocked",
  user_pause: "directed_stop", user_cancelled: "directed_stop", superseded: "directed_stop",
  unknown: "uncertain",
  // Codes written by the existing goal telemetry collector before this extension.
  paused: "directed_stop", user_interruption: "directed_stop",
  blocked_question: "needs_a_person", scope_edit_denied: "needs_a_person",
});
export const STOP_REASONS = Object.freeze([
  "ready_for_review", "accepted", "plan_complete", "permission_required", "clarification_required", "user_review_required",
  "external_dependency", "authentication_required", "blocked_investigation", "validation_failed",
  "tool_or_environment_failure", "resource_limit", "user_pause", "user_cancelled", "superseded", "unknown",
]);
const DECLARED_REASONS = new Set(STOP_REASONS);
const TURN_STATUSES = new Set(["normal", "review_ready", "paused", "blocked", "aborted", "error"]);

/** Version 9 belongs to an independent collector. It remains the sole writer when installed. */
export function existingGoalStopCollector() {
  const file = workflowDatabasePath();
  if (!fs.existsSync(file)) return false;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return Boolean(db.prepare("SELECT 1 FROM schema_migrations WHERE version=9").get() &&
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='goal_stop_events'").get());
  } catch (error) {
    if (error instanceof Error && /no such table: schema_migrations/.test(error.message)) return false;
    throw error;
  } finally { db.close(); }
}

/** Extend the existing goal telemetry schema without taking over its global migration versions. */
export function migrateGoalStops(db) {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS goal_stop_events (
        sequence INTEGER PRIMARY KEY,
        goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL CHECK(length(CAST(session_id AS BLOB)) BETWEEN 1 AND 128),
        occurred_at TEXT NOT NULL,
        event_kind TEXT NOT NULL CHECK(event_kind IN ('execution_stop', 'turn_end')),
        reason_code TEXT NOT NULL CHECK(length(CAST(reason_code AS BLOB)) BETWEEN 1 AND 64),
        execution_state TEXT,
        execution_revision INTEGER CHECK(execution_revision IS NULL OR execution_revision > 0),
        dedupe_key TEXT NOT NULL UNIQUE CHECK(length(dedupe_key) = 64)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS goal_stop_events_time_idx ON goal_stop_events(occurred_at DESC, sequence DESC);
      CREATE INDEX IF NOT EXISTS goal_stop_events_goal_time_idx ON goal_stop_events(goal_id, occurred_at DESC, sequence DESC);
      CREATE TABLE IF NOT EXISTS goal_stop_event_sources (
        dedupe_key TEXT PRIMARY KEY REFERENCES goal_stop_events(dedupe_key) ON DELETE CASCADE,
        entry_id TEXT NOT NULL CHECK(length(CAST(entry_id AS BLOB)) BETWEEN 1 AND 128)
      ) STRICT;
    `);
    // Never assume a global schema_migrations version belongs to this module.
    const columns = new Set(db.prepare("PRAGMA table_info(goal_stop_events)").all().map((row) => row.name));
    if (["sequence", "goal_id", "session_id", "occurred_at", "event_kind", "reason_code", "dedupe_key"]
      .some((name) => !columns.has(name))) throw new Error("Incompatible goal stop telemetry schema");
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}

export function appendGoalStopEvent(event) {
  if (existingGoalStopCollector()) return false; // Do not double-count the same turn or override its reasons.
  if (!event || !/^[\w-]{1,128}$/.test(event.goalId) || !/^[\w-]{1,128}$/.test(event.sessionId)) throw new Error("Invalid goal/session identity");
  if (!/^[a-f0-9]{64}$/.test(event.id) || typeof event.occurredAt !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(event.occurredAt) ||
    !Number.isFinite(Date.parse(event.occurredAt))) throw new Error("Invalid stop event identity or time");
  if (event.entryId != null && !/^[\w-]{1,128}$/.test(event.entryId)) throw new Error("Invalid stop entry identity");
  const reasonCode = event.eventType === "execution_stop" && DECLARED_REASONS.has(event.reason) && event.turnStatus == null
    ? event.reason : event.eventType === "turn_end" && event.reason == null && TURN_STATUSES.has(event.turnStatus)
      ? `turn_${event.turnStatus}` : null;
  if (!reasonCode) throw new Error("Invalid stop event type/reason/status");
  const db = openWorkflowDatabase();
  try {
    migrateGoalStops(db); // Upgrade even when the base initializer was cached before /reload.
    db.exec("BEGIN IMMEDIATE");
    try {
      const inserted = Number(db.prepare(`INSERT OR IGNORE INTO goal_stop_events
        (goal_id, session_id, occurred_at, event_kind, reason_code, dedupe_key) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(event.goalId, event.sessionId, event.occurredAt, event.eventType, reasonCode, event.id).changes) > 0;
      if (event.entryId) db.prepare("INSERT OR IGNORE INTO goal_stop_event_sources(dedupe_key, entry_id) VALUES (?, ?)")
        .run(event.id, event.entryId);
      db.exec("COMMIT");
      return inserted;
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  } finally { db.close(); }
}

function project(row) {
  const turn = row.event_kind === "turn_end";
  const reason = turn ? null : row.reason_code;
  return {
    cursor: Number(row.sequence), id: row.dedupe_key, goalId: row.goal_id, sessionId: row.session_id,
    entryId: row.entry_id, occurredAt: row.occurred_at, eventType: row.event_kind,
    reason, turnStatus: turn ? row.reason_code.replace(/^turn_/, "") : null,
    category: reason == null ? null : STOP_CATEGORIES[reason] ?? "uncertain",
  };
}

export function listGoalStopEvents({ goalId, limit = 50, before } = {}) {
  if (goalId != null && !/^[\w-]{1,128}$/.test(goalId)) throw new Error("Invalid goal ID");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new Error("Limit must be 1–200");
  if (before != null && (!Number.isSafeInteger(before) || before < 1)) throw new Error("Invalid pagination cursor");
  const db = openWorkflowDatabase();
  try {
    migrateGoalStops(db);
    return db.prepare(`SELECT e.sequence, e.dedupe_key, e.goal_id, e.session_id, s.entry_id, e.occurred_at, e.event_kind, e.reason_code
      FROM goal_stop_events e LEFT JOIN goal_stop_event_sources s ON s.dedupe_key=e.dedupe_key
      WHERE (? IS NULL OR e.goal_id = ?) AND (? IS NULL OR e.sequence < ?)
      ORDER BY e.sequence DESC LIMIT ?`).all(goalId ?? null, goalId ?? null, before ?? null, before ?? null, limit).map(project);
  } finally { db.close(); }
}

export function summarizeGoalStops(goalId) {
  if (goalId != null && !/^[\w-]{1,128}$/.test(goalId)) throw new Error("Invalid goal ID");
  const db = openWorkflowDatabase();
  try {
    migrateGoalStops(db);
    return db.prepare(`SELECT event_kind, reason_code, COUNT(*) AS count FROM goal_stop_events
      WHERE (? IS NULL OR goal_id = ?) GROUP BY event_kind, reason_code ORDER BY count DESC, event_kind, reason_code`)
      .all(goalId ?? null, goalId ?? null).map((row) => ({ eventType: row.event_kind,
        reason: row.event_kind === "turn_end" ? null : row.reason_code,
        turnStatus: row.event_kind === "turn_end" ? row.reason_code.replace(/^turn_/, "") : null,
        category: row.event_kind === "turn_end" ? null : STOP_CATEGORIES[row.reason_code] ?? "uncertain", count: Number(row.count) }));
  } finally { db.close(); }
}
