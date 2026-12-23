import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { load, validate, redact, saveConfig, REDACTED_PLACEHOLDER, matchesAlias } from '../src/configLoader.js';
import { makeSandbox } from './helpers.js';
import { ROOT_DIR_FOR_TESTS } from './serverImport.js';

test('shipped configuration validates', () => {
  const state = load(ROOT_DIR_FOR_TESTS);
  assert.equal(validate(state.global, state.providers), true);
});

test('shipped configuration contains no credentials and the real Copilot Chathub URL', () => {
  const state = load(ROOT_DIR_FOR_TESTS);
  assert.equal(state.global.apiKey, undefined);
  for (const config of Object.values(state.providers)) assert.equal(config.session, undefined);
  assert.equal(state.providers.copilot.chathubBaseUrl, 'wss://substrate.office.com/m365Copilot/Chathub');
});

test('rejects invalid ports', () => {
  const state = load(ROOT_DIR_FOR_TESTS);
  for (const port of [0, -1, 65536, 80.5, '8089']) {
    assert.throws(() => validate({ ...state.global, port }, state.providers), /Port must be/);
  }
});

test('a non-loopback host requires a gateway key', () => {
  const state = load(ROOT_DIR_FOR_TESTS);
  const exposed = { ...state.global, host: '0.0.0.0' };
  assert.throws(() => validate(exposed, state.providers), /gateway API key/);
  assert.equal(validate(exposed, state.providers, { hasGatewayKey: true }), true);
});

test('rejects duplicate model ids across providers', () => {
  const state = load(ROOT_DIR_FOR_TESTS);
  const providers = structuredClone(state.providers);
  providers.metaai.models.push({ id: 'copilot' });
  assert.throws(() => validate(state.global, providers), /Ambiguous or missing model ID: copilot/);
});

test('rejects a default model, alias target or policy that does not exist', () => {
  const state = load(ROOT_DIR_FOR_TESTS);
  assert.throws(() => validate({ ...state.global, defaultModel: 'nope' }, state.providers), /defaultModel/);
  assert.throws(() => validate({ ...state.global, aliases: { 'claude-*': 'nope' } }, state.providers), /Alias/);
  assert.throws(() => validate({ ...state.global, unknownModelPolicy: 'guess' }, state.providers), /unknownModelPolicy/);
});

test('rejects credentials inside config files', () => {
  const state = load(ROOT_DIR_FOR_TESTS);
  const providers = structuredClone(state.providers);
  providers.copilot.session = { token: 'abc' };
  assert.throws(() => validate(state.global, providers), /holds credentials/);
  assert.throws(() => validate({ ...state.global, apiKey: 'k' }, state.providers), /holds credentials/);
});

test('REGRESSION: saving the redacted view of a config cannot overwrite a secret', () => {
  const state = load(ROOT_DIR_FOR_TESTS);
  const shownInDashboard = redact({ ...state.providers.copilot, apiKey: 'real-secret' });
  assert.equal(shownInDashboard.apiKey, REDACTED_PLACEHOLDER);
  assert.throws(() => validate(state.global, { ...state.providers, copilot: shownInDashboard }), /placeholder/);
});

test('saveConfig writes atomically and returns the new state', () => {
  const sandbox = makeSandbox();
  try {
    const state = load(sandbox.root);
    const next = saveConfig('config', { ...state.global, port: 9100 }, { root: sandbox.root });
    assert.equal(next.global.port, 9100);
    assert.equal(JSON.parse(fs.readFileSync(path.join(sandbox.root, 'config.json'), 'utf8')).port, 9100);
    assert.equal(fs.existsSync(path.join(sandbox.root, 'config.json.tmp')), false);
  } finally {
    sandbox.cleanup();
  }
});

test('saveConfig refuses invalid settings and leaves the file untouched', () => {
  const sandbox = makeSandbox();
  try {
    const before = fs.readFileSync(path.join(sandbox.root, 'config.json'), 'utf8');
    const state = load(sandbox.root);
    assert.throws(() => saveConfig('config', { ...state.global, port: 99999 }, { root: sandbox.root }), /Port must be/);
    assert.throws(() => saveConfig('unknown-provider', {}, { root: sandbox.root }), /Unknown configuration/);
    assert.equal(fs.readFileSync(path.join(sandbox.root, 'config.json'), 'utf8'), before);
  } finally {
    sandbox.cleanup();
  }
});

test('alias patterns support * and nothing else', () => {
  assert.equal(matchesAlias('claude-*', 'claude-sonnet-4'), true);
  assert.equal(matchesAlias('claude-*', 'gpt-4'), false);
  assert.equal(matchesAlias('gpt-4.1', 'gpt-4x1'), false);
  assert.equal(matchesAlias('*', 'anything'), true);
});

test('shipped defaults: copilot is the default model, the echo test provider is off, strict ports', () => {
  const state = load(ROOT_DIR_FOR_TESTS);
  assert.equal(state.global.defaultModel, 'copilot');
  assert.equal(state.global.unknownModelPolicy, 'default');
  assert.equal(state.providers.echo.enabled, false);
  assert.equal(state.global.host, '127.0.0.1');
  assert.equal(state.global.port, 8089);
  assert.deepEqual(state.global.aliases, {});
});

test('provider options are validated: limits, prompt budget, instructions', () => {
  const state = load(ROOT_DIR_FOR_TESTS);
  const withCopilot = (patch) => ({ ...state.providers, copilot: { ...state.providers.copilot, ...patch } });
  assert.throws(() => validate(state.global, withCopilot({ limits: { maxConcurrent: -1 } })), /limits\.maxConcurrent/);
  assert.throws(() => validate(state.global, withCopilot({ limits: { speed: 3 } })), /limits\.speed/);
  assert.throws(() => validate(state.global, withCopilot({ promptBudgetChars: 0 })), /promptBudgetChars/);
  assert.throws(() => validate(state.global, withCopilot({ instructions: 5 })), /instructions/);
  assert.throws(() => validate({ ...state.global, instructions: 5 }, state.providers), /instructions/);
  assert.equal(validate(state.global, withCopilot({ promptBudgetChars: 50000, instructions: 'x', limits: { maxConcurrent: 2 } })), true);
  const withGoogle = (patch) => ({ ...state.providers, googleai: { ...state.providers.googleai, ...patch } });
  assert.throws(() => validate(state.global, withGoogle({ aimodeUrl: 'aimode' })), /aimodeUrl/);
  assert.throws(() => validate(state.global, withGoogle({ headless: 'yes' })), /headless/);
  assert.throws(() => validate(state.global, withGoogle({ turnTimeoutMs: 0 })), /turnTimeoutMs/);
  assert.equal(validate(state.global, withGoogle({ extraUnknown: true })), true);
});
