import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitPrompt, wrapPart } from '../src/pipeline/promptChunker.js';
import { runBatch, addSteering, listJobs } from '../src/pipeline/batchSteering.js';

test('chunking disabled returns the text as one part', () => {
  assert.deepEqual(splitPrompt('a b c', { enabled: false }), ['a b c']);
});

test('parts rejoin to exactly the original text and respect word and char limits', () => {
  const text = Array.from({ length: 200 }, (_, index) => `word${index}`).join(' ');
  const parts = splitPrompt(text, { enabled: true, wordsPerPart: 30, maxChars: 4000 });
  assert.equal(parts.join(''), text);
  assert.ok(parts.length >= 7);
  assert.ok(parts.every((part) => part.trim().split(/\s+/).length <= 30));
  const byChars = splitPrompt(text, { enabled: true, wordsPerPart: 9999, maxChars: 100 });
  assert.equal(byChars.join(''), text);
  assert.ok(byChars.every((part) => part.length <= 100));
});

test('a single token longer than maxChars is split across parts without loss', () => {
  const text = 'x'.repeat(250);
  const parts = splitPrompt(text, { enabled: true, wordsPerPart: 900, maxChars: 100 });
  assert.equal(parts.join(''), text);
  assert.equal(parts.length, 3);
});

test('empty input still yields one part', () => {
  assert.deepEqual(splitPrompt('', { enabled: true }), ['']);
});

test('wrapPart frames intermediate and final parts', () => {
  assert.equal(wrapPart('hi', 0, 1), 'hi');
  assert.match(wrapPart('a', 0, 3), /^\[PART 1\/3\]/);
  assert.match(wrapPart('a', 0, 3), /RECEIVED 1\/3/);
  assert.match(wrapPart('c', 2, 3), /^\[FINAL PART 3\/3\]/);
});

test('wrapPart uses per-provider wait and final notes, including Meta OK wording', () => {
  const wrapped = wrapPart('hello', 0, 2, { waitNote: 'Reply with only "OK". This is {part}/{total}.', finalNote: 'Last {part}/{total}.' });
  assert.match(wrapped, /Reply with only "OK"/);
  assert.match(wrapped, /1\/2/);
  assert.match(wrapped, /hello/);
  assert.match(wrapPart('end', 1, 2, { finalNote: 'Last {part}/{total}.' }), /^Last 2\/2/);
});

test('runBatch sends one part directly without acknowledgement rules', async () => {
  const calls = [];
  const answer = await runBatch('single', ['only'], async (text, index, total) => { calls.push([text, index, total]); return 'done'; }, { enabled: true });
  assert.equal(answer, 'done');
  assert.deepEqual(calls, [['only', 0, 1]]);
});

test('runBatch sends parts in order and returns the final answer', async () => {
  const seen = [];
  const answer = await runBatch('ordered', ['p1', 'p2', 'p3'], async (text, index) => {
    seen.push(text);
    return index < 2 ? `RECEIVED ${index + 1}/3` : 'final answer';
  }, { enabled: true });
  assert.deepEqual(seen, ['p1', 'p2', 'p3']);
  assert.equal(answer, 'final answer');
});

test('REGRESSION: chunking with steering disabled still sends separate parts', async () => {
  const seen = [];
  await runBatch('no-steer', ['p1', 'p2', 'p3'], async (text, index) => {
    seen.push(text);
    return index < 2 ? 'RECEIVED' : 'final';
  }, { enabled: false });
  assert.equal(seen.length, 3, 'parts must not be joined into one message');
});

test('an unacknowledged intermediate part fails with 502 and releases the session', async () => {
  await assert.rejects(
    runBatch('no-ack', ['p1', 'p2'], async () => 'Sure, here is a long answer', { enabled: true }),
    (error) => error.status === 502 && error.code === 'chunk_not_acknowledged',
  );
  assert.equal(listJobs().some((job) => job.sessionId === 'no-ack'), false);
});

test('a custom acknowledgement pattern is honoured', async () => {
  const answer = await runBatch('custom-ack', ['p1', 'p2'], async (text, index) => (index === 0 ? 'OK' : 'final'), { enabled: true, ackPattern: '^OK$' });
  assert.equal(answer, 'final');
});

test('steering notes are appended to the next part only while steering is enabled', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const seen = [];
  const running = runBatch('steer-on', ['p1', 'p2'], async (text, index) => {
    seen.push(text);
    if (index === 0) await gate;
    return index === 0 ? 'RECEIVED 1/2' : 'final';
  }, { enabled: true });

  assert.equal(addSteering('steer-on', 'be brief'), true);
  const job = listJobs().find((entry) => entry.sessionId === 'steer-on');
  assert.equal(job.part, 1);
  assert.equal(job.totalParts, 2);
  assert.equal(job.steeringEnabled, true);
  release();
  await running;
  assert.equal(seen[1], 'p2\nAdditional user instruction: be brief');

  let releaseOff;
  const gateOff = new Promise((resolve) => { releaseOff = resolve; });
  const runningOff = runBatch('steer-off', ['p1', 'p2'], async (text, index) => { if (index === 0) await gateOff; return index === 0 ? 'RECEIVED' : 'final'; }, { enabled: false });
  assert.equal(addSteering('steer-off', 'ignored'), false);
  releaseOff();
  await runningOff;
});

test('a second batch on the same session id is rejected with 409', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const first = runBatch('busy', ['p1', 'p2'], async (text, index) => { if (index === 0) await gate; return 'RECEIVED'; }, { enabled: true });
  await assert.rejects(runBatch('busy', ['a', 'b'], async () => 'RECEIVED', { enabled: true }), (error) => error.status === 409);
  release();
  await first;
});

test('steering an unknown session returns false', () => {
  assert.equal(addSteering('does-not-exist', 'x'), false);
});
