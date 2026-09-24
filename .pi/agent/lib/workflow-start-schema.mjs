// Kept separate from the older handoff schema module: Pi can retain .mjs imports
// across /reload, so a new export on that cached module would be unavailable.
// Other workflow modules already own schema versions 9–14.
export function migrateGoalStartDescriptions(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS goal_start_descriptions (
      goal_id TEXT PRIMARY KEY REFERENCES goals(id) ON DELETE CASCADE,
      description TEXT NOT NULL CHECK(length(CAST(description AS BLOB)) BETWEEN 1 AND 4000),
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS goal_start_kickoffs (
      goal_id TEXT PRIMARY KEY REFERENCES goal_start_descriptions(goal_id) ON DELETE CASCADE,
      session_id TEXT NOT NULL,
      claimed_at TEXT NOT NULL
    ) STRICT;
  `);
}
