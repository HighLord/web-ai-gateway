import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ROOT, load, validate, redact, saveConfig } from './configLoader.js';
import { listModels, resolveModel } from './router.js';
import { SecretsStore } from './secretsStore.js';
import { addSteering, listJobs } from './pipeline/batchSteering.js';
import { decodeOpenAI, decodeAnthropic } from './protocol/codecs.js';
import { createSink, sendError } from './protocol/sinks.js';
import { runCompletion, prepareRequest } from './core/gateway.js';
import { LimiterRegistry } from './core/limiter.js';
import { ActivityLog } from './core/activity.js';
import { createAdapters } from './adapters/index.js';
import { RequestError } from './errors.js';
import { checkRequest } from './http/guard.js';
import { readJsonBody, DEFAULT_MAX_BODY_BYTES } from './http/body.js';
import { serveStatic } from './http/staticFiles.js';
import { ExtensionTracker } from './extension/bridge.js';
import { testProvider } from './core/providerTest.js';
import { planRestart } from './restart.js';
import { settingsSchema } from './settingsSchema.js';
import {
  snapshotWorkspace, writeMemory, writeSkill, removeSkill, listPresets, savePreset, loadPreset,
} from './workspace.js';

const SOURCE_DIR = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(SOURCE_DIR, '..', 'public');
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const CORS_ALLOWED_HEADERS = 'authorization, content-type, x-api-key, x-session-id, anthropic-version, anthropic-beta';
const EPOCH_ISO = '1970-01-01T00:00:00Z';
const SHUTDOWN_GRACE_MS = 500;
const MIN_TEST_TIMEOUT_MS = 1_000;
const MAX_TEST_TIMEOUT_MS = 180_000;

function sendJson(res, status, payload, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(payload));
}

function timingSafeMatch(provided, expected) {
  const digest = (value) => crypto.createHash('sha256').update(String(value)).digest();
  return crypto.timingSafeEqual(digest(provided), digest(expected));
}

/** Which API dialect an error response should use. */
function dialectOf(req, pathname) {
  if (pathname.startsWith('/v1/messages')) return 'anthropic';
  if (pathname.startsWith('/v1/models') && req.headers['anthropic-version']) return 'anthropic';
  return 'openai';
}

const notFound = (what = 'Not found') => new RequestError(what, { status: HTTP_NOT_FOUND, code: 'not_found' });

function modelObject(model, dialect) {
  if (dialect === 'anthropic') return { type: 'model', id: model.id, display_name: model.display_name, created_at: EPOCH_ISO };
  return model;
}

