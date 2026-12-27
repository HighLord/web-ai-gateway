import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AiModeClient,
  NidExpiredError,
  configureEngine,
  readNidNotice,
} from '../src/adapters/googleai/engine/aimodeClient.js';

const NOTICE = "Your session has expired. Something went wrong.";
const BATCH = { DELETE_NID_COOKIE: 'true', NID_DELETE_MODE: 'batch', NID_DELETED_TEXT: NOTICE };

const fakePage = (log = []) => ({
  isClosed: () => false,
  url: () => 'https://www.google.com/aimode',
  close: async () => { log.push('close'); },
  locator: () => ({ count: async () => 1 }),
});

/** A client whose browser work is replaced, recording deletes and sends in order. */
function fakeClient(env, send) {
  configureEngine({ CHUNK_THRESHOLD_CHARS: '10', CHUNK_SIZE_WORDS: '50', CHUNK_INTERVAL_MS: '0', ...env });
  const client = new AiModeClient();
  const log = [];
  let chats = 0;
  client.newChat = async () => {
    const chatId = `chat-${(chats += 1)}`;
    client.chats.set(chatId, { id: chatId, page: fakePage(log) });
    log.push('newChat');
    return { chatId };
  };
  client.deleteNidCookie = async () => { log.push('delete'); };
  client.sendMessage = async (chatId) => {
    log.push('send');
    send?.(chatId, log);
    return { lastMessage: { botText: 'RECEIVED' } };
  };
  return { client, log };
}

const words = (count) => Array.from({ length: count }, (_, i) => `word${i}`).join(' ');
const sends = (log) => log.filter((entry) => entry === 'send').length;

test('the notice restarts in a new chat and resends every batch without deleting part way', async () => {
  let failed = false;
  const { client, log } = fakeClient({ ...BATCH, NID_RESET_EVERY_BATCHES: '2' }, (_id, entries) => {
    if (!failed && sends(entries) === 3) { failed = true; throw new NidExpiredError(); }
  });
  // Chats never show more than the one fake turn, so turn verification is turned off.
  const askOnce = client.askOnce.bind(client);
  client.askOnce = (prompt, system, options) => askOnce(prompt, system, { ...options, checkChat: false });

  await client.runAsk(words(200));

  const total = client.planMessageParts(words(200)).parts.length;
  assert.equal(sends(log), 3 + total);
  const replay = log.slice(log.lastIndexOf('newChat'));
  assert.equal(replay.includes('delete'), false);
});

test('gives up after the recovery attempts are used', async () => {
  const { client, log } = fakeClient(BATCH, () => { throw new NidExpiredError(); });
  await assert.rejects(() => client.runAsk('hello'), { name: 'NidExpiredError' });
  assert.equal(sends(log), 3);
});

test('chats mode deletes only before a chat, once every N chats', async () => {
  configureEngine({ DELETE_NID_COOKIE: 'true', NID_DELETE_MODE: 'chats', NID_RESET_EVERY_CHATS: '2' });
  const client = new AiModeClient();
  let deletes = 0;
  client.deleteNidCookie = async () => { deletes += 1; };
  const idle = fakePage();
  for (let chat = 1; chat <= 5; chat += 1) {
    client.idleTabs = [idle];
    await client.resetNidForNewChat();
    await client.resetNidForNewBatch();
    client.chatsSinceNidReset += 1;
    if (chat === 3) assert.deepEqual(client.staleTabs, [idle]);
  }
  assert.equal(deletes, 2);
});

test('readNidNotice ignores the sent message and long answers that quote the text', () => {
  const read = (userText, botText) => {
    const block = {
      innerText: `${userText}\n${botText}`,
      querySelector: (selector) => ({ innerText: selector === 'user' ? userText : botText }),
    };
    globalThis.document = { body: { innerText: block.innerText }, querySelectorAll: () => [block] };
    return readNidNotice({
      selectors: { conversationBlocks: 'b', userText: 'user', botReply: 'bot' }, notice: NOTICE, margin: 300,
    });
  };
  try {
    assert.equal(read('hi', NOTICE).inNewTurn, true);
    assert.equal(read(`why do I see "${NOTICE}"`, 'RECEIVED').inNewTurn, false);
    assert.equal(read('hi', `${'long answer '.repeat(60)}${NOTICE}`).inNewTurn, false);
  } finally {
    delete globalThis.document;
  }
});
