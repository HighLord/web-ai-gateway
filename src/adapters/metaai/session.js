import { RequestError } from '../../errors.js';
import { readFields, firstField } from './protobuf.js';
import { FRAME, FRAME_HEADER_BYTES, SEQ_BYTES, GATEWAY_URL_PREFIX, DEFAULT_APP_ID, LOGGED_IN_KEY_NAME, parseFrame } from './frames.js';

export const REQUIRED_SESSION_FIELDS = ['token', 'userId', 'deviceToken'];

export const CAPTURE_ACTION = 'Open meta.ai in the browser with the extension installed and send one message, or reload the page while signed in.';

/** Context field numbers inside the first chat message (taken from captured traffic). */
const CONTEXT = Object.freeze({ USER: 8, KEY_NAME: 11, MODE: 12, USER_AGENT: 15, DEVICE: 19 });
const MODE_SELECTOR_FIELD = 3;
const TIMEZONE_ENVELOPE_FIELD = 15;
const DEFAULT_TIMEZONE = 'UTC';
const DEFAULT_DPR = 1;
const DPR_DECIMALS = 2;

const invalid = (message, param) => new RequestError(message, { code: 'invalid_capture', ...(param ? { param } : {}) });
const nowSeconds = () => Math.floor(Date.now() / 1000);

function decodeFrames(frames) {
  if (!Array.isArray(frames) || frames.length === 0) throw invalid('frames must be a non-empty array of base64 strings', 'frames');
  return frames.map((frame) => Buffer.from(String(frame), 'base64'));
}

/** The first DATA frame the page sent carries the chat request, which holds the user id and device token. */
function firstChatRequest(frames) {
  const dataFrames = decodeFrames(frames).filter((buffer) => buffer[0] === FRAME.DATA && buffer.length > FRAME_HEADER_BYTES + SEQ_BYTES);
  if (dataFrames.length === 0) {
    throw invalid('The capture has no sent chat message yet. Send one message on meta.ai, then capture again.', 'frames');
  }
  const body = parseFrame(dataFrames[0]).body.subarray(SEQ_BYTES);
  try {
    const proto = Buffer.from(JSON.parse(body.toString('utf8')).payload, 'base64');
    const envelope = readFields(firstField(readFields(proto), 1, 2).value);
    const context = readFields(firstField(envelope, 1, 2).value);
    return { envelope, context };
  } catch {
    throw invalid('The captured message is not in the expected Meta AI format. The site may have changed.', 'frames');
  }
}

const text = (fields, number) => firstField(fields, number, 2)?.value.toString('utf8');

/**
 * Builds stored credentials from what the extension saw: the gateway WebSocket URL (which carries the
 * Authorization token) and the frames the page sent (which carry the user id and device token).
 * Frames are base64 of the raw binary WebSocket messages.
 */
export function buildSessionFromCapture({ url, frames } = {}, now = nowSeconds()) {
  let parsedUrl;
  try {
    parsedUrl = new URL(String(url));
  } catch {
    throw invalid('url must be the gateway WebSocket URL', 'url');
  }
  if (!String(url).startsWith(GATEWAY_URL_PREFIX)) throw invalid(`url must start with ${GATEWAY_URL_PREFIX}`, 'url');
  const token = parsedUrl.searchParams.get('Authorization');
  if (!token) throw invalid('The WebSocket URL has no Authorization parameter.', 'url');

  const { envelope, context } = firstChatRequest(frames);
  const field = (number, wire) => firstField(context, number, wire);
  const userBlock = field(CONTEXT.USER, 2);
  const deviceBlock = field(CONTEXT.DEVICE, 2);
  if (!userBlock || !deviceBlock) throw invalid('Could not find the user id and device token in the captured message.', 'frames');

  const user = readFields(userBlock.value);
  const device = readFields(deviceBlock.value);
  const modeSelector = field(CONTEXT.MODE, 2) ? firstField(readFields(field(CONTEXT.MODE, 2).value), MODE_SELECTOR_FIELD, 2) : undefined;
  const mode = modeSelector ? readFields(modeSelector.value) : [];
  const modeId = firstField(mode, 1, 0)?.value;
  const dpr = firstField(device, 2, 5)?.value.readFloatLE(0);
  const timezoneBlock = firstField(envelope, TIMEZONE_ENVELOPE_FIELD, 2);

  const session = {
    token,
    userId: text(user, 1),
    deviceToken: text(device, 1),
    keyName: text(context, CONTEXT.KEY_NAME),
    modeName: text(mode, 2),
    ...(modeId !== undefined && { modeId: Number(modeId) }),
    dpr: Number(dpr?.toFixed(DPR_DECIMALS)) || DEFAULT_DPR,
    userAgent: text(context, CONTEXT.USER_AGENT),
    timezone: (timezoneBlock && text(readFields(timezoneBlock.value), 4)) || DEFAULT_TIMEZONE,
    appId: parsedUrl.searchParams.get('x-dgw-appid') || DEFAULT_APP_ID,
    capturedAt: now,
  };
  if (!session.userId || !session.deviceToken) throw invalid('Could not read the user id and device token from the captured message.', 'frames');
  // Undefined optional values are dropped so they never overwrite earlier good ones with blanks.
  return Object.fromEntries(Object.entries(session).filter(([, value]) => value !== undefined && value !== ''));
}

export const isLoggedInSession = (secrets = {}) => secrets.keyName === LOGGED_IN_KEY_NAME;

export function missingSessionFields(secrets = {}) {
  return REQUIRED_SESSION_FIELDS.filter((field) => !secrets[field]);
}
