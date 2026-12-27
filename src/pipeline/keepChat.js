/**
 * One chat per request for providers that would otherwise open a chat per batch, plus the
 * "keep chat open" behaviour of Google AI Mode: follow-ups go into the same chat until a new one
 * is asked for, and by default carry only the text that chat has not received.
 *
 * A chat is `{ send(text, hooks) -> reply, close(), alive }`.
 */
import { splitPrompt, wrapPart } from './promptChunker.js';
import { withSaved, roomBesideMemory } from './memory.js';
import { unsentText, tailPlan } from '../adapters/googleai/engine/aimodeClient.js';
import { buildUnsentHeader, pickRandomFramingVariant, UNSENT_HEADER_COUNT } from '../adapters/googleai/engine/promptChunker.js';
import { ProviderError } from '../errors.js';

const HISTORY_ENTRIES = 15;
const DEFAULT_UNSENT_RETRIES = 5;
const DEFAULT_LAST_BATCHES = 2;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isFatal = (error, signal) => signal?.aborted || error?.name === 'AbortError' || error?.kind === 'auth';

export class ChatKeeper {
  #kept = null; // { chat, identity, history, lastPrompt }
  #queue = Promise.resolve();
  #generation = 0;
  #running = null;

  /** The next request starts a new chat and sends everything. A reply in progress is left to finish. */
  newChat() {
    this.#generation += 1;
    if (this.#kept && this.#kept.chat !== this.#running) this.#kept.chat.close();
    this.#kept = null;
  }

  dispose() {
    this.#kept?.chat.close();
    this.#kept = null;
  }

  async run(request) {
    const { chunking, memory, systemPrompt } = request;
    const options = chunking?.maxChars && (memory || systemPrompt)
      ? { ...request, chunking: { ...chunking, maxChars: roomBesideMemory(Number(chunking.maxChars), memory, systemPrompt) } }
      : request;
    if (options.config.keepChatOpen !== true) {
      this.newChat();
      return this.#runOnce(options);
    }
    // One kept chat can answer one request at a time, so the others wait their turn.
    const turn = this.#queue.then(() => this.#runKept(options));
    this.#queue = turn.catch(() => {});
    return turn;
  }

  async #runOnce(options) {
    const chat = options.open();
    const parts = splitPrompt(options.prompt, options.chunking);
    try {
      return await this.#sendParts({ ...options, chat, parts, retries: parts.length > 1 ? Number(options.chunking?.retries) || 0 : 0 });
    } finally {
      chat.close();
    }
  }

  async #runKept(options) {
    const { prompt, identity, config, chunking = {}, open, signal, echo } = options;
    signal?.throwIfAborted();
    // Another account or model cannot continue the kept chat.
    if (this.#kept && (this.#kept.identity !== identity || !this.#kept.chat.alive)) this.newChat();
    const reused = this.#kept;
    const generation = this.#generation;
    const fullParts = splitPrompt(prompt, chunking);
    const chunkRetries = Number(chunking.retries) || 0;

    let streamed = false;
    const hooks = { ...options.hooks, onText: options.hooks?.onText && ((delta) => { streamed = true; options.hooks.onText(delta); }) };
    const send = (chat, plan) => {
      this.#running = chat;
      return this.#sendParts({ ...options, ...plan, chat, hooks, wasStreamed: () => streamed });
    };

    let chat = reused?.chat ?? open();
    try {
      let reply;
      try {
        reply = await send(chat, reused
          ? this.#followUp(reused, prompt, fullParts, chunking, config)
          : { parts: fullParts, retries: fullParts.length > 1 ? chunkRetries : 0 });
      } catch (error) {
        // The kept chat is unusable: send everything once into a new chat, unless text was already shown.
        if (!reused || streamed || isFatal(error, signal)) throw error;
        chat.close();
        chat = open();
        reply = await send(chat, { parts: fullParts, retries: chunkRetries });
      }
      if (generation === this.#generation && chat.alive) {
        const history = [...(reused?.history ?? []), prompt, reply, echo?.(reply)].filter(Boolean).slice(-HISTORY_ENTRIES);
        this.#kept = { chat, identity, history, lastPrompt: prompt };
      } else {
        chat.close();
        if (generation === this.#generation) this.#kept = null;
      }
      return reply;
    } catch (error) {
      chat.close();
      if (generation === this.#generation) this.#kept = null;
      throw error;
    } finally {
      this.#running = null;
    }
  }

  /** What a follow-up sends into the kept chat. */
  #followUp(kept, prompt, fullParts, chunking, config) {
    if (config.keepChatSend === 'last_batches') {
      const plan = { isChunked: fullParts.length > 1, parts: fullParts, messages: fullParts };
      const lastN = Number(config.keepChatLastBatches) || DEFAULT_LAST_BATCHES;
      return { parts: tailPlan(plan, kept.lastPrompt, prompt, lastN).parts, retries: Number(chunking.retries) || 0 };
    }
    const header = buildUnsentHeader(0);
    return {
      parts: splitPrompt(`${header}\n${unsentText(kept.history, prompt)}`, chunking),
      retries: Number(config.keepChatUnsentRetries ?? DEFAULT_UNSENT_RETRIES) || 0,
      header,
    };
  }

  async #sendParts({ chat, parts, retries, header, memory, systemPrompt, chunking = {}, hooks = {}, signal, takeNotes, onProgress, wasStreamed = () => false }) {
    const total = parts.length;
    const acknowledgement = chunking.ackPattern ? new RegExp(chunking.ackPattern, 'i') : null;
    let reply = '';
    for (let index = 0; index < total; index += 1) {
      const isFinal = index === total - 1;
      const notes = (takeNotes?.() ?? []).map((note) => `\nAdditional user instruction: ${note}`).join('');
      const usedHeaders = new Set([0]);
      let part = parts[index];
      onProgress?.(index, total);
      for (let attempt = 0; ; attempt += 1) {
        try {
          reply = await chat.send(withSaved(`${wrapPart(part, index, total, chunking)}${notes}`, memory, systemPrompt), isFinal ? { ...hooks, signal } : { signal });
          break;
        } catch (error) {
          if (attempt >= retries || wasStreamed() || !chat.alive || isFatal(error, signal)) throw error;
          if (header) {
            // As Google AI does: retry an unsent follow-up under a different random header.
            const variant = pickRandomFramingVariant(UNSENT_HEADER_COUNT, usedHeaders);
            usedHeaders.add(variant);
            const body = parts[index].startsWith(`${header}\n`) ? parts[index].slice(header.length + 1) : parts[index];
            part = `${buildUnsentHeader(variant)}\n${body}`;
          }
        }
      }
      if (!isFinal) {
        if (acknowledgement && !acknowledgement.test(reply)) {
          throw new ProviderError('provider_error', `The provider did not acknowledge part ${index + 1} of ${total}`);
        }
        if (chunking.delayMs > 0) await sleep(chunking.delayMs);
      }
    }
    return reply;
  }
}
