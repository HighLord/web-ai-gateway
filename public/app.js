import { stateLabel, formatLatency, openaiCurl, anthropicEnv, testSummary, formatTime } from './js/format.js';
import { parseAliases, formatAliases, applyGlobalForm, applyFields, getPath, restartRequired, searchSettings, HIDDEN_PROVIDERS } from './js/settings.js';
import { parseSse, collectOpenAI, collectAnthropic } from './js/sse.js';
import { helloMessage, pairMessage, isExtensionMessage, describePairing } from './js/pairing.js';

const $ = (id) => document.getElementById(id);
const KEY_STORAGE = 'webappsai.gatewayKey';
const THEME_STORAGE = 'webappsai.theme';
const PAIR_WAIT_MS = 800;

let gatewayKey = sessionStorage.getItem(KEY_STORAGE) ?? '';
let snapshot = null;
let schema = { server: [], providers: {} };
const lastTests = {};
let workspace = { memory: {}, skills: {} };
let pairing = 'idle';
const CHAT_PROVIDERS = ['copilot', 'googleai', 'metaai'];
let currentProvider = 'copilot';
let currentView = 'overview';
let lastNonSearchView = { name: 'overview', provider: 'copilot' };

let toastTimer = 0;

function toast(message, kind = 'ok') {
  const host = $('toasts');
  const node = el('div', { className: `toast ${kind}`, role: 'status' }, [message]);
  host.append(node);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.classList.add('out');
    setTimeout(() => node.remove(), 240);
  }, 3200);
}

function setBusy(button, busy, label) {
  if (!button) return;
  if (busy) {
    button.dataset.label = button.textContent;
    button.classList.add('is-busy');
    button.disabled = true;
    if (label) button.textContent = label;
  } else {
    button.classList.remove('is-busy');
    button.disabled = false;
    if (button.dataset.label) button.textContent = button.dataset.label;
  }
}

function currentOrigin() {
  return window.location.origin;
}

function visibleProviders(providers = {}) {
  return Object.entries(providers).filter(([name]) => !HIDDEN_PROVIDERS.has(name));
}

async function api(path, { method = 'GET', body, retried = false, raw = false } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (gatewayKey) headers.Authorization = `Bearer ${gatewayKey}`;
  const response = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (response.status === 401 && !retried) {
    const entered = window.prompt('This server requires its gateway API key:');
    if (entered) {
      gatewayKey = entered.trim();
      sessionStorage.setItem(KEY_STORAGE, gatewayKey);
      return api(path, { method, body, retried: true, raw });
    }
  }
  if (raw) return response;
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error?.message ?? data.detail ?? `HTTP ${response.status}`);
  return data;
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  $('theme').checked = theme === 'dark';
  localStorage.setItem(THEME_STORAGE, theme);
}

function hashFor(name, provider) {
  if (name === 'provider') return `provider/${provider || currentProvider}`;
  if (name === 'models') return 'routing';
  if (name === 'settings') return 'server';
  if (name === 'workspace') return 'memory';
  if (!name || name === 'overview') return '';
  return name;
}

function viewFromHash() {
  const raw = location.hash.replace(/^#/, '');
  if (raw.startsWith('provider/')) return { name: 'provider', provider: raw.slice('provider/'.length) || 'copilot' };
  const views = { playground: 'playground', routing: 'models', models: 'models', server: 'settings', settings: 'settings', memory: 'workspace', workspace: 'workspace', activity: 'activity' };
  return { name: views[raw] || 'overview' };
}

function showView(name, provider) {
  currentView = name;
  if (provider) currentProvider = provider;
  if (name !== 'search') lastNonSearchView = { name, provider: currentProvider };
  for (const view of document.querySelectorAll('.view')) {
    const id = view.id.replace('view-', '');
    const on = name === 'provider' ? id === 'provider' : id === name;
    view.hidden = !on;
  }
  for (const tab of document.querySelectorAll('.nav-item')) {
    const active = name === 'provider' ? tab.dataset.provider === currentProvider : tab.dataset.view === name && !tab.dataset.provider;
    tab.setAttribute('aria-current', active ? 'page' : null);
  }
  if (name === 'provider') renderProviderPage(currentProvider);
  if (name === 'workspace') loadWorkspace().catch((error) => toast(error.message, 'fail'));
  document.body.classList.remove('nav-open');
  if (name === 'search') return;
  const hash = hashFor(currentView, currentProvider);
  const next = hash ? `#${hash}` : location.pathname + location.search;
  if ((hash ? location.hash : '') !== (hash ? `#${hash}` : '')) history.replaceState(null, '', next);
}

function fillSelect(select, models, selected) {
  select.replaceChildren(...models.map((model) => {
    const option = document.createElement('option');
    option.value = model.id;
    option.textContent = `${model.id} (${model.owned_by ?? model.provider ?? ''})`;
    option.selected = model.id === selected;
    return option;
  }));
}

function text(value) {
  return document.createTextNode(value ?? '');
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue;
    if (key === 'className') node.className = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children) node.append(typeof child === 'string' ? text(child) : child);
  return node;
}

