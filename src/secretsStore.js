import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { REDACTED_PLACEHOLDER } from './configLoader.js';

/** Which fields each scope may store. Anything else is rejected. */
export const SECRET_FIELDS = Object.freeze({
  gateway: ['apiKey', 'extensionToken'],
  copilot: ['token', 'oid', 'tid', 'email', 'source', 'expiresAt', 'capturedAt'],
  metaai: ['token', 'userId', 'deviceToken', 'keyName', 'modeName', 'modeId', 'dpr', 'userAgent', 'timezone', 'appId', 'capturedAt'],
  googleai: [],
  echo: [],
});

const FILE_MODE = 0o600;
const DIRECTORY_MODE = 0o700;
const EXTENSION_TOKEN_BYTES = 24;
const ALLOWED_VALUE_TYPES = new Set(['string', 'number', 'boolean']);

/**
 * Credential storage kept out of every committed config file.
 * Write-only through the HTTP API: callers can learn whether a field is set, never its value.
 */
export class SecretsStore {
  constructor(filePath) {
    this.filePath = filePath;
  }

  #readAll() {
    try {
      return JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return {};
      // Refuse to continue: writing over an unreadable file would destroy the credentials in it.
      throw new Error(`Secrets file ${this.filePath} is unreadable (${error.message}). Fix or delete it.`);
    }
  }

  #writeAll(data) {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: DIRECTORY_MODE });
    const temporary = `${this.filePath}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, { mode: FILE_MODE });
    fs.renameSync(temporary, this.filePath);
  }

  #assertScope(scope) {
    if (!(scope in SECRET_FIELDS)) throw Object.assign(new Error(`Unknown secrets scope: ${scope}`), { status: 400 });
  }

  get(scope) {
    this.#assertScope(scope);
    return { ...(this.#readAll()[scope] ?? {}) };
  }

  /** Merges `patch` into a scope. null or empty string removes a field. */
  merge(scope, patch) {
    this.#assertScope(scope);
    const allowed = new Set(SECRET_FIELDS[scope]);
    const all = this.#readAll();
    const next = { ...(all[scope] ?? {}) };

    for (const [field, value] of Object.entries(patch ?? {})) {
      if (!allowed.has(field)) {
        throw Object.assign(new Error(`Field "${field}" is not allowed for ${scope}`), { status: 400 });
      }
      if (value === null || value === '') {
        delete next[field];
        continue;
      }
      if (!ALLOWED_VALUE_TYPES.has(typeof value)) {
        throw Object.assign(new Error(`Field "${field}" must be a string, number or boolean`), { status: 400 });
      }
      if (value === REDACTED_PLACEHOLDER) {
        throw Object.assign(new Error(`Refusing to store the placeholder "${REDACTED_PLACEHOLDER}" for ${field}`), { status: 400 });
      }
      next[field] = value;
    }

    all[scope] = next;
    this.#writeAll(all);
  }

  /** Field names and whether each is set; never the values. */
  describe() {
    const all = this.#readAll();
    return Object.fromEntries(
      Object.entries(SECRET_FIELDS).map(([scope, fields]) => [
        scope,
        fields.map((name) => ({ name, configured: all[scope]?.[name] !== undefined && all[scope][name] !== '' })),
      ]),
    );
  }

  /** The gateway key: environment variable first, then the store. Empty string = auth disabled. */
  gatewayKey() {
    return process.env.WEBAPPS_AI_API_KEY || this.get('gateway').apiKey || '';
  }

  /** Token the browser extension must present; generated once, on first use. */
  ensureExtensionToken() {
    const existing = this.get('gateway').extensionToken;
    if (existing) return existing;
    const token = crypto.randomBytes(EXTENSION_TOKEN_BYTES).toString('hex');
    this.merge('gateway', { extensionToken: token });
    return token;
  }
}
