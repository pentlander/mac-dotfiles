import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { createJiti } from '/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.mjs';
const root = '/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent';
const jiti = createJiti(import.meta.url, { alias: { '@earendil-works/pi-coding-agent': `${root}/dist/index.js` } });
const { default: extension } = await jiti.import('./index.ts');
const { listen, request, receiverPaths, ensurePrivateDirectory, receiverDirectory, mapBounded } = await jiti.import('./transport.ts');
const { listTargets, inspectPeers, reloadTargets } = await jiti.import('./peers.ts');
const { AgentSession } = await import(`${root}/dist/index.js`);

function world(t) {
  const directory = fs.mkdtempSync('/tmp/pi-reload-test-');
  const windows = [randomUUID(), randomUUID()];
  const apps = [];
  const calls = [];
  const cmux = { async rpc(method, params = {}) {
    calls.push([method, params]);
    if (method === 'window.list') return { windows: windows.map(id => ({ id })) };
    if (method === 'workspace.list') return { workspaces: apps.filter(a => a.window === params.window_id).map(a => ({ id: a.workspaceId, ref: `workspace:${a.number}` })) };
    if (method === 'surface.list') return { surfaces: apps.filter(a => a.workspaceId === params.workspace_id).map(a => ({
      id: a.surfaceId, type: 'terminal', ref: `surface:${a.number}`, resume_binding: { kind: 'pi', execution_location: 'local', checkpoint_id: a.sessionId },
    })) };
    throw Error('No mutations allowed');
  } };
  t.after(async () => { for (const app of apps) await app.fire('session_shutdown'); fs.rmSync(directory, { recursive: true, force: true }); });
  function app(options = {}) {
    const number = apps.length + 1;
    const workspaceId = options.workspaceId ?? randomUUID(), surfaceId = options.surfaceId ?? randomUUID(), sessionId = options.sessionId ?? randomUUID();
    const events = new Map(), commands = new Map(), notices = [], entries = [], sent = [], dispatches = [], failures = [];
    const state = { idle: true, queued: false, jobs: 0, editor: '', reloaded: 0, ...options };
    const ctx = { mode: options.mode ?? 'tui', isIdle: () => state.checkIdle ? state.checkIdle() : state.idle, hasPendingMessages: () => state.queued,
      sessionManager: { getSessionId: () => sessionId, getBranch: () => entries },
      ui: { getEditorText: () => state.editor, notify: (...args) => notices.push(args) },
      reload: async () => { state.reloaded++; await events.get('session_shutdown')?.({}, ctx); },
    };
    const session = { prompt: AgentSession.prototype.prompt, _tryExecuteExtensionCommand: AgentSession.prototype._tryExecuteExtensionCommand,
      _extensionRunner: { getCommand: name => commands.get(name), createCommandContext: () => ctx,
        emitError: error => failures.push(error), hasHandlers: () => { throw Error('Unexpected model/input path'); } },
    };
    const pi = { on: (name, fn) => events.set(name, fn), registerCommand: (name, definition) => commands.set(name, definition),
      events: { emit: (name, data) => { assert.equal(name, 'supervised-bash:query-running'); if (state.jobs !== undefined) data.reply(state.jobs); } },
      appendEntry: (customType, data) => { if (state.appendFails) throw Error('PRIVATE'); entries.push({ type: 'custom', customType, data }); },
      sendUserMessage: (text, options) => { sent.push([text, options]); state.beforeDispatch?.(); dispatches.push(AgentSession.prototype.sendUserMessage.call(session, text, options).catch(error => failures.push(error))); },
    };
    extension(pi, { cmux, directory, environment: { CMUX_WORKSPACE_ID: workspaceId, CMUX_SURFACE_ID: surfaceId, CMUX_SOCKET_PATH: '/unused-test-socket' } });
    const result = { number, workspaceId, surfaceId, sessionId, window: windows[number % 2], ctx, state, entries, notices, sent, failures,
      fire: (name, event = {}) => events.get(name)?.(event, ctx), command: (args = '') => commands.get('reload-all').handler(args, ctx),
      drain: () => Promise.all(dispatches), commands,
    };
    apps.push(result); return result;
  }
  return { directory, windows, apps, calls, cmux, app };
}

async function peerFor(w, app) {
  const peers = await inspectPeers(receiverPaths(w.directory));
  return peers.find(p => p.peer.surfaceId === app.surfaceId);
}
function reloadPayload(peer) { return { version: 1, action: 'reload', ...peer.peer }; }

