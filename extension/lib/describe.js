// Turns raw extension status into the words and states the popup shows. Pure, so it can be tested.

export const PROVIDERS = [
  { id: 'copilot', label: 'Copilot', openUrl: 'https://copilot.cloud.microsoft/', waiting: 'Open Copilot and start a chat. The session is picked up automatically.' },
  { id: 'metaai', label: 'Meta AI', openUrl: 'https://www.meta.ai/', waiting: 'Open Meta AI and send one message. The session is picked up automatically.' },
];

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

export function ago(timestamp, now) {
  const elapsed = Math.max(0, now - timestamp);
  if (elapsed < MINUTE_MS) return 'just now';
  if (elapsed < HOUR_MS) return `${Math.round(elapsed / MINUTE_MS)} min ago`;
  return `${Math.round(elapsed / HOUR_MS)} h ago`;
}

/** state: 'connected' | 'problem' | 'waiting' | 'blocked' (needs pairing before anything can be sent). */
export function describeProvider(provider, status, paired, now) {
  if (!paired) return { state: 'blocked', text: 'Pair with your server first (see above).' };
  if (!status?.capturedAt) return { state: 'waiting', text: provider.waiting };
  if (status.ok) return { state: 'connected', text: `Connected. Session sent ${ago(status.pushedAt, now)}.` };
  return { state: 'problem', text: `Captured ${ago(status.capturedAt, now)} but not delivered: ${status.detail || 'unknown error'}` };
}

export function describePairing(status) {
  if (status.pendingPairOrigin) return { state: 'pending', text: `A page at ${status.pendingPairOrigin} wants to pair with this extension.` };
  if (status.paired) return { state: 'paired', text: `Paired with ${status.serverUrl}` };
  return { state: 'unpaired', text: 'Not paired. Open the dashboard in this browser. If it does not pair itself, copy the Extension token from the dashboard’s Browser extension card into Advanced below.' };
}
