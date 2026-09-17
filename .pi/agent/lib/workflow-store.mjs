import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const GOAL_INVARIANTS_VERSION = 3;

export function workflowStateRoot() {
  return process.env.PI_WORKFLOW_STATE_DIR
    ? path.resolve(process.env.PI_WORKFLOW_STATE_DIR)
    : process.env.PI_WORKFLOW_EVENT_STATE_DIR
      ? path.resolve(process.env.PI_WORKFLOW_EVENT_STATE_DIR)
      : path.join(os.homedir(), ".local/state/pi-workflow");
}

export function workflowDatabasePath() {
  return path.join(workflowStateRoot(), "workflow.db");
}

function ensurePermissions(databasePath) {
  const directory = path.dirname(databasePath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(directory, 0o700);
  for (const file of [databasePath, `${databasePath}-wal`, `${databasePath}-shm`]) {
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // WAL and SHM files are created lazily.
    }
  }
}

function initializeSchema(db) {
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS goals (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('creating', 'active', 'parked', 'done', 'error')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      repository_root TEXT NOT NULL,
      jj_workspace_root TEXT NOT NULL UNIQUE,
      jj_workspace_name TEXT NOT NULL,
      jj_change_id TEXT NOT NULL,
      jj_commit_id TEXT NOT NULL,
      jj_ancestry TEXT NOT NULL CHECK (jj_ancestry IN ('existing', 'independent', 'stacked')),
      pi_session_id TEXT UNIQUE,
      pi_cwd TEXT,
      cmux_workspace_id TEXT NOT NULL UNIQUE,
      cmux_surface_id TEXT
    ) STRICT;

    CREATE INDEX IF NOT EXISTS goals_status_updated_idx ON goals(status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS goals_change_idx ON goals(repository_root, jj_change_id);

    CREATE TABLE IF NOT EXISTS goal_external_runs (
      goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
      provider TEXT NOT NULL,
      run_id TEXT NOT NULL,
      status TEXT NOT NULL,
      url TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (provider, run_id)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS goal_external_runs_goal_idx ON goal_external_runs(goal_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS goal_progress (
      goal_id TEXT PRIMARY KEY REFERENCES goals(id) ON DELETE CASCADE,
      objective TEXT,
      current_step TEXT,
      next_action TEXT,
      blocker TEXT,
      updated_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS goal_tasks (
      id TEXT PRIMARY KEY,
      goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
      position INTEGER NOT NULL CHECK (position >= 0),
      text TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending', 'in_progress', 'completed')),
      origin TEXT NOT NULL CHECK (origin IN ('user', 'agent')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(goal_id, position)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS goal_tasks_goal_state_idx ON goal_tasks(goal_id, state, position);

    CREATE TABLE IF NOT EXISTS goal_decisions (
      id TEXT PRIMARY KEY,
      goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS goal_decisions_goal_created_idx ON goal_decisions(goal_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS workflow_events (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      timestamp TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      source_surface_id TEXT,
      type TEXT NOT NULL,
      data_json TEXT NOT NULL CHECK (json_valid(data_json))
    ) STRICT;

    CREATE INDEX IF NOT EXISTS workflow_events_workspace_sequence_idx ON workflow_events(workspace_id, sequence);
    CREATE INDEX IF NOT EXISTS workflow_events_timestamp_idx ON workflow_events(timestamp);
  `);
}

function enforceGoalInvariants(db) {
  const migrated = db.prepare("SELECT 1 FROM schema_migrations WHERE version = ?").get(GOAL_INVARIANTS_VERSION);
  const indexed = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'goals_single_active_idx'").get();
  if (migrated && indexed) return;

  db.exec("BEGIN IMMEDIATE");
  try {
    const active = db.prepare("SELECT id FROM goals WHERE status = 'active' ORDER BY updated_at DESC, id DESC").all();
    if (active.length > 1) {
      const keep = active[0].id;
      db.prepare("UPDATE goals SET status = 'parked', updated_at = ? WHERE status = 'active' AND id != ?")
        .run(new Date().toISOString(), keep);
    }
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS goals_single_active_idx ON goals(status) WHERE status = 'active'");
    db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)")
      .run(GOAL_INVARIANTS_VERSION, new Date().toISOString());
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function importLegacyGoal(db, value) {
  if (!value || value.version !== 1 || typeof value.id !== "string" || typeof value.name !== "string") return false;
  if (!value.jj || !value.pi || !value.cmux || typeof value.cmux.workspaceId !== "string") return false;
  const insertGoal = db.prepare(`
    INSERT INTO goals (
      id, name, slug, status, created_at, updated_at, repository_root,
      jj_workspace_root, jj_workspace_name, jj_change_id, jj_commit_id, jj_ancestry,
      pi_session_id, pi_cwd, cmux_workspace_id, cmux_surface_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      slug = excluded.slug,
      status = excluded.status,
      updated_at = excluded.updated_at,
      repository_root = excluded.repository_root,
      jj_workspace_root = excluded.jj_workspace_root,
      jj_workspace_name = excluded.jj_workspace_name,
      jj_change_id = excluded.jj_change_id,
      jj_commit_id = excluded.jj_commit_id,
      jj_ancestry = excluded.jj_ancestry,
      pi_session_id = excluded.pi_session_id,
      pi_cwd = excluded.pi_cwd,
      cmux_workspace_id = excluded.cmux_workspace_id,
      cmux_surface_id = excluded.cmux_surface_id
    WHERE excluded.updated_at > goals.updated_at
  `);
  insertGoal.run(
    value.id, value.name, value.slug, value.status, value.createdAt, value.updatedAt, value.repositoryRoot,
    value.jj.workspaceRoot, value.jj.workspaceName, value.jj.changeId, value.jj.commitId, value.jj.ancestry,
    value.pi.sessionId || null, value.pi.cwd || null, value.cmux.workspaceId, value.cmux.surfaceId || null,
  );
  const insertRun = db.prepare(`
    INSERT INTO goal_external_runs(goal_id, provider, run_id, status, url, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(provider, run_id) DO UPDATE SET
      goal_id = excluded.goal_id,
      status = excluded.status,
      url = excluded.url,
      updated_at = excluded.updated_at
    WHERE excluded.updated_at > goal_external_runs.updated_at
  `);
  for (const run of Array.isArray(value.externalRuns) ? value.externalRuns : []) {
    if (!run || typeof run.provider !== "string" || typeof run.id !== "string" || typeof run.status !== "string") continue;
    insertRun.run(value.id, run.provider, run.id, run.status, typeof run.url === "string" ? run.url : null, value.updatedAt);
  }
  return true;
}

function importLegacyEvent(db, value) {
  if (!value || value.version !== 1 || typeof value.id !== "string" || typeof value.timestamp !== "string") return false;
  if (typeof value.workspaceId !== "string" || typeof value.type !== "string" || !value.data || typeof value.data !== "object") return false;
  db.prepare(`
    INSERT OR IGNORE INTO workflow_events(event_id, timestamp, workspace_id, source_surface_id, type, data_json)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    value.id,
    value.timestamp,
    value.workspaceId,
    typeof value.sourceSurfaceId === "string" ? value.sourceSurfaceId : null,
    value.type,
    JSON.stringify(value.data),
  );
  return true;
}

function migrateLegacyJson(db) {
  const root = workflowStateRoot();
  const goals = path.join(root, "goals");
  const events = path.join(root, "events");
  const goalFiles = fs.existsSync(goals)
    ? fs.readdirSync(goals, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith(".json")).map((entry) => path.join(goals, entry.name))
    : [];
  const eventFiles = fs.existsSync(events)
    ? fs.readdirSync(events, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl")).map((entry) => path.join(events, entry.name))
    : [];
  if (!goalFiles.length && !eventFiles.length) return;

  const importedFiles = [];
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const file of goalFiles) {
      try {
        if (importLegacyGoal(db, JSON.parse(fs.readFileSync(file, "utf8")))) importedFiles.push(file);
      } catch {
        // Preserve malformed or conflicting legacy records for manual recovery.
      }
    }

    for (const file of eventFiles) {
      let complete = true;
      try {
        for (const line of fs.readFileSync(file, "utf8").split("\n")) {
          if (!line) continue;
          if (!importLegacyEvent(db, JSON.parse(line))) complete = false;
        }
        if (complete) importedFiles.push(file);
      } catch {
        // Preserve incomplete journals for manual recovery.
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  for (const file of importedFiles) {
    try {
      fs.unlinkSync(file);
    } catch {
      // Import is idempotent, so a later open can retry cleanup.
    }
  }
  for (const directory of [goals, events]) {
    try {
      fs.rmdirSync(directory);
    } catch {
      // Keep nonempty directories containing records that require recovery.
    }
  }
}

function migrateGoalPlans(db) {
  if (db.prepare("SELECT 1 FROM schema_migrations WHERE version = 4").get()) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS goal_plans (
        id TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL CHECK (revision > 0),
        state TEXT NOT NULL CHECK (state IN ('draft', 'active', 'deferred', 'completed', 'superseded')),
        content_json TEXT NOT NULL CHECK (json_valid(content_json)),
        approval_json TEXT CHECK (approval_json IS NULL OR json_valid(approval_json)),
        note TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(goal_id, id)
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS goal_plans_active_idx ON goal_plans(goal_id) WHERE state = 'active';
      CREATE TABLE IF NOT EXISTS goal_plan_phases (
        id TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL,
        plan_id TEXT NOT NULL,
        position INTEGER NOT NULL CHECK (position >= 0),
        title TEXT NOT NULL,
        acceptance TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'in_progress', 'blocked', 'completed', 'deferred')),
        dependencies_json TEXT NOT NULL CHECK (json_valid(dependencies_json)),
        note TEXT NOT NULL,
        UNIQUE(plan_id, position),
        UNIQUE(goal_id, id),
        FOREIGN KEY(goal_id, plan_id) REFERENCES goal_plans(goal_id, id) ON DELETE CASCADE
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS goal_plan_phases_current_idx
        ON goal_plan_phases(plan_id) WHERE state = 'in_progress';
      CREATE UNIQUE INDEX IF NOT EXISTS goal_tasks_goal_id_idx ON goal_tasks(goal_id, id);
      CREATE TABLE IF NOT EXISTS goal_task_phases (
        task_id TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL,
        phase_id TEXT NOT NULL,
        FOREIGN KEY(goal_id, task_id) REFERENCES goal_tasks(goal_id, id) ON DELETE CASCADE,
        FOREIGN KEY(goal_id, phase_id) REFERENCES goal_plan_phases(goal_id, id) ON DELETE CASCADE
      ) STRICT;
      CREATE TABLE IF NOT EXISTS goal_plan_revisions (
        plan_id TEXT NOT NULL REFERENCES goal_plans(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL,
        snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json)),
        source_json TEXT NOT NULL CHECK (json_valid(source_json)),
        reason TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(plan_id, revision)
      ) STRICT;
      INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (4, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
    `);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function migrateGoalLifecycle(db) {
  if (db.prepare("SELECT 1 FROM schema_migrations WHERE version = 5").get()) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!db.prepare("SELECT 1 FROM schema_migrations WHERE version = 5").get()) {
      db.exec(`
        ALTER TABLE goals ADD COLUMN pi_session_file TEXT;
        CREATE TABLE goal_runtimes (
          goal_id TEXT PRIMARY KEY REFERENCES goals(id) ON DELETE CASCADE,
          pid INTEGER NOT NULL, session_id TEXT NOT NULL, workspace_id TEXT NOT NULL
        ) STRICT;
        CREATE TABLE goal_resume_claims (
          goal_id TEXT PRIMARY KEY REFERENCES goals(id) ON DELETE CASCADE,
          operation_id TEXT NOT NULL UNIQUE, owner_pid INTEGER NOT NULL,
          busy INTEGER NOT NULL CHECK(busy IN (0, 1)),
          exhausted INTEGER NOT NULL DEFAULT 0 CHECK(exhausted IN (0, 1))
        ) STRICT;
        INSERT INTO schema_migrations(version, applied_at) VALUES (5, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
      `);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function migrateGoalHistory(db) {
  if (db.prepare("SELECT 1 FROM schema_migrations WHERE version = 6").get()) return;
  db.exec("BEGIN IMMEDIATE");
  try {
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
      INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (6, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
    `);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}

export function openWorkflowDatabase() {
  const databasePath = workflowDatabasePath();
  ensurePermissions(databasePath);
  const db = new DatabaseSync(databasePath);
  initializeSchema(db);
  ensurePermissions(databasePath);
  migrateLegacyJson(db);
  enforceGoalInvariants(db);
  migrateGoalPlans(db);
  migrateGoalLifecycle(db);
  migrateGoalHistory(db);
  return db;
}

export function appendWorkflowEvent(db, event) {
  const result = db.prepare(`
    INSERT OR IGNORE INTO workflow_events(event_id, timestamp, workspace_id, source_surface_id, type, data_json)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    event.id,
    event.timestamp,
    event.workspaceId,
    event.sourceSurfaceId || null,
    event.type,
    JSON.stringify(event.data),
  );
  if (Number(result.changes) > 0 && Number(result.lastInsertRowid) % 100 === 0) {
    db.prepare("DELETE FROM workflow_events WHERE timestamp < ?")
      .run(new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString());
  }
  return Number(result.changes) > 0;
}

export function latestWorkflowEventSequence(db, workspaceId) {
  const row = db.prepare("SELECT COALESCE(MAX(sequence), 0) AS sequence FROM workflow_events WHERE workspace_id = ?").get(workspaceId);
  return Number(row?.sequence || 0);
}

export function workflowEventsAfter(db, workspaceId, sequence, limit = 1000) {
  return db.prepare(`
    SELECT sequence, event_id, timestamp, workspace_id, source_surface_id, type, data_json
    FROM workflow_events
    WHERE workspace_id = ? AND sequence > ?
    ORDER BY sequence ASC
    LIMIT ?
  `).all(workspaceId, sequence, limit).map((row) => ({
    sequence: Number(row.sequence),
    event: {
      version: 1,
      id: row.event_id,
      timestamp: row.timestamp,
      workspaceId: row.workspace_id,
      ...(row.source_surface_id ? { sourceSurfaceId: row.source_surface_id } : {}),
      type: row.type,
      data: JSON.parse(row.data_json),
    },
  }));
}

function boundedRouteString(value, maximum, label) {
  if (typeof value !== "string") throw new Error(`${label} is required`);
  const trimmed = value.trim();
  if (!trimmed || Buffer.byteLength(trimmed, "utf8") > maximum || /\p{Cc}/u.test(trimmed)) {
    throw new Error(`Invalid ${label}`);
  }
  return trimmed;
}

export function routeExternalRunTransition(db, input) {
  const provider = boundedRouteString(input.provider, 64, "external-run provider").toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(provider)) throw new Error("Invalid external-run provider");
  const runId = boundedRouteString(input.runId, 256, "external-run ID");
  const status = boundedRouteString(input.status, 64, "external-run status");
  const url = typeof input.url === "string" && input.url.trim()
    ? boundedRouteString(input.url, 2048, "external-run URL")
    : undefined;
  if (url && !/^https?:\/\//i.test(url)) throw new Error("External-run URL must use HTTP or HTTPS");
  const goalId = typeof input.goalId === "string" ? input.goalId.trim() : undefined;
  const workspaceId = typeof input.workspaceId === "string" ? input.workspaceId.trim() : undefined;
  const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : undefined;
  const sourceSurfaceId = typeof input.sourceSurfaceId === "string" && input.sourceSurfaceId.trim()
    ? input.sourceSurfaceId.trim().slice(0, 128)
    : undefined;
  const timestamp = new Date().toISOString();

  db.exec("BEGIN IMMEDIATE");
  try {
    let goal = db.prepare(`
      SELECT goals.id, goals.name, goals.cmux_workspace_id
      FROM goal_external_runs
      JOIN goals ON goals.id = goal_external_runs.goal_id
      WHERE goal_external_runs.provider = ? AND goal_external_runs.run_id = ?
    `).get(provider, runId);
    if (!goal) {
      const selectors = [
        ["id", goalId],
        ["cmux_workspace_id", workspaceId],
        ["pi_session_id", sessionId],
      ];
      for (const [column, value] of selectors) {
        if (!value) continue;
        goal = db.prepare(`SELECT id, name, cmux_workspace_id FROM goals WHERE ${column} = ?`).get(value);
        if (goal) break;
      }
    }
    if (!goal) {
      db.exec("ROLLBACK");
      return { routed: false, changed: false, reason: "goal-not-found" };
    }

    const previous = db.prepare(`
      SELECT status, url FROM goal_external_runs WHERE provider = ? AND run_id = ?
    `).get(provider, runId);
    const effectiveUrl = url ?? previous?.url ?? undefined;
    const changed = !previous || previous.status !== status || (previous.url || undefined) !== effectiveUrl;
    db.prepare(`
      INSERT INTO goal_external_runs(goal_id, provider, run_id, status, url, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(provider, run_id) DO UPDATE SET
        status = excluded.status,
        url = excluded.url,
        updated_at = excluded.updated_at
    `).run(goal.id, provider, runId, status, effectiveUrl || null, timestamp);

    let event;
    if (changed) {
      event = {
        version: 1,
        id: crypto.randomUUID(),
        timestamp,
        workspaceId: goal.cmux_workspace_id,
        ...(sourceSurfaceId ? { sourceSurfaceId } : {}),
        type: "external-run-status",
        data: {
          provider,
          runId,
          status,
          goalId: goal.id,
          ...(effectiveUrl ? { url: effectiveUrl } : {}),
        },
      };
      appendWorkflowEvent(db, event);
    }
    db.exec("COMMIT");
    return {
      routed: true,
      changed,
      goalId: goal.id,
      goalName: goal.name,
      workspaceId: goal.cmux_workspace_id,
      ...(event ? { event } : {}),
    };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  }
}
