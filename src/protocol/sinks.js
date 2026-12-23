import { randomUUID } from 'node:crypto';
import { errorBody, errorHeaders, statusOf } from '../errors.js';

/**
 * Sinks turn gateway events into an HTTP response in one API dialect.
 *
 * Event interface used by core/gateway.js:
 *   begin({ model, sessionId, fallbackFrom, inputTokens })   routing is known; nothing written yet
 *   reasoning(delta) / text(delta) / toolCall({ id, name, arguments })
 *   finish({ kind: 'stop' | 'tool', outputTokens })           successful end
 *   fail(error)                                                error after output has started
 *   started                                                    true once bytes were written
 *
 * Streaming responses start lazily on the first event, so an error raised before any output can
 * still be answered with a proper HTTP status instead of a half-open event stream.
 */

const SSE_HEADERS = { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' };
const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' };
const nowSeconds = () => Math.floor(Date.now() / 1000);
const newId = (prefix) => `${prefix}_${randomUUID().replaceAll('-', '')}`;

function routingHeaders({ sessionId, fallbackFrom }) {
  return { 'x-session-id': sessionId, ...(fallbackFrom ? { 'x-model-fallback': fallbackFrom } : {}) };
}

const jsonArguments = (call) => JSON.stringify(call.arguments ?? {});

/** The gateway reports why generation ended as 'tool' or 'stop'; each dialect names those differently. */
const STOP_REASONS = {
  openai: { tool: 'tool_calls', stop: 'stop' },
  anthropic: { tool: 'tool_use', stop: 'end_turn' },
};

// ---------------------------------------------------------------------------
// Non-streaming: collect, then answer once
// ---------------------------------------------------------------------------

function createCollector(dialect, res, { exposeReasoning }) {
  const state = { text: '', reasoning: '', calls: [], context: null, started: false };
  return {
    get started() { return state.started; },
    begin(context) { state.context = context; },
    reasoning(delta) { if (exposeReasoning) state.reasoning += delta; },
    text(delta) { state.text += delta; },
    toolCall(call) { state.calls.push(call); },
    finish({ kind, outputTokens }) {
      const { context } = state;
      const stopReason = STOP_REASONS[dialect][kind];
      const inputTokens = context.inputTokens;
      state.started = true;
      const headers = { ...JSON_HEADERS, ...routingHeaders(context) };
      if (dialect === 'anthropic') {
        const content = [];
        if (state.reasoning) content.push({ type: 'thinking', thinking: state.reasoning, signature: '' });
        if (state.text) content.push({ type: 'text', text: state.text });
        for (const call of state.calls) content.push({ type: 'tool_use', id: call.id, name: call.name, input: call.arguments ?? {} });
        if (content.length === 0) content.push({ type: 'text', text: '' });
        res.writeHead(200, headers);
        res.end(JSON.stringify({
          id: newId('msg'), type: 'message', role: 'assistant', model: context.model, content,
          stop_reason: stopReason, stop_sequence: null, usage: { input_tokens: inputTokens, output_tokens: outputTokens },
        }));
        return;
      }
      const message = { role: 'assistant', content: state.text || null };
      if (state.reasoning) message.reasoning_content = state.reasoning;
      if (state.calls.length) message.tool_calls = state.calls.map((call, index) => ({ index, id: call.id, type: 'function', function: { name: call.name, arguments: jsonArguments(call) } }));
      res.writeHead(200, headers);
      res.end(JSON.stringify({
        id: newId('chatcmpl'), object: 'chat.completion', created: nowSeconds(), model: context.model,
        choices: [{ index: 0, message, finish_reason: stopReason }],
        usage: { prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: inputTokens + outputTokens },
      }));
    },
    fail() { /* nothing was written; the HTTP layer answers with a normal error response */ },
  };
}

// ---------------------------------------------------------------------------
// OpenAI streaming
// ---------------------------------------------------------------------------

function createOpenAIStream(res, { exposeReasoning, includeUsage }) {
  const state = { started: false, context: null, id: newId('chatcmpl'), created: nowSeconds(), toolIndex: 0 };

  const write = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
  const chunk = (delta, finishReason = null) => write({
    id: state.id, object: 'chat.completion.chunk', created: state.created, model: state.context.model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });
  const start = () => {
    if (state.started) return;
    state.started = true;
    res.writeHead(200, { ...SSE_HEADERS, ...routingHeaders(state.context) });
    chunk({ role: 'assistant', content: '' });
  };

  return {
    get started() { return state.started; },
    begin(context) { state.context = context; },
    heartbeat() { start(); chunk({}); },
    reasoning(delta) { if (exposeReasoning) { start(); chunk({ reasoning_content: delta }); } },
    text(delta) { start(); chunk({ content: delta }); },
    toolCall(call) {
      start();
      chunk({ tool_calls: [{ index: state.toolIndex, id: call.id, type: 'function', function: { name: call.name, arguments: jsonArguments(call) } }] });
      state.toolIndex += 1;
    },
    finish({ kind, outputTokens }) {
      start();
      chunk({}, STOP_REASONS.openai[kind]);
      if (includeUsage) {
        const promptTokens = state.context.inputTokens;
        write({
          id: state.id, object: 'chat.completion.chunk', created: state.created, model: state.context.model, choices: [],
          usage: { prompt_tokens: promptTokens, completion_tokens: outputTokens, total_tokens: promptTokens + outputTokens },
        });
      }
      res.write('data: [DONE]\n\n');
      res.end();
    },
    fail(error) {
      write(errorBody(error, 'openai'));
      res.write('data: [DONE]\n\n');
      res.end();
    },
  };
}

// ---------------------------------------------------------------------------
// Anthropic streaming
// ---------------------------------------------------------------------------

function createAnthropicStream(res, { exposeReasoning }) {
  const state = { started: false, context: null, id: newId('msg'), nextIndex: 0, open: null };

  const emit = (type, data = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const start = () => {
    if (state.started) return;
    state.started = true;
    res.writeHead(200, { ...SSE_HEADERS, ...routingHeaders(state.context) });
    emit('message_start', {
      message: {
        id: state.id, type: 'message', role: 'assistant', model: state.context.model, content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: state.context.inputTokens, output_tokens: 1 },
      },
    });
    emit('ping');
  };
  const closeOpenBlock = () => {
    if (!state.open) return;
    emit('content_block_stop', { index: state.open.index });
    state.open = null;
  };
  /** Opens a block of `kind` unless one of that kind is already open. */
  const ensureBlock = (kind, contentBlock) => {
    start();
    if (state.open?.kind === kind) return state.open.index;
    closeOpenBlock();
    const index = state.nextIndex;
    state.nextIndex += 1;
    state.open = { kind, index };
    emit('content_block_start', { index, content_block: contentBlock });
    return index;
  };

  return {
    get started() { return state.started; },
    begin(context) { state.context = context; },
    heartbeat() { if (state.started) emit('ping'); else start(); },
    reasoning(delta) {
      if (!exposeReasoning) return;
      const index = ensureBlock('thinking', { type: 'thinking', thinking: '', signature: '' });
      emit('content_block_delta', { index, delta: { type: 'thinking_delta', thinking: delta } });
    },
    text(delta) {
      const index = ensureBlock('text', { type: 'text', text: '' });
      emit('content_block_delta', { index, delta: { type: 'text_delta', text: delta } });
    },
    toolCall(call) {
      start();
      closeOpenBlock();
      const index = state.nextIndex;
      state.nextIndex += 1;
      emit('content_block_start', { index, content_block: { type: 'tool_use', id: call.id, name: call.name, input: {} } });
      emit('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: jsonArguments(call) } });
      emit('content_block_stop', { index });
    },
    finish({ kind, outputTokens }) {
      start();
      closeOpenBlock();
      emit('message_delta', { delta: { stop_reason: STOP_REASONS.anthropic[kind], stop_sequence: null }, usage: { output_tokens: outputTokens } });
      emit('message_stop');
      res.end();
    },
    fail(error) {
      emit('error', errorBody(error, 'anthropic'));
      res.end();
    },
  };
}

export function createSink({ dialect, stream, res, includeUsage = false, exposeReasoning = false }) {
  if (!stream) return createCollector(dialect, res, { exposeReasoning });
  return dialect === 'anthropic' ? createAnthropicStream(res, { exposeReasoning }) : createOpenAIStream(res, { exposeReasoning, includeUsage });
}

/** Writes a complete error response (used when no output has been started yet). */
export function sendError(res, error, dialect) {
  res.writeHead(statusOf(error), { ...JSON_HEADERS, ...errorHeaders(error) });
  res.end(JSON.stringify(errorBody(error, dialect)));
}
