import { DEFAULT_SERVER_URL, decidePairing } from './pairing.js';
import { metaDedupeKey } from './capture.js';

const DEDUPE_WINDOW_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(value)));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export class NotPairedError extends Error {
  constructor() {
    super('Not paired with a server yet. Open the dashboard and copy the Extension token from the Browser extension card into this popup’s Advanced field.');
    this.name = 'NotPairedError';
  }
}

/**
 * Everything the extension does that is not chrome.* wiring: pairing, pushing captured sessions to the
 * server, retrying, and reporting status. `storage` follows chrome.storage ({ local, session }), and
 * `fetchImpl` is injectable, so all of this runs in Node tests.
 *
 * Captured tokens are never written to disk: only a hash is kept (to avoid re-sending the same token),
 * and a failed push is held in session storage, which the browser keeps in memory only.
 */
export function createClient({ storage, fetchImpl = (...args) => fetch(...args), now = Date.now, version = '0.0.0', newId = () => crypto.randomUUID() }) {
  const read = async (area, key, fallback) => (await storage[area].get(key))[key] ?? fallback;
  const write = (area, key, value) => storage[area].set({ [key]: value });

  async function settings() {
    let installId = await read('local', 'installId', '');
    if (!installId) {
      installId = newId();
      await write('local', 'installId', installId);
    }
    return {
      serverUrl: String(await read('local', 'serverUrl', DEFAULT_SERVER_URL)).replace(/\/+$/, ''),
      extensionToken: await read('local', 'extensionToken', ''),
      installId,
    };
  }

  async function post(path, body) {
    const { serverUrl, extensionToken } = await settings();
    if (!extensionToken) throw new NotPairedError();
    const response = await fetchImpl(`${serverUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-extension-token': extensionToken },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      const detail = await response.json().then((json) => json?.error?.message, () => undefined);
      throw Object.assign(new Error(detail ?? `Server answered HTTP ${response.status}`), { status: response.status });
    }
    return response.json();
  }

  async function updateStatus(provider, patch) {
    const status = await read('local', 'status', {});
    status[provider] = { ...status[provider], ...patch };
    await write('local', 'status', status);
  }

  /** Sends a captured session unless the same one was sent recently. `dedupeSource` is hashed, never stored. */
  async function pushSession(provider, payload, dedupeSource) {
    const keyHash = await sha256Hex(dedupeSource);
    const previous = (await read('local', 'status', {}))[provider];
    if (previous?.ok && previous.keyHash === keyHash && now() - previous.pushedAt < DEDUPE_WINDOW_MS) return { skipped: true };

    await updateStatus(provider, { capturedAt: now(), keyHash });
    try {
      await post('/extension/session', { provider, ...payload });
      await updateStatus(provider, { ok: true, pushedAt: now(), detail: 'Sent to your server' });
      await write('session', `queued:${provider}`, null);
      return { ok: true };
    } catch (error) {
      await updateStatus(provider, { ok: false, detail: error.message });
      // Held in memory-only session storage so the next heartbeat can try again.
      await write('session', `queued:${provider}`, { payload, dedupeSource });
      return { ok: false, error: error.message };
    }
  }

  const pushCopilot = (capture) => pushSession('copilot', capture, capture.token);
  const pushMeta = (capture) => pushSession('metaai', capture, metaDedupeKey(capture.url));

  async function retryQueued() {
    const results = [];
    for (const provider of ['copilot', 'metaai']) {
      const queued = await read('session', `queued:${provider}`, null);
      if (!queued) continue;
      // Clearing the dedupe record lets the retry through even if the hash matches.
      await updateStatus(provider, { ok: false, keyHash: '' });
      results.push(await pushSession(provider, queued.payload, queued.dedupeSource));
    }
    return results;
  }

  async function heartbeat() {
    const { installId } = await settings();
    const status = await read('local', 'status', {});
    await post('/extension/heartbeat', {
      id: installId,
      version,
      providers: Object.fromEntries(['copilot', 'metaai'].map((provider) => [provider, Boolean(status[provider]?.ok)])),
    });
    return retryQueued();
  }

  /** Handles a pairing request from a dashboard page. Returns what happened so the page can show it. */
  async function requestPairing({ claimedOrigin, senderOrigin, token }) {
    const { serverUrl } = await settings();
    const decision = decidePairing({ claimedOrigin, senderOrigin, configuredServerUrl: serverUrl });
    if (decision === 'reject' || !token) return { result: 'rejected' };
    if (decision === 'auto') {
      await storage.local.set({ serverUrl: claimedOrigin, extensionToken: token });
      await write('local', 'pendingPair', null);
      return { result: 'paired' };
    }
    await write('local', 'pendingPair', { origin: claimedOrigin, token });
    return { result: 'pending' };
  }

  async function approvePendingPairing() {
    const pending = await read('local', 'pendingPair', null);
    if (!pending) return { result: 'none' };
    await storage.local.set({ serverUrl: pending.origin, extensionToken: pending.token });
    await write('local', 'pendingPair', null);
    return { result: 'paired' };
  }

  const dismissPendingPairing = () => write('local', 'pendingPair', null);

  async function saveManualSettings({ serverUrl, extensionToken }) {
    const patch = {};
    if (serverUrl !== undefined) patch.serverUrl = String(serverUrl).trim().replace(/\/+$/, '') || DEFAULT_SERVER_URL;
    if (extensionToken !== undefined) patch.extensionToken = String(extensionToken).trim();
    await storage.local.set(patch);
  }

  /** What the popup shows. The token itself is never included. */
  async function getStatus() {
    const { serverUrl, extensionToken } = await settings();
    const pending = await read('local', 'pendingPair', null);
    return {
      version,
      serverUrl,
      paired: Boolean(extensionToken),
      pendingPairOrigin: pending?.origin ?? null,
      providers: await read('local', 'status', {}),
    };
  }

  return { pushCopilot, pushMeta, heartbeat, retryQueued, requestPairing, approvePendingPairing, dismissPendingPairing, saveManualSettings, getStatus };
}
