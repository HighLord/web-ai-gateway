import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { startServer, call } from './helpers.js';
import { ROOT_DIR_FOR_TESTS } from './serverImport.js';
import { createClient, NotPairedError } from '../extension/lib/client.js';
import { fakeJwt } from './mocks/chathub.js';
import { buildMetaCapture } from './mocks/metaCapture.js';

const OID = '0a1b2c3d-1111-4222-8333-444455556666';
const TID = '9f8e7d6c-aaaa-4bbb-8ccc-ddddeeeeffff';
const makeToken = (extra = {}) => fakeJwt({ oid: OID, tid: TID, exp: Math.floor(Date.now() / 1000) + 3600, upn: 'Dev@Example.com', ...extra });
const handshake = (token) => ({ url: `wss://substrate.office.com/m365Copilot/Chathub/${OID}@${TID}?access_token=${token}`, initiator: 'https://copilot.cloud.microsoft' });

/** chrome.storage semantics: get(key) returns only the keys that exist. */
function memoryStorage() {
  const areas = { local: {}, session: {} };
  const area = (name) => ({
    get: async (key) => Object.fromEntries((Array.isArray(key) ? key : [key]).filter((k) => k in areas[name]).map((k) => [k, structuredClone(areas[name][k])])),
    set: async (values) => { Object.assign(areas[name], structuredClone(values)); },
  });
  return { local: area('local'), session: area('session'), areas };
}

async function withServer(run) {
  const server = await startServer();
  try {
    const extensionToken = (await call(server.base, '/api/extension-token')).json.token;
    await run({ ...server, extensionToken });
  } finally {
    await server.stop();
  }
}

function makeClient(storage, { count } = {}) {
  const fetchImpl = (url, init) => { count?.(url); return fetch(url, init); };
  return createClient({ storage, fetchImpl, version: '0.5.0', newId: () => 'install-1' });
}

// ------------------------------------------------------------------ client <-> real server

test('a captured Copilot token is delivered and the server shows the session as ready', () => withServer(async ({ base, extensionToken }) => {
  const storage = memoryStorage();
  const client = makeClient(storage);
  await client.saveManualSettings({ serverUrl: base, extensionToken });
  const token = makeToken();
  assert.deepEqual(await client.pushCopilot({ token, oid: OID, tid: TID, source: 'copilot.cloud.microsoft' }), { ok: true });

  const health = (await call(base, '/api/health')).json;
  assert.equal(health.providers.copilot.state, 'ready');
  assert.equal(health.providers.copilot.email, 'dev@example.com');
  assert.equal(health.extension.captures.copilot.ok, true);
  assert.equal(JSON.stringify(health).includes(token), false);

  const status = await client.getStatus();
  assert.equal(status.paired, true);
  assert.equal(status.providers.copilot.ok, true);
  assert.equal(JSON.stringify(status).includes(token), false, 'the status shown in the popup never carries the token');
}));

test('the same token is not re-sent within the window; a new token is', () => withServer(async ({ base, extensionToken }) => {
  const calls = [];
  const client = makeClient(memoryStorage(), { count: (url) => url.endsWith('/extension/session') && calls.push(url) });
  await client.saveManualSettings({ serverUrl: base, extensionToken });
  const capture = (token) => ({ token, oid: OID, tid: TID, source: 'copilot.cloud.microsoft' });
  const first = makeToken();
  await client.pushCopilot(capture(first));
  assert.deepEqual(await client.pushCopilot(capture(first)), { skipped: true });
  assert.equal(calls.length, 1);
  await client.pushCopilot(capture(makeToken({ upn: 'other@example.com' })));
  assert.equal(calls.length, 2);
}));

test('captured tokens are never written to disk-backed extension storage', () => withServer(async ({ base, extensionToken }) => {
  const storage = memoryStorage();
  const client = makeClient(storage);
  await client.saveManualSettings({ serverUrl: base, extensionToken });
  const token = makeToken();
  await client.pushCopilot({ token, oid: OID, tid: TID, source: 'copilot.cloud.microsoft' });
  const meta = buildMetaCapture();
  await client.pushMeta({ url: meta.url, frames: meta.frames });

  const persisted = JSON.stringify(storage.areas.local);
  assert.equal(persisted.includes(token), false);
  assert.equal(persisted.includes(meta.token), false);
  assert.equal(persisted.includes(meta.url), false);
  assert.equal(JSON.stringify(storage.areas.session).includes(token), false, 'nothing is queued after a successful push');
}));

