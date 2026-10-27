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
const { migrateGoalStartDescriptions } = await import('../../lib/workflow-start-schema.mjs');
const { parseArgs } = await import(`${root}/dist/cli/args.js`);
const { AgentSession, SessionManager } = await import(`${root}/dist/index.js`);
const contextState = await jiti.import('./context-state.ts');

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
      startDescription: () => commands.get('goal-description-start').handler('', ctx),
      context: messages => events.get('context')({ messages }, ctx).messages };
  }
  return { dir, parent, child, source, data, runtime };
}

test('real session projection retains one stable snapshot, refreshes on change and recovers after compaction or branching', () => {
  const manager = SessionManager.inMemory();
  const first = manager.appendMessage({ role: 'user', content: 'Start', timestamp: 1 });
  const sent = [];
  const pi = { sendMessage(message, options) {
    assert.equal(options.triggerTurn, false);
    sent.push(message);
    manager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details);
  } };
  const ctx = { sessionManager: manager };
  const sync = content => contextState.persistGoalContext(pi, ctx, 'child', 'goal-working-state', content);
  const project = content => contextState.projectGoalContext(manager.buildSessionContext().messages, 'child', 'goal-working-state', content);
  sync('Initial note');
  manager.appendMessage({ role: 'user', content: 'Continue', timestamp: 2 });
  sync('Initial note'); sync('Initial note');
  assert.equal(sent.length, 1);
  assert.equal(project('Initial note').at(-1).content, 'Continue', 'the snapshot stays ahead of ordinary turns');
  assert.equal(project('New note').filter(m => m.customType === 'goal-working-state').length, 1);
  sync('New note');
  assert.equal(sent.length, 2);
  assert.deepEqual(project('New note').filter(m => m.customType === 'goal-working-state').map(m => m.content), ['New note']);
  manager.appendCompaction('Prior discussion', null, 100);
  assert.equal(manager.buildSessionContext().messages.some(m => m.customType === 'goal-working-state'), false);
  sync('New note');
  assert.equal(sent.length, 3);
  assert.deepEqual(project('New note').filter(m => m.customType === 'goal-working-state').map(m => m.content), ['New note']);
  manager.branch(first);
  assert.equal(manager.buildSessionContext().messages.some(m => m.customType === 'goal-working-state'), false);
  sync('New note');
  assert.equal(sent.length, 4);
  assert.equal(project('New note').filter(m => m.customType === 'goal-working-state').length, 1);
  assert.equal(contextState.projectGoalContext(manager.buildSessionContext().messages, 'child', 'goal-working-state')
    .some(m => m.customType === 'goal-working-state'), false, 'cleared state must not leak an old snapshot');
});

test('goal snapshot survives a saved Pi session reload without another injection', t => {
  const dir = fs.mkdtempSync('/tmp/pi-goal-context-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const manager = SessionManager.create(dir, path.join(dir, 'sessions'));
  manager.appendMessage({ role: 'user', content: 'Start', timestamp: 1 });
  const pi = { sendMessage(message, options) {
    assert.equal(options.triggerTurn, false);
    manager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details);
  } };
  contextState.persistGoalContext(pi, { sessionManager: manager }, 'child', 'goal-fork-handoff', 'Historical context');
  const reopened = SessionManager.open(manager.getSessionFile());
  assert.deepEqual(reopened.buildSessionContext().messages.filter(m => m.customType === 'goal-fork-handoff').map(m => m.content), ['Historical context']);
  const duplicate = { sendMessage() { assert.fail('same snapshot must not be appended on reload'); } };
  contextState.persistGoalContext(duplicate, { sessionManager: reopened }, 'child', 'goal-fork-handoff', 'Historical context');
});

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

test('description persists without a source goal, starts a single clarifying turn, and never leaks into argv', async t => {
  const f = fixture(t); const description = 'Investigate startup experience and ask what belongs in scope';
  for (const bad of ['', 'é'.repeat(2001), 'bad\u0000text']) assert.throws(() => handoff.validateGoalDescription(bad));
  handoff.saveGoalDescription(f.child.id, description);
  assert.equal(handoff.readGoalDescription(f.child.id), description);
  assert.throws(() => handoff.saveGoalDescription(f.child.id, 'overwrite'));
  const app = f.runtime();
  let messages = app.context([]);
  assert.equal(messages.length, 1); assert.match(messages[0].content, /ask what belongs in scope/);
  assert.match(messages[0].content, /Historical context only/);
  assert.match(messages[0].content, /do not repeat answered questions/);
  assert.doesNotMatch(messages[0].content, /Ask the user to clarify scope and boundaries before work/);
  messages = app.context(messages); assert.equal(messages.length, 1);
  const args = parseArgs(['--name', 'Child', '--', '/goal-description-start']);
  assert.deepEqual(args.messages, ['/goal-description-start']);
  await app.startDescription();
  assert.deepEqual(app.sent, [[handoff.DESCRIPTION_KICKOFF, { expandPromptTemplates: false }]]);
  assert.match(app.sent[0][0], /whatever relevant available tools and sources.*read-only operations/);
  assert.match(app.sent[0][0], /cloud CLIs such as gcloud, SSH, MCP.*examples, not an allowlist/);
  assert.match(app.sent[0][0], /Do not modify local or remote state, expose secrets, or run external experiments/);
  assert.match(app.sent[0][0], /one message, a numbered list of all material questions/);
  assert.match(app.sent[0][0], /do not ask about already-answered details or routine in-scope choices/);
  assert.match(app.sent[0][0], /ask again only when genuinely new information reveals a blocker/);
  assert.match(app.sent[0][0], /Do not propose a plan or carry out implementation before scope and boundaries are clarified/);
  assert.match(app.sent[0][0], /Neither the description nor an inherited handoff approves a plan, external experiment, spending, publishing or destructive actions/);
  await app.startDescription(); assert.equal(app.sent.length, 1);
  await f.runtime().startDescription(); assert.equal(app.sent.length, 1);
  const db = openWorkflowDatabase();
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM goal_start_kickoffs').get().n, 1);
    db.prepare('DELETE FROM goals WHERE id=?').run(f.child.id);
    assert.equal(db.prepare('SELECT count(*) AS n FROM goal_start_descriptions').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM goal_start_kickoffs').get().n, 0);
  } finally { db.close(); }
});