function fieldControl(field, value) {
  if (field.type === 'toggle') {
    return el('label', { className: 'switch' }, [
      el('span', {}, [field.label]),
      el('input', { type: 'checkbox', role: 'switch', dataset: { path: field.path }, ...(value ? { checked: true } : {}) }),
    ]);
  }
  if (field.type === 'select') {
    const select = el('select', { dataset: { path: field.path } });
    for (const option of field.options ?? []) {
      select.append(el('option', { value: option.value, ...(String(value) === String(option.value) ? { selected: true } : {}) }, [option.label]));
    }
    return el('label', {}, [field.label, select]);
  }
  if (field.type === 'textarea' || field.type === 'lines' || field.type === 'aliases') {
    const rows = field.type === 'textarea' ? '5' : '4';
    const display = field.type === 'aliases' ? formatAliases(value ?? {}) : (Array.isArray(value) ? value.join('\n') : (value ?? ''));
    return el('label', {}, [field.label, el('textarea', { dataset: { path: field.path }, rows }, [String(display)])]);
  }
  const input = el('input', {
    type: field.type === 'number' ? 'number' : 'text',
    dataset: { path: field.path },
    value: value == null ? '' : String(value),
    ...(field.min != null ? { min: String(field.min) } : {}),
    ...(field.max != null ? { max: String(field.max) } : {}),
  });
  return el('label', {}, [field.label, input]);
}

function collectGroupFields(groups) {
  return (groups ?? []).flatMap((group) => [...(group.fields ?? []), ...collectGroupFields(group.groups)]);
}

function collectFields(form, fields) {
  const values = {};
  for (const field of fields) {
    const node = form.querySelector(`[data-path="${field.path}"]`);
    if (!node) continue;
    if (field.type === 'toggle') values[field.path] = node.checked;
    else values[field.path] = node.value;
  }
  return values;
}

function renderNav() {
  const page = schema.providers ?? {};
  $('nav-providers').replaceChildren(...visibleProviders(snapshot.health.providers).map(([name]) => {
    const title = page[name]?.title ?? name;
    return el('button', { type: 'button', className: 'nav-item', dataset: { view: 'provider', provider: name } }, [title]);
  }));
}

function renderExtension() {
  const health = snapshot?.health?.extension;
  const connected = health?.connected ? ' Extension heartbeat is live.' : '';
  $('extension-status').textContent = describePairing(pairing) + connected;
}

function renderUrls() {
  const host = snapshot.health.host;
  const port = snapshot.health.port;
  const model = snapshot.health.defaultModel;
  const needsKey = snapshot.health.gatewayAuthEnabled;
  $('url-openai').value = openaiCurl({ host, port, model, key: needsKey });
  $('url-anthropic').value = anthropicEnv({ host, port, key: needsKey });
}

function renderProviders() {
  const nodes = visibleProviders(snapshot.health.providers).map(([name, provider]) => {
    const enabled = provider.enabled !== false;
    const state = enabled ? provider.state : 'disabled';
    const summary = testSummary(lastTests[name]);
    const page = schema.providers?.[name];
    return el('article', { className: 'card provider-card' }, [
      el('header', {}, [
        el('h2', {}, [page?.title ?? name]),
        el('span', { className: `pill ${state}` }, [stateLabel(provider.state, enabled)]),
      ]),
      el('p', { className: 'detail' }, [provider.detail ?? '', provider.action ? ` ${provider.action}` : '']),
      ...(summary.text ? [el('p', { className: `test-result ${summary.kind}` }, [summary.text])] : []),
      el('footer', {}, [
        el('label', { className: 'switch' }, [
          el('span', {}, ['Enabled']),
          el('input', { type: 'checkbox', role: 'switch', dataset: { enable: name }, ...(enabled ? { checked: true } : {}) }),
        ]),
        ...(CHAT_PROVIDERS.includes(name) ? [el('button', { type: 'button', dataset: { newChat: name } }, ['New chat'])] : []),
        el('button', { type: 'button', dataset: { test: name } }, ['Test']),
      ]),
    ]);
  });
  $('providers').replaceChildren(...nodes);
}

