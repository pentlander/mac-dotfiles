import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createJiti } from '/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.mjs';
const piRoot = '/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent';
const jiti = createJiti(import.meta.url, { alias: {
  '@earendil-works/pi-coding-agent': piRoot + '/dist/index.js',
  '@earendil-works/pi-ai': piRoot + '/node_modules/@earendil-works/pi-ai/dist/index.js',
  '@earendil-works/pi-tui': piRoot + '/node_modules/@earendil-works/pi-tui/dist/index.js',
  typebox: piRoot + '/node_modules/typebox/build/index.mjs',
} });
const extension = await jiti.import('./index.ts', { default: true });
const tools = new Map();
extension({ registerTool: t => tools.set(t.name, t), registerCommand() {}, on() {} });
const tool = tools.get('commit_search');

/** Put a fake `code-search` first on PATH that records its argv, prints `stdout` and `stderr`, and exits with `code`. */
function fake(t, { stdout = '[]', stderr = '', code = 0 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-commit-search-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const argvFile = path.join(dir, 'argv.json');
  fs.writeFileSync(path.join(dir, 'code-search'), `#!${process.execPath}
require('fs').writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));
process.stderr.write(${JSON.stringify(stderr)});
process.stdout.write(${JSON.stringify(stdout)});
process.exitCode = ${code};`, { mode: 0o755 });
  const old = process.env.PATH;
  process.env.PATH = dir + path.delimiter + old;
  t.after(() => { process.env.PATH = old; });
  return { dir, argv: () => JSON.parse(fs.readFileSync(argvFile, 'utf8')) };
}
const commit = (patch = {}) => ({
  hash: '5071af730e2b9c1d', date: '2026-12-01T10:00:00-05:00', author: 'Ann', title: 'feat(auth): sign in with passkeys (#42)',
  summary: 'Users sign in with a passkey.', dirs: 'packages/auth (4)', files_changed: 4, score: 0.61, ...patch,
});
const text = r => r.content[0].text;

test('commit_search passes filters to the CLI and formats each commit', async t => {
  const f = fake(t, { stdout: JSON.stringify([commit(), commit({ hash: 'aaaaaaaaaaaa', title: 'fix: other', summary: '', score: 0.4 })]) });
  const r = await tool.execute('t', { query: ['passkey login', '--looks-like-a-flag'], path: '@pkg', author: 'Ann', since: '2026-11', top_k: 3 }, undefined, undefined, { cwd: f.dir });
  const args = f.argv();
  assert.equal(args[0], 'commits');
  assert.deepEqual(args.slice(-3), ['--', 'passkey login', '--looks-like-a-flag']);
  for (const [flag, value] of [['--top-k', '3'], ['--author', 'Ann'], ['--since', '2026-11'], ['--path', path.join(f.dir, 'pkg')], ['--index-budget', '60']]) {
    assert.equal(args[args.indexOf(flag) + 1], value, flag);
  }
  assert.ok(args.includes('--json'));
  assert.match(text(r), /0\.61  5071af730e  2026-12-01  Ann  feat\(auth\): sign in with passkeys \(#42\)\n      Users sign in with a passkey\.\n      Changed: packages\/auth \(4\) \(4 files\)/);
  assert.equal(r.details.resultCount, 2);
});

test('commit_search appends the incomplete-index note and reports failures', async t => {
  const partial = fake(t, { stdout: '[]', stderr: 'Embedded 256 commits\nIndex incomplete: 900 trunk commits are not indexed yet, so results may miss them. Search again to continue indexing.\n' });
  const r = await tool.execute('t', { query: 'anything' }, undefined, undefined, { cwd: partial.dir });
  assert.match(text(r), /^No commits found for "anything"\n\nIndex incomplete: 900 trunk commits/);
  assert.ok(!partial.argv().includes('--path'));

  const failing = fake(t, { stderr: 'Error: No upstream trunk found', code: 1, stdout: '' });
  const e = await tool.execute('t', { query: 'anything' }, undefined, undefined, { cwd: failing.dir });
  assert.equal(e.isError, true);
  assert.match(text(e), /Commit search failed: Error: No upstream trunk found/);
});
