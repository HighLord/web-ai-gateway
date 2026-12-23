import { createClient } from './lib/client.js';
import { captureCopilotFromRequest, validateMetaCapture } from './lib/capture.js';

const HEARTBEAT_ALARM = 'heartbeat';
const HEARTBEAT_PERIOD_MINUTES = 1;
const PENDING_BADGE = '!';

const client = createClient({
  storage: chrome.storage,
  version: chrome.runtime.getManifest().version,
});

async function refreshBadge() {
  const { pendingPairOrigin } = await client.getStatus();
  await chrome.action.setBadgeText({ text: pendingPairOrigin ? PENDING_BADGE : '' });
}

// Copilot: the Chathub WebSocket handshake carries the access token in its URL. This listener only observes.
chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    const capture = captureCopilotFromRequest(details);
    if (capture) client.pushCopilot(capture).catch(() => {});
  },
  { urls: ['wss://substrate.office.com/*', 'https://substrate.office.com/*'] },
);

chrome.alarms.create(HEARTBEAT_ALARM, { periodInMinutes: HEARTBEAT_PERIOD_MINUTES });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === HEARTBEAT_ALARM) client.heartbeat().catch(() => {});
});
chrome.runtime.onStartup?.addListener(() => { client.heartbeat().catch(() => {}); refreshBadge(); });
chrome.runtime.onInstalled?.addListener(() => { refreshBadge(); });

const handlers = {
  'pair-request': (message, sender) => client.requestPairing({ claimedOrigin: message.origin, senderOrigin: sender.origin, token: message.token })
    .then(async (result) => { await refreshBadge(); if (result.result === 'paired') client.heartbeat().catch(() => {}); return result; }),
  'meta-capture': async (message, sender) => {
    // Only the meta.ai pages themselves may report; the hook's output is still validated.
    if (!/^https:\/\/(www\.)?meta\.ai$/.test(sender.origin ?? '')) return { ok: false };
    const capture = validateMetaCapture(message);
    return capture ? client.pushMeta(capture) : { ok: false, error: 'Unexpected capture format' };
  },
  status: () => client.getStatus(),
  'approve-pairing': async () => { const result = await client.approvePendingPairing(); await refreshBadge(); client.heartbeat().catch(() => {}); return result; },
  'dismiss-pairing': async () => { await client.dismissPendingPairing(); await refreshBadge(); return { ok: true }; },
  'save-settings': async (message) => { await client.saveManualSettings(message); client.heartbeat().catch(() => {}); return { ok: true }; },
  'sync-now': () => client.heartbeat().then(() => ({ ok: true }), (error) => ({ ok: false, error: error.message })),
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handler = handlers[message?.type];
  if (!handler) return false;
  Promise.resolve(handler(message, sender)).then(sendResponse, (error) => sendResponse({ ok: false, error: error.message }));
  return true; // answer asynchronously
});
