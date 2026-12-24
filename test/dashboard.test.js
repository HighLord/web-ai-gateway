import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR_FOR_TESTS } from './serverImport.js';
import { startServer, call } from './helpers.js';
import { stateLabel, formatLatency, truncate, openaiCurl, anthropicEnv, testSummary } from '../public/js/format.js';
import { parseOrigins, parseAliases, formatAliases, applyGlobalForm, applyProviderForm, applyFields, getPath, setPath, restartRequired, searchSettings, HIDDEN_PROVIDERS } from '../public/js/settings.js';
import { parseSse, collectOpenAI, collectAnthropic } from '../public/js/sse.js';
import { helloMessage, pairMessage, isExtensionMessage, describePairing, PAGE_SOURCE, EXTENSION_SOURCE } from '../public/js/pairing.js';

const html = fs.readFileSync(path.join(ROOT_DIR_FOR_TESTS, 'public', 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(ROOT_DIR_FOR_TESTS, 'public', 'styles.css'), 'utf8');
const appJs = fs.readFileSync(path.join(ROOT_DIR_FOR_TESTS, 'public', 'app.js'), 'utf8');

function withServer(options, run) {
  return startServer(options).then(async (server) => {
    try { await run(server); } finally { await server.stop(); }
  });
}

test('dashboard HTML is a monitor: sidebar menu, cards, switches, test controls, playground', () => {
  assert.match(html, /id="sidebar"/);
  assert.match(html, /<nav[^>]*aria-label="Sections"/);
  for (const id of ['view-overview', 'view-playground', 'view-models', 'view-settings', 'view-activity', 'view-provider', 'view-workspace']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(html, /id="menu-toggle"/);
  assert.match(html, /id="toasts"/);
  assert.match(html, /logo\.png/);
  assert.match(html, /id="usage-table"/);
  assert.match(css, /\.toast/);
  assert.match(css, /toast-in/);
  assert.match(css, /is-busy/);
  assert.match(appJs, /function toast/);
  assert.match(appJs, /function setBusy/);
  assert.match(html, /id="preset-dialog"/);
  assert.doesNotMatch(html, /One local API/);
  assert.match(html, /id="providers"/);
  assert.match(html, /id="test-all"/);
  assert.match(html, />Test all providers</);
  assert.match(html, /role="switch"/);
  assert.match(html, /class="card"/);
  assert.match(html, /id="playground-send"/);
  assert.match(html, /id="playground-output"/);
  assert.match(html, /id="settings-port"/);
  assert.match(html, /id="default-model"/);
  assert.match(html, /id="activity-table"/);
  assert.match(html, /id="extension-status"/);
  assert.match(html, /id="show-token"/);
  assert.match(html, /id="extension-token"/);
  assert.doesNotMatch(html, /id="cfgEditor"/, 'raw JSON editor must not be the main UI');
  assert.match(html, /id="advanced-editor"/);
  assert.match(html, /type="module"/);
  assert.doesNotMatch(html, /Echo \(built-in/, 'echo is not a dashboard product');
});

test('dashboard CSS defines light and dark themes, wrapping test results, and a mobile drawer', () => {
  assert.match(css, /\[data-theme="light"\]/);
  assert.match(css, /\[data-theme="dark"\]/);
  assert.match(css, /\.test-result/);
  assert.match(css, /overflow-wrap:\s*anywhere/);
  assert.match(css, /@media \(max-width: 860px\)/);
  assert.doesNotMatch(css, /linear-gradient\(\s*(to |in )?(90deg|[0-9]+deg).*(indigo|#4f46e5|#6366f1)/i);
});

test('format helpers: state, latency, curl snippets, test summaries', () => {
  assert.equal(stateLabel('ready'), 'Ready');
  assert.equal(stateLabel('ready', false), 'Disabled');
  assert.equal(formatLatency(12), '12 ms');
  assert.equal(formatLatency(1500), '1.5 s');
  assert.equal(truncate('abcdefghij', 8), 'abcdefgh…');
  assert.match(openaiCurl({ host: '127.0.0.1', port: 8089, model: 'copilot' }), /\/v1\/chat\/completions/);
  assert.match(anthropicEnv({ host: '127.0.0.1', port: 8089 }), /ANTHROPIC_BASE_URL=http:\/\/127.0.0.1:8089/);
  assert.equal(testSummary({ ok: true, latencyMs: 40, reply: 'hi' }).kind, 'ok');
  assert.equal(testSummary({ ok: false, error: { code: 'transport_not_implemented', message: 'not yet', action: 'wait' } }).kind, 'fail');
  assert.match(testSummary({ ok: false, error: { code: 'x', message: 'no', action: 'install extension' } }).text, /install extension/);
});

test('settings helpers parse aliases and origins and preserve unknown provider keys', () => {
  assert.deepEqual(parseOrigins(' http://a\n\nhttps://b '), ['http://a', 'https://b']);
  assert.deepEqual(parseAliases('claude-* -> copilot\ngpt-* => echo'), { 'claude-*': 'copilot', 'gpt-*': 'echo' });
  assert.equal(formatAliases({ 'claude-*': 'copilot' }), 'claude-* -> copilot');
  assert.throws(() => parseAliases('not-an-alias'), /look like/);
  const global = applyGlobalForm({
    host: '127.0.0.1', port: 8089, defaultModel: 'copilot', unknownModelPolicy: 'default',
    cors: { allowedOrigins: [] }, pipeline: { chunking: { enabled: false, wordsPerPart: 900 } },
  }, { host: '127.0.0.1', port: '9090', origins: 'https://app.example' });
  assert.equal(global.port, 9090);
  assert.deepEqual(global.cors.allowedOrigins, ['https://app.example']);
  assert.equal(global.pipeline.chunking.enabled, false, 'chunking is per-provider, not a server form field');
  assert.equal(restartRequired({ host: '127.0.0.1', port: 8089 }, global), true);
  const provider = applyProviderForm({ enabled: true, extra: 'keep', limits: { maxConcurrent: 1 } }, { enabled: false, maxConcurrent: 2 });
  assert.equal(provider.enabled, false);
  assert.equal(provider.extra, 'keep');
  assert.equal(provider.limits.maxConcurrent, 2);
  assert.equal(HIDDEN_PROVIDERS.has('echo'), true);
  assert.equal(getPath({ overrides: { chunking: { enabled: true } } }, 'overrides.chunking.enabled'), true);
  const nested = setPath({ overrides: { chunking: { enabled: false } } }, 'overrides.chunking.maxChars', 8000);
  assert.equal(nested.overrides.chunking.enabled, false);
  assert.equal(nested.overrides.chunking.maxChars, 8000);
  const applied = applyFields({ enabled: true, overrides: { chunking: { enabled: false } } }, { enabled: false, 'overrides.chunking.enabled': true }, [
    { path: 'enabled', type: 'toggle' },
    { path: 'overrides.chunking.enabled', type: 'toggle' },
  ]);
  assert.equal(applied.enabled, false);
  assert.equal(applied.overrides.chunking.enabled, true);
});

test('SSE parser collects OpenAI and Anthropic deltas', () => {
  const openai = parseSse('data: {"model":"echo","choices":[{"delta":{"content":"Hel"}}]}\n\ndata: {"choices":[{"delta":{"content":"lo"}}]}\n\ndata: [DONE]\n\n');
  assert.deepEqual(collectOpenAI(openai), { text: 'Hello', reasoning: '', model: 'echo' });
  const anthropic = parseSse('event: message_start\ndata: {"model":"echo"}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hi"}}\n\n');
  assert.equal(collectAnthropic(anthropic).text, 'Hi');
  assert.equal(collectAnthropic(anthropic).model, 'echo');
});

test('extension pairing messages match the content-script contract', () => {
  assert.deepEqual(helloMessage(), { source: PAGE_SOURCE, type: 'hello' });
  assert.equal(pairMessage('tok').token, 'tok');
  assert.equal(isExtensionMessage({ source: EXTENSION_SOURCE, type: 'ready' }, 'http://127.0.0.1:8089', 'http://127.0.0.1:8089'), true);
  assert.equal(isExtensionMessage({ source: PAGE_SOURCE }, 'http://127.0.0.1:8089', 'http://127.0.0.1:8089'), false);
  assert.match(describePairing('idle'), /not detected/i);
});

test('GET / serves the dashboard and its modules; traversal still fails', () => withServer({}, async ({ base, port }) => {
  const page = await call(base, '/');
  assert.equal(page.status, 200);
  assert.match(page.text, /Test all providers/);
  assert.match(page.text, /id="sidebar"/);
  assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'self'/);
  const moduleFile = await call(base, '/js/format.js');
  assert.equal(moduleFile.status, 200);
  assert.match(moduleFile.headers.get('content-type') ?? '', /javascript/);
  const schema = await call(base, '/api/settings-schema');
  assert.equal(schema.status, 200);
  assert.ok(schema.json.providers.metaai);
  assert.ok(schema.json.providers.copilot.groups.some((group) => group.id === 'chunking'));
  assert.ok(schema.json.providers.googleai.groups.some((group) => group.id === 'google-browser'));
  assert.equal(schema.json.providers.echo, undefined);
  const { rawRequest } = await import('./helpers.js');
  const escaped = await rawRequest(port, { path: '/js/../config.json' });
  assert.notEqual(escaped.status, 200);
  assert.doesNotMatch(escaped.text, /"endpoints"/);
}));

test('POST /api/restart reports whether a supervisor will honour it, and does not exit the test process', () => withServer({}, async ({ base }) => {
  const response = await call(base, '/api/restart', { method: 'POST', body: {} });
  assert.equal(response.status, 200);
  assert.equal(response.json.ok, true);
  assert.equal(response.json.restart, false);
  assert.match(response.json.detail, /supervisor|npm start/i);
}));

test('dashboard app.js talks to the existing test endpoints, not a new client-side fake', () => {
  assert.match(appJs, /\/api\/providers\/\$\{/);
  assert.match(appJs, /\/api\/test-all/);
  assert.match(appJs, /helloMessage|pairMessage/);
  assert.match(html, /id="settings-search"/);
  assert.match(html, /id="view-search"/);
  assert.doesNotMatch(appJs, /group\.open \|\| !nested \? \{ open: true \}/, 'settings groups must start closed by default');
  assert.doesNotMatch(html, /<details class="card" open>/, 'memory/settings cards must start closed by default');
  assert.match(appJs, /\/api\/workspace/);
  assert.doesNotMatch(appJs, /innerHTML\s*=/);
});

test('searchSettings searches server and all visible models, skipping hidden providers', () => {
  const sample = {
    server: [{ id: 'listen', title: 'Listen', fields: [{ path: 'port', type: 'number', label: 'Port', help: 'Server port' }] }],
    providers: {
      copilot: { title: 'Copilot', groups: [{ id: 'limits', title: 'Queue', fields: [{ path: 'limits.maxConcurrent', type: 'number', label: 'Max concurrent' }] }] },
      googleai: { title: 'Google AI Mode', groups: [{ id: 'google-keep', title: 'Chats and batches', fields: [{ path: 'keepChatUnsentRetries', type: 'number', label: 'Retries for unsent follow-ups', help: 'Retry unsent' }] }] },
      metaai: { title: 'Meta AI', groups: [{ id: 'limits', title: 'Queue', fields: [{ path: 'limits.maxConcurrent', type: 'number', label: 'Max concurrent' }] }] },
      echo: { title: 'Echo', groups: [{ id: 'limits', title: 'Queue', fields: [{ path: 'limits.maxConcurrent', type: 'number', label: 'Max concurrent' }] }] },
    },
  };
  const concurrent = searchSettings(sample, 'max concurrent');
  assert.deepEqual(concurrent.map((hit) => hit.provider), ['copilot', 'metaai']);
  const unsent = searchSettings(sample, 'unsent');
  assert.equal(unsent.length, 1);
  assert.equal(unsent[0].provider, 'googleai');
  assert.equal(unsent[0].path, 'keepChatUnsentRetries');
  assert.equal(searchSettings(sample, 'port')[0].view, 'settings');
  assert.deepEqual(searchSettings(sample, '   '), []);
});