test('a captured Meta session (URL + first frames) is parsed by the server', () => withServer(async ({ base, extensionToken }) => {
  const client = makeClient(memoryStorage());
  await client.saveManualSettings({ serverUrl: base, extensionToken });
  const meta = buildMetaCapture();
  assert.deepEqual(await client.pushMeta({ url: meta.url, frames: meta.frames }), { ok: true });
  const provider = (await call(base, '/api/health')).json.providers.metaai;
  assert.equal(provider.loggedIn, true);
  assert.notEqual(provider.state, 'needs_auth');
}));

test('before pairing, captures are kept in memory and delivered once paired', () => withServer(async ({ base, extensionToken }) => {
  const storage = memoryStorage();
  const client = makeClient(storage);
  const capture = { token: makeToken(), oid: OID, tid: TID, source: 'copilot.cloud.microsoft' };
  const first = await client.pushCopilot(capture);
  assert.equal(first.ok, false);
  assert.match(first.error, /Not paired/);
  assert.ok(storage.areas.session['queued:copilot'], 'queued in memory-only session storage');
  assert.equal((await call(base, '/api/health')).json.providers.copilot.state, 'needs_auth');

  await client.saveManualSettings({ serverUrl: base, extensionToken });
  await client.heartbeat();
  assert.equal((await call(base, '/api/health')).json.providers.copilot.state, 'ready');
  assert.equal(storage.areas.session['queued:copilot'], null);
}));

test('an unreachable server fails cleanly, queues the capture, and recovers on the next heartbeat', () => withServer(async ({ base, extensionToken }) => {
  const client = makeClient(memoryStorage());
  await client.saveManualSettings({ serverUrl: 'http://127.0.0.1:1', extensionToken });
  const capture = { token: makeToken(), oid: OID, tid: TID, source: 'copilot.cloud.microsoft' };
  const failed = await client.pushCopilot(capture);
  assert.equal(failed.ok, false);
  assert.equal((await client.getStatus()).providers.copilot.ok, false);

  await client.saveManualSettings({ serverUrl: base });
  await client.heartbeat();
  assert.equal((await client.getStatus()).providers.copilot.ok, true);
  assert.equal((await call(base, '/api/health')).json.providers.copilot.state, 'ready');
}));

test('a wrong extension token shows the server\'s reason in the status', () => withServer(async ({ base }) => {
  const client = makeClient(memoryStorage());
  await client.saveManualSettings({ serverUrl: base, extensionToken: 'wrong' });
  const result = await client.pushCopilot({ token: makeToken(), oid: OID, tid: TID, source: 'copilot.cloud.microsoft' });
  assert.equal(result.ok, false);
  assert.match(result.error, /extension-token/);
  assert.equal(await client.heartbeat().then(() => 'ok', (error) => error.status), 401);
}));

test('heartbeats make the extension appear as connected', () => withServer(async ({ base, extensionToken }) => {
  const client = makeClient(memoryStorage());
  await client.saveManualSettings({ serverUrl: base, extensionToken });
  await client.heartbeat();
  const { extension } = (await call(base, '/api/health')).json;
  assert.equal(extension.connected, true);
  assert.equal(extension.extensions[0].id, 'install-1');
  assert.equal(extension.extensions[0].version, '0.5.0');
}));

test('heartbeat without pairing throws NotPairedError', async () => {
  await assert.rejects(makeClient(memoryStorage()).heartbeat(), NotPairedError);
});

