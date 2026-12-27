import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { fieldBytes, fieldVarint, fieldFloat, readFields, firstField } from './protobuf.js';
import {
  FRAME, SEQ_BYTES, GATEWAY_URL_PREFIX, DEFAULT_APP_ID, LOGGED_IN_KEY_NAME, LOGGED_OUT_KEY_NAME,
  LOGGED_IN_MODE, LOGGED_IN_MODE_ID, LOGGED_OUT_MODE, ORIGIN, DEFAULT_USER_AGENT,
  encodeFrame, encodeClientDataFrame, parseFrame,
} from './frames.js';

const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const REJECTION_BODY_MAX_CHARS = 300;
const PING_INTERVAL_MS = 25_000;
const DEFAULT_TIMEOUT_MS = 120_000;
const MARKDOWN_PLAIN_RATIO = 0.9;
const TOKEN_PLACEHOLDER = '<token>';
const HIDDEN_NODE = /Thinking|Thought|Reasoning|FollowUp/i;
const TAG_PATTERN = /<\/?[A-Za-z][\w:.-]*[^<>\n]{0,200}>/g;

// Capability flags the web client advertises with each message (copied from the capture).
const CLIENT_CAPABILITIES = Object.freeze([
  ['stocks', 1],
  ['weather', 1],
  ['meta_knowledge_search_carousel', 1],
  ['meta_catalog_search_carousel', 1],
  ['media_gallery', 1],
  ['a2ui_meta_ai_catalog', 5],
  ['a2ui_card_stream', 1],
  ['rich_list_item', 1],
  ['rich_list_item_post_media', 1],
  ['task_worker_statuses', 3],
  ['task_steer_suggestions', 1],
]);

/** `kind` says what went wrong so the adapter can map it: auth | timeout | upgrade | handshake | reject | empty | closed | socket. */
export class MetaError extends Error {
  constructor(kind, message, extra = {}) {
    super(message);
    this.name = 'MetaError';
    this.kind = kind;
    this.httpStatus = extra.httpStatus;
  }
}

const isLoggedIn = (session) => session.keyName === LOGGED_IN_KEY_NAME;

export function defaultTimestamps(nowMs = Date.now()) {
  const ms = BigInt(nowMs);
  return { us1: ms * 1000n, us2: ms * 1000n, ms1: ms, ms2: ms, msgMs: ms, msgNs: ms * 1_000_000n };
}

export function randomNonce() {
  return Array.from({ length: 8 }, () => randomUUID().replaceAll('-', '').slice(0, 4)).join('-');
}

/**
 * Chat request protobuf. Field numbers come from captured traffic, not a schema.
 * Logged-in vs logged-out differ in the mode selector and a handful of envelope fields;
 * only `mode_thinking` has been captured for signed-in accounts.
 */
