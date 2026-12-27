import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, call, chatBody } from './helpers.js';
import { startMockChathub, fakeJwt, fakeJwe, update, completion, sleep } from './mocks/chathub.js';

// Real server + real Copilot adapter + a local WebSocket server that speaks Chathub's SignalR frames.
const SECRET = fakeJwt({ oid: 'oid-9', tid: 'tid-9', exp: Math.floor(Date.now() / 1000) + 3600, upn: 'Tester@Example.com' });
let mock;
let server;

const post = (route, body, headers) => call(server.base, route, { method: 'POST', body, headers });
const anthropicBody = (extra = {}) => ({ model: 'copilot', max_tokens: 100, messages: [{ role: 'user', content: 'hello' }], ...extra });

async function configureCopilot(patch = {}) {
  const current = (await call(server.base, '/api/config')).json.providers.copilot;
  const result = await post('/api/config', { name: 'copilot', settings: { ...current, chathubBaseUrl: mock.url, ...patch } });
  assert.equal(result.status, 200, result.text);
}

beforeEach(async () => {
  mock = await startMockChathub();
  server = await startServer();
  await configureCopilot();
  const ingested = await post('/api/providers/copilot/session', { token: SECRET });
  assert.equal(ingested.status, 200, ingested.text);
});

afterEach(async () => {
  await server.stop();
  await mock.stop();
});

test('OpenAI request: Copilot receives the rendered prompt and the reply comes back with usage', async () => {
  const response = await post('/v1/chat/completions', chatBody({ messages: [{ role: 'system', content: 'Be terse.' }, { role: 'user', content: 'What is 2+2?' }] }));
  assert.equal(response.status, 200);
  assert.equal(response.json.model, 'copilot');
  assert.equal(response.json.choices[0].message.content, 'Hello, world');
  assert.ok(response.json.usage.completion_tokens > 0);
  const sent = mock.lastArguments.message.text;
  assert.match(sent, /What is 2\+2\?/);
  assert.match(sent, /Be terse\./);
});

test('Anthropic streaming: Copilot chunks become text_delta events', async () => {
  const response = await post('/v1/messages', anthropicBody({ stream: true }));
  assert.equal(response.status, 200);
  const deltas = [...response.text.matchAll(/"text_delta","text":"([^"]*)"/g)].map((match) => match[1]);
  assert.deepEqual(deltas, ['Hello', ', ', 'world']);
  assert.match(response.text, /"stop_reason":"end_turn"/);
});

test('model ids map to modes: copilot is Think, copilot-quick is Quick; unknown names use the default', async () => {
  await post('/v1/chat/completions', chatBody({ model: 'copilot-quick' }));
  assert.equal(mock.lastArguments.tone, 'Gpt_5_6_Chat');
  await post('/v1/chat/completions', chatBody({ model: 'copilot' }));
  assert.equal(mock.lastArguments.tone, 'Gpt_5_6_Reasoning');
  const fallback = await post('/v1/chat/completions', chatBody({ model: 'claude-sonnet-4-20250514' }));
  assert.equal(fallback.headers.get('x-model-fallback'), 'claude-sonnet-4-20250514');
  assert.equal(mock.lastArguments.tone, 'Gpt_5_6_Reasoning');
});

test('tool calls split across Chathub updates are assembled; the tool protocol is in the prompt', async () => {
  mock.setScenario(async (c) => {
    c.send(update({ writeAtCursor: 'Let me check. <tool_' }));
    c.send(update({ writeAtCursor: 'call>{"name":"lookup","arguments":{"q":"x"}}</tool' }));
    c.send(update({ writeAtCursor: '_call>' }));
    c.send(completion());
  });
  const tools = [{ type: 'function', function: { name: 'lookup', description: 'Find things', parameters: { type: 'object', properties: { q: { type: 'string' } } } } }];
  const response = await post('/v1/chat/completions', chatBody({ tools }));
  assert.equal(response.json.choices[0].finish_reason, 'tool_calls');
  assert.equal(response.json.choices[0].message.content, 'Let me check. ');
  assert.deepEqual(JSON.parse(response.json.choices[0].message.tool_calls[0].function.arguments), { q: 'x' });
  assert.doesNotMatch(mock.lastArguments.message.text, /<tool_call>/);
  assert.match(mock.lastArguments.message.text, /lookup\(q\?: string\)/);
});

