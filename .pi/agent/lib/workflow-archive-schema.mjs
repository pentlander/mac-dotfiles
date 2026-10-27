// A reloaded goal extension can use a database opener cached before this table existed.
// Keep the additive schema available to both current and reloaded consumers.
export function ensureGoalArchiveSchema(db) {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'goal_archives'").get()) return;
  db.exec(`CREATE TABLE IF NOT EXISTS goal_archives (
    goal_id TEXT PRIMARY KEY REFERENCES goals(id) ON DELETE CASCADE,
    state TEXT NOT NULL CHECK (state IN ('archiving', 'archived')),
    original_status TEXT NOT NULL CHECK (original_status IN ('creating', 'active', 'parked', 'done', 'error')),
    started_at TEXT NOT NULL,
    archived_at TEXT,
    tip_change_id TEXT,
    tip_commit_id TEXT,
    removal_path TEXT,
    root_dev INTEGER,
    root_ino INTEGER
  ) STRICT`);
}
