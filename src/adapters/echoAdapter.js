import { BaseAdapter } from './baseAdapter.js';
import { ProviderError } from '../errors.js';

const SLOW_CHUNKS = 5;
const SLOW_CHUNK_DELAY_MS = 150;

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason ?? new Error('aborted')); }, { once: true });
});

/** Words with their trailing whitespace, so the pieces rejoin to the original text. */
const pieces = (text) => text.match(/\S+\s*|\s+/g) ?? [];

/**
 * A built-in test provider: lets a user verify their client setup before any real provider is connected,
 * and gives the test suite a deterministic transport. Disabled by default (configs/echo.json).
 *
 * Commands, written as the last user message:
 *   /error <code> [message]    fail with that ProviderError code
 *   /tool <name> <json>        answer with a tool call
 *   /reasoning <text>          emit reasoning, then answer
 *   /slow                      stream slowly (abortable)
 *   /empty                     answer with nothing
 * Anything else is echoed back.
 */
export class EchoAdapter extends BaseAdapter {
  constructor() {
    super('echo', { nativeStreaming: true, reasoning: 'native', maxConcurrency: 4 });
  }

  status() {
    return { state: 'ready', detail: 'Built-in test provider; answers locally.' };
  }

  async complete(request, hooks = {}, signal) {
    signal?.throwIfAborted();
    const { part, canonical } = request;
    if (part.total > 1 && !part.isFinal) return { text: `RECEIVED ${part.index + 1}/${part.total}` };

    const last = canonical.messages.at(-1);
    if (last.role === 'tool') return this.#stream(`Tool result received: ${last.text}`, hooks, signal);
    const text = last.text ?? '';

    const error = /^\/error\s+(\S+)\s*(.*)$/s.exec(text);
    if (error) throw new ProviderError(error[1], error[2] || `Echo simulated ${error[1]}`, { provider: this.id });

    const tool = /^\/tool\s+(\S+)\s*(.*)$/s.exec(text);
    if (tool) {
      const call = `<tool_call>${JSON.stringify({ name: tool[1], arguments: tool[2] ? JSON.parse(tool[2]) : {} })}</tool_call>`;
      return this.#stream(call, hooks, signal);
    }

    const reasoning = /^\/reasoning\s+(.*)$/s.exec(text);
    if (reasoning) {
      for (const piece of pieces(reasoning[1])) hooks.onReasoning?.(piece);
      return this.#stream('Done thinking.', hooks, signal);
    }
    if (text === '/empty') return { text: '' };
    if (text === '/slow') return this.#stream('one two three four five', hooks, signal, SLOW_CHUNK_DELAY_MS);
    return this.#stream(`Echo: ${text}`, hooks, signal);
  }

  async #stream(text, hooks, signal, delayMs = 0) {
    const chunks = delayMs ? pieces(text).slice(0, SLOW_CHUNKS) : pieces(text);
    for (const chunk of chunks) {
      signal?.throwIfAborted();
      hooks.onText?.(chunk);
      if (delayMs) await sleep(delayMs, signal);
    }
    return { text };
  }
}