test('description takes precedence over a fork handoff, including manual startup commands', async t => {
  const f = fixture(t); handoff.saveGoalDescription(f.child.id, 'Clarify the scope');
  handoff.saveGoalHandoff(f.child.id, f.data, f.source);
  const app = f.runtime();
  await app.start(); assert.equal(app.sent.length, 0);
  await app.startDescription(); assert.deepEqual(app.sent.map(([text]) => text), [handoff.DESCRIPTION_KICKOFF]);
  assert.equal(app.context([]).length, 2);
  const db = openWorkflowDatabase();
  try { assert.equal(db.prepare('SELECT count(*) AS n FROM goal_handoff_kickoffs').get().n, 0); } finally { db.close(); }
});

test('description kickoff refuses busy and unbound sessions, and claim-before-dispatch is not retried', async t => {
  const f = fixture(t); handoff.saveGoalDescription(f.child.id, 'Clarify limits');
  const app = f.runtime(f.child, () => {
    const db = openWorkflowDatabase();
    try { assert.equal(db.prepare('SELECT count(*) AS n FROM goal_start_kickoffs').get().n, 1); } finally { db.close(); }
    throw Error('PRIVATE');
  });
  app.state.idle = false; await app.startDescription(); app.state.idle = true;
  app.state.queued = true; await app.startDescription(); app.state.queued = false;
  assert.equal(app.sent.length, 0);
  assert.throws(() => handoff.claimGoalDescriptionKickoff(f.child.id, f.parent.pi.sessionId), /bound child/);
  await app.startDescription(); await app.startDescription();
  assert.equal(app.sent.length, 1); assert.doesNotMatch(JSON.stringify(app.notices), /PRIVATE/);
});

test('description tables do not claim already-used global migration versions', t => {
  const f = fixture(t); const db = openWorkflowDatabase();
  try {
    for (let version = 9; version <= 14; version++) db.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(version, 'existing');
    migrateGoalStartDescriptions(db); migrateGoalStartDescriptions(db);
    assert.equal(db.prepare('SELECT max(version) AS version FROM schema_migrations').get().version, 14);
    handoff.saveGoalDescription(f.child.id, 'Scope pending');
    assert.equal(handoff.readGoalDescription(f.child.id), 'Scope pending');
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

test('new child gets one bounded handoff snapshot without per-request duplicates', async t => {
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
  // Simulate an .mjs migration module that Pi cached before description support existed.
  const oldHandoffSchema = path.join(f.dir, 'old-handoff-schema.mjs');
  fs.writeFileSync(oldHandoffSchema, `export { migrateGoalHandoffs } from ${JSON.stringify(fileURLToPath(new URL('../../lib/workflow-handoff-schema.mjs', import.meta.url)))};`);
  const consumer = path.join(f.dir, 'handoff.ts');
  fs.writeFileSync(consumer, fs.readFileSync(new URL('./handoff.ts', import.meta.url), 'utf8')
    .replace('"../../lib/workflow-store.mjs"', JSON.stringify(legacy))
    .replace('"../../lib/workflow-handoff-schema.mjs"', JSON.stringify(oldHandoffSchema))
    .replace('"../../lib/workflow-start-schema.mjs"', JSON.stringify(fileURLToPath(new URL('../../lib/workflow-start-schema.mjs', import.meta.url))))
    .replace('"./context-state.js"', JSON.stringify(fileURLToPath(new URL('./context-state.ts', import.meta.url)))));
  const reloaded = await jiti.import(consumer);
  assert.equal(reloaded.readGoalHandoff(f.child.id), undefined);
  assert.equal(reloaded.readGoalDescription(f.child.id), undefined);
  reloaded.saveGoalHandoff(f.child.id, f.data, f.source);
  reloaded.saveGoalDescription(f.child.id, 'Clarify the boundaries before work');
  assert.equal(reloaded.readGoalDescription(f.child.id), 'Clarify the boundaries before work');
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
