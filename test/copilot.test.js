import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { CopilotAdapter } from '../src/adapters/copilotAdapter.js';
import { ProviderError, RequestError } from '../src/errors.js';
import { assertAdapterShape, completionRequest } from './contract.js';
import { startMockChathub, fakeJwt, fakeJwe, SCENARIOS } from './mocks/chathub.js';

const SECRET_TOKEN = 'TOKEN-SECRET-VALUE';
const nowSeconds = () => Math.floor(Date.now() / 1000);

const session = (overrides = {}) => ({ token: SECRET_TOKEN, oid: 'oid-123', tid: 'tid-456', email: 'dev@example.com', source: 'copilot.cloud.microsoft', expiresAt: nowSeconds() + 3600, ...overrides });
const mocks = [];
const startMock = async (options) => { const mock = await startMockChathub(options); mocks.push(mock); return mock; };
afterEach(async () => { await Promise.all(mocks.splice(0).map((mock) => mock.stop())); });

function request(mock, text = 'hello', { secrets = session(), config = {}, model = { id: 'copilot', mode: 'deep' }, prompt } = {}) {
  return completionRequest(text, { prompt: prompt ?? `User: ${text}`, secrets, providerModel: model, config: { chathubBaseUrl: mock?.url, ...config } });
}

const run = (adapter, req, signal) => {
  const text = [];
  const reasoning = [];
  const promise = adapter.complete(req, { onText: (piece) => text.push(piece), onReasoning: (piece) => reasoning.push(piece) }, signal);
  return promise.then((result) => ({ result, text, reasoning }));
};

test('the Copilot adapter satisfies the adapter contract', () => {
  assertAdapterShape(new CopilotAdapter(), { models: [{ id: 'copilot' }] });
});

// ------------------------------------------------------------------ streaming

test('streams deltas in order and returns the full text', async () => {
  const mock = await startMock({ text: 'Hello|, |world' });
  const { result, text } = await run(new CopilotAdapter(), request(mock));
  assert.deepEqual(text, ['Hello', ', ', 'world']);
  assert.equal(result.text, 'Hello, world');
});

test('first-chunk-with-cursor, final-message-only and completion-message replies are all delivered', async () => {
  const mock = await startMock({ scenario: 'cursor' });
  const adapter = new CopilotAdapter();
  assert.equal((await run(adapter, request(mock))).result.text, 'first chunk then more');
  mock.setScenario('finalOnly');
  const finalOnly = await run(adapter, request(mock));
  assert.equal(finalOnly.result.text, 'only in the final message');
  assert.deepEqual(finalOnly.text, ['only in the final message']);
  mock.setScenario('completionMessage');
  assert.equal((await run(adapter, request(mock))).result.text, 'text carried by the completion');
});

test('progress and search messages become reasoning lines; suggestions are ignored', async () => {
  const mock = await startMock({ scenario: 'progress' });
  const { result, reasoning } = await run(new CopilotAdapter(), request(mock));
  assert.deepEqual(reasoning, ['Searching the web\n', 'weather today\n']);
  assert.equal(result.text, 'answer');
});

test('server pings are answered', async () => {
  const mock = await startMock({ scenario: 'pingFirst' });
  const { result } = await run(new CopilotAdapter(), request(mock));
  assert.equal(result.text, 'pong seen');
  assert.ok(mock.connections[0].frames.filter((frame) => frame.type === 6).length >= 2);
});

// ------------------------------------------------------------------ what is sent to Copilot

