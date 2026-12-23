import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createAppServer, ROOT_DIR_FOR_TESTS } from './serverImport.js';

export function makeSandbox(mutateConfig, { enableEcho = false, mutateProviders } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'webappsai-'));
  const root = path.join(base, 'project');
  fs.mkdirSync(root);
  fs.copyFileSync(path.join(ROOT_DIR_FOR_TESTS, 'config.json'), path.join(root, 'config.json'));
  fs.cpSync(path.join(ROOT_DIR_FOR_TESTS, 'configs'), path.join(root, 'configs'), { recursive: true });
  if (enableEcho) {
    const echoFile = path.join(root, 'configs', 'echo.json');
    const echo = JSON.parse(fs.readFileSync(echoFile, 'utf8'));
    fs.writeFileSync(echoFile, JSON.stringify({ ...echo, enabled: true }, null, 2));
  }
  if (mutateProviders) {
    for (const [name, patch] of Object.entries(mutateProviders)) {
      const file = path.join(root, 'configs', `${name}.json`);
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      patch(data);
      fs.writeFileSync(file, JSON.stringify(data, null, 2));
    }
  }
  if (mutateConfig) {
    const file = path.join(root, 'config.json');
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    mutateConfig(config);
    fs.writeFileSync(file, JSON.stringify(config, null, 2));
  }
  return { root, dataDir: path.join(base, 'data'), cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

/** Starts the real server on an ephemeral port. Adapters can be replaced with fakes. */
export async function startServer({ mutateConfig, mutateProviders, adapters, enableEcho } = {}) {
  const sandbox = makeSandbox(mutateConfig, { enableEcho, mutateProviders });
  const app = createAppServer({ root: sandbox.root, dataDir: sandbox.dataDir, listenPort: 0, adapters });
  const { port } = await app.start();
  return {
    app,
    sandbox,
    port,
    base: `http://127.0.0.1:${port}`,
    async stop() {
      await app.stop();
      sandbox.cleanup();
    },
  };
}

export async function call(base, route, { method = 'GET', body, headers = {} } = {}) {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON, e.g. SSE or HTML */ }
  return { status: response.status, headers: response.headers, text, json };
}

/** Raw request, for paths and headers that fetch() would normalise or refuse (Host, ../). */
export function rawRequest(port, { method = 'GET', path: requestPath, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: requestPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

/** An adapter that follows the contract but delegates `complete` to a test function. */
export function fakeAdapter(handler, capabilities = {}) {
  return {
    id: 'fake',
    capabilities: { nativeStreaming: false, reasoning: 'none', maxConcurrency: 4, ...capabilities },
    models: (config) => config?.models ?? [],
    status: () => ({ state: 'ready', detail: 'fake' }),
    complete: handler,
    dispose: async () => {},
  };
}

/** The text of the last canonical message: what the user (or tool) just said. */
export const lastText = (request) => request.canonical.messages.at(-1).text;

export const chatBody = (extra = {}) => ({ model: 'copilot', messages: [{ role: 'user', content: 'hello' }], ...extra });
