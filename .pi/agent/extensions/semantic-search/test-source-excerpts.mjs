import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createJiti } from '/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.mjs';
const piRoot = '/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent';
const jiti = createJiti(import.meta.url, { alias: {
  '@earendil-works/pi-coding-agent': piRoot + '/dist/index.js',
  '@earendil-works/pi-ai': piRoot + '/node_modules/@earendil-works/pi-ai/dist/index.js',
  '@earendil-works/pi-tui': piRoot + '/node_modules/@earendil-works/pi-tui/dist/index.js',
  typebox: piRoot + '/node_modules/typebox/build/index.mjs',
} });
const extension = await jiti.import('./index.ts', { default: true });
const { parseSearchResults, appendSearchSource } = await jiti.import('./source-excerpts.ts');
const tools = new Map();
extension({ registerTool: t => tools.set(t.name, t), registerCommand() {}, on() {} });
const tool = tools.get('semantic_search');
const sample = '// file scope\nexport function alpha(x: number) {\n  return x + 1;\n}\n\nexport function beta() {\n  return "🦊";\n}\n';
const result = (patch = {}) => ({ file_path: 'a.ts', name: 'alpha', kind: 'function', language: 'typescript', line: 2, end_line: 4, signature: 'alpha(x: number)', score: 0.88, ...patch });
function fixture(t, files = { 'a.ts': sample }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-semantic-source-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), body);
  }
  return dir;
}
function fake(t, dir, results, before = '') {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'code-search'), `#!${process.execPath}\n${before}\nconsole.log(${JSON.stringify(typeof results === 'string' ? results : JSON.stringify(results))});`, { mode: 0o755 });
  const old = process.env.PATH;
  process.env.PATH = bin + path.delimiter + old;
  t.after(() => { process.env.PATH = old; });
}
const call = (dir, params = {}, signal) => tool.execute('source-test', { query: 'increment a number', ...params }, signal, undefined, { cwd: dir });
const text = r => r.content[0].text;
const withoutTime = value => value.replace(/\(\d+ms\)/, '(TIME)');
const direct = (dir, results, patch = {}) => appendSearchSource({ text: 'Ranked results', results, workspaceRoot: dir, target: dir, cwd: dir, startedAt: Infinity, maxBytes: 50 * 1024, maxLines: 2000, ...patch });
function bounded(body) { assert.ok(Buffer.byteLength(body) <= 50 * 1024); assert.ok(body.split('\n').length <= 2000); }

test('default and false output remain identical; opt-in keeps ranking and CLI filters', async t => {
  const dir = fixture(t);
  const argvFile = path.join(dir, 'argv.json');
  fake(t, dir, [result(), result({ name: 'beta', line: 6, end_line: 8, signature: null, score: 0.7 })],
    `require('fs').writeFileSync(${JSON.stringify(argvFile)},JSON.stringify(process.argv.slice(2)));`);
  assert.equal(tool.parameters.properties.includeSource.type, 'boolean');
  const a = await call(dir), b = await call(dir, { includeSource: false });
  assert.equal(withoutTime(text(a)), withoutTime(text(b)));
  assert.equal('source' in a.details, false);
  const c = await call(dir, { includeSource: true, path: '@.', query: ['increment', '--flag-like query'], top_k: 2, threshold: 0.2, language: 'typescript', kind: 'function' });
  const args = JSON.parse(fs.readFileSync(argvFile, 'utf8'));
  assert.deepEqual(args.slice(-3), ['--', 'increment', '--flag-like query']);
  for (const arg of ['--top-k', '2', '--threshold', '0.2', '--language', 'typescript', '--kind', 'function']) assert.ok(args.includes(arg));
  assert.equal(c.details.source.included, 2);
  assert.ok(text(c).includes('"a.ts":2-4\n2: export function alpha(x: number) {\n3:   return x + 1;\n4: }'));
  assert.ok(text(c).indexOf('alpha(x: number)') < text(c).indexOf('beta'));
  bounded(text(c));
});

test('workspace-relative paths resolve from repository root, but excerpts stay within target subdirectory', async t => {
  const dir = fixture(t, { 'src/a.ts': sample, 'other.ts': 'function outside() {}' });
  execFileSync('jj', ['git', 'init', dir]);
  fake(t, dir, [result({ file_path: 'src/a.ts' }), result({ file_path: 'other.ts', line: 1, end_line: 1 })]);
  const r = await call(path.join(dir, 'src'), { includeSource: true });
  assert.equal(r.details.source.included, 1);
  assert.match(text(r), /"a.ts":2-4/);
  assert.match(text(r), /path outside requested target/);
  assert.doesNotMatch(text(r), /1: function outside/);
});

