import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR_FOR_TESTS } from './serverImport.js';
import { decodeChatToken, parseOidTidFromUrl, sourceFromInitiator, captureCopilotFromRequest, validateMetaCapture, metaDedupeKey } from '../extension/lib/capture.js';
import { decidePairing, trustedOrigins } from '../extension/lib/pairing.js';
import { describeProvider, describePairing, ago, PROVIDERS } from '../extension/lib/describe.js';
import { fakeJwt, fakeJwe } from './mocks/chathub.js';
import { buildMetaCapture } from './mocks/metaCapture.js';

const extensionDir = path.join(ROOT_DIR_FOR_TESTS, 'extension');
const readFile = (name) => fs.readFileSync(path.join(extensionDir, name), 'utf8');
const manifest = JSON.parse(readFile('manifest.json'));
const MATCH_PATTERN = /^(\*|https?|wss?):\/\/(\*|\*\.[^*/]+|[^*/]+)\/.*$/;
const OID = '0a1b2c3d-1111-4222-8333-444455556666';
const TID = '9f8e7d6c-aaaa-4bbb-8ccc-ddddeeeeffff';
const jwt = (extra = {}) => fakeJwt({ oid: OID, tid: TID, exp: Math.floor(Date.now() / 1000) + 3600, upn: 'a@b.com', ...extra });

// ------------------------------------------------------------------ manifest