test('a bare, badly escaped call is returned as a tool call, not as text', async () => {
  const reply = '{"name": "terminal", "arguments": {"command": "python3 -c "\\nprint(\'<html lang="en">\')\\n""}}';
  mock.setScenario(async (c) => {
    for (let i = 0; i < reply.length; i += 9) c.send(update({ writeAtCursor: reply.slice(i, i + 9) }));
    c.send(completion());
  });
  const tools = [{ type: 'function', function: { name: 'terminal', parameters: { type: 'object', properties: { command: { type: 'string' } } } } }];
  for (const stream of [false, true]) {
    const response = await post('/v1/chat/completions', chatBody({ tools, stream }));
    assert.match(response.text, /"finish_reason":"tool_calls"/);
    assert.doesNotMatch(response.text, /"content":"[^"]*python3/);
    if (!stream) {
      const { command } = JSON.parse(response.json.choices[0].message.tool_calls[0].function.arguments);
      assert.equal(command, 'python3 -c "\nprint(\'<html lang="en">\')\n"');
    }
  }
});

test('Copilot progress messages are shown as reasoning only when the caller asks for it', async () => {
  mock.setScenario('progress');
  const hidden = await post('/v1/chat/completions', chatBody());
  assert.equal(hidden.json.choices[0].message.reasoning_content, undefined);
  const shown = await post('/v1/chat/completions', chatBody({ reasoning_effort: 'medium' }));
  assert.equal(shown.json.choices[0].message.reasoning_content, 'Searching the web\nweather today\n');
  const anthropic = await post('/v1/messages', anthropicBody({ thinking: { type: 'enabled', budget_tokens: 1024 } }));
  assert.deepEqual(anthropic.json.content.map((block) => block.type), ['thinking', 'text']);
});

test('upstream failures arrive as the right HTTP status in each dialect', async () => {
  mock.setScenario('throttled');
  const throttled = await post('/v1/chat/completions', chatBody());
  assert.equal(throttled.status, 429);
  assert.equal(throttled.json.error.code, 'usage_limit_reached');
  assert.equal(throttled.headers.get('retry-after'), '5');
  const anthropic = await post('/v1/messages', anthropicBody());
  assert.equal(anthropic.json.error.type, 'rate_limit_error');

  mock.setScenario('failed');
  assert.equal((await post('/v1/chat/completions', chatBody())).json.error.code, 'provider_error');
});

test('a token rejected by Copilot is a 503 session_expired that says how to fix it', async () => {
  await mock.stop();
  mock = await startMockChathub({ rejectStatus: 401, rejectBody: 'token expired' });
  await configureCopilot();
  const response = await post('/v1/chat/completions', chatBody());
  assert.equal(response.status, 503);
  assert.equal(response.json.error.code, 'session_expired');
  assert.match(response.json.error.action, /Capture a fresh session/);
  assert.equal(response.text.includes(SECRET), false);
});

test('silence from Copilot becomes a 504 using the configured mode timeout', async () => {
  mock.setScenario('silence');
  await configureCopilot({ modes: { deep: { tone: 'Gpt_5_6_Reasoning', timeoutMs: 150 }, quick: { tone: 'Gpt_5_6_Chat', timeoutMs: 150 } } });
  const response = await post('/v1/chat/completions', chatBody());
  assert.equal(response.status, 504);
  assert.equal(response.json.error.code, 'timeout');
});

