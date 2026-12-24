import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeToolReply } from '../src/adapters/googleai/toolReply.js';
import { createToolCallParser } from '../src/protocol/tools.js';

const tools = [{ name: 'browser_exec', parameters: { properties: { code: {}, session: {}, timeout_s: {} } } }];
const read = (reply) => {
  const parser = createToolCallParser({ toolNames: ['browser_exec'] });
  return [...parser.push(normalizeToolReply(reply, tools)), ...parser.end()].filter((e) => e.type === 'tool_call');
};
// Same shapes as a real reply: raw quotes, JSON inside the code, Windows path, regex.
const code = `sys.path.insert(0, r'C:\\Users\\me\\Documents')\njs('input[name="phone"]')\nr = '{"bizCode":1,"message":"DRY"}' });\nx = {"a": "b", "c": 1}\nre = /^\\d+$/`;
const raw = `{"name": "browser_exec", "arguments": {"code": "${code.replaceAll('\n', '\\n')}", "session": "s", "timeout_s": 60}}`;

test('a bare, badly escaped call is recovered with its code intact', () => {
  for (const reply of [raw, `Running it.\n${raw}`, `\`\`\`json\n${raw}\n\`\`\``, `<tool_call>${raw}</tool_call>`]) {
    const [call] = read(reply);
    assert.deepEqual(call.arguments, { code, session: 's', timeout_s: 60 });
  }
});

test('two bare calls in a row are both read', () => {
  assert.equal(read(`${raw}\n${raw}`).length, 2);
});

test('text before and after a bare call, and a tagged call after it, are all handled', () => {
  const textLast = `{"name": "browser_exec", "arguments": {"code": "print(1)"}}`;
  assert.equal(read(`Sure.\n${raw}\n<tool_call>${textLast}</tool_call>\n\n[PART 1 OF 14]\nmore text`).length, 2);
  assert.equal(read(`${textLast}\nThat will do it.`).length, 1);
});

test('unknown tools and cut-off calls are not run', () => {
  assert.equal(read(raw.replace('browser_exec', 'other')).length, 0);
  assert.equal(read(raw.slice(0, -40)).length, 0);
});
