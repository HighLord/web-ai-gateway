import http from 'node:http';
import { WebSocketServer } from 'ws';
import { fieldBytes, fieldVarint } from '../../src/adapters/metaai/protobuf.js';
import { encodeFrame, parseFrame, FRAME, SEQ_BYTES } from '../../src/adapters/metaai/frames.js';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function markdownView(text) {
  return JSON.stringify({ sections: [{ __typename: 'MarkdownText', text }] });
}

/** A server DATA frame: 2-byte sequence then protobuf chunk.1 { 4: reply, 5: reasoning, 10: error }. */
export function encodeReplyFrame({ sequence = 1, plain = '', markdown, done = false, reasoning, error } = {}) {
  const str = (field, value) => fieldBytes(field, value);
  const chunkParts = [];
  if (error) chunkParts.push(fieldBytes(10, str(1, error)));
  if (reasoning) {
    chunkParts.push(fieldBytes(5, Buffer.concat([
      ...(reasoning.id ? [str(1, reasoning.id)] : []),
      ...(reasoning.text ? [str(2, reasoning.text)] : []),
      ...(reasoning.done ? [fieldVarint(3, 1)] : []),
    ])));
  }
  if (plain || markdown || done) {
    const view = markdown ?? (plain ? markdownView(plain) : '');
    chunkParts.push(fieldBytes(4, Buffer.concat([
      ...(plain ? [str(2, plain)] : []),
      ...(done ? [fieldVarint(5, 1)] : []),
      ...(view ? [str(10, view)] : []),
    ])));
  }
  // The reply token the real gateway sends; needed to continue a conversation.
  if (done) chunkParts.push(str(9, 'e.mockContinuationToken0001'));
  const proto = fieldBytes(1, Buffer.concat(chunkParts));
  const seq = Buffer.alloc(SEQ_BYTES);
  seq.writeUInt16LE(sequence);
  return encodeFrame(FRAME.DATA, Buffer.concat([seq, proto]));
}

export const headersOk = () => encodeFrame(FRAME.HEADERS, Buffer.from(JSON.stringify({ code: 200 }), 'utf8'));
export const headersRefuse = (code = 403) => encodeFrame(FRAME.HEADERS, Buffer.from(JSON.stringify({ code }), 'utf8'));

/**
 * A local stand-in for Meta AI's gateway: real WebSocket, real binary frames.
 * `scenario` is a function (connection) => Promise run after the chat DATA arrives, or a name below.
 */
export const SCENARIOS = {
  stream: async (c) => {
    const parts = c.text.split('|');
    let soFar = '';
    for (const [index, part] of parts.entries()) {
      soFar += part;
      c.send(encodeReplyFrame({ sequence: index + 1, plain: soFar, done: index === parts.length - 1 }));
      await sleep(2);
    }
  },
  reasoning: async (c) => {
    c.send(encodeReplyFrame({ sequence: 1, reasoning: { id: 'reasoning-1', text: 'first thought' } }));
    c.send(encodeReplyFrame({ sequence: 2, reasoning: { id: 'reasoning-1', text: 'first thought, then more', done: true } }));
    c.send(encodeReplyFrame({ sequence: 3, plain: 'final answer', done: true }));
  },
  reject: async (c) => {
    c.send(encodeReplyFrame({ sequence: 1, error: 'Request blocked by the security filter' }));
  },
  close: async (c) => { c.socket.close(); },
  dropSocket: async (c) => { c.socket.terminate(); },
  empty: async (c) => { c.send(encodeReplyFrame({ sequence: 1, plain: '', done: true })); },
  refuseHeaders: async (c) => { c.send(headersRefuse(500)); },
  // Never answers. The timer is unref'd so a pending silence cannot keep the test process alive.
  silence: () => new Promise((resolve) => { setTimeout(resolve, 10_000).unref(); }),
  slow: async (c) => {
    let soFar = '';
    for (let i = 0; i < 50; i += 1) {
      soFar += `w${i} `;
      c.send(encodeReplyFrame({ sequence: i + 1, plain: soFar, done: false }));
      await sleep(40);
    }
    c.send(encodeReplyFrame({ sequence: 51, plain: `${soFar}end`, done: true }));
  },
};

export async function startMockMetaAi({ scenario = 'stream', text = 'Hello|, |world', rejectStatus = null, rejectBody = 'Unauthorized: token expired', headersCode = 200 } = {}) {
  const connections = [];
  const state = { scenario, text, headersCode };

  const server = http.createServer();
  const wss = new WebSocketServer({
    server,
    verifyClient: (info, callback) => {
      if (rejectStatus) return callback(false, rejectStatus, rejectBody);
      return callback(true);
    },
  });

  wss.on('connection', (socket, request) => {
    const connection = {
      socket,
      url: new URL(request.url, 'http://mock'),
      headers: request.headers,
      frames: [],
      clientHeaders: null,
      requestJson: null,
      requestProto: null,
      closed: false,
      get text() { return state.text; },
      send: (data) => { if (socket.readyState === socket.OPEN) socket.send(data); },
    };
    connections.push(connection);
    socket.on('close', () => { connection.closed = true; });
    socket.on('message', async (raw) => {
      const buffer = Buffer.from(raw);
      const frame = parseFrame(buffer);
      connection.frames.push({ type: frame.type, body: frame.body, raw: buffer });
      if (frame.type === FRAME.HEADERS) {
        try { connection.clientHeaders = JSON.parse(frame.body.toString('utf8')); } catch { connection.clientHeaders = null; }
        if (typeof state.scenario === 'string' && state.scenario === 'refuseHeaders') {
          connection.send(headersRefuse(500));
          return;
        }
        if (state.headersCode !== 200) {
          connection.send(headersRefuse(state.headersCode));
          return;
        }
        connection.send(headersOk());
        return;
      }
      if (frame.type !== FRAME.DATA) return;
      try {
        connection.requestJson = JSON.parse(frame.body.subarray(SEQ_BYTES).toString('utf8'));
        connection.requestProto = Buffer.from(connection.requestJson.payload, 'base64');
      } catch {
        connection.requestJson = null;
      }
      const run = typeof state.scenario === 'function' ? state.scenario : SCENARIOS[state.scenario];
      await run(connection);
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `ws://127.0.0.1:${port}`,
    connections,
    setScenario: (name, newText) => { state.scenario = name; if (newText !== undefined) state.text = newText; },
    get lastProto() { return connections.at(-1)?.requestProto; },
    get lastJson() { return connections.at(-1)?.requestJson; },
    async stop() {
      for (const client of wss.clients) client.terminate();
      await new Promise((resolve) => wss.close(resolve));
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
