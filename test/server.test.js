import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, call, rawRequest, fakeAdapter, chatBody, makeSandbox, lastText } from './helpers.js';
import { createAppServer } from './serverImport.js';
import { buildMetaCapture } from './mocks/metaCapture.js';

const echoAdapters = (handler = async (request) => `echo: ${lastText(request)}`, capabilities) => ({
  copilot: fakeAdapter(handler, capabilities),
  googleai: fakeAdapter(handler, capabilities),
  metaai: fakeAdapter(handler, capabilities),
  echo: fakeAdapter(handler, capabilities),
});

async function withServer(options, run) {
  const server = await startServer(options);
  try {
    await run(server);
  } finally {
    await server.stop();
  }
}

const anthropicBody = (extra = {}) => ({ model: 'copilot', max_tokens: 50, messages: [{ role: 'user', content: 'hello' }], ...extra });
const post = (base, route, body, headers) => call(base, route, { method: 'POST', body, headers });

test('GET /v1/models lists enabled models only (echo is off by default)', () => withServer({}, async ({ base }) => {
  const { status, json } = await call(base, '/v1/models');
  assert.equal(status, 200);
  assert.deepEqual(json.data.map((model) => model.id).sort(), ['copilot', 'copilot-quick', 'google-ai-mode', 'meta-ai']);
}));

test('GET /v1/models/{id} returns the model or 404 model_not_found; Anthropic clients get their own shape', () => withServer({}, async ({ base }) => {
  const one = await call(base, '/v1/models/meta-ai');
  assert.equal(one.json.id, 'meta-ai');
  assert.equal(one.json.object, 'model');
  const missing = await call(base, '/v1/models/nope');
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.code, 'model_not_found');

  const list = await call(base, '/v1/models', { headers: { 'anthropic-version': '2023-06-01' } });
  assert.equal(list.json.data[0].type, 'model');
  assert.equal(list.json.has_more, false);
  const anthropicMissing = await call(base, '/v1/models/nope', { headers: { 'anthropic-version': '2023-06-01' } });
  assert.equal(anthropicMissing.json.error.type, 'not_found_error');
}));

test('providers without a session answer 503 provider_auth_required with an action, in the caller\'s dialect', () => withServer({}, async ({ base }) => {
  const openai = await post(base, '/v1/chat/completions', chatBody());
  assert.equal(openai.status, 503);
  assert.equal(openai.json.error.type, 'provider_unavailable');
  assert.equal(openai.json.error.code, 'provider_auth_required');
  assert.match(openai.json.error.action, /extension/);

  const anthropic = await post(base, '/v1/messages', anthropicBody());
  assert.equal(anthropic.status, 503);
  assert.equal(anthropic.json.type, 'error');
  assert.equal(anthropic.json.error.type, 'api_error');
}));

test('with a session captured, Meta AI reports ready rather than unimplemented', () => withServer({}, async ({ base, app }) => {
  app.secrets.merge('metaai', (await import('../src/adapters/metaai/session.js')).buildSessionFromCapture(buildMetaCapture()));
  const health = (await call(base, '/api/health')).json.providers.metaai;
  assert.equal(health.state, 'ready');
  assert.equal(health.loggedIn, true);
}));

test('unknown model names fall back to the default model and say so in headers', () => withServer({ adapters: echoAdapters() }, async ({ base }) => {
  const response = await post(base, '/v1/chat/completions', chatBody({ model: 'claude-sonnet-4-20250514' }));
  assert.equal(response.status, 200);
  assert.equal(response.json.model, 'copilot');
  assert.equal(response.headers.get('x-model-fallback'), 'claude-sonnet-4-20250514');
  assert.match(response.headers.get('x-session-id'), /^sess_[0-9a-f]{8}$/);
  assert.equal(response.json.choices[0].message.content, 'echo: hello');
  assert.equal(response.json.choices[0].finish_reason, 'stop');
  assert.ok(response.json.usage.total_tokens > 0);
}));

