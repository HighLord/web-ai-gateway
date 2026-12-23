import { RequestError } from '../../errors.js';
import { inspectToken, parseJwtClaims, emailFromClaims } from './identity.js';
import { DEFAULT_SOURCE, KNOWN_SOURCES, JWE_SESSION_TTL_SECONDS, TOKEN_EXPIRY_SKEW_SECONDS } from './constants.js';

export const REQUIRED_SESSION_FIELDS = ['token', 'oid', 'tid'];

export const CAPTURE_ACTION = 'Capture a fresh session: open copilot.cloud.microsoft (or copilot.com) with the browser extension installed, or paste a token in the dashboard.';

const nowSeconds = () => Math.floor(Date.now() / 1000);

/**
 * Turns whatever the user or extension provides into the fields stored in the secrets store.
 * JWT tokens (copilot.cloud.microsoft) carry oid, tid, exp and email themselves.
 * Encrypted tokens (copilot.com) cannot be read, so oid and tid must be supplied and expiry is assumed.
 */
export function buildSessionFromInput(input = {}, now = nowSeconds()) {
  const token = String(input.token ?? '').trim().replace(/^Bearer\s+/i, '');
  if (!token) throw new RequestError('token is required', { param: 'token' });

  const { format } = inspectToken(token);
  if (format === 'unknown') throw new RequestError('That does not look like a Copilot access token (expected a JWT or an encrypted token with 5 parts).', { code: 'invalid_token', param: 'token' });

  const source = input.source || (format === 'jwe' ? 'copilot.com' : DEFAULT_SOURCE);
  if (!KNOWN_SOURCES.includes(source)) throw new RequestError(`source must be one of: ${KNOWN_SOURCES.join(', ')}`, { param: 'source' });

  if (format === 'jwt') {
    const claims = parseJwtClaims(token);
    return {
      token, source,
      oid: input.oid || claims.oid,
      tid: input.tid || claims.tid,
      email: emailFromClaims(claims, input.email),
      expiresAt: claims.exp,
      capturedAt: now,
    };
  }

  if (!input.oid || !input.tid) {
    throw new RequestError('Encrypted (copilot.com) tokens cannot be read, so oid and tid must be provided with the token.', { code: 'invalid_token', param: 'oid' });
  }
  return { token, source, oid: input.oid, tid: input.tid, email: String(input.email ?? '').toLowerCase(), expiresAt: now + JWE_SESSION_TTL_SECONDS, capturedAt: now };
}

export function missingSessionFields(secrets = {}) {
  return REQUIRED_SESSION_FIELDS.filter((field) => !secrets[field]);
}

/** Seconds until the stored session expires (negative when it already has), or null when unknown. */
export function secondsUntilExpiry(secrets = {}, now = nowSeconds()) {
  const expiresAt = Number(secrets.expiresAt);
  return Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt - TOKEN_EXPIRY_SKEW_SECONDS - now : null;
}

export function isExpired(secrets, now) {
  const remaining = secondsUntilExpiry(secrets, now);
  return remaining !== null && remaining <= 0;
}
