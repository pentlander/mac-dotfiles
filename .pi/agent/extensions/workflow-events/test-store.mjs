import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  appendWorkflowEvent,
  latestWorkflowEventSequence,
  openWorkflowDatabase,
  workflowDatabasePath,
  workflowEventsAfter,
} from "../../lib/workflow-store.mjs";

test("one SQLite database migrates legacy goals and event journals", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-store-"));
  const oldRoot = process.env.PI_WORKFLOW_STATE_DIR;
  process.env.PI_WORKFLOW_STATE_DIR = root;
  try {
    const goals = path.join(root, "goals");
    const events = path.join(root, "events");
    fs.mkdirSync(goals, { recursive: true });
    fs.mkdirSync(events, { recursive: true });
    const now = new Date().toISOString();
    fs.writeFileSync(path.join(goals, "goal-1.json"), JSON.stringify({
      version: 1,
      id: "goal-1",
      name: "Migrated goal",
      slug: "migrated-goal",
      status: "active",
      createdAt: now,
      updatedAt: now,
      repositoryRoot: "/tmp/repository",
      jj: {
        workspaceRoot: "/tmp/repository",
        workspaceName: "default",
        changeId: "change1",
        commitId: "commit1",
        ancestry: "existing",
      },
      pi: { sessionId: "session-1", cwd: "/tmp/repository" },
      cmux: { workspaceId: "workspace-1", surfaceId: "surface-1" },
      externalRuns: [{ provider: "buildkite", id: "run-1", status: "running" }],
    }));
    fs.writeFileSync(path.join(events, "workspace-1.jsonl"), `${JSON.stringify({
      version: 1,
      id: "event-1",
      timestamp: now,
      workspaceId: "workspace-1",
      sourceSurfaceId: "surface-shell",
      type: "jj-state-changed",
      data: { reason: "edit", changeId: "change1", commitId: "commit1" },
    })}\n`);

    const db = openWorkflowDatabase();
    try {
      assert.equal(db.prepare("SELECT COUNT(*) AS count FROM goals").get().count, 1);
      assert.equal(db.prepare("SELECT COUNT(*) AS count FROM goal_external_runs").get().count, 1);
      assert.equal(latestWorkflowEventSequence(db, "workspace-1"), 1);
      assert.equal(workflowEventsAfter(db, "workspace-1", 0)[0].event.id, "event-1");
      assert.equal(appendWorkflowEvent(db, {
        version: 1,
        id: "event-2",
        timestamp: now,
        workspaceId: "workspace-1",
        type: "pr-created",
        data: { repository: "owner/repo", number: 2 },
      }), true);
      assert.equal(latestWorkflowEventSequence(db, "workspace-1"), 2);
    } finally {
      db.close();
    }

    assert.equal(fs.existsSync(goals), false);
    assert.equal(fs.existsSync(events), false);
    assert.equal(fs.statSync(root).mode & 0o777, 0o700);
    assert.equal(fs.statSync(workflowDatabasePath()).mode & 0o777, 0o600);

    const reopened = openWorkflowDatabase();
    try {
      assert.equal(reopened.prepare("SELECT COUNT(*) AS count FROM workflow_events").get().count, 2);
    } finally {
      reopened.close();
    }
  } finally {
    if (oldRoot === undefined) delete process.env.PI_WORKFLOW_STATE_DIR;
    else process.env.PI_WORKFLOW_STATE_DIR = oldRoot;
  }
});