test('an expired stored session fails fast, never touches Copilot, and shows as needs_auth', async () => {
  server.app.secrets.merge('copilot', { expiresAt: Math.floor(Date.now() / 1000) - 10 });
  const response = await post('/v1/chat/completions', chatBody());
  assert.equal(response.json.error.code, 'session_expired');
  assert.equal(mock.connections.length, 0);
  const health = (await call(server.base, '/api/health')).json.providers.copilot;
  assert.equal(health.state, 'needs_auth');
  assert.equal(health.expired, true);
});

test('session endpoints: paste via dashboard API, capture via extension route, validation, and no token in any response', async () => {
  const health = (await call(server.base, '/api/health')).json.providers.copilot;
  assert.equal(health.state, 'ready');
  assert.equal(health.email, 'tester@example.com');

  const stored = JSON.parse(fs.readFileSync(path.join(server.sandbox.dataDir, 'secrets.json'), 'utf8')).copilot;
  assert.equal(stored.token, SECRET);
  assert.equal(stored.oid, 'oid-9');
  assert.ok(stored.capturedAt > 0);

  assert.equal((await post('/api/providers/copilot/session', { token: 'garbage' })).status, 400);
  assert.equal((await post('/api/providers/googleai/session', { token: 'x' })).status, 404);
  assert.equal((await post('/api/providers/nope/session', { token: 'x' })).status, 404);

  const body = { provider: 'copilot', token: fakeJwe(), oid: 'o2', tid: 't2', source: 'copilot.com' };
  assert.equal((await post('/extension/session', body)).status, 401);
  const extensionToken = (await call(server.base, '/api/extension-token')).json.token;
  const captured = await post('/extension/session', body, { 'x-extension-token': extensionToken, Origin: 'chrome-extension://abc' });
  assert.equal(captured.status, 200);
  assert.equal(captured.json.status.source, 'copilot.com');

  for (const route of ['/api/health', '/api/config', '/api/secrets', '/api/activity']) {
    assert.equal((await call(server.base, route)).text.includes(SECRET), false, `${route} leaked the token`);
  }
});

test('the provider limit holds: with maxConcurrent 3, a 4th request waits for a free slot', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  mock.setScenario(async (c) => { await gate; c.send(update({ writeAtCursor: 'done' })); c.send(completion()); });
  const requests = Array.from({ length: 4 }, () => post('/v1/chat/completions', chatBody()));
  await sleep(250);
  assert.equal(mock.connections.length, 3, 'only three connections may be open');
  release();
  const responses = await Promise.all(requests);
  assert.deepEqual(responses.map((response) => response.status), [200, 200, 200, 200]);
  assert.equal(mock.connections.length, 4);
});

test('a client that disconnects mid-stream closes the Copilot socket', async () => {
  mock.setScenario('slow');
  const controller = new AbortController();
  const pending = fetch(`${server.base}/v1/chat/completions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(chatBody({ stream: true })), signal: controller.signal,
  }).then((response) => response.text()).catch(() => 'aborted');
  await sleep(250);
  controller.abort();
  await pending;
  let closed = false;
  for (let attempt = 0; attempt < 50 && !closed; attempt += 1) {
    await sleep(20);
    closed = mock.connections[0]?.closed === true;
  }
  assert.equal(closed, true);
  const entry = server.app.activity.recent().find((item) => item.provider === 'copilot');
  assert.equal(entry.status, 'aborted');
});

test('activity records copilot requests without prompts or tokens', async () => {
  await post('/v1/chat/completions', chatBody({ messages: [{ role: 'user', content: 'PRIVATE QUESTION' }] }));
  mock.setScenario('throttled');
  await post('/v1/chat/completions', chatBody());
  const { text, json } = await call(server.base, '/api/activity');
  assert.deepEqual(json.entries.map((entry) => [entry.provider, entry.status, entry.errorCode]), [['copilot', 'error', 'usage_limit_reached'], ['copilot', 'ok', undefined]]);
  assert.equal(text.includes('PRIVATE QUESTION'), false);
  assert.equal(text.includes(SECRET), false);
});
