import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createJiti } from '/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.mjs';
const root = '/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent';
const jiti = createJiti(import.meta.url, { alias: {
  '@earendil-works/pi-coding-agent': root + '/dist/index.js',
  '@earendil-works/pi-ai': root + '/node_modules/@earendil-works/pi-ai/dist/index.js',
  '@earendil-works/pi-agent-core': root + '/node_modules/@earendil-works/pi-agent-core/dist/index.js',
  '@earendil-works/pi-tui': root + '/node_modules/@earendil-works/pi-tui/dist/index.js',
  typebox: root + '/node_modules/typebox/build/index.mjs',
} });
const extension = await jiti.import('./index.ts', { default: true });
const { DEFAULTS, validateConfig, configure } = await jiti.import('./config.ts');
const { hasTitleAndBody, selectChanges, snapshot, changeEvidence, identities, planOnlyChanges, describeChange } = await jiti.import('./jj.ts');
const { runReviewer, parseReview } = await jiti.import('./reviewer.ts');
const { createAssistantMessageEventStream } = await import(root + '/node_modules/@earendil-works/pi-ai/dist/index.js');
const id = 'k'.repeat(32), id2 = 'l'.repeat(32);
const change = (overrides = {}) => ({ id, commit: 'a'.repeat(40), description: 'Implement useful behavior\n\nExplain the change and motivation.\n', empty: false, ...overrides });
const request = { action: 'review', kind: 'implementation', context: 'Implement behavior and preserve cancellation. Focused tests passed.', changeIds: [id] };
const planRequest = { action: 'review', kind: 'plan', context: 'Propose a safe approach, not implementation approval.', plan: '# Plan\nScope, constraints, acceptance and tests.' };
const clean = { verdict: 'clean', report: 'No actionable findings.' };
const revise = { verdict: 'revise', report: 'source.ts:12: Handle cancellation and add a focused test.' };
const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

function fixture(options = {}) {
  const events = new Map(), tools = new Map(), commands = new Map(), notices = [], statuses = [], calls = [];
  const entries = structuredClone(options.entries ?? []);
  let branch = entries, changes = options.changes ?? [], snapshotError = false;
  const controller = new AbortController();
  const pi = { on: (n, f) => events.set(n, f), registerTool: t => tools.set(t.name, t), registerCommand: (n, c) => commands.set(n, c),
    appendEntry(type, data) { if (options.appendFails) throw Error('PRIVATE'); entries.push({ type: 'custom', customType: type, data: structuredClone(data) }); } };
  const ctx = { cwd: '/fixture', signal: controller.signal, hasUI: true, hasPendingMessages: () => !!options.pending,
    sessionManager: { getBranch: () => branch }, ui: { notify: (...args) => notices.push(args), setStatus: (...args) => statuses.push(args) } };
  extension(pi, {
    config: () => { if (options.configError) throw Error('PRIVATE'); return { ...DEFAULTS, ...options.config }; },
    baseline: options.baseline,
    snapshot: async (...args) => { if (snapshotError) throw Error('PRIVATE'); return options.snapshot ? options.snapshot(...args) : structuredClone(changes); },
    describe: options.describe ?? (async (_pi, _ctx, c, description) => { changes = changes.map(old => old.id === c.id ? { ...old, description, commit: 'd'.repeat(40) } : old); }),
    evidence: async (_pi, _ctx, c) => `Pinned ${c.id} at ${c.commit}`,
    review: async (...args) => { calls.push(args); return options.review ? options.review(...args) : { ...clean, usage }; },
  });
  const fire = (n, e = {}) => events.get(n)?.(e, ctx);
  return { pi, ctx, entries, calls, notices, statuses, controller, tools,
    fire, async start() { await fire('session_start'); await fire('before_agent_start'); },
    command: args => commands.get('auto-review').handler(args, ctx),
    run: (params = request) => tools.get('auto_review').execute('call', params, controller.signal, () => {}, ctx),
    gate: (event = {}) => fire('agent_before_settle', { outcome: 'completed', continue: false, entries: [],
      context: { canContinue: true, pendingMessages: [] }, ...event }),
    mutation: (name = 'edit', input = { path: 'source.ts' }) => fire('tool_result', { toolName: name, input, isError: false }),
    setChanges: value => { changes = value; }, setBranch: value => { branch = value; }, failSnapshot: () => { snapshotError = true; },
    state: () => entries.findLast(e => e.customType === 'auto-review-state-v1')?.data,
  };
}
const response = result => JSON.parse(result.content[0].text);

