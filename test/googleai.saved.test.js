import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AiModeClient, configureEngine, SessionExpiredError } from '../src/adapters/googleai/engine/aimodeClient.js';
import { readNidLimit, clearNidLimit } from '../src/adapters/googleai/engine/nidCount.js';
import { withSaved } from '../src/pipeline/memory.js';
import { renderPrompt, createToolCallParser } from '../src/protocol/tools.js';
import { normalizeToolReply } from '../src/adapters/googleai/toolReply.js';

const stateFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nid-')), 'nid.json');

/** A client with a fake page: `timeoutAt` is the send (counted since a delete) that times out. */
function fakeClient(file, timeoutAt = () => Infinity, mode = 'batch') {
  configureEngine({ DELETE_NID_COOKIE: 'true', NID_DELETE_MODE: mode, NID_RESET_EVERY_BATCHES: '0', NID_RESET_EVERY_CHATS: '0', REFRESH_ON_SESSION_TIMEOUT: 'false' });
  const client = new AiModeClient({ nidStateFile: file });
  const seen = { deletes: 0, sent: [], sinceDelete: 0 };
  client.deleteNidCookie = async () => { seen.deletes += 1; seen.sinceDelete = 0; client.messagesSinceNidReset = 0; };
  client.getChat = () => ({ page: {} });
  client.isCaptchaPage = () => false;
  client.readNidBaseline = async () => null;
  client.submitMessage = async (_page, message) => { seen.sent.push(message); seen.sinceDelete += 1; return 0; };
  client.waitForCompletionMarker = async () => {
    if (seen.sinceDelete >= timeoutAt()) throw new SessionExpiredError('Your session timed out.');
    return {};
  };
  client.readConversation = async () => [{ botText: 'ok' }];
  return { client, seen };
}

test('auto mode saves the count, then deletes one message before it', async (t) => {
  t.mock.method(console, 'error', () => {});
  const file = stateFile();
  const { client, seen } = fakeClient(file, () => 91);
  for (let i = 0; i < 90; i += 1) await client.sendMessage('c', 'hi');
  await assert.rejects(() => client.sendMessage('c', 'hi'), SessionExpiredError);
  assert.equal(readNidLimit(file), 90);

  const deletes = seen.deletes;
  for (let i = 0; i < 89; i += 1) await client.sendMessage('c', 'hi');
  assert.equal(seen.deletes, deletes);
  await client.sendMessage('c', 'hi');
  assert.equal(seen.deletes, deletes + 1);
  assert.equal(seen.sinceDelete, 1);
});

test('a lower count replaces the saved one, an immediate timeout does not, and clear recounts', async (t) => {
  t.mock.method(console, 'error', () => {});
  const file = stateFile();
  let limit = 11;
  const { client } = fakeClient(file, () => limit, 'chats');
  const untilTimeout = async () => {
    for (let i = 0; i < 50; i += 1) {
      try { await client.sendMessage('c', 'hi'); } catch { return; }
    }
  };
  await untilTimeout();
  assert.equal(readNidLimit(file), 10);
  limit = 5;
  await untilTimeout();
  assert.equal(readNidLimit(file), 4);
  limit = 1;
  await assert.rejects(() => client.sendMessage('c', 'hi'));
  assert.equal(readNidLimit(file), 4);
  clearNidLimit(file);
  assert.equal(client.nidCount(), null);
});

test('memory and the saved system prompt go with every message, once', async () => {
  const { client, seen } = fakeClient(stateFile());
  await client.sendMessage('c', 'batch two', { memory: 'M', systemPrompt: 'Be brief.' });
  await client.sendMessage('c', 'final: Be brief.', { memory: 'M', systemPrompt: 'Be brief.' });
  for (const message of seen.sent) {
    assert.ok(message.startsWith('Memory:\nM\n'));
    assert.equal(message.split('Be brief.').length, 2);
  }
  assert.equal(withSaved('x'), 'x');
});

test('tags inside a fenced Google tool call reach the client unchanged', () => {
  const tools = [{ name: 'patch', parameters: { type: 'object', properties: { old_string: {}, new_string: {} } } }];
  const { prompt } = renderPrompt({ messages: [{ role: 'user', text: 'edit' }], tools, callStyle: 'fenced_json' });
  assert.doesNotMatch(prompt, /code block|```/);
  assert.doesNotMatch(prompt, /<tool_call>/);
  const call = { name: 'patch', arguments: { old_string: '<span>a', new_string: '<span>a</span></button></div>' } };
  const reply = `\`\`\`json\n${JSON.stringify(call)}\n\`\`\``;
  const parser = createToolCallParser({ toolNames: ['patch'] });
  const events = [...parser.push(normalizeToolReply(reply, tools)), ...parser.end()];
  assert.deepEqual(events.find((event) => event.type === 'tool_call').arguments, call.arguments);
});

test('the code block label and warning never reach the client', () => {
  const tools = [{ name: 'terminal', parameters: { type: 'object', properties: { command: {} } } }];
  const call = '{"name": "terminal", "arguments": {"command": "node --check app.js"}}';
  const block = `json\n\n\`\`\`\n${call}\n\n\`\`\`\n\nUse code with caution.`;
  const reply = normalizeToolReply(`Deploying now.\n\n${block}\n${block}`, tools);
  assert.equal(reply.replace(/<tool_call>.*?<\/tool_call>/g, '').trim(), 'Deploying now.');
  assert.equal(reply.match(/<tool_call>/g).length, 2);
  assert.equal(normalizeToolReply('python\n\n```\nprint(1)\n```\n\nUse code with caution.'), '```python\nprint(1)\n```');
  assert.equal(normalizeToolReply('Use code with caution. Then test.'), 'Use code with caution. Then test.');
});
