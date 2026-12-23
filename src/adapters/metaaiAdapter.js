import { BaseAdapter } from './baseAdapter.js';
import { ProviderError } from '../errors.js';
import { streamChat, MetaError } from './metaai/client.js';
import { buildSessionFromCapture, missingSessionFields, isLoggedInSession, CAPTURE_ACTION } from './metaai/session.js';
import { withThinkingInstruction, splitReply, makeDeltaTracker } from './metaai/thinking.js';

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
    super('metaai', { nativeStreaming: true, reasoning: 'native', maxConcurrency: 1 });
    this.WebSocketImpl = WebSocketImpl;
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
    const toolsPresent = (request.canonical?.tools ?? []).length > 0;
    const prefix = typeof config.prefix === 'string' ? config.prefix.trim() : '';
    const withPrefix = prefix && (!config.prefixToolsOnly || toolsPresent) ? `${prefix}\n\n${request.prompt}` : request.prompt;
    const prompt = loggedOutTags ? withThinkingInstruction(withPrefix) : withPrefix;
    let raw = '';
    const tracker = loggedOutTags
      ? makeDeltaTracker((kind, delta) => {
        if (kind === 'thinking') hooks.onReasoning?.(delta);
        else hooks.onText?.(delta);
      })
      : null;

    try {
      const text = await streamChat({
        session: secrets,
        prompt,
        gatewayUrl: config.gatewayUrl,
        timeoutMs: config.turnTimeoutMs ?? config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        onText: (delta) => {
          if (!tracker) {
            hooks.onText?.(delta);
            return;
          }
          raw += delta;
          const parts = splitReply(raw, { thinking: true, final: false });
          tracker(parts.thinking, parts.answer);
        },
        onReasoning: (delta) => hooks.onReasoning?.(delta),
        signal,
        WebSocketImpl: this.WebSocketImpl,
      });
      if (loggedOutTags) {
        const parts = splitReply(text, { thinking: true, final: true });
        tracker(parts.thinking, parts.answer);
        return { text: parts.answer };
      }
      return { text };
    } catch (error) {
      throw toProviderError(error);
    }
  }
}