function renderGroup(group, config, nested = false) {
  const fields = (group.fields ?? []).map((field) => {
    const control = fieldControl(field, getPath(config, field.path));
    if (field.help && field.type !== 'toggle') control.append(el('small', { className: 'muted' }, [field.help]));
    return control;
  });
  const children = (group.groups ?? []).map((child) => renderGroup(child, config, true));
  return el('details', { className: nested ? 'sub' : 'card', dataset: group.id ? { groupId: group.id } : {} }, [
    el('summary', {}, [group.title]),
    el('div', { className: 'body' }, [
      ...(group.help ? [el('p', { className: 'muted' }, [group.help])] : []),
      ...fields,
      ...children,
    ]),
  ]);
}

function renderSearchResults(query) {
  const trimmed = String(query ?? '').trim();
  if (!trimmed) {
    if (currentView === 'search') showView(lastNonSearchView.name, lastNonSearchView.provider);
    return;
  }
  showView('search');
  const hits = searchSettings(schema, trimmed);
  $('search-summary').textContent = hits.length
    ? `${hits.length} matching setting${hits.length === 1 ? '' : 's'} across Server and all models.`
    : `No settings match "${trimmed}".`;

  const grouped = new Map();
  for (const hit of hits) {
    const key = hit.provider ?? '__server__';
    if (!grouped.has(key)) grouped.set(key, { title: hit.scopeTitle, items: [] });
    grouped.get(key).items.push(hit);
  }

  $('search-results').replaceChildren(...[...grouped.values()].map((section) => el('div', { className: 'search-group' }, [
    el('h2', {}, [section.title]),
    ...section.items.map((item) => el('button', {
      type: 'button',
      className: 'search-result',
      dataset: {
        searchView: item.view,
        ...(item.provider ? { searchProvider: item.provider } : {}),
        ...(item.groupId ? { searchGroup: item.groupId } : {}),
        searchPath: item.path,
      },
    }, [
      el('strong', {}, [item.label]),
      el('span', { className: 'muted' }, [item.groupTitle, item.help ? ` — ${item.help}` : '']),
      el('code', {}, [item.path]),
    ])),
  ])));
}

function openSearchHit(button) {
  const view = button.dataset.searchView;
  const provider = button.dataset.searchProvider;
  const groupId = button.dataset.searchGroup;
  const path = button.dataset.searchPath;
  $('settings-search').value = '';
  showView(view, provider);
  if (view === 'provider') {
    const groupEl = groupId ? $('provider-form').querySelector(`[data-group-id="${groupId}"]`) : null;
    if (groupEl) groupEl.open = true;
    const fieldEl = path ? $('provider-form').querySelector(`[data-path="${path}"]`) : null;
    const target = fieldEl?.closest('label') ?? fieldEl ?? groupEl;
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      target.classList.add('search-highlight');
      fieldEl?.focus?.({ preventScroll: true });
      setTimeout(() => target.classList.remove('search-highlight'), 2000);
    }
  }
}

function renderProviderPage(name) {
  $('provider-new-chat').hidden = !CHAT_PROVIDERS.includes(name);
  // A reload opens this page before the settings arrive; renderAll() draws it once they do.
  if (!snapshot) return;
  const page = schema.providers?.[name];
  const config = snapshot.config.providers[name] ?? {};
  const status = snapshot.health.providers[name] ?? {};
  $('provider-title').textContent = page?.title ?? name;
  const enabled = status.enabled !== false;
  const summary = testSummary(lastTests[name]);
  const statusEl = $('provider-status');
  if (summary.text || status.detail) {
    statusEl.hidden = false;
    statusEl.className = `test-result ${summary.kind || status.state}`;
    statusEl.textContent = summary.text || `${stateLabel(status.state, enabled)}. ${status.detail ?? ''}`;
  } else {
    statusEl.hidden = true;
  }
  const groups = page?.groups ?? [];
  $('provider-form').replaceChildren(
    ...groups.map((group) => renderGroup(group, config)),
    el('button', { type: 'submit' }, [`Save ${page?.title ?? name}`]),
  );
  if (name === 'googleai') showNidCount().catch((error) => toast(error.message, 'fail'));
}

const NID_REFRESH_MS = 3000;

