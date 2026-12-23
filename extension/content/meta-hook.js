// Runs inside the meta.ai page itself (MAIN world) so it can see the WebSocket the page opens.
// It records the gateway URL and the first chat messages the page sends, then reports them once.
// It never changes what the page sends and never throws into page code.
(() => {
  const GATEWAY_PREFIX = 'wss://gateway.meta.ai/ws/clippy';
  const DATA_FRAME_TYPE = 0x0d;
  const FRAME_HEADER_BYTES = 6;
  const MAX_FRAMES = 6;
  const NativeWebSocket = window.WebSocket;
  if (!NativeWebSocket || NativeWebSocket.__webappsaiHooked) return;

  function toBase64(bytes) {
    let binary = '';
    for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
    return btoa(binary);
  }

  function asBytes(data) {
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    return null; // text and Blob messages are not part of this protocol
  }

  function track(socket, url) {
    const frames = [];
    let reported = false;
    const originalSend = socket.send;
    socket.send = function send(data) {
      try {
        const bytes = asBytes(data);
        if (bytes && !reported && frames.length < MAX_FRAMES) {
          frames.push(toBase64(bytes));
          // The first DATA frame is the chat request; it holds the user id and device token.
          if (bytes[0] === DATA_FRAME_TYPE && bytes.length > FRAME_HEADER_BYTES + 2) {
            reported = true;
            window.postMessage({ source: 'webappsai-meta-hook', type: 'capture', url, frames }, window.location.origin);
          }
        }
      } catch { /* capturing must never affect the page */ }
      return originalSend.apply(this, arguments);
    };
  }

  const Hooked = new Proxy(NativeWebSocket, {
    construct(target, args, newTarget) {
      const socket = Reflect.construct(target, args, newTarget);
      try {
        const url = String(args[0]);
        if (url.startsWith(GATEWAY_PREFIX)) track(socket, url);
      } catch { /* ignore */ }
      return socket;
    },
    get(target, property, receiver) {
      return property === '__webappsaiHooked' ? true : Reflect.get(target, property, receiver);
    },
  });
  window.WebSocket = Hooked;
})();
