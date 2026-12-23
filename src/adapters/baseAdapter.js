import { ProviderError } from '../errors.js';

export const ADAPTER_STATES = Object.freeze(['ready', 'needs_auth', 'degraded', 'unavailable']);

/**
 * The only interface the gateway knows. An adapter sends text to one provider and streams text back.
 *
 *   capabilities  { nativeStreaming, reasoning: 'native'|'status'|'none', maxConcurrency }
 *   models(config)             -> [{ id, displayName, ... }]
 *   status(config, secrets)    -> { state, detail, action? }   state is one of ADAPTER_STATES
 *   complete(request, hooks, signal) -> { text }
 *       request: { model, providerModel, prompt, part: { index, total, isFinal }, sessionId,
 *                  config, secrets, canonical, wantsReasoning }
 *       hooks:   { onText(delta), onReasoning(delta) }  call onText as text arrives if streaming natively
 *   dispose()                  -> release browsers, sockets, timers
 *
 * Adapters throw ProviderError (see errors.js) and honour `signal` (abort = client disconnected).
 */
export class BaseAdapter {
  constructor(id, capabilities = {}) {
    this.id = id;
    this.capabilities = { nativeStreaming: false, reasoning: 'none', maxConcurrency: 1, ...capabilities };
  }

  models(config) {
    return config?.models ?? [];
  }

  status() {
    return { state: 'unavailable', detail: 'Provider transport is not configured' };
  }

  async complete() {
    throw new ProviderError('transport_not_implemented', `${this.id}: transport is not implemented yet`, { provider: this.id });
  }

  async dispose() {}
}
