import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { MetaAdapter } from '../src/adapters/metaaiAdapter.js';
import { ProviderError } from '../src/errors.js';
import { assertAdapterShape, completionRequest } from './contract.js';
import { startMockMetaAi, encodeReplyFrame, SCENARIOS } from './mocks/metaai.js';
import { readFields, firstField } from '../src/adapters/metaai/protobuf.js';
import { LOGGED_IN_KEY_NAME, LOGGED_OUT_KEY_NAME, LOGGED_IN_MODE, LOGGED_OUT_MODE, DEFAULT_USER_AGENT } from '../src/adapters/metaai/frames.js';
import { decodeReplyChunk, extractMarkdownText, addReasoning, scrubSecrets, buildChatRequestProto } from '../src/adapters/metaai/client.js';
import { THINKING_INSTRUCTION } from '../src/adapters/metaai/thinking.js';

const SECRET_TOKEN = 'TOKEN-SECRET-VALUE';

const loggedInSession = (overrides = {}) => ({
  token: SECRET_TOKEN,
  userId: '1000000000000001',
  deviceToken: 'device-token-synthetic',
  keyName: LOGGED_IN_KEY_NAME,
  modeName: LOGGED_IN_MODE,
  modeId: 1001,
  dpr: 1.25,
  userAgent: 'Mozilla/5.0 (Synthetic) TestBrowser/1.0',
  timezone: 'Africa/Lagos',
  appId: '1522763855472543',
  ...overrides,
});

const loggedOutSession = (overrides = {}) => loggedInSession({
  keyName: LOGGED_OUT_KEY_NAME,
  modeName: LOGGED_OUT_MODE,
  modeId: undefined,
  ...overrides,
});

const mocks = [];
const startMock = async (options) => { const mock = await startMockMetaAi(options); mocks.push(mock); return mock; };
afterEach(async () => { await Promise.all(mocks.splice(0).map((mock) => mock.stop())); });

function request(mock, text = 'hello', { secrets = loggedInSession(), config = {}, prompt, wantsReasoning = false } = {}) {
  return completionRequest(text, { prompt: prompt ?? `User: ${text}`, secrets, wantsReasoning, config: { gatewayUrl: mock?.url, ...config } });
}

const run = (adapter, req, signal) => {
  const text = [];
  const reasoning = [];
  const promise = adapter.complete(req, { onText: (piece) => text.push(piece), onReasoning: (piece) => reasoning.push(piece) }, signal);
  return promise.then((result) => ({ result, text, reasoning }));
};

function textField(fields, number) {
  return firstField(fields, number, 2)?.value.toString('utf8');
}

function inspectProto(proto) {
  const root = readFields(proto);
  const envelope = readFields(firstField(root, 1, 2).value);
  const context = readFields(firstField(envelope, 1, 2).value);
  const message = readFields(firstField(root, 2, 2).value);
  const modeWrap = firstField(context, 12, 2);
  const modeSel = modeWrap ? firstField(readFields(modeWrap.value), 3, 2) : undefined;
  const mode = modeSel ? readFields(modeSel.value) : [];
  const timestamps = readFields(firstField(envelope, 2, 2).value);
  const field10 = firstField(envelope, 10, 2);
  const field10Fields = field10 ? readFields(field10.value) : [];
  const field7 = firstField(envelope, 7, 2);
  const field20 = firstField(envelope, 20, 2);
  return {
    entryPoint: textField(context, 1),
    keyName: textField(context, 11),
    userAgent: textField(context, 15),
    modeId: firstField(mode, 1, 0) ? Number(firstField(mode, 1, 0).value) : undefined,
    modeName: textField(mode, 2),
    timestampKind: firstField(timestamps, 3, 0) ? Number(firstField(timestamps, 3, 0).value) : undefined,
    field7Empty: field7 ? field7.value.length === 0 : true,
    traceUuid: textField(field10Fields, 3),
    hasField16: Boolean(firstField(envelope, 16, 2)),
    field20: field20 ? Buffer.from(field20.value) : Buffer.alloc(0),
    hasField23: Boolean(firstField(envelope, 23, 2)),
    prompt: textField(message, 2),
  };
}

test('the Meta adapter satisfies the adapter contract', () => {
  assertAdapterShape(new MetaAdapter(), { models: [{ id: 'meta-ai' }] });
});

test('streams deltas in order and returns the full text', async () => {
  const mock = await startMock({ text: 'Hello|, |world' });
  const { result, text } = await run(new MetaAdapter(), request(mock));
  assert.deepEqual(text, ['Hello', ', ', 'world']);
  assert.equal(result.text, 'Hello, world');
});

