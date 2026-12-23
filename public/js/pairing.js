export const PAGE_SOURCE = 'webappsai-dashboard';
export const EXTENSION_SOURCE = 'webappsai-extension';

export const helloMessage = () => ({ source: PAGE_SOURCE, type: 'hello' });
export const pairMessage = (token) => ({ source: PAGE_SOURCE, type: 'pair', token });

export function isExtensionMessage(data, origin, expectedOrigin) {
  return Boolean(data) && data.source === EXTENSION_SOURCE && origin === expectedOrigin;
}

export function describePairing(state) {
  if (state === 'paired') return 'Extension connected and paired with this page.';
  if (state === 'ready') return 'Extension detected. Pairing…';
  if (state === 'pending') return 'Extension wants approval in its popup.';
  if (state === 'rejected') return 'Pairing was rejected. Approve this origin in the extension popup.';
  return 'Extension not detected. Load the unpacked extension/ folder, then reload this page.';
}