test('REGRESSION: no extension file contains Markdown link syntax inside URLs', () => {
  for (const name of ['manifest.json', 'background.js', 'popup.html', 'popup.js', 'lib/client.js', 'lib/pairing.js']) {
    assert.doesNotMatch(readFile(name), /\]\(https?:|\[https?:/, `${name} contains a Markdown-style link`);
  }
});

test('every host permission and content-script match is a valid match pattern', () => {
  const patterns = [...manifest.host_permissions, ...manifest.content_scripts.flatMap((script) => script.matches)];
  for (const pattern of patterns) assert.match(pattern, MATCH_PATTERN, `invalid match pattern: ${pattern}`);
});

test('permissions are minimal: no cookies, no tabs, no <all_urls>, nothing beyond the sites it needs', () => {
  assert.deepEqual([...manifest.permissions].sort(), ['alarms', 'storage', 'webRequest']);
  const hosts = manifest.host_permissions.join(' ');
  assert.doesNotMatch(hosts, /<all_urls>|\*:\/\/\*\//);
  for (const expected of ['wss://substrate.office.com/*', 'wss://gateway.meta.ai/*', 'https://copilot.cloud.microsoft/*', 'http://127.0.0.1/*']) assert.ok(manifest.host_permissions.includes(expected), expected);
});

test('every file the manifest names exists, and the Meta hook runs in the page world at document start', () => {
  const files = [manifest.background.service_worker, manifest.action.default_popup, ...manifest.content_scripts.flatMap((script) => script.js)];
  for (const file of files) assert.ok(fs.existsSync(path.join(extensionDir, file)), `${file} is missing`);
  const hook = manifest.content_scripts.find((script) => script.js.includes('content/meta-hook.js'));
  assert.equal(hook.world, 'MAIN');
  assert.equal(hook.run_at, 'document_start');
  assert.equal(manifest.content_scripts.find((script) => script.js.includes('content/dashboard.js')).world, undefined, 'the dashboard script must stay isolated');
  assert.equal(manifest.background.type, 'module');
});

// ------------------------------------------------------------------ capture

test('tokens are recognised as JWT, encrypted JWE, or neither', () => {
  assert.equal(decodeChatToken(jwt()).format, 'jwt');
  assert.equal(decodeChatToken(fakeJwe()), null, 'a JWE with an undecodable header is not accepted');
  const header = Buffer.from(JSON.stringify({ alg: 'dir', enc: 'A256GCM' })).toString('base64url');
  assert.equal(decodeChatToken(`${header}..iv.cipher.tag`).format, 'jwe');
  assert.equal(decodeChatToken(fakeJwt({ oid: 'x' })), null, 'a JWT without tid and exp is not a Chathub token');
  assert.equal(decodeChatToken('plain'), null);
});

test('oid and tid are read from the Chathub URL path only when they look like GUIDs', () => {
  assert.deepEqual(parseOidTidFromUrl(new URL(`wss://x/m365Copilot/Chathub/${OID}@${TID}?a=1`)), { oid: OID, tid: TID });
  assert.equal(parseOidTidFromUrl(new URL('wss://x/m365Copilot/Chathub/short@ids')), null);
  assert.equal(parseOidTidFromUrl(new URL('wss://x/m365Copilot/Chathub')), null);
});

test('the site comes from the request initiator, defaulting to the enterprise site', () => {
  assert.equal(sourceFromInitiator({ initiator: 'https://copilot.com' }), 'copilot.com');
  assert.equal(sourceFromInitiator({ initiator: 'https://www.copilot.com' }), 'copilot.com');
  assert.equal(sourceFromInitiator({ initiator: 'https://copilot.cloud.microsoft' }), 'copilot.cloud.microsoft');
  assert.equal(sourceFromInitiator({}), 'copilot.cloud.microsoft');
  assert.equal(sourceFromInitiator({ initiator: 'https://evilcopilot.com.attacker.io' }), 'copilot.cloud.microsoft');
});

test('only the Chathub handshake is captured; other substrate calls and bad tokens are ignored', () => {
  const token = jwt();
  const handshake = { url: `wss://substrate.office.com/m365Copilot/Chathub/${OID}@${TID}?access_token=${token}&x=1`, initiator: 'https://copilot.cloud.microsoft' };
  assert.deepEqual(captureCopilotFromRequest(handshake), { token, oid: OID, tid: TID, source: 'copilot.cloud.microsoft' });
  assert.equal(captureCopilotFromRequest({ ...handshake, url: handshake.url.replace('Chathub', 'search') }), null);
  assert.equal(captureCopilotFromRequest({ ...handshake, url: `wss://evil.example/m365Copilot/Chathub/${OID}@${TID}?access_token=${token}` }), null);
  assert.equal(captureCopilotFromRequest({ ...handshake, url: `wss://substrate.office.com/m365Copilot/Chathub/${OID}@${TID}?access_token=garbage` }), null);
  assert.equal(captureCopilotFromRequest({ ...handshake, url: `wss://substrate.office.com/m365Copilot/Chathub/${OID}@${TID}` }), null);
  assert.equal(captureCopilotFromRequest({ url: 'not a url' }), null);
});

test('Meta captures are validated before they are forwarded', () => {
  const good = buildMetaCapture();
  assert.deepEqual(validateMetaCapture({ url: good.url, frames: good.frames }), { url: good.url, frames: good.frames });
  assert.equal(validateMetaCapture({ url: 'wss://evil.example/ws/clippy', frames: good.frames }), null);
  assert.equal(validateMetaCapture({ url: good.url, frames: [] }), null);
  assert.equal(validateMetaCapture({ url: good.url, frames: ['not base64!!'] }), null);
  assert.equal(validateMetaCapture({ url: good.url, frames: Array(17).fill('AAAA') }), null);
  assert.equal(validateMetaCapture(null), null);
  assert.equal(metaDedupeKey(good.url), good.token);
});

// ------------------------------------------------------------------ pairing rules

test('pairing: default server origins pair silently; other loopback origins wait for approval; everything else is rejected', () => {
  const decide = (claimedOrigin, senderOrigin = claimedOrigin, configuredServerUrl = 'http://127.0.0.1:8089') => decidePairing({ claimedOrigin, senderOrigin, configuredServerUrl });
  assert.equal(decide('http://127.0.0.1:8089'), 'auto');
  assert.equal(decide('http://localhost:8089'), 'auto');
  assert.equal(decide('http://127.0.0.1:3000'), 'pending', 'an unfamiliar local app must be approved by the user');
  assert.equal(decide('http://127.0.0.1:3000', undefined, 'http://127.0.0.1:3000'), 'auto', 'a configured server stays trusted');
  assert.equal(decide('http://127.0.0.1:8089', 'http://127.0.0.1:3000'), 'reject', 'a page lying about its origin');
  assert.equal(decide('https://127.0.0.1:8089'), 'reject');
  assert.equal(decide('http://evil.example:8089'), 'reject');
  assert.equal(decide('http://127.0.0.1.evil.example:8089'), 'reject');
  assert.equal(decide('', ''), 'reject');
  assert.equal(decide('not a url'), 'reject');
  assert.ok(trustedOrigins('garbage').has('http://127.0.0.1:8089'));
});

// ------------------------------------------------------------------ popup text

test('popup wording follows the real state', () => {
  const [copilot] = PROVIDERS;
  const now = 10_000_000;
  assert.equal(describeProvider(copilot, undefined, false, now).state, 'blocked');
  assert.match(describeProvider(copilot, undefined, true, now).text, /Open Copilot and start a chat/);
  assert.equal(describeProvider(PROVIDERS[1], undefined, true, now).state, 'waiting');
  const connected = describeProvider(copilot, { capturedAt: now - 1, ok: true, pushedAt: now - 5 * 60_000 }, true, now);
  assert.deepEqual([connected.state, connected.text], ['connected', 'Connected. Session sent 5 min ago.']);
  const problem = describeProvider(copilot, { capturedAt: now - 1000, ok: false, detail: 'Server answered HTTP 401' }, true, now);
  assert.equal(problem.state, 'problem');
  assert.match(problem.text, /not delivered: Server answered HTTP 401/);
  assert.equal(ago(0, 30_000), 'just now');
  assert.equal(ago(0, 2 * 3_600_000), '2 h ago');
  assert.equal(describePairing({ pendingPairOrigin: 'http://127.0.0.1:3000' }).state, 'pending');
  assert.equal(describePairing({ paired: true, serverUrl: 'http://127.0.0.1:8089' }).state, 'paired');
  assert.equal(describePairing({ paired: false }).state, 'unpaired');
});
