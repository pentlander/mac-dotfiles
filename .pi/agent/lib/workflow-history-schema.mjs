// Keep this migration separate: Pi reloads TS consumers but can retain native
// .mjs initializers. Recovery consumers also invoke it on their open connection.
export function migrateGoalHistory(db) {
  if (db.prepare("SELECT 1 FROM schema_migrations WHERE version = 6").get()) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!db.prepare("SELECT 1 FROM schema_migrations WHERE version = 6").get()) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS goal_history_sessions (
          goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
          session_id TEXT NOT NULL, file_path TEXT NOT NULL, leaf_id TEXT,
          updated_at TEXT NOT NULL,
          PRIMARY KEY(goal_id, session_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS goal_findings (
          id TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
          revision INTEGER NOT NULL CHECK(revision > 0),
          text TEXT NOT NULL, refs_json TEXT NOT NULL CHECK(json_valid(refs_json)),
          source_session_id TEXT NOT NULL, source_entry_id TEXT,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS goal_findings_goal_idx ON goal_findings(goal_id, updated_at DESC);
        INSERT OR IGNORE INTO goal_history_sessions(goal_id, session_id, file_path, leaf_id, updated_at)
          SELECT id, pi_session_id, pi_session_file, NULL, updated_at FROM goals
          WHERE pi_session_id IS NOT NULL AND pi_session_file IS NOT NULL;
        INSERT INTO schema_migrations(version, applied_at) VALUES (6, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
      `);
    }
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}
