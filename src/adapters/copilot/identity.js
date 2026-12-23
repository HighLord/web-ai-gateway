import { RequestError } from '../../errors.js';

const JWT_SEGMENTS = 3;
const JWE_SEGMENTS = 5;

function decodeBase64UrlJson(segment) {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
}

/**
 * Identifies the shape of a Chathub access token without throwing:
 *  - 'jwt': header.payload.signature, readable claims (copilot.cloud.microsoft)
 *  - 'jwe': five segments, encrypted, claims cannot be read (copilot.com)
 *  - 'unknown': not usable
 * The signature is never verified; Copilot itself decides whether a token is valid.
 */
export function inspectToken(token) {
  const parts = String(token).split('.');
  if (parts.length === JWT_SEGMENTS) {
    try {
      return { format: 'jwt', claims: decodeBase64UrlJson(parts[1]) };
    } catch {
      return { format: 'jwt', claims: null };
    }
  }
  if (parts.length === JWE_SEGMENTS) return { format: 'jwe', claims: null };
  return { format: 'unknown', claims: null };
}

/** Email-ish identity from token claims, used only for display. */
export function emailFromClaims(claims, fallback = '') {
  return String(claims?.upn || claims?.email || claims?.preferred_username || fallback || '').toLowerCase();
}

/** Reads oid, tid and exp from a JWT, or explains exactly what is wrong. */
export function parseJwtClaims(token) {
  const { format, claims } = inspectToken(token);
  if (format !== 'jwt') throw new RequestError('Token is not a JWT; for an encrypted copilot.com token also provide oid and tid.', { code: 'invalid_token' });
  if (!claims) throw new RequestError('Token payload could not be decoded', { code: 'invalid_token' });
  if (!claims.oid || !claims.tid || !claims.exp) throw new RequestError('Token is missing the oid, tid or exp claim', { code: 'invalid_token' });
  return claims;
}
