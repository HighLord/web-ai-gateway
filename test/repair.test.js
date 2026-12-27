import test from 'node:test';
import assert from 'node:assert/strict';
import { createCallRepair } from '../src/protocol/repair.js';
import { createToolCallParser } from '../src/protocol/tools.js';

const tools = [{ name: 'terminal', parameters: { properties: { command: {} } } }];
const call = '{"name": "terminal", "arguments": {"command": "node --check "C:/a.js" && node --check "C:/b.js""}}';

function run(reply, size) {
  const repair = createCallRepair(tools);
  const parser = createToolCallParser({ toolNames: ['terminal'] });
  const events = [];
  for (let i = 0; i < reply.length; i += size) events.push(...parser.push(repair.push(reply.slice(i, i + size))));
  events.push(...parser.push(repair.end()), ...parser.end());
  return events;
}

for (const [label, reply] of Object.entries({ bare: call, labelled: `json\nCopy\n${call}`, fenced: `\`\`\`json\n${call}\n\`\`\``, tagged: `<tool_call>${call}</tool_call>` })) {
  test(`repairs a ${label} call at any chunk size`, () => {
    for (const size of [1, 7, 1000]) {
      const events = run(reply, size);
      assert.deepEqual(events.map((e) => e.type), ['tool_call']);
      assert.equal(events[0].arguments.command, 'node --check "C:/a.js" && node --check "C:/b.js"');
    }
  });
}

test('leaves ordinary text unchanged', () => {
  const reply = 'A long answer about json.\n```js\nconst a = { name: 1 };\n```\ndone';
  assert.equal(run(reply, 5).map((e) => e.text).join(''), reply);
});