test('native reasoning arrives before the answer and is emitted as deltas, never concatenated twice', async () => {
  const mock = await startMock({ scenario: 'reasoning' });
  const { result, text, reasoning } = await run(new MetaAdapter(), request(mock, 'hi', { wantsReasoning: true }));
  assert.deepEqual(reasoning, ['first thought', ', then more']);
  assert.deepEqual(text, ['final answer']);
  assert.equal(result.text, 'final answer');
});

test('the first DATA frame is PROTO_INSIDE_JSON with the prompt, Origin is meta.ai, and the URL carries the token', async () => {
  const mock = await startMock();
  const adapter = new MetaAdapter();
  await run(adapter, request(mock, 'hi', { prompt: 'FULL PROMPT TEXT' }));
  await run(adapter, request(mock, 'hi', { prompt: 'SECOND' }));
  const [first, second] = mock.connections;
  assert.equal(first.clientHeaders['x-dgw-app-client-payload-type'], 'PROTO_INSIDE_JSON');
  assert.ok(first.clientHeaders['x-dgw-app-x-ecto-conversation-id']);
  assert.notEqual(first.clientHeaders['x-dgw-app-x-ecto-conversation-id'], second.clientHeaders['x-dgw-app-x-ecto-conversation-id']);
  assert.equal(first.url.searchParams.get('Authorization'), SECRET_TOKEN);
  assert.equal(first.headers.origin, 'https://meta.ai');
  assert.match(first.headers['user-agent'], /Mozilla/);
  assert.equal(inspectProto(first.requestProto).prompt, 'FULL PROMPT TEXT');
});

test('logged-in vs logged-out request proto: mode selector, key name, and logged-in-only envelope fields', async () => {
  const mock = await startMock();
  const adapter = new MetaAdapter();
  await run(adapter, request(mock, 'hi', { secrets: loggedInSession() }));
  const signedIn = inspectProto(mock.lastProto);
  assert.equal(signedIn.entryPoint, 'KADABRA__HOME__UNIFIED_INPUT_BAR');
  assert.equal(signedIn.keyName, LOGGED_IN_KEY_NAME);
  assert.equal(signedIn.modeName, LOGGED_IN_MODE);
  assert.equal(signedIn.modeId, 1001);
  assert.equal(signedIn.timestampKind, 2);
  assert.equal(signedIn.field7Empty, false);
  assert.equal(typeof signedIn.traceUuid, 'string');
  assert.equal(signedIn.hasField16, true);
  assert.deepEqual([...signedIn.field20], [0x03, 0x06]);
  assert.equal(signedIn.hasField23, true);

  await run(adapter, request(mock, 'hi', { secrets: loggedOutSession() }));
  const signedOut = inspectProto(mock.lastProto);
  assert.equal(signedOut.keyName, LOGGED_OUT_KEY_NAME);
  assert.equal(signedOut.modeName, LOGGED_OUT_MODE);
  assert.equal(signedOut.modeId, undefined);
  assert.equal(signedOut.timestampKind, 6);
  assert.equal(signedOut.field7Empty, true);
  assert.equal(signedOut.traceUuid, undefined);
  assert.equal(signedOut.hasField16, false);
  assert.deepEqual([...signedOut.field20], [0x06]);
  assert.equal(signedOut.hasField23, false);
});

test('a logged-in session that still has the logged-out mode name is sent as mode_thinking', async () => {
  const mock = await startMock();
  await run(new MetaAdapter(), request(mock, 'hi', { secrets: loggedInSession({ modeName: LOGGED_OUT_MODE, modeId: undefined }) }));
  const sent = inspectProto(mock.lastProto);
  assert.equal(sent.modeName, LOGGED_IN_MODE);
  assert.equal(sent.modeId, 1001);
});

test('missing userAgent falls back to the Chrome-on-Windows default', async () => {
  const mock = await startMock();
  await run(new MetaAdapter(), request(mock, 'hi', { secrets: loggedInSession({ userAgent: undefined }) }));
  assert.equal(mock.connections[0].headers['user-agent'], DEFAULT_USER_AGENT);
  assert.equal(inspectProto(mock.lastProto).userAgent, DEFAULT_USER_AGENT);
});

