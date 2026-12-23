import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { startServer } from './helpers.js';

// The real vendor SDKs against the real gateway, with the built-in echo provider as the transport.
let server;
let openai;
let anthropic;

before(async () => {
  server = await startServer({ enableEcho: true, mutateConfig: (config) => { config.defaultModel = 'echo'; } });
  server.app.secrets.merge('gateway', { apiKey: 'test-gateway-key' });
  openai = new OpenAI({ baseURL: `${server.base}/v1`, apiKey: 'test-gateway-key', maxRetries: 0 });
  anthropic = new Anthropic({ baseURL: server.base, apiKey: 'test-gateway-key', maxRetries: 0 });
});

after(async () => { await server.stop(); });

const lookupTool = { type: 'function', function: { name: 'lookup', description: 'Find things', parameters: { type: 'object', properties: { q: { type: 'number' } } } } };

test('OpenAI SDK: models list and retrieve', async () => {
  const list = await openai.models.list();
  assert.ok(list.data.some((model) => model.id === 'echo'));
  assert.equal((await openai.models.retrieve('echo')).id, 'echo');
});

test('OpenAI SDK: chat completion with usage; unknown model names fall back to the default', async () => {
  const completion = await openai.chat.completions.create({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(completion.model, 'echo');
  assert.equal(completion.choices[0].message.content, 'Echo: hi');
  assert.equal(completion.choices[0].finish_reason, 'stop');
  assert.ok(completion.usage.prompt_tokens > 0 && completion.usage.completion_tokens > 0);
});

test('OpenAI SDK: streaming yields the same text and a final usage chunk', async () => {
  const stream = await openai.chat.completions.create({ model: 'echo', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'streaming works' }] });
  let text = '';
  let usage = null;
  let finish = null;
  let chunks = 0;
  for await (const chunk of stream) {
    chunks += 1;
    text += chunk.choices[0]?.delta?.content ?? '';
    finish = chunk.choices[0]?.finish_reason ?? finish;
    usage = chunk.usage ?? usage;
  }
  assert.equal(text, 'Echo: streaming works');
  assert.equal(finish, 'stop');
  assert.ok(usage.total_tokens > 0);
  assert.ok(chunks > 4, 'expected several chunks');
});

test('OpenAI SDK: tool call, then tool result continuation', async () => {
  const first = await openai.chat.completions.create({ model: 'echo', tools: [lookupTool], messages: [{ role: 'user', content: '/tool lookup {"q":7}' }] });
  const call = first.choices[0].message.tool_calls[0];
  assert.equal(first.choices[0].finish_reason, 'tool_calls');
  assert.equal(call.function.name, 'lookup');
  assert.deepEqual(JSON.parse(call.function.arguments), { q: 7 });

  const second = await openai.chat.completions.create({
    model: 'echo',
    tools: [lookupTool],
    messages: [
      { role: 'user', content: '/tool lookup {"q":7}' },
      first.choices[0].message,
      { role: 'tool', tool_call_id: call.id, content: 'forty-two' },
    ],
  });
  assert.equal(second.choices[0].message.content, 'Tool result received: forty-two');
});

test('OpenAI SDK: reasoning text arrives as reasoning_content', async () => {
  const completion = await openai.chat.completions.create({ model: 'echo', messages: [{ role: 'user', content: '/reasoning weighing options' }] });
  assert.equal(completion.choices[0].message.reasoning_content, 'weighing options');
  assert.equal(completion.choices[0].message.content, 'Done thinking.');
});

test('OpenAI SDK: provider errors become typed SDK errors with status and code', async () => {
  await assert.rejects(
    openai.chat.completions.create({ model: 'echo', messages: [{ role: 'user', content: '/error usage_limit_reached daily limit hit' }] }),
    (error) => error instanceof OpenAI.RateLimitError && error.status === 429 && error.code === 'usage_limit_reached' && /daily limit hit/.test(error.message),
  );
  await assert.rejects(
    openai.chat.completions.create({ model: 'echo', messages: [{ role: 'user', content: '/empty' }] }),
    (error) => error.status === 502 && error.code === 'empty_answer',
  );
});

test('OpenAI SDK: a wrong gateway key is a 401 AuthenticationError', async () => {
  const wrong = new OpenAI({ baseURL: `${server.base}/v1`, apiKey: 'nope', maxRetries: 0 });
  await assert.rejects(wrong.models.list(), (error) => error instanceof OpenAI.AuthenticationError);
});

test('Anthropic SDK: message with usage and stop reason; unknown claude model falls back', async () => {
  const message = await anthropic.messages.create({ model: 'claude-sonnet-4-20250514', max_tokens: 100, messages: [{ role: 'user', content: 'hello' }] });
  assert.equal(message.model, 'echo');
  assert.deepEqual(message.content, [{ type: 'text', text: 'Echo: hello' }]);
  assert.equal(message.stop_reason, 'end_turn');
  assert.ok(message.usage.input_tokens > 0 && message.usage.output_tokens > 0);
});

