import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, call, fakeAdapter } from './helpers.js';
import { DEFAULT_TEST_PROMPT } from '../src/core/providerTest.js';
import { startMockChathub, fakeJwt } from './mocks/chathub.js';

const post = (base, route, body) => call(base, route, { method: 'POST', body: body ?? {} });

async function withServer(options, run) {
  const server = await startServer(options);
  try { await run(server); } finally { await server.stop(); }
}

test('testing a working provider reports ok, latency, the reply and the model used', () => withServer({ enableEcho: true }, async ({ base }) => {
  const result = (await post(base, '/api/providers/echo/test')).json;
  assert.equal(result.ok, true);
  assert.equal(result.provider, 'echo');
  assert.equal(result.model, 'echo');
  assert.equal(result.reply, `Echo: ${DEFAULT_TEST_PROMPT}`);
  assert.ok(Number.isInteger(result.latencyMs) && result.latencyMs >= 0);
  assert.ok(result.outputTokens > 0);
}));

test('a custom prompt and a specific model can be tested', () => withServer({ enableEcho: true }, async ({ base }) => {
  const result = (await post(base, '/api/providers/echo/test', { prompt: 'ping 123', model: 'echo' })).json;
  assert.equal(result.reply, 'Echo: ping 123');
}));

test('a reasoning-capable provider reports how much reasoning came back', () => withServer({ enableEcho: true }, async ({ base }) => {
  const result = (await post(base, '/api/providers/echo/test', { prompt: '/reasoning thinking about it' })).json;
  assert.equal(result.ok, true);
  assert.equal(result.reasoningChars, 'thinking about it'.length);
}));

test('a provider that cannot work says why, with the action to fix it', () => withServer({}, async ({ base }) => {
  const result = (await post(base, '/api/providers/copilot/test')).json;
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'provider_auth_required');
  assert.equal(result.error.status, 503);
  assert.match(result.error.action, /Capture a fresh session|extension/);
}));

test('disabled providers are skipped, unknown ones are 404', () => withServer({}, async ({ base }) => {
  const skipped = (await post(base, '/api/providers/echo/test')).json;
  assert.deepEqual([skipped.ok, skipped.skipped, skipped.error.code], [false, true, 'provider_disabled']);
  assert.equal((await post(base, '/api/providers/nonexistent/test')).status, 404);
}));

test('a provider that never answers is reported as a timeout, and the call is aborted', () => {
  let sawAbort = false;
  const hang = async (request, hooks, signal) => new Promise((resolve, reject) => signal.addEventListener('abort', () => { sawAbort = true; reject(signal.reason); }));
  const adapters = { copilot: fakeAdapter(hang), googleai: fakeAdapter(hang), metaai: fakeAdapter(hang), echo: fakeAdapter(hang) };
  return withServer({ adapters }, async ({ base }) => {
    const result = (await post(base, '/api/providers/copilot/test', { timeoutMs: 1000 })).json;
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'timeout');
    assert.match(result.error.message, /1 seconds/);
    assert.equal(sawAbort, true);
  });
});

test('test-all runs every enabled provider and reports each separately', () => withServer({ enableEcho: true }, async ({ base }) => {
  const { results } = (await post(base, '/api/test-all', { prompt: 'hello all' })).json;
  const byProvider = Object.fromEntries(results.map((result) => [result.provider, result]));
  assert.deepEqual(Object.keys(byProvider).sort(), ['copilot', 'echo', 'googleai', 'metaai']);
  assert.equal(byProvider.echo.ok, true);
  assert.equal(byProvider.echo.reply, 'Echo: hello all');
  assert.equal(byProvider.copilot.error.code, 'provider_auth_required');
  assert.equal(byProvider.googleai.error.code, 'provider_unavailable');
  assert.equal(byProvider.metaai.error.code, 'provider_auth_required');
}));

test('test-all leaves disabled providers out', () => withServer({}, async ({ base }) => {
  const { results } = (await post(base, '/api/test-all')).json;
  assert.equal(results.some((result) => result.provider === 'echo'), false);
}));

test('test traffic is recorded in activity as dashboard-test, and the endpoints need the gateway key', () => withServer({ enableEcho: true }, async ({ base, app }) => {
  await post(base, '/api/providers/echo/test');
  assert.equal((await call(base, '/api/activity')).json.entries[0].origin, 'dashboard-test');
  app.secrets.merge('gateway', { apiKey: 'k' });
  assert.equal((await post(base, '/api/providers/echo/test')).status, 401);
  assert.equal((await post(base, '/api/test-all')).status, 401);
}));

test('a real Copilot round trip through the test endpoint, and a rejected token shows the fix', async () => {
  const mock = await startMockChathub({ text: 'Hi|, I|\'m Copilot' });
  const token = fakeJwt({ oid: 'o', tid: 't', exp: Math.floor(Date.now() / 1000) + 3600 });
  await withServer({}, async ({ base }) => {
    const current = (await call(base, '/api/config')).json.providers.copilot;
    await post(base, '/api/config', { name: 'copilot', settings: { ...current, chathubBaseUrl: mock.url } });
    await post(base, '/api/providers/copilot/session', { token });
    const ok = (await post(base, '/api/providers/copilot/test')).json;
    assert.deepEqual([ok.ok, ok.reply, ok.model], [true, "Hi, I'm Copilot", 'copilot']);
    assert.match(mock.lastArguments.message.text, new RegExp(DEFAULT_TEST_PROMPT.slice(0, 30)));

    await mock.stop();
    const rejecting = await startMockChathub({ rejectStatus: 401, rejectBody: 'expired' });
    await post(base, '/api/config', { name: 'copilot', settings: { ...current, chathubBaseUrl: rejecting.url } });
    const failed = (await post(base, '/api/providers/copilot/test')).json;
    assert.equal(failed.ok, false);
    assert.equal(failed.error.code, 'session_expired');
    assert.match(failed.error.action, /Capture a fresh session/);
    assert.equal(JSON.stringify(failed).includes(token), false);
    await rejecting.stop();
  });
});