/** What to show before a count is saved: the live tally, or why nothing is being counted. */
function nidUnsavedText(live) {
  const config = snapshot.config.providers.googleai ?? {};
  const [key, label] = config.nidDeleteMode === 'chats'
    ? ['nidResetEveryChats', 'New chats before a delete']
    : ['nidResetEveryBatches', 'Batches before a delete'];
  if (config.deleteNidCookie === false) return 'Auto count is off: "Delete NID cookie" is switched off.';
  if (Number(config[key] ?? 5) !== 0) return `Auto count is off. Set "${label}" to 0 and save to turn it on.`;
  return `Auto count: counting, ${live} sent so far. It is saved at the first session timeout.`;
}

function nidCountRow(body) {
  const existing = body.querySelector('.nid-count');
  if (existing) return existing;
  const clear = el('button', { type: 'button' }, ['Clear auto count']);
  clear.addEventListener('click', () => showNidCount('DELETE')
    .then(() => toast('Auto count cleared. It will be counted again.', 'ok'))
    .catch((error) => toast(error.message, 'fail')));
  const row = el('div', { className: 'nid-count row' }, [el('span'), clear]);
  body.append(row);
  return row;
}

/** The auto NID count and its reset button, inside the cookies group. */
async function showNidCount(method = 'GET') {
  const { count, live } = await api('/api/providers/googleai/nid-count', { method });
  const body = $('provider-form').querySelector('[data-group-id="google-session"] .body');
  if (!body) return;
  const row = nidCountRow(body);
  row.querySelector('span').textContent = count
    ? `Auto count: session timed out after ${count} messages, so NID is deleted after ${count - 1}.`
    : nidUnsavedText(live);
  row.querySelector('button').disabled = !count;
}

// Polls only while the row is on screen. A failed poll is retried by the next one.
setInterval(() => {
  if ($('provider-form').querySelector('.nid-count')?.offsetParent) showNidCount().catch(() => {});
}, NID_REFRESH_MS);

function renderModelsForm() {
  fillSelect($('default-model'), snapshot.models, snapshot.health.defaultModel);
  fillSelect($('playground-model'), snapshot.models, snapshot.health.defaultModel);
  $('unknown-policy').value = snapshot.health.unknownModelPolicy;
  $('aliases').value = formatAliases(snapshot.config.global.aliases ?? {});
}

function renderSettings() {
  const global = snapshot.config.global;
  $('settings-host').value = global.host;
  $('settings-port').value = global.port;
  $('settings-origins').value = (global.cors?.allowedOrigins ?? []).join('\n');
  $('settings-instructions').value = global.instructions ?? '';
  $('memory-mode').value = global.memory?.mode ?? 'shared';
  $('skills-mode').value = global.skills?.mode ?? 'shared';
  $('restart-hint').hidden = true;
  $('settings-gateway-key').placeholder = snapshot.health.gatewayAuthEnabled ? 'set (type to replace)' : 'not set';
  $('settings-clear-key').checked = false;
  $('settings-gateway-key').value = '';
  const names = Object.keys(snapshot.config.providers).filter((name) => !HIDDEN_PROVIDERS.has(name));
  const select = $('advanced-select');
  const previous = select.value;
  const files = ['config', ...names];
  select.replaceChildren(...files.map((name) => {
    const option = document.createElement('option');
    option.value = name;
    option.textContent = name === 'config' ? 'config.json' : `configs/${name}.json`;
    return option;
  }));
  if (files.includes(previous)) select.value = previous;
  renderAdvanced();
}

function renderAdvanced() {
  const name = $('advanced-select').value || 'config';
  const value = name === 'config' ? snapshot.config.global : snapshot.config.providers[name] ?? {};
  $('advanced-editor').value = JSON.stringify(value, null, 2);
}

function renderActivity(entries = []) {
  $('activity-table').replaceChildren(...entries.map((entry) => el('tr', {}, [
    el('td', {}, [formatTime(entry.time)]),
    el('td', {}, [entry.origin ?? '']),
    el('td', {}, [entry.provider ?? '']),
    el('td', {}, [entry.resolvedModel ?? entry.model ?? '']),
    el('td', {}, [entry.status ?? '']),
    el('td', {}, [entry.inputTokens != null ? String(entry.inputTokens) : '']),
    el('td', {}, [entry.outputTokens != null ? String(entry.outputTokens) : '']),
    el('td', {}, [entry.durationMs != null ? formatLatency(entry.durationMs) : (entry.latencyMs != null ? formatLatency(entry.latencyMs) : '')]),
  ])));
  renderUsage(entries);
}

