import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { ceiling, failureTags } from './compare.mjs';

const source = fs.readFileSync(new URL('../../extensions/semantic-search/index.ts', import.meta.url), 'utf8');

test('independent repro: per-chunk UTF-8 decoding corrupts valid JSON without a parse failure', () => {
  assert.ok(source.includes('current + chunk.toString("utf-8")'));
  const expected = JSON.stringify([{ file_path: 'café.ts', signature: 'function fox() /* 🦊 */' }]);
  const bytes = Buffer.from(expected);
  let corruptedBoundaries = 0;
  for (let split = 1; split < bytes.length; split++) {
    const chunks = [bytes.subarray(0, split), bytes.subarray(split)];
    const broken = chunks.reduce((current, chunk) => current + chunk.toString('utf-8'), '');
    assert.doesNotThrow(() => JSON.parse(broken));
    if (broken !== expected) corruptedBoundaries++;
    const decoder = new StringDecoder('utf8');
    const fixed = chunks.map(chunk => decoder.write(chunk)).join('') + decoder.end();
    assert.equal(fixed, expected);
    assert.equal(Buffer.concat(chunks).toString('utf8'), expected);
  }
  assert.equal(corruptedBoundaries, 4);
});

test('comparison price guard includes tiers and full Codex output', () => {
  assert.equal(ceiling({ api: 'openai-codex-responses', contextWindow: 272000, maxTokens: 128000,
    cost: { input: 10, cacheRead: 1, cacheWrite: 12.5, output: 50,
      tiers: [{ input: 20, cacheRead: 2, cacheWrite: 25, output: 75 }] } }), 16.4);
  assert.throws(() => ceiling({}), /Unknown/);
});

test('failure diagnostics retain finite labels, never provider message text', () => {
  assert.deepEqual(failureTags(Error('OAuth refresh expired 401 EXAMPLE_PRIVATE_VALUE')), ['oauth', 'refresh', 'expired', 'unauthorized']);
  assert.deepEqual(failureTags(Error('unrecognized EXAMPLE_PRIVATE_VALUE')), []);
});
