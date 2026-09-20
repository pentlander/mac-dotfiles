import assert from 'node:assert/strict';
import test from 'node:test';
import { createJiti } from '/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.mjs';
const root = '/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent';
const jiti = createJiti(import.meta.url, { alias: {
  '@earendil-works/pi-coding-agent': root + '/dist/index.js',
  '@earendil-works/pi-ai': root + '/node_modules/@earendil-works/pi-ai/dist/index.js',
} });
const extension = await jiti.import('./index.ts', { default: true });
const { compact } = await import(root + '/dist/index.js');
const CONFIG = 'compaction-thinking-config-v1';
const usage = { input: 12, output: 7, cacheRead: 0, cacheWrite: 0, totalTokens: 19,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const model = { id: 'fake', name: 'Fake', provider: 'fake', api: 'openai-responses', reasoning: true, thinkingLevelMap: { xhigh: 'xhigh', max: 'max' }, maxTokens: 32000, contextWindow: 128000 };
const reply = (patch = {}) => ({ role: 'assistant', content: [{ type: 'text', text: 'Preserved summary' }],
  stopReason: 'stop', usage, api: model.api, provider: model.provider, model: model.id, timestamp: 1, ...patch });
function preparation(split = false) {
  return { firstKeptEntryId: 'kept-entry', tokensBefore: 42000, isSplitTurn: split,
    messagesToSummarize: [{ role: 'user', content: 'Finish the public fixture task', timestamp: 1 }],
    turnPrefixMessages: split ? [{ role: 'user', content: 'Continue the fixture change', timestamp: 2 }] : [],
    previousSummary: 'Earlier decisions', fileOps: { read: new Set(['read.ts']), edited: new Set(['edit.ts']), written: new Set(['new.ts']) },
    settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 } };
}
function fixture(options = {}) {
  const events = new Map(), commands = new Map(), entries = [...(options.entries ?? [])], notices = [], calls = [], authCalls = [];
  let branch = entries;
  const controller = new AbortController();
  const pi = { on: (name, handler) => events.set(name, handler), registerCommand: (name, command) => commands.set(name, command),
    appendEntry(type, data) { if (options.appendFails) throw Error('PRIVATE'); entries.push({ type: 'custom', customType: type, data }); },
    getThinkingLevel: () => options.thinking ?? 'xhigh', setThinkingLevel() { throw Error('Must not change coding thinking'); } };
  const provider = { streamSimple(requestModel, context, streamOptions) {
    calls.push({ model: requestModel, context, options: streamOptions });
    return { result: async () => options.respond ? options.respond(calls.length, controller) : reply() };
  } };
  const ctx = { model: options.model ?? model, thinkingLevel: options.thinking ?? 'xhigh', hasUI: true,
    sessionManager: { getBranch: () => branch }, ui: { notify: (...args) => notices.push(args) },
    modelRegistry: { getProvider: () => options.missingProvider ? undefined : provider,
      async getApiKeyAndHeaders(m) { authCalls.push(m); return options.auth ?? { ok: true, apiKey: 'fixture-key', headers: { 'X-Fixture': 'yes' }, baseUrl: 'https://fixture.invalid', env: { FIXTURE: 'yes' } }; },
      complete() { throw Error('Must use provider.streamSimple for portable reasoning options'); } } };
  let settingsReads = 0;
  extension(pi, () => { settingsReads++; return options.retry ?? { enabled: false, maxRetries: 0, baseDelayMs: 0 }; });
  const event = { preparation: preparation(options.split), customInstructions: 'Preserve constraints', reason: options.reason ?? 'manual', signal: controller.signal };
  return { pi, ctx, event, controller, events, commands, entries, notices, calls, authCalls,
    get settingsReads() { return settingsReads; },
    fire: (name, e = {}) => events.get(name)?.(e, ctx),
    command: (args = '') => commands.get('compaction-thinking').handler(args, ctx),
    run: () => events.get('session_before_compact')(event, ctx), setBranch: (value) => { branch = value; } };
}