test('alias rules route without a fallback flag', () => withServer({
  adapters: echoAdapters(),
  mutateConfig: (config) => { config.aliases = { 'claude-*': 'copilot-quick' }; },
}, async ({ base }) => {
  const response = await post(base, '/v1/messages', anthropicBody({ model: 'claude-sonnet-4' }));
  assert.equal(response.status, 200);
  assert.equal(response.json.model, 'copilot-quick');
  assert.equal(response.headers.get('x-model-fallback'), null);
  assert.deepEqual(response.json.content, [{ type: 'text', text: 'echo: hello' }]);
  assert.equal(response.json.stop_reason, 'end_turn');
  assert.ok(response.json.usage.input_tokens > 0);
}));

test('strict policy returns 404 model_not_found in each dialect', () => withServer({
  mutateConfig: (config) => { config.unknownModelPolicy = 'strict'; },
}, async ({ base }) => {
  const openai = await post(base, '/v1/chat/completions', chatBody({ model: 'gpt-4' }));
  assert.equal(openai.status, 404);
  assert.equal(openai.json.error.code, 'model_not_found');
  const anthropic = await post(base, '/v1/messages', anthropicBody({ model: 'gpt-4' }));
  assert.equal(anthropic.status, 404);
  assert.equal(anthropic.json.error.type, 'not_found_error');
}));

test('a client-supplied x-session-id is echoed back', () => withServer({ adapters: echoAdapters() }, async ({ base }) => {
  const response = await post(base, '/v1/chat/completions', chatBody(), { 'x-session-id': 'mine-1' });
  assert.equal(response.headers.get('x-session-id'), 'mine-1');
}));

test('invalid requests are 400 in the right dialect', () => withServer({ adapters: echoAdapters() }, async ({ base }) => {
  const openai = await post(base, '/v1/chat/completions', {});
  assert.equal(openai.status, 400);
  assert.equal(openai.json.error.param, 'messages');
  const anthropic = await post(base, '/v1/messages', { model: 'x', messages: [] });
  assert.equal(anthropic.status, 400);
  assert.equal(anthropic.json.error.type, 'invalid_request_error');
}));

