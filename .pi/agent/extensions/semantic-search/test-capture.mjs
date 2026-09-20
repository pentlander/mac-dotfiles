import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createJiti } from '/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.mjs';

// Exercise the current production function with deterministic data events, never OS pipe boundaries.
const source = fs.readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
const body = source.slice(source.indexOf('function runCodeSearch('), source.indexOf('function formatRunFailure('));
assert.ok(body.startsWith('function runCodeSearch('));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-search-capture-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const file = path.join(dir, 'capture.ts');
fs.writeFileSync(file, `import { StringDecoder } from 'node:string_decoder';
export default function(spawn, appendSearchLog, MAX_CAPTURE_BYTES=10485760, CODE_SEARCH_TIMEOUT_MS=120000) {
const CODE_SEARCH_BIN='code-search';
${body}
return runCodeSearch;
}`);
const factory = await createJiti(import.meta.url).import(file, { default: true });
function capture({ limit, timeout, signal } = {}) {
  const kills = [], logs = [], progress = [];
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null, signalCode: null,
    kill(signal) { kills.push(signal); },
  });
  const run = factory(() => child, message => logs.push(message), limit, timeout);
  const result = run([], dir, signal, message => progress.push(message));
  return { result, progress, kills, logs,
    data(stream, chunk) { child[stream].emit('data', Buffer.from(chunk)); },
    error(error) { child.emit('error', error); },
    close(code = 0, signal = null) { child.exitCode = code; child.signalCode = signal; child.emit('close', code, signal); },
  };
}

for (const stream of ['stdout', 'stderr']) {
  test(`${stream}: every UTF-8 split boundary preserves exact JSON, CRLF and missing final newline`, async () => {
    const text = JSON.stringify([{ path: 'café/日本語/🦊.ts', signature: 'αβ' }]) + '\r\n尾';
    const bytes = Buffer.from(text);
    for (let split = 1; split < bytes.length; split++) {
      const app = capture();
      app.data(stream, bytes.subarray(0, split));
      app.data(stream, bytes.subarray(split));
      app.close();
      const result = await app.result;
      assert.equal(result.ok, true);
      assert.equal(result[stream], text, `split ${split}`);
      assert.ok(app.progress.every(message => !message.includes('�')));
    }
  });
}

test('stdout and stderr have independent decoder state and raw-byte limits', async () => {
  const app = capture({ limit: 4 });
  const a = Buffer.from('🦊'), b = Buffer.from('🙂');
  for (let i = 0; i < 4; i++) { app.data('stdout', a.subarray(i, i + 1)); app.data('stderr', b.subarray(i, i + 1)); }
  app.close();
  const result = await app.result;
  assert.equal(result.ok, true);
  assert.equal(result.stdout, '🦊'); assert.equal(result.stderr, '🙂');
  assert.deepEqual(app.progress, ['🙂']);
  assert.deepEqual(app.kills, []);
});

test('exact byte limit accepts split characters without replacement-byte false overflow', async () => {
  const app = capture({ limit: 2 });
  app.data('stdout', [0xc3]); app.data('stdout', [0xa9]); app.close();
  const result = await app.result;
  assert.equal(result.ok, true); assert.equal(result.stdout, 'é'); assert.deepEqual(app.kills, []);
});

test('oversized chunks terminate once and do not enter capture or progress', async () => {
  const app = capture({ limit: 3 });
  app.data('stderr', 'ok');
  app.data('stderr', 'overflow');
  app.data('stdout', 'late');
  app.data('stderr', 'x');
  app.close();
  const result = await app.result;
  assert.equal(result.ok, false); assert.match(result.diagnostic, /output exceeded/);
  assert.equal(result.stderr, 'ok'); assert.equal(result.stdout, '');
  assert.deepEqual(app.progress, ['ok']); assert.deepEqual(app.kills, ['SIGTERM']);
});

test('incomplete or malformed EOF follows whole-buffer UTF-8 replacement behavior', async () => {
  for (const bytes of [Buffer.from([0xe2, 0x82]), Buffer.from([0xff, 0xc3, 0xa9, 0xf0])]) {
    const app = capture();
    for (const byte of bytes) { app.data('stdout', [byte]); app.data('stderr', [byte]); }
    app.close(); app.close();
    const result = await app.result;
    assert.equal(result.ok, true);
    assert.equal(result.stdout, bytes.toString('utf8'));
    assert.equal(result.stderr, bytes.toString('utf8'));
  }
});

test('stderr progress retains latest nonempty decoded line behavior', async () => {
  const app = capture();
  app.data('stderr', 'first\r\n  latest  \n\n'); app.close();
  assert.deepEqual(app.progress, ['latest']);
  assert.equal((await app.result).stderr, 'first\r\n  latest  \n\n');
});

test('success still returns stdout without copying result bodies into diagnostic logs', async () => {
  const app = capture(); app.data('stdout', 'FOUND: result'); app.close();
  assert.equal((await app.result).stdout, 'FOUND: result');
  assert.ok(!app.logs.join('').includes('FOUND: result'));
});

test('nonzero exit and spawn errors remain failures with captured diagnostics', async () => {
  const app = capture(); app.data('stderr', '失敗'); app.close(1);
  const result = await app.result;
  assert.equal(result.ok, false); assert.equal(result.stderr, '失敗'); assert.match(result.diagnostic, /status 1/);
  const missing = capture(); missing.error(Error('ENOENT')); missing.close(-2);
  assert.match((await missing.result).diagnostic, /Failed to start/);
});

test('cancellation and timeout still kill the child and return failure', async () => {
  const controller = new AbortController(), app = capture({ signal: controller.signal });
  app.data('stdout', [0xc3]); controller.abort(); app.close(null, 'SIGTERM');
  assert.match((await app.result).diagnostic, /cancelled/); assert.deepEqual(app.kills, ['SIGTERM']);
  const timed = capture({ timeout: 1 });
  await new Promise(resolve => setTimeout(resolve, 10)); timed.close(null, 'SIGTERM');
  assert.match((await timed.result).diagnostic, /timed out/); assert.deepEqual(timed.kills, ['SIGTERM']);
});