test('defaults, strict configuration and alias resolution', () => {
  assert.equal(DEFAULTS.model, 'openai-codex/gpt-6-astra'); assert.equal(DEFAULTS.thinking, 'xhigh');
  assert.deepEqual(validateConfig({}), DEFAULTS);
  assert.equal(configure(DEFAULTS, 'model astra').model, DEFAULTS.model);
  for (const value of [null, [], { enabled: 'true' }, { model: 'astra' }, { thinking: 'mega' }, { maxRounds: 0 },
    { maxRounds: 11 }, { timeoutSeconds: 1801 }, { unknown: true }]) assert.throws(() => validateConfig(value));
  assert.throws(() => configure(DEFAULTS, 'model provider/id extra'));
});
test('session configuration is independent of parent model and restored branch-locally', async () => {
  const f = fixture(); await f.start(); await f.command('model other/model'); await f.command('thinking low');
  await f.run(planRequest); assert.equal(f.calls[0][1].model, 'other/model'); assert.equal(f.calls[0][1].thinking, 'low');
  const restored = fixture({ entries: f.entries }); await restored.fire('session_start'); await restored.command('status');
  assert.match(restored.notices.at(-1)[0], /other\/model, low/);
  restored.setBranch([]); await restored.fire('session_tree'); await restored.command('status');
  assert.match(restored.notices.at(-1)[0], /gpt-6-astra, xhigh/);
});
test('failed config writes are not applied', async () => {
  const f = fixture({ appendFails: true }); await f.fire('session_start'); await f.command('off'); await f.command('status');
  assert.match(f.notices.at(-1)[0], /on:/); assert.doesNotMatch(JSON.stringify(f.notices), /PRIVATE/);
});
test('ordinary answers do not trigger reviews or continuations', async () => {
  const f = fixture({ changes: [change()] }); await f.start(); assert.equal(await f.gate(), undefined); assert.equal(f.calls.length, 0);
});
test('changed implementation cannot settle unreviewed; ready review runs once with pinned evidence and usage', async () => {
  const f = fixture(); await f.start(); f.setChanges([change()]); await f.mutation();
  const gate = await f.gate({ context: { canContinue: false, pendingMessages: [] } });
  assert.equal(gate.continue, true); assert.match(gate.entries[0].content, /auto_review/);
  const result = await f.run(); assert.equal(response(result).verdict, 'clean'); assert.deepEqual(result.usage, usage);
  assert.match(f.calls[0][0].artifact, new RegExp(id)); assert.equal(f.calls[0][1].thinking, 'xhigh');
  assert.equal(await f.gate(), undefined); assert.equal(f.calls.length, 1);
});
test('feedback causes continuation, fixes are re-reviewed, and clean work settles', async () => {
  let round = 0;
  const f = fixture({ review: () => ++round === 1 ? revise : clean }); await f.start(); f.setChanges([change()]);
  assert.equal(response(await f.run()).verdict, 'revise'); assert.equal((await f.gate()).continue, true);
  f.setChanges([change({ commit: 'b'.repeat(40) })]); await f.mutation();
  assert.equal(response(await f.run()).verdict, 'clean'); assert.equal(await f.gate(), undefined); assert.equal(round, 2);
});
test('plan path does not need jj, never loads implementation evidence, and preserves approval boundaries', async () => {
  const f = fixture(); await f.start(); await f.mutation('goal_plan', { action: 'create' });
  assert.equal((await f.gate()).continue, true); const result = await f.run(planRequest);
  assert.equal(f.calls[0][0].artifact, planRequest.plan); assert.match(response(result).instruction, /not treat this as user approval/);
  assert.equal(await f.gate(), undefined);
  await f.mutation('goal_plan', { action: 'update' }); assert.equal((await f.gate()).continue, true);
});
test('clean implementation cannot cover a subsequent plan mutation', async () => {
  const f = fixture(); await f.start(); f.setChanges([change()]); await f.run();
  await f.mutation('goal_plan', { action: 'update' }); assert.equal((await f.gate()).continue, true);
});
test('plan and implementation reviews independently resolve their own obligations', async () => {
  const f = fixture({ config: { maxRounds: 1 } }); await f.start(); f.setChanges([change()]);
  await f.run(); await f.mutation('goal_plan', { action: 'update' });
  assert.match((await f.gate()).entries[0].content, /ready plan/);
  await f.run(planRequest); assert.equal(await f.gate(), undefined);
  assert.equal(f.calls.length, 2); assert.equal(f.state().rounds.implementation, 1);

  const g = fixture(); await g.start(); g.setChanges([change()]); await g.run();
  await g.mutation('goal_plan', { action: 'update' }); await g.run();
  assert.match((await g.gate()).entries[0].content, /ready plan/);
  await g.run(planRequest); assert.equal(await g.gate(), undefined);
});
test('clean B cannot hide unresolved A, even after an earlier clean verdict or reload', async () => {
  for (const earlierClean of [false, true]) {
    let step = 0;
    const f = fixture({ changes: [change(), change({ id: id2 })], config: { maxRounds: 5 },
      review: () => (++step === (earlierClean ? 2 : 1) ? revise : clean) });
    await f.start(); if (earlierClean) await f.run(); await f.run();
    await f.run({ ...request, changeIds: [id2] });
    assert.match((await f.gate()).entries[0].content, new RegExp(id));
    const restored = fixture({ entries: f.entries, changes: [change(), change({ id: id2 })], config: { maxRounds: 5 } });
    await restored.fire('session_start'); assert.match((await restored.gate()).entries[0].content, new RegExp(id));
    await restored.run(); assert.equal(await restored.gate(), undefined);
  }
});
test('a clean plan cannot hide unreviewed code in another change or shell-only edits', async () => {
  const f = fixture(); await f.start(); f.setChanges([change(), change({ id: id2 })]);
  await f.mutation(); await f.mutation(); await f.run(); await f.run(planRequest);
  assert.match((await f.gate()).entries[0].content, new RegExp(id2));
  const shell = fixture(); await shell.start(); shell.setChanges([change()]); await shell.run(planRequest);
  assert.match((await shell.gate()).entries[0].content, new RegExp(id));
});
test('plan-only coverage requires the entire pinned diff to match explicit Markdown paths', async () => {
  const calls = [];
  const pi = { async exec(_cmd, args) { calls.push(args); return { code: 0, stdout: args.includes('b'.repeat(40)) ? 'plans/draft.md\nsource.ts\n' : 'plans/draft.md\n' }; } };
  const a = change(), b = change({ id: id2, commit: 'b'.repeat(40) });
  assert.deepEqual(await planOnlyChanges(pi, { cwd: '/fixture' }, [a, b], ['plans/draft.md']), [a]);
  assert.ok(calls.every(args => args.includes('--ignore-working-copy') && args.includes('--name-only')));
  assert.deepEqual(await planOnlyChanges(pi, {}, [a], []), []);
  for (const path of ['/outside.md', '../outside.md', 'plans/../outside.md', './plan.md', 'source.ts', 'plan\\n.md', 'plans\\\\file.md']) {
    await assert.rejects(planOnlyChanges(pi, {}, [a], [path]), /Plan paths/);
  }
});
test('plan lifecycle bookkeeping does not require another design review', async () => {
  const f = fixture(); await f.start(); await f.run(planRequest);
  await f.mutation('goal_plan', { action: 'set_state', state: 'active' });
  await f.mutation('goal_plan', { action: 'batch', operations: [
    { action: 'update_phase', phaseData: { state: 'completed', note: 'Checks passed' } },
  ] });
  assert.equal(await f.gate(), undefined);
  await f.mutation('goal_plan', { action: 'batch', operations: [{ action: 'update_phase', phaseData: { acceptance: 'New criteria' } }] });
  assert.equal((await f.gate()).continue, true);
});
test('metadata-only description repair is scoped, explicit and works while review is disabled', async () => {
  const f = fixture({ changes: [change({ id: id2 })] }); await f.start(); await f.command('off');
  const params = { action: 'describe', context: 'Repair metadata', changeIds: [id], description: 'Useful title\n\nUseful motivation.' };
  f.setChanges([change({ id: id2 }), change({ description: 'Title only', empty: true })]);
  await assert.rejects(f.run({ ...params, changeIds: [id2] }), /touched/);
  await assert.rejects(f.run({ ...params, description: 'Only a title' }), /blank line/);
  await assert.rejects(f.run({ ...params, changeIds: [id, id2] }), /one explicit/);
  await f.run(params); assert.equal(f.calls.length, 0); assert.equal(await f.gate(), undefined);
});
test('plan approval does not cover new implementation, including shell-only edits', async () => {
  const f = fixture({ changes: [change()] }); await f.start(); await f.run(planRequest);
  assert.equal(await f.gate(), undefined); f.setChanges([change({ commit: 'b'.repeat(40) })]);
  assert.equal((await f.gate()).continue, true);
});
test('read-only and failed tools do not invalidate a clean plan', async () => {
  const f = fixture(); await f.start(); await f.run(planRequest);
  for (const action of ['show', 'list', 'revisions']) await f.mutation('goal_plan', { action });
  await f.fire('tool_result', { toolName: 'edit', input: { path: 'source.ts' }, isError: true });
  assert.equal(await f.gate(), undefined);
});
test('stale reviewer verdict is invalidated when files or plans change during review', async () => {
  for (const kind of ['plan', 'implementation']) {
    let f;
    f = fixture({ changes: [change()], review: async () => {
      f.setChanges([change({ commit: 'b'.repeat(40) })]); return clean;
    } }); await f.start(); const result = await f.run(kind === 'plan' ? planRequest : request);
    assert.equal(response(result).verdict, 'revise'); assert.match(response(result).report, /stale/);
    assert.equal((await f.gate()).continue, true);
  }
});
test('all changed nonempty IDs need a review; separate tool calls may cover a stack', async () => {
  const f = fixture(); await f.start(); f.setChanges([change(), change({ id: id2 })]);
  await f.run(); assert.match((await f.gate()).entries[0].content, new RegExp(id2));
  await f.run({ ...request, changeIds: [id2] }); assert.equal(await f.gate(), undefined);
});
test('description check includes new empty changes but not untouched ancestors', async () => {
  const old = change({ id: id2, description: 'Old title only' });
  const f = fixture({ changes: [old] }); await f.start(); f.setChanges([old, change({ description: 'New title only', empty: true })]);
  let gate = await f.gate(); assert.equal(gate.continue, true); assert.match(gate.entries[0].content, new RegExp(id));
  assert.doesNotMatch(gate.entries[0].content, new RegExp(id2));
  f.setChanges([old, change({ empty: true })]); assert.equal(await f.gate(), undefined);
});
test('missing descriptions reject paid review until fixed, and remain checked when review is off', async () => {
  const f = fixture(); await f.start(); f.setChanges([change({ description: 'Title only' })]);
  assert.equal(response(await f.run()).verdict, 'revise'); assert.equal(f.calls.length, 0);
  await f.command('off'); assert.equal((await f.gate()).continue, true);
  f.setChanges([change()]); assert.equal(await f.gate(), undefined);
});
test('title/body validation and safe explicit change selection', () => {
  for (const text of ['', 'Title', 'Title\nOne line', 'Title\n\n  ']) assert.equal(hasTitleAndBody(text), false, text);
  for (const text of ['Title\n\nBody', 'Title\r\n\r\nBody\r\n']) assert.equal(hasTitleAndBody(text), true, text);
  for (const ids of [[], ['@'], ['all()'], ['abcd'], [id, id]]) assert.throws(() => selectChanges(ids, [change()]));
  assert.throws(() => selectChanges([id], [change({ empty: true })]));
  assert.deepEqual(selectChanges([id.slice(0, 4)], [change()]), [change()]);
});
test('genuine blockers, abort/error, queued work and earlier continuations are respected', async () => {
  for (const e of [{ outcome: 'aborted' }, { outcome: 'error' }, { continue: true },
    { context: { canContinue: true, pendingMessages: [{}] } }]) {
    const f = fixture(); await f.start(); await f.mutation(); assert.equal(await f.gate(e), undefined);
  }
  const f = fixture(); await f.start(); await f.mutation();
  await f.run({ action: 'blocked', context: 'User must approve the plan before implementation.' });
  assert.equal(await f.gate(), undefined); assert.equal(f.calls.length, 0);
  const queued = fixture({ pending: true }); await queued.start(); await queued.mutation(); assert.equal(await queued.gate(), undefined);
});
test('blocked status is cleared if agent resumes making changes', async () => {
  const f = fixture(); await f.start(); await f.run({ action: 'blocked', context: 'Dependency unavailable' });
  await f.mutation(); assert.equal((await f.gate()).continue, true);
});
test('shell-only resumed work invalidates a blocker, but unchanged shell reads preserve it', async () => {
  for (const isError of [false, true]) {
    const f = fixture({ changes: [change()] }); await f.start();
    await f.run({ action: 'blocked', context: 'Waiting for a dependency' });
    await f.fire('tool_result', { toolName: 'bash', input: { command: 'read-only fixture' }, isError });
    assert.equal(await f.gate(), undefined);
    f.setChanges([change({ commit: 'b'.repeat(40), description: 'Changed title only' })]);
    await f.fire('tool_result', { toolName: 'bash', input: { command: 'mutating fixture' }, isError });
    assert.equal(f.state().status, 'pending');
    const repair = await f.gate(); assert.equal(repair.continue, true); assert.match(repair.entries[0].content, /JJ description/);
    f.setChanges([change({ commit: 'c'.repeat(40) })]);
    assert.match((await f.gate()).entries[0].content, /auto_review/);
  }
});
test('rounds and missing-readiness reminders are bounded; new user prompt resets the budget', async () => {
  const f = fixture({ review: () => revise, config: { maxRounds: 2 } }); await f.start(); f.setChanges([change()]);
  await f.run(); await f.run(); assert.equal(f.calls.length, 2);
  assert.equal(response(await f.run()).verdict, 'blocked'); assert.equal(f.calls.length, 2);
  assert.equal((await f.gate()).continue, false); assert.equal(await f.gate(), undefined);
  await f.fire('before_agent_start'); await f.run(); assert.equal(f.calls.length, 3);
  const g = fixture({ config: { maxRounds: 1 } }); await g.start(); await g.mutation();
  assert.equal((await g.gate()).continue, true); assert.equal((await g.gate()).continue, true);
  assert.equal((await g.gate()).continue, false); assert.equal(await g.gate(), undefined);
});
test('failed model calls fail visibly, retain usage and cannot automatically retry', async () => {
  const f = fixture({ review: () => ({ verdict: 'blocked', failed: true, report: 'Review unavailable', usage }) });
  await f.start(); f.setChanges([change()]); const result = await f.run(); assert.deepEqual(result.usage, usage);
  assert.equal((await f.gate()).continue, false); assert.equal(await f.gate(), undefined);
  await f.run(); assert.equal(f.calls.length, 1);
});
test('restore follows active branch and never replays an interrupted attempt', async () => {
  const f = fixture(); await f.start(); f.setChanges([change()]); await f.run();
  const restored = fixture({ entries: f.entries, changes: [change()] }); await restored.fire('session_start');
  assert.equal(await restored.gate(), undefined);
  const records = structuredClone(f.entries); records.at(-1).data.status = 'reviewing';
  const interrupted = fixture({ entries: records, changes: [change()] }); await interrupted.fire('session_start');
  await interrupted.run(); assert.equal(interrupted.calls.length, 0); assert.equal((await interrupted.gate()).continue, false);
  restored.setBranch([]); await restored.fire('session_tree'); assert.equal((await restored.gate()).continue, true);
});
test('shutdown cancels nested work; it cannot record a clean verdict', async () => {
  let began;
  const started = new Promise(resolve => { began = resolve; });
  const f = fixture({ review: (_r, _c, _ctx, signal) => new Promise(resolve => {
    began(); signal.addEventListener('abort', () => resolve(clean), { once: true });
  }) });
  await f.start(); f.setChanges([change()]); const running = f.run(); await started;
  await f.fire('session_shutdown'); assert.equal(response(await running).verdict, 'blocked');
  assert.equal(f.state().status, 'failed');
});
test('snapshot failures cannot masquerade as an empty workspace or successful review', async () => {
  const f = fixture(); await f.start(); await f.mutation(); f.failSnapshot();
  const gate = await f.gate(); assert.equal(gate.continue, false); assert.match(gate.entries[0].content, /NOT verified/);
  assert.doesNotMatch(JSON.stringify(gate), /PRIVATE/);
});
test('unavailable initial scope never authorizes repair of untouched ancestors', async () => {
  let reads = 0;
  const f = fixture({ snapshot: async () => { if (++reads === 1) throw Error('Transient failure'); return [change({ description: 'Historical title' })]; } });
  await f.start(); const gate = await f.gate(); assert.equal(gate.continue, false);
  assert.match(gate.entries[0].content, /initial jj scope/); assert.doesNotMatch(gate.entries[0].content, new RegExp(id));
  await assert.rejects(f.run({ action: 'describe', context: 'Unsafe historical rewrite', changeIds: [id], description: 'Title\n\nBody.' }), /touched/);
  assert.equal(f.calls.length, 0);
});
test('cancellation during final verification retains usage but cannot persist clean', async () => {
  for (const cancellation of ['off', 'shutdown']) {
    let reads = 0, ready, finish;
    const began = new Promise(resolve => { ready = resolve; });
    const f = fixture({ snapshot: async () => {
      if (++reads !== 3) return [];
      ready(); return new Promise(resolve => { finish = () => resolve([]); });
    } });
    await f.start(); const running = f.run(planRequest); await began;
    if (cancellation === 'off') await f.command('off'); else await f.fire('session_shutdown');
    finish(); const result = await running;
    assert.equal(response(result).verdict, 'blocked'); assert.deepEqual(result.usage, usage);
    assert.equal(f.state().status, 'failed'); assert.equal(f.state().planReviewedGeneration, -1);
    assert.deepEqual(f.state().reviewed, {});
  }
});
test('invalid config blocks automatic review with no model request', async () => {
  const f = fixture({ configError: true }); await f.start(); await f.mutation();
  await assert.rejects(f.run(planRequest), /configuration/); assert.equal(f.calls.length, 0); assert.equal((await f.gate()).continue, false);
});
test('strict reviewer response protocol', () => {
  assert.deepEqual(parseReview(JSON.stringify(clean)), clean);
  assert.deepEqual(parseReview('```json\n' + JSON.stringify(clean) + '\n```'), clean);
  for (const text of ['', 'looks good', '{"verdict":"clean"}', '{"verdict":"clean","report":"","extra":true}',
    '{"verdict":"approved","report":"yes"}']) assert.throws(() => parseReview(text));
});