test('factory does not start sockets; only TUI session_start registers, shutdown removes them', async t => {
  const w = world(t), a = w.app(), print = w.app({ mode: 'print' }), rpc = w.app({ mode: 'rpc' });
  assert.deepEqual(receiverPaths(w.directory), []);
  await print.fire('session_start'); await rpc.fire('session_start'); assert.deepEqual(receiverPaths(w.directory), []);
  await a.fire('session_start'); assert.equal(receiverPaths(w.directory).length, 1);
  const peer = await peerFor(w, a); assert.equal(peer.peer.status, 'ready');
  await a.fire('session_shutdown'); assert.deepEqual(receiverPaths(w.directory), []);
  await assert.rejects(request(peer.file, { version: 1, action: 'status' }));
});

test('two-window broadcast uses installed Pi command dispatch, reloads idle peers and self, never sends model text', async t => {
  const w = world(t), a = w.app(), b = w.app();
  await a.fire('session_start'); await b.fire('session_start'); await a.command(); await b.drain();
  assert.equal(a.state.reloaded, 1); assert.equal(b.state.reloaded, 1);
  assert.deepEqual(a.sent, []); assert.equal(b.sent.length, 1);
  assert.deepEqual(b.sent[0][1], { expandPromptTemplates: true }); assert.match(b.sent[0][0], /^\/reload-peer-[a-f0-9]{32}$/);
  assert.deepEqual(b.failures, []);
  assert.equal(a.entries.length, 1); assert.match(a.entries[0].data.summary, /accepted/);
  assert.equal(new Set(w.calls.filter(c => c[0] === 'workspace.list').map(c => c[1].window_id)).size, 2);
});

test('status is read-only and reports unbootstrapped sessions explicitly', async t => {
  const w = world(t), a = w.app(), b = w.app();
  await a.fire('session_start'); await a.command('status');
  assert.match(a.notices.at(-1)[0], /workspace:2\/surface:2: unavailable/);
  assert.equal(a.entries.length, 0); assert.equal(a.state.reloaded, 0); assert.equal(b.sent.length, 0);
  await b.fire('session_start'); await a.command('status'); assert.match(a.notices.at(-1)[0], /surface:2: ready/);
  assert.equal(b.state.reloaded, 0);
});

for (const [name, options, event] of [
  ['busy', { idle: false }], ['busy', { queued: true }], ['jobs', { jobs: 1 }],
  ['job-state-unknown', { jobs: undefined }], ['job-state-unknown', { jobs: -1 }],
  ['draft', { editor: 'unfinished prompt' }], ['dialog', {}, 'ui_prompt_start'],
]) {
  test(`receiver and caller guard ${name} ${JSON.stringify(options)}`, async t => {
    const w = world(t), a = w.app(options), b = w.app(options);
    await a.fire('session_start'); await b.fire('session_start'); if (event) { await a.fire(event); await b.fire(event); }
    await a.command();
    assert.match(a.notices.at(-1)[0], new RegExp(`surface:2: ${name}`));
    assert.equal(a.state.reloaded, 0); assert.equal(b.state.reloaded, 0); assert.equal(b.sent.length, 0);
  });
}

test('receiver rechecks readiness after the inventory and validates session/runtime identity', async t => {
  const w = world(t), a = w.app(); await a.fire('session_start'); const peer = await peerFor(w, a);
  a.state.jobs = 2;
  assert.equal((await request(peer.file, reloadPayload(peer))).status, 'jobs');
  a.state.jobs = 0;
  for (const field of ['instanceId', 'sessionId', 'workspaceId', 'surfaceId']) {
    const payload = reloadPayload(peer); payload[field] = randomUUID();
    assert.equal((await request(peer.file, payload)).status, 'unavailable');
  }
  assert.equal(a.sent.length, 0); assert.equal(a.state.reloaded, 0);
});

test('concurrent requests dispatch at most once; runtime shutdown stops the receiver', async t => {
  const w = world(t), a = w.app(); await a.fire('session_start'); const peer = await peerFor(w, a);
  const results = await Promise.allSettled([request(peer.file, reloadPayload(peer)), request(peer.file, reloadPayload(peer))]);
  await a.drain();
  assert.equal(results.filter(r => r.status === 'fulfilled' && r.value.status === 'accepted').length, 1);
  assert.equal(a.sent.length, 1); assert.equal(a.state.reloaded, 1); assert.deepEqual(a.failures, []);
});