function renderUsage(entries = []) {
  const totals = new Map();
  for (const entry of entries) {
    const model = entry.resolvedModel || entry.model || entry.provider || 'unknown';
    const row = totals.get(model) ?? { requests: 0, input: 0, output: 0 };
    row.requests += 1;
    row.input += Number(entry.inputTokens) || 0;
    row.output += Number(entry.outputTokens) || 0;
    totals.set(model, row);
  }
  const rows = [...totals.entries()].sort((a, b) => b[1].input + b[1].output - (a[1].input + a[1].output));
  $('usage-table').replaceChildren(...(rows.length ? rows.map(([model, row]) => el('tr', {}, [
    el('td', {}, [model]),
    el('td', {}, [String(row.requests)]),
    el('td', {}, [String(row.input)]),
    el('td', {}, [String(row.output)]),
  ])) : [el('tr', {}, [el('td', { colspan: '4' }, ['No requests yet'])])]));
}

async function refreshLive() {
  if (!snapshot || document.hidden) return;
  const [health, activity] = await Promise.all([api('/api/health'), api('/api/activity')]);
  const previous = snapshot.health?.providers?.copilot;
  const current = health.providers?.copilot;
  const previousCapture = Number(previous?.capturedAt) || 0;
  const currentCapture = Number(current?.capturedAt) || 0;
  const captureConfirmed = currentCapture > 0 && previousCapture > 0 && currentCapture > previousCapture;
  const statusChanged = previous?.state !== current?.state || previous?.detail !== current?.detail || previousCapture !== currentCapture;
  snapshot.health = health;
  snapshot.activity = activity.entries ?? [];
  $('meta').textContent = `${health.host}:${health.port} · ${health.defaultModel}`;
  renderExtension();
  if (!document.querySelector('#providers button.is-busy')) renderProviders();
  if (currentView === 'provider' && currentProvider === 'copilot') {
    const statusEl = $('provider-status');
    const summary = testSummary(lastTests.copilot);
    statusEl.hidden = false;
    statusEl.className = `test-result ${summary.text ? summary.kind : current?.state || ''}`;
    statusEl.textContent = summary.text || `${stateLabel(current?.state, current?.enabled !== false)}. ${current?.detail ?? ''}`;
  }
  renderActivity(snapshot.activity);
  if (captureConfirmed) toast('Fresh Copilot session captured. Status updated.', 'ok');
  else if (statusChanged && current?.state === 'needs_auth' && previous?.state !== 'needs_auth') toast('Copilot session expired. Open Copilot and start a chat to capture a new session.', 'fail');
}

function renderAll() {
  const { health } = snapshot;
  $('meta').textContent = `${health.host}:${health.port} · ${health.defaultModel}`;
  renderNav();
  renderExtension();
  renderProviders();
  renderUrls();
  renderModelsForm();
  renderSettings();
  if (currentView === 'provider') renderProviderPage(currentProvider);
}

async function revealExtensionToken() {
  const { token } = await api('/api/extension-token');
  $('extension-token').value = token;
  $('extension-token-wrap').hidden = false;
  $('copy-token').hidden = false;
  return token;
}

async function loadAll() {
  const [health, config, models, secrets, activity, schemaPayload] = await Promise.all([
    api('/api/health'), api('/api/config'), api('/v1/models'), api('/api/secrets'), api('/api/activity'), api('/api/settings-schema'),
  ]);
  schema = schemaPayload;
  snapshot = {
    health,
    config,
    models: (models.data ?? []).filter((model) => !HIDDEN_PROVIDERS.has(model.owned_by)),
    secrets: secrets.scopes,
    activity: activity.entries ?? [],
  };
  renderAll();
  renderActivity(snapshot.activity);
}

async function run(action, success, button) {
  setBusy(button, true);
  try {
    await action();
    if (success) toast(success, 'ok');
  } catch (error) {
    toast(error.message, 'fail');
  } finally {
    setBusy(button, false);
  }
}

function startNewChat(name, button) {
  run(async () => {
    await api(`/api/providers/${encodeURIComponent(name)}/new-chat`, { method: 'POST', body: {} });
  }, `${name}: the next request starts a new chat`, button);
}

async function testProvider(name, button) {
  setBusy(button, true, 'Testing');
  try {
    lastTests[name] = await api(`/api/providers/${encodeURIComponent(name)}/test`, { method: 'POST', body: {} });
    renderProviders();
    if (currentView === 'provider') renderProviderPage(currentProvider);
    toast(lastTests[name].ok ? `${name} answered` : `${name} did not answer`, lastTests[name].ok ? 'ok' : 'fail');
  } catch (error) {
    toast(error.message, 'fail');
  } finally {
    setBusy(button, false);
  }
}

