import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createToolCallParser, renderPrompt, estimateTokens, OPEN_TAG, CLOSE_TAG } from '../src/protocol/tools.js';

const run = (chunks, options = { toolNames: ['lookup', 'Read'] }) => {
  const parser = createToolCallParser(options);
  return [...chunks.flatMap((chunk) => parser.push(chunk)), ...parser.end()];
};
const textOf = (events) => events.filter((event) => event.type === 'text').map((event) => event.text).join('');
const callsOf = (events) => events.filter((event) => event.type === 'tool_call');

test('plain text passes through unchanged', () => {
  assert.equal(textOf(run(['Hello ', 'world'])), 'Hello world');
});

test('a call is extracted even when the tags are split across chunks', () => {
  const events = run(['Sure. <tool_', 'call>{"name":"lookup","argu', 'ments":{"q":"x"}}</tool', '_call>']);
  assert.equal(textOf(events), 'Sure. ');
  assert.deepEqual(callsOf(events), [{ type: 'tool_call', name: 'lookup', arguments: { q: 'x' } }]);
});

test('text that merely starts like an opener is not lost', () => {
  assert.equal(textOf(run(['a < b and <tool', 'box is fine'])), 'a < b and <toolbox is fine');
});

test('code-fence spelling is accepted', () => {
  const events = run(['```tool_call\n{"name":"lookup","arguments":{}}\n```']);
  assert.equal(callsOf(events).length, 1);
});

test('tool names match case-insensitively and are restored to the declared spelling', () => {
  assert.equal(callsOf(run([`${OPEN_TAG}{"name":"read","arguments":{}}${CLOSE_TAG}`]))[0].name, 'Read');
});

test('alternative argument keys, stringified arguments, trailing commas and arrays are tolerated', () => {
  assert.deepEqual(callsOf(run([`${OPEN_TAG}{"tool":"lookup","parameters":{"a":1,}}${CLOSE_TAG}`]))[0].arguments, { a: 1 });
  assert.deepEqual(callsOf(run([`${OPEN_TAG}{"name":"lookup","arguments":"{\\"a\\":2}"}${CLOSE_TAG}`]))[0].arguments, { a: 2 });
  assert.equal(callsOf(run([`${OPEN_TAG}[{"name":"lookup"},{"name":"Read"}]${CLOSE_TAG}`])).length, 2);
});

test('unknown tools and unparseable blocks are shown as text, never silently dropped', () => {
  const unknown = run([`${OPEN_TAG}{"name":"rm","arguments":{}}${CLOSE_TAG}`]);
  assert.equal(callsOf(unknown).length, 0);
  assert.match(textOf(unknown), /rm/);
  assert.match(textOf(run([`${OPEN_TAG}{broken${CLOSE_TAG}`])), /broken/);
});

test('prose after a call is discarded: the model must stop and wait for the result', () => {
  const events = run([`${OPEN_TAG}{"name":"lookup","arguments":{}}${CLOSE_TAG} The result was 42.`]);
  assert.equal(callsOf(events).length, 1);
  assert.equal(textOf(events), '');
});

test('a call whose closing tag never arrives is accepted if its JSON is complete', () => {
  assert.equal(callsOf(run([`${OPEN_TAG}{"name":"lookup","arguments":{"q":1}}`])).length, 1);
});

test('maxCalls caps how many calls are emitted', () => {
  const events = run([`${OPEN_TAG}[{"name":"lookup"},{"name":"Read"}]${CLOSE_TAG}`], { toolNames: ['lookup', 'Read'], maxCalls: 1 });
  assert.equal(callsOf(events).length, 1);
});

const user = (text) => ({ role: 'user', text });
const longTools = Array.from({ length: 40 }, (_, index) => ({
  name: `tool_${index}`,
  description: 'Does something quite involved. '.repeat(20),
  parameters: { type: 'object', required: ['a'], properties: { a: { type: 'string', description: 'x'.repeat(300) }, b: { type: 'number' } } },
}));