test('the chat invocation carries the prompt, the mode tone, and no code sandbox, memory or web-search plugin', async () => {
  const mock = await startMock();
  const adapter = new CopilotAdapter();
  await run(adapter, request(mock, 'hi', { prompt: 'FULL PROMPT TEXT', model: { id: 'copilot', mode: 'deep' } }));
  const deep = mock.lastArguments;
  assert.equal(deep.tone, 'Gpt_5_6_Reasoning');
  assert.equal(deep.message.text, 'FULL PROMPT TEXT');
  assert.equal(deep.message.requestId, deep.requestId);
  assert.deepEqual(deep.plugins, []);
  assert.equal(deep.optionsSets.some((option) => /code_interpreter/.test(option)), false);
  assert.equal(deep.optionsSets.includes('update_memory_plugin'), false);
  assert.equal(deep.optionsSets.includes('enable_inferred_memory_read'), false);
  assert.ok(deep.optionsSets.includes('rich_responses'), 'unrelated options stay');

  await run(adapter, request(mock, 'hi', { model: { id: 'copilot-quick', mode: 'quick' } }));
  assert.equal(mock.lastArguments.tone, 'Gpt_5_6_Chat');
});

test('the WebSocket URL identifies the account and carries the token; each request is a new conversation', async () => {
  const mock = await startMock();
  const adapter = new CopilotAdapter();
  await run(adapter, request(mock));
  await run(adapter, request(mock));
  const [first, second] = mock.connections;
  assert.equal(first.url.pathname, '/m365Copilot/Chathub/oid-123@tid-456');
  assert.equal(first.url.searchParams.get('access_token'), SECRET_TOKEN);
  assert.equal(first.url.searchParams.get('XRoutingParameterSessionKey'), 'oid-123');
  assert.equal(first.url.searchParams.get('licenseType'), 'Starter');
  assert.notEqual(first.url.searchParams.get('ConversationId'), second.url.searchParams.get('ConversationId'));
  assert.equal(first.headers.origin, 'https://copilot.cloud.microsoft');
  assert.match(first.headers['user-agent'], /Mozilla/);
});

test('copilot.com sessions present their own origin, license and client identity', async () => {
  const mock = await startMock();
  await run(new CopilotAdapter(), request(mock, 'hi', { secrets: session({ source: 'copilot.com' }) }));
  const [connection] = mock.connections;
  assert.equal(connection.headers.origin, 'https://copilot.com');
  assert.equal(connection.url.searchParams.get('licenseType'), 'Free');
  assert.equal(connection.url.searchParams.get('source'), 'officeweb');
  assert.equal(mock.lastArguments.clientInfo.clientPlatform, 'copilotcom-web');
});

test('config can change a mode: custom tone, extra options, argument overrides; owned fields stay pinned', async () => {
  const mock = await startMock();
  const config = { modes: { deep: { tone: 'Custom_Tone', timeoutMs: 5000, addOptionsSets: ['my_option'], argOverrides: { isStartOfSession: true, requestId: 'hijack' }, messageOverrides: { text: 'hijack' } } } };
  await run(new CopilotAdapter(), request(mock, 'hi', { config, prompt: 'REAL PROMPT' }));
  const args = mock.lastArguments;
  assert.equal(args.tone, 'Custom_Tone');
  assert.ok(args.optionsSets.includes('my_option'));
  assert.equal(args.isStartOfSession, true);
  assert.equal(args.message.text, 'REAL PROMPT');
  assert.notEqual(args.requestId, 'hijack');
});

test('an unknown mode on a model falls back to the default mode', async () => {
  const mock = await startMock();
  await run(new CopilotAdapter(), request(mock, 'hi', { model: { id: 'x', mode: 'nonexistent' } }));
  assert.equal(mock.lastArguments.tone, 'Gpt_5_6_Chat');
});

// ------------------------------------------------------------------ errors

test('a rejected token (HTTP 401) becomes session_expired with a recapture action, and never exposes the token', async () => {
  const mock = await startMock({ rejectStatus: 401, rejectBody: 'Unauthorized: token expired' });
  const error = await run(new CopilotAdapter(), request(mock)).catch((caught) => caught);
  assert.ok(error instanceof ProviderError);
  assert.equal(error.code, 'session_expired');
  assert.equal(error.status, 503);
  assert.match(error.message, /HTTP 401/);
  assert.match(error.message, /token expired/);
  assert.match(error.action, /Capture/);
  assert.equal(JSON.stringify({ message: error.message, action: error.action }).includes(SECRET_TOKEN), false);
});

