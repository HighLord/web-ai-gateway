import { matchesAlias } from './configLoader.js';

const DEFAULT_MODEL_KEYWORD = 'default';
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;

function routingError(status, code, message) {
  return Object.assign(new Error(message), { status, code, type: 'invalid_request_error' });
}

function enabledProviders(state) {
  return Object.entries(state.providers).filter(([, config]) => config.enabled !== false);
}

export function listModels(state) {
  return enabledProviders(state).flatMap(([provider, config]) =>
    (config.models ?? []).map((model) => ({
      id: model.id,
      object: 'model',
      created: 0,
      owned_by: provider,
      display_name: model.displayName ?? model.id,
    })),
  );
}

function findExact(state, modelId) {
  const matches = enabledProviders(state).filter(([, config]) => (config.models ?? []).some((model) => model.id === modelId));
  if (matches.length > 1) throw routingError(HTTP_BAD_REQUEST, 'ambiguous_model', `Ambiguous model ID: ${modelId}`);
  return matches[0] ? { provider: matches[0][0], config: matches[0][1] } : null;
}

function findAlias(state, requested) {
  const aliases = state.global.aliases ?? {};
  // Exact alias names win over wildcard patterns, then the longest pattern wins.
  const patterns = Object.keys(aliases).sort((a, b) => Number(b === requested) - Number(a === requested) || b.length - a.length);
  const hit = patterns.find((pattern) => matchesAlias(pattern, requested));
  return hit ? aliases[hit] : null;
}

/**
 * Resolution order: exact id -> alias rule -> default model (missing name, "default",
 * or an unknown name when unknownModelPolicy is "default").
 * `fallbackFrom` is set when a name was replaced by the default model.
 */
export function resolveModel(state, requestedId) {
  const requested = typeof requestedId === 'string' ? requestedId.trim() : '';
  const isDefaultRequest = requested === '' || requested === DEFAULT_MODEL_KEYWORD;

  if (!isDefaultRequest) {
    const exact = findExact(state, requested);
    if (exact) return { id: requested, ...exact, fallbackFrom: null };
    const aliasTarget = findAlias(state, requested);
    const aliased = aliasTarget ? findExact(state, aliasTarget) : null;
    if (aliased) return { id: aliasTarget, ...aliased, fallbackFrom: null, aliasedFrom: requested };
    if ((state.global.unknownModelPolicy ?? 'default') === 'strict') {
      throw routingError(HTTP_NOT_FOUND, 'model_not_found', `Unknown model ID: ${requested}`);
    }
  }

  const defaultId = state.global.defaultModel;
  const fallback = defaultId ? findExact(state, defaultId) : null;
  if (!fallback) {
    throw routingError(HTTP_NOT_FOUND, 'model_not_found', `Default model "${defaultId}" is not available; check the dashboard`);
  }
  return { id: defaultId, ...fallback, fallbackFrom: isDefaultRequest ? null : requested };
}

/** Merges global pipeline defaults with a provider's overrides (null overrides are ignored). */
export function pipelineOptions(state, provider) {
  const defaults = state.global.pipeline ?? {};
  const overrides = state.providers[provider]?.overrides ?? {};
  return Object.fromEntries(
    ['chunking', 'batchSteering'].map((key) => [key, { ...(defaults[key] ?? {}), ...(overrides[key] ?? {}) }]),
  );
}