test('renderPrompt includes tools, protocol, system text and the conversation', () => {
  const { prompt } = renderPrompt({
    system: 'You are terse.',
    instructions: 'OWNER RULES',
    messages: [user('hi'), { role: 'assistant', text: '', toolCalls: [{ id: 'c1', name: 'lookup', arguments: { q: 1 } }] }, { role: 'tool', toolCallId: 'c1', name: 'lookup', text: 'found it' }],
    tools: [{ name: 'lookup', description: 'Find things.', parameters: { type: 'object', properties: { q: { type: 'number' } } } }],
  });
  for (const expected of ['OWNER RULES', 'lookup(q?: number)', 'You are terse.', 'User: hi', 'Assistant called lookup [id c1]', 'Tool result from lookup [id c1]: found it']) {
    assert.ok(prompt.includes(expected), `missing: ${expected}`);
  }
});

test('no call format is injected for any call style; only the user\'s own command text is sent', () => {
  const request = { messages: [user('hi')], tools: [{ name: 'lookup' }] };
  for (const callStyle of [undefined, 'tags', 'fenced_json', 'json_action']) {
    assert.doesNotMatch(renderPrompt({ ...request, callStyle }).prompt, /json|<tool_call>|code block|To call a tool/i);
  }
  assert.match(renderPrompt({ ...request, callStyle: 'json_action', callInstructions: 'MY FORMAT' }).prompt, /MY FORMAT/);
});

test('without tools no tool protocol is injected; tool_choice none forbids calls', () => {
  assert.doesNotMatch(renderPrompt({ messages: [user('hi')] }).prompt, /tool_call/);
  const forbidden = renderPrompt({ messages: [user('hi')], tools: [{ name: 'a' }], toolChoice: 'none' }).prompt;
  assert.match(forbidden, /Do not call any tools/);
  assert.doesNotMatch(forbidden, /TOOLS AVAILABLE/);
});

test('tool_choice required and a named tool add a must-call line; json mode adds its constraint', () => {
  const tools = [{ name: 'lookup' }];
  assert.match(renderPrompt({ messages: [user('x')], tools, toolChoice: 'required' }).prompt, /MUST call at least one tool/);
  assert.match(renderPrompt({ messages: [user('x')], tools, toolChoice: { name: 'lookup' } }).prompt, /MUST call the tool "lookup"/);
  assert.match(renderPrompt({ messages: [user('x')], responseFormat: 'json' }).prompt, /single valid JSON value/);
});

test('the rendered prompt never exceeds the budget, however much the client sends', () => {
  const messages = Array.from({ length: 60 }, (_, index) => (index % 2 ? { role: 'assistant', text: 'answer '.repeat(400) } : user(`question ${index} `.repeat(300))));
  for (const budget of [2000, 5000, 20000]) {
    const { prompt, stats } = renderPrompt({ system: 'S'.repeat(9000), messages, tools: longTools, budget });
    assert.ok(prompt.length <= budget, `budget ${budget}, got ${prompt.length}`);
    assert.ok(stats.omittedMessages > 0 || stats.toolDetailLevel > 0);
  }
});

test('when messages are dropped to fit, the first request and the newest message are kept and a marker says so', () => {
  const messages = [user('THE ORIGINAL TASK'), ...Array.from({ length: 40 }, (_, index) => user(`filler ${index} `.repeat(100))), user('THE LATEST QUESTION')];
  const { prompt } = renderPrompt({ messages, budget: 6000 });
  assert.match(prompt, /THE ORIGINAL TASK/);
  assert.match(prompt, /THE LATEST QUESTION/);
  assert.match(prompt, /\[\d+ earlier messages? omitted/);
});

test('tool detail degrades gracefully: richest form that fits, then names only', () => {
  const rich = renderPrompt({ messages: [user('x')], tools: longTools.slice(0, 2), budget: 20000 });
  const squeezed = renderPrompt({ messages: [user('x')], tools: longTools, budget: 2500 });
  assert.equal(rich.stats.toolDetailLevel, 0);
  assert.ok(squeezed.stats.toolDetailLevel > 0);
});

test('with no budget nothing is truncated', () => {
  const huge = 'z'.repeat(100000);
  assert.ok(renderPrompt({ messages: [user(huge)] }).prompt.includes(huge));
});

test('renderPrompt rejects an empty conversation; estimateTokens is chars over four', () => {
  assert.throws(() => renderPrompt({ messages: [] }), /must not be empty/);
  assert.equal(estimateTokens(401), 101);
});
