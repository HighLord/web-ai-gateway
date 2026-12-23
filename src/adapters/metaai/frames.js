// Meta AI gateway framing (from captured traffic). Every frame is: type byte, 2 bytes of flags,
// a 3-byte little-endian body length, then the body. DATA bodies start with a 2-byte sequence number.

export const GATEWAY_URL_PREFIX = 'wss://gateway.meta.ai/ws/clippy';
export const DEFAULT_APP_ID = '1522763855472543';
export const LOGGED_IN_KEY_NAME = 'Abra Web Main Key';
export const LOGGED_OUT_KEY_NAME = 'Abra Web Temp User Key';
export const LOGGED_IN_MODE = 'mode_thinking';
export const LOGGED_IN_MODE_ID = 1001;
export const LOGGED_OUT_MODE = 'mode_ecto_logged_out';
export const ORIGIN = 'https://meta.ai';
export const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';

export const FRAME = Object.freeze({
  CLOSE_NOTICE: 0x03,
  PING: 0x09,
  PONG: 0x0a,
  ACK: 0x0c,
  DATA: 0x0d,
  CLOSE: 0x0e,
  HEADERS: 0x0f,
});

export const FRAME_HEADER_BYTES = 6;
const FRAME_LENGTH_OFFSET = 3;
const FRAME_LENGTH_BYTES = 3;
export const SEQ_BYTES = 2;
export const CLIENT_SEQ_FLAG = 0x8000;
const FRAMES_WITH_LENGTH = new Set([FRAME.ACK, FRAME.DATA, FRAME.HEADERS]);

export function encodeFrame(type, body) {
  const header = Buffer.alloc(FRAME_HEADER_BYTES);
  header[0] = type;
  header.writeUIntLE(body.length, FRAME_LENGTH_OFFSET, FRAME_LENGTH_BYTES);
  return Buffer.concat([header, body]);
}

export function encodeClientDataFrame(sequence, jsonBody) {
  const seq = Buffer.alloc(SEQ_BYTES);
  seq.writeUInt16LE(CLIENT_SEQ_FLAG | sequence);
  return encodeFrame(FRAME.DATA, Buffer.concat([seq, Buffer.from(jsonBody, 'utf8')]));
}

export function parseFrame(buffer) {
  const type = buffer[0];
  if (!FRAMES_WITH_LENGTH.has(type) || buffer.length < FRAME_HEADER_BYTES) return { type, body: Buffer.alloc(0) };
  const length = buffer.readUIntLE(FRAME_LENGTH_OFFSET, FRAME_LENGTH_BYTES);
  return { type, body: buffer.subarray(FRAME_HEADER_BYTES, FRAME_HEADER_BYTES + length) };
}
