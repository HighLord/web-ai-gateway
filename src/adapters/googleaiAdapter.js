import { normalizeToolReply } from './googleai/toolReply.js';
import { BaseAdapter } from './baseAdapter.js';
import { ProviderError } from '../errors.js';
import {
  ask as browserAsk,
  disposeBrowser,
  newChat as newBrowserChat,
  liveNidCount,
  isPlaywrightInstalled,
  INSTALL_ACTION,
  NID_STATE_FILE,
  CAPTCHA_ACTION,
  SESSION_ACTION,
  LIMIT_ACTION,
  GoogleAiError,
  CompletionTimeoutError,
} from './googleai/client.js';
import { readNidLimit, clearNidLimit } from './googleai/engine/nidCount.js';
import { UsageLimitError, SessionExpiredError } from './googleai/usageLimit.js';

function isAbort(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
}

function scrub(message, prompt) {
  let text = String(message ?? '');
  if (!prompt || prompt.length < 8) return text;
  if (text.includes(prompt)) text = text.split(prompt).join('[prompt]');
  for (const part of String(prompt).split(/\s+/).filter((token) => token.length >= 8)) {
    if (text.includes(part)) text = text.split(part).join('[redacted]');
  }
  return text;
}

function toProviderError(error, prompt) {
  if (error instanceof ProviderError) {
    if (prompt) error.message = scrub(error.message, prompt);
    return error;
  }
  if (isAbort(error)) throw error;

  const message = scrub(error?.message || 'Google AI Mode request failed', prompt);
  if (error instanceof UsageLimitError || error?.name === 'UsageLimitError' || error?.code === 'usage_limit_reached') {
    const retryAfterSec = typeof error.retryAfterSeconds === 'function' ? error.retryAfterSeconds() : error.retryAfterSec;
    return new ProviderError('usage_limit_reached', message, { provider: 'googleai', action: LIMIT_ACTION, retryAfterSec });
  }
  if (error instanceof SessionExpiredError || error?.name === 'SessionExpiredError' || error?.code === 'session_expired') {
    return new ProviderError('session_expired', message, { provider: 'googleai', action: SESSION_ACTION });
  }
  if (error instanceof CompletionTimeoutError || error?.name === 'CompletionTimeoutError' || error?.code === 'timeout') {
    return new ProviderError('timeout', message, { provider: 'googleai' });
  }
  if (error instanceof GoogleAiError || error?.name === 'GoogleAiError') {
    const code = error.code || 'provider_error';
    const extra = { provider: 'googleai' };
    if (code === 'captcha_required') extra.action = error.action || CAPTCHA_ACTION;
    if (code === 'provider_unavailable') extra.action = error.action || INSTALL_ACTION;
    if (error.retryAfterSec) extra.retryAfterSec = error.retryAfterSec;
    return new ProviderError(code, message, extra);
  }
  if (error?.code && typeof error.code === 'string') {
    return new ProviderError(error.code, message, { provider: 'googleai', action: error.action });
  }
  return new ProviderError('provider_error', message, { provider: 'googleai' });
}

/**
 * Google AI Mode adapter.
 *
 * Transport: `ask({ prompt, config, signal }) -> { text }`. The default is the Playwright
 * client in `./googleai/client.js`. Inject `ask` to test without a browser, or to swap in an
 * extension-driven transport later.
 */
export class GoogleAdapter extends BaseAdapter {
  constructor({ ask, playwrightInstalled, nidStateFile = NID_STATE_FILE } = {}) {
    super('googleai', { nativeStreaming: false, reasoning: 'none', maxConcurrency: 1, managesPipeline: true, callStyle: 'fenced_json' });
    this.nidStateFile = nidStateFile;
    this._ask = ask;
    this._playwrightInstalled = playwrightInstalled ?? (process.env.NODE_TEST_CONTEXT ? false : isPlaywrightInstalled());
    this.lastError = null;
  }

  status() {
    if (this.lastError?.code === 'captcha_required') {
      return { state: 'needs_auth', detail: this.lastError.message, action: this.lastError.action || CAPTCHA_ACTION };
    }
    if (this.lastError?.code === 'usage_limit_reached') {
      return { state: 'degraded', detail: this.lastError.message, action: this.lastError.action || LIMIT_ACTION };
    }
    if (this.lastError?.code === 'session_expired') {
      return { state: 'needs_auth', detail: this.lastError.message, action: this.lastError.action || SESSION_ACTION };
    }
    if (this._ask || this._playwrightInstalled) {
      return { state: 'ready', detail: 'Playwright is available. Google login lives in the persistent profile at data/browser/google/.' };
    }
    return { state: 'unavailable', detail: 'Playwright is not installed.', action: INSTALL_ACTION };
  }

  async complete(request, hooks = {}, signal) {
    if (signal?.aborted) {
      const error = signal.reason instanceof Error ? signal.reason : new Error('Aborted');
      if (!error.name || error.name === 'Error') error.name = 'AbortError';
      throw error;
    }
    if (!this._ask && !this._playwrightInstalled) {
      throw new ProviderError('provider_unavailable', 'Playwright is not installed.', { provider: this.id, action: INSTALL_ACTION });
    }

    const prompt = request.prompt ?? '';
    try {
      const canonical = request.canonical ?? {};
      let streamedInterim = false;
      const result = await (this._ask ?? browserAsk)({
        prompt,
        config: request.config ?? {},
        signal,
        messages: canonical.messages?.map((message) => ({ role: message.role, content: message.text })) ?? null,
        tools: canonical.tools ?? [],
        systemPrompt: request.systemPrompt ?? '',
        memory: request.memory ?? '',
        externalNotes: request.externalNotes,
        onProgress: request.onProgress,
        onInterim: canonical.stream && hooks.onText ? (text) => { streamedInterim = true; hooks.onText(text); } : null,
      });
      // Once anything has been streamed, the gateway expects the answer through the same hook.
      const callable = canonical.toolChoice === 'none' ? [] : canonical.tools ?? [];
      const text = normalizeToolReply(result?.text ?? '', callable);
      if (streamedInterim) hooks.onText(text);
      this.lastError = null;
      return { text };
    } catch (error) {
      if (isAbort(error)) throw error;
      const mapped = toProviderError(error, prompt);
      if (mapped.code === 'captcha_required' || mapped.code === 'usage_limit_reached' || mapped.code === 'session_expired') {
        this.lastError = mapped;
      }
      throw mapped;
    }
  }

  newChat() {
    if (!this._ask) newBrowserChat();
  }

  /** The saved auto NID count, or null when it has not been learned yet. */
  nidCount() {
    return readNidLimit(this.nidStateFile);
  }

  liveNidCount() {
    return liveNidCount();
  }

  clearNidCount() {
    clearNidLimit(this.nidStateFile);
  }

  async dispose() {
    if (!this._ask) await disposeBrowser();
  }
}
