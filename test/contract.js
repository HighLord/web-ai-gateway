import assert from 'node:assert/strict';
import { ADAPTER_STATES } from '../src/adapters/baseAdapter.js';

/**
 * Behaviour every adapter must have. Run it from a test file with a factory that returns an adapter
 * wired to a mock transport (never the live provider).
 */
export function assertAdapterShape(adapter, config) {
  assert.equal(typeof adapter.id, 'string');
  assert.ok(adapter.id.length > 0);
  assert.equal(typeof adapter.capabilities.nativeStreaming, 'boolean');
  assert.ok(['native', 'status', 'none'].includes(adapter.capabilities.reasoning));
  assert.ok(Number.isInteger(adapter.capabilities.maxConcurrency) && adapter.capabilities.maxConcurrency >= 1);

  const models = adapter.models(config);
  assert.ok(Array.isArray(models));
  for (const model of models) assert.equal(typeof model.id, 'string');

  const status = adapter.status(config, {});
  assert.ok(ADAPTER_STATES.includes(status.state), `invalid state: ${status.state}`);
  assert.equal(typeof status.detail, 'string');
  if (status.state === 'needs_auth') assert.equal(typeof status.action, 'string', 'needs_auth must say what to do');
  assert.equal(typeof adapter.dispose, 'function');
}

export function completionRequest(text, overrides = {}) {
  return {
    model: 'm', providerModel: {}, prompt: `User: ${text}`, part: { index: 0, total: 1, isFinal: true }, sessionId: 's',
    config: {}, secrets: {}, wantsReasoning: false,
    canonical: { messages: [{ role: 'user', text }], tools: [] },
    ...overrides,
  };
}
