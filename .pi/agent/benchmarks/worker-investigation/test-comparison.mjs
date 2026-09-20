import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createJiti } from '/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.mjs';
import { StringDecoder } from 'node:string_decoder';
import { ceiling, failureTags } from './compare.mjs';

// Historical reproduction deliberately uses the frozen pre-fix fixture, not current production code.
const source = fs.readFileSync(new URL('./capture-case.txt', import.meta.url), 'utf8');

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

test('replacement characters can falsely exhaust a raw-byte capture limit', () => {
  const chunks = [Buffer.from([0xc3]), Buffer.from([0xa9])];
  const limit = 2;
  let current = '', overflow = false;
  for (const chunk of chunks) {
    if (Buffer.byteLength(current) + chunk.byteLength > limit) { overflow = true; break; }
    current += chunk.toString('utf-8');
  }
  assert.equal(Buffer.concat(chunks).byteLength, limit);
  assert.equal(Buffer.concat(chunks).toString('utf8'), 'é');
  assert.equal(overflow, true);
});

test('Haiku false positive: successful stdout is returned intact even when omitted from diagnostic logs', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-capture-check-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const body = source.slice(source.indexOf('function runCodeSearch('));
  const file = path.join(dir, 'capture.ts');
  fs.writeFileSync(file, 'export default function(spawn, appendSearchLog) {\nconst CODE_SEARCH_BIN="code-search", CODE_SEARCH_TIMEOUT_MS=120000, MAX_CAPTURE_BYTES=10485760;\n' + body + '\nreturn runCodeSearch;\n}');
  const factory = await createJiti(import.meta.url).import(file, { default: true });
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null });
  const logs = [];
  const run = factory(() => child, message => logs.push(message));
  const response = run([], dir);
  child.stdout.end('FOUND: result123');
  child.stderr.end();
  child.exitCode = 0;
  child.emit('close', 0, null);
  const result = await response;
  assert.equal(result.ok, true);
  assert.equal(result.stdout, 'FOUND: result123');
  assert.ok(!logs.join('').includes('FOUND: result123'));
});

test('Haiku follow-up keeps the identical task and uses a separate one-request admission', () => {
  const script = new URL('./compare.mjs', import.meta.url).pathname;
  const original = JSON.parse(execFileSync(process.execPath, [script], { encoding: 'utf8' }));
  const followup = JSON.parse(execFileSync(process.execPath, [script, '--haiku-followup'], { encoding: 'utf8' }));
  assert.equal(original.sourceHash, '44bc72df41ee5c779274650a1c6c48248bbfb4b2b6f54ae335a6de1d355f23de');
  assert.equal(followup.sourceHash, original.sourceHash);
  assert.deepEqual(followup.order, ['haiku']);
  assert.notEqual(followup.case, original.case);
  assert.equal(followup.limits.modelRequests, 1);
  assert.equal(followup.limits.maxWorstCaseSdkCost, 1);
  assert.match(followup.mode, /dry-run/);
});

test('Astra effort comparison keeps task/model fixed and uses a fresh three-attempt admission', () => {
  const script = new URL('./compare.mjs', import.meta.url).pathname;
  const original = JSON.parse(execFileSync(process.execPath, [script], { encoding: 'utf8' }));
  const effort = JSON.parse(execFileSync(process.execPath, [script, '--astra-effort'], { encoding: 'utf8' }));
  assert.equal(effort.sourceHash, original.sourceHash);
  assert.notEqual(effort.case, original.case);
  assert.deepEqual(effort.order, ['astra-low', 'astra-medium', 'astra-high']);
  assert.deepEqual(effort.variants.map(v => v.thinking), ['low', 'medium', 'high']);
  assert.ok(effort.variants.every(v => v.model === 'gpt-6-astra' && v.provider === 'openai-codex'));
  assert.equal(effort.limits.modelRequests, 3);
  assert.match(effort.mode, /dry-run/);
});

test('hard scheduler case is separate, bounds all three attempts and pins the local oracle', () => {
  const script = new URL('./compare.mjs', import.meta.url).pathname;
  const result = JSON.parse(execFileSync(process.execPath, [script, '--astra-scheduler'], { encoding: 'utf8' }));
  assert.equal(result.case, 'astra-scheduler-comparison-v1');
  assert.equal(result.sourceHash, '2eaa42b0848b4000792a85e79230270bf6e3b8db8ab83a4112ac742fe6e32896');
  assert.deepEqual(result.order, ['astra-low', 'astra-medium', 'astra-high']);
  assert.equal(result.limits.modelRequests, 3);
  assert.equal(result.limits.perModelMs, 120000);
  assert.deepEqual(result.oracleHashes.map(x => x.name), ['SCHEDULER-ORACLE.md', 'test-scheduler-oracle.mjs']);
  assert.equal(result.oracleHashes[0].sha256, '6a24c477024852d86b6095e7efd332475f3ce1b0498a2553fd5b1bb7995e6202');
  assert.equal(result.oracleHashes[1].sha256, 'e585780fe07fe8a79eff09578ff671b9492b0b22f7462e07e6111f469b5eca5b');
  assert.match(result.mode, /dry-run/);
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
