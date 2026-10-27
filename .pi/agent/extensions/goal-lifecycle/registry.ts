import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openWorkflowDatabase, workflowDatabasePath, workflowStateRoot } from "../../lib/workflow-store.mjs";
import { ensureGoalArchiveSchema } from "../../lib/workflow-archive-schema.mjs";

export type GoalStatus = "creating" | "active" | "parked" | "done" | "error";
export type GoalAncestry = "existing" | "independent" | "stacked";

export interface ExternalRunRef {
  provider: string;
  id: string;
  status: string;
  url?: string;
}

export interface GoalRecord {
  version: 1;
  id: string;
  name: string;
  slug: string;
  status: GoalStatus;
  createdAt: string;
  updatedAt: string;
  repositoryRoot: string;
  jj: {
    workspaceRoot: string;
    workspaceName: string;
    changeId: string;
    commitId: string;
    ancestry: GoalAncestry;
  };
  pi: {
    sessionId?: string;
    sessionFile?: string;
    cwd?: string;
  };
  cmux: {
    workspaceId: string;
    surfaceId?: string;
  };
  externalRuns: ExternalRunRef[];
  archive?: { state: "archiving" | "archived"; originalStatus: GoalStatus; startedAt: string; archivedAt?: string;
    tip?: { changeId: string; commitId: string };
    removal?: { path: string; dev: number; ino: number } };
}

const GOAL_STATUSES = new Set<GoalStatus>(["creating", "active", "parked", "done", "error"]);
const GOAL_ANCESTRIES = new Set<GoalAncestry>(["existing", "independent", "stacked"]);

type GoalRow = Record<string, string | number | bigint | Uint8Array | null>;

function boundedString(value: unknown, maximum: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || Buffer.byteLength(trimmed, "utf8") > maximum || /\p{Cc}/u.test(trimmed)) return undefined;
  return trimmed;
}

export function slugifyGoalName(name: string): string {
  const slug = name.normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return slug || "goal";
}

export function validateGoal(value: unknown): GoalRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Partial<GoalRecord>;
  const id = boundedString(candidate.id, 128);
  const name = boundedString(candidate.name, 80);
  const slug = boundedString(candidate.slug, 64);
  const createdAt = boundedString(candidate.createdAt, 64);
  const updatedAt = boundedString(candidate.updatedAt, 64);
  const repositoryRoot = boundedString(candidate.repositoryRoot, 4096);
  const status = candidate.status;
  const jj = candidate.jj;
  const pi = candidate.pi;
  const cmux = candidate.cmux;
  if (candidate.version !== 1 || !id || !/^[A-Za-z0-9_-]+$/.test(id) || !name || !slug || !/^[a-z0-9][a-z0-9-]*$/.test(slug) || !createdAt || !updatedAt || !repositoryRoot || !path.isAbsolute(repositoryRoot)) return null;
  if (!status || !GOAL_STATUSES.has(status)) return null;
  if (!jj || !pi || !cmux) return null;
  const workspaceRoot = boundedString(jj.workspaceRoot, 4096);
  const workspaceName = boundedString(jj.workspaceName, 128);
  const changeId = boundedString(jj.changeId, 128);
  const commitId = boundedString(jj.commitId, 128);
  const ancestry = jj.ancestry;
  const workspaceId = boundedString(cmux.workspaceId, 128);
  if (!workspaceRoot || !path.isAbsolute(workspaceRoot) || !workspaceName || !changeId || !commitId || !ancestry || !GOAL_ANCESTRIES.has(ancestry) || !workspaceId) return null;

  const sessionId = boundedString(pi.sessionId, 128);
  const cwd = boundedString(pi.cwd, 4096);
  const sessionFile = boundedString(pi.sessionFile, 4096);
  if (sessionFile && !path.isAbsolute(sessionFile)) return null;
  const surfaceId = boundedString(cmux.surfaceId, 128);
  const archive = candidate.archive;
  if (archive && (!["archiving", "archived"].includes(archive.state) || !GOAL_STATUSES.has(archive.originalStatus)
    || !boundedString(archive.startedAt, 64) || (archive.archivedAt && !boundedString(archive.archivedAt, 64))
    || (archive.tip && (!/^[k-z]{32}$/.test(archive.tip.changeId) || !/^[0-9a-f]{40}$/.test(archive.tip.commitId)))
    || (archive.removal && (!path.isAbsolute(archive.removal.path) || !Number.isSafeInteger(archive.removal.dev)
      || !Number.isSafeInteger(archive.removal.ino) || archive.removal.dev < 0 || archive.removal.ino < 0)))) return null;
  const externalRuns: ExternalRunRef[] = [];
  if (Array.isArray(candidate.externalRuns)) {
    for (const raw of candidate.externalRuns.slice(0, 50)) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const run = raw as Partial<ExternalRunRef>;
      const provider = boundedString(run.provider, 64);
      const runId = boundedString(run.id, 256);
      const runStatus = boundedString(run.status, 64);
      const url = boundedString(run.url, 2048);
      if (provider && runId && runStatus) externalRuns.push({ provider, id: runId, status: runStatus, ...(url ? { url } : {}) });
    }
  }

  return {
    version: 1,
    id,
    name,
    slug,
    status,
    createdAt,
    updatedAt,
    repositoryRoot,
    jj: { workspaceRoot, workspaceName, changeId, commitId, ancestry },
    pi: { ...(sessionId ? { sessionId } : {}), ...(sessionFile ? { sessionFile } : {}), ...(cwd ? { cwd } : {}) },
    cmux: { workspaceId, ...(surfaceId ? { surfaceId } : {}) },
    externalRuns,
    ...(archive ? { archive } : {}),
  };
}

