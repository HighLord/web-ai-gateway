// Runs on http://127.0.0.1 and http://localhost pages. It only talks to the Webapps AI dashboard, which
// announces itself with a message; every other page is ignored. Pairing requests are checked again in the
// background script, which decides whether to trust the page's origin.
(() => {
  const PAGE_SOURCE = 'webappsai-dashboard';
  const EXTENSION_SOURCE = 'webappsai-extension';
  const reply = (payload) => window.postMessage({ source: EXTENSION_SOURCE, ...payload }, window.location.origin);

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const message = event.data;
    if (!message || message.source !== PAGE_SOURCE) return;

    if (message.type === 'hello') {
      chrome.runtime.sendMessage({ type: 'status' }, (status) => {
        reply({ type: 'ready', version: status?.version ?? '', paired: Boolean(status?.paired), serverUrl: status?.serverUrl ?? '' });
      });
    } else if (message.type === 'pair' && typeof message.token === 'string') {
      chrome.runtime.sendMessage({ type: 'pair-request', origin: window.location.origin, token: message.token }, (result) => {
        reply({ type: 'pair-result', result: result?.result ?? 'rejected' });
      });
    }
  });
})();
