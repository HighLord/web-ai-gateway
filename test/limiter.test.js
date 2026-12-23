import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RequestLimiter, LimiterRegistry, QueueFullError } from '../src/core/limiter.js';

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

test('never runs more tasks at once than maxConcurrent', async () => {
  const limiter = new RequestLimiter({ maxConcurrent: 2, maxQueueLength: 10 });
  let active = 0;
  let peak = 0;
  const task = async () => { active += 1; peak = Math.max(peak, active); await tick(15); active -= 1; };
  await Promise.all(Array.from({ length: 6 }, () => limiter.run(task)));
  assert.equal(peak, 2);
});

test('spaces out task starts by minIntervalMs', async () => {
  const limiter = new RequestLimiter({ maxConcurrent: 3, minIntervalMs: 60, maxQueueLength: 10 });
  const starts = [];
  await Promise.all([0, 1, 2].map(() => limiter.run(async () => { starts.push(Date.now()); })));
  assert.ok(starts[1] - starts[0] >= 50, 'second start too early');
  assert.ok(starts[2] - starts[1] >= 50, 'third start too early');
});

test('a full queue rejects with a retryable 429 queue_full', async () => {
  const limiter = new RequestLimiter({ maxConcurrent: 1, maxQueueLength: 1 });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const first = limiter.run(() => gate);
  const second = limiter.run(async () => 'second');
  await tick();
  await assert.rejects(limiter.run(async () => 'third'), (error) => error instanceof QueueFullError && error.status === 429 && error.code === 'queue_full' && error.retryAfterSec === 5);
  release();
  await first;
  assert.equal(await second, 'second');
});

test('priority tasks jump the waiting line', async () => {
  const limiter = new RequestLimiter({ maxConcurrent: 1, maxQueueLength: 10 });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const order = [];
  const first = limiter.run(() => gate);
  const normal = limiter.run(async () => order.push('normal'));
  const urgent = limiter.run(async () => order.push('urgent'), { priority: true });
  await tick();
  release();
  await Promise.all([first, normal, urgent]);
  assert.deepEqual(order, ['urgent', 'normal']);
});

test('a failing task releases its slot', async () => {
  const limiter = new RequestLimiter({ maxConcurrent: 1, maxQueueLength: 5 });
  await assert.rejects(limiter.run(async () => { throw new Error('boom'); }), /boom/);
  assert.equal(await limiter.run(async () => 'next'), 'next');
});

test('the registry reuses a limiter until that provider\'s limits change', () => {
  const registry = new LimiterRegistry();
  const first = registry.forProvider('copilot', { maxConcurrent: 3 });
  assert.equal(registry.forProvider('copilot', { maxConcurrent: 3 }), first);
  assert.notEqual(registry.forProvider('copilot', { maxConcurrent: 1 }), first);
  assert.notEqual(registry.forProvider('metaai', { maxConcurrent: 3 }), first);
});
