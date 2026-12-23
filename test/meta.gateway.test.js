import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, call, chatBody } from './helpers.js';
import { startMockMetaAi, encodeReplyFrame, sleep } from './mocks/metaai.js';
import { buildMetaCapture } from './mocks/metaCapture.js';
import { CopilotAdapter } from '../src/adapters/copilotAdapter.js';
import { GoogleAdapter } from '../src/adapters/googleaiAdapter.js';
import { MetaAdapter } from '../src/adapters/metaaiAdapter.js';
import { EchoAdapter } from '../src/adapters/echoAdapter.js';

const CAPTURE = buildMetaCapture({ token: 'TOKEN-SECRET-VALUE' });
const SECRET = CAPTURE.token;
let mock;
let server;

const post = (route, body, headers) => call(server.base, route, { method: 'POST', body, headers });
const anthropicBody = (extra = {}) => ({ model: 'meta-ai', max_tokens: 100, messages: [{ role: 'user', content: 'hello' }], ...extra });
const metaChat = (extra = {}) => chatBody({ model: 'meta-ai', ...extra });

async function configureMeta(patch = {}) {
  const current = (await call(server.base, '/api/config')).json.providers.metaai;
  const result = await post('/api/config', { name: 'metaai', settings: { ...current, gatewayUrl: mock.url, ...patch } });
  assert.equal(result.status, 200, result.text);
}

beforeEach(async () => {
  mock = await startMockMetaAi();
  server = await startServer({
    adapters: {
      copilot: new CopilotAdapter(),
      googleai: new GoogleAdapter(),
      metaai: new MetaAdapter(),
      echo: new EchoAdapter(),
    },
  });
  await configureMeta();
  const ingested = await post('/api/providers/metaai/session', { url: CAPTURE.url, frames: CAPTURE.frames });
  assert.equal(ingested.status, 200, ingested.text);
});

afterEach(async () => {
  await server.stop();
  await mock.stop();
});

test('OpenAI request: Meta AI receives the rendered prompt and the reply comes back with usage', async () => {
  const response = await post('/v1/chat/completions', metaChat({ messages: [{ role: 'system', content: 'Be terse.' }, { role: 'user', content: 'What is 2+2?' }] }));
  assert.equal(response.status, 200, response.text);
  assert.equal(response.json.model, 'meta-ai');
  assert.equal(response.json.choices[0].message.content, 'Hello, world');
  assert.ok(response.json.usage.completion_tokens > 0);
  const proto = mock.lastProto.toString('utf8');
  assert.match(proto, /What is 2\+2\?/);
  assert.match(proto, /Be terse\./);
});

test('Anthropic streaming: Meta AI cumulative chunks become text_delta events', async () => {
  const response = await post('/v1/messages', anthropicBody({ stream: true }));
  assert.equal(response.status, 200);
  const deltas = [...response.text.matchAll(/"text_delta","text":"([^"]*)"/g)].map((match) => match[1]);
  assert.deepEqual(deltas, ['Hello', ', ', 'world']);
  assert.match(response.text, /"stop_reason":"end_turn"/);
});

test('native reasoning is shown only when the caller asks for it', async () => {
  mock.setScenario('reasoning');
  const hidden = await post('/v1/chat/completions', metaChat());
  assert.equal(hidden.json.choices[0].message.reasoning_content, undefined);
  const shown = await post('/v1/chat/completions', metaChat({ reasoning_effort: 'medium' }));
  assert.equal(shown.json.choices[0].message.reasoning_content, 'first thought, then more');
  const anthropic = await post('/v1/messages', anthropicBody({ thinking: { type: 'enabled', budget_tokens: 1024 } }));
  assert.deepEqual(anthropic.json.content.map((block) => block.type), ['thinking', 'text']);
  assert.equal(anthropic.json.content[0].thinking, 'first thought, then more');
});

test('a token rejected by Meta AI is a 503 session_expired that says how to fix it, without the token', async () => {
  await mock.stop();
  mock = await startMockMetaAi({ rejectStatus: 401, rejectBody: `token expired ${SECRET}` });
  await configureMeta();
  const response = await post('/v1/chat/completions', metaChat());
  assert.equal(response.status, 503);
  assert.equal(response.json.error.code, 'session_expired');
  assert.match(response.json.error.action, /meta\.ai/);
  assert.equal(response.text.includes(SECRET), false);
});

test('silence from Meta AI becomes a 504 using the configured turn timeout', async () => {
  mock.setScenario('silence');
  await configureMeta({ turnTimeoutMs: 150 });
  const response = await post('/v1/chat/completions', metaChat());
  assert.equal(response.status, 504);
  assert.equal(response.json.error.code, 'timeout');
});

test('a security-filter reject is a provider_error; an empty reply is empty_answer', async () => {
  mock.setScenario('reject');
  const rejected = await post('/v1/chat/completions', metaChat());
  assert.equal(rejected.status, 502);
  assert.equal(rejected.json.error.code, 'provider_error');
  assert.match(rejected.json.error.message, /security filter/);
  mock.setScenario('empty');
  const empty = await post('/v1/chat/completions', metaChat());
  assert.equal(empty.json.error.code, 'empty_answer');
});

test('health is ready after capture; stored token never appears in API responses', async () => {
  const health = (await call(server.base, '/api/health')).json.providers.metaai;
  assert.equal(health.state, 'ready');
  assert.equal(health.loggedIn, true);
  const stored = JSON.parse(fs.readFileSync(path.join(server.sandbox.dataDir, 'secrets.json'), 'utf8')).metaai;
  assert.equal(stored.token, SECRET);
  for (const route of ['/api/health', '/api/config', '/api/secrets', '/api/activity']) {
    assert.equal((await call(server.base, route)).text.includes(SECRET), false, `${route} leaked the token`);
  }
});

test('the provider limit holds: with maxConcurrent 1, a 2nd request waits for a free slot', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  mock.setScenario(async (c) => { await gate; c.send(encodeReplyFrame({ sequence: 1, plain: 'done', done: true })); });
  const requests = Array.from({ length: 2 }, () => post('/v1/chat/completions', metaChat()));
  await sleep(250);
  assert.equal(mock.connections.length, 1, 'only one connection may be open');
  release();
  const responses = await Promise.all(requests);
  assert.deepEqual(responses.map((response) => response.status), [200, 200]);
  assert.equal(mock.connections.length, 2);
});

test('a client that disconnects mid-stream closes the Meta AI socket', async () => {
  mock.setScenario('slow');
  const controller = new AbortController();
  const pending = fetch(`${server.base}/v1/chat/completions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(metaChat({ stream: true })), signal: controller.signal,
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
  const entry = server.app.activity.recent().find((item) => item.provider === 'metaai');
  assert.equal(entry.status, 'aborted');
});

test('activity records metaai requests without prompts or tokens', async () => {
  await post('/v1/chat/completions', metaChat({ messages: [{ role: 'user', content: 'PRIVATE QUESTION' }] }));
  mock.setScenario('reject');
  await post('/v1/chat/completions', metaChat());
  const { text, json } = await call(server.base, '/api/activity');
  assert.deepEqual(json.entries.map((entry) => [entry.provider, entry.status, entry.errorCode]), [['metaai', 'error', 'provider_error'], ['metaai', 'ok', undefined]]);
  assert.equal(text.includes('PRIVATE QUESTION'), false);
  assert.equal(text.includes(SECRET), false);
});
