// Pure functions that recognise what to capture. No chrome.* here, so they can be tested in Node.

export const CHATHUB_PATH_MARKER = '/chathub/';
export const SUBSTRATE_HOST = 'substrate.office.com';
export const META_GATEWAY_PREFIX = 'wss://gateway.meta.ai/ws/clippy';
const GUID_LIKE = /^[0-9a-f-]{30,36}$/i;
const COPILOT_COM_ORIGIN = /^https?:\/\/([^/]+\.)?copilot\.com(\/|$)/i;
const JWT_SEGMENTS = 3;
const JWE_SEGMENTS = 5;

function decodeBase64UrlJson(segment) {
  try {
    const base64 = segment.replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')));
  } catch {
    return null;
  }
}

/** 'jwt' (readable claims), 'jwe' (encrypted copilot.com token), or null when it is neither. */
export function decodeChatToken(token) {
  const parts = String(token).split('.');
  if (parts.length === JWT_SEGMENTS) {
    const claims = decodeBase64UrlJson(parts[1]);
    return claims?.oid && claims?.tid && claims?.exp ? { format: 'jwt', claims } : null;
  }
  if (parts.length === JWE_SEGMENTS) {
    const header = decodeBase64UrlJson(parts[0]);
    return header?.alg && header?.enc ? { format: 'jwe', claims: null } : null;
  }
  return null;
}

/** A Chathub URL path always ends in <oid>@<tid>; for encrypted tokens this is the only place to read them. */
export function parseOidTidFromUrl(url) {
  const last = url.pathname.split('/').filter(Boolean).at(-1) ?? '';
  const at = last.indexOf('@');
  if (at < 0) return null;
  const oid = last.slice(0, at);
  const tid = last.slice(at + 1);
  return GUID_LIKE.test(oid) && GUID_LIKE.test(tid) ? { oid, tid } : null;
}

export function sourceFromInitiator(details) {
  const initiator = String(details.initiator || details.documentUrl || '');
  return COPILOT_COM_ORIGIN.test(initiator) ? 'copilot.com' : 'copilot.cloud.microsoft';
}

/**
 * Looks at a web request and returns { token, oid, tid, source } when it is the Copilot Chathub handshake.
 * Other substrate.office.com calls carry different tokens; capturing one would replace a working token
 * with one that gets rejected, so only the Chathub path is accepted.
 */
export function captureCopilotFromRequest(details) {
  let url;
  try {
    url = new URL(details.url);
  } catch {
    return null;
  }
  if (url.hostname !== SUBSTRATE_HOST || !url.pathname.toLowerCase().includes(CHATHUB_PATH_MARKER)) return null;
  const token = url.searchParams.get('access_token');
  if (!token || !decodeChatToken(token)) return null;
  const fromUrl = parseOidTidFromUrl(url);
  return { token, oid: fromUrl?.oid ?? '', tid: fromUrl?.tid ?? '', source: sourceFromInitiator(details) };
}

/** Validates what the page hook reported before it is forwarded: right URL, plausible base64 frames. */
export function validateMetaCapture(message) {
  if (!message || typeof message.url !== 'string' || !message.url.startsWith(META_GATEWAY_PREFIX)) return null;
  if (!Array.isArray(message.frames) || message.frames.length === 0 || message.frames.length > 16) return null;
  if (!message.frames.every((frame) => typeof frame === 'string' && /^[A-Za-z0-9+/=]+$/.test(frame))) return null;
  return { url: message.url, frames: message.frames };
}

/** A token inside a URL must never be kept as a plain dedupe key; callers hash it. */
export function metaDedupeKey(url) {
  return new URL(url).searchParams.get('Authorization') ?? '';
}