const model = { id: 'gpt-6-astra', provider: 'openai-codex', name: 'Fixture', api: 'openai-responses', reasoning: true,
  thinkingLevelMap: { xhigh: 'xhigh' }, maxTokens: 32000, contextWindow: 128000 };
function modelReply(content, overrides = {}) {
  return { role: 'assistant', content: typeof content === 'string' ? [{ type: 'text', text: content }] : content,
    api: model.api, model: model.id, provider: model.provider, usage, stopReason: 'stop', timestamp: 1, ...overrides };
}
function reviewerContext(reply) {
  const requests = [];
  return { requests, ctx: { cwd: process.cwd(), modelRegistry: { getAvailable: () => [model], streamSimple(m, context, options) {
    requests.push({ m, context, options }); const stream = createAssistantMessageEventStream();
    Promise.resolve(reply?.(requests.length, context, options) ?? modelReply(JSON.stringify(clean))).then(message => stream.end(message));
    return stream;
  } } } };
}
test('real isolated Agent runner uses requested thinking/auth registry, read-only tools and no parent transcript', async () => {
  const f = reviewerContext();
  const result = await runReviewer({ kind: 'implementation', context: 'Bounded brief', artifact: 'Pinned diff' }, DEFAULTS, f.ctx);
  assert.equal(result.verdict, 'clean'); assert.equal(result.usage.totalTokens, 15); assert.equal(f.requests.length, 1);
  const request = f.requests[0]; assert.equal(request.options.reasoning, 'xhigh');
  assert.deepEqual(request.context.messages[0].toolsAdded.map(t => t.name).sort(), ['find', 'grep', 'ls', 'read']);
  assert.match(request.context.messages[0].content, /Code Review/); assert.match(request.context.messages[0].content, /AUTOMATIC READ-ONLY/);
  assert.equal(request.context.messages.length, 2); assert.match(JSON.stringify(request.context.messages[1].content), /Pinned diff/);
});
test('actual runner executes read-only tools, aggregates usage, and checks final response', async () => {
  const f = reviewerContext(n => n === 1 ? modelReply([{ type: 'toolCall', id: 'r', name: 'read', arguments: { path: 'README.md' } }], { stopReason: 'toolUse' }) : modelReply(JSON.stringify(revise)));
  const result = await runReviewer({ kind: 'plan', context: 'Brief', artifact: 'Draft' }, DEFAULTS, f.ctx);
  assert.equal(result.verdict, 'revise'); assert.equal(result.usage.totalTokens, 30);
  assert.ok(f.requests[1].context.messages.some(m => m.role === 'toolResult'));
});
test('runner rejects unavailable model, unsupported thinking, malformed and incomplete replies without fallback', async () => {
  for (const reply of [modelReply('invalid JSON'), modelReply(JSON.stringify(clean), { stopReason: 'error', errorMessage: 'PRIVATE' }),
    modelReply(JSON.stringify(clean), { stopReason: 'length' }), modelReply(JSON.stringify(clean), { stopReason: 'aborted' })]) {
    const f = reviewerContext(() => reply); const result = await runReviewer({ kind: 'plan', context: 'Brief', artifact: 'Draft' }, DEFAULTS, f.ctx);
    assert.equal(result.failed, true); assert.equal(result.verdict, 'blocked'); assert.doesNotMatch(result.report, /PRIVATE/);
  }
  for (const config of [{ ...DEFAULTS, model: 'missing/model' }, { ...DEFAULTS, thinking: 'max' }]) {
    const f = reviewerContext(); const result = await runReviewer({ kind: 'plan', context: 'Brief', artifact: 'Draft' }, config, f.ctx);
    assert.equal(result.failed, true); assert.equal(f.requests.length, 0);
  }
});
test('runner abort and timeout propagate to provider and never pass', async () => {
  for (const mode of ['abort', 'timeout']) {
    const abort = new AbortController(); let ready;
    const began = new Promise(resolve => { ready = resolve; });
    const f = reviewerContext((_n, _c, options) => new Promise(resolve => {
      ready(); options.signal.addEventListener('abort', () => resolve(modelReply('', { stopReason: 'aborted' })), { once: true });
    }));
    const running = runReviewer({ kind: 'plan', context: 'Brief', artifact: 'Draft' }, { ...DEFAULTS, timeoutSeconds: .02 }, f.ctx, abort.signal);
    await began; if (mode === 'abort') abort.abort(); const result = await running;
    assert.equal(result.verdict, 'blocked'); assert.equal(result.failed, true);
  }
});
test('real disposable jj repository: snapshot pinning, title/body detection and shell-only mutation', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-auto-review-test-'));
  const run = (...args) => execFileSync('jj', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const pi = { async exec(cmd, args, options) { try { return { stdout: execFileSync(cmd, args, { ...options, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), code: 0, killed: false }; }
    catch (e) { return { stdout: '', stderr: e.stderr, code: e.status ?? 1, killed: false }; } } };
  try {
    run('git', 'init', '.'); run('describe', '-m', 'Initial title\n\nInitial motivation.');
    writeFileSync(join(cwd, 'source.txt'), 'initial\n'); const before = await snapshot(pi, { cwd });
    assert.equal(before.length, 1); assert.equal(before[0].empty, false); assert.equal(hasTitleAndBody(before[0].description), true);
    writeFileSync(join(cwd, 'source.txt'), 'updated\n'); const after = await snapshot(pi, { cwd });
    assert.notDeepEqual(identities(before), identities(after));
    const evidence = await changeEvidence(pi, { cwd }, before[0]); assert.match(evidence, /\+initial/); assert.doesNotMatch(evidence, /\+updated/);
    run('new', '-m', 'Only a title'); const next = await snapshot(pi, { cwd });
    assert.equal(next.length, 2); const empty = next.find(c => c.empty); assert.equal(hasTitleAndBody(empty.description), false);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
test('new ancestry does not authorize rewriting pre-existing sibling history', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-auto-review-ancestry-'));
  const run = (...args) => execFileSync('jj', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const exec = async (cmd, args, options) => ({ stdout: execFileSync(cmd, args, { ...options, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), code: 0, killed: false });
  try {
    run('git', 'init', '.'); run('describe', '-m', 'Original branch\n\nExisting work.');
    const original = run('log', '-r', '@', '--no-graph', '-T', 'change_id');
    run('new', '-r', 'root()', '-m', 'Existing sibling only title');
    const sibling = run('log', '-r', '@', '--no-graph', '-T', 'change_id');
    run('new', '-r', original, '-m', 'Start task\n\nPreserve existing history.');
    const f = fixture({ snapshot, baseline: (pi, ctx, signal) => snapshot(pi, ctx, signal, true), describe: describeChange });
    f.ctx.cwd = cwd; f.pi.exec = exec; await f.start();
    assert.ok(sibling in f.state().baseline);
    run('new', '-r', sibling, '-m', 'New child only title');
    const child = run('log', '-r', '@', '--no-graph', '-T', 'change_id');
    const gate = await f.gate(); assert.equal(gate.continue, true);
    assert.match(gate.entries[0].content, new RegExp(child)); assert.doesNotMatch(gate.entries[0].content, new RegExp(sibling));
    const repair = { action: 'describe', context: 'Finalize created change metadata', description: 'New child\n\nDescribe only the newly created work.' };
    await assert.rejects(f.run({ ...repair, changeIds: [sibling] }), /touched/);
    await f.run({ ...repair, changeIds: [child] });
    assert.equal(run('log', '-r', sibling, '--no-graph', '-T', 'description'), 'Existing sibling only title\n');
    assert.equal(await f.gate(), undefined);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
test('earlier boundary entries are preserved', async () => {
  const f = fixture(); await f.start(); await f.mutation();
  const previous = { type: 'custom', customType: 'other-extension', data: { test: true } };
  assert.deepEqual((await f.gate({ entries: [previous] })).entries[0], previous);
});
test('corrupt saved review state fails visibly rather than crashing or claiming success', async () => {
  for (const data of [null, { version: 1 }, { version: 9 }]) {
    const f = fixture({ entries: [{ type: 'custom', customType: 'auto-review-state-v1', data }] });
    await f.fire('session_start'); assert.equal((await f.gate()).continue, false); assert.equal(f.calls.length, 0);
  }
});
test('configuration changes during review do not relabel the dispatched model or effort', async () => {
  let f;
  f = fixture({ review: async () => { await f.command('model different/model'); await f.command('thinking low'); return clean; } });
  await f.start(); const result = await f.run(planRequest);
  assert.equal(result.details.model, DEFAULTS.model); assert.equal(result.details.thinking, DEFAULTS.thinking);
  assert.equal(f.calls[0][1].model, DEFAULTS.model);
});
test('snapshot verification failure retains nested usage and rejects the verdict', async () => {
  let f;
  f = fixture({ review: () => { f.failSnapshot(); return { ...clean, usage }; } });
  await f.start(); f.setChanges([change()]); const result = await f.run();
  assert.equal(response(result).verdict, 'blocked'); assert.deepEqual(result.usage, usage);
});
test('review tool invocations cannot overlap', async () => {
  let ready, finish;
  const started = new Promise(resolve => { ready = resolve; });
  const f = fixture({ review: () => { ready(); return new Promise(resolve => { finish = resolve; }); } });
  await f.start(); const first = f.run(planRequest); await started;
  await assert.rejects(f.run(planRequest), /already running/); finish(clean); await first;
  assert.equal(f.calls.length, 1);
});
test('preparation is locked and cancelled before any reviewer dispatch', async () => {
  let hold = false, ready, finish;
  const started = new Promise(resolve => { ready = resolve; });
  const f = fixture({ snapshot: async () => { if (!hold) return [];
    ready(); return new Promise(resolve => { finish = () => resolve([]); });
  } });
  await f.start(); hold = true; const first = f.run(planRequest); await started;
  await assert.rejects(f.run(planRequest), /already running/);
  await f.command('off'); finish(); await assert.rejects(first); assert.equal(f.calls.length, 0);
});
test('actual reviewer loop has a hard turn limit and preserves incurred usage', async () => {
  const f = reviewerContext(n => modelReply([{ type: 'toolCall', id: `read${n}`, name: 'ls', arguments: { path: '.' } }], { stopReason: 'toolUse' }));
  const result = await runReviewer({ kind: 'plan', context: 'Brief', artifact: 'Draft' }, DEFAULTS, f.ctx);
  assert.equal(f.requests.length, 40); assert.equal(result.failed, true); assert.match(result.report, /40-turn limit/);
  assert.equal(result.usage.totalTokens, 40 * 15);
});
for (const withPlanMode of [false, true]) test(`installed AgentSession: ${withPlanMode ? 'plan-mode metadata repair preserves code-write protection' : 'review/fix/re-review settles only once'}`, async () => {
  const { createAgentSession, DefaultResourceLoader, ModelRuntime, SettingsManager, SessionManager } = await import(root + '/dist/index.js');
  const { Type } = await import(root + '/node_modules/typebox/build/index.mjs');
  const cwd = mkdtempSync(join(tmpdir(), 'pi-auto-review-session-'));
  const workflowDir = mkdtempSync(join(tmpdir(), 'pi-auto-review-workflow-'));
  const previousStateDir = process.env.PI_WORKFLOW_STATE_DIR;
  process.env.PI_WORKFLOW_STATE_DIR = workflowDir;
  let session;
  try {
    let workingId;
    if (withPlanMode) {
      execFileSync('jj', ['git', 'init', '.'], { cwd, stdio: 'pipe' });
      execFileSync('jj', ['describe', '-m', 'Incomplete title'], { cwd, stdio: 'pipe' });
      workingId = execFileSync('jj', ['log', '-r', '@', '--no-graph', '-T', 'change_id'], { cwd, encoding: 'utf8' });
    }
    const runtime = await ModelRuntime.create({ authPath: join(workflowDir, 'auth.json'), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
    const replies = withPlanMode ? [
      modelReply([{ type: 'toolCall', id: 'w1', name: 'write', arguments: { path: 'plans/draft.md', content: planRequest.plan } }], { stopReason: 'toolUse' }),
      modelReply('Draft ready.'),
      modelReply([{ type: 'toolCall', id: 'd1', name: 'auto_review', arguments: { action: 'describe', context: 'Describe the saved plan.',
        changeIds: [workingId], description: 'Document the proposed design\n\nCapture constraints and acceptance criteria for user approval.' } }], { stopReason: 'toolUse' }),
      modelReply([{ type: 'toolCall', id: 'r1', name: 'auto_review', arguments: { ...planRequest, planPaths: ['plans/draft.md'] } }], { stopReason: 'toolUse' }),
      modelReply([{ type: 'toolCall', id: 'blocked', name: 'write', arguments: { path: 'blocked.ts', content: 'Must not be written' } }], { stopReason: 'toolUse' }),
      modelReply('Reviewed draft; awaiting user approval to implement.'),
    ] : [
      modelReply([{ type: 'toolCall', id: 'p1', name: 'goal_plan', arguments: { action: 'create' } }], { stopReason: 'toolUse' }),
      modelReply('The draft is ready.'),
      modelReply([{ type: 'toolCall', id: 'r1', name: 'auto_review', arguments: planRequest }], { stopReason: 'toolUse' }),
      modelReply([{ type: 'toolCall', id: 'p2', name: 'goal_plan', arguments: { action: 'update' } }], { stopReason: 'toolUse' }),
      modelReply([{ type: 'toolCall', id: 'r2', name: 'auto_review', arguments: planRequest }], { stopReason: 'toolUse' }),
      modelReply('Reviewed draft; awaiting user approval to implement.'),
    ];
    let requests = 0, reviews = 0, starts = 0, settled = 0;
    runtime.registerProvider('fixture', { api: 'openai-responses', apiKey: 'local-fixture', baseUrl: 'http://unused.invalid',
      models: [{ id: 'fixture', name: 'Fixture', reasoning: true, input: ['text'], contextWindow: 128000, maxTokens: 16000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      streamSimple() { const stream = createAssistantMessageEventStream();
        const message = replies[requests++] ?? modelReply('Unexpected continuation', { stopReason: 'error' });
        stream.end({ ...message, provider: 'fixture', model: 'fixture' }); return stream;
      } });
    await runtime.getAvailable('fixture');
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: 'off' });
    const planMode = withPlanMode ? await jiti.import('../plan-mode/index.ts', { default: true }) : undefined;
    const loader = new DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager, noExtensions: true, noSkills: true,
      noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [pi => {
        extension(pi, { config: () => DEFAULTS, snapshot: withPlanMode ? snapshot : async () => [],
          review: async () => (++reviews === 1 && !withPlanMode ? revise : clean) });
        planMode?.(pi);
        pi.registerTool({ name: 'goal_plan', label: 'Fixture plan', description: 'Local fixture', parameters: Type.Object({ action: Type.String() }),
          async execute() { return { content: [{ type: 'text', text: 'Draft saved' }], details: undefined }; } });
        pi.on('before_agent_start', () => { starts++; }); pi.on('agent_settled', () => { settled++; });
      }] });
    await loader.reload();
    ({ session } = await createAgentSession({ cwd, agentDir: cwd, modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'),
      settingsManager, sessionManager: SessionManager.inMemory(cwd), resourceLoader: loader,
      tools: withPlanMode ? ['goal_plan', 'auto_review', 'read', 'write', 'edit', 'bash'] : ['goal_plan', 'auto_review'] }));
    if (withPlanMode) await session.prompt('/plan');
    await session.prompt('Prepare and review a plan; do not implement it.');
    assert.equal(requests, 6); assert.equal(reviews, withPlanMode ? 1 : 2); assert.equal(starts, 1); assert.equal(settled, 1);
    assert.match(session.getLastAssistantText(), /awaiting user approval/);
    assert.equal(session.sessionManager.getBranch().filter(e => e.customType === 'auto-review-gate').length, 1);
    if (withPlanMode) {
      assert.throws(() => readFileSync(join(cwd, 'blocked.ts')), { code: 'ENOENT' });
      assert.equal(readFileSync(join(cwd, 'plans/draft.md'), 'utf8'), planRequest.plan);
      assert.ok(hasTitleAndBody(execFileSync('jj', ['log', '-r', workingId, '--no-graph', '-T', 'description'], { cwd, encoding: 'utf8' })));
      assert.ok(session.messages.some(m => m.role === 'toolResult' && m.toolCallId === 'blocked' && m.isError));
    }
  } finally {
    session?.dispose(); rmSync(cwd, { recursive: true, force: true }); rmSync(workflowDir, { recursive: true, force: true });
    if (previousStateDir === undefined) delete process.env.PI_WORKFLOW_STATE_DIR; else process.env.PI_WORKFLOW_STATE_DIR = previousStateDir;
  }
});
test('plan-mode allows the review tool and skill manual behavior retains title/body requirement', () => {
  assert.match(readFileSync(new URL('../plan-mode/index.ts', import.meta.url), 'utf8'), /"goal_plan", "auto_review"/);
  const skill = readFileSync(new URL('../../skills/code-review/SKILL.md', import.meta.url), 'utf8');
  assert.match(skill, /Automatic read-only review/); assert.match(skill, /Manual.*behavior is unchanged/);
  assert.match(skill, /Always include both the title and body/);
});
