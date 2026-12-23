import { isLoopbackHost } from '../configLoader.js';

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const EXTENSION_PROTOCOLS = new Set(['chrome-extension:', 'moz-extension:']);
const HTTP_FORBIDDEN = 403;

export function hostnameOf(hostHeader = '') {
  const value = String(hostHeader).trim().toLowerCase();
  if (value.startsWith('[')) return value.slice(0, value.indexOf(']') + 1);
  return value.split(':')[0];
}

function forbidden(code, message) {
  return { status: HTTP_FORBIDDEN, code, message };
}

/**
 * Blocks DNS-rebinding (bad Host header) and cross-site browser requests (bad Origin).
 * Returns null when the request may proceed, otherwise { status, code, message }.
 * Requests without an Origin header (curl, SDKs, Claude Code) are not browser requests and pass.
 */
export function checkRequest(req, { boundHost, allowedOrigins = [], allowExtensionOrigin = false }) {
  if (isLoopbackHost(boundHost) && !LOOPBACK_HOSTNAMES.has(hostnameOf(req.headers.host))) {
    return forbidden('invalid_host', 'Host header is not a loopback address');
  }
  const origin = req.headers.origin;
  if (!origin) return null;

  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return forbidden('origin_not_allowed', 'Malformed Origin header');
  }
  if (parsed.host.toLowerCase() === String(req.headers.host ?? '').toLowerCase()) return null;
  if (allowExtensionOrigin && EXTENSION_PROTOCOLS.has(parsed.protocol)) return null;
  if (allowedOrigins.includes(origin)) return null;
  return forbidden('origin_not_allowed', `Origin ${origin} is not allowed. Add it to cors.allowedOrigins in config.json.`);
}