export function buildChatRequestProto({ session, ids, text, nonce, requestUuid, traceUuid, timestamps, turn = 0, parentToken }) {
  const t = timestamps ?? defaultTimestamps();
  const str = (field, value) => fieldBytes(field, value);
  const loggedIn = isLoggedIn(session);
  const modeId = session.modeId ?? (loggedIn ? LOGGED_IN_MODE_ID : undefined);
  const modeName =
    loggedIn && (!session.modeName || session.modeName === LOGGED_OUT_MODE)
      ? LOGGED_IN_MODE
      : session.modeName || LOGGED_OUT_MODE;
  const mode = Buffer.concat([
    ...(modeId ? [fieldVarint(1, modeId)] : []),
    str(2, modeName),
  ]);

  const clientContext = Buffer.concat([
    str(1, loggedIn && turn > 0 ? 'KADABRA__CHAT__UNIFIED_INPUT_BAR' : 'KADABRA__HOME__UNIFIED_INPUT_BAR'),
    str(2, session.appId || DEFAULT_APP_ID),
    str(4, nonce),
    fieldBytes(5, fieldBytes(5, str(1, ids.conversationId))),
    fieldVarint(6, 5),
    str(7, 'HUMAN_AGENT'),
    fieldBytes(8, Buffer.concat([str(1, session.userId), str(2, session.userId)])),
    str(10, 'ECTO1'),
    str(11, session.keyName || LOGGED_OUT_KEY_NAME),
    fieldBytes(
      12,
      Buffer.concat([
        fieldBytes(3, mode),
        ...(turn === 0 ? [fieldBytes(4, fieldVarint(1, 1))] : []),
      ]),
    ),
    str(13, 'Windows'),
    str(14, 'user_input'),
    str(15, session.userAgent || DEFAULT_USER_AGENT),
    str(16, 'desktop_web'),
    fieldBytes(19, Buffer.concat([str(1, session.deviceToken), fieldFloat(2, session.dpr || 1)])),
  ]);

  const capabilities = CLIENT_CAPABILITIES.map(([name, level]) =>
    fieldBytes(18, Buffer.concat([str(1, name), fieldBytes(2, fieldVarint(1, level))])),
  );

  const envelope = Buffer.concat([
    fieldBytes(1, clientContext),
    fieldBytes(2, Buffer.concat([fieldVarint(1, t.us1), fieldVarint(2, t.us2), fieldVarint(3, loggedIn ? 2 : 6)])),
    fieldBytes(3, fieldVarint(4, 1)),
    str(4, ''),
    fieldBytes(5, Buffer.concat([fieldVarint(1, t.ms1), fieldVarint(3, t.ms2)])),
    str(6, ids.responseId),
    str(7, loggedIn ? Buffer.concat([fieldVarint(12, 1), fieldVarint(13, 1)]) : ''),
    fieldBytes(9, str(2, 'en_US')),
    fieldBytes(
      10,
      Buffer.concat([
        str(1, requestUuid),
        ...(loggedIn ? [str(3, traceUuid ?? randomUUID())] : []),
        str(4, ids.conversationId),
      ]),
    ),
    fieldBytes(15, str(4, session.timezone || 'UTC')),
    ...(loggedIn ? [fieldBytes(16, fieldVarint(22, 1))] : []),
    ...capabilities,
    fieldBytes(20, Buffer.from(loggedIn ? [0x03, 0x06] : [0x06])),
    ...(loggedIn ? [fieldBytes(23, Buffer.concat([fieldVarint(1, 5), str(3, 'blocking_confirmation')]))] : []),
    fieldVarint(26, 0),
  ]);

  const messageMeta = Buffer.concat([
    str(1, ids.messageId),
    fieldBytes(
      2,
      Buffer.concat([str(1, ids.conversationId), fieldVarint(2, t.msgMs), fieldVarint(3, t.msgNs)]),
    ),
    turn === 0 ? fieldVarint(5, 1) : str(4, parentToken),
  ]);

  const message = Buffer.concat([fieldBytes(1, messageMeta), str(2, text), fieldBytes(4, str(1, String(turn * 2)))]);
  return Buffer.concat([fieldBytes(1, envelope), fieldBytes(2, message)]);
}

export function buildDataFrameJson(proto, responseId) {
  return JSON.stringify({ 'req-id': responseId, payload: proto.toString('base64') });
}

/** The gateway WebSocket URL. Contains the Authorization token: never log it. */
export function buildGatewayUrl(session, gatewayUrl = GATEWAY_URL_PREFIX) {
  const params = new URLSearchParams({
    'x-dgw-appid': session.appId || DEFAULT_APP_ID,
    'x-dgw-appversion': '1.0.0',
    'x-dgw-authtype': '15:0',
    'x-dgw-version': '5',
    'x-dgw-uuid': '0',
    'x-dgw-tier': 'prod',
    Authorization: session.token,
    'x-dgw-app-origin': 'meta.ai',
    'x-dgw-app-clippy-request-id': randomUUID(),
  });
  return `${gatewayUrl}?${params.toString()}`;
}