async function pairExtension() {
  window.postMessage(helloMessage(), currentOrigin());
  const ready = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), PAIR_WAIT_MS);
    const onMessage = (event) => {
      if (!isExtensionMessage(event.data, event.origin, currentOrigin())) return;
      if (event.data.type !== 'ready') return;
      clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      resolve(event.data);
    };
    window.addEventListener('message', onMessage);
  });
  if (!ready) {
    pairing = 'idle';
    renderExtension();
    return;
  }
  pairing = 'ready';
  renderExtension();
  const { token } = await api('/api/extension-token');
  window.postMessage(pairMessage(token), currentOrigin());
}

window.addEventListener('message', (event) => {
  if (!isExtensionMessage(event.data, event.origin, currentOrigin())) return;
  if (event.data.type === 'pair-result') {
    pairing = event.data.result === 'paired' || event.data.result === 'already-paired' ? 'paired' : (event.data.result ?? 'rejected');
    renderExtension();
  }
});

document.querySelector('#sidebar nav').addEventListener('click', (event) => {
  const tab = event.target.closest('.nav-item');
  if (!tab) return;
  showView(tab.dataset.view, tab.dataset.provider);
});

$('settings-search').addEventListener('input', (event) => renderSearchResults(event.target.value));
$('settings-search').addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    $('settings-search').value = '';
    renderSearchResults('');
  }
});
$('search-clear').addEventListener('click', () => {
  $('settings-search').value = '';
  renderSearchResults('');
  $('settings-search').focus();
});
$('search-results').addEventListener('click', (event) => {
  const button = event.target.closest('.search-result');
  if (button) openSearchHit(button);
});

$('show-token').addEventListener('click', (event) => run(async () => {
  await revealExtensionToken();
}, 'Extension token shown — paste it into the popup under Advanced if pairing did not happen by itself', event.currentTarget));

$('copy-token').addEventListener('click', (event) => run(async () => {
  const token = $('extension-token').value || await revealExtensionToken();
  await navigator.clipboard.writeText(token);
}, 'Copied. Paste into the extension popup → Advanced → Extension token', event.currentTarget));

$('theme').addEventListener('change', () => applyTheme($('theme').checked ? 'dark' : 'light'));

$('providers').addEventListener('click', (event) => {
  const testId = event.target.closest('[data-test]')?.dataset.test;
  if (testId) testProvider(testId, event.target.closest('button'));
  const chatId = event.target.closest('[data-new-chat]')?.dataset.newChat;
  if (chatId) startNewChat(chatId, event.target.closest('button'));
});

$('providers').addEventListener('change', (event) => {
  const name = event.target.dataset.enable;
  if (!name || !snapshot) return;
  const current = snapshot.config.providers[name];
  run(async () => {
    await api('/api/config', { method: 'POST', body: { name, settings: { ...current, enabled: event.target.checked } } });
    await loadAll();
  }, event.target.checked ? `${name} enabled` : `${name} disabled`, event.target);
});

$('test-all').addEventListener('click', (event) => run(async () => {
  const { results } = await api('/api/test-all', { method: 'POST', body: {} });
  const visible = results.filter((result) => !HIDDEN_PROVIDERS.has(result.provider));
  for (const result of visible) lastTests[result.provider] = result;
  renderProviders();
  const box = $('test-all-results');
  box.hidden = false;
  box.replaceChildren(el('h2', {}, ['Test all']), el('table', {}, [
    el('thead', {}, [el('tr', {}, ['Provider', 'Result', 'Detail'].map((heading) => el('th', {}, [heading])))]),
    el('tbody', {}, visible.map((result) => {
      const summary = testSummary(result);
      return el('tr', {}, [el('td', {}, [result.provider]), el('td', {}, [summary.kind]), el('td', {}, [summary.text])]);
    })),
  ]));
  toast('Test-all finished', 'ok');
}, 'Test-all finished', event.currentTarget));

$('provider-test').addEventListener('click', (event) => testProvider(currentProvider, event.currentTarget));

$('provider-new-chat').addEventListener('click', (event) => startNewChat(currentProvider, event.currentTarget));

$('provider-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const page = schema.providers?.[currentProvider];
  const fields = collectGroupFields(page?.groups);
  run(async () => {
    const values = collectFields($('provider-form'), fields);
    const next = applyFields(snapshot.config.providers[currentProvider], values, fields);
    await api('/api/config', { method: 'POST', body: { name: currentProvider, settings: next } });
    await loadAll();
  }, `${currentProvider} saved`, event.submitter);
});