test('internal command without a matching IPC request is inert', async t => {
  const w = world(t), a = w.app(); await a.fire('session_start');
  const command = [...a.commands].find(([name]) => name.startsWith('reload-peer-'))[1];
  await command.handler('', a.ctx); assert.equal(a.state.reloaded, 0);
  await a.command('force'); assert.equal(w.calls.length, 0); assert.match(a.notices.at(-1)[0], /Usage/);
});

test('branch-local last request is shown by status, but is not represented as confirmed completion', async t => {
  const w = world(t), a = w.app({ jobs: 1 }); await a.fire('session_start'); await a.command(); await a.command('status');
  assert.match(a.notices.at(-2)[0], /Last request/); assert.match(a.notices.at(-2)[0], /does not confirm completion/);
  a.entries.length = 0; const before = a.notices.length; await a.command('status'); assert.equal(a.notices.length - before, 1);
});

test('inventory failure or failed report write does not trigger a local reload or leak errors', async t => {
  const w = world(t), a = w.app(); await a.fire('session_start');
  const rpc = w.cmux.rpc; w.cmux.rpc = async () => { throw Error('PRIVATE'); };
  await a.command(); assert.equal(a.state.reloaded, 0); assert.equal(a.entries.length, 0);
  w.cmux.rpc = rpc; a.state.appendFails = true; await a.command(); assert.equal(a.state.reloaded, 0);
  assert.doesNotMatch(JSON.stringify(a.notices), /PRIVATE/);
});

test('inventory includes only local Pi bindings; no shell, browser, remote or other agent targets', async () => {
  const workspaceId = randomUUID(), windowId = randomUUID(), surfaceId = randomUUID(), sessionId = randomUUID();
  const binding = { kind: 'pi', execution_location: 'local', checkpoint_id: sessionId };
  const cmux = { async rpc(method) {
    if (method === 'window.list') return { windows: [{ id: windowId }] };
    if (method === 'workspace.list') return { workspaces: [{ id: workspaceId }] };
    return { surfaces: [
      { type: 'terminal', id: surfaceId, resume_binding: binding },
      { type: 'terminal', id: randomUUID(), resume_binding: null },
      { type: 'browser', id: randomUUID(), resume_binding: binding },
      { type: 'terminal', id: randomUUID(), resume_binding: { ...binding, kind: 'claude' } },
      { type: 'terminal', id: randomUUID(), resume_binding: { ...binding, execution_location: 'remote' } },
    ] };
  } };
  assert.deepEqual((await listTargets(cmux)).map(t => t.surfaceId), [surfaceId]);
  await assert.rejects(listTargets({ rpc: async () => ({ windows: [{ id: 'bad' }] }) }));
  await assert.rejects(listTargets({ rpc: async () => ({ windows: 'bad' }) }));
});

test('ambiguous peers and uncertain delivery are not retried or counted as accepted', async () => {
  const own = { instanceId: '1'.repeat(32), workspaceId: randomUUID(), surfaceId: randomUUID(), sessionId: randomUUID() };
  const target = { workspaceId: randomUUID(), surfaceId: randomUUID(), sessionId: randomUUID(), label: 'target' };
  const peer = { file: 'unused', peer: { ...target, version: 1, instanceId: '2'.repeat(32), status: 'ready' } };
  let calls = 0; const ask = async () => { calls++; throw Error('uncertain'); };
  assert.equal((await reloadTargets([target], [peer, peer], own, false, ask))[0].status, 'ambiguous'); assert.equal(calls, 0);
  assert.equal((await reloadTargets([target], [peer], own, false, ask))[0].status, 'unconfirmed'); assert.equal(calls, 1);
  assert.equal((await reloadTargets([target], [peer], own, false, async () => ({ ...peer.peer, instanceId: own.instanceId, status: 'accepted' })))[0].status, 'unconfirmed');
});

test('private socket directory rejects symlinks/unsafe permissions, and ignores non-socket entries', async t => {
  const w = world(t); const a = w.app(); await a.fire('session_start');
  const file = `${w.directory}/${'a'.repeat(32)}.sock`; fs.writeFileSync(file, 'PRIVATE', { mode: 0o600 });
  const link = `${w.directory}/link`; fs.symlinkSync(w.directory, link);
  assert.throws(() => ensurePrivateDirectory(link)); assert.equal(receiverPaths(w.directory).length, 1);
  fs.chmodSync(w.directory, 0o755); assert.throws(() => ensurePrivateDirectory(w.directory)); fs.chmodSync(w.directory, 0o700);
  assert.notEqual(receiverDirectory(w.directory, file), receiverDirectory(w.directory, w.directory));
});