test('current by default; status/invalid commands make no calls or configuration changes', async () => {
  const app = fixture(); await app.fire('session_start');
  assert.equal(await app.run(), undefined); await app.command('status'); await app.command('invalid');
  assert.equal(app.calls.length, 0); assert.equal(app.settingsReads, 0); assert.equal(app.entries.length, 0);
  assert.match(app.notices[0][0], /current/); assert.match(app.notices[1][0], /Usage:/);
});
test('bare command toggles low/current; explicit levels are idempotent and do not start compaction', async () => {
  const app = fixture(); await app.command(); await app.command('low'); await app.command('status');
  assert.deepEqual(app.entries.map(e => e.data.level), ['low']); assert.equal(app.calls.length, 0);
  await app.command(); await app.command('current'); assert.deepEqual(app.entries.map(e => e.data.level), ['low', 'current']);
  assert.equal(await app.run(), undefined); assert.equal(app.ctx.thinkingLevel, 'xhigh');
});
test('on survives reload/resume; tree navigation and new sessions use their own branch mode', async () => {
  const app = fixture(); await app.command('on');
  for (const reason of ['reload', 'resume', 'fork']) {
    const restored = fixture({ entries: app.entries }); await restored.fire('session_start', { reason });
    assert.ok((await restored.run()).compaction);
    restored.setBranch([]); await restored.fire('session_tree'); assert.equal(await restored.run(), undefined);
  }
  app.setBranch([]); await app.fire('session_start', { reason: 'new' }); assert.equal(await app.run(), undefined);
});
test('latest current or malformed config wins over an older override', async () => {
  for (const data of [{ version: 2, level: 'current' }, { version: 2, level: 'invalid' }, { version: 1, enabled: false }, { version: 9, enabled: true }, null, { version: 1, enabled: 'true' }]) {
    const app = fixture({ entries: [{ type: 'custom', customType: CONFIG, data: { version: 1, enabled: true } }, { type: 'custom', customType: CONFIG, data }] });
    await app.fire('session_start'); assert.equal(await app.run(), undefined);
  }
});
test('failed persistence leaves the prior mode unchanged and hides exception text', async () => {
  const app = fixture({ appendFails: true }); await app.command('on');
  assert.equal(await app.run(), undefined); assert.equal(app.entries.length, 0); assert.doesNotMatch(JSON.stringify(app.notices), /PRIVATE/);
});
for (const reason of ['manual', 'threshold', 'overflow']) {
  test(`${reason} compaction uses low effort and retains native prompts, boundaries, tracking and usage`, async () => {
    const app = fixture({ reason }); await app.command('on');
    const before = structuredClone(app.event.preparation), result = await app.run();
    assert.equal(app.calls.length, 1); assert.equal(app.calls[0].options.reasoning, 'low');
    assert.equal(app.calls[0].options.signal, app.controller.signal);
    assert.equal(app.calls[0].options.cacheRetention, 'none'); assert.ok(app.calls[0].options.sessionId);
    assert.equal(app.calls[0].options.apiKey, 'fixture-key'); assert.deepEqual(app.calls[0].options.headers, { 'X-Fixture': 'yes' });
    assert.deepEqual(app.calls[0].options.env, { FIXTURE: 'yes' }); assert.equal(app.calls[0].model.baseUrl, 'https://fixture.invalid');
    assert.equal(result.compaction.firstKeptEntryId, 'kept-entry'); assert.equal(result.compaction.tokensBefore, 42000);
    assert.deepEqual(result.compaction.details, { readFiles: ['read.ts'], modifiedFiles: ['edit.ts', 'new.ts'] });
    assert.deepEqual(result.compaction.usage, usage); assert.deepEqual(app.event.preparation, before);
    assert.equal(app.ctx.thinkingLevel, 'xhigh'); assert.equal(app.entries.length, 1);
    const nativeCalls = [];
    const native = await compact(app.event.preparation, model, undefined, undefined, app.event.customInstructions, app.controller.signal, 'low',
      (_m, context, opts) => { nativeCalls.push({ context, opts }); return { result: async () => reply() }; }, undefined, { enabled: false });
    assert.deepEqual(result.compaction, native);
    assert.deepEqual(app.calls[0].context, nativeCalls[0].context);
    assert.equal(app.calls[0].options.maxTokens, nativeCalls[0].opts.maxTokens);
  });
}
test('split-turn summaries both use low and combine their usage', async () => {
  const app = fixture({ split: true }); await app.command('on'); const result = await app.run();
  assert.equal(app.calls.length, 2); assert.ok(app.calls.every(c => c.options.reasoning === 'low'));
  assert.equal(result.compaction.usage.totalTokens, 38); assert.match(result.compaction.summary, /Turn Context \(split turn\)/);
});
test('matching effort and non-reasoning models stay on the native path', async () => {
  for (const options of [{ thinking: 'low' }, { model: { ...model, reasoning: false } }]) {
    const app = fixture(options); await app.command('on'); assert.equal(await app.run(), undefined); assert.equal(app.calls.length, 0);
  }
});
for (const level of ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
  test(`explicit ${level} overrides compaction only and survives reload`, async () => {
    const app = fixture({ thinking: level === 'xhigh' ? 'high' : 'xhigh' });
    await app.command(level); assert.deepEqual(app.entries[0].data, { version: 2, level });
    const restored = fixture({ entries: app.entries, thinking: app.ctx.thinkingLevel });
    await restored.fire('session_start'); assert.ok((await restored.run()).compaction);
    assert.equal(restored.calls[0].options.reasoning, level === 'off' ? undefined : level);
    assert.equal(restored.ctx.thinkingLevel, app.ctx.thinkingLevel);
  });
}
test('current follows subsequent conversation-level changes without capturing a level', async () => {
  const app = fixture(); await app.command('low'); await app.command('current');
  for (const thinking of ['high', 'minimal', 'off', 'max']) {
    app.ctx.thinkingLevel = thinking; assert.equal(await app.run(), undefined);
    await app.command('status'); assert.match(app.notices.at(-1)[0], new RegExp(`follows conversation: ${thinking}`));
  }
  assert.equal(app.calls.length, 0); assert.equal(app.entries.at(-1).data.level, 'current');
});
test('unsupported levels are clamped by Pi and reported, without changing the saved choice', async () => {
  const app = fixture({ model: { ...model, thinkingLevelMap: { max: null, xhigh: null, off: null } } });
  await app.command('max'); assert.match(app.notices.at(-1)[0], /model uses high/);
  assert.ok((await app.run()).compaction); assert.equal(app.calls[0].options.reasoning, 'high');
  assert.equal(app.entries.at(-1).data.level, 'max');
});
test('legacy enabled entries restore low, and completion offers levels plus current', async () => {
  const app = fixture({ entries: [{ type: 'custom', customType: CONFIG, data: { version: 1, enabled: true } }] });
  await app.fire('session_start'); assert.ok((await app.run()).compaction); assert.equal(app.calls[0].options.reasoning, 'low');
  assert.deepEqual(app.commands.get('compaction-thinking').getArgumentCompletions('cu'), [{ value: 'current', label: 'current' }]);
});
test('explicit low may raise compaction effort from off without changing coding effort', async () => {
  const app = fixture({ thinking: 'off' }); await app.command('low'); assert.ok((await app.run()).compaction);
  assert.equal(app.calls[0].options.reasoning, 'low'); assert.equal(app.ctx.thinkingLevel, 'off');
});
test('saved retry policy retries transient failures at low effort', async () => {
  const app = fixture({ retry: { enabled: true, maxRetries: 1, baseDelayMs: 0 },
    respond: n => n === 1 ? reply({ stopReason: 'error', errorMessage: '503 service unavailable' }) : reply() });
  await app.command('on'); assert.ok((await app.run()).compaction); assert.equal(app.calls.length, 2);
  assert.ok(app.calls.every(c => c.options.reasoning === 'low'));
});
test('failure, truncated/empty/aborted responses and tool calls cancel without high-effort fallback', async () => {
  for (const response of [reply({ stopReason: 'error', errorMessage: 'PRIVATE' }), reply({ stopReason: 'length' }),
    reply({ content: [{ type: 'text', text: '  ' }] }), reply({ stopReason: 'aborted' }),
    reply({ content: [{ type: 'text', text: 'summary' }, { type: 'toolCall', id: '1', name: 'bad', arguments: {} }] })]) {
    const app = fixture({ respond: () => response }); await app.command('on');
    assert.deepEqual(await app.run(), { cancel: true }); assert.equal(app.calls.length, 1);
    assert.equal(app.entries.length, 1); assert.doesNotMatch(JSON.stringify(app.notices), /PRIVATE/);
  }
});
test('auth/provider failures and pre-abort make no provider request', async () => {
  for (const options of [{ auth: { ok: false, error: 'PRIVATE' } }, { missingProvider: true }, { abort: true }]) {
    const app = fixture(options); await app.command('on'); if (options.abort) app.controller.abort();
    assert.deepEqual(await app.run(), { cancel: true }); assert.equal(app.calls.length, 0);
    assert.doesNotMatch(JSON.stringify(app.notices), /PRIVATE/);
  }
});
test('abort during response cannot save a partial summary', async () => {
  const app = fixture({ respond: (_n, controller) => { controller.abort(); return reply(); } });
  await app.command('on'); assert.deepEqual(await app.run(), { cancel: true });
});
test('selecting current mid-flight affects the next attempt, not coding effort or the current request', async () => {
  let finish;
  const app = fixture({ respond: () => new Promise(resolve => { finish = resolve; }) });
  await app.command('on'); const running = app.run();
  await new Promise(resolve => setImmediate(resolve)); assert.equal(app.calls.length, 1);
  await app.command('current'); finish(reply()); assert.ok((await running).compaction);
  assert.equal(await app.run(), undefined); assert.equal(app.ctx.thinkingLevel, 'xhigh');
});
