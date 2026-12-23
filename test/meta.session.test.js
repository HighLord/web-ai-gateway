import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSessionFromCapture, isLoggedInSession } from '../src/adapters/metaai/session.js';
import { MetaAdapter } from '../src/adapters/metaaiAdapter.js';
import { RequestError } from '../src/errors.js';
import { assertAdapterShape, completionRequest } from './contract.js';
import { buildMetaCapture } from './mocks/metaCapture.js';

test('a capture yields every credential and setting the transport will need', () => {
  const capture = buildMetaCapture();
  const session = buildSessionFromCapture(capture, 1700000000);
  assert.deepEqual(session, {
    token: 'synthetic-meta-token', userId: '1000000000000001', deviceToken: 'device-token-synthetic', keyName: 'Abra Web Main Key',
    modeName: 'mode_thinking', modeId: 1001, dpr: 1.25, userAgent: 'Mozilla/5.0 (Synthetic) TestBrowser/1.0', timezone: 'Africa/Lagos',
    appId: '1522763855472543', capturedAt: 1700000000,
  });
});

test('signed-in and signed-out sessions are told apart by the key name', () => {
  assert.equal(isLoggedInSession(buildSessionFromCapture(buildMetaCapture())), true);
  const out = buildSessionFromCapture(buildMetaCapture({ keyName: 'Abra Web Temp User Key', modeName: 'mode_ecto_logged_out', modeId: null }));
  assert.equal(isLoggedInSession(out), false);
  assert.equal(out.modeId, undefined, 'absent optional values are dropped, not stored as blanks');
});

test('missing optional parts fall back to safe defaults', () => {
  const session = buildSessionFromCapture(buildMetaCapture({ omit: ['timezone'] }));
  assert.equal(session.timezone, 'UTC');
  assert.equal(buildSessionFromCapture(buildMetaCapture({ dpr: 0 })).dpr, 1);
});

test('rejections explain what is wrong, as 400s, without echoing the token', () => {
  const good = buildMetaCapture();
  const cases = [
    [{ ...good, url: 'wss://example.com/ws/clippy?Authorization=x' }, /must start with wss:\/\/gateway\.meta\.ai/],
    [{ ...good, url: 'not a url' }, /gateway WebSocket URL/],
    [{ ...good, url: 'wss://gateway.meta.ai/ws/clippy?x-dgw-appid=1' }, /no Authorization/],
    [{ ...good, frames: [] }, /non-empty array/],
    [{ ...good, frames: undefined }, /non-empty array/],
    [{ ...good, frames: [good.frames[0]] }, /no sent chat message/],
    [{ ...good, frames: ['AAAAAA=='] }, /no sent chat message/],
    [buildMetaCapture({ omit: ['device'] }), /user id and the device token|device token/],
    [buildMetaCapture({ omit: ['user'] }), /device token|user id/],
  ];
  for (const [input, message] of cases) {
    assert.throws(() => buildSessionFromCapture(input), (error) => error instanceof RequestError && error.status === 400 && message.test(error.message) && !error.message.includes('synthetic-meta-token'), String(message));
  }
});

test('a corrupt chat payload is reported as an unexpected format, not a crash', () => {
  const good = buildMetaCapture();
  const corrupt = Buffer.from(good.frames[1], 'base64');
  corrupt[corrupt.length - 8] ^= 0xff;
  const frames = [Buffer.from(corrupt).toString('base64')];
  assert.throws(() => buildSessionFromCapture({ url: good.url, frames }), (error) => error instanceof RequestError && error.status === 400);
});

test('the Meta adapter satisfies the contract; status follows the session', async () => {
  const adapter = new MetaAdapter();
  assertAdapterShape(adapter, { models: [{ id: 'meta-ai' }] });
  assert.equal(adapter.status({}, {}).state, 'needs_auth');
  assert.match(adapter.status({}, {}).action, /meta\.ai/);

  const secrets = adapter.ingestSession(buildMetaCapture());
  const status = adapter.status({}, secrets);
  assert.equal(status.state, 'ready');
  assert.equal(status.loggedIn, true);

  await assert.rejects(adapter.complete(completionRequest('hi', { secrets: {} })), (error) => error.code === 'provider_auth_required');
});