export function extractMarkdownText(viewModelJson) {
  let parsed;
  try {
    parsed = JSON.parse(viewModelJson);
  } catch {
    return '';
  }
  const parts = [];
  const walk = (node) => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const typename = typeof node.__typename === 'string' ? node.__typename : '';
    // Thinking status, thought steps and suggested follow-ups are not part of the answer.
    if (HIDDEN_NODE.test(typename)) return;
    if (/CodeBlock|Code/i.test(typename)) {
      const code = typeof node.code === 'string' ? node.code : typeof node.content === 'string' ? node.content : typeof node.text === 'string' ? node.text : '';
      const lang = typeof node.language === 'string' ? node.language : '';
      if (code) {
        parts.push(`\`\`\`${lang}\n${code}\n\`\`\``);
        return;
      }
    }
    if (typename.includes('MarkdownText') && typeof node.text === 'string') {
      parts.push(node.text);
      return;
    }
    const hasObjectChild = Object.values(node).some((value) => value && typeof value === 'object');
    if (!hasObjectChild) {
      for (const key of ['text', 'content', 'code', 'value']) {
        if (typeof node[key] === 'string' && node[key]) { parts.push(node[key]); break; }
      }
      return;
    }
    Object.entries(node).forEach(([key, value]) => {
      // embedded_screens is the side panel that lists the thinking steps.
      if (key !== 'embedded_screens' && value && typeof value === 'object') walk(value);
    });
  };
  walk(parsed.sections ?? parsed.response?.sections ?? parsed);
  return parts.join('\n\n');
}

/** True when the rich rendering dropped a <tag> that the plain text still has. */
function lostTags(markdown, plain) {
  return (plain.match(TAG_PATTERN) ?? []).some((tag) => !markdown.includes(tag));
}

/** The "e.xxxx" token in a reply, needed to continue the conversation. It is length-prefixed. */
export function findReplyToken(frameBody) {
  const raw = frameBody.toString('latin1');
  for (const match of raw.matchAll(/e\.(?=[\w-]{10})/g)) {
    const length = raw.charCodeAt(match.index - 1);
    const token = raw.slice(match.index, match.index + length);
    if (length >= 20 && length <= 60 && token.length === length && /^e\.[\w-]+$/.test(token)) return token;
  }
  return null;
}

/** Returns { markdown, plain, done, error?, reasoning? } for one DATA frame body, or null if it carries neither. */
export function decodeReplyChunk(frameBody) {
  const top = readFields(frameBody.subarray(SEQ_BYTES));
  const chunkField = firstField(top, 1, 2);
  if (!chunkField) return null;
  const chunkFields = readFields(chunkField.value);
  const errorField = firstField(chunkFields, 10, 2);
  const errorMessage = errorField && firstField(readFields(errorField.value), 1, 2)?.value.toString('utf8');
  if (errorMessage) return { markdown: '', plain: '', done: false, error: errorMessage };
  const reasoningField = firstField(chunkFields, 5, 2);
  let reasoning;
  if (reasoningField) {
    const fields = readFields(reasoningField.value);
    const text = firstField(fields, 2, 2);
    if (text) reasoning = { text: text.value.toString('utf8'), done: firstField(fields, 3, 0)?.value === 1n };
  }
  const responseField = firstField(chunkFields, 4, 2);
  if (!responseField) return reasoningField ? { markdown: '', plain: '', done: false, reasoning: reasoning ?? null } : null;
  const response = readFields(responseField.value);
  const jsonField = firstField(response, 10, 2);
  const plainField = firstField(response, 2, 2);
  const plain = plainField ? plainField.value.toString('utf8') : '';
  let markdown = jsonField ? extractMarkdownText(jsonField.value.toString('utf8')) : '';
  if (plain && (!markdown || markdown.length < plain.length * MARKDOWN_PLAIN_RATIO || lostTags(markdown, plain))) markdown = plain;
  return {
    markdown,
    plain,
    done: firstField(response, 5, 0)?.value === 1n,
    ...(reasoning && { reasoning }),
  };
}

/**
 * Folds one reasoning update into `state` and returns all reasoning so far. Each update holds its
 * whole segment, so it replaces the open one; a completed segment is kept and the next starts fresh.
 */
export function addReasoning(state, { text, done }) {
  const previous = state.finished.at(-1);
  if (previous !== undefined && text.startsWith(previous)) state.finished.pop();
  if (done) state.finished.push(text);
  return (done ? state.finished : [...state.finished, text]).join('\n\n');
}

