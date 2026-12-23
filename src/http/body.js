const HTTP_BAD_REQUEST = 400;
const HTTP_PAYLOAD_TOO_LARGE = 413;
export const DEFAULT_MAX_BODY_BYTES = 20_000_000;

function httpError(status, message, code) {
  return Object.assign(new Error(message), { status, code });
}

/** Reads and parses a JSON request body, rejecting anything larger than maxBytes. */
export function readJsonBody(req, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let received = 0;
    let rejected = false;

    req.on('data', (chunk) => {
      if (rejected) return;
      received += chunk.length;
      if (received > maxBytes) {
        rejected = true;
        reject(httpError(HTTP_PAYLOAD_TOO_LARGE, `Request body exceeds ${maxBytes} bytes`, 'payload_too_large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (rejected) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(httpError(HTTP_BAD_REQUEST, 'Invalid JSON body', 'invalid_json'));
      }
    });
    req.on('error', reject);
  });
}