test('logged-out reasoning injects the thinking instruction and splits tags; logged-in does not', async () => {
  const mock = await startMock();
  mock.setScenario(async (c) => {
    c.send(encodeReplyFrame({ sequence: 1, plain: '<thinking>plan</thinking>\nvisible answer', done: true }));
  });
  const loggedOut = await run(new MetaAdapter(), request(mock, 'hi', { secrets: loggedOutSession(), wantsReasoning: true, prompt: 'QUESTION' }));
  assert.equal(loggedOut.result.text, 'visible answer');
  assert.deepEqual(loggedOut.reasoning, ['plan']);
  assert.deepEqual(loggedOut.text, ['visible answer']);
  assert.match(inspectProto(mock.lastProto).prompt, new RegExp(THINKING_INSTRUCTION.slice(0, 40)));
  assert.match(inspectProto(mock.lastProto).prompt, /QUESTION/);

  mock.setScenario('stream', 'Hello|, |world');
  const loggedIn = await run(new MetaAdapter(), request(mock, 'hi', { secrets: loggedInSession(), wantsReasoning: true, prompt: 'QUESTION' }));
  assert.equal(inspectProto(mock.lastProto).prompt, 'QUESTION');
  assert.equal(loggedIn.result.text, 'Hello, world');
});

test('a rejected token (HTTP 401) becomes session_expired with a recapture action, and never exposes the token', async () => {
  const mock = await startMock({ rejectStatus: 401, rejectBody: `Unauthorized: token expired ${SECRET_TOKEN}` });
  const error = await run(new MetaAdapter(), request(mock)).catch((caught) => caught);
  assert.ok(error instanceof ProviderError);
  assert.equal(error.code, 'session_expired');
  assert.equal(error.status, 503);
  assert.match(error.message, /HTTP 401/);
  assert.match(error.action, /meta\.ai/);
  assert.equal(JSON.stringify({ message: error.message, action: error.action }).includes(SECRET_TOKEN), false);
});

test('HTTP 403 is session_expired; other upgrade failures are provider errors', async () => {
  const forbidden = await startMock({ rejectStatus: 403, rejectBody: 'nope' });
  assert.equal((await run(new MetaAdapter(), request(forbidden)).catch((caught) => caught)).code, 'session_expired');
  const mock = await startMock({ rejectStatus: 500, rejectBody: 'oops' });
  const error = await run(new MetaAdapter(), request(mock)).catch((caught) => caught);
  assert.equal(error.code, 'provider_error');
  assert.match(error.message, /HTTP 500/);
});

test('a HEADERS refusal, a chunk-field-10 reject, a close, and an empty done-frame map to the right errors', async () => {
  const mock = await startMock({ scenario: 'refuseHeaders' });
  const adapter = new MetaAdapter();
  const refused = await run(adapter, request(mock)).catch((caught) => caught);
  assert.equal(refused.code, 'provider_error');
  assert.match(refused.message, /code 500/);

  mock.setScenario('reject');
  const rejected = await run(adapter, request(mock)).catch((caught) => caught);
  assert.equal(rejected.code, 'provider_error');
  assert.match(rejected.message, /security filter/);

  mock.setScenario('close');
  const closed = await run(adapter, request(mock)).catch((caught) => caught);
  assert.equal(closed.code, 'provider_error');
  assert.match(closed.message, /closed before the reply completed/);

  mock.setScenario('empty');
  const empty = await run(adapter, request(mock)).catch((caught) => caught);
  assert.equal(empty.code, 'empty_answer');
});

test('silence from Meta AI ends in a timeout (504)', async () => {
  const mock = await startMock({ scenario: 'silence' });
  const startedAt = Date.now();
  const error = await run(new MetaAdapter(), request(mock, 'hi', { config: { turnTimeoutMs: 120 } })).catch((caught) => caught);
  assert.deepEqual([error.code, error.status], ['timeout', 504]);
  assert.ok(Date.now() - startedAt < 3000);
});

test('aborting mid-stream stops the request and closes the socket', async () => {
  const mock = await startMock({ scenario: 'slow' });
  const controller = new AbortController();
  const pieces = [];
  const pending = new MetaAdapter().complete(request(mock), { onText: (piece) => pieces.push(piece) }, controller.signal);
  await new Promise((resolve) => setTimeout(resolve, 150));
  controller.abort();
  const error = await pending.catch((caught) => caught);
  assert.equal(error.name, 'AbortError');
  assert.ok(pieces.length > 0 && pieces.length < 40);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(mock.connections[0].closed, true);
});

test('an already-aborted request never opens a connection', async () => {
  const mock = await startMock();
  const controller = new AbortController();
  controller.abort();
  const error = await new MetaAdapter().complete(request(mock), {}, controller.signal).catch((caught) => caught);
  assert.equal(error.name, 'AbortError');
  assert.equal(mock.connections.length, 0);
});

