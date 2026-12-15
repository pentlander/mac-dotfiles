import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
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
const { hasTitleAndBody, selectChanges, snapshot, changeEvidence, identities, scanRoots, dupesEvidence } = await jiti.import('./jj.ts');
const { runReviewer, parseReview } = await jiti.import('./reviewer.ts');
const { createAssistantMessageEventStream } = await import(root + '/node_modules/@earendil-works/pi-ai/dist/index.js');
const id = 'k'.repeat(32), id2 = 'l'.repeat(32);
const change = (overrides = {}) => ({ id, commit: 'a'.repeat(40), description: 'Useful behavior\n\nExplain the change and motivation.\n', empty: false, ...overrides });
const request = { action: 'review', kind: 'implementation', context: 'Scope and focused validation results.', changeIds: [id] };
const planRequest = { action: 'review', kind: 'plan', context: 'Draft approach for review, not approval.', plan: '# Plan\nScope, constraints, acceptance and checks.' };
const clean = { verdict: 'clean', report: 'No material findings.' };
const revise = { verdict: 'revise', report: 'source.ts:12: Handle cancellation and add a focused test.' };
const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const response = result => JSON.parse(result.content[0].text);

function fixture(options = {}) {
  const events = new Map(), tools = new Map(), commands = new Map(), notices = [], calls = [];
  const entries = structuredClone(options.entries ?? []);
  let branch = entries, changes = options.changes ?? [], snapshotError = false, snapshotCalls = 0;
  const controller = new AbortController();
  const pi = { on: (n, f) => events.set(n, f), registerTool: t => tools.set(t.name, t), registerCommand: (n, c) => commands.set(n, c),
    appendEntry(type, data) { entries.push({ type: 'custom', customType: type, data: structuredClone(data) }); } };
  const ctx = { cwd: '/fixture', signal: controller.signal, hasUI: true, hasPendingMessages: () => false,
    sessionManager: { getBranch: () => branch }, ui: { notify: (...args) => notices.push(args), setStatus() {} } };
  extension(pi, {
    config: () => { if (options.configError) throw Error('PRIVATE'); return { ...DEFAULTS, ...options.config }; },
    snapshot: async (...args) => { snapshotCalls++; if (snapshotError) throw Error('PRIVATE'); return options.snapshot ? options.snapshot(...args) : structuredClone(changes); },
    evidence: async (_pi, _ctx, c) => `Pinned ${c.id} at ${c.commit}`,
    describe: options.describe ?? (async (_pi, _ctx, c, description) => { changes = changes.map(old => old.id === c.id ? { ...old, description } : old); }),
    review: async (...args) => { calls.push(args); return options.review ? options.review(...args) : { ...clean, usage }; },
  });
  const fire = (n, event = {}) => events.get(n)?.(event, ctx);
  return { pi, ctx, entries, events, tools, calls, notices, controller,
    fire, async start() { await fire('session_start'); await fire('before_agent_start'); },
    command: args => commands.get('auto-review').handler(args, ctx),
    run: (params = request) => tools.get('auto_review').execute('call', params, controller.signal, () => {}, ctx),
    mutation: (toolName = 'edit', input = { path: 'source.ts' }) => fire('tool_result', { toolName, input, isError: false }),
    setChanges: value => { changes = value; }, setBranch: value => { branch = value; }, failSnapshot: () => { snapshotError = true; },
    snapshotCalls: () => snapshotCalls,
    state: () => entries.findLast(e => e.customType === 'explicit-review-state-v1')?.data,
  };
}

