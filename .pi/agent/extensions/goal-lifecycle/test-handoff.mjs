import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createJiti } from '/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.mjs';
const root = '/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent';
const jiti = createJiti(import.meta.url, { alias: { typebox: `${root}/node_modules/typebox/build/index.mjs` } });
const handoff = await jiti.import('./handoff.ts');
const registry = await jiti.import('./registry.ts');
const { openWorkflowDatabase } = await import('../../lib/workflow-store.mjs');
const { migrateGoalHandoffs } = await import('../../lib/workflow-handoff-schema.mjs');
const { parseArgs } = await import(`${root}/dist/cli/args.js`);
const { AgentSession } = await import(`${root}/dist/index.js`);

function fixture(t) {
  const dir = fs.mkdtempSync('/tmp/pi-handoff-'); const previous = process.env.PI_WORKFLOW_STATE_DIR;
  process.env.PI_WORKFLOW_STATE_DIR = dir;
  t.after(() => { if (previous === undefined) delete process.env.PI_WORKFLOW_STATE_DIR; else process.env.PI_WORKFLOW_STATE_DIR = previous; fs.rmSync(dir, { recursive: true, force: true }); });
  function goal(id) {
    return registry.writeGoal({ version: 1, id, name: id, slug: id, status: 'parked', createdAt: '2026-01-01', updatedAt: '2026-01-01', repositoryRoot: dir,
      jj: { workspaceRoot: path.join(dir, id), workspaceName: id, changeId: id, commitId: id, ancestry: 'stacked' },
      pi: { sessionId: `${id}-session`, cwd: dir }, cmux: { workspaceId: `${id}-workspace` }, externalRuns: [] });
  }
  const parent = goal('parent'), child = goal('child');
  const source = { sourceGoalId: parent.id, sourceSessionId: parent.pi.sessionId, sourceEntryId: 'source-entry' };
  const data = { objective: 'Compare selectors', context: 'Measured metadata only', constraints: ['No approved model budget'], nextAction: 'Prepare a draft for review', references: ['README.md'] };
  function runtime(selected = child, send) {
    const events = new Map(), commands = new Map(), sent = [], notices = [];
    const state = { selected, idle: true, queued: false };
    const ctx = { hasUI: true, isIdle: () => state.idle, hasPendingMessages: () => state.queued,
      sessionManager: { getSessionId: () => state.selected.pi.sessionId }, ui: { notify: (...args) => notices.push(args) } };
    const pi = { on: (name, fn) => events.set(name, fn), registerCommand: (name, command) => commands.set(name, command),
      sendUserMessage: (text, options) => { sent.push([text, options]); send?.(text, options); } };
    handoff.registerGoalHandoff(pi, () => state.selected);
    return { state, ctx, sent, notices, commands, fire: (name, event = {}) => events.get(name)?.(event, ctx),
      start: () => commands.get('goal-handoff-start').handler('', ctx),
      context: messages => events.get('context')({ messages }, ctx).messages };
  }
  return { dir, parent, child, source, data, runtime };
}

