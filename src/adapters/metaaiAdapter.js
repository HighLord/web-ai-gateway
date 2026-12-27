import { BaseAdapter } from './baseAdapter.js';
import { ProviderError } from '../errors.js';
import { openMetaChat, MetaError } from './metaai/client.js';
import { normalizeActionReply } from './metaai/actionReply.js';
import { ChatKeeper } from '../pipeline/keepChat.js';
import { buildSessionFromCapture, missingSessionFields, isLoggedInSession, CAPTURE_ACTION } from './metaai/session.js';
import { withThinkingInstruction, splitReply, stripThinking, makeDeltaTracker } from './metaai/thinking.js';

const DEFAULT_TIMEOUT_MS = 120_000;

function toProviderError(error) {
  if (!(error instanceof MetaError)) return error;
  const provider = 'metaai';
  switch (error.kind) {
    case 'auth':
      return new ProviderError('session_expired', `${error.message}. Capture a fresh session.`, { provider, action: CAPTURE_ACTION });
    case 'timeout':
      return new ProviderError('timeout', error.message, { provider });
    case 'empty':
      return new ProviderError('empty_answer', error.message, { provider });
    default:
      return new ProviderError('provider_error', error.message, { provider });
  }
}

export class MetaAdapter extends BaseAdapter {
  /** `WebSocketImpl` is injectable so tests can use a different socket class. */
  constructor({ WebSocketImpl } = {}) {
    super('metaai', { nativeStreaming: true, reasoning: 'native', maxConcurrency: 1, ownsChunking: true, callStyle: 'json_action' });
    this.WebSocketImpl = WebSocketImpl;
    this.chats = new ChatKeeper();
  }

  status(config, secrets = {}) {
    const missing = missingSessionFields(secrets);
    if (missing.length) {
      return { state: 'needs_auth', detail: `No Meta AI session yet (missing: ${missing.join(', ')}).`, action: CAPTURE_ACTION, missingSessionFields: missing };
    }
    const account = isLoggedInSession(secrets) ? 'signed-in' : 'signed-out';
    return { state: 'ready', detail: `Session captured (${account}). Not yet verified against live Meta AI.`, loggedIn: isLoggedInSession(secrets) };
  }

  /** Accepts what the extension captured: { url, frames }. See metaai/session.js. */
  ingestSession(input) {
    return buildSessionFromCapture(input);
  }

  async complete(request, hooks = {}, signal) {
    const { secrets, config } = request;
    if (missingSessionFields(secrets).length) {
      throw new ProviderError('provider_auth_required', 'No Meta AI session. Capture one first.', { provider: this.id, action: CAPTURE_ACTION });
    }

    // Fake <thinking> tags only for signed-out sessions that asked for reasoning. Signed-in
    // traffic already has native chunk.5; injecting a second instruction would fight it.
    const loggedOutTags = !isLoggedInSession(secrets) && request.wantsReasoning;
    const tools = request.canonical?.toolChoice === 'none' ? [] : request.canonical?.tools ?? [];
    const prefix = typeof config.prefix === 'string' ? config.prefix.trim() : '';
    const withPrefix = prefix && (!config.prefixToolsOnly || tools.length > 0) ? `${prefix}\n\n${request.prompt}` : request.prompt;
    const prompt = loggedOutTags ? withThinkingInstruction(withPrefix) : withPrefix;
    let raw = '';
    const tracker = makeDeltaTracker((kind, delta) => {
      if (kind === 'thinking') hooks.onReasoning?.(delta);
      else hooks.onText?.(delta);
    });
    // With commands on offer the whole reply is needed before any of it can be classified.
    const stream = tools.length === 0;

    try {
      const text = await this.chats.run({
        prompt,
        identity: JSON.stringify([secrets.userId, secrets.token, request.model]),
        // Later transcripts show a command in this form, so it counts as already in the chat.
        echo: (reply) => [...normalizeActionReply(reply, tools).matchAll(/<tool_call>(.*?)<\/tool_call>/g)]
          .map(([, json]) => { const call = JSON.parse(json); return JSON.stringify({ run: call.name, with: call.arguments }); })
          .join('\n'),
        config,
        chunking: request.chunking,
        memory: request.memory,
        systemPrompt: request.systemPrompt,
        signal,
        takeNotes: request.externalNotes,
        onProgress: request.onProgress,
        open: () => openMetaChat({
          session: secrets,
          gatewayUrl: config.gatewayUrl,
          timeoutMs: config.turnTimeoutMs ?? config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          WebSocketImpl: this.WebSocketImpl,
        }),
        hooks: {
          onText: stream ? (delta) => {
            raw += delta;
            const parts = splitReply(raw, { thinking: true, final: false });
            tracker(parts.thinking, parts.answer);
          } : undefined,
          onReasoning: (delta) => hooks.onReasoning?.(delta),
        },
      });
      if (stream) {
        const parts = splitReply(text, { thinking: true, final: true });
        tracker(parts.thinking, parts.answer);
        return { text: parts.answer };
      }
      const { thinking, answer } = stripThinking(text);
      // Signed-in sessions already send reasoning on its own channel.
      if (thinking && loggedOutTags) hooks.onReasoning?.(thinking);
      return { text: normalizeActionReply(answer, tools) };
    } catch (error) {
      throw toProviderError(error);
    }
  }

  newChat() {
    this.chats.newChat();
  }

  async dispose() {
    this.chats.dispose();
  }
}
