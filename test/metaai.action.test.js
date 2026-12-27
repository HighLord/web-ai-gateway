import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeActionReply } from '../src/adapters/metaai/actionReply.js';
import { stripThinking } from '../src/adapters/metaai/thinking.js';
import { extractMarkdownText } from '../src/adapters/metaai/client.js';
import { ChatKeeper } from '../src/pipeline/keepChat.js';
import { createToolCallParser } from '../src/protocol/tools.js';

const tools = [{ name: 'terminal', parameters: { properties: { command: {} } } }];
const read = (reply) => {
  const parser = createToolCallParser({ toolNames: ['terminal'] });
  return [...parser.push(normalizeActionReply(reply, tools)), ...parser.end()].filter((e) => e.type === 'tool_call');
};

test('the JSON shapes Meta AI writes all become the same call', () => {
  const shapes = [
    '```json\n{"run": "terminal", "with": {"command": "ls"}}\n```',
    'Sure.\n{"name": "terminal", "parameters": {"command": "ls"}}',
    'json\n{"tool": "functions.terminal", "input": {"command": "ls"}}',
    '{"name": "terminal", "command": "ls"}',
    '{"function": {"name": "terminal", "arguments": "{\\"command\\": \\"ls\\"}"}}',
    '{“ejecutar”: “terminal”, “con”: {“command”: “ls”}}',
    '{"commands": [{"run": "terminal", "with": {"command": "ls"}}]}',
  ];
  for (const shape of shapes) assert.deepEqual(read(shape).map((call) => call.arguments), [{ command: 'ls' }], shape);
});

test('Windows paths survive, and unknown names or ordinary JSON are not run', () => {
  assert.equal(read('{"run": "terminal", "with": {"command": "dir C:\\Users"}}')[0].arguments.command, 'dir C:\\Users');
  for (const reply of ['{"run": "format_disk", "with": {}}', '{"name": "my-app", "version": "1.0.0"}', 'Use {braces} here.']) {
    assert.equal(normalizeActionReply(reply, tools), reply);
  }
});

test('reasoning is removed wherever it lands, but not from code', () => {
  assert.equal(stripThinking('Sure.\n<thinking>hm</thinking>\nDone').answer, 'Sure.\nDone');
  assert.equal(stripThinking('private thought\n</think>\nDone').answer, 'Done');
  const code = '```\n<thinking>x</thinking>\n```';
  assert.equal(stripThinking(code).answer, code);
});

test('thinking panels in the reply view are not part of the answer', () => {
  const body = { __typename: 'GenAIMarkdownTextUXPrimitive', text: 'secret step' };
  const view = JSON.stringify({ type: 'full', response: {
    sections: [{ view_model: { primitive: { __typename: 'GenAIMarkdownTextUXPrimitive', text: 'answer' } } }],
    embedded_screens: [{ content: [{ tabs: [{ step_entries: [{ __typename: 'GenAIStepThoughtEntry', body }] }] }] }],
  } });
  assert.equal(extractMarkdownText(view), 'answer');
});

test('batches share one chat, and follow-ups stay in it only when keep is on', async () => {
  const chats = [];
  const open = () => {
    const sent = [];
    chats.push(sent);
    return { alive: true, close() {}, send: async (text) => { sent.push(text); return 'OK'; } };
  };
  const keeper = new ChatKeeper();
  const chunking = { enabled: true, wordsPerPart: 50, maxChars: 400, ackPattern: '^OK' };
  const first = `${'alpha beta gamma delta\n'.repeat(30)}`;
  const run = (prompt, keepChatOpen) => keeper.run({ prompt, identity: 'a', config: { keepChatOpen }, chunking, open });

  await run(first, false);
  await run(first, false);
  assert.equal(chats.length, 2);
  assert.ok(chats[0].length > 1);

  await run(first, true);
  await run(`${first}new question`, true);
  assert.equal(chats.length, 3);
  assert.match(chats[2].at(-1), /unchanged text, already sent above[\s\S]*new question/);
});

test('the kept chat gets only new text, retries under another header, and newChat resets it', async () => {
  const sent = [];
  let chats = 0;
  let failures = 0;
  const open = () => {
    chats += 1;
    return { alive: true, close() {}, send: async (text) => { sent.push(text); if (failures-- > 0) throw new Error('no response'); return 'OK'; } };
  };
  const keeper = new ChatKeeper();
  const old = 'a long line of earlier context that the chat already holds\n'.repeat(8);
  const run = (prompt) => keeper.run({ prompt, identity: 'a', config: { keepChatOpen: true }, chunking: {}, open });

  await run(old);
  failures = 1;
  await run(`${old}next step`);
  assert.equal(chats, 1);
  assert.doesNotMatch(sent.at(-1), /earlier context that/);
  assert.match(sent.at(-1), /next step/);
  assert.notEqual(sent.at(-1).split('\n')[0], sent.at(-2).split('\n')[0]);

  keeper.newChat();
  await run(`${old}again`);
  assert.equal(chats, 2);
  assert.match(sent.at(-1), /earlier context that/);
});