test('other upgrade failures are provider errors', async () => {
  const mock = await startMock({ rejectStatus: 500, rejectBody: 'oops' });
  const error = await run(new CopilotAdapter(), request(mock)).catch((caught) => caught);
  assert.equal(error.code, 'provider_error');
  assert.match(error.message, /HTTP 500/);
});

test('non-success results map to throttling, captcha and generic errors', async () => {
  const mock = await startMock({ scenario: 'throttled' });
  const adapter = new CopilotAdapter();
  const throttled = await run(adapter, request(mock)).catch((caught) => caught);
  assert.deepEqual([throttled.code, throttled.status, throttled.retryAfterSec], ['usage_limit_reached', 429, 5]);
  assert.match(throttled.message, /daily cap reached/);

  mock.setScenario('captcha');
  assert.equal((await run(adapter, request(mock)).catch((caught) => caught)).code, 'captcha_required');
  mock.setScenario('failed');
  assert.equal((await run(adapter, request(mock)).catch((caught) => caught)).code, 'provider_error');
});

test('a close frame or a dropped socket fails the request instead of hanging', async () => {
  const mock = await startMock({ scenario: 'closeError' });
  const adapter = new CopilotAdapter();
  const closed = await run(adapter, request(mock)).catch((caught) => caught);
  assert.equal(closed.code, 'provider_error');
  assert.match(closed.message, /server going away/);
  mock.setScenario('dropSocket');
  const dropped = await run(adapter, request(mock)).catch((caught) => caught);
  assert.match(dropped.message, /closed before the reply completed/);
});

test('silence from Copilot ends in a timeout (504), using the mode timeout', async () => {
  const mock = await startMock({ scenario: 'silence' });
  const config = { modes: { deep: { tone: 'Gpt_5_6_Reasoning', timeoutMs: 120 } } };
  const startedAt = Date.now();
  const error = await run(new CopilotAdapter(), request(mock, 'hi', { config })).catch((caught) => caught);
  assert.deepEqual([error.code, error.status], ['timeout', 504]);
  assert.ok(Date.now() - startedAt < 3000);
});

test('aborting mid-stream stops the request and closes the socket', async () => {
  const mock = await startMock({ scenario: 'slow' });
  const controller = new AbortController();
  const pieces = [];
  const pending = new CopilotAdapter().complete(request(mock), { onText: (piece) => pieces.push(piece) }, controller.signal);
  await new Promise((resolve) => setTimeout(resolve, 150));
  controller.abort();
  const error = await pending.catch((caught) => caught);
  assert.equal(error.name, 'AbortError');
  assert.ok(pieces.length > 0 && pieces.length < 20);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(mock.connections[0].closed, true);
});

test('an already-aborted request never opens a connection', async () => {
  const mock = await startMock();
  const controller = new AbortController();
  controller.abort();
  const error = await new CopilotAdapter().complete(request(mock), {}, controller.signal).catch((caught) => caught);
  assert.equal(error.name, 'AbortError');
  assert.equal(mock.connections.length, 0);
});

test('REGRESSION-SAFETY: connection failures and bad URLs never leak the token', async () => {
  const refused = await new CopilotAdapter().complete(request({ url: 'ws://127.0.0.1:1/m365Copilot/Chathub' })).catch((caught) => caught);
  assert.equal(refused.code, 'provider_error');
  assert.equal(refused.message.includes(SECRET_TOKEN), false);

  const badUrl = await new CopilotAdapter().complete(request({ url: 'not a url at all' })).catch((caught) => caught);
  assert.equal(badUrl.code, 'provider_error');
  assert.equal(badUrl.message.includes(SECRET_TOKEN), false);
  assert.match(badUrl.message, /chathubBaseUrl/);
});

// ------------------------------------------------------------------ session handling

