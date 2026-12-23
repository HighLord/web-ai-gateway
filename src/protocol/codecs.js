import { randomUUID } from 'node:crypto';
import { RequestError } from '../errors.js';

/**
 * Canonical request (what the rest of the gateway understands):
 * {
 *   model, stream, system, reasoning, includeUsage, responseFormat,
 *   messages: [ { role: 'user', text }
 *             | { role: 'assistant', text, toolCalls: [{ id, name, arguments }] }
 *             | { role: 'tool', toolCallId, name, text, isError } ],
 *   tools: [{ name, description, parameters }],
 *   toolChoice: 'auto' | 'none' | 'required' | { name }
 * }
 */

const IMAGE_PLACEHOLDER = '[image omitted: this gateway cannot pass images to the provider]';

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function newCallId() {
  return `call_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
}

function requireMessages(body) {
  if (!isPlainObject(body)) throw new RequestError('Request body must be a JSON object');
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new RequestError('messages must be a non-empty array', { param: 'messages' });
  }
}

function parseArguments(raw) {
  if (isPlainObject(raw)) return raw;
  if (typeof raw !== 'string' || raw.trim() === '') return {};
  try {
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Joins the text parts of a content value; images become a visible placeholder. */
function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part?.type === 'text' || part?.type === 'input_text' || part?.type === 'output_text') return part.text ?? '';
      if (part?.type === 'image_url' || part?.type === 'image' || part?.type === 'input_image') return IMAGE_PLACEHOLDER;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function rememberCallNames(message, namesById) {
  for (const call of message.toolCalls ?? []) namesById.set(call.id, call.name);
}

// ---------------------------------------------------------------------------
// OpenAI chat completions
// ---------------------------------------------------------------------------

function decodeOpenAIToolChoice(choice) {
  if (choice === 'none' || choice === 'required') return choice;
  if (isPlainObject(choice) && choice.function?.name) return { name: choice.function.name };
  return 'auto';
}

export function decodeOpenAI(body) {
  requireMessages(body);
  const systemParts = [];
  const messages = [];
  const namesById = new Map();

  for (const raw of body.messages) {
    const text = textOf(raw.content);
    if (raw.role === 'system' || raw.role === 'developer') {
      if (text) systemParts.push(text);
    } else if (raw.role === 'tool') {
      messages.push({ role: 'tool', toolCallId: raw.tool_call_id ?? '', name: namesById.get(raw.tool_call_id) ?? raw.name ?? '', text, isError: false });
    } else if (raw.role === 'assistant') {
      const toolCalls = (raw.tool_calls ?? []).filter((call) => call?.function?.name).map((call) => ({
        id: call.id || newCallId(),
        name: call.function.name,
        arguments: parseArguments(call.function.arguments),
      }));
      const message = { role: 'assistant', text, toolCalls };
      rememberCallNames(message, namesById);
      if (text || toolCalls.length) messages.push(message);
    } else {
      messages.push({ role: 'user', text });
    }
  }
  if (messages.length === 0) throw new RequestError('messages must contain at least one non-system message', { param: 'messages' });

  return {
    model: body.model,
    stream: body.stream === true,
    includeUsage: body.stream_options?.include_usage === true,
    reasoning: body.reasoning_effort !== undefined || isPlainObject(body.reasoning),
    responseFormat: ['json_object', 'json_schema'].includes(body.response_format?.type) ? 'json' : null,
    system: systemParts.join('\n\n'),
    messages,
    tools: (body.tools ?? []).filter((tool) => tool?.type === 'function' && tool.function?.name).map((tool) => ({
      name: tool.function.name,
      description: tool.function.description ?? '',
      parameters: tool.function.parameters ?? {},
    })),
    toolChoice: decodeOpenAIToolChoice(body.tool_choice),
  };
}

// ---------------------------------------------------------------------------
// Anthropic messages
// ---------------------------------------------------------------------------

function decodeAnthropicToolChoice(choice) {
  if (!isPlainObject(choice)) return 'auto';
  if (choice.type === 'none') return 'none';
  if (choice.type === 'any') return 'required';
  if (choice.type === 'tool' && choice.name) return { name: choice.name };
  return 'auto';
}

export function decodeAnthropic(body) {
  requireMessages(body);
  const messages = [];
  const namesById = new Map();

  for (const raw of body.messages) {
    const blocks = Array.isArray(raw.content) ? raw.content : [{ type: 'text', text: textOf(raw.content) }];
    let text = '';
    const toolCalls = [];
    const results = [];
    for (const block of blocks) {
      if (block.type === 'text') text += (text ? '\n' : '') + (block.text ?? '');
      else if (block.type === 'image') text += (text ? '\n' : '') + IMAGE_PLACEHOLDER;
      else if (block.type === 'tool_use') toolCalls.push({ id: block.id || newCallId(), name: block.name, arguments: parseArguments(block.input) });
      else if (block.type === 'tool_result') {
        results.push({ role: 'tool', toolCallId: block.tool_use_id ?? '', name: '', text: textOf(block.content), isError: block.is_error === true });
      }
    }
    // Tool results precede any text in the same turn, matching the order the model produced the calls.
    for (const result of results) messages.push({ ...result, name: namesById.get(result.toolCallId) ?? '' });
    if (raw.role === 'assistant') {
      const message = { role: 'assistant', text, toolCalls };
      rememberCallNames(message, namesById);
      if (text || toolCalls.length) messages.push(message);
    } else if (text) {
      messages.push({ role: 'user', text });
    }
  }
  if (messages.length === 0) throw new RequestError('messages must contain at least one message with content', { param: 'messages' });

  return {
    model: body.model,
    stream: body.stream === true,
    includeUsage: true,
    maxTokens: body.max_tokens,
    reasoning: body.thinking?.type === 'enabled',
    responseFormat: null,
    system: textOf(body.system),
    messages,
    tools: (body.tools ?? []).filter((tool) => tool?.name).map((tool) => ({
      name: tool.name,
      description: tool.description ?? '',
      parameters: tool.input_schema ?? {},
    })),
    toolChoice: decodeAnthropicToolChoice(body.tool_choice),
  };
}