test('external requested directories and absolute backend paths use current-file source', async t => {
  const cwd = fixture(t, {}), target = fixture(t);
  fake(t, target, [result({ file_path: path.join(target, 'a.ts') })]);
  const r = await call(cwd, { path: target, includeSource: true });
  assert.equal(r.details.source.included, 1, text(r));
  assert.match(text(r), /3:   return x \+ 1;/);
});

test('missing end lines are omitted, never guessed as one-line implementations', t => {
  const dir = fixture(t);
  const r = direct(dir, [result({ end_line: null })]);
  assert.equal(r.source.included, 0);
  assert.match(r.text, /missing or invalid source range/);
});

test('lookup timestamps use Date.now precision rather than falsely rejecting same-millisecond files', t => {
  const dir = fixture(t);
  const stat = fs.statSync(path.join(dir, 'a.ts'));
  const at = Math.floor(Math.max(stat.mtimeMs, stat.ctimeMs));
  assert.equal(direct(dir, [result()], { startedAt: at }).source.included, 1);
  assert.equal(direct(dir, [result()], { startedAt: at - 1 }).source.included, 0);
});

test('duplicate and nested ranked results are covered without repeating source', t => {
  const dir = fixture(t);
  const r = direct(dir, [result(), result(), result({ line: 3, end_line: 3 })]);
  assert.equal(r.source.included, 1);
  assert.equal(r.source.covered, 2);
  assert.equal(r.text.split('3:   return x + 1;').length - 1, 1);
});

test('five excerpts preserve ranking and omit excess; oversized parents do not hide small children', t => {
  const dir = fixture(t, { 'a.ts': Array.from({ length: 150 }, (_, i) => `function f${i}() { return ${i}; }`).join('\n') });
  const r = direct(dir, [result({ line: 1, end_line: 140 }), ...Array.from({ length: 8 }, (_, i) => result({ line: i + 1, end_line: i + 1 }))]);
  assert.equal(r.source.included, 5);
  assert.equal(r.source.omitted, 4);
  assert.match(r.text, /120-line symbol limit/);
  assert.match(r.text, /5-excerpt limit/);
  bounded(r.text);
});

test('unsafe paths and symlink escapes never expand outside the requested directory', t => {
  const dir = fixture(t), outside = fixture(t, { 'secret.ts': 'function privateMarker() {}' });
  fs.symlinkSync(path.join(outside, 'secret.ts'), path.join(dir, 'link.ts'));
  for (const file_path of [path.join(outside, 'secret.ts'), 'link.ts', path.relative(dir, path.join(outside, 'secret.ts'))]) {
    const r = direct(dir, [result({ file_path, line: 1, end_line: 1 })]);
    assert.equal(r.source.included, 0);
    assert.match(r.text, /path outside requested target/);
    assert.doesNotMatch(r.text, /privateMarker/);
  }
});

test('bad UTF-8, binary, missing, stale ranges, oversized files and special files are explicit', t => {
  const dir = fixture(t, { 'a.ts': sample, 'bad.ts': Buffer.from([255]), 'binary.ts': Buffer.from([0]), 'large.ts': 'x'.repeat(1024 * 1024 + 1) });
  execFileSync('mkfifo', [path.join(dir, 'fifo.ts')]);
  for (const [file_path, line, end_line, pattern] of [
    ['bad.ts', 1, 1, /non-UTF-8/], ['binary.ts', 1, 1, /binary source/], ['missing.ts', 1, 1, /source unavailable/],
    ['a.ts', 99, 99, /range no longer exists/], ['large.ts', 1, 1, /exceeds 1 MiB/], ['fifo.ts', 1, 1, /not a regular file/],
  ]) {
    const r = direct(dir, [result({ file_path, line, end_line })]);
    assert.equal(r.source.included, 0); assert.match(r.text, pattern);
  }
});

test('UTF-8, CRLF and absent final newline preserve exact source characters', t => {
  const dir = fixture(t, { 'a.ts': 'function alpha() {\r\n  return "🙂é";\r\n}' });
  assert.ok(direct(dir, [result({ line: 1, end_line: 3 })]).text.includes('1: function alpha() {\r\n2:   return "🙂é";\r\n3: }'));
});

