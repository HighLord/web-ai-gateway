import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AiModeClient,
  GenerationFailedError,
  configureEngine,
  isGenerationErrorText,
  unsentText,
} from '../src/adapters/googleai/engine/aimodeClient.js';
import { UNSENT_HEADER_COUNT, buildUnsentHeader } from '../src/adapters/googleai/engine/promptChunker.js';
import { engineEnv, googleSchemaGroups } from '../src/adapters/googleai/settings.js';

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

test('REGRESSION: exact retry keeps whole trailing lines and never slices mid-token', () => {
  const longTokenLine = `prefix ${'https://www.sportybet.com/api/ng/item?_t=1798079163699 '.repeat(90)}`;
  const prompt = [block('header'), longTokenLine, 'Respond now as the assistant.'].join('\n');
  const out = unsentText([prompt], prompt);
  assert.ok(out.endsWith('Respond now as the assistant.'));
  assert.ok(!out.startsWith('079163699'));
  assert.ok(out.startsWith('https://') || out.startsWith('prefix ') || out.startsWith('Respond '));
});

test('REGRESSION: usableKeptChat stays in the same thread in unsent mode when turns > 0, resets when turns === 0 or in last_batches', async () => {
  let closed = false;
  let visibleTurns = 1;
  const fakePage = {
    isClosed: () => closed,
    url: () => 'https://www.google.com/aimode',
    close: async () => { closed = true; },
    locator: () => ({ count: async () => visibleTurns }),
  };

  configureEngine({ KEEP_CHAT_OPEN: 'true', KEEP_CHAT_SEND: 'unsent', NEW_THREAD_IN_SAME_TAB: 'true' });
  const unsentClient = new AiModeClient();
  unsentClient.chats.set('chat-1', { id: 'chat-1', page: fakePage });
  unsentClient.kept = { chatId: 'chat-1', lastPrompt: 'p1', history: ['p1'], expectedTurns: 5 };
  assert.deepEqual(await unsentClient.usableKeptChat(), { chatId: 'chat-1', turns: 1 });
  assert.equal(unsentClient.kept?.chatId, 'chat-1');

  visibleTurns = 0;
  assert.equal(await unsentClient.usableKeptChat(), null);
  assert.equal(unsentClient.kept, null);
  assert.equal(closed, false);
  assert.deepEqual(unsentClient.idleTabs, [fakePage]);

  visibleTurns = 1;
  configureEngine({ KEEP_CHAT_OPEN: 'true', KEEP_CHAT_SEND: 'last_batches', NEW_THREAD_IN_SAME_TAB: 'true' });
  const tailClient = new AiModeClient();
  tailClient.chats.set('chat-2', { id: 'chat-2', page: fakePage });
  tailClient.kept = { chatId: 'chat-2', lastPrompt: 'p1', history: ['p1'], expectedTurns: 5 };
  assert.equal(await tailClient.usableKeptChat(), null);
  assert.equal(tailClient.kept, null);
  assert.equal(closed, false);
  assert.deepEqual(tailClient.idleTabs, [fakePage]);
});

test('REGRESSION: unsent mode does not throw ChatLostError and wipe thread when turns > 0 but below expected', async () => {
  configureEngine({
    KEEP_CHAT_OPEN: 'true',
    KEEP_CHAT_SEND: 'unsent',
    NEW_THREAD_IN_SAME_TAB: 'true',
    CHUNK_THRESHOLD_CHARS: '0',
  });
  let visibleTurns = 2;
  const fakePage = {
    isClosed: () => false,
    url: () => 'https://www.google.com/aimode',
    close: async () => {},
    locator: () => ({ count: async () => visibleTurns }),
  };

  const client = new AiModeClient();
  client.chats.set('chat-1', { id: 'chat-1', page: fakePage });
  client.kept = { chatId: 'chat-1', lastPrompt: 'p1', history: ['p1'], expectedTurns: 2 };
  client.sendMessage = async () => {
    // Google replaced the turn in place instead of incrementing block count.
    return { lastMessage: { botText: 'ok' } };
  };

  const reply = await client.askOnce('p1\nnew line', '');
  assert.equal(reply.botText, 'ok');
  assert.equal(client.kept?.chatId, 'chat-1');
  assert.equal(client.idleTabs.length, 0);
});

