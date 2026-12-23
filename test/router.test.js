import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listModels, resolveModel, pipelineOptions } from '../src/router.js';

function makeState(globalOverrides = {}, providerOverrides = {}) {
  return {
    global: { defaultModel: 'copilot', unknownModelPolicy: 'default', aliases: {}, pipeline: { chunking: { enabled: false, wordsPerPart: 900 }, batchSteering: { enabled: true, handoffMs: 5000 } }, ...globalOverrides },
    providers: {
      copilot: { enabled: true, models: [{ id: 'copilot' }, { id: 'copilot-quick' }] },
      googleai: { enabled: true, models: [{ id: 'google-ai-mode' }], overrides: { chunking: { enabled: true, wordsPerPart: 600 }, batchSteering: null } },
      metaai: { enabled: true, models: [{ id: 'meta-ai' }] },
      ...providerOverrides,
    },
  };
}

test('exact model ids resolve to their provider', () => {
  const route = resolveModel(makeState(), 'google-ai-mode');
  assert.equal(route.provider, 'googleai');
  assert.equal(route.fallbackFrom, null);
});

test('alias rules route foreign model names; exact aliases beat wildcards', () => {
  const state = makeState({ aliases: { 'claude-*': 'copilot', 'claude-haiku-*': 'meta-ai' } });
  assert.equal(resolveModel(state, 'claude-sonnet-4').id, 'copilot');
  assert.equal(resolveModel(state, 'claude-haiku-4').id, 'meta-ai');
  assert.equal(resolveModel(state, 'claude-sonnet-4').aliasedFrom, 'claude-sonnet-4');
});

test('unknown names fall back to the default model and report what was requested', () => {
  const route = resolveModel(makeState(), 'claude-sonnet-4-20250514');
  assert.equal(route.id, 'copilot');
  assert.equal(route.fallbackFrom, 'claude-sonnet-4-20250514');
});

test('a missing name or the word "default" uses the default model without a fallback flag', () => {
  for (const name of [undefined, '', '  ', 'default']) {
    const route = resolveModel(makeState({ defaultModel: 'meta-ai' }), name);
    assert.equal(route.id, 'meta-ai');
    assert.equal(route.fallbackFrom, null);
  }
});

test('strict policy rejects unknown names with 404 model_not_found', () => {
  assert.throws(() => resolveModel(makeState({ unknownModelPolicy: 'strict' }), 'gpt-4'), (error) => error.status === 404 && error.code === 'model_not_found');
});

test('duplicate ids across enabled providers are rejected at request time too', () => {
  const state = makeState({}, { metaai: { enabled: true, models: [{ id: 'copilot' }] } });
  assert.throws(() => resolveModel(state, 'copilot'), (error) => error.status === 400 && error.code === 'ambiguous_model');
});

test('disabled providers are hidden and cannot be the fallback', () => {
  const state = makeState({}, { copilot: { enabled: false, models: [{ id: 'copilot' }] } });
  assert.deepEqual(listModels(state).map((model) => model.id), ['google-ai-mode', 'meta-ai']);
  assert.throws(() => resolveModel(state, 'anything'), (error) => error.status === 404);
});

test('pipeline options merge provider overrides over global defaults; null overrides are ignored', () => {
  const state = makeState();
  const google = pipelineOptions(state, 'googleai');
  assert.equal(google.chunking.enabled, true);
  assert.equal(google.chunking.wordsPerPart, 600);
  assert.equal(google.batchSteering.handoffMs, 5000);
  assert.equal(pipelineOptions(state, 'copilot').chunking.enabled, false);
});
