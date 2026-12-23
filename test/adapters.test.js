import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAdapters } from '../src/adapters/index.js';
import { EchoAdapter } from '../src/adapters/echoAdapter.js';
import { GoogleAdapter } from '../src/adapters/googleaiAdapter.js';
import { ProviderError } from '../src/errors.js';
import { assertAdapterShape, completionRequest } from './contract.js';

test('every registered adapter satisfies the adapter contract', () => {
  for (const adapter of Object.values(createAdapters())) assertAdapterShape(adapter, { models: [{ id: 'm' }] });
});

test('stub transports fail honestly with an actionable error, never a made-up answer', async () => {
  const adapters = createAdapters();
  await assert.rejects(adapters.copilot.complete(completionRequest('hi')), (error) => error.code === 'provider_auth_required' && /extension/.test(error.action));
  await assert.rejects(adapters.metaai.complete(completionRequest('hi')), (error) => error.code === 'provider_auth_required' && typeof error.action === 'string');
  await assert.rejects(new GoogleAdapter({ playwrightInstalled: false }).complete(completionRequest('hi')), (error) => error.code === 'provider_unavailable' && /playwright/i.test(error.action));
});

test('echo: streams through onText, returns the full text, honours the contract', async () => {
  const adapter = new EchoAdapter();
  const pieces = [];
  const result = await adapter.complete(completionRequest('hello there'), { onText: (piece) => pieces.push(piece) });
  assert.equal(result.text, 'Echo: hello there');
  assert.equal(pieces.join(''), result.text);
  assert.ok(pieces.length > 1, 'native streaming adapters call onText repeatedly');
});

test('echo: acknowledges non-final parts and answers the final one', async () => {
  const adapter = new EchoAdapter();
  const ack = await adapter.complete(completionRequest('x', { part: { index: 0, total: 3, isFinal: false } }));
  assert.equal(ack.text, 'RECEIVED 1/3');
  const final = await adapter.complete(completionRequest('x', { part: { index: 2, total: 3, isFinal: true } }));
  assert.match(final.text, /^Echo/);
});

test('echo: /error throws a ProviderError with the requested code and mapped status', async () => {
  const error = await new EchoAdapter().complete(completionRequest('/error usage_limit_reached try later')).catch((caught) => caught);
  assert.ok(error instanceof ProviderError);
  assert.equal(error.status, 429);
  assert.equal(error.message, 'try later');
  assert.equal(error.retryAfterSec, 5);
});

test('echo: /tool, /reasoning, /empty and tool-result continuation', async () => {
  const adapter = new EchoAdapter();
  assert.match((await adapter.complete(completionRequest('/tool lookup {"q":1}'))).text, /<tool_call>\{"name":"lookup","arguments":\{"q":1\}\}<\/tool_call>/);
  const reasoning = [];
  await adapter.complete(completionRequest('/reasoning step one'), { onReasoning: (piece) => reasoning.push(piece) });
  assert.equal(reasoning.join(''), 'step one');
  assert.equal((await adapter.complete(completionRequest('/empty'))).text, '');
  const continuation = completionRequest('x', { canonical: { messages: [{ role: 'user', text: 'q' }, { role: 'tool', text: '42' }], tools: [] } });
  assert.equal((await adapter.complete(continuation)).text, 'Tool result received: 42');
});

test('echo: a slow stream stops when the signal aborts', async () => {
  const controller = new AbortController();
  const pieces = [];
  const running = new EchoAdapter().complete(completionRequest('/slow'), { onText: (piece) => pieces.push(piece) }, controller.signal);
  await new Promise((resolve) => setTimeout(resolve, 60));
  controller.abort();
  await assert.rejects(running);
  assert.ok(pieces.length < 5, 'should not have streamed everything');
});
