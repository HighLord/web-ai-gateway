import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeActionReply } from '../src/adapters/metaai/actionReply.js';

const tools = [
  { name: 'tool_search', description: 'Search tools.\n\nDeferred tool catalog (invoke via `tool_call`):\n- process_manage: Poll or kill processes.\ndesktop_ui tools (1):\n- focus_pane: Show a pane.', parameters: { properties: { queries: {} } } },
  { name: 'tool_call', parameters: { properties: { calls: {} } } },
];
const callsIn = (reply, list = tools) => [...normalizeActionReply(reply, list).matchAll(/<tool_call>(.*?)<\/tool_call>/g)].map((m) => JSON.parse(m[1]));
const kill = { action: 'kill', session_id: 'proc_1' };
const wrapped = { name: 'tool_call', arguments: { calls: [{ name: 'process_manage', arguments: kill }] } };
const oneLine = `Resending:\n{"name": "process_manage", "arguments": ${JSON.stringify(kill)}}\nThat stops it.`;

test('a deferred tool called directly is run through tool_call', () => {
  const split = 'Stopping:\n{\n"name"\n:\n"process_manage"\n,\n"arguments"\n: {\n"action"\n:\n"kill"\n,\n"session_id"\n:\n"proc_1"\n}\n}\nPaste it back.';
  assert.deepEqual(callsIn(oneLine), [wrapped]);
  assert.deepEqual(callsIn(split), [wrapped]);
});

test('a name that is neither offered nor in the catalog is left as text', () => {
  assert.deepEqual(callsIn(oneLine.replace('process_manage', 'made_up')), []);
  assert.deepEqual(callsIn(oneLine, [tools[1]]), []);
});