test('handoff is durable and immutable, survives parent deletion, and cascades with child deletion', t => {
  const f = fixture(t); handoff.saveGoalHandoff(f.child.id, f.data, f.source);
  assert.deepEqual(handoff.readGoalHandoff(f.child.id).data, f.data);
  assert.throws(() => handoff.saveGoalHandoff(f.child.id, { objective: 'overwrite' }, f.source));
  assert.equal(handoff.claimGoalHandoffKickoff(f.child.id, f.child.pi.sessionId), true);
  const db = openWorkflowDatabase();
  try {
    db.prepare('DELETE FROM goals WHERE id=?').run(f.parent.id);
    assert.deepEqual(handoff.readGoalHandoff(f.child.id).data, f.data);
    db.prepare('DELETE FROM goals WHERE id=?').run(f.child.id);
    assert.equal(db.prepare('SELECT count(*) AS n FROM goal_handoffs').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM goal_handoff_kickoffs').get().n, 0);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { db.close(); }
});

test('handoff validates UTF-8 field/list/total bounds and rejects malformed data without truncation', () => {
  for (const value of [null, [], {}, { objective: '' }, { objective: 'x\u0000y' }, { objective: 'é'.repeat(501) },
    { objective: 'x', secret: 'unknown' }, { objective: 'x', constraints: Array(9).fill('a') }, { objective: 'x', references: [42] },
    { objective: 'x'.repeat(1000), context: 'y'.repeat(4000), constraints: Array(8).fill('z'.repeat(500)) }]) {
    assert.throws(() => handoff.validateHandoff(value));
  }
  assert.deepEqual(handoff.validateHandoff({ objective: ' é\r\n猫 ' }), { objective: 'é\n猫' });
});

test('new child automatically gets one bounded context snapshot, without persisted duplicate messages', async t => {
  const f = fixture(t); handoff.saveGoalHandoff(f.child.id, f.data, f.source); const app = f.runtime();
  await app.fire('session_start'); assert.match(app.notices[0][0], /handoff is available/);
  let messages = [{ role: 'user', content: 'Start', timestamp: 1 }];
  for (let i = 0; i < 3; i++) messages = app.context(messages);
  assert.equal(messages.length, 2); assert.equal(messages[1].customType, 'goal-fork-handoff');
  assert.match(messages[1].content, /Compare selectors/); assert.match(messages[1].content, /not a conversation clone or new user approval/);
  assert.ok(Buffer.byteLength(messages[1].content) < 12000); assert.equal(app.sent.length, 0);
  // Switching away removes the old handoff; the parent never receives the child's payload.
  app.state.selected = f.parent; assert.equal(app.context(messages).length, 1);
  app.state.selected = f.child; assert.equal(app.context([]).length, 1);
  const reloaded = f.runtime(); assert.equal(reloaded.context([])[0].content, messages[1].content);
});

test('CLI kickoff command dispatches a turn once; reload, resume and duplicate startup messages never replay it', async t => {
  const f = fixture(t); handoff.saveGoalHandoff(f.child.id, f.data, f.source);
  const app = f.runtime();
  const args = parseArgs(['--name', 'Child', '--', '/goal-handoff-start']); assert.deepEqual(args.messages, ['/goal-handoff-start']);
  const failures = [];
  const session = { prompt: AgentSession.prototype.prompt, _tryExecuteExtensionCommand: AgentSession.prototype._tryExecuteExtensionCommand,
    _extensionRunner: { getCommand: name => app.commands.get(name), createCommandContext: () => app.ctx, emitError: e => failures.push(e),
      hasHandlers: () => { throw Error('Unexpected model path for the startup command'); } } };
  // InteractiveMode.run feeds CLI initial messages through prompt() with default command dispatch.
  await AgentSession.prototype.prompt.call(session, args.messages[0]);
  assert.equal(app.sent.length, 1); assert.equal(app.sent[0][0], handoff.HANDOFF_KICKOFF);
  assert.deepEqual(app.sent[0][1], { expandPromptTemplates: false }); assert.deepEqual(failures, []);
  const db = openWorkflowDatabase(); try { assert.equal(db.prepare('SELECT count(*) AS n FROM goal_handoff_kickoffs').get().n, 1); } finally { db.close(); }
  await app.start(); assert.equal(app.sent.length, 1);
  for (const reason of ['reload', 'resume']) {
    const next = f.runtime(); await next.fire('session_start', { reason }); await next.start();
    assert.equal(next.sent.length, 0); assert.match(next.notices.at(-1)[0], /already attempted/);
  }
});

test('kickoff claim exists before dispatch; a throwing or uncertain dispatch is never retried', async t => {
  const f = fixture(t); handoff.saveGoalHandoff(f.child.id, f.data, f.source);
  const app = f.runtime(f.child, () => {
    const db = openWorkflowDatabase(); try { assert.equal(db.prepare('SELECT count(*) AS n FROM goal_handoff_kickoffs').get().n, 1); } finally { db.close(); }
    throw Error('PRIVATE');
  });
  await app.start(); assert.match(app.notices.at(-1)[0], /could not be confirmed/);
  await f.runtime().start(); assert.equal(app.sent.length, 1); assert.doesNotMatch(JSON.stringify(app.notices), /PRIVATE/);
});

test('empty, busy, unbound and noninteractive sessions cannot claim or start a handoff turn', async t => {
  const f = fixture(t); const app = f.runtime(); await app.start(); assert.equal(app.sent.length, 0);
  handoff.saveGoalHandoff(f.child.id, f.data, f.source);
  app.state.idle = false; await app.start(); app.state.idle = true;
  app.state.queued = true; await app.start(); app.state.queued = false;
  app.ctx.hasUI = false; await app.start(); app.ctx.hasUI = true;
  const db = openWorkflowDatabase(); try { assert.equal(db.prepare('SELECT count(*) AS n FROM goal_handoff_kickoffs').get().n, 0); } finally { db.close(); }
  assert.throws(() => handoff.claimGoalHandoffKickoff(f.child.id, f.parent.pi.sessionId), /bound child/);
  assert.equal(app.sent.length, 0); await app.start(); assert.equal(app.sent.length, 1);
});

test('malformed persisted handoff is visibly unavailable and never starts a turn', async t => {
  const f = fixture(t); handoff.saveGoalHandoff(f.child.id, f.data, f.source);
  const db = openWorkflowDatabase(); try { db.prepare('UPDATE goal_handoffs SET data_json=?').run('{"PRIVATE":"bad"}'); } finally { db.close(); }
  const app = f.runtime(); const messages = app.context([]);
  assert.match(messages[0].content, /unavailable/); assert.doesNotMatch(messages[0].content, /PRIVATE/);
  await app.start(); assert.equal(app.sent.length, 0);
});

test('cached older database initializer is upgraded by reloaded handoff consumers', async t => {
  const f = fixture(t); const db = openWorkflowDatabase();
  db.exec('DROP TABLE goal_handoff_kickoffs; DROP TABLE goal_handoffs; DELETE FROM schema_migrations WHERE version IN (7,8)'); db.close();
  const legacy = path.join(f.dir, 'legacy.mjs');
  fs.writeFileSync(legacy, `import { DatabaseSync } from 'node:sqlite'; export function openWorkflowDatabase() { const db=new DatabaseSync(${JSON.stringify(path.join(f.dir, 'workflow.db'))}); db.exec('PRAGMA foreign_keys=ON'); return db; }`);
  const consumer = path.join(f.dir, 'handoff.ts');
  fs.writeFileSync(consumer, fs.readFileSync(new URL('./handoff.ts', import.meta.url), 'utf8')
    .replace('"../../lib/workflow-store.mjs"', JSON.stringify(legacy))
    .replace('"../../lib/workflow-handoff-schema.mjs"', JSON.stringify(fileURLToPath(new URL('../../lib/workflow-handoff-schema.mjs', import.meta.url)))));
  const reloaded = await jiti.import(consumer);
  assert.equal(reloaded.readGoalHandoff(f.child.id), undefined);
  reloaded.saveGoalHandoff(f.child.id, f.data, f.source);
  assert.equal(reloaded.claimGoalHandoffKickoff(f.child.id, f.child.pi.sessionId), true);
  assert.equal(reloaded.claimGoalHandoffKickoff(f.child.id, f.child.pi.sessionId), false);
});

test('handoff/kickoff migrations are idempotent and failed kickoff migration rolls back cleanly', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT);
      CREATE TABLE goals(id TEXT PRIMARY KEY);
      CREATE TRIGGER deny_eight BEFORE INSERT ON schema_migrations WHEN NEW.version=8 BEGIN SELECT RAISE(ABORT, 'blocked'); END;`);
    assert.throws(() => migrateGoalHandoffs(db), /blocked/);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='goal_handoffs'").get().n, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='goal_handoff_kickoffs'").get().n, 0);
    db.exec('DROP TRIGGER deny_eight'); migrateGoalHandoffs(db); migrateGoalHandoffs(db);
    assert.equal(db.prepare('SELECT count(*) AS n FROM schema_migrations WHERE version IN (7,8)').get().n, 2);
  } finally { db.close(); }
});
