import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SecretsStore } from '../src/secretsStore.js';

function makeStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secrets-'));
  const file = path.join(dir, 'data', 'secrets.json');
  return { store: new SecretsStore(file), file, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('values can be set, read back by the server, and cleared', () => {
  const { store, cleanup } = makeStore();
  try {
    store.merge('copilot', { token: 't', oid: 'o', tid: 'x' });
    assert.deepEqual(store.get('copilot'), { token: 't', oid: 'o', tid: 'x' });
    store.merge('copilot', { token: null, oid: '' });
    assert.deepEqual(store.get('copilot'), { tid: 'x' });
  } finally { cleanup(); }
});

test('describe() reports which fields are set and never their values', () => {
  const { store, cleanup } = makeStore();
  try {
    store.merge('copilot', { token: 'super-secret' });
    const description = store.describe();
    assert.equal(description.copilot.find((field) => field.name === 'token').configured, true);
    assert.equal(description.copilot.find((field) => field.name === 'oid').configured, false);
    assert.equal(JSON.stringify(description).includes('super-secret'), false);
  } finally { cleanup(); }
});

test('unknown scopes, unknown fields, bad types and the redaction placeholder are rejected', () => {
  const { store, cleanup } = makeStore();
  try {
    assert.throws(() => store.merge('nope', {}), /Unknown secrets scope/);
    assert.throws(() => store.merge('copilot', { password: 'x' }), /not allowed/);
    assert.throws(() => store.merge('copilot', { token: { a: 1 } }), /string, number or boolean/);
    assert.throws(() => store.merge('copilot', { token: '[configured]' }), /placeholder/);
  } finally { cleanup(); }
});

test('the secrets file is private to the owner', { skip: process.platform === 'win32' }, () => {
  const { store, file, cleanup } = makeStore();
  try {
    store.merge('copilot', { token: 't' });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  } finally { cleanup(); }
});

test('a corrupt secrets file is never overwritten', () => {
  const { store, file, cleanup } = makeStore();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{ not json');
    assert.throws(() => store.merge('copilot', { token: 't' }), /unreadable/);
    assert.equal(fs.readFileSync(file, 'utf8'), '{ not json');
  } finally { cleanup(); }
});

test('the gateway key prefers the environment variable', () => {
  const { store, cleanup } = makeStore();
  const previous = process.env.WEBAPPS_AI_API_KEY;
  try {
    delete process.env.WEBAPPS_AI_API_KEY;
    assert.equal(store.gatewayKey(), '');
    store.merge('gateway', { apiKey: 'from-file' });
    assert.equal(store.gatewayKey(), 'from-file');
    process.env.WEBAPPS_AI_API_KEY = 'from-env';
    assert.equal(store.gatewayKey(), 'from-env');
  } finally {
    if (previous === undefined) delete process.env.WEBAPPS_AI_API_KEY; else process.env.WEBAPPS_AI_API_KEY = previous;
    cleanup();
  }
});

test('the extension token is generated once and stays stable', () => {
  const { store, cleanup } = makeStore();
  try {
    const first = store.ensureExtensionToken();
    assert.match(first, /^[0-9a-f]{48}$/);
    assert.equal(store.ensureExtensionToken(), first);
  } finally { cleanup(); }
});