/** Strip the live token (raw or URL-encoded) and any Authorization= query value from error text. */
export function scrubSecrets(text, token) {
  let out = String(text ?? '');
  if (token) {
    out = out.replaceAll(token, TOKEN_PLACEHOLDER);
    const encoded = encodeURIComponent(token);
    if (encoded !== token) out = out.replaceAll(encoded, TOKEN_PLACEHOLDER);
  }
  return out.replace(/Authorization=[^&\s"'`]*/gi, `Authorization=${TOKEN_PLACEHOLDER}`);
}

function emitExtension(hook, sent, next) {
  if (!next) return sent;
  if (next.startsWith(sent)) {
    const delta = next.slice(sent.length);
    if (delta) hook?.(delta);
    return next;
  }
  if (!sent) {
    hook?.(next);
    return next;
  }
  return sent;
}

/**
 * One Meta AI conversation on one gateway WebSocket. Each send() is a turn in the same chat.
 * Decoder text is cumulative; hooks receive deltas. Never logs reasoning (it can contain account data).
 */
export function openMetaChat({
  session, gatewayUrl, timeoutMs = DEFAULT_TIMEOUT_MS, WebSocketImpl = WebSocket, pingIntervalMs = PING_INTERVAL_MS,
}) {
  const conversationId = randomUUID();
  const requestUuid = randomUUID();
  const finishedIds = [];
  let turn = 0;
  let parentToken = null;
  let current = null;
  let socket = null;
  let pingTimer;
  let closed = false;

  /** Drops the socket only. The conversation lives on the server, so the next send reconnects to it. */
  function disconnect() {
    clearInterval(pingTimer);
    const old = socket;
    socket = null;
    if (old && (old.readyState === WebSocketImpl.OPEN || old.readyState === WebSocketImpl.CONNECTING)) old.terminate();
  }

  function settle(error, text) {
    const active = current;
    if (!active) return;
    current = null;
    clearTimeout(active.deadline);
    active.signal?.removeEventListener('abort', active.onAbort);
    finishedIds.push(active.responseId);
    if (error) {
      if (error instanceof MetaError) error.message = scrubSecrets(error.message, session.token);
      active.reject(error);
      return;
    }
    if (!active.sentText && text) active.onText?.(text);
    active.resolve(text);
  }

  function fail(error) {
    disconnect();
    settle(error);
  }

  function sendChat() {
    if (!current) return;
    const proto = buildChatRequestProto({
      session,
      ids: { conversationId, messageId: randomUUID(), responseId: current.responseId },
      text: current.prompt,
      nonce: randomNonce(),
      requestUuid,
      turn,
      parentToken,
    });
    socket.send(encodeClientDataFrame(turn, buildDataFrameJson(proto, current.responseId)));
    turn += 1;
  }

  function handleDataFrame(body) {
    // Late frames from an earlier turn must not end the current one.
    if (!current || finishedIds.some((id) => body.includes(id))) return;
    let chunk;
    try {
      chunk = decodeReplyChunk(body);
    } catch {
      return;
    }
    // Reasoning is free text, so reasoning-only frames are never searched for the token.
    if (!chunk?.reasoning || chunk.done || chunk.markdown || chunk.plain) parentToken = findReplyToken(body) ?? parentToken;
    if (!chunk) return;
    if (chunk.error) {
      // A refused message does not end the chat, so the socket stays open for a retry.
      settle(new MetaError('reject', `Meta AI rejected the request: "${chunk.error}"`));
      return;
    }
    if (chunk.reasoning) {
      const folded = addReasoning(current.reasoningState, chunk.reasoning);
      current.sentReasoning = emitExtension(current.onReasoning, current.sentReasoning, folded);
    }
    const text = chunk.markdown || (chunk.plain.startsWith(current.latest) ? chunk.plain : '');
    if (text && text !== current.latest) {
      current.latest = text;
      current.sentText = emitExtension(current.onText, current.sentText, text);
    }
    if (chunk.plain) current.plain = chunk.plain;
    if (chunk.done) {
      const finalText = current.latest || current.plain;
      if (!finalText) fail(new MetaError('empty', 'Meta AI returned an empty answer'));
      else settle(null, finalText);
    }
  }

  function connect() {
    const url = buildGatewayUrl(session, gatewayUrl || GATEWAY_URL_PREFIX);
    const userAgent = session.userAgent || DEFAULT_USER_AGENT;
    let ws;
    try {
      ws = new WebSocketImpl(url, { origin: ORIGIN, headers: { 'User-Agent': userAgent } });
      socket = ws;
    } catch {
      fail(new MetaError('socket', 'Could not open the Meta AI connection: check gatewayUrl in configs/metaai.json'));
      return;
    }
    ws.on('open', () => {
      if (ws !== socket) return;
      const headers = {
        'x-dgw-app-x-ecto-conversation-id': conversationId,
        'x-dgw-app-client-payload-type': 'PROTO_INSIDE_JSON',
      };
      socket.send(encodeFrame(FRAME.HEADERS, Buffer.from(JSON.stringify(headers), 'utf8')));
      pingTimer = setInterval(() => {
        if (socket.readyState === WebSocketImpl.OPEN) socket.send(Buffer.from([FRAME.PING]));
      }, pingIntervalMs);
      pingTimer.unref?.();
    });

    ws.on('message', (data) => {
      if (ws !== socket) return undefined;
      const raw = Buffer.from(data);
      const frame = parseFrame(raw);
      if (frame.type === FRAME.HEADERS) {
        let info = null;
        try { info = JSON.parse(frame.body.toString('utf8')); } catch { /* refused below */ }
        if (info?.code !== 200) return fail(new MetaError('handshake', `Meta AI gateway refused the session (code ${info?.code ?? 'unknown'})`));
        sendChat();
      } else if (frame.type === FRAME.DATA) {
        handleDataFrame(frame.body);
      }
    });

    ws.on('unexpected-response', (_request, response) => {
      const rejected = response.statusCode === HTTP_UNAUTHORIZED || response.statusCode === HTTP_FORBIDDEN;
      let body = '';
      let reported = false;
      const report = () => {
        if (reported) return;
        reported = true;
        const detail = scrubSecrets(body.replace(/\s+/g, ' ').trim().slice(0, REJECTION_BODY_MAX_CHARS), session.token);
        const base = rejected
          ? `Meta AI rejected the token (HTTP ${response.statusCode})`
          : `Meta AI WebSocket upgrade failed (HTTP ${response.statusCode})`;
        fail(new MetaError(rejected ? 'auth' : 'upgrade', detail ? `${base}. Meta AI said: ${detail}` : base, { httpStatus: response.statusCode }));
      };
      response.setEncoding('utf8');
      response.on('data', (chunk) => { if (body.length < REJECTION_BODY_MAX_CHARS) body += chunk; });
      response.on('end', report);
      response.on('error', report);
      response.on('close', report);
    });

    ws.on('error', (error) => { if (ws === socket) fail(new MetaError('socket', `WebSocket error: ${error.code ?? error.message}`)); });
    ws.on('close', () => {
      if (ws !== socket) return;
      disconnect();
      const partial = current?.latest || current?.plain;
      if (partial) settle(null, partial);
      else settle(new MetaError('closed', 'Connection closed before the reply completed'));
    });
  }

  return {
    /** False once closed, or when Meta AI sent nothing to continue the chat with. */
    get alive() {
      return !closed && (turn === 0 || parentToken !== null);
    },
    close() {
      closed = true;
      disconnect();
    },
    send(prompt, { onText, onReasoning, signal } = {}) {
      return new Promise((resolve, reject) => {
        const aborted = () => signal.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' });
        if (signal?.aborted) return reject(aborted());
        if (closed) return reject(new MetaError('closed', 'The Meta AI chat is closed'));
        if (turn > 0 && !parentToken) return reject(new MetaError('closed', 'Meta AI sent no continuation token, so the chat cannot go on. Turn chunking off.'));
        current = {
          prompt, onText, onReasoning, signal, resolve, reject,
          responseId: randomUUID(), latest: '', plain: '', sentText: '', sentReasoning: '', reasoningState: { finished: [] },
        };
        current.onAbort = () => fail(aborted());
        signal?.addEventListener('abort', current.onAbort, { once: true });
        current.deadline = setTimeout(
          () => fail(new MetaError('timeout', `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for Meta AI`)),
          timeoutMs,
        );
        if (!socket) connect();
        else sendChat();
        return undefined;
      });
    },
  };
}

/** One prompt in a chat of its own. */
export async function streamChat({ prompt, onText, onReasoning, signal, ...options }) {
  const chat = openMetaChat(options);
  try {
    return await chat.send(prompt, { onText, onReasoning, signal });
  } finally {
    chat.close();
  }
}