test('REGRESSION: ChatLostError recycles the same tab and does not close it when NEW_THREAD_IN_SAME_TAB is on', async () => {
  configureEngine({
    KEEP_CHAT_OPEN: 'true',
    KEEP_CHAT_SEND: 'unsent',
    NEW_THREAD_IN_SAME_TAB: 'true',
    CHUNK_THRESHOLD_CHARS: '0',
  });
  let closed = false;
  let visibleTurns = 0;
  let newChatCalls = 0;
  const fakePage = {
    isClosed: () => closed,
    url: () => 'https://www.google.com/aimode',
    close: async () => { closed = true; },
    locator: () => ({ count: async () => visibleTurns }),
  };

  const client = new AiModeClient();
  client.newChat = async () => {
    newChatCalls += 1;
    const id = `chat-${newChatCalls}`;
    client.chats.set(id, { id, page: fakePage });
    return { chatId: id };
  };
  client.sendMessage = async () => {
    // Turn count stays 0 so verifyChat(1) throws ChatLostError.
    return { lastMessage: { botText: 'ok' } };
  };

  await assert.rejects(() => client.askOnce('hello world', ''), { name: 'ChatLostError' });
  assert.equal(closed, false);
  assert.equal(client.kept, null);
  assert.deepEqual(client.idleTabs, [fakePage]);
});

test('REGRESSION: failed send does not poison kept.history or expectedTurns', async () => {
  configureEngine({
    KEEP_CHAT_OPEN: 'true',
    KEEP_CHAT_SEND: 'unsent',
    NEW_THREAD_IN_SAME_TAB: 'true',
    CHUNK_THRESHOLD_CHARS: '0',
  });
  let visibleTurns = 0;
  const fakePage = {
    isClosed: () => false,
    url: () => 'https://www.google.com/aimode',
    close: async () => {},
    locator: () => ({ count: async () => visibleTurns }),
  };

  const client = new AiModeClient();
  client.newChat = async () => {
    client.chats.set('chat-1', { id: 'chat-1', page: fakePage });
    return { chatId: 'chat-1' };
  };
  client.sendMessage = async (_id, _msg, options) => {
    options?.onSubmitted?.();
    throw new Error('boom after submit');
  };

  await assert.rejects(() => client.askOnce('secret prompt', ''), /boom after submit/);
  assert.deepEqual(client.kept.history, []);
  assert.equal(client.kept.expectedTurns, 0);
});

test('buildUnsentHeader provides distinct headers across UNSENT_HEADER_COUNT', () => {
  const headers = new Set(Array.from({ length: UNSENT_HEADER_COUNT }, (_, i) => buildUnsentHeader(i)));
  assert.equal(headers.size, UNSENT_HEADER_COUNT);
});

test('isGenerationErrorText matches no-response notice including curly apostrophe', () => {
  configureEngine({});
  assert.equal(
    isGenerationErrorText("It looks like there\u2019s no response available for this search. Try asking something else."),
    true,
  );
  assert.equal(
    isGenerationErrorText("Something went wrong and an AI response wasn\u2019t generated."),
    true,
  );
});

test('keepChatUnsentRetries is wired into settings schema and engineEnv', () => {
  const keepGroup = googleSchemaGroups().find((group) => group.id === 'google-keep');
  const field = keepGroup?.fields.find((item) => item.path === 'keepChatUnsentRetries');
  assert.ok(field);
  assert.equal(field.type, 'number');
  assert.equal(engineEnv({ keepChatUnsentRetries: 3 }).KEEP_CHAT_UNSENT_RETRIES, '3');
  assert.equal(engineEnv({ keepChatUnsentRetries: 0 }).KEEP_CHAT_UNSENT_RETRIES, '0');
  assert.equal(engineEnv({}).KEEP_CHAT_UNSENT_RETRIES, '5');
});

