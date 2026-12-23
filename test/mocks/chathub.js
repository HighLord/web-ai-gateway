import http from 'node:http';
import { WebSocketServer } from 'ws';

const RS = '\x1e';
export const frame = (payload) => JSON.stringify(payload) + RS;
export const update = (payload) => frame({ type: 1, target: 'update', arguments: [payload] });
export const completion = (result = { value: 'Success' }) => frame({ type: 2, invocationId: '0', item: { result } });
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A local stand-in for Copilot's Chathub: real WebSocket, real SignalR JSON framing.
 * `scenario` is a function (connection) => Promise run after the chat invocation arrives, or a name below.
 * Everything the client sent is recorded in `connections` for assertions.
 */
export const SCENARIOS = {
  stream: async (c) => { for (const part of c.text.split('|')) { c.send(update({ writeAtCursor: part })); await sleep(2); } c.send(completion()); },
  cursor: async (c) => {
    c.send(update({ cursor: { offset: 0 }, messages: [{ author: 'bot', text: 'first chunk ' }] }));
    c.send(update({ writeAtCursor: 'then more' }));
    c.send(completion());
  },
  finalOnly: async (c) => { c.send(update({ messages: [{ author: 'bot', text: 'only in the final message' }] })); c.send(completion()); },
  completionMessage: async (c) => { c.send(completion({ value: 'Success', message: 'text carried by the completion' })); },
  progress: async (c) => {
    c.send(update({ messages: [{ author: 'bot', messageType: 'Progress', text: 'Searching the web' }] }));
    c.send(update({ messages: [{ author: 'bot', messageType: 'InternalSearchQuery', text: 'weather today' }] }));
    c.send(update({ messages: [{ author: 'bot', messageType: 'Suggestion', text: 'ignored suggestion' }] }));
    c.send(update({ writeAtCursor: 'answer' }));
    c.send(completion());
  },
  pingFirst: async (c) => { c.send(frame({ type: 6 })); await sleep(20); c.send(update({ writeAtCursor: 'pong seen' })); c.send(completion()); },
  throttled: async (c) => { c.send(completion({ value: 'Throttled', message: 'daily cap reached' })); },
  captcha: async (c) => { c.send(completion({ value: 'CaptchaChallenge', message: 'verify you are human' })); },
  failed: async (c) => { c.send(completion({ value: 'Failed', message: 'something odd' })); },
  closeError: async (c) => { c.send(frame({ type: 7, error: 'server going away' })); },
  dropSocket: async (c) => { c.socket.terminate(); },
  // Never answers. The timer is unref'd so a pending silence cannot keep the test process alive.
  silence: () => new Promise((resolve) => { setTimeout(resolve, 10_000).unref(); }),
  slow: async (c) => { for (let i = 0; i < 50; i += 1) { c.send(update({ writeAtCursor: `w${i} ` })); await sleep(40); } c.send(completion()); },
};

export async function startMockChathub({ scenario = 'stream', text = 'Hello|, |world', rejectStatus = null, rejectBody = 'Unauthorized: token expired' } = {}) {
  const connections = [];
  const state = { scenario, text };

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
      socket, url: new URL(request.url, 'http://mock'), headers: request.headers, frames: [], invocation: null, closed: false,
      get text() { return state.text; },
      send: (data) => { if (socket.readyState === socket.OPEN) socket.send(data); },
    };
    connections.push(connection);
    socket.on('close', () => { connection.closed = true; });
    socket.on('message', async (raw) => {
      for (const record of raw.toString().split(RS)) {
        if (!record) continue;
        const parsed = JSON.parse(record);
        connection.frames.push(parsed);
        if (parsed.protocol) { connection.send(frame({})); continue; }
        if (parsed.type === 4) {
          connection.invocation = parsed;
          const run = typeof state.scenario === 'function' ? state.scenario : SCENARIOS[state.scenario];
          await run(connection);
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `ws://127.0.0.1:${port}/m365Copilot/Chathub`,
    connections,
    setScenario: (name, newText) => { state.scenario = name; if (newText !== undefined) state.text = newText; },
    get lastArguments() { return connections.at(-1)?.invocation?.arguments?.[0]; },
    async stop() {
      for (const client of wss.clients) client.terminate();
      await new Promise((resolve) => wss.close(resolve));
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** A structurally valid (unsigned) JWT carrying the given claims. */
export function fakeJwt(claims) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode(claims)}.signature`;
}

export const fakeJwe = () => ['eyJhbGciOiJkaXIifQ', '', 'iv', 'ciphertext', 'tag'].join('.');
