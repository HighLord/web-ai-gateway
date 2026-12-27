import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FILLER_LINES, fillerForReply } from '../src/adapters/googleai/engine/batchSteering.js';

test('a bare acknowledgement shows nothing', () => {
  for (const reply of ['RECEIVED 1/4', '**RECEIVED 2 of 4.**', 'received', '']) {
    assert.equal(fillerForReply(reply), '', reply);
  }
});

test('anything else is replaced by a filler line that never repeats back to back', () => {
  let previous = '';
  for (let i = 0; i < 200; i += 1) {
    const line = fillerForReply(i % 2 ? 'RECEIVED 3/4\nIn Hermes Agent, skills are...' : 'Here is my early answer');
    assert.ok(FILLER_LINES.includes(line));
    assert.notEqual(line, previous);
    previous = line;
  }
});