test('unsent continuation retries with distinct random headers up to KEEP_CHAT_UNSENT_RETRIES', async () => {
  configureEngine({
    KEEP_CHAT_OPEN: 'true',
    KEEP_CHAT_SEND: 'unsent',
    KEEP_CHAT_UNSENT_RETRIES: '3',
    NEW_THREAD_IN_SAME_TAB: 'true',
    CHUNK_THRESHOLD_CHARS: '0',
  });
  let visibleTurns = 1;
  const sent = [];
  const fakePage = {
    isClosed: () => false,
    url: () => 'https://www.google.com/aimode',
    close: async () => {},
    locator: () => ({ count: async () => visibleTurns }),
  };

  const client = new AiModeClient();
  client.chats.set('chat-1', { id: 'chat-1', page: fakePage });
  client.kept = { chatId: 'chat-1', lastPrompt: 'first prompt', history: ['first prompt'], expectedTurns: 1 };
  client.sendMessage = async (_id, message) => {
    sent.push(message);
    if (sent.length < 3) {
      throw new GenerationFailedError("It looks like there's no response available for this search. Try asking something else.");
    }
    visibleTurns += 1;
    return { lastMessage: { botText: 'Recovered reply' } };
  };

  const reply = await client.askOnce('first prompt\nnew follow-up question', '');
  assert.equal(reply.botText, 'Recovered reply');
  assert.equal(sent.length, 3);
  // Every retry must use a different header/framing.
  assert.equal(new Set(sent).size, 3);
  assert.ok(sent[0].includes(buildUnsentHeader(0)));
  assert.ok(!sent[1].includes(buildUnsentHeader(0)));
  assert.ok(!sent[2].includes(buildUnsentHeader(0)));
  assert.equal(client.kept.expectedTurns, 2);
});

test('unsent continuation stops after KEEP_CHAT_UNSENT_RETRIES attempts (and honours 0)', async () => {
  const runWithLimit = async (limit) => {
    configureEngine({
      KEEP_CHAT_OPEN: 'true',
      KEEP_CHAT_SEND: 'unsent',
      KEEP_CHAT_UNSENT_RETRIES: String(limit),
      NEW_THREAD_IN_SAME_TAB: 'true',
      CHUNK_THRESHOLD_CHARS: '0',
    });
    let attempts = 0;
    const fakePage = {
      isClosed: () => false,
      url: () => 'https://www.google.com/aimode',
      close: async () => {},
      locator: () => ({ count: async () => 1 }),
    };

    const client = new AiModeClient();
    client.chats.set('chat-1', { id: 'chat-1', page: fakePage });
    client.kept = { chatId: 'chat-1', lastPrompt: 'first prompt', history: ['first prompt'], expectedTurns: 1 };
    client.sendMessage = async () => {
      attempts += 1;
      throw new GenerationFailedError("It looks like there's no response available for this search. Try asking something else.");
    };

    await assert.rejects(() => client.askOnce('first prompt\nnew follow-up', ''), { name: 'GenerationFailedError' });
    return attempts;
  };

  assert.equal(await runWithLimit(0), 1);
  assert.equal(await runWithLimit(2), 3);
});

test('single-tab mode keeps every chat in one tab even when NEW_THREAD_IN_SAME_TAB is off', async () => {
  configureEngine({
    KEEP_CHAT_OPEN: 'true',
    NEW_THREAD_IN_SAME_TAB: 'false',
  });
  let closed = false;
  let newPageCalls = 0;
  let gotoUrls = [];
  const existingTab = {
    isClosed: () => closed,
    url: () => 'https://www.google.com/aimode',
    close: async () => { closed = true; },
    on: () => {},
    goto: async (url) => { gotoUrls.push(url); },
  };

  const client = new AiModeClient();
  client.context = {
    pages: () => [existingTab],
    newPage: async () => {
      newPageCalls += 1;
      throw new Error('must not open a new tab');
    },
  };

  const first = await client.openFreshPage();
  assert.equal(first, existingTab);
  assert.equal(newPageCalls, 0);
  assert.equal(gotoUrls.length, 1);

  client.chats.set('chat-1', { id: 'chat-1', page: existingTab });
  await client.discardChat('chat-1', { reuse: false, force: true });
  assert.equal(closed, false);
  assert.deepEqual(client.idleTabs, [existingTab]);
});