test('status: missing, expired and ready sessions', () => {
  const adapter = new CopilotAdapter();
  const missing = adapter.status({}, {});
  assert.deepEqual([missing.state, missing.missingSessionFields], ['needs_auth', ['token', 'oid', 'tid']]);
  assert.match(missing.action, /Capture/);

  const expired = adapter.status({}, session({ expiresAt: nowSeconds() - 600 }));
  assert.equal(expired.state, 'needs_auth');
  assert.equal(expired.expired, true);
  assert.match(expired.detail, /expired about \d+ minute/);

  const ready = adapter.status({}, session({ expiresAt: nowSeconds() + 1800 + 60 }));
  assert.equal(ready.state, 'ready');
  assert.match(ready.detail, /dev@example\.com/);
  assert.ok(ready.expiresInSeconds > 1700 && ready.expiresInSeconds <= 1800);
});

test('an expired session fails fast without opening a connection', async () => {
  const mock = await startMock();
  const error = await run(new CopilotAdapter(), request(mock, 'hi', { secrets: session({ expiresAt: nowSeconds() - 5 }) })).catch((caught) => caught);
  assert.equal(error.code, 'session_expired');
  assert.match(error.action, /Capture/);
  assert.equal(mock.connections.length, 0);
});

test('no session at all is provider_auth_required', async () => {
  const error = await new CopilotAdapter().complete(request(null, 'hi', { secrets: {} })).catch((caught) => caught);
  assert.equal(error.code, 'provider_auth_required');
});

test('ingestSession reads oid, tid, expiry and email from a JWT; a Bearer prefix is stripped', () => {
  const exp = nowSeconds() + 3000;
  const token = fakeJwt({ oid: 'o1', tid: 't1', exp, upn: 'Dev.User@Example.com' });
  const stored = new CopilotAdapter().ingestSession({ token: `Bearer ${token}` });
  assert.deepEqual(
    { token: stored.token, oid: stored.oid, tid: stored.tid, email: stored.email, source: stored.source, expiresAt: stored.expiresAt },
    { token, oid: 'o1', tid: 't1', email: 'dev.user@example.com', source: 'copilot.cloud.microsoft', expiresAt: exp },
  );
  assert.ok(stored.capturedAt > 0);
  assert.equal(new CopilotAdapter().ingestSession({ token, oid: 'override' }).oid, 'override');
});

test('ingestSession handles encrypted copilot.com tokens: oid and tid are required, expiry is assumed', () => {
  const adapter = new CopilotAdapter();
  assert.throws(() => adapter.ingestSession({ token: fakeJwe() }), (error) => error instanceof RequestError && /oid and tid/.test(error.message));
  const before = nowSeconds();
  const stored = adapter.ingestSession({ token: fakeJwe(), oid: 'o', tid: 't', email: 'Me@Mail.com' });
  assert.equal(stored.source, 'copilot.com');
  assert.equal(stored.email, 'me@mail.com');
  assert.ok(stored.expiresAt >= before + 3600 && stored.expiresAt <= nowSeconds() + 3600);
});

test('ingestSession rejects empty, malformed, incomplete and wrongly-sourced tokens with 400', () => {
  const adapter = new CopilotAdapter();
  for (const input of [{}, { token: 'garbage' }, { token: fakeJwt({ oid: 'o' }) }, { token: `${fakeJwt({ oid: 'o', tid: 't', exp: 1 })}`, source: 'example.com' }]) {
    assert.throws(() => adapter.ingestSession(input), (error) => error instanceof RequestError && error.status === 400, JSON.stringify(input).slice(0, 40));
  }
});

test('the default scenarios are all covered by tests above', () => {
  const used = ['stream', 'cursor', 'finalOnly', 'completionMessage', 'progress', 'pingFirst', 'throttled', 'captcha', 'failed', 'closeError', 'dropSocket', 'silence', 'slow'];
  assert.deepEqual(Object.keys(SCENARIOS).sort(), used.sort());
});