$('models-form').addEventListener('submit', (event) => {
  event.preventDefault();
  run(async () => {
    const aliases = parseAliases($('aliases').value);
    await api('/api/default-model', { method: 'POST', body: { model: $('default-model').value } });
    await api('/api/config', { method: 'POST', body: { name: 'config', settings: { ...snapshot.config.global, defaultModel: $('default-model').value, unknownModelPolicy: $('unknown-policy').value, aliases } } });
    await loadAll();
  }, 'Routing saved', event.submitter);
});

$('settings-form').addEventListener('submit', (event) => {
  event.preventDefault();
  run(async () => {
    const previous = snapshot.config.global;
    const next = applyGlobalForm(previous, {
      host: $('settings-host').value,
      port: $('settings-port').value,
      defaultModel: previous.defaultModel,
      unknownModelPolicy: previous.unknownModelPolicy,
      instructions: $('settings-instructions').value,
      memoryMode: $('memory-mode').value,
      skillsMode: $('skills-mode').value,
      origins: $('settings-origins').value,
    });
    await api('/api/config', { method: 'POST', body: { name: 'config', settings: next } });
    if ($('settings-clear-key').checked) await api('/api/secrets', { method: 'POST', body: { scope: 'gateway', values: { apiKey: null } } });
    else if ($('settings-gateway-key').value) await api('/api/secrets', { method: 'POST', body: { scope: 'gateway', values: { apiKey: $('settings-gateway-key').value } } });
    await loadAll();
    $('restart-hint').hidden = !restartRequired(previous, next);
  }, 'Settings saved', event.submitter);
});

$('settings-restart').addEventListener('click', (event) => run(async () => {
  const result = await api('/api/restart', { method: 'POST', body: {} });
  toast(result.detail, result.ok === false ? 'fail' : 'ok');
  if (result.restart) setTimeout(() => window.location.reload(), 800);
}, 'Restart requested', event.currentTarget));

$('advanced-select').addEventListener('change', renderAdvanced);
$('advanced-save').addEventListener('click', (event) => run(async () => {
  const name = $('advanced-select').value;
  const settings = JSON.parse($('advanced-editor').value);
  await api('/api/config', { method: 'POST', body: { name, settings } });
  await loadAll();
}, 'JSON saved', event.currentTarget));

$('activity-refresh').addEventListener('click', (event) => run(async () => {
  renderActivity((await api('/api/activity')).entries ?? []);
}, 'Activity updated', event.currentTarget));

$('steer-form').addEventListener('submit', (event) => {
  event.preventDefault();
  run(async () => {
    await api('/api/steer', { method: 'POST', body: { sessionId: $('steer-session').value.trim(), note: $('steer-note').value } });
  }, 'Steering note sent', event.submitter);
});

$('playground-form').addEventListener('submit', (event) => {
  event.preventDefault();
  run(async () => {
    const model = $('playground-model').value;
    const dialect = $('playground-dialect').value;
    const stream = $('playground-stream').checked;
    const reasoning = $('playground-reasoning').checked;
    const system = $('playground-system').value.trim();
    const content = $('playground-input').value;
    const started = Date.now();
    $('playground-output').textContent = '';
    let path = '/v1/chat/completions';
    let body = { model, stream, messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content }] };
    if (reasoning) body.reasoning_effort = 'medium';
    if (dialect === 'anthropic') {
      path = '/v1/messages';
      body = { model, stream, max_tokens: 4096, ...(system ? { system } : {}), messages: [{ role: 'user', content }], ...(reasoning ? { thinking: { type: 'enabled', budget_tokens: 2048 } } : {}) };
    }
    $('playground-curl').value = openaiCurl({ host: snapshot.health.host, port: snapshot.health.port, model, key: snapshot.health.gatewayAuthEnabled });
    const response = await api(path, { method: 'POST', body, raw: true });
    const fallback = response.headers.get('x-model-fallback');
    const sessionId = response.headers.get('x-session-id');
    if (sessionId) $('steer-session').value = sessionId;
    if (!stream) {
      const data = await response.json();
      if (!response.ok) throw new Error(data.error?.message ?? data.error?.type ?? `HTTP ${response.status}`);
      const reply = dialect === 'anthropic'
        ? (data.content ?? []).filter((block) => block.type === 'text').map((block) => block.text).join('')
        : data.choices?.[0]?.message?.content ?? '';
      $('playground-output').textContent = reply;
      $('playground-meta').textContent = `${data.model ?? model} · ${formatLatency(Date.now() - started)}${fallback ? ` · fallback from ${fallback}` : ''}${sessionId ? ` · ${sessionId}` : ''}`;
      return;
    }
    const raw = await response.text();
    if (!response.ok) {
      try { throw new Error(JSON.parse(raw).error?.message ?? raw); } catch (error) {
        if (error.message) throw error;
      }
    }
    const events = parseSse(raw);
    const collected = dialect === 'anthropic' ? collectAnthropic(events) : collectOpenAI(events);
    $('playground-output').textContent = collected.text;
    $('playground-meta').textContent = `${collected.model ?? model} · ${formatLatency(Date.now() - started)}${fallback ? ` · fallback from ${fallback}` : ''}${sessionId ? ` · ${sessionId}` : ''}`;
  }, null, event.submitter);
});

