// Runs on provider pages. It only reports the URL; background.js decides which provider it is.
if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
  chrome.runtime.sendMessage({
    type: 'PROVIDER_SIGNAL',
    payload: { href: window.location.href, title: document.title, detectedAt: new Date().toISOString() },
  });
}
