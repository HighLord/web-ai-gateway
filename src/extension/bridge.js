const CONNECTED_WINDOW_MS = 3 * 60_000;
const MAX_TRACKED_EXTENSIONS = 10;
const MAX_ID_LENGTH = 64;
const MAX_VERSION_LENGTH = 32;

/**
 * Remembers which browser extensions have been in touch and what they last captured.
 * Bounded (at most MAX_TRACKED_EXTENSIONS entries) and in memory only: nothing here is a credential.
 */
export class ExtensionTracker {
  #extensions = new Map();
  #captures = {};

  heartbeat({ id, version, providers } = {}) {
    const key = String(id ?? '').trim().slice(0, MAX_ID_LENGTH);
    if (!key) throw Object.assign(new Error('id is required'), { status: 400, code: 'invalid_request', param: 'id' });
    this.#extensions.set(key, {
      id: key,
      version: String(version ?? '').slice(0, MAX_VERSION_LENGTH),
      providers: providers && typeof providers === 'object' ? providers : {},
      lastSeen: Date.now(),
    });
    // Oldest entries go first once the cap is reached.
    while (this.#extensions.size > MAX_TRACKED_EXTENSIONS) this.#extensions.delete(this.#extensions.keys().next().value);
  }

  recordCapture(provider, { ok, detail = '' }) {
    this.#captures[provider] = { at: new Date().toISOString(), ok: Boolean(ok), detail: String(detail).slice(0, 300) };
  }

  summary(now = Date.now()) {
    const extensions = [...this.#extensions.values()].map((entry) => ({
      id: entry.id,
      version: entry.version,
      providers: entry.providers,
      lastSeen: new Date(entry.lastSeen).toISOString(),
      connected: now - entry.lastSeen <= CONNECTED_WINDOW_MS,
    }));
    return { connected: extensions.some((entry) => entry.connected), extensions, captures: { ...this.#captures } };
  }
}
