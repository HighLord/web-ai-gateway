// Isolated-world bridge: passes what the page hook reported to the extension's background script.
(() => {
  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const message = event.data;
    if (!message || message.source !== 'webappsai-meta-hook' || message.type !== 'capture') return;
    chrome.runtime.sendMessage({ type: 'meta-capture', url: message.url, frames: message.frames });
  });
})();