test('OpenAI streaming: role chunk, content deltas, finish chunk, optional usage, [DONE]', () => withServer({ adapters: echoAdapters() }, async ({ base }) => {
  const plain = await post(base, '/v1/chat/completions', chatBody({ stream: true }));
  assert.match(plain.headers.get('content-type'), /text\/event-stream/);
  assert.match(plain.text, /"role":"assistant"/);
  assert.match(plain.text, /"content":"echo: "/);
  assert.match(plain.text, /"finish_reason":"stop"/);
  assert.doesNotMatch(plain.text, /"usage"/);
  assert.match(plain.text.trimEnd(), /data: \[DONE\]$/);

  const withUsage = await post(base, '/v1/chat/completions', chatBody({ stream: true, stream_options: { include_usage: true } }));
  assert.match(withUsage.text, /"choices":\[\],"usage":\{"prompt_tokens":\d+/);
}));

test('Anthropic streaming: message_start, ping, block events, message_delta with usage, message_stop', () => withServer({ adapters: echoAdapters() }, async ({ base }) => {
  const { text } = await post(base, '/v1/messages', anthropicBody({ stream: true }));
  const events = [...text.matchAll(/^event: (\S+)$/gm)].map((match) => match[1]);
  assert.deepEqual(events.slice(0, 3), ['message_start', 'ping', 'content_block_start']);
  assert.ok(events.includes('content_block_delta'));
  assert.deepEqual(events.slice(-3), ['content_block_stop', 'message_delta', 'message_stop']);
  assert.match(text, /"stop_reason":"end_turn"/);
  assert.match(text, /"usage":\{"output_tokens":\d+\}/);
}));

test('a provider that cannot stream is replayed in word-sized pieces', () => withServer({ adapters: echoAdapters(async () => 'one two three four') }, async ({ base }) => {
  const { text } = await post(base, '/v1/chat/completions', chatBody({ stream: true }));
  const deltas = [...text.matchAll(/"content":"([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(deltas, ['one ', 'two ', 'three ', 'four']);
}));

test('tool calls are returned in each dialect, streaming and not', () => withServer({
  adapters: echoAdapters(async () => 'Calling.<tool_call>{"name":"lookup","arguments":{"q":"x"}}</tool_call>'),
}, async ({ base }) => {
  const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }];
  const openai = await post(base, '/v1/chat/completions', chatBody({ tools }));
  assert.equal(openai.json.choices[0].finish_reason, 'tool_calls');
  assert.equal(openai.json.choices[0].message.content, 'Calling.');
  assert.deepEqual(JSON.parse(openai.json.choices[0].message.tool_calls[0].function.arguments), { q: 'x' });

  const anthropic = await post(base, '/v1/messages', anthropicBody({ tools: [{ name: 'lookup', input_schema: { type: 'object' } }] }));
  assert.equal(anthropic.json.stop_reason, 'tool_use');
  assert.deepEqual(anthropic.json.content.map((block) => block.type), ['text', 'tool_use']);
  assert.deepEqual(anthropic.json.content[1].input, { q: 'x' });

  const streamed = await post(base, '/v1/messages', anthropicBody({ stream: true, tools: [{ name: 'lookup', input_schema: { type: 'object' } }] }));
  assert.match(streamed.text, /"type":"tool_use"/);
  assert.match(streamed.text, /"partial_json":"\{\\"q\\":\\"x\\"\}"/);
  assert.match(streamed.text, /"stop_reason":"tool_use"/);
}));

test('tool_choice none ignores tool blocks in the answer', () => withServer({
  adapters: echoAdapters(async () => '<tool_call>{"name":"lookup","arguments":{}}</tool_call>'),
}, async ({ base }) => {
  const response = await post(base, '/v1/chat/completions', chatBody({ tool_choice: 'none', tools: [{ type: 'function', function: { name: 'lookup' } }] }));
  assert.equal(response.json.choices[0].finish_reason, 'stop');
  assert.match(response.json.choices[0].message.content, /tool_call/);
}));

test('reasoning is shown only when the caller asked for it or the provider opts in', () => withServer({
  adapters: echoAdapters(async (request, hooks) => { hooks.onReasoning?.('thinking hard'); return 'answer'; }),
}, async ({ base }) => {
  const hidden = await post(base, '/v1/chat/completions', chatBody());
  assert.equal(hidden.json.choices[0].message.reasoning_content, undefined);

  const openai = await post(base, '/v1/chat/completions', chatBody({ reasoning_effort: 'high' }));
  assert.equal(openai.json.choices[0].message.reasoning_content, 'thinking hard');

  const anthropic = await post(base, '/v1/messages', anthropicBody({ thinking: { type: 'enabled', budget_tokens: 1024 } }));
  assert.deepEqual(anthropic.json.content.map((block) => block.type), ['thinking', 'text']);
  assert.equal(anthropic.json.content[0].thinking, 'thinking hard');
}));

test('an empty provider answer is a 502 empty_answer, not a blank success', () => withServer({ adapters: echoAdapters(async () => '') }, async ({ base }) => {
  const response = await post(base, '/v1/chat/completions', chatBody());
  assert.equal(response.status, 502);
  assert.equal(response.json.error.code, 'empty_answer');
}));

test('provider errors before any output keep their HTTP status; Retry-After is sent for rate limits', () => withServer({
  adapters: echoAdapters(async () => { throw Object.assign(new Error('slow down'), { status: 429, code: 'usage_limit_reached', type: 'rate_limit_error', retryAfterSec: 30 }); }),
}, async ({ base }) => {
  const response = await post(base, '/v1/messages', anthropicBody());
  assert.equal(response.status, 429);
  assert.equal(response.json.error.type, 'rate_limit_error');
  assert.equal(response.headers.get('retry-after'), '30');
}));

test('an error after streaming has started arrives as an in-stream error event', () => withServer({
  adapters: echoAdapters(async (request, hooks) => { hooks.onText('partial '); throw Object.assign(new Error('boom'), { status: 502, code: 'provider_error' }); }, { nativeStreaming: true }),
}, async ({ base }) => {
  const anthropic = await post(base, '/v1/messages', anthropicBody({ stream: true }));
  assert.equal(anthropic.status, 200);
  assert.match(anthropic.text, /event: error\ndata: \{"type":"error"/);
  const openai = await post(base, '/v1/chat/completions', chatBody({ stream: true }));
  assert.match(openai.text, /"error":\{"message":"boom"/);
}));

test('the queue limit turns a flood into 429 queue_full', () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  return withServer({
    adapters: echoAdapters(async () => { await gate; return 'ok'; }, { maxConcurrency: 1 }),
  }, async ({ base }) => {
    const current = (await call(base, '/api/config')).json.providers.copilot;
    await post(base, '/api/config', { name: 'copilot', settings: { ...current, limits: { maxConcurrent: 1, maxQueueLength: 0 } } });
    const first = post(base, '/v1/chat/completions', chatBody());
    await new Promise((resolve) => setTimeout(resolve, 50));
    const second = await post(base, '/v1/chat/completions', chatBody());
    assert.equal(second.status, 429);
    assert.equal(second.json.error.code, 'queue_full');
    assert.equal(second.headers.get('retry-after'), '5');
    release();
    assert.equal((await first).status, 200);
  });
});

test('a client disconnect aborts the provider call', () => {
  let aborted = false;
  const adapters = echoAdapters(async (request, hooks, signal) => {
    await new Promise((resolve) => signal.addEventListener('abort', () => { aborted = true; resolve(); }));
    throw signal.reason;
  });
  return withServer({ adapters }, async ({ base }) => {
    const controller = new AbortController();
    const pending = fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(chatBody()), signal: controller.signal }).catch(() => 'aborted');
    await new Promise((resolve) => setTimeout(resolve, 100));
    controller.abort();
    await pending;
    for (let attempt = 0; attempt < 50 && !aborted; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(aborted, true);
  });
});

test('POST /v1/messages/count_tokens estimates input tokens from the rendered prompt', () => withServer({}, async ({ base }) => {
  const small = await post(base, '/v1/messages/count_tokens', anthropicBody());
  const large = await post(base, '/v1/messages/count_tokens', anthropicBody({ messages: [{ role: 'user', content: 'word '.repeat(2000) }] }));
  assert.equal(small.status, 200);
  assert.ok(large.json.input_tokens > small.json.input_tokens + 1000);
}));

test('the activity log records metadata only', () => withServer({ adapters: echoAdapters() }, async ({ base }) => {
  await post(base, '/v1/chat/completions', chatBody({ model: 'mystery', messages: [{ role: 'user', content: 'TOP SECRET PROMPT' }] }));
  const { text, json } = await call(base, '/api/activity');
  assert.equal(json.entries[0].provider, 'copilot');
  assert.equal(json.entries[0].fallbackFrom, 'mystery');
  assert.equal(json.entries[0].status, 'ok');
  assert.equal(text.includes('TOP SECRET PROMPT'), false);
}));

test('REGRESSION: chunking sends separate acknowledged parts and returns the final answer', () => {
  const received = [];
  const adapters = echoAdapters(async (request) => {
    received.push(request.prompt);
    return request.part.isFinal ? 'the final answer' : `RECEIVED ${request.part.index + 1}/${request.part.total}`;
  });
  return withServer({
    adapters,
    mutateProviders: { copilot: (config) => { config.overrides.chunking = { ...config.overrides.chunking, enabled: true, wordsPerPart: 20 }; } },
  }, async ({ base }) => {
    const longPrompt = Array.from({ length: 80 }, (_, index) => `w${index}`).join(' ');
    const response = await post(base, '/v1/chat/completions', chatBody({ messages: [{ role: 'user', content: longPrompt }] }));
    assert.equal(response.status, 200);
    assert.equal(response.json.choices[0].message.content, 'the final answer');
    assert.ok(received.length > 1, 'expected several provider calls');
    assert.match(received[0], /^\[PART 1\//);
    assert.match(received.at(-1), /^\[FINAL PART/);
  });
});

test('REGRESSION: steering works end to end and the session id is discoverable', () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const received = [];
  const adapters = echoAdapters(async (request) => {
    received.push(request.prompt);
    if (request.part.index === 0) await gate;
    return request.part.isFinal ? 'done' : 'RECEIVED';
  });
  return withServer({
    adapters,
    mutateProviders: { copilot: (config) => { config.overrides.chunking = { ...config.overrides.chunking, enabled: true, wordsPerPart: 20 }; } },
  }, async ({ base }) => {
    const prompt = Array.from({ length: 60 }, (_, index) => `w${index}`).join(' ');
    const pending = post(base, '/v1/chat/completions', chatBody({ messages: [{ role: 'user', content: prompt }] }), { 'x-session-id': 'steer-me' });

    let sessions = [];
    for (let attempt = 0; attempt < 50 && !sessions.length; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      sessions = (await call(base, '/api/sessions')).json.sessions;
    }
    assert.equal(sessions[0]?.sessionId, 'steer-me');

    assert.equal((await post(base, '/api/steer', { sessionId: 'steer-me', note: 'use bullet points' })).status, 200);
    release();
    assert.equal((await pending).json.choices[0].message.content, 'done');
    assert.ok(received.some((text) => text.includes('Additional user instruction: use bullet points')));
    assert.equal((await post(base, '/api/steer', { sessionId: 'steer-me', note: 'late' })).status, 404);
  });
});

test('gateway key: required on /v1 and /api in both header styles, not on the dashboard page', () => withServer({ adapters: echoAdapters() }, async ({ base, app }) => {
  app.secrets.merge('gateway', { apiKey: 'sekrit' });
  assert.equal((await call(base, '/v1/models')).status, 401);
  assert.equal((await call(base, '/api/health')).status, 401);
  assert.equal((await post(base, '/v1/messages', anthropicBody())).json.error.type, 'authentication_error');
  assert.equal((await call(base, '/v1/models', { headers: { Authorization: 'Bearer wrong' } })).status, 401);
  assert.equal((await call(base, '/v1/models', { headers: { Authorization: 'Bearer sekrit' } })).status, 200);
  assert.equal((await call(base, '/v1/models', { headers: { 'x-api-key': 'sekrit' } })).status, 200);
  assert.equal((await call(base, '/')).status, 200);
}));

test('a non-loopback host refuses to start without a gateway key', () => {
  const sandbox = makeSandbox((config) => { config.host = '0.0.0.0'; });
  try {
    assert.throws(() => createAppServer({ root: sandbox.root, dataDir: sandbox.dataDir, listenPort: 0 }), /gateway API key/);
  } finally {
    sandbox.cleanup();
  }
});

test('file uploads are refused', () => withServer({}, async ({ base }) => {
  const response = await post(base, '/v1/files', {});
  assert.equal(response.status, 404);
  assert.equal(response.json.error.code, 'uploads_disabled');
}));

test('REGRESSION: static serving cannot escape the public directory', () => withServer({}, async ({ port }) => {
  for (const requestPath of ['/public/../config.json', '/public/..%2Fconfig.json', '/public/%2e%2e/config.json', '/public/../src/server.js']) {
    const response = await rawRequest(port, { path: requestPath });
    assert.notEqual(response.status, 200, `${requestPath} must not be served`);
    assert.doesNotMatch(response.text, /endpoints|createAppServer/);
  }
  const page = await rawRequest(port, { path: '/' });
  assert.equal(page.status, 200);
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
}));

test('REGRESSION: a rebinding Host header and cross-site origins are blocked', () => withServer({}, async ({ port, base, sandbox }) => {
  const rebound = await rawRequest(port, { path: '/api/health', headers: { Host: 'attacker.example' } });
  assert.equal(rebound.status, 403);
  assert.equal(rebound.json.error.code, 'invalid_host');

  const configFile = path.join(sandbox.root, 'config.json');
  const before = fs.readFileSync(configFile, 'utf8');
  const crossSite = await post(base, '/api/config', { name: 'config', settings: {} }, { Origin: 'https://evil.example' });
  assert.equal(crossSite.status, 403);
  assert.equal(crossSite.json.error.code, 'origin_not_allowed');
  assert.equal(fs.readFileSync(configFile, 'utf8'), before);
}));

test('CORS: only allow-listed origins get preflight answers', () => withServer({
  mutateConfig: (config) => { config.cors = { allowedOrigins: ['https://app.example'] }; },
}, async ({ base }) => {
  const allowed = await call(base, '/v1/chat/completions', { method: 'OPTIONS', headers: { Origin: 'https://app.example' } });
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://app.example');
  const denied = await call(base, '/v1/chat/completions', { method: 'OPTIONS', headers: { Origin: 'https://other.example' } });
  assert.equal(denied.status, 403);
}));

test('request bodies over maxBodyBytes are refused with 413', () => withServer({
  mutateConfig: (config) => { config.maxBodyBytes = 1000; },
}, async ({ base }) => {
  const big = [{ role: 'user', content: 'x'.repeat(5000) }];
  const response = await post(base, '/v1/chat/completions', chatBody({ messages: big }));
  assert.equal(response.status, 413);
  assert.equal(response.json.error.code, 'payload_too_large');
  const anthropic = await post(base, '/v1/messages', anthropicBody({ messages: big }));
  assert.equal(anthropic.json.error.type, 'request_too_large');
}));

test('health says which providers accept a pasted session', () => withServer({}, async ({ base }) => {
  const { providers } = (await call(base, '/api/health')).json;
  assert.deepEqual(Object.fromEntries(Object.entries(providers).map(([name, provider]) => [name, provider.acceptsSession])), { copilot: true, googleai: false, metaai: true, echo: false });
}));

test('credentials: write-only API, reflected in provider status, never present in config', () => withServer({}, async ({ base, sandbox }) => {
  const before = await call(base, '/api/health');
  assert.equal(before.json.providers.copilot.state, 'needs_auth');
  assert.deepEqual(before.json.providers.copilot.missingSessionFields, ['token', 'oid', 'tid']);

  const saved = await post(base, '/api/secrets', { scope: 'copilot', values: { token: 'TOP-SECRET', oid: 'o', tid: 't' } });
  assert.equal(saved.status, 200);
  assert.equal(saved.text.includes('TOP-SECRET'), false);

  const after = await call(base, '/api/health');
  assert.notEqual(after.json.providers.copilot.state, 'needs_auth');
  assert.equal(after.text.includes('TOP-SECRET'), false);
  assert.equal((await call(base, '/api/config')).text.includes('TOP-SECRET'), false);
  assert.equal(fs.readFileSync(path.join(sandbox.root, 'configs', 'copilot.json'), 'utf8').includes('TOP-SECRET'), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(sandbox.dataDir, 'secrets.json'), 'utf8')).copilot.token, 'TOP-SECRET');

  assert.equal((await post(base, '/api/secrets', { scope: 'copilot', values: { token: '[configured]' } })).status, 400);
  assert.equal((await post(base, '/api/secrets', { scope: 'copilot', values: { bogus: 'x' } })).status, 400);
}));

test('REGRESSION: the dashboard cannot save the redacted placeholder over a config value', () => withServer({}, async ({ base }) => {
  const config = (await call(base, '/api/config')).json;
  const response = await post(base, '/api/config', { name: 'copilot', settings: { ...config.providers.copilot, apiKey: '[configured]' } });
  assert.equal(response.status, 400);
  assert.match(response.json.error.message, /placeholder/);
}));

test('config edits are validated and applied; invalid ones return 400', () => withServer({}, async ({ base }) => {
  const config = (await call(base, '/api/config')).json;
  const bad = await post(base, '/api/config', { name: 'config', settings: { ...config.global, port: 70000 } });
  assert.equal(bad.status, 400);
  const badLimit = await post(base, '/api/config', { name: 'copilot', settings: { ...config.providers.copilot, limits: { maxConcurrent: -1 } } });
  assert.equal(badLimit.status, 400);
  const good = await post(base, '/api/config', { name: 'config', settings: { ...config.global, unknownModelPolicy: 'strict' } });
  assert.equal(good.status, 200);
  assert.equal((await call(base, '/api/health')).json.unknownModelPolicy, 'strict');
}));

test('default model can only be set to an exact enabled model id', () => withServer({}, async ({ base }) => {
  assert.equal((await post(base, '/api/default-model', { model: 'nope' })).status, 400);
  assert.equal((await post(base, '/api/default-model', { model: 'meta-ai' })).json.defaultModel, 'meta-ai');
}));

test('extension routes require the extension token and reject web origins', () => withServer({}, async ({ base, app }) => {
  const heartbeat = { id: 'ext-1', version: '0.5.0', providers: { copilot: true } };
  assert.equal((await post(base, '/extension/heartbeat', heartbeat)).status, 401);

  const token = (await call(base, '/api/extension-token')).json.token;
  assert.equal(token, app.secrets.get('gateway').extensionToken);
  const headers = { 'x-extension-token': token, Origin: 'chrome-extension://abcdef' };
  assert.equal((await post(base, '/extension/heartbeat', heartbeat, headers)).status, 200);

  const health = (await call(base, '/api/health')).json.extension;
  assert.equal(health.connected, true);
  assert.equal(health.extensions[0].id, 'ext-1');
  assert.equal(health.extensions[0].version, '0.5.0');

  assert.equal((await post(base, '/extension/heartbeat', heartbeat, { ...headers, Origin: 'https://evil.example' })).status, 403);
  assert.equal((await post(base, '/extension/heartbeat', heartbeat, { 'x-extension-token': 'wrong' })).status, 401);
  assert.equal((await post(base, '/extension/heartbeat', {}, headers)).status, 400);
  assert.equal((await call(base, '/extension/poll', { headers })).status, 404, 'the old command queue is gone');
}));

test('the extension tracker is bounded and reports capture outcomes, including failures', () => withServer({}, async ({ base }) => {
  const token = (await call(base, '/api/extension-token')).json.token;
  const headers = { 'x-extension-token': token };
  for (let index = 0; index < 15; index += 1) await post(base, '/extension/heartbeat', { id: `ext-${index}` }, headers);
  assert.equal((await call(base, '/api/health')).json.extension.extensions.length, 10);

  const bad = await post(base, '/extension/session', { provider: 'metaai', url: 'wss://nope', frames: [] }, headers);
  assert.equal(bad.status, 400);
  const failed = (await call(base, '/api/health')).json.extension.captures.metaai;
  assert.equal(failed.ok, false);
  assert.match(failed.detail, /gateway WebSocket URL|must start with/);

  const capture = buildMetaCapture();
  const good = await post(base, '/extension/session', { provider: 'metaai', url: capture.url, frames: capture.frames }, headers);
  assert.equal(good.status, 200);
  assert.equal(good.json.status.loggedIn, true);
  assert.equal(good.text.includes(capture.token), false);
  const after = (await call(base, '/api/health')).json;
  assert.equal(after.extension.captures.metaai.ok, true);
  assert.equal(after.providers.metaai.missingSessionFields, undefined);
  assert.equal(JSON.stringify(after).includes(capture.token), false);
}));
