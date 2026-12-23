import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeOpenAI, decodeAnthropic } from '../src/protocol/codecs.js';

test('requests without messages are rejected with 400 and the parameter name', () => {
  assert.throws(() => decodeOpenAI({}), (error) => error.status === 400 && error.param === 'messages');
  assert.throws(() => decodeAnthropic({ messages: [] }), (error) => error.status === 400);
  assert.throws(() => decodeOpenAI({ messages: [{ role: 'system', content: 'only system' }] }), /non-system/);
  assert.throws(() => decodeOpenAI('nope'), /JSON object/);
});

test('OpenAI: system and developer messages become the system prompt; text parts and images are handled', () => {
  const request = decodeOpenAI({
    model: 'x', stream: true, stream_options: { include_usage: true }, reasoning_effort: 'low',
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: 'be brief' },
      { role: 'developer', content: 'no jargon' },
      { role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'image_url', image_url: { url: 'data:...' } }, { type: 'text', text: 'b' }] },
    ],
  });
  assert.equal(request.system, 'be brief\n\nno jargon');
  assert.match(request.messages[0].text, /^a\n\[image omitted.*\]\nb$/);
  assert.deepEqual([request.stream, request.includeUsage, request.reasoning, request.responseFormat], [true, true, true, 'json']);
});

test('OpenAI: tool calls and tool results round-trip with names resolved from the call', () => {
  const request = decodeOpenAI({
    messages: [
      { role: 'user', content: 'weather?' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{"city":"Paris"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: '18C' },
    ],
    tools: [{ type: 'function', function: { name: 'weather', description: 'd', parameters: { type: 'object' } } }, { type: 'retrieval' }],
    tool_choice: { type: 'function', function: { name: 'weather' } },
  });
  assert.deepEqual(request.messages[1].toolCalls, [{ id: 'call_1', name: 'weather', arguments: { city: 'Paris' } }]);
  assert.deepEqual(request.messages[2], { role: 'tool', toolCallId: 'call_1', name: 'weather', text: '18C', isError: false });
  assert.deepEqual(request.tools.map((tool) => tool.name), ['weather']);
  assert.deepEqual(request.toolChoice, { name: 'weather' });
});

test('OpenAI: malformed tool arguments become an empty object instead of failing the request', () => {
  const request = decodeOpenAI({ messages: [{ role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'f', arguments: '{oops' } }] }, { role: 'user', content: 'go' }] });
  assert.deepEqual(request.messages[0].toolCalls[0].arguments, {});
});

test('Anthropic: system blocks, tool_use, tool_result (with error flag) and tool_choice', () => {
  const request = decodeAnthropic({
    model: 'claude-sonnet-4',
    system: [{ type: 'text', text: 'be nice' }, { type: 'text', text: 'be short' }],
    thinking: { type: 'enabled', budget_tokens: 1000 },
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: [{ type: 'text', text: 'checking' }, { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 1 } }] },
      { role: 'user', content: [{ type: 'text', text: 'and then?' }, { type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'failed' }], is_error: true }] },
    ],
    tools: [{ name: 'lookup', description: 'd', input_schema: { type: 'object' } }],
    tool_choice: { type: 'any' },
  });
  assert.equal(request.system, 'be nice\nbe short');
  assert.equal(request.reasoning, true);
  assert.equal(request.toolChoice, 'required');
  assert.deepEqual(request.messages.map((message) => message.role), ['user', 'assistant', 'tool', 'user']);
  assert.deepEqual(request.messages[2], { role: 'tool', toolCallId: 'toolu_1', name: 'lookup', text: 'failed', isError: true });
  assert.equal(request.messages[1].toolCalls[0].arguments.q, 1);
});

test('Anthropic tool_choice variants map to canonical values', () => {
  const base = { messages: [{ role: 'user', content: 'x' }] };
  assert.equal(decodeAnthropic({ ...base, tool_choice: { type: 'none' } }).toolChoice, 'none');
  assert.deepEqual(decodeAnthropic({ ...base, tool_choice: { type: 'tool', name: 'f' } }).toolChoice, { name: 'f' });
  assert.equal(decodeAnthropic({ ...base, tool_choice: { type: 'auto' } }).toolChoice, 'auto');
});
