import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import {
  CHATHUB_DEFAULT_URL, DEFAULT_SOURCE, USER_AGENT, DEFAULT_TIMEOUT_MS, CLIENT_INFO_BY_SOURCE, ORIGINS, URL_PROFILES,
  OPTIONS_SETS, ALLOWED_MESSAGE_TYPES, ENTITY_ANNOTATION_TYPES, SIGNALR,
} from './constants.js';

const SUCCESS_RESULT = 'Success';
const CHAT_TARGET = 'chat';
const UPDATE_TARGET = 'update';
const STATUS_MESSAGE_TYPES = new Set(['Progress', 'InternalSearchQuery', 'InternalLoaderMessage']);
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
/** Enough of a rejected upgrade's body to see why Copilot refused, without buffering a whole page. */
const REJECTION_BODY_MAX_CHARS = 300;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** `kind` says what went wrong so the adapter can map it: auth | timeout | upgrade | handshake | result | closed | socket. */
export class CopilotError extends Error {
  constructor(kind, message, extra = {}) {
    super(message);
    this.name = 'CopilotError';
    this.kind = kind;
    this.httpStatus = extra.httpStatus;
    this.resultValue = extra.resultValue;
  }
}

function urlProfile(source) {
  return URL_PROFILES[source] ?? URL_PROFILES[DEFAULT_SOURCE];
}

/** The Chathub WebSocket URL. Contains the access token: never log it. */
export function buildUrl({ baseUrl = CHATHUB_DEFAULT_URL, session, conversationId, requestId, sessionId, urlParams = {} }) {
  const profile = urlProfile(session.source);
  const params = new URLSearchParams({
    chatsessionid: requestId,
    XRoutingParameterSessionKey: session.oid,
    clientrequestid: requestId,
    'X-SessionId': sessionId,
    ConversationId: conversationId,
    access_token: session.token,
  });
  params.set('source', profile.sourceParam);
  params.set('product', 'Office');
  params.set('agentHost', 'Bizchat.FullScreen');
  params.set('licenseType', profile.licenseType);
  params.set('isEdu', 'false');
  params.set('agent', 'web');
  params.set('scenario', profile.scenario);
  for (const [key, value] of Object.entries(urlParams)) {
    if (key !== 'access_token') params.set(key, String(value));
  }
  return `${baseUrl}/${session.oid}@${session.tid}?${params.toString()}`;
}

/** Recursively merges plain objects; arrays and scalars in `source` replace the target value. */
function mergeDeep(target, source) {
  for (const [key, value] of Object.entries(source ?? {})) {
    if (UNSAFE_KEYS.has(key)) continue;
    const bothObjects = value && typeof value === 'object' && !Array.isArray(value) && target[key] && typeof target[key] === 'object' && !Array.isArray(target[key]);
    if (bothObjects) mergeDeep(target[key], value);
    else target[key] = value;
  }
  return target;
}

function buildOptionsSets(mode) {
  const removed = new Set(mode.removeOptionsSets ?? []);
  return [...new Set([...OPTIONS_SETS.filter((option) => !removed.has(option)), ...(mode.addOptionsSets ?? [])])];
}

/** The SignalR "chat" invocation argument. `tone` is what actually selects the model mode. */
export function buildChatArguments({ prompt, requestId, sessionId, mode, clientInfoBase, timeZone = 'UTC', timeZoneOffset = 0 }) {
  const clientInfo = { ...clientInfoBase, clientSessionId: sessionId };
  const args = {
    source: 'officeweb',
    clientCorrelationId: requestId,
    sessionId,
    optionsSets: buildOptionsSets(mode),
    streamingMode: 'ConciseWithPadding',
    options: {},
    extraExtensionParameters: {},
    allowedMessageTypes: ALLOWED_MESSAGE_TYPES,
    sliceIds: [],
    threadLevelGptId: {},
    requestId,
    traceId: requestId,
    isStartOfSession: false,
    clientInfo,
    message: {
      author: 'user',
      inputMethod: 'Keyboard',
      text: prompt,
      entityAnnotationTypes: ENTITY_ANNOTATION_TYPES,
      requestId,
      locationInfo: { timeZoneOffset, timeZone },
      locale: 'en-us',
      messageType: 'Chat',
      experienceType: 'Default',
      adaptiveCards: [],
      messageAnnotations: [],
      clientPreferences: {},
      connectedFederatedConnections: ['dummyId'],
      clientInfo,
    },
    isSbsSupported: true,
    tone: mode.tone || 'Magic',
    renderReferencesBehindEOS: true,
    disconnectBehavior: 'continue',
    plugins: [{ Id: 'BingWebSearch', Source: 'BuiltIn' }],
  };
  // Per-mode overrides apply last so a mode can change anything captured from the browser;
  // the fields this gateway owns are pinned again afterwards.
  mergeDeep(args, mode.argOverrides);
  mergeDeep(args.message, mode.messageOverrides);
  args.message.text = prompt;
  args.message.requestId = requestId;
  args.requestId = requestId;
  return args;
}

