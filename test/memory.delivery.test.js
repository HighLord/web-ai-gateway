import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatKeeper } from '../src/pipeline/keepChat.js';
import { writeMemory } from '../src/workspace.js';
import { startServer, call } from './helpers.js';
import { AiModeClient } from '../src/adapters/googleai/engine/aimodeClient.js';

const words = (n, tag) => Array.from({ length: n }, (_, i) => `${tag}${i}`).join(' ');
const memory = 'User lives in Lagos.';
const block = `Memory:\n${memory}\n\n`;

test('memory is on every batch and every follow-up of a kept chat', async () => {
  const sent = [];
  const keeper = new ChatKeeper();
  const open = () => ({ alive: true, close() {}, send: async (text) => { sent.push(text); return 'RECEIVED'; } });
  const run = (prompt) => keeper.run({
    prompt, memory, open, identity: 'a', config: { keepChatOpen: true },
    chunking: { enabled: true, wordsPerPart: 20, maxChars: 4000 },
  });
  await run(words(60, 'a'));
  const firstCount = sent.length;
  await run(`${words(60, 'a')}\nnext question`);
  assert.ok(firstCount > 1 && sent.length > firstCount);
  assert.ok(sent.every((text) => text.startsWith(block)));
});

test('the Google AI engine adds memory to the text it submits', async () => {
  const submitted = [];
  const client = new AiModeClient({});
  client.assertNotLimited = () => {};
  client.getChat = () => ({ page: {} });
  client.readNidBaseline = async () => null;
  client.submitMessage = async (_page, message) => { submitted.push(message); return 0; };
  client.waitForCompletionMarker = async () => ({});
  client.readConversation = async () => [{ botText: 'ok' }];
  client.noteAnswered = () => {};
  await client.sendMessage('c', 'hello', { memory });
  await client.sendMessage('c', 'plain');
  assert.deepEqual(submitted, [`${block}hello`, 'plain']);
});

test('a batched API request sends memory with every part', async () => {
  const sent = [];
  const echo = {
    id: 'echo',
    capabilities: {},
    status: () => ({ state: 'ready' }),
    complete: async ({ prompt }) => { sent.push(prompt); return { text: 'RECEIVED' }; },
  };
  const server = await startServer({
    enableEcho: true,
    adapters: { echo },
    mutateConfig: (config) => { config.pipeline.chunking = { ...config.pipeline.chunking, enabled: true, wordsPerPart: 20, delayMs: 0 }; },
  });
  try {
    writeMemory(server.sandbox.dataDir, 'shared', memory);
    const reply = await call(server.base, '/v1/chat/completions', {
      method: 'POST', body: { model: 'echo', messages: [{ role: 'user', content: words(80, 'w') }] },
    });
    assert.equal(reply.status, 200);
    assert.ok(sent.length > 1);
    assert.ok(sent.every((text) => text.startsWith(block) && text.split(memory).length === 2));
  } finally {
    await server.stop();
  }
});