export function createAppServer({ root = ROOT, dataDir = path.join(root, 'data'), listenPort, adapters = createAdapters() } = {}) {
  const secrets = new SecretsStore(path.join(dataDir, 'secrets.json'));
  const limiters = new LimiterRegistry();
  const activity = new ActivityLog();
  const extensions = new ExtensionTracker();
  let state = load(root);
  validate(state.global, state.providers, { hasGatewayKey: Boolean(secrets.gatewayKey()) });
  secrets.ensureExtensionToken();

  const maxBodyBytes = () => state.global.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const allowedOrigins = () => state.global.cors?.allowedOrigins ?? [];
  const hasGatewayKey = () => Boolean(secrets.gatewayKey());

  function hasValidApiKey(req) {
    const expected = secrets.gatewayKey();
    if (!expected) return true;
    const bearer = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization ?? ''))?.[1];
    const provided = bearer || String(req.headers['x-api-key'] ?? '');
    return Boolean(provided) && timingSafeMatch(provided, expected);
  }

  function hasValidExtensionToken(req) {
    const provided = String(req.headers['x-extension-token'] ?? '');
    return Boolean(provided) && timingSafeMatch(provided, secrets.get('gateway').extensionToken ?? '');
  }

  // ---- model endpoints ------------------------------------------------------------------

  function handleModels(req, res, pathname) {
    const dialect = dialectOf(req, pathname);
    const models = listModels(state);
    const idMatch = /^\/v1\/models\/(.+)$/.exec(pathname);
    if (idMatch) {
      const model = models.find((candidate) => candidate.id === decodeURIComponent(idMatch[1]));
      if (!model) throw new RequestError(`The model '${idMatch[1]}' does not exist`, { status: HTTP_NOT_FOUND, code: 'model_not_found' });
      return sendJson(res, 200, modelObject(model, dialect));
    }
    if (dialect === 'anthropic') {
      const data = models.map((model) => modelObject(model, dialect));
      return sendJson(res, 200, { data, has_more: false, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null });
    }
    return sendJson(res, 200, { object: 'list', data: models });
  }

  // ---- completion endpoints -------------------------------------------------------------

  async function handleCompletion(req, res, dialect) {
    const decode = dialect === 'anthropic' ? decodeAnthropic : decodeOpenAI;
    const request = decode(await readJsonBody(req, maxBodyBytes()));

    // Abort provider work when the client goes away mid-request.
    const controller = new AbortController();
    res.on('close', () => { if (!res.writableEnded) controller.abort(); });

    const target = resolveModel(state, request.model);
    const sink = createSink({
      dialect,
      stream: request.stream,
      res,
      includeUsage: request.includeUsage,
      exposeReasoning: request.reasoning || target.config.exposeReasoning === true,
    });
    await runCompletion({
      state, adapters, limiters, secrets, activity, request, sink,
      signal: controller.signal,
      sessionId: req.headers['x-session-id'],
      dataDir,
    });
  }

  async function handleCountTokens(req, res) {
    const request = decodeAnthropic(await readJsonBody(req, maxBodyBytes()));
    const { inputTokens } = prepareRequest(state, request, { dataDir });
    return sendJson(res, 200, { input_tokens: inputTokens });
  }

  /** Turns pasted or captured session data into stored credentials, via the provider's own parser. */
  function ingestProviderSession(provider, input) {
    const adapter = adapters[provider];
    if (typeof adapter?.ingestSession !== 'function') {
      throw new RequestError(`Provider "${provider}" does not accept session capture`, { status: HTTP_NOT_FOUND, code: 'not_supported' });
    }
    try {
      secrets.merge(provider, adapter.ingestSession(input));
    } catch (error) {
      extensions.recordCapture(provider, { ok: false, detail: error.message });
      throw error;
    }
    extensions.recordCapture(provider, { ok: true, detail: 'session captured' });
    return { ok: true, status: adapter.status(state.providers[provider] ?? {}, secrets.get(provider)) };
  }

  const runTest = (provider, { model, prompt, timeoutMs } = {}) => {
    if (!state.providers[provider]) throw notFound(`Unknown provider "${provider}"`);
    return testProvider({
      state, adapters, limiters, secrets, activity, provider, dataDir,
      model: typeof model === 'string' && model ? model : undefined,
      prompt: typeof prompt === 'string' && prompt.trim() ? prompt : undefined,
      timeoutMs: Number.isFinite(timeoutMs) ? Math.min(Math.max(timeoutMs, MIN_TEST_TIMEOUT_MS), MAX_TEST_TIMEOUT_MS) : undefined,
    });
  };

  // ---- admin API (dashboard) ------------------------------------------------------------

  function providerStatuses() {
    return Object.fromEntries(Object.entries(state.providers).map(([name, config]) => {
      const adapter = adapters[name];
      const status = adapter ? adapter.status(config, secrets.get(name)) : { state: 'unavailable', detail: 'No adapter is registered for this provider.' };
      return [name, { enabled: config.enabled !== false, capabilities: adapter?.capabilities ?? null, acceptsSession: typeof adapter?.ingestSession === 'function', ...status }];
    }));
  }

  async function handleAdminApi(req, res, pathname) {
    const { method } = req;
    const bodyOf = () => readJsonBody(req, maxBodyBytes());

    if (pathname === '/api/health' && method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        host: state.global.host,
        port: state.global.port,
        defaultModel: state.global.defaultModel,
        unknownModelPolicy: state.global.unknownModelPolicy ?? 'default',
        gatewayAuthEnabled: hasGatewayKey(),
        providers: providerStatuses(),
        extension: extensions.summary(),
      });
    }
    if (pathname === '/api/config' && method === 'GET') {
      return sendJson(res, 200, { global: redact(state.global), providers: redact(state.providers) });
    }
    if (pathname === '/api/settings-schema' && method === 'GET') {
      return sendJson(res, 200, settingsSchema());
    }
    if (pathname === '/api/config' && method === 'POST') {
      const body = await bodyOf();
      if (!body.settings || typeof body.settings !== 'object') throw new RequestError('settings object is required');
      const name = body.name || 'config';
      state = saveConfig(name, body.settings, { root, hasGatewayKey: hasGatewayKey() });
      return sendJson(res, 200, { ok: true, name, global: redact(state.global), providers: redact(state.providers) });
    }
    if (pathname === '/api/default-model' && method === 'POST') {
      const { model } = await bodyOf();
      if (typeof model !== 'string' || !listModels(state).some((candidate) => candidate.id === model)) {
        throw new RequestError('model must be the exact id of an enabled model', { param: 'model' });
      }
      state = saveConfig('config', { ...state.global, defaultModel: model }, { root, hasGatewayKey: hasGatewayKey() });
      return sendJson(res, 200, { ok: true, defaultModel: state.global.defaultModel });
    }
    if (pathname === '/api/secrets' && method === 'GET') return sendJson(res, 200, { scopes: secrets.describe() });
    if (pathname === '/api/secrets' && method === 'POST') {
      const body = await bodyOf();
      secrets.merge(body.scope, body.values);
      return sendJson(res, 200, { ok: true, scopes: secrets.describe() });
    }
    if (pathname === '/api/extension-token' && method === 'GET') return sendJson(res, 200, { token: secrets.ensureExtensionToken() });
    const ingest = /^\/api\/providers\/([a-z0-9_-]+)\/session$/.exec(pathname);
    if (ingest && method === 'POST') return sendJson(res, 200, ingestProviderSession(ingest[1], await bodyOf()));
    const fresh = /^\/api\/providers\/(copilot|metaai|googleai)\/new-chat$/.exec(pathname);
    if (fresh && method === 'POST') {
      adapters[fresh[1]]?.newChat?.();
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/providers/googleai/nid-count' && (method === 'GET' || method === 'DELETE')) {
      if (method === 'DELETE') adapters.googleai?.clearNidCount?.();
      return sendJson(res, 200, { count: adapters.googleai?.nidCount?.() ?? null, live: adapters.googleai?.liveNidCount?.() ?? 0 });
    }
    const test = /^\/api\/providers\/([a-z0-9_-]+)\/test$/.exec(pathname);
    if (test && method === 'POST') {
      const body = await bodyOf();
      return sendJson(res, 200, await runTest(test[1], body));
    }
    if (pathname === '/api/test-all' && method === 'POST') {
      const body = await bodyOf();
      const enabled = Object.entries(state.providers).filter(([, config]) => config.enabled !== false).map(([name]) => name);
      return sendJson(res, 200, { results: await Promise.all(enabled.map((name) => runTest(name, { prompt: body.prompt }))) });
    }
    if (pathname === '/api/sessions' && method === 'GET') return sendJson(res, 200, { sessions: listJobs() });
    if (pathname === '/api/activity' && method === 'GET') return sendJson(res, 200, { entries: activity.recent() });
    if (pathname === '/api/steer' && method === 'POST') {
      const body = await bodyOf();
      if (!addSteering(body.sessionId, body.note ?? '')) throw notFound('No active steerable batch for that session id');
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/restart' && method === 'POST') {
      return sendJson(res, 200, planRestart());
    }
    if (pathname === '/api/workspace' && method === 'GET') {
      return sendJson(res, 200, snapshotWorkspace(dataDir));
    }
    if (pathname === '/api/workspace' && method === 'POST') {
      const body = await bodyOf();
      if (body.kind === 'memory') writeMemory(dataDir, body.scope, body.content ?? '');
      else if (body.kind === 'skill') writeSkill(dataDir, body.scope, body.name, body.content ?? '');
      else if (body.kind === 'skill-delete') removeSkill(dataDir, body.scope, body.name);
      else throw new RequestError('kind must be memory, skill or skill-delete');
      return sendJson(res, 200, { ok: true, workspace: snapshotWorkspace(dataDir) });
    }
    if (pathname === '/api/presets' && method === 'GET') {
      return sendJson(res, 200, { presets: listPresets(dataDir) });
    }
    if (pathname === '/api/presets' && method === 'POST') {
      const body = await bodyOf();
      if (body.action === 'load') {
        const preset = loadPreset(dataDir, body.name);
        if (preset.global) state = saveConfig('config', { ...state.global, ...preset.global, endpoints: state.global.endpoints }, { root, hasGatewayKey: hasGatewayKey() });
        for (const [name, settings] of Object.entries(preset.providers ?? {})) {
          if (state.providers[name]) state = saveConfig(name, { ...state.providers[name], ...settings }, { root, hasGatewayKey: hasGatewayKey() });
        }
        return sendJson(res, 200, { ok: true, name: body.name, global: redact(state.global), providers: redact(state.providers) });
      }
      const name = savePreset(dataDir, body.name, { global: redact(state.global), providers: redact(state.providers) });
      return sendJson(res, 200, { ok: true, name, presets: listPresets(dataDir) });
    }
    throw notFound();
  }

  async function handleExtensionApi(req, res, pathname) {
    if (req.method !== 'POST') throw notFound();
    const body = await readJsonBody(req, maxBodyBytes());
    if (pathname === '/extension/heartbeat') {
      extensions.heartbeat(body);
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/extension/session') return sendJson(res, 200, ingestProviderSession(String(body.provider ?? ''), body));
    throw notFound();
  }

  // ---- request pipeline -----------------------------------------------------------------

  function applyCors(req, res) {
    const { origin } = req.headers;
    if (origin && allowedOrigins().includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Expose-Headers', 'x-session-id, x-model-fallback, retry-after');
      res.setHeader('Vary', 'Origin');
    }
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    const { pathname } = url;
    const dialect = dialectOf(req, pathname);

    try {
      const isExtensionRoute = pathname.startsWith('/extension/');
      const blocked = checkRequest(req, { boundHost: state.global.host, allowedOrigins: allowedOrigins(), allowExtensionOrigin: isExtensionRoute });
      if (blocked) throw Object.assign(new Error(blocked.message), { status: blocked.status, code: blocked.code });

      applyCors(req, res);
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': CORS_ALLOWED_HEADERS, 'Access-Control-Max-Age': '600' });
        return res.end();
      }
      if (pathname.startsWith('/v1/files')) {
        throw new RequestError('File uploads are not supported', { status: HTTP_NOT_FOUND, code: 'uploads_disabled' });
      }

      if (req.method === 'GET' && !pathname.startsWith('/v1/') && !pathname.startsWith('/api/') && !pathname.startsWith('/extension/')) {
        const relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));
        if (serveStatic(res, PUBLIC_DIR, relative)) return;
      }

      if (isExtensionRoute) {
        if (!hasValidExtensionToken(req)) {
          throw Object.assign(new Error('Missing or invalid x-extension-token'), { status: HTTP_UNAUTHORIZED, code: 'invalid_extension_token' });
        }
        return await handleExtensionApi(req, res, pathname);
      }

      if (pathname.startsWith('/v1/') || pathname.startsWith('/api/')) {
        if (!hasValidApiKey(req)) {
          throw Object.assign(new Error('Invalid or missing API key'), { status: HTTP_UNAUTHORIZED, type: 'authentication_error', code: 'invalid_api_key' });
        }
        if (pathname.startsWith('/api/')) return await handleAdminApi(req, res, pathname);
        if (pathname.startsWith('/v1/models') && req.method === 'GET') return handleModels(req, res, pathname);
        if (pathname === '/v1/chat/completions' && req.method === 'POST') return await handleCompletion(req, res, 'openai');
        if (pathname === '/v1/messages' && req.method === 'POST') return await handleCompletion(req, res, 'anthropic');
        if (pathname === '/v1/messages/count_tokens' && req.method === 'POST') return await handleCountTokens(req, res);
      }
      throw notFound();
    } catch (error) {
      if (res.headersSent) return res.end();
      return sendError(res, error, dialect);
    }
  });

  return {
    server,
    secrets,
    activity,
    getState: () => state,
    start: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(listenPort ?? state.global.port, state.global.host, () => {
        const address = server.address();
        resolve({ host: state.global.host, port: typeof address === 'object' && address ? address.port : state.global.port });
      });
    }),
    async stop() {
      const closed = new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      // Keep-alive sockets would otherwise hold the shutdown open for seconds.
      server.closeIdleConnections();
      const forceTimer = setTimeout(() => server.closeAllConnections(), SHUTDOWN_GRACE_MS);
      try {
        await closed;
      } finally {
        clearTimeout(forceTimer);
      }
      await Promise.all(Object.values(adapters).map((adapter) => adapter.dispose?.()));
    },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const app = createAppServer();
    const { host, port } = await app.start();
    console.log(`webapps-ai listening on http://${host}:${port}`);
  } catch (error) {
    console.error(`Failed to start: ${error.message}`);
    process.exit(1);
  }
}
