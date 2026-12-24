import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unsentText } from '../src/adapters/googleai/engine/aimodeClient.js';

const block = (tag) => Array.from({ length: 20 }, (_, i) => `${tag} line ${i} with some filler text`).join('\n');

test('only new text is sent, even when an early line changes', () => {
  const first = `date: Monday\n${block('tools')}\nUser: ${block('a')}`;
  const second = `date: Tuesday\n${block('tools')}\nUser: ${block('a')}\nAssistant: ok\n${block('new')}`;
  const out = unsentText([first], second);
  assert.match(out, /date: Tuesday/);
  assert.ok(out.includes(block('new')));
  assert.doesNotMatch(out, /tools line 5|a line 5/);
});

test('short repeated lines are kept', () => {
  assert.equal(unsentText(['x\n}\ny'], 'new\n}'), 'new\n}');
});
