import { runCompletion } from './gateway.js';

export const DEFAULT_TEST_PROMPT = 'Reply with exactly one short sentence confirming you received this test message.';
const DEFAULT_TEST_TIMEOUT_MS = 60_000;
const MAX_REPLY_CHARS = 2000;

/** A sink that records what a provider produced instead of writing an HTTP response. */
function createRecordingSink() {
  const recorded = { text: '', reasoning: '', toolCalls: 0, model: null, tokens: null };
  return {
    recorded,
    started: false, // errors must propagate to the caller rather than be swallowed into a stream
    begin: ({ model }) => { recorded.model = model; },
    text: (delta) => { recorded.text += delta; },
    reasoning: (delta) => { recorded.reasoning += delta; },
    toolCall: () => { recorded.toolCalls += 1; },
    finish: ({ outputTokens }) => { recorded.tokens = outputTokens; },
    fail: () => {},
  };
}

/**
 * Sends one small message through the real gateway path (router, limiter, adapter, tool parser) and
 * reports whether it worked, how long it took, and why not if it failed. Never throws.
 */
export async function testProvider({ state, adapters, limiters, secrets, activity, provider, model, prompt = DEFAULT_TEST_PROMPT, timeoutMs = DEFAULT_TEST_TIMEOUT_MS, dataDir }) {
  const config = state.providers[provider];
  const base = { provider, model: null, ok: false, latencyMs: 0 };
  if (!config) return { ...base, error: { code: 'unknown_provider', message: `Unknown provider "${provider}"` } };
  if (config.enabled === false) return { ...base, skipped: true, error: { code: 'provider_disabled', message: 'This provider is disabled. Enable it to test it.' } };

  const modelId = model ?? config.models?.[0]?.id;
  const sink = createRecordingSink();
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  const startedAt = Date.now();

  try {
    await runCompletion({
      state, adapters, limiters, secrets, activity, sink,
      request: { model: modelId, stream: false, system: '', reasoning: true, responseFormat: null, tools: [], toolChoice: 'auto', messages: [{ role: 'user', text: prompt }] },
      signal: controller.signal,
      origin: 'dashboard-test',
      dataDir,
    });
    const latencyMs = Date.now() - startedAt;
    if (timedOut) return { ...base, model: modelId, latencyMs, error: { code: 'timeout', message: `No answer within ${Math.round(timeoutMs / 1000)} seconds.` } };
    return {
      provider, model: sink.recorded.model ?? modelId, ok: true, latencyMs,
      reply: sink.recorded.text.trim().slice(0, MAX_REPLY_CHARS),
      reasoningChars: sink.recorded.reasoning.length,
      outputTokens: sink.recorded.tokens,
    };
  } catch (error) {
    return {
      ...base, model: modelId, latencyMs: Date.now() - startedAt,
      error: { code: error.code ?? 'error', status: error.status, message: error.message, ...(error.action ? { action: error.action } : {}) },
    };
  } finally {
    clearTimeout(timer);
  }
}