test('source byte, line, file-read and combined output caps retain complete spans only', t => {
  const files = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`${i}.ts`, 'x'.repeat(9000)]));
  const dir = fixture(t, { ...files, 'a.ts': sample, 'lines.ts': 'x\n'.repeat(600), 'small.ts': 'x'.repeat(4000) });
  const reads = direct(dir, Object.keys(files).map(file_path => result({ file_path, line: 1, end_line: 1 })));
  assert.match(reads.text, /5-file read limit/); assert.match(reads.text, /8 KiB symbol limit/);
  const lines = direct(dir, Array.from({ length: 5 }, (_, i) => result({ file_path: 'lines.ts', line: i * 100 + 1, end_line: i * 100 + 100 })));
  assert.equal(lines.source.included, 3); assert.match(lines.text, /combined source\/output limit/);
  const cap = direct(dir, [result()], { text: 'x'.repeat(50 * 1024 - 850) });
  assert.ok(cap.source.reasons.includes('combined source/output limit')); bounded(cap.text);
});

for (const [label, mutate, pattern] of [
  ['changed', `require('fs').writeFileSync(file, 'function replaced() {}')`, /file changed during lookup/],
  ['deleted', `require('fs').unlinkSync(file)`, /source unavailable/],
]) {
  test(`source ${label} during search is withheld but ranked evidence stays`, async t => {
    const dir = fixture(t);
    fake(t, dir, [result()], `const file=${JSON.stringify(path.join(dir, 'a.ts'))};${mutate};`);
    const r = await call(dir, { includeSource: true });
    assert.equal(r.details.resultCount, 1); assert.equal(r.details.source.included, 0);
    assert.match(text(r), /alpha\(x: number\)/); assert.match(text(r), pattern);
  });
}

test('strict JSON adapter rejects incompatible structures and does not hide malformed results', async t => {
  for (const value of [{}, [null], [result({ score: '0.8' })], [result({ end_line: 1 })], [result({ line: 0 })], [result({ file_path: 'bad\npath' })], [result({ signature: {} })]]) {
    assert.throws(() => parseSearchResults(JSON.stringify(value)), /Unsupported/);
  }
  assert.deepEqual(parseSearchResults(JSON.stringify([result({ end_line: null })])), [result({ end_line: null })]);
  const dir = fixture(t); fake(t, dir, {});
  const r = await call(dir, { includeSource: true });
  assert.equal(r.isError, true); assert.match(text(r), /Failed to parse/); assert.equal(r.details.source, undefined);
});

test('no results, unavailable targets and cancelled calls never invent excerpts', async t => {
  const dir = fixture(t); fake(t, dir, []);
  const r = await call(dir, { includeSource: true });
  assert.equal(r.details.resultCount, 0); assert.equal(r.details.source, undefined);
  assert.equal((await call(dir, { path: 'missing', includeSource: true })).isError, true);
  const unavailable = direct(dir, [result()], { target: path.join(dir, 'missing') });
  assert.match(unavailable.text, /unavailable search target/);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(call(dir, { includeSource: true }, controller.signal));
});

test('large ranking lists leave bounded room for explicit source omissions', async t => {
  const dir = fixture(t);
  fake(t, dir, Array.from({ length: 2100 }, (_, i) => result({ name: `f${i}`, signature: 'f'.repeat(60) })));
  const r = await call(dir, { includeSource: true });
  assert.equal(r.details.resultCount, 2100); bounded(text(r)); assert.match(text(r), /Output truncated/); assert.match(text(r), /Source:/);
});

test('real native semantic search bundles source with a disposable index (no provider calls)', async t => {
  const dir = fixture(t);
  const old = process.env.CODE_SEARCH_DB;
  process.env.CODE_SEARCH_DB = path.join(dir, 'index.db');
  t.after(() => { if (old === undefined) delete process.env.CODE_SEARCH_DB; else process.env.CODE_SEARCH_DB = old; });
  const r = await call(dir, { includeSource: true, top_k: 2 });
  assert.notEqual(r.isError, true, text(r));
  assert.ok(r.details.source.included >= 1, text(r)); assert.match(text(r), /3:   return x \+ 1;/); bounded(text(r));
});
