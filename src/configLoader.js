import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const REDACTED_PLACEHOLDER = '[configured]';
export const UNKNOWN_MODEL_POLICIES = ['default', 'strict'];

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const PROVIDER_CONFIG_PATH = /^configs\/[a-z0-9_-]+\.json$/;
// Matches key names that would hold a credential; checked only against string values.
const SECRET_LIKE_KEY = /token|secret|password|api[-_]?key|cookie/i;
const MIN_PORT = 1;
const MAX_PORT = 65535;

/** A configuration the user can fix; surfaces as HTTP 400, never 500. */
export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
    this.status = 400;
    this.type = 'invalid_request_error';
    this.code = 'invalid_config';
  }
}

export function isLoopbackHost(host) {
  return LOOPBACK_HOSTS.has(host);
}

function readJson(root, relativePath) {
  return JSON.parse(fs.readFileSync(path.join(root, relativePath), 'utf8'));
}

/** Loads config.json plus every provider mini-config it lists. */
export function load(root = ROOT) {
  const global = readJson(root, 'config.json');
  const providers = {};
  for (const entry of global.endpoints ?? []) {
    const relativePath = String(entry.configFile ?? '').replace(/^\.\//, '');
    if (!PROVIDER_CONFIG_PATH.test(relativePath)) {
      throw new ConfigError(`Invalid provider config path: ${entry.configFile}`);
    }
    providers[entry.provider] = readJson(root, relativePath);
  }
  return { global, providers, root };
}

function findSecretLikeValues(value, trail = '') {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => findSecretLikeValues(item, `${trail}[${index}]`));
  }
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, inner]) => {
      const here = trail ? `${trail}.${key}` : key;
      if (typeof inner === 'string' && inner !== '' && SECRET_LIKE_KEY.test(key)) return [here];
      return findSecretLikeValues(inner, here);
    });
  }
  return [];
}

function assertNoSecretsOrPlaceholders(settings, label) {
  const json = JSON.stringify(settings);
  if (json.includes(REDACTED_PLACEHOLDER)) {
    throw new ConfigError(`${label} contains the redacted placeholder "${REDACTED_PLACEHOLDER}"; refusing to save it`);
  }
  const leaked = findSecretLikeValues(settings);
  if (leaked.length) {
    throw new ConfigError(`${label} holds credentials (${leaked.join(', ')}). Save credentials through /api/secrets, not config files.`);
  }
}