test('socket protocol handles fragmented UTF-8, rejects malformed/oversized frames, and bounds timeouts', async t => {
  const w = world(t); let received = 0;
  const server = await listen(w.directory, 'a'.repeat(32), (payload, respond) => { received++; void respond({ value: payload.value }); });
  t.after(() => server.close()); const file = receiverPaths(w.directory)[0];
  async function raw(chunks) {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(file); const data = []; socket.on('error', reject);
      socket.on('data', chunk => data.push(chunk)); socket.on('close', () => resolve(Buffer.concat(data).toString()));
      socket.on('connect', async () => { for (const chunk of chunks) { socket.write(chunk); await new Promise(r => setImmediate(r)); } });
    });
  }
  const bytes = Buffer.from('{"value":"é猫"}\n'); assert.equal(JSON.parse(await raw([...bytes].map(b => Buffer.from([b])))).value, 'é猫');
  assert.equal(JSON.parse(await raw(['{bad}\n'])).status, 'invalid');
  assert.equal(await raw(['x'.repeat(4097)]), ''); assert.equal(received, 1);
  const silent = await listen(w.directory, 'b'.repeat(32), () => {}); t.after(() => silent.close());
  await assert.rejects(request(`${w.directory}/${'b'.repeat(32)}.sock`, {}, 20));
});

test('busy transition inside command dispatch is acknowledged as skipped', async t => {
  const w = world(t), a = w.app(); await a.fire('session_start'); const peer = await peerFor(w, a);
  a.state.beforeDispatch = () => { a.state.idle = false; };
  assert.equal((await request(peer.file, reloadPayload(peer))).status, 'busy'); await a.drain();
  assert.equal(a.state.reloaded, 0); assert.deepEqual(a.failures, []);
});

test('busy transition after acknowledgement never aborts work to force a reload', async t => {
  const w = world(t), a = w.app(); await a.fire('session_start'); const peer = await peerFor(w, a);
  let checks = 0; a.state.checkIdle = () => ++checks < 3;
  assert.equal((await request(peer.file, reloadPayload(peer))).status, 'accepted'); await a.drain();
  assert.equal(a.state.reloaded, 0); assert.match(a.notices.at(-1)[0], /skipped: busy/);
});

test('shutdown during asynchronous receiver startup does not leak sockets or reuse stale context', async t => {
  const w = world(t), a = w.app(); const starting = a.fire('session_start'); await a.fire('session_shutdown'); await starting;
  assert.deepEqual(receiverPaths(w.directory), []); assert.deepEqual(a.notices, []);
});

test('fresh runtime registers after reload; old endpoints and runtime identities are not reused', async t => {
  const w = world(t), a = w.app(); await a.fire('session_start'); const old = await peerFor(w, a);
  await request(old.file, reloadPayload(old)); await a.drain();
  const b = w.app({ workspaceId: a.workspaceId, surfaceId: a.surfaceId, sessionId: a.sessionId });
  await b.fire('session_start'); const fresh = await peerFor(w, b);
  assert.notEqual(fresh.peer.instanceId, old.peer.instanceId); assert.equal(fresh.peer.status, 'ready');
  await assert.rejects(request(old.file, reloadPayload(old)));
  assert.equal((await request(fresh.file, reloadPayload(old))).status, 'unavailable'); assert.equal(b.sent.length, 0);
  await request(fresh.file, reloadPayload(fresh)); await b.drain(); assert.equal(b.state.reloaded, 1);
});

test('failed receiver startup remains unavailable without preventing ordinary Pi startup', async t => {
  const w = world(t), a = w.app(); fs.chmodSync(w.directory, 0o755);
  await a.fire('session_start'); await a.command();
  assert.equal(a.state.reloaded, 0); assert.match(a.notices[0][0], /receiver unavailable/);
  assert.equal(w.calls.length, 0); fs.chmodSync(w.directory, 0o700);
});

test('receiver discovery refuses oversized directories rather than silently dropping targets', t => {
  const w = world(t);
  for (let i = 0; i < 513; i++) fs.writeFileSync(`${w.directory}/${i}`, '');
  assert.throws(() => receiverPaths(w.directory), /Too many/);
});

test('parallel fanout is bounded to eight and retains inventory order', async () => {
  let active = 0, maximum = 0;
  const values = Array.from({ length: 25 }, (_, i) => i);
  const results = await mapBounded(values, async value => { maximum = Math.max(maximum, ++active); await new Promise(r => setImmediate(r)); active--; return value; });
  assert.deepEqual(results, values); assert.equal(maximum, 8);
});