function stringColumn(row: GoalRow, key: string): string {
  const value = row[key];
  return typeof value === "string" ? value : "";
}

function nullableStringColumn(row: GoalRow, key: string): string | undefined {
  const value = row[key];
  return typeof value === "string" && value ? value : undefined;
}

function goalFromRow(db: DatabaseSync, row: GoalRow): GoalRecord | null {
  ensureGoalArchiveSchema(db);
  const archive = db.prepare("SELECT state, original_status, started_at, archived_at, tip_change_id, tip_commit_id, removal_path, root_dev, root_ino FROM goal_archives WHERE goal_id = ?")
    .get(stringColumn(row, "id")) as GoalRow | undefined;
  const runs = db.prepare(`
    SELECT provider, run_id, status, url
    FROM goal_external_runs
    WHERE goal_id = ?
    ORDER BY updated_at DESC
    LIMIT 50
  `).all(stringColumn(row, "id")) as GoalRow[];
  return validateGoal({
    version: 1,
    id: stringColumn(row, "id"),
    name: stringColumn(row, "name"),
    slug: stringColumn(row, "slug"),
    status: stringColumn(row, "status"),
    createdAt: stringColumn(row, "created_at"),
    updatedAt: stringColumn(row, "updated_at"),
    repositoryRoot: stringColumn(row, "repository_root"),
    jj: {
      workspaceRoot: stringColumn(row, "jj_workspace_root"),
      workspaceName: stringColumn(row, "jj_workspace_name"),
      changeId: stringColumn(row, "jj_change_id"),
      commitId: stringColumn(row, "jj_commit_id"),
      ancestry: stringColumn(row, "jj_ancestry"),
    },
    pi: {
      sessionId: nullableStringColumn(row, "pi_session_id"),
      sessionFile: nullableStringColumn(row, "pi_session_file"),
      cwd: nullableStringColumn(row, "pi_cwd"),
    },
    cmux: {
      workspaceId: stringColumn(row, "cmux_workspace_id"),
      surfaceId: nullableStringColumn(row, "cmux_surface_id"),
    },
    externalRuns: runs.map((run) => ({
      provider: stringColumn(run, "provider"),
      id: stringColumn(run, "run_id"),
      status: stringColumn(run, "status"),
      ...(nullableStringColumn(run, "url") ? { url: nullableStringColumn(run, "url") } : {}),
    })),
    ...(archive ? { archive: { state: stringColumn(archive, "state"), originalStatus: stringColumn(archive, "original_status"),
      startedAt: stringColumn(archive, "started_at"), archivedAt: nullableStringColumn(archive, "archived_at"),
      ...(nullableStringColumn(archive, "tip_change_id") && nullableStringColumn(archive, "tip_commit_id") ? {
        tip: { changeId: stringColumn(archive, "tip_change_id"), commitId: stringColumn(archive, "tip_commit_id") },
      } : {}),
      ...(nullableStringColumn(archive, "removal_path") && archive.root_dev != null && archive.root_ino != null ? {
        removal: { path: stringColumn(archive, "removal_path"), dev: Number(archive.root_dev), ino: Number(archive.root_ino) },
      } : {}) } } : {}),
  });
}

