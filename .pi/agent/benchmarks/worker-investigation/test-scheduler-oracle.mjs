// Frozen before model calls. These tests establish known defects, not a corrected implementation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Scheduler } from './scheduler-case.mjs';
const add = (id, deps = [], maxAttempts = 2) => ({ type: 'add', id, deps, maxAttempts });
const row = (s, id) => s.snapshot().jobs.find(j => j.id === id);
const edit = (s, tenant, key, commands) => s.edit(tenant, key, s.snapshot().revision, commands);

test('F1: rejected multi-command edit leaks cancellation and lease removal through shared job objects', () => {
  const s = new Scheduler();
  edit(s, 'A', 'init', [add('x')]);
  const token = s.claim('A', 'worker', 0, 10);
  const before = s.snapshot();
  assert.throws(() => edit(s, 'A', 'failed', [{ type: 'cancel', id: 'x' }, add('x')]), /Duplicate/);
  assert.equal(s.snapshot().revision, before.revision);
  assert.equal(row(s, 'x').state, 'cancelled');
  assert.equal(row(s, 'x').lease, null);
  assert.equal(s.settle(token, 1, true), false);
  assert.notDeepEqual(s.snapshot(), before);
  // The failed request ID itself was not consumed.
  assert.equal(edit(s, 'A', 'failed', [add('y')]).changed[0], 'y');
});

test('F1 consequence: rejected cycle edit leaves the committed dependency graph cyclic', () => {
  const s = new Scheduler();
  edit(s, 'A', 'init', [add('x'), add('y', ['x'])]);
  const before = s.snapshot();
  assert.throws(() => edit(s, 'A', 'cycle', [{ type: 'dependencies', id: 'x', deps: ['y'] }]), /cycle/);
  assert.deepEqual(row(s, 'x').deps, ['y']);
  assert.equal(s.snapshot().revision, before.revision);
});

test('F2: cross-tenant request ID collision returns another tenant receipt and skips the new edit', () => {
  const s = new Scheduler();
  const first = edit(s, 'A', 'same', [add('a')]);
  const before = s.snapshot();
  const second = edit(s, 'B', 'same', [add('b')]);
  assert.deepEqual(second, first);
  assert.equal(second.tenant, 'A');
  assert.deepEqual(s.snapshot(), before);
  assert.equal(row(s, 'b'), undefined);
});

test('F3: terminal failed and cancelled parents incorrectly release dependent children', () => {
  for (const state of ['failed', 'cancelled']) {
    const s = new Scheduler();
    edit(s, 'A', 'init', [add('p', [], 1), add('c', ['p'])]);
    if (state === 'failed') assert.equal(s.settle(s.claim('A', 'worker', 0, 10), 1, false), true);
    else edit(s, 'A', 'cancel', [{ type: 'cancel', id: 'p' }]);
    assert.equal(row(s, 'p').state, state);
    assert.equal(s.claim('A', 'worker', 2, 10).id, 'c');
  }
});

test('F4: superseded token can settle a newer unexpired attempt using the same worker name', () => {
  const s = new Scheduler();
  edit(s, 'A', 'init', [add('x', [], 3)]);
  const old = s.claim('A', 'worker', 0, 10);
  const current = s.claim('A', 'worker', 10, 10);
  assert.equal(current.epoch, old.epoch + 1);
  assert.equal(s.settle(old, 11, true), true);
  assert.equal(row(s, 'x').state, 'done');
  assert.equal(s.settle(current, 12, true), false);
});

test('control: successful current settlement, duplicate rejection and revision increments', () => {
  const s = new Scheduler();
  edit(s, 'A', 'init', [add('x')]);
  const token = s.claim('A', 'worker', 0, 10);
  assert.equal(s.settle(token, 1, true), true);
  const before = s.snapshot();
  assert.equal(before.revision, 3);
  assert.equal(s.settle(token, 2, true), false);
  assert.deepEqual(s.snapshot(), before);
});

test('control: expired tokens reject at the exact boundary before re-claim', () => {
  const s = new Scheduler();
  edit(s, 'A', 'init', [add('x')]);
  const token = s.claim('A', 'worker', 0, 10), before = s.snapshot();
  assert.equal(s.settle(token, 10, true), false);
  assert.deepEqual(s.snapshot(), before);
});

test('control: superseded token from a different worker rejects', () => {
  const s = new Scheduler();
  edit(s, 'A', 'init', [add('x')]);
  const old = s.claim('A', 'old-worker', 0, 10);
  const current = s.claim('A', 'new-worker', 10, 10), before = s.snapshot();
  assert.equal(s.settle(old, 11, true), false);
  assert.deepEqual(s.snapshot(), before);
  assert.equal(s.settle(current, 12, true), true);
});

test('control: dependencies block queued/running parents and release after success', () => {
  const s = new Scheduler();
  edit(s, 'A', 'init', [add('c', ['p']), add('p')]);
  const parent = s.claim('A', 'one', 0, 10);
  assert.equal(parent.id, 'p');
  assert.equal(s.claim('A', 'two', 1, 10), null);
  assert.equal(s.settle(parent, 2, true), true);
  assert.equal(s.claim('A', 'two', 3, 10).id, 'c');
});

test('control: retries count failed/timed-out attempts and stop at maxAttempts', () => {
  const s = new Scheduler();
  edit(s, 'A', 'init', [add('x', [], 2)]);
  const first = s.claim('A', 'worker', 0, 10);
  assert.equal(s.settle(first, 1, false), true);
  assert.equal(row(s, 'x').state, 'queued');
  assert.equal(s.claim('A', 'worker', 2, 10).epoch, 2);
  assert.equal(s.claim('A', 'worker', 12, 10), null);
  assert.equal(row(s, 'x').state, 'failed');
  assert.equal(row(s, 'x').attempts, 2);
});

test('control: same-tenant replay ignores advanced revision and returns detached receipt', () => {
  const s = new Scheduler();
  const commands = [add('x')];
  const first = edit(s, 'A', 'init', commands);
  edit(s, 'A', 'later', [add('y')]);
  const before = s.snapshot();
  const replay = s.edit('A', 'init', 0, commands);
  assert.deepEqual(replay, first);
  replay.changed.push('MUTATED');
  assert.deepEqual(s.edit('A', 'init', 0, commands), first);
  assert.deepEqual(s.snapshot(), before);
});

test('control: detached snapshots, stale revisions and cross-tenant ownership checks', () => {
  const s = new Scheduler();
  edit(s, 'A', 'init', [add('x')]);
  const copy = s.snapshot(); copy.jobs[0].state = 'done';
  assert.equal(row(s, 'x').state, 'queued');
  assert.throws(() => s.edit('A', 'stale', 0, [add('z')]), /Revision/);
  assert.throws(() => edit(s, 'B', 'foreign', [{ type: 'cancel', id: 'x' }]), /owned/);
  assert.equal(row(s, 'x').state, 'queued');
});