function globToRegExp(pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

export function matchesAlias(pattern, modelName) {
  return globToRegExp(pattern).test(modelName);
}

function collectModelIds(providers, { enabledOnly }) {
  return Object.values(providers)
    .filter((config) => !enabledOnly || config.enabled !== false)
    .flatMap((config) => (config.models ?? []).map((model) => model.id));
}

const LIMIT_KEYS = ['maxConcurrent', 'minIntervalMs', 'maxQueueLength'];

function assertProviderOptions(name, config) {
  if (config.promptBudgetChars !== undefined && !(Number.isInteger(config.promptBudgetChars) && config.promptBudgetChars > 0)) {
    throw new ConfigError(`${name}: promptBudgetChars must be a positive integer`);
  }
  if (config.instructions !== undefined && typeof config.instructions !== 'string') {
    throw new ConfigError(`${name}: instructions must be a string`);
  }
  if (config.chathubBaseUrl !== undefined && !/^wss?:\/\//.test(config.chathubBaseUrl)) {
    throw new ConfigError(`${name}: chathubBaseUrl must start with wss:// (or ws:// for a local test server)`);
  }
  if (config.aimodeUrl !== undefined && !/^https?:\/\//.test(config.aimodeUrl)) {
    throw new ConfigError(`${name}: aimodeUrl must be an http(s) URL`);
  }
  if (config.headless !== undefined && typeof config.headless !== 'boolean') {
    throw new ConfigError(`${name}: headless must be a boolean`);
  }
  if (config.turnTimeoutMs !== undefined && !(Number.isInteger(config.turnTimeoutMs) && config.turnTimeoutMs > 0)) {
    throw new ConfigError(`${name}: turnTimeoutMs must be a positive integer`);
  }
  if (config.browserChannel !== undefined && typeof config.browserChannel !== 'string') {
    throw new ConfigError(`${name}: browserChannel must be a string`);
  }
  if (config.locale !== undefined && typeof config.locale !== 'string') {
    throw new ConfigError(`${name}: locale must be a string`);
  }
  if (config.timezone !== undefined && typeof config.timezone !== 'string') {
    throw new ConfigError(`${name}: timezone must be a string`);
  }
  if (config.gatewayUrl !== undefined && !/^wss?:\/\//.test(config.gatewayUrl)) {
    throw new ConfigError(`${name}: gatewayUrl must start with wss:// (or ws:// for a local test server)`);
  }
  for (const [key, value] of Object.entries(config)) {
    if (!key.endsWith('Pattern') || typeof value !== 'string') continue;
    try { new RegExp(value); } catch { throw new ConfigError(`${name}: ${key} is not a valid regular expression`); }
  }
  for (const [modeId, mode] of Object.entries(config.modes ?? {})) {
    if (typeof mode?.tone !== 'string' || !mode.tone) throw new ConfigError(`${name}: modes.${modeId}.tone must be a non-empty string`);
    if (mode.timeoutMs !== undefined && !(Number.isInteger(mode.timeoutMs) && mode.timeoutMs > 0)) {
      throw new ConfigError(`${name}: modes.${modeId}.timeoutMs must be a positive integer`);
    }
  }
  for (const [key, value] of Object.entries(config.limits ?? {})) {
    if (!LIMIT_KEYS.includes(key) || !Number.isInteger(value) || value < 0) {
      throw new ConfigError(`${name}: limits.${key} must be a non-negative integer (allowed: ${LIMIT_KEYS.join(', ')})`);
    }
  }
}

/** Throws a descriptive Error when the configuration cannot be used. */
export function validate(global, providers, { hasGatewayKey = false } = {}) {
  if (!Number.isInteger(global.port) || global.port < MIN_PORT || global.port > MAX_PORT) {
    throw new ConfigError(`Port must be an integer between ${MIN_PORT} and ${MAX_PORT}`);
  }
  if (!isLoopbackHost(global.host) && !hasGatewayKey) {
    throw new ConfigError('A non-loopback host requires a gateway API key');
  }
  if (!Array.isArray(global.endpoints)) throw new ConfigError('Missing endpoints');
  const policy = global.unknownModelPolicy ?? 'default';
  if (!UNKNOWN_MODEL_POLICIES.includes(policy)) {
    throw new ConfigError(`unknownModelPolicy must be one of: ${UNKNOWN_MODEL_POLICIES.join(', ')}`);
  }
  if (global.maxBodyBytes !== undefined && !(Number.isInteger(global.maxBodyBytes) && global.maxBodyBytes > 0)) {
    throw new ConfigError('maxBodyBytes must be a positive integer');
  }

  if (global.instructions !== undefined && typeof global.instructions !== 'string') {
    throw new ConfigError('instructions must be a string');
  }

  const seen = new Set();
  for (const [name, config] of Object.entries(providers)) {
    assertProviderOptions(name, config);
    if (!Array.isArray(config.models)) throw new ConfigError('Provider models must be an array');
    for (const model of config.models) {
      if (!model.id || seen.has(model.id)) throw new ConfigError(`Ambiguous or missing model ID: ${model.id}`);
      seen.add(model.id);
    }
  }

  const enabledIds = new Set(collectModelIds(providers, { enabledOnly: true }));
  if (global.defaultModel && !enabledIds.has(global.defaultModel)) {
    throw new ConfigError(`defaultModel "${global.defaultModel}" is not served by any enabled provider`);
  }
  for (const [pattern, target] of Object.entries(global.aliases ?? {})) {
    if (!enabledIds.has(target)) throw new ConfigError(`Alias "${pattern}" points to unknown model "${target}"`);
  }

  assertNoSecretsOrPlaceholders(global, 'config.json');
  for (const [name, config] of Object.entries(providers)) {
    assertNoSecretsOrPlaceholders(config, `configs/${name}.json`);
  }
  return true;
}

/** Masks credential-looking values. Defence in depth: configs should not contain any. */
export function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [
        key,
        SECRET_LIKE_KEY.test(key) && typeof inner === 'string' ? (inner ? REDACTED_PLACEHOLDER : '') : redact(inner),
      ]),
    );
  }
  return value;
}

/** Validates then atomically writes one config file; returns the new state. */
export function saveConfig(name, settings, { root = ROOT, hasGatewayKey = false } = {}) {
  const current = load(root);
  const isGlobal = name === 'config';
  if (!isGlobal && !(name in current.providers)) throw new ConfigError(`Unknown configuration: ${name}`);

  const next = { ...current, global: isGlobal ? settings : current.global, providers: { ...current.providers } };
  if (!isGlobal) next.providers[name] = settings;
  validate(next.global, next.providers, { hasGatewayKey });

  const target = path.join(root, isGlobal ? 'config.json' : `configs/${name}.json`);
  const temporary = `${target}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`);
  fs.renameSync(temporary, target);
  return next;
}
