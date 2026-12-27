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

const patchTool = { name: 'patch', parameters: { properties: { mode: {}, path: {}, old_string: {}, new_string: {}, replace_all: {} } } };
const readWith = (reply, offered) => {
  const parser = createToolCallParser({ toolNames: offered.map((tool) => tool.name) });
  return [...parser.push(normalizeToolReply(reply, offered)), ...parser.end()].filter((e) => e.type === 'tool_call');
};
const edit = { path: 'C:/a.test.js', old_text: "a.choices[0];\n  say('</tool_call>');", new_text: "say({ \"ok\": true });" };
const invented = JSON.stringify({ name: 'edit_file', arguments: edit }, null, 2);

test('an invented edit_file call runs as patch, including a </tool_call> inside the code', () => {
  const reply = `RECEIVED 34/35\n\n_(Still working: 32/35 parts sent.)_\n\njson \n\n${invented}\nUse code with caution.`;
  const [call, ...rest] = readWith(reply, [patchTool]);
  assert.equal(rest.length, 0);
  assert.equal(call.name, 'patch');
  assert.deepEqual(call.arguments, { path: edit.path, old_string: edit.old_text, new_string: edit.new_text, mode: 'replace' });
  assert.equal(readWith(`${invented}\n${invented}`, [patchTool]).length, 2);
});

test('edit_file is left alone when the client offers it, has no patch tool, or the shape differs', () => {
  const own = { name: 'edit_file', parameters: { properties: { path: {}, old_text: {}, new_text: {} } } };
  assert.equal(readWith(invented, [own, patchTool])[0].name, 'edit_file');
  assert.equal(readWith(invented, tools).length, 0);
  assert.equal(readWith(JSON.stringify({ name: 'edit_file', arguments: { path: 'a', edits: [] } }), [patchTool]).length, 0);
});
