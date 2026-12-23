import { fieldBytes, fieldVarint, fieldFloat } from '../../src/adapters/metaai/protobuf.js';
import { encodeFrame, encodeClientDataFrame, FRAME } from '../../src/adapters/metaai/frames.js';

/**
 * Builds what the browser extension would capture from meta.ai: the gateway WebSocket URL and the frames
 * the page sent, with the same protobuf layout as real traffic (user at 1.1.8, key name at 1.1.11,
 * mode selector at 1.1.12.3, user agent at 1.1.15, device at 1.1.19, timezone at 1.15.4).
 * All values are synthetic.
 */
export function buildMetaCapture({
  token = 'synthetic-meta-token', userId = '1000000000000001', deviceToken = 'device-token-synthetic', keyName = 'Abra Web Main Key',
  modeName = 'mode_thinking', modeId = 1001, dpr = 1.25, userAgent = 'Mozilla/5.0 (Synthetic) TestBrowser/1.0', timezone = 'Africa/Lagos',
  appId = '1522763855472543', omit = [],
} = {}) {
  const parts = [];
  const add = (name, buffer) => { if (!omit.includes(name)) parts.push(buffer); };
  add('user', fieldBytes(8, fieldBytes(1, userId)));
  add('keyName', fieldBytes(11, keyName));
  const modeSelector = Buffer.concat([...(modeId === null ? [] : [fieldVarint(1, modeId)]), fieldBytes(2, modeName)]);
  add('mode', fieldBytes(12, fieldBytes(3, modeSelector)));
  add('userAgent', fieldBytes(15, userAgent));
  add('device', fieldBytes(19, Buffer.concat([fieldBytes(1, deviceToken), fieldFloat(2, dpr)])));
  const context = Buffer.concat(parts);
  const envelope = Buffer.concat([fieldBytes(1, context), ...(omit.includes('timezone') ? [] : [fieldBytes(15, fieldBytes(4, timezone))])]);
  const proto = fieldBytes(1, envelope);
  const dataFrame = encodeClientDataFrame(0, JSON.stringify({ payload: proto.toString('base64') }));
  const headersFrame = encodeFrame(FRAME.HEADERS, Buffer.from('synthetic-headers'));

  const params = new URLSearchParams({ 'x-dgw-appid': appId, 'x-dgw-tier': 'prod', Authorization: token });
  return {
    url: `wss://gateway.meta.ai/ws/clippy?${params.toString()}`,
    frames: [headersFrame.toString('base64'), dataFrame.toString('base64')],
    token, userId, deviceToken,
  };
}
