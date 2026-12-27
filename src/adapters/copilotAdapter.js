import { randomUUID } from 'node:crypto';
import { BaseAdapter } from './baseAdapter.js';
import { ChatKeeper } from '../pipeline/keepChat.js';
import { ProviderError } from '../errors.js';
import { streamChat, CopilotError } from './copilot/client.js';
import { buildSessionFromInput, missingSessionFields, secondsUntilExpiry, isExpired, CAPTURE_ACTION } from './copilot/session.js';
import { DEFAULT_MODES, DEFAULT_MODE_ID, DISABLED_OPTIONS_PATTERN, OPTIONS_SETS } from './copilot/constants.js';

const COPILOT_MAX_CONCURRENCY = 3;
const SECONDS_PER_MINUTE = 60;

// What Copilot says in a non-"Success" result. These patterns are educated guesses from the
// protocol, not captured outcomes; anything unrecognised becomes a generic provider_error.
const RESULT_PATTERNS = [
  ['usage_limit_reached', /throttl|rate.?limit|quota|too.?many|limit/i],
  ['captcha_required', /captcha|challenge/i],
  ['session_expired', /unauthor|auth|session|token|expired/i],
];

const minutes = (seconds) => Math.max(1, Math.round(Math.abs(seconds) / SECONDS_PER_MINUTE));

/** Copilot's own code sandbox and memory are always disabled for API traffic; Copilot's web search is off too. */
function buildMode(config, modelMode) {
  const modes = { ...DEFAULT_MODES, ...(config.modes ?? {}) };
  const modeId = modes[modelMode] ? modelMode : (config.defaultMode ?? DEFAULT_MODE_ID);
  const base = modes[modeId] ?? DEFAULT_MODES[DEFAULT_MODE_ID];
  const disabled = OPTIONS_SETS.filter((option) => DISABLED_OPTIONS_PATTERN.test(option));
  return {
    ...base,
    id: modeId,
    timeoutMs: base.timeoutMs ?? config.timeoutMs,
    removeOptionsSets: [...new Set([...(base.removeOptionsSets ?? []), ...disabled])],
    argOverrides: { ...(base.argOverrides ?? {}), plugins: [] },
  };
}

function toProviderError(error) {
  if (!(error instanceof CopilotError)) return error;
  const provider = 'copilot';
  switch (error.kind) {
    case 'auth':
      return new ProviderError('session_expired', `${error.message}. Capture a fresh session.`, { provider, action: CAPTURE_ACTION });
    case 'timeout':
      return new ProviderError('timeout', error.message, { provider });
    case 'result': {
      const match = RESULT_PATTERNS.find(([, pattern]) => pattern.test(error.resultValue ?? ''));
      const code = match?.[0] ?? 'provider_error';
      return new ProviderError(code, error.message, { provider, ...(code === 'session_expired' ? { action: CAPTURE_ACTION } : {}) });
    }
    default:
      return new ProviderError('provider_error', error.message, { provider });
  }
}

export class CopilotAdapter extends BaseAdapter {
  /** `WebSocketImpl` is injectable so tests can use a different socket class. */
  constructor({ WebSocketImpl } = {}) {
    super('copilot', { nativeStreaming: true, reasoning: 'status', maxConcurrency: COPILOT_MAX_CONCURRENCY, ownsChunking: true });
    this.WebSocketImpl = WebSocketImpl;
    this.chats = new ChatKeeper();
  }

  status(config, secrets = {}, now) {
    const missing = missingSessionFields(secrets);
    if (missing.length) {
      return { state: 'needs_auth', detail: `No Copilot session yet (missing: ${missing.join(', ')}).`, action: CAPTURE_ACTION, missingSessionFields: missing };
    }
    const remaining = secondsUntilExpiry(secrets, now);
    if (isExpired(secrets, now)) {
      return { state: 'needs_auth', detail: `The captured session expired about ${minutes(remaining)} minute(s) ago.`, action: CAPTURE_ACTION, expired: true };
    }
    const who = secrets.email ? ` for ${secrets.email}` : '';
    const expiry = remaining === null ? '' : `, expires in about ${minutes(remaining)} minute(s)`;
    return { state: 'ready', detail: `Session captured${who}${expiry}. Not yet verified against live Copilot.`, email: secrets.email, source: secrets.source, expiresInSeconds: remaining, capturedAt: Number(secrets.capturedAt) || null };
  }

  /** Builds the secrets to store from a pasted token or an extension capture. See copilot/session.js. */
  ingestSession(input) {
    return buildSessionFromInput(input);
  }

  async complete(request, hooks = {}, signal) {
    const { secrets, config } = request;
    if (missingSessionFields(secrets).length) {
      throw new ProviderError('provider_auth_required', 'No Copilot session. Capture one first.', { provider: this.id, action: CAPTURE_ACTION });
    }
    if (isExpired(secrets)) {
      throw new ProviderError('session_expired', 'The captured Copilot session has expired.', { provider: this.id, action: CAPTURE_ACTION });
    }

    try {
      const mode = buildMode(config, request.providerModel?.mode);
      // Copilot continues a chat when the next turn carries the same conversation id.
      const open = () => {
        const conversationId = randomUUID();
        return {
          alive: true,
          close() {},
          send: (prompt, turn = {}) => streamChat({
            session: secrets,
            prompt,
            conversationId,
            mode,
            baseUrl: config.chathubBaseUrl,
            timeZone: config.timeZone,
            timeZoneOffset: config.timeZoneOffset,
            onDelta: (delta) => turn.onText?.(delta),
            onStatus: (status) => turn.onReasoning?.(`${status.text}\n`),
            signal: turn.signal,
            WebSocketImpl: this.WebSocketImpl,
          }),
        };
      };
      const text = await this.chats.run({
        prompt: request.prompt,
        identity: JSON.stringify([secrets.oid, request.model]),
        // Copilot takes long messages, so follow-ups always carry just the unsent text.
        config: { ...config, keepChatSend: 'unsent' },
        chunking: request.chunking,
        memory: request.memory,
        systemPrompt: request.systemPrompt,
        open,
        hooks,
        signal,
        takeNotes: request.externalNotes,
        onProgress: request.onProgress,
      });
      return { text };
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
