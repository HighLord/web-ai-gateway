import test from 'node:test';
import assert from 'node:assert/strict';
import { looksUnfinished } from '../src/adapters/googleai/engine/unfinished.js';

test('spots replies that are still being written', () => {
  for (const reply of ['json', 'JSON\nCopy', '{"name": "write_file", "arguments": {"content": "const a = {']) assert.equal(looksUnfinished(reply), true, reply);
  for (const reply of ['Done.', '{"name":"terminal","arguments":{"command":"ls"}}', '<tool_call>{"name":"a","arguments":{}}</tool_call>']) assert.equal(looksUnfinished(reply), false, reply);
});