function writeGoalToDatabase(db: DatabaseSync, goal: GoalRecord): void {
  if (goal.status === "active") {
    db.prepare("UPDATE goals SET status = 'parked', updated_at = ? WHERE status = 'active' AND id != ?")
      .run(goal.updatedAt, goal.id);
  }
  db.prepare(`
    INSERT INTO goals (
      id, name, slug, status, created_at, updated_at, repository_root,
      jj_workspace_root, jj_workspace_name, jj_change_id, jj_commit_id, jj_ancestry,
      pi_session_id, pi_session_file, pi_cwd, cmux_workspace_id, cmux_surface_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      pi_session_file = excluded.pi_session_file,
      pi_cwd = excluded.pi_cwd,
      cmux_workspace_id = excluded.cmux_workspace_id,
      cmux_surface_id = excluded.cmux_surface_id
  `).run(
    goal.id, goal.name, goal.slug, goal.status, goal.createdAt, goal.updatedAt, goal.repositoryRoot,
    goal.jj.workspaceRoot, goal.jj.workspaceName, goal.jj.changeId, goal.jj.commitId, goal.jj.ancestry,
    goal.pi.sessionId || null, goal.pi.sessionFile || null, goal.pi.cwd || null, goal.cmux.workspaceId, goal.cmux.surfaceId || null,
  );
  db.prepare("DELETE FROM goal_external_runs WHERE goal_id = ?").run(goal.id);
  const insertRun = db.prepare(`
    INSERT INTO goal_external_runs(goal_id, provider, run_id, status, url, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  for (const run of goal.externalRuns) {
    insertRun.run(goal.id, run.provider, run.id, run.status, run.url || null, goal.updatedAt);
  }
}

export function listGoals(): GoalRecord[] {
  const db = openWorkflowDatabase();
  try {
    const rows = db.prepare("SELECT * FROM goals ORDER BY updated_at DESC").all() as GoalRow[];
    return rows.map((row) => goalFromRow(db, row)).filter((goal): goal is GoalRecord => Boolean(goal));
  } finally {
    db.close();
  }
}

export function readGoal(id: string): GoalRecord | null {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return null;
  const db = openWorkflowDatabase();
  try {
    const row = db.prepare("SELECT * FROM goals WHERE id = ?").get(id) as GoalRow | undefined;
    return row ? goalFromRow(db, row) : null;
  } finally {
    db.close();
  }
}

export function writeGoal(goal: GoalRecord): GoalRecord {
  const validated = validateGoal(goal);
  if (!validated) throw new Error("Refusing to write an invalid goal record");
  const db = openWorkflowDatabase();
  db.exec("BEGIN IMMEDIATE");
  try {
    writeGoalToDatabase(db, validated);
    db.exec("COMMIT");
    return validated;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  } finally {
    db.close();
  }
}

export function deleteDoneGoal(id: string): boolean {
  const db = openWorkflowDatabase();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = db.prepare("DELETE FROM goals WHERE id = ? AND status = 'done'").run(id);
    db.exec("COMMIT");
    return Number(result.changes) === 1;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  } finally {
    db.close();
  }
}

export function deleteArchivedDoneGoal(id: string, updatedAt: string, workspaceRoot: string): boolean {
  const db = openWorkflowDatabase();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = db.prepare(`DELETE FROM goals WHERE id = ? AND status = 'done'
      AND updated_at = ? AND jj_workspace_root = ?
      AND EXISTS (SELECT 1 FROM goal_archives WHERE goal_id = goals.id AND state = 'archived')`)
      .run(id, updatedAt, workspaceRoot);
    db.exec("COMMIT");
    return Number(result.changes) === 1;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  } finally { db.close(); }
}

export function updateGoal(id: string, update: (goal: GoalRecord) => GoalRecord): GoalRecord | null {
  const db = openWorkflowDatabase();
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db.prepare("SELECT * FROM goals WHERE id = ?").get(id) as GoalRow | undefined;
    if (!row) {
      db.exec("ROLLBACK");
      return null;
    }
    const current = goalFromRow(db, row);
    if (!current) throw new Error("Stored goal failed validation");
    const next = validateGoal(update(current));
    if (!next || next.id !== id) throw new Error("Refusing to write an invalid goal update");
    writeGoalToDatabase(db, next);
    db.exec("COMMIT");
    return next;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  } finally {
    db.close();
  }
}

export function findGoal(selector: string, goals = listGoals()): GoalRecord | null {
  const wanted = selector.trim().toLowerCase();
  if (!wanted) return null;
  const exact = goals.find((goal) => goal.id.toLowerCase() === wanted || goal.name.toLowerCase() === wanted);
  if (exact) return exact;
  const matches = goals.filter((goal) => goal.id.toLowerCase().startsWith(wanted));
  return matches.length === 1 ? matches[0] : null;
}

export function goalForContext(goalId: string | undefined, workspaceId: string | undefined, sessionId: string | undefined,
  includeArchived = false): GoalRecord | null {
  const db = openWorkflowDatabase();
  try {
    if (sessionId) {
      const row = db.prepare("SELECT * FROM goals WHERE pi_session_id = ?").get(sessionId) as GoalRow | undefined;
      if (row) { const goal = goalFromRow(db, row); return goal?.archive && !includeArchived ? null : goal; }
    }
    for (const [column, value] of [["id", goalId], ["cmux_workspace_id", workspaceId]] as const) {
      if (!value) continue;
      const row = db.prepare(`SELECT * FROM goals WHERE ${column} = ?`).get(value) as GoalRow | undefined;
      if (!row) continue;
      const goal = goalFromRow(db, row);
      if (!goal || (goal.archive && !includeArchived)) return null;
      if (goal.pi.sessionId) return goal.pi.sessionId === sessionId ? goal : null;
      return goalId === goal.id ? goal : null;
    }
    return null;
  } finally {
    db.close();
  }
}

export function goalWorkspacesRoot(): string {
  return process.env.PI_GOAL_WORKSPACES_DIR
    ? path.resolve(process.env.PI_GOAL_WORKSPACES_DIR)
    : path.join(os.homedir(), "workspaces");
}

export function deriveWorkspaceDestination(repositoryRoot: string, slug: string, id: string): string {
  const repository = slugifyGoalName(path.basename(repositoryRoot));
  const base = path.join(goalWorkspacesRoot(), repository);
  const reserved = new Set(listGoals().map((goal) => path.resolve(goal.jj.workspaceRoot)));
  const occupied = (candidate: string) => fs.existsSync(candidate) || reserved.has(path.resolve(candidate));
  const preferred = path.join(base, slug);
  if (!occupied(preferred)) return preferred;
  const suffixed = path.join(base, `${slug}-${id.slice(0, 8)}`);
  if (!occupied(suffixed)) return suffixed;
  const unique = path.join(base, `${slug}-${id}`);
  if (!occupied(unique)) return unique;
  throw new Error("No unused goal workspace destination is available");
}

export { workflowDatabasePath, workflowStateRoot };