async function loadWorkspace() {
  workspace = await api('/api/workspace');
  renderWorkspace();
}

function renderWorkspace() {
  $('memory-shared').value = workspace.memory?.shared ?? '';
  $('memory-single').value = workspace.memory?.[$('memory-scope').value] ?? '';
  const files = workspace.skills?.[$('skill-scope').value] ?? [];
  $('skill-list').replaceChildren(...files.map((file) => el('div', { className: 'row' }, [
    el('button', { type: 'button', className: 'ghost', dataset: { loadSkill: file.name } }, [file.name]),
    el('button', { type: 'button', className: 'ghost', dataset: { deleteSkill: file.name } }, ['Delete']),
  ])));
}

async function refreshPresets() {
  const { presets } = await api('/api/presets');
  $('preset-list').replaceChildren(...presets.map((name) => el('option', { value: name }, [name])));
}

$('menu-toggle').addEventListener('click', () => document.body.classList.toggle('nav-open'));
// The dimmed area beside the open menu belongs to <body>: tapping it closes the menu.
document.addEventListener('click', (event) => {
  if (event.target === document.body) document.body.classList.remove('nav-open');
});

$('memory-scope').addEventListener('change', () => { $('memory-single').value = workspace.memory?.[$('memory-scope').value] ?? ''; });
$('skill-scope').addEventListener('change', renderWorkspace);
document.querySelector('[data-save-memory="shared"]').addEventListener('click', (event) => run(async () => {
  workspace = (await api('/api/workspace', { method: 'POST', body: { kind: 'memory', scope: 'shared', content: $('memory-shared').value } })).workspace;
  renderWorkspace();
}, 'Shared memory saved', event.currentTarget));
$('save-memory-single').addEventListener('click', (event) => run(async () => {
  workspace = (await api('/api/workspace', { method: 'POST', body: { kind: 'memory', scope: $('memory-scope').value, content: $('memory-single').value } })).workspace;
  renderWorkspace();
}, 'Model memory saved', event.currentTarget));
$('save-skill').addEventListener('click', (event) => run(async () => {
  workspace = (await api('/api/workspace', { method: 'POST', body: { kind: 'skill', scope: $('skill-scope').value, name: $('skill-name').value, content: $('skill-content').value } })).workspace;
  renderWorkspace();
}, 'Skill saved', event.currentTarget));
$('skill-list').addEventListener('click', (event) => {
  const load = event.target.dataset.loadSkill;
  const remove = event.target.dataset.deleteSkill;
  if (load) {
    const file = (workspace.skills?.[$('skill-scope').value] ?? []).find((item) => item.name === load);
    if (file) { $('skill-name').value = file.name; $('skill-content').value = file.content; }
  }
  if (remove) run(async () => {
    workspace = (await api('/api/workspace', { method: 'POST', body: { kind: 'skill-delete', scope: $('skill-scope').value, name: remove } })).workspace;
    renderWorkspace();
  }, 'Skill deleted', event.target);
});

$('open-presets').addEventListener('click', (event) => run(async () => {
  await refreshPresets();
  $('preset-dialog').showModal();
}, null, event.currentTarget));
$('preset-save').addEventListener('click', (event) => run(async () => {
  await api('/api/presets', { method: 'POST', body: { name: $('preset-name').value } });
  await refreshPresets();
}, 'Settings snapshot saved', event.currentTarget));
$('preset-load').addEventListener('click', (event) => run(async () => {
  await api('/api/presets', { method: 'POST', body: { action: 'load', name: $('preset-list').value } });
  await loadAll();
  $('preset-dialog').close();
}, 'Settings loaded', event.currentTarget));

applyTheme(document.documentElement.dataset.theme === 'light' ? 'light' : 'dark');
const opened = viewFromHash();
showView(opened.name, opened.provider);
loadAll()
  .then(() => pairExtension())
  .catch((error) => toast(`Failed to load: ${error.message}`, 'fail'));
setInterval(() => { refreshLive().catch(() => {}); }, 4000);
window.addEventListener('hashchange', () => {
  const next = viewFromHash();
  showView(next.name, next.provider);
});
