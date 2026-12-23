import { stateLabel, formatLatency, openaiCurl, anthropicEnv, testSummary, formatTime } from './js/format.js';
import { parseAliases, formatAliases, applyGlobalForm, applyFields, getPath, restartRequired, HIDDEN_PROVIDERS } from './js/settings.js';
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
let currentProvider = 'copilot';
let currentView = 'overview';

function setBanner(message) {
  $('banner').textContent = message ?? '';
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

function showView(name, provider) {
  currentView = name;
  if (provider) currentProvider = provider;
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
  if (name === 'workspace') loadWorkspace().catch((error) => setBanner(error.message));
  document.body.classList.remove('nav-open');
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
  return el('details', { className: nested ? 'sub' : 'card', ...(group.open || !nested ? { open: true } : {}) }, [
    el('summary', {}, [group.title]),
    el('div', { className: 'body' }, [
      ...(group.help ? [el('p', { className: 'muted' }, [group.help])] : []),
      ...fields,
      ...children,
    ]),
  ]);
}

function renderProviderPage(name) {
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
}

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
    el('td', {}, [entry.latencyMs != null ? formatLatency(entry.latencyMs) : '']),
  ])));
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
  await revealExtensionToken().catch(() => {});
}

async function run(action, success) {
  try {
    await action();
    if (success) setBanner(success);
  } catch (error) {
    setBanner(error.message);
  }
}

async function testProvider(name) {
  setBanner(`Testing ${name}…`);
  lastTests[name] = await api(`/api/providers/${encodeURIComponent(name)}/test`, { method: 'POST', body: {} });
  renderProviders();
  if (currentView === 'provider') renderProviderPage(currentProvider);
  setBanner(lastTests[name].ok ? `${name} answered` : `${name} did not answer`);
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

$('show-token').addEventListener('click', () => run(async () => {
  await revealExtensionToken();
}, 'Extension token shown — paste it into the popup under Advanced if pairing did not happen by itself'));

$('copy-token').addEventListener('click', () => run(async () => {
  const token = $('extension-token').value || await revealExtensionToken();
  await navigator.clipboard.writeText(token);
}, 'Copied. Paste into the extension popup → Advanced → Extension token'));

$('theme').addEventListener('change', () => applyTheme($('theme').checked ? 'dark' : 'light'));

$('providers').addEventListener('click', (event) => {
  const testId = event.target.closest('[data-test]')?.dataset.test;
  if (testId) run(() => testProvider(testId));
});

$('providers').addEventListener('change', (event) => {
  const name = event.target.dataset.enable;
  if (!name || !snapshot) return;
  const current = snapshot.config.providers[name];
  run(async () => {
    await api('/api/config', { method: 'POST', body: { name, settings: { ...current, enabled: event.target.checked } } });
    await loadAll();
  }, event.target.checked ? `${name} enabled` : `${name} disabled`);
});

$('test-all').addEventListener('click', () => run(async () => {
  setBanner('Testing every enabled provider…');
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
  setBanner('Test-all finished');
}));

$('provider-test').addEventListener('click', () => run(() => testProvider(currentProvider)));

$('provider-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const page = schema.providers?.[currentProvider];
  const fields = collectGroupFields(page?.groups);
  run(async () => {
    const values = collectFields($('provider-form'), fields);
    const next = applyFields(snapshot.config.providers[currentProvider], values, fields);
    await api('/api/config', { method: 'POST', body: { name: currentProvider, settings: next } });
    await loadAll();
  }, `${currentProvider} saved`);
});

$('models-form').addEventListener('submit', (event) => {
  event.preventDefault();
  run(async () => {
    const aliases = parseAliases($('aliases').value);
    await api('/api/default-model', { method: 'POST', body: { model: $('default-model').value } });
    await api('/api/config', { method: 'POST', body: { name: 'config', settings: { ...snapshot.config.global, defaultModel: $('default-model').value, unknownModelPolicy: $('unknown-policy').value, aliases } } });
    await loadAll();
  }, 'Routing saved');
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
  }, 'Settings saved');
});

$('settings-restart').addEventListener('click', () => run(async () => {
  const result = await api('/api/restart', { method: 'POST', body: {} });
  setBanner(result.detail);
  if (result.restart) setTimeout(() => window.location.reload(), 800);
}));

$('advanced-select').addEventListener('change', renderAdvanced);
$('advanced-save').addEventListener('click', () => run(async () => {
  const name = $('advanced-select').value;
  const settings = JSON.parse($('advanced-editor').value);
  await api('/api/config', { method: 'POST', body: { name, settings } });
  await loadAll();
}, 'JSON saved'));

$('activity-refresh').addEventListener('click', () => run(async () => {
  renderActivity((await api('/api/activity')).entries ?? []);
}, 'Activity updated'));

$('steer-form').addEventListener('submit', (event) => {
  event.preventDefault();
  run(async () => {
    await api('/api/steer', { method: 'POST', body: { sessionId: $('steer-session').value.trim(), note: $('steer-note').value } });
  }, 'Steering note sent');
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
  });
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

$('memory-scope').addEventListener('change', () => { $('memory-single').value = workspace.memory?.[$('memory-scope').value] ?? ''; });
$('skill-scope').addEventListener('change', renderWorkspace);
document.querySelector('[data-save-memory="shared"]').addEventListener('click', () => run(async () => {
  workspace = (await api('/api/workspace', { method: 'POST', body: { kind: 'memory', scope: 'shared', content: $('memory-shared').value } })).workspace;
  renderWorkspace();
}, 'Shared memory saved'));
$('save-memory-single').addEventListener('click', () => run(async () => {
  workspace = (await api('/api/workspace', { method: 'POST', body: { kind: 'memory', scope: $('memory-scope').value, content: $('memory-single').value } })).workspace;
  renderWorkspace();
}, 'Model memory saved'));
$('save-skill').addEventListener('click', () => run(async () => {
  workspace = (await api('/api/workspace', { method: 'POST', body: { kind: 'skill', scope: $('skill-scope').value, name: $('skill-name').value, content: $('skill-content').value } })).workspace;
  renderWorkspace();
}, 'Skill saved'));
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
  }, 'Skill deleted');
});

$('open-presets').addEventListener('click', () => run(async () => {
  await refreshPresets();
  $('preset-dialog').showModal();
}));
$('preset-save').addEventListener('click', () => run(async () => {
  await api('/api/presets', { method: 'POST', body: { name: $('preset-name').value } });
  await refreshPresets();
}, 'Settings snapshot saved'));
$('preset-load').addEventListener('click', () => run(async () => {
  await api('/api/presets', { method: 'POST', body: { action: 'load', name: $('preset-list').value } });
  await loadAll();
  $('preset-dialog').close();
}, 'Settings loaded'));

applyTheme(document.documentElement.dataset.theme === 'light' ? 'light' : 'dark');
showView('overview');
loadAll()
  .then(() => pairExtension())
  .catch((error) => setBanner(`Failed to load: ${error.message}`));