test('an invalid token is reported by the server and shown, not retried forever', () => withServer(async ({ base, extensionToken }) => {
  const client = makeClient(memoryStorage());
  await client.saveManualSettings({ serverUrl: base, extensionToken });
  const result = await client.pushCopilot({ token: fakeJwt({ oid: 'x', tid: 'y', exp: 1 }), oid: '', tid: '', source: 'copilot.cloud.microsoft' });
  assert.equal(result.ok, true, 'a structurally valid token is accepted; Copilot itself decides later');
  const bad = await client.pushCopilot({ token: 'garbage', oid: '', tid: '', source: 'copilot.cloud.microsoft' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /does not look like a Copilot access token/);
}));

// ------------------------------------------------------------------ pairing

test('pairing: the default server pairs silently, others wait for approval, impostors are rejected', async () => {
  const storage = memoryStorage();
  const client = makeClient(storage);
  const request = (claimedOrigin, senderOrigin = claimedOrigin) => client.requestPairing({ claimedOrigin, senderOrigin, token: 'tok-1' });

  assert.deepEqual(await request('http://127.0.0.1:8089'), { result: 'paired' });
  assert.equal(storage.areas.local.extensionToken, 'tok-1');
  assert.equal(storage.areas.local.serverUrl, 'http://127.0.0.1:8089');

  assert.deepEqual(await request('http://127.0.0.1:9999'), { result: 'pending' });
  assert.equal(storage.areas.local.serverUrl, 'http://127.0.0.1:8089', 'unapproved pairing changes nothing');
  assert.equal((await client.getStatus()).pendingPairOrigin, 'http://127.0.0.1:9999');
  assert.equal(JSON.stringify(await client.getStatus()).includes('tok-1'), false);

  assert.deepEqual(await request('https://evil.example'), { result: 'rejected' });
  assert.deepEqual(await request('http://127.0.0.1:8089', 'http://127.0.0.1:9999'), { result: 'rejected' });
  assert.deepEqual(await client.requestPairing({ claimedOrigin: 'http://127.0.0.1:8089', senderOrigin: 'http://127.0.0.1:8089', token: '' }), { result: 'rejected' });

  assert.deepEqual(await client.approvePendingPairing(), { result: 'paired' });
  assert.equal(storage.areas.local.serverUrl, 'http://127.0.0.1:9999');
  assert.equal((await client.getStatus()).pendingPairOrigin, null);
  assert.deepEqual(await client.approvePendingPairing(), { result: 'none' });
});

test('a pending pairing can be dismissed', async () => {
  const client = makeClient(memoryStorage());
  await client.requestPairing({ claimedOrigin: 'http://localhost:7000', senderOrigin: 'http://localhost:7000', token: 't' });
  await client.dismissPendingPairing();
  assert.equal((await client.getStatus()).pendingPairOrigin, null);
});

// ------------------------------------------------------------------ content scripts, run for real in a sandbox

const scriptSource = (name) => fs.readFileSync(path.join(ROOT_DIR_FOR_TESTS, 'extension', 'content', name), 'utf8');

/** Objects built inside a vm sandbox have a different Object.prototype; compare them as plain data. */
const plain = (value) => JSON.parse(JSON.stringify(value));

function fakePage(origin) {
  const listeners = [];
  const posted = [];
  const window = {
    location: { origin },
    addEventListener: (type, handler) => { if (type === 'message') listeners.push(handler); },
    postMessage: (data, targetOrigin) => posted.push({ data, targetOrigin }),
  };
  window.window = window;
  return { window, posted, deliver: (data, { source = window, eventOrigin = origin } = {}) => listeners.forEach((listener) => listener({ data, source, origin: eventOrigin })) };
}

test('meta-hook: records the gateway URL and first chat frames, reports once, and never disturbs the page', () => {
  const page = fakePage('https://www.meta.ai');
  const sent = [];
  class PageSocket {
    static OPEN = 1;
    constructor(url) { this.url = url; }
    send(data) { sent.push({ url: this.url, data }); return 'sent'; }
  }
  page.window.WebSocket = PageSocket;
  vm.runInNewContext(scriptSource('meta-hook.js'), { window: page.window, Proxy, Reflect, ArrayBuffer, Uint8Array, String, btoa, Object });
  const Hooked = page.window.WebSocket;

  assert.notEqual(Hooked, PageSocket);
  assert.equal(Hooked.OPEN, 1, 'static members survive');
  const capture = buildMetaCapture();
  const socket = new Hooked(capture.url);
  assert.ok(socket instanceof PageSocket, 'instanceof still works');
  assert.ok(socket instanceof Hooked);

  const [headersFrame, dataFrame] = capture.frames.map((frame) => new Uint8Array(Buffer.from(frame, 'base64')));
  assert.equal(socket.send(headersFrame), 'sent', 'the page still gets the original return value');
  assert.equal(page.posted.length, 0, 'nothing is reported until the chat request is sent');
  socket.send(dataFrame.buffer.slice(dataFrame.byteOffset, dataFrame.byteOffset + dataFrame.byteLength));
  assert.equal(page.posted.length, 1);
  assert.deepEqual(plain(page.posted[0].data), { source: 'webappsai-meta-hook', type: 'capture', url: capture.url, frames: capture.frames });
  assert.equal(page.posted[0].targetOrigin, 'https://www.meta.ai');
  socket.send(dataFrame);
  assert.equal(page.posted.length, 1, 'reported only once per socket');
  assert.equal(sent.length, 3, 'every send reached the page\'s original socket');

  new Hooked('wss://other.example/socket').send(dataFrame);
  assert.equal(page.posted.length, 1, 'other sockets are ignored');
  socket.send('a text message');
  assert.equal(sent.length, 5);

  vm.runInNewContext(scriptSource('meta-hook.js'), { window: page.window, Proxy, Reflect, ArrayBuffer, Uint8Array, String, btoa, Object });
  assert.equal(page.window.WebSocket, Hooked, 'loading twice does not stack hooks');
});

test('meta-hook: a failure while reporting cannot break the page\'s own send', () => {
  const page = fakePage('https://meta.ai');
  page.window.postMessage = () => { throw new Error('page is closing'); };
  const delivered = [];
  page.window.WebSocket = class { send(data) { delivered.push(data); } };
  vm.runInNewContext(scriptSource('meta-hook.js'), { window: page.window, Proxy, Reflect, ArrayBuffer, Uint8Array, String, btoa, Object });
  const capture = buildMetaCapture();
  const socket = new page.window.WebSocket(capture.url);
  const frame = new Uint8Array(Buffer.from(capture.frames[1], 'base64'));
  assert.doesNotThrow(() => socket.send(frame));
  assert.equal(delivered.length, 1);
});

test('FULL CHAIN: what the page hook reports is exactly what the server turns into a Meta session', () => withServer(async ({ base, extensionToken }) => {
  const page = fakePage('https://www.meta.ai');
  page.window.WebSocket = class { send() {} };
  vm.runInNewContext(scriptSource('meta-hook.js'), { window: page.window, Proxy, Reflect, ArrayBuffer, Uint8Array, String, btoa, Object });
  const capture = buildMetaCapture();
  const socket = new page.window.WebSocket(capture.url);
  for (const frame of capture.frames) socket.send(new Uint8Array(Buffer.from(frame, 'base64')));

  const reported = page.posted[0].data;
  const client = makeClient(memoryStorage());
  await client.saveManualSettings({ serverUrl: base, extensionToken });
  assert.deepEqual(await client.pushMeta({ url: reported.url, frames: reported.frames }), { ok: true });
  assert.equal((await call(base, '/api/health')).json.providers.metaai.loggedIn, true);
}));

test('meta-relay forwards only genuine hook messages from its own page', () => {
  const page = fakePage('https://www.meta.ai');
  const forwarded = [];
  vm.runInNewContext(scriptSource('meta-relay.js'), { window: page.window, chrome: { runtime: { sendMessage: (message) => forwarded.push(message) } } });
  const good = { source: 'webappsai-meta-hook', type: 'capture', url: 'wss://gateway.meta.ai/ws/clippy?x', frames: ['AAAA'] };
  page.deliver(good);
  assert.deepEqual(plain(forwarded), [{ type: 'meta-capture', url: good.url, frames: good.frames }]);
  page.deliver(good, { source: {} });
  page.deliver(good, { eventOrigin: 'https://evil.example' });
  page.deliver({ ...good, source: 'something-else' });
  page.deliver({ ...good, type: 'other' });
  page.deliver(null);
  assert.equal(forwarded.length, 1);
});

test('dashboard script: answers hello, forwards pairing with the page\'s own origin, ignores everything else', () => {
  const page = fakePage('http://127.0.0.1:8089');
  const requests = [];
  const chrome = { runtime: { sendMessage: (message, callback) => { requests.push(message); callback(message.type === 'status' ? { version: '0.5.0', paired: true, serverUrl: 'http://127.0.0.1:8089' } : { result: 'paired' }); } } };
  vm.runInNewContext(scriptSource('dashboard.js'), { window: page.window, chrome });

  page.deliver({ source: 'webappsai-dashboard', type: 'hello' });
  assert.deepEqual(plain(page.posted.at(-1)), { data: { source: 'webappsai-extension', type: 'ready', version: '0.5.0', paired: true, serverUrl: 'http://127.0.0.1:8089' }, targetOrigin: 'http://127.0.0.1:8089' });

  page.deliver({ source: 'webappsai-dashboard', type: 'pair', token: 'secret-token' });
  assert.deepEqual(plain(requests.at(-1)), { type: 'pair-request', origin: 'http://127.0.0.1:8089', token: 'secret-token' });
  assert.deepEqual(plain(page.posted.at(-1).data), { source: 'webappsai-extension', type: 'pair-result', result: 'paired' });

  const before = requests.length;
  page.deliver({ source: 'webappsai-dashboard', type: 'pair', token: 'x' }, { eventOrigin: 'http://127.0.0.1:9999' });
  page.deliver({ source: 'webappsai-dashboard', type: 'pair', token: 'x' }, { source: {} });
  page.deliver({ source: 'someone-else', type: 'pair', token: 'x' });
  page.deliver({ source: 'webappsai-dashboard', type: 'pair', token: 42 });
  assert.equal(requests.length, before);
});

// ------------------------------------------------------------------ background wiring

async function loadBackground(storage) {
  const listeners = { webRequest: null, message: null, alarm: null };
  const chrome = {
    storage,
    runtime: { getManifest: () => ({ version: '0.5.0' }), onMessage: { addListener: (fn) => { listeners.message = fn; } }, onStartup: { addListener() {} }, onInstalled: { addListener() {} } },
    webRequest: { onBeforeRequest: { addListener: (fn, filter) => { listeners.webRequest = fn; listeners.filter = filter; } } },
    alarms: { create() {}, onAlarm: { addListener: (fn) => { listeners.alarm = fn; } } },
    action: { setBadgeText: async (value) => { listeners.badge = value.text; } },
  };
  globalThis.chrome = chrome;
  await import(`../extension/background.js?${Math.random()}`);
  const ask = (message, sender) => new Promise((resolve) => listeners.message(message, sender, resolve));
  return { listeners, ask };
}

test('background: a Chathub handshake is captured and delivered; pairing and Meta messages are origin-checked', () => withServer(async ({ base, extensionToken }) => {
  const storage = memoryStorage();
  await storage.local.set({ serverUrl: base, extensionToken });
  const { listeners, ask } = await loadBackground(storage);

  assert.deepEqual(listeners.filter.urls, ['wss://substrate.office.com/*', 'https://substrate.office.com/*']);
  listeners.webRequest(handshake(makeToken()));
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if ((await call(base, '/api/health')).json.providers.copilot.state === 'ready') break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal((await call(base, '/api/health')).json.providers.copilot.state, 'ready');
  listeners.webRequest({ url: 'https://substrate.office.com/search?access_token=abc' });

  const meta = buildMetaCapture();
  assert.deepEqual(await ask({ type: 'meta-capture', url: meta.url, frames: meta.frames }, { origin: 'https://evil.example' }), { ok: false });
  assert.equal((await ask({ type: 'meta-capture', url: 'wss://evil/', frames: ['AAAA'] }, { origin: 'https://www.meta.ai' })).ok, false);
  assert.deepEqual(await ask({ type: 'meta-capture', url: meta.url, frames: meta.frames }, { origin: 'https://www.meta.ai' }), { ok: true });

  assert.deepEqual(await ask({ type: 'pair-request', origin: 'http://127.0.0.1:9999', token: 't' }, { origin: 'http://127.0.0.1:9999' }), { result: 'pending' });
  assert.equal(listeners.badge, '!');
  assert.deepEqual(await ask({ type: 'pair-request', origin: 'http://127.0.0.1:8089', token: 't' }, { origin: 'http://127.0.0.1:9999' }), { result: 'rejected' });
  assert.equal((await ask({ type: 'status' }, {})).pendingPairOrigin, 'http://127.0.0.1:9999');
  assert.deepEqual(await ask({ type: 'dismiss-pairing' }, {}), { ok: true });
  assert.equal(listeners.badge, '');
}));