test('Anthropic SDK: streaming assembles into the same message', async () => {
  const stream = anthropic.messages.stream({ model: 'echo', max_tokens: 100, messages: [{ role: 'user', content: 'stream me' }] });
  const deltas = [];
  stream.on('text', (delta) => deltas.push(delta));
  const final = await stream.finalMessage();
  assert.equal(deltas.join(''), 'Echo: stream me');
  assert.equal(final.content[0].text, 'Echo: stream me');
  assert.equal(final.stop_reason, 'end_turn');
  assert.ok(deltas.length > 2);
});

test('Anthropic SDK: tool_use block with parsed input, streaming and not', async () => {
  const tools = [{ name: 'lookup', description: 'Find things', input_schema: { type: 'object', properties: { q: { type: 'number' } } } }];
  const message = await anthropic.messages.create({ model: 'echo', max_tokens: 100, tools, messages: [{ role: 'user', content: '/tool lookup {"q":3}' }] });
  assert.equal(message.stop_reason, 'tool_use');
  const block = message.content.find((item) => item.type === 'tool_use');
  assert.deepEqual([block.name, block.input], ['lookup', { q: 3 }]);

  const streamed = await anthropic.messages.stream({ model: 'echo', max_tokens: 100, tools, messages: [{ role: 'user', content: '/tool lookup {"q":4}' }] }).finalMessage();
  assert.deepEqual(streamed.content.find((item) => item.type === 'tool_use').input, { q: 4 });

  const followUp = await anthropic.messages.create({
    model: 'echo', max_tokens: 100, tools,
    messages: [
      { role: 'user', content: '/tool lookup {"q":3}' },
      { role: 'assistant', content: message.content },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: block.id, content: 'done' }] },
    ],
  });
  assert.equal(followUp.content[0].text, 'Tool result received: done');
});

test('Anthropic SDK: extended thinking arrives as a thinking block before the text', async () => {
  const message = await anthropic.messages.create({ model: 'echo', max_tokens: 2000, thinking: { type: 'enabled', budget_tokens: 1024 }, messages: [{ role: 'user', content: '/reasoning checking facts' }] });
  assert.deepEqual(message.content.map((block) => block.type), ['thinking', 'text']);
  assert.equal(message.content[0].thinking, 'checking facts');

  const streamed = await anthropic.messages.stream({ model: 'echo', max_tokens: 2000, thinking: { type: 'enabled', budget_tokens: 1024 }, messages: [{ role: 'user', content: '/reasoning streamed thought' }] }).finalMessage();
  assert.equal(streamed.content[0].thinking, 'streamed thought');
});

test('Anthropic SDK: count_tokens, models list and retrieve', async () => {
  const counted = await anthropic.messages.countTokens({ model: 'echo', messages: [{ role: 'user', content: 'count these words please' }] });
  assert.ok(counted.input_tokens > 0);
  const models = await anthropic.models.list();
  assert.ok(models.data.some((model) => model.id === 'echo'));
  assert.equal((await anthropic.models.retrieve('echo')).id, 'echo');
});

test('Anthropic SDK: errors are typed with the Anthropic error body', async () => {
  await assert.rejects(
    anthropic.messages.create({ model: 'echo', max_tokens: 10, messages: [{ role: 'user', content: '/error usage_limit_reached' }] }),
    (error) => error instanceof Anthropic.RateLimitError && error.status === 429 && error.error.error.type === 'rate_limit_error',
  );
  const wrong = new Anthropic({ baseURL: server.base, apiKey: 'nope', maxRetries: 0 });
  await assert.rejects(wrong.messages.create({ model: 'echo', max_tokens: 10, messages: [{ role: 'user', content: 'x' }] }), (error) => error instanceof Anthropic.AuthenticationError);
});

test('aborting a slow streamed request from the SDK stops the provider work and is logged as aborted', async () => {
  const controller = new AbortController();
  const stream = await openai.chat.completions.create({ model: 'echo', stream: true, messages: [{ role: 'user', content: '/slow' }] }, { signal: controller.signal });
  let received = 0;
  // The OpenAI SDK ends the iteration quietly on abort instead of throwing.
  for await (const chunk of stream) {
    received += 1;
    if (received === 2) controller.abort();
  }
  assert.ok(received < 8, `stream should have stopped early, got ${received} chunks`);

  let entry;
  for (let attempt = 0; attempt < 50 && !entry; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    entry = server.app.activity.recent().find((item) => item.status === 'aborted');
  }
  assert.ok(entry, 'the gateway should log the request as aborted');

  const follow = await openai.chat.completions.create({ model: 'echo', messages: [{ role: 'user', content: 'still alive' }] });
  assert.equal(follow.choices[0].message.content, 'Echo: still alive');
});