test('REGRESSION-SAFETY: connection failures and bad URLs never leak the token or Authorization=', async () => {
  const refused = await new MetaAdapter().complete(request({ url: 'ws://127.0.0.1:1' })).catch((caught) => caught);
  assert.equal(refused.code, 'provider_error');
  assert.equal(refused.message.includes(SECRET_TOKEN), false);
  assert.equal(/Authorization=/i.test(refused.message), false);

  const badUrl = await new MetaAdapter().complete(request({ url: 'not a url at all' })).catch((caught) => caught);
  assert.equal(badUrl.code, 'provider_error');
  assert.equal(badUrl.message.includes(SECRET_TOKEN), false);
  assert.match(badUrl.message, /gatewayUrl/);

  const leaked = `Meta said Authorization=${SECRET_TOKEN} token=${SECRET_TOKEN}`;
  const scrubbed = scrubSecrets(leaked, SECRET_TOKEN);
  assert.equal(scrubbed.includes(SECRET_TOKEN), false);
  assert.match(scrubbed, /Authorization=<token>/);
  // If scrubSecrets is removed, the 401 test above also fails because the mock body contains the token.
});

test('status: missing vs ready (signed-in and signed-out); no session is provider_auth_required', async () => {
  const adapter = new MetaAdapter();
  const missing = adapter.status({}, {});
  assert.deepEqual([missing.state, missing.missingSessionFields], ['needs_auth', ['token', 'userId', 'deviceToken']]);
  assert.match(missing.action, /meta\.ai/);

  const readyIn = adapter.status({}, loggedInSession());
  assert.equal(readyIn.state, 'ready');
  assert.equal(readyIn.loggedIn, true);
  assert.match(readyIn.detail, /signed-in/);

  const readyOut = adapter.status({}, loggedOutSession());
  assert.equal(readyOut.state, 'ready');
  assert.equal(readyOut.loggedIn, false);

  const error = await adapter.complete(request(null, 'hi', { secrets: {} })).catch((caught) => caught);
  assert.equal(error.code, 'provider_auth_required');
});

test('decodeReplyChunk reads markdown, falls back to cumulative plain, and surfaces reject + reasoning', () => {
  const markdown = encodeReplyFrame({ sequence: 1, plain: 'Hello world', done: true });
  const decoded = decodeReplyChunk(markdown.subarray(6)); // skip the 6-byte outer frame header
  assert.equal(decoded.markdown, 'Hello world');
  assert.equal(decoded.done, true);

  const view = JSON.stringify({ sections: [{ __typename: 'MarkdownText', text: 'Hi' }] });
  assert.equal(extractMarkdownText(view), 'Hi');
  assert.equal(extractMarkdownText('not json'), '');

  const rejected = decodeReplyChunk(encodeReplyFrame({ sequence: 1, error: 'blocked' }).subarray(6));
  assert.equal(rejected.error, 'blocked');

  const reasoning = decodeReplyChunk(encodeReplyFrame({ sequence: 1, reasoning: { text: 'think', done: true } }).subarray(6));
  assert.equal(reasoning.reasoning.text, 'think');
  assert.equal(reasoning.reasoning.done, true);

  const state = { finished: [] };
  assert.equal(addReasoning(state, { text: 'abc', done: false }), 'abc');
  assert.equal(addReasoning(state, { text: 'abcdef', done: true }), 'abcdef');
});

test('buildChatRequestProto is what the socket sends (one turn, HOME entry point)', () => {
  const proto = buildChatRequestProto({
    session: loggedInSession(),
    ids: { conversationId: 'c', messageId: 'm', responseId: 'r' },
    text: 'hello',
    nonce: 'n',
    requestUuid: 'u',
    turn: 0,
  });
  assert.equal(inspectProto(proto).entryPoint, 'KADABRA__HOME__UNIFIED_INPUT_BAR');
  assert.equal(inspectProto(proto).prompt, 'hello');
});

test('the default scenarios are all covered by tests above', () => {
  const used = ['stream', 'reasoning', 'reject', 'close', 'dropSocket', 'empty', 'refuseHeaders', 'silence', 'slow'];
  assert.deepEqual(Object.keys(SCENARIOS).sort(), used.sort());
});

test('a dropped socket fails the request instead of hanging', async () => {
  const mock = await startMock({ scenario: 'dropSocket' });
  const dropped = await run(new MetaAdapter(), request(mock)).catch((caught) => caught);
  assert.match(dropped.message, /closed before the reply completed/);
});