test('configuration keeps reviewer availability separate from automatic settlement', () => {
  assert.equal(DEFAULTS.enabled, true); assert.equal(DEFAULTS.maxRounds, 3);
  assert.deepEqual(validateConfig({}), DEFAULTS);
  assert.equal(configure(DEFAULTS, 'model astra').model, DEFAULTS.model);
  assert.equal(configure(DEFAULTS, 'off').enabled, false);
  for (const value of [null, [], { enabled: 'true' }, { model: 'astra' }, { maxRounds: 0 }, { maxRounds: 11 }, { strict: true }]) {
    assert.throws(() => validateConfig(value));
  }
});
test('ordinary edits, plans, failures and pauses do not trigger snapshots, model reviews or settlement continuations', async () => {
  const f = fixture(); await f.start();
  await f.mutation(); await f.mutation('goal_plan', { action: 'update' });
  assert.equal(f.snapshotCalls(), 0); assert.equal(f.calls.length, 0);
  assert.equal(f.events.has('agent_before_settle'), false);
  assert.equal(response(await f.run({ action: 'blocked', context: 'User requested a pause.' })).verdict, 'blocked');
  assert.equal(f.calls.length, 0); assert.equal(f.snapshotCalls(), 0);
});
test('explicit implementation review pins evidence and checks descriptions before spending', async () => {
  const f = fixture({ changes: [change()] }); await f.start();
  const result = await f.run(); assert.equal(response(result).verdict, 'clean'); assert.deepEqual(result.usage, usage);
  assert.match(f.calls[0][0].artifact, new RegExp(id)); assert.equal(f.calls[0][0].finalRound, false);
  assert.match(response(result).instruction, /not permission to publish/);
  await assert.rejects(f.run({ ...request, changeIds: [id2] }), /current mutable ancestry/);
  f.setChanges([change({ description: 'Only a title' })]);
  const missing = response(await f.run()); assert.equal(missing.verdict, 'revise'); assert.match(missing.report, /No model call/);
  assert.equal(f.calls.length, 1);
});
test('explicit plan review accepts a complete draft and bounded saved Markdown references without code coverage', async () => {
  const f = fixture(); await f.start();
  const result = response(await f.run({ ...planRequest, planPaths: ['plans/draft.md'] }));
  assert.equal(result.verdict, 'clean'); assert.match(f.calls[0][0].artifact, /Saved plan files/);
  assert.match(f.calls[0][0].artifact, /plans\/draft\.md/);
  for (const path of ['../outside.md', '/outside.md', 'plans/../x.md', 'not-code.ts', 'plan\n.md']) {
    await assert.rejects(f.run({ ...planRequest, planPaths: [path] }), /Plan paths/);
  }
  assert.equal(f.calls.length, 1);
});
test('plan-mode description repair touches only the current jj change without a reviewer call', async () => {
  const f = fixture({ changes: [change({ description: 'Title only', empty: true }), change({ id: id2 })] }); await f.start();
  const repair = { action: 'describe', context: 'Repair current change metadata', changeIds: [id], description: 'Current title\n\nExplain the current change.' };
  await assert.rejects(f.run({ ...repair, changeIds: [id2] }), /current jj change/);
  await assert.rejects(f.run({ ...repair, description: 'Title only' }), /blank line and body/);
  assert.match((await f.run(repair)).content[0].text, /Updated title and body/);
  assert.equal(f.calls.length, 0);
});
test('final round accepts clean work or rejects material findings; a new turn resets the bounded budget', async () => {
  for (const verdict of [clean, revise]) {
    const f = fixture({ changes: [change()], config: { maxRounds: 1 }, review: () => verdict }); await f.start();
    const final = response(await f.run()); assert.equal(final.verdict, verdict.verdict);
    assert.equal(f.calls[0][0].finalRound, true);
    assert.match(final.report, verdict.verdict === 'clean' ? /Good enough for review on the final round/ : /Final review round rejected/);
    assert.equal(response(await f.run()).verdict, 'blocked'); assert.equal(f.calls.length, 1);
    await f.fire('before_agent_start'); await f.run(); assert.equal(f.calls.length, 2);
  }
});
test('an explicit review is invalidated if its pinned revision or plan changes during review', async () => {
  let f;
  f = fixture({ changes: [change()], review: () => { f.setChanges([change({ commit: 'b'.repeat(40) })]); return clean; } });
  await f.start();
  const implementation = response(await f.run()); assert.equal(implementation.verdict, 'blocked'); assert.match(implementation.report, /stale/);
  let p;
  p = fixture({ review: async () => { await p.mutation('goal_plan', { action: 'update' }); return revise; } });
  await p.start();
  const plan = response(await p.run(planRequest)); assert.equal(plan.verdict, 'blocked'); assert.match(plan.report, /unverified/);
  assert.equal(p.events.has('agent_before_settle'), false);
});
test('failed or cancelled reviewers retain usage without a clean verdict or automatic retry', async () => {
  const f = fixture({ changes: [change()], review: () => ({ verdict: 'blocked', failed: true, report: 'Review unavailable', usage }) });
  await f.start(); const result = await f.run(); assert.equal(response(result).verdict, 'blocked'); assert.deepEqual(result.usage, usage);
  assert.equal(response(await f.run()).verdict, 'blocked'); assert.equal(f.calls.length, 1);
  let ready;
  const began = new Promise(resolve => { ready = resolve; });
  const cancelled = fixture({ review: (_request, _config, _ctx, signal) => new Promise(resolve => {
    ready(); signal.addEventListener('abort', () => resolve({ ...clean, usage }), { once: true });
  }) });
  await cancelled.start(); const running = cancelled.run(planRequest); await began;
  await cancelled.fire('session_shutdown'); assert.equal(response(await running).verdict, 'blocked');
});
test('review preparation and execution cannot overlap; snapshot verification failures preserve usage', async () => {
  let ready, finish;
  const started = new Promise(resolve => { ready = resolve; });
  const f = fixture({ review: () => { ready(); return new Promise(resolve => { finish = resolve; }); } });
  await f.start(); const running = f.run(planRequest); await started;
  await assert.rejects(f.run(planRequest), /already running/); finish(clean); await running;
  let bad;
  bad = fixture({ review: () => { bad.failSnapshot(); return { ...clean, usage }; } }); await bad.start();
  const result = await bad.run(planRequest); assert.equal(response(result).verdict, 'blocked'); assert.deepEqual(result.usage, usage);
});
test('review settings and interrupted attempt follow the saved session branch', async () => {
  const f = fixture(); await f.start(); await f.command('model other/model'); await f.command('thinking low');
  await f.run(planRequest);
  const restored = fixture({ entries: f.entries }); await restored.fire('session_start'); await restored.command('status');
  assert.match(restored.notices.at(-1)[0], /other\/model, low/);
  const interruptedEntries = structuredClone(f.entries);
  interruptedEntries.at(-1).data.status = 'reviewing';
  const interrupted = fixture({ entries: interruptedEntries }); await interrupted.fire('session_start');
  assert.equal(response(await interrupted.run(planRequest)).verdict, 'blocked'); assert.equal(interrupted.calls.length, 0);
  restored.setBranch([]); await restored.fire('session_tree'); await restored.command('status');
  assert.match(restored.notices.at(-1)[0], /gpt-6-astra/);
});
test('legacy obligation state is ignored and does not resurrect a review gate', async () => {
  const f = fixture({ entries: [{ type: 'custom', customType: 'auto-review-state-v1', data: { status: 'failed', rounds: { plan: 3 } } }] });
  await f.fire('session_start'); assert.equal(f.events.has('agent_before_settle'), false);
  assert.equal(response(await f.run(planRequest)).verdict, 'clean');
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
test('isolated reviewer uses read-only tools, explicit final judgment and no parent transcript', async () => {
  const f = reviewerContext();
  const result = await runReviewer({ kind: 'implementation', context: 'Bounded brief', artifact: 'Pinned diff', finalRound: true }, DEFAULTS, f.ctx);
  assert.equal(result.verdict, 'clean'); assert.equal(result.usage.totalTokens, 15); assert.equal(f.requests.length, 1);
  const request = f.requests[0]; assert.equal(request.options.reasoning, 'xhigh');
  assert.deepEqual(request.context.messages[0].toolsAdded.map(t => t.name).sort(), ['find', 'grep', 'ls', 'read']);
  assert.match(request.context.messages[0].content, /Code Review/);
  assert.match(request.context.messages[0].content, /final allowed review round/);
  assert.equal(request.context.messages.length, 2); assert.match(JSON.stringify(request.context.messages[1].content), /Pinned diff/);
});
test('reviewer tool calls aggregate usage; malformed and incomplete responses fail visibly', async () => {
  const f = reviewerContext(n => n === 1 ? modelReply([{ type: 'toolCall', id: 'r', name: 'read', arguments: { path: 'README.md' } }], { stopReason: 'toolUse' }) : modelReply(JSON.stringify(revise)));
  const result = await runReviewer({ kind: 'plan', context: 'Brief', artifact: 'Draft' }, DEFAULTS, f.ctx);
  assert.equal(result.verdict, 'revise'); assert.equal(result.usage.totalTokens, 30);
  for (const reply of [modelReply('invalid JSON'), modelReply(JSON.stringify(clean), { stopReason: 'length' }),
    modelReply(JSON.stringify(clean), { stopReason: 'error', errorMessage: 'PRIVATE' })]) {
    const invalid = reviewerContext(() => reply);
    const failed = await runReviewer({ kind: 'plan', context: 'Brief', artifact: 'Draft' }, DEFAULTS, invalid.ctx);
    assert.equal(failed.failed, true); assert.equal(failed.verdict, 'blocked'); assert.doesNotMatch(failed.report, /PRIVATE/);
  }
});
test('runner abort and timeout reach the provider and never report clean', async () => {
  for (const mode of ['abort', 'timeout']) {
    const abort = new AbortController(); let ready;
    const began = new Promise(resolve => { ready = resolve; });
    const f = reviewerContext((_n, _c, options) => new Promise(resolve => {
      ready(); options.signal.addEventListener('abort', () => resolve(modelReply('', { stopReason: 'aborted' })), { once: true });
    }));
    const running = runReviewer({ kind: 'plan', context: 'Brief', artifact: 'Draft' },
      { ...DEFAULTS, timeoutSeconds: .02 }, f.ctx, abort.signal);
    await began; if (mode === 'abort') abort.abort();
    const result = await running;
    assert.equal(result.verdict, 'blocked'); assert.equal(result.failed, true);
    assert.equal(f.requests.length, 1);
  }
});
test('runner stops at 40 read-only tool turns and retains incurred usage', async () => {
  const f = reviewerContext(n => modelReply([{ type: 'toolCall', id: `read${n}`, name: 'ls', arguments: { path: '.' } }], { stopReason: 'toolUse' }));
  const result = await runReviewer({ kind: 'plan', context: 'Brief', artifact: 'Draft' }, DEFAULTS, f.ctx);
  assert.equal(f.requests.length, 40); assert.equal(result.failed, true); assert.equal(result.verdict, 'blocked');
  assert.match(result.report, /40-turn limit/); assert.equal(result.usage.totalTokens, 40 * 15);
});
test('real disposable jj repo pins diffs and validates selected title/body', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-explicit-review-'));
  const run = (...args) => execFileSync('jj', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const pi = { async exec(cmd, args, options) { try { return { stdout: execFileSync(cmd, args, { ...options, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), code: 0, killed: false }; }
    catch (e) { return { stdout: '', stderr: e.stderr, code: e.status ?? 1, killed: false }; } } };
  try {
    run('git', 'init', '.'); run('describe', '-m', 'Useful title\n\nWhy this is needed.');
    writeFileSync(join(cwd, 'source.txt'), 'initial\n'); const before = await snapshot(pi, { cwd });
    assert.equal(before.length, 1); assert.equal(hasTitleAndBody(before[0].description), true);
    assert.deepEqual(selectChanges([before[0].id], before), before);
    writeFileSync(join(cwd, 'source.txt'), 'updated\n'); const after = await snapshot(pi, { cwd });
    assert.notDeepEqual(identities(before), identities(after));
    const evidence = await changeEvidence(pi, { cwd }, before[0]); assert.match(evidence, /\+initial/); assert.doesNotMatch(evidence, /\+updated/);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
test('duplicate scans cover the outermost project of each changed file', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-review-roots-'));
  try {
    for (const dir of ['packages/storage/crates/a', 'packages/storage/crates/b', 'packages/web/src', 'docs']) mkdirSync(join(cwd, dir), { recursive: true });
    writeFileSync(join(cwd, 'packages/storage/Cargo.toml'), ''); writeFileSync(join(cwd, 'packages/storage/crates/a/Cargo.toml'), '');
    writeFileSync(join(cwd, 'packages/web/package.json'), '{}');
    assert.deepEqual(scanRoots(cwd, ['packages/storage/crates/a/src/lib.rs', 'packages/storage/crates/b/x.rs', 'packages/web/src/a.ts', 'docs/x.md']),
      ['docs', 'packages/storage', 'packages/web']);
    writeFileSync(join(cwd, 'package.json'), '{}');
    assert.deepEqual(scanRoots(cwd, ['docs/x.md']), ['.']);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
test('the pinned evidence reports a change that copies an existing function', async t => {
  try { execFileSync('code-search', ['dupes', '--help'], { stdio: 'ignore' }); } catch { return t.skip('code-search is not installed'); }
  const cwd = mkdtempSync(join(tmpdir(), 'pi-review-dupes-'));
  const run = (...args) => execFileSync('jj', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const pi = { async exec(cmd, args, options) { try { return { stdout: execFileSync(cmd, args, { ...options, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), code: 0, killed: false }; }
    catch (e) { return { stdout: '', stderr: e.stderr, code: e.status ?? 1, killed: false }; } } };
  const helper = name => `pub fn ${name}(dir: &Path) -> Store {
    let store = Store::open_with(dir.join("store"), Config { chunk_size: 16 * 1024, direct_io: false })
        .expect("open store");
    store.register("blocks").expect("register");
    store.set_quota(Quota::bytes(1 << 30)).expect("quota");
    store
}
`;
  try {
    run('git', 'init', '.'); writeFileSync(join(cwd, 'store.rs'), helper('open_store'));
    run('describe', '-m', 'Base\n\nThe helper.'); run('new', '-m', 'Copy\n\nA second copy.');
    writeFileSync(join(cwd, 'other.rs'), helper('fresh_store'));
    const [copy] = await snapshot(pi, { cwd });
    const evidence = await dupesEvidence(pi, { cwd }, copy);
    assert.match(evidence, /Duplicate-code scan/); assert.match(evidence, /other\.rs:1 +fresh_store/); assert.match(evidence, /store\.rs:1 +open_store/);
    run('new');
    writeFileSync(join(cwd, 'notes.txt'), 'unrelated\n'); const [notes] = await snapshot(pi, { cwd });
    assert.equal(await dupesEvidence(pi, { cwd }, notes), '');
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
test('installed AgentSession settles an ordinary draft without review, then reviews only an explicit checkpoint', async () => {
  const { createAgentSession, DefaultResourceLoader, ModelRuntime, SettingsManager, SessionManager } = await import(root + '/dist/index.js');
  const { Type } = await import(root + '/node_modules/typebox/build/index.mjs');
  const cwd = mkdtempSync(join(tmpdir(), 'pi-explicit-review-session-'));
  let session;
  try {
    const runtime = await ModelRuntime.create({ authPath: join(cwd, 'auth.json'), modelsPath: null,
      refreshOnCreate: false, allowModelNetwork: false });
    const replies = [
      modelReply([{ type: 'toolCall', id: 'w1', name: 'write', arguments: { path: 'draft.md', content: planRequest.plan } }], { stopReason: 'toolUse' }),
      modelReply([{ type: 'toolCall', id: 'p1', name: 'goal_plan', arguments: { action: 'create' } }], { stopReason: 'toolUse' }),
      modelReply('Draft ready without review.'),
      modelReply([{ type: 'toolCall', id: 'r1', name: 'auto_review', arguments: planRequest }], { stopReason: 'toolUse' }),
      modelReply('Reviewed draft; awaiting approval.'),
    ];
    let requests = 0, reviews = 0, snapshots = 0, settled = 0;
    runtime.registerProvider('fixture', { api: 'openai-responses', apiKey: 'local-fixture', baseUrl: 'http://unused.invalid',
      models: [{ id: 'fixture', name: 'Fixture', reasoning: true, input: ['text'], contextWindow: 128000, maxTokens: 16000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      streamSimple() { const stream = createAssistantMessageEventStream();
        stream.end({ ...replies[requests++], provider: 'fixture', model: 'fixture' }); return stream;
      } });
    await runtime.getAvailable('fixture');
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: 'off' });
    const loader = new DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager, noExtensions: true, noSkills: true,
      noPromptTemplates: true, noThemes: true, noContextFiles: true, extensionFactories: [pi => {
        extension(pi, { config: () => DEFAULTS, snapshot: async () => { snapshots++; return []; },
          review: async () => { reviews++; return clean; } });
        pi.registerTool({ name: 'goal_plan', label: 'Fixture plan', description: 'Local fixture',
          parameters: Type.Object({ action: Type.String() }),
          async execute() { return { content: [{ type: 'text', text: 'Draft saved' }], details: undefined }; } });
        pi.on('agent_settled', () => { settled++; });
      }] });
    await loader.reload();
    ({ session } = await createAgentSession({ cwd, agentDir: cwd, modelRuntime: runtime,
      model: runtime.getModel('fixture', 'fixture'), settingsManager, sessionManager: SessionManager.inMemory(cwd),
      resourceLoader: loader, tools: ['write', 'goal_plan', 'auto_review'] }));
    await session.prompt('Write a draft plan and stop; do not review it.');
    assert.equal(readFileSync(join(cwd, 'draft.md'), 'utf8'), planRequest.plan);
    assert.equal(requests, 3); assert.equal(reviews, 0); assert.equal(snapshots, 0); assert.equal(settled, 1);
    assert.match(session.getLastAssistantText(), /without review/);
    assert.equal(session.sessionManager.getBranch().filter(e => e.customType === 'auto-review-gate').length, 0);
    await session.prompt('Review the draft checkpoint explicitly.');
    assert.equal(requests, 5); assert.equal(reviews, 1); assert.equal(snapshots, 2); assert.equal(settled, 2);
    assert.match(session.getLastAssistantText(), /awaiting approval/);
  } finally { session?.dispose(); rmSync(cwd, { recursive: true, force: true }); }
});
test('plan mode still exposes explicit review and the manual code-review skill retains metadata rules', () => {
  assert.match(readFileSync(new URL('../plan-mode/index.ts', import.meta.url), 'utf8'), /"goal_plan", "auto_review"/);
  assert.match(readFileSync(new URL('../plan-mode/README.md', import.meta.url), 'utf8'), /only for the current jj change/);
  assert.match(readFileSync(new URL('../../skills/code-review/SKILL.md', import.meta.url), 'utf8'), /Always include both the title and body/);
});
