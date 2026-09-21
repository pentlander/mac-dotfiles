import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { costCeiling, boundedFetch, publicResult, parseOptions } from './run.mjs';

test('worst-case input/output cost must be known and within allowance', () => {
  assert.equal(costCeiling({ contextWindow: 200000, cost: { input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 5 } }), 0.27);
  for (const model of [{}, { contextWindow: Infinity, cost: {} }, { contextWindow: 200000, cost: { input: 50, cacheRead: 1, cacheWrite: 50, output: 50 } }]) assert.throws(() => costCeiling(model));
});

test('second provider fetch is blocked without invoking the transport', async () => {
  let requests = 0;
  const transport = boundedFetch(async () => { requests++; return 'ok'; });
  assert.equal(await transport.fetch('url'), 'ok');
  await assert.rejects(transport.fetch('url'), /exhausted/);
  assert.equal(requests, 1);
  assert.equal(transport.count, 1);
});

const usage = { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { total: 0.0002 } };
test('only public final text is retained, with usage and incomplete status', () => {
  const response = { stopReason: 'stop', usage, content: [{ type: 'thinking', thinking: 'PRIVATE' }, { type: 'text', text: 'Candidate finding' }] };
  assert.equal(publicResult(response).text, 'Candidate finding');
  assert.equal(publicResult(response).status, 'candidate');
  assert.ok(!JSON.stringify(publicResult(response)).includes('PRIVATE'));
  assert.equal(publicResult({ ...response, stopReason: 'length' }).status, 'incomplete');
  assert.throws(() => publicResult({ ...response, usage: undefined }), /Missing usage/);
});

test('worker model choices are explicit; Haiku remains the default, no automatic fallback', () => {
  assert.equal(parseOptions([]).profile, 'haiku');
  assert.deepEqual(parseOptions(['--model', 'luna']), { profile: 'luna', provider: 'openai-codex', model: 'gpt-5.6-luna', thinking: 'low', runHash: undefined });
  assert.equal(parseOptions(['--model', 'astra-low']).model, 'gpt-6-astra');
  assert.equal(parseOptions(['--model', 'astra-low']).thinking, 'low');
  for (const args of [['--model', 'auto'], ['--model'], ['--model', 'luna', '--model', 'haiku'], ['--run', 'bad'], ['--unknown', 'x']]) assert.throws(() => parseOptions(args));
});

test('Codex reserves full catalog output, all price tiers and refuses unknown or excessive bounds', () => {
  const model = { api: 'openai-codex-responses', contextWindow: 272000, maxTokens: 128000,
    cost: { input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25,
      tiers: [{ inputTokensAbove: 272000, input: 0.4, output: 1.8, cacheRead: 0.04, cacheWrite: 0.5 }] } };
  assert.equal(costCeiling(model), 0.3664);
  assert.throws(() => costCeiling({ ...model, maxTokens: undefined }), /Unknown/);
  assert.throws(() => costCeiling({ ...model, maxTokens: 1e8 }), /exceeds/);
  assert.throws(() => costCeiling({ ...model, cost: { ...model.cost, tiers: [{ input: 1 }] } }), /Unknown/);
});

test('constraint extraction has a separate explicit case and bounded allowance', () => {
  const args = ['--case', 'skill-constraints-v1', '--model', 'astra-low'];
  assert.equal(parseOptions(args).caseId, 'skill-constraints-v1');
  for (const invalid of [['--case', 'unknown', '--model', 'astra-low'], ['--case', 'skill-constraints-v1'], [...args, '--case', 'skill-constraints-v1']]) assert.throws(() => parseOptions(invalid));
  const model = { api: 'openai-codex-responses', contextWindow: 272000, maxTokens: 128000,
    cost: { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5,
      tiers: [{ input: 20, output: 75, cacheRead: 2, cacheWrite: 25 }] } };
  assert.throws(() => costCeiling(model), /exceeds/);
  assert.equal(costCeiling(model, 16.4), 16.4);
  assert.throws(() => costCeiling(model, 16.39), /exceeds/);
  for (const cap of [NaN, Infinity, 0, -1]) assert.throws(() => costCeiling(model, cap));
  const response = { stopReason: 'stop', usage: { ...usage, cost: { total: 1.01 } }, content: [{ type: 'text', text: '{}' }] };
  assert.equal(publicResult(response).status, 'incomplete');
  assert.equal(publicResult(response, 16.4).status, 'candidate');
});

for (const profile of [undefined, 'luna', 'astra-low']) {
  test(`CLI ${profile ?? 'default'} is dry-run and makes no request`, () => {
    const args = [new URL('./run.mjs', import.meta.url).pathname, ...(profile ? ['--model', profile] : [])];
    const result = JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8' }));
    assert.match(result.mode, /dry-run/);
    assert.equal(result.sourceHash.length, 64);
    assert.equal(result.limits.requests, 1);
    assert.equal(result.profile, profile ?? 'haiku');
  });
}
