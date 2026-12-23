export const DEFAULT_SERVER_URL = 'http://127.0.0.1:8089';

/** Origins that may pair without asking: the default server addresses and whatever is already configured. */
export function trustedOrigins(configuredServerUrl) {
  const origins = new Set(['http://127.0.0.1:8089', 'http://localhost:8089']);
  try {
    origins.add(new URL(configuredServerUrl).origin);
  } catch { /* an unparseable setting simply adds nothing */ }
  return origins;
}

/**
 * Decides what to do with a pairing request from a web page.
 *  'auto'    the page is the configured or default server: pair silently
 *  'pending' some other localhost origin: wait for the user to approve it in the popup
 *  'reject'  not a plain loopback http origin, or the page's claimed origin does not match its real one
 * Tokens captured from Copilot or Meta are only ever sent to the paired server, so this guards them.
 */
export function decidePairing({ claimedOrigin, senderOrigin, configuredServerUrl }) {
  if (!claimedOrigin || claimedOrigin !== senderOrigin) return 'reject';
  let url;
  try {
    url = new URL(claimedOrigin);
  } catch {
    return 'reject';
  }
  const isLoopback = url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname);
  if (!isLoopback) return 'reject';
  return trustedOrigins(configuredServerUrl).has(url.origin) ? 'auto' : 'pending';
}