const encodeFrame = (payload) => JSON.stringify(payload) + SIGNALR.RECORD_SEPARATOR;

/**
 * Sends one prompt and streams the reply over a fresh Chathub WebSocket (one socket per turn, like the browser).
 * Calls onDelta(text) per chunk and onStatus({kind, text}) for progress messages; resolves with the full text.
 * `WebSocketImpl` and `baseUrl` exist so tests can talk to a local mock server.
 */
export function streamChat({
  session, prompt, conversationId = randomUUID(), onDelta = () => {}, onStatus, signal, mode = {}, baseUrl,
  idleTimeoutMs = mode.timeoutMs ?? DEFAULT_TIMEOUT_MS, timeZone, timeZoneOffset, WebSocketImpl = WebSocket,
}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' }));
      return;
    }
    const requestId = randomUUID().replaceAll('-', '');
    const sessionId = randomUUID();
    const source = session.source in ORIGINS ? session.source : DEFAULT_SOURCE;
    const url = buildUrl({ baseUrl, session: { ...session, source }, conversationId, requestId, sessionId, urlParams: mode.urlParams });
    const clientInfoBase = CLIENT_INFO_BY_SOURCE[source];

    let socket;
    try {
      socket = new WebSocketImpl(url, { headers: { Origin: ORIGINS[source], 'User-Agent': USER_AGENT } });
    } catch {
      // The library's own message would contain the full URL, and with it the access token.
      reject(new CopilotError('socket', 'Could not open the Chathub connection: check chathubBaseUrl in configs/copilot.json'));
      return;
    }

    let settled = false;
    let handshakeDone = false;
    let streamedText = '';
    let finalText = '';
    let timeoutHandle;

    // Idle timeout: restarts whenever Copilot sends something other than a ping, so a long
    // "think deeper" run that keeps reporting progress is not cut off.
    const armTimeout = () => {
      clearTimeout(timeoutHandle);
      timeoutHandle = setTimeout(
        () => fail(new CopilotError('timeout', `Timed out after ${Math.round(idleTimeoutMs / 1000)}s of silence from Copilot`)),
        idleTimeoutMs,
      );
    };
    armTimeout();

    function cleanup() {
      clearTimeout(timeoutHandle);
      signal?.removeEventListener('abort', onAbort);
      if (socket.readyState === WebSocketImpl.OPEN || socket.readyState === WebSocketImpl.CONNECTING) socket.terminate();
    }
    function fail(error) {
      if (settled) return;
      settled = true;
      cleanup();
      if (error instanceof CopilotError && session.token) error.message = error.message.replaceAll(session.token, '<token>');
      reject(error);
    }
    function succeed() {
      if (settled) return;
      settled = true;
      if (!streamedText && finalText) {
        // The reply arrived only in the final message; still deliver it to the caller.
        streamedText = finalText;
        onDelta(finalText);
      }
      cleanup();
      resolve(streamedText);
    }
    function onAbort() {
      fail(signal.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' }));
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    function processUpdate(update) {
      if (typeof update.writeAtCursor === 'string') {
        streamedText += update.writeAtCursor;
        onDelta(update.writeAtCursor);
        return;
      }
      for (const message of update.messages ?? []) {
        // Chat replies carry no messageType; Progress, Suggestion, etc. do.
        const isBotChat = message.author === 'bot' && !message.messageType;
        if (!isBotChat && STATUS_MESSAGE_TYPES.has(message.messageType) && typeof message.text === 'string' && message.text) {
          onStatus?.({ kind: message.messageType, text: message.text });
          continue;
        }
        if (!isBotChat || typeof message.text !== 'string') continue;
        if (update.cursor) {
          streamedText += message.text; // first chunk of a streamed reply
          onDelta(message.text);
        } else {
          finalText = message.text;
        }
      }
    }

    function handleFrame(frame) {
      switch (frame.type) {
        case undefined: {
          // Handshake acknowledgement ({} or {"error": "..."}).
          if (frame.error) return fail(new CopilotError('handshake', `Handshake failed: ${frame.error}`));
          if (handshakeDone) return undefined;
          handshakeDone = true;
          socket.send(encodeFrame({ type: SIGNALR.TYPE_PING }));
          const invocation = {
            arguments: [buildChatArguments({ prompt, requestId, sessionId, mode, clientInfoBase, timeZone, timeZoneOffset })],
            invocationId: '0',
            target: CHAT_TARGET,
            type: SIGNALR.TYPE_INVOCATION,
          };
          socket.send(encodeFrame(invocation));
          return undefined;
        }
        case SIGNALR.TYPE_UPDATE:
          if (frame.target === UPDATE_TARGET) for (const update of frame.arguments ?? []) processUpdate(update);
          return undefined;
        case SIGNALR.TYPE_COMPLETION: {
          const result = frame.item?.result;
          if (result && result.value !== SUCCESS_RESULT) {
            return fail(new CopilotError('result', `Copilot returned ${result.value}: ${result.message ?? 'no detail'}`, { resultValue: String(result.value) }));
          }
          if (result?.message) finalText = result.message;
          return succeed();
        }
        case SIGNALR.TYPE_STREAM_COMPLETION:
          return succeed();
        case SIGNALR.TYPE_PING:
          socket.send(encodeFrame({ type: SIGNALR.TYPE_PING }));
          return undefined;
        case SIGNALR.TYPE_CLOSE:
          return fail(new CopilotError('closed', `Copilot closed the connection: ${frame.error ?? 'no detail'}`));
        default:
          return undefined;
      }
    }

    socket.on('open', () => socket.send(encodeFrame({ protocol: 'json', version: 1 })));

    socket.on('message', (data) => {
      for (const record of data.toString().split(SIGNALR.RECORD_SEPARATOR)) {
        if (!record) continue;
        let frame;
        try {
          frame = JSON.parse(record);
        } catch {
          continue; // ignore a malformed record rather than abort the whole reply
        }
        if (frame.type !== SIGNALR.TYPE_PING) armTimeout();
        handleFrame(frame);
      }
    });

    socket.on('unexpected-response', (_request, response) => {
      const rejected = response.statusCode === HTTP_UNAUTHORIZED || response.statusCode === HTTP_FORBIDDEN;
      let body = '';
      let reported = false;
      // Read the refusal body so the error says why (expired token, wrong origin, blocked...), not just the code.
      const report = () => {
        if (reported) return;
        reported = true;
        const detail = body.replace(/\s+/g, ' ').trim().slice(0, REJECTION_BODY_MAX_CHARS);
        const base = rejected ? `Copilot rejected the token (HTTP ${response.statusCode})` : `Copilot WebSocket upgrade failed (HTTP ${response.statusCode})`;
        fail(new CopilotError(rejected ? 'auth' : 'upgrade', detail ? `${base}. Copilot said: ${detail}` : base, { httpStatus: response.statusCode }));
      };
      response.setEncoding('utf8');
      response.on('data', (chunk) => { if (body.length < REJECTION_BODY_MAX_CHARS) body += chunk; });
      response.on('end', report);
      response.on('error', report);
      response.on('close', report);
    });

    // Socket error text never includes the URL, so the access token cannot leak through it.
    socket.on('error', (error) => fail(new CopilotError('socket', `WebSocket error: ${error.code ?? error.message}`)));
    socket.on('close', () => fail(new CopilotError('closed', 'Connection closed before the reply completed')));
  });
}
