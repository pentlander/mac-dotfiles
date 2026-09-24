// Consumers also invoke these migrations: /reload can retain an older .mjs database initializer.
export function migrateGoalHandoffs(db) {
  if (!db.prepare("SELECT 1 FROM schema_migrations WHERE version = 7").get()) {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (!db.prepare("SELECT 1 FROM schema_migrations WHERE version = 7").get()) {
        db.exec(`
          CREATE TABLE goal_handoffs (
            goal_id TEXT PRIMARY KEY REFERENCES goals(id) ON DELETE CASCADE,
            source_goal_id TEXT NOT NULL,
            source_session_id TEXT NOT NULL,
            source_entry_id TEXT,
            data_json TEXT NOT NULL CHECK(json_valid(data_json) AND length(CAST(data_json AS BLOB)) <= 8192),
            created_at TEXT NOT NULL
          ) STRICT;
          INSERT INTO schema_migrations(version, applied_at) VALUES (7, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
        `);
      }
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  if (!db.prepare("SELECT 1 FROM schema_migrations WHERE version = 8").get()) {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (!db.prepare("SELECT 1 FROM schema_migrations WHERE version = 8").get()) {
        db.exec(`
          CREATE TABLE goal_handoff_kickoffs (
            goal_id TEXT PRIMARY KEY REFERENCES goal_handoffs(goal_id) ON DELETE CASCADE,
            session_id TEXT NOT NULL,
            claimed_at TEXT NOT NULL
          ) STRICT;
          INSERT INTO schema_migrations(version, applied_at) VALUES (8, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
        `);
      }
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
}
