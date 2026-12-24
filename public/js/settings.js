/** Pure config-form helpers. Node tests import this file; the browser uses it too. */

export function parseOrigins(text) {
  return String(text ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

export function parseAliases(text) {
  const aliases = {};
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const separator = trimmed.includes('\t') ? '\t' : trimmed.includes('=>') ? '=>' : '->';
    const index = trimmed.indexOf(separator);
    if (index < 1) throw new Error(`Alias line must look like "claude-* -> copilot": ${trimmed}`);
    const pattern = trimmed.slice(0, index).trim();
    const target = trimmed.slice(index + separator.length).trim();
    if (!pattern || !target) throw new Error(`Alias line is missing a pattern or target: ${trimmed}`);
    aliases[pattern] = target;
  }
  return aliases;
}

export function formatAliases(aliases = {}) {
  return Object.entries(aliases).map(([pattern, target]) => `${pattern} -> ${target}`).join('\n');
}

export function getPath(object, path) {
  return path.split('.').reduce((cursor, key) => (cursor == null ? undefined : cursor[key]), object);
}

export function setPath(object, path, value) {
  const parts = path.split('.');
  const root = Array.isArray(object) ? [...object] : { ...object };
  let cursor = root;
  for (let index = 0; index < parts.length - 1; index += 1) {
    const key = parts[index];
    const next = cursor[key];
    cursor[key] = next && typeof next === 'object' && !Array.isArray(next) ? { ...next } : {};
    cursor = cursor[key];
  }
  cursor[parts.at(-1)] = value;
  return root;
}

function coerce(field, raw) {
  if (field.type === 'toggle') return Boolean(raw);
  if (field.type === 'number') {
    if (raw === '' || raw == null) return undefined;
    const number = Number(raw);
    return Number.isFinite(number) ? number : undefined;
  }
  if (field.type === 'lines') return Array.isArray(raw) ? raw : parseOrigins(raw);
  if (field.type === 'aliases') return typeof raw === 'object' && !Array.isArray(raw) && raw ? raw : parseAliases(raw);
  return raw;
}

export function applyFields(target, values, fields) {
  let next = target;
  for (const field of fields) {
    if (!Object.hasOwn(values, field.path)) continue;
    const value = coerce(field, values[field.path]);
    if (value === undefined && field.type === 'number') continue;
    next = setPath(next, field.path, value);
  }
  return next;
}

export function applyGlobalForm(global, form) {
  return {
    ...global,
    host: String(form.host ?? global.host).trim(),
    port: Number(form.port),
    defaultModel: form.defaultModel ?? global.defaultModel,
    unknownModelPolicy: form.unknownModelPolicy ?? global.unknownModelPolicy,
    instructions: form.instructions ?? global.instructions ?? '',
    memory: { ...(global.memory ?? {}), mode: form.memoryMode ?? global.memory?.mode ?? 'shared' },
    skills: { ...(global.skills ?? {}), mode: form.skillsMode ?? global.skills?.mode ?? 'shared' },
    cors: { ...global.cors, allowedOrigins: Array.isArray(form.origins) ? form.origins : parseOrigins(form.origins) },
  };
}

export function applyProviderForm(provider, form) {
  const next = {
    ...provider,
    enabled: form.enabled ?? provider.enabled,
    instructions: form.instructions ?? provider.instructions ?? '',
    exposeReasoning: form.exposeReasoning ?? provider.exposeReasoning,
    limits: {
      ...provider.limits,
      maxConcurrent: numberOr(form.maxConcurrent, provider.limits?.maxConcurrent),
      minIntervalMs: numberOr(form.minIntervalMs, provider.limits?.minIntervalMs),
      maxQueueLength: numberOr(form.maxQueueLength, provider.limits?.maxQueueLength),
    },
  };
  if (form.promptBudgetChars === '' || form.promptBudgetChars == null) delete next.promptBudgetChars;
  else next.promptBudgetChars = Number(form.promptBudgetChars);
  if (form.turnTimeoutMs != null && form.turnTimeoutMs !== '') next.turnTimeoutMs = Number(form.turnTimeoutMs);
  if (form.headless != null) next.headless = Boolean(form.headless);
  return next;
}

export function restartRequired(previous, next) {
  return previous.host !== next.host || previous.port !== next.port;
}

export const HIDDEN_PROVIDERS = new Set(['echo']);

function flattenSearchGroups(groups = [], meta, results, needle) {
  for (const group of groups) {
    const groupTitle = group.title ?? '';
    for (const field of group.fields ?? []) {
      const haystack = [
        meta.scopeTitle,
        meta.provider ?? 'server',
        groupTitle,
        group.help ?? '',
        field.label ?? '',
        field.help ?? '',
        field.path ?? '',
      ].join(' ').toLowerCase();
      if (haystack.includes(needle)) {
        results.push({
          view: meta.view,
          provider: meta.provider ?? null,
          scopeTitle: meta.scopeTitle,
          groupId: group.id ?? '',
          groupTitle,
          path: field.path ?? '',
          label: field.label ?? field.path ?? '',
          help: field.help ?? '',
          type: field.type ?? 'text',
        });
      }
    }
    if (group.groups?.length) flattenSearchGroups(group.groups, meta, results, needle);
  }
}

export function searchSettings(schema = {}, query = '', { hiddenProviders = HIDDEN_PROVIDERS } = {}) {
  const needle = String(query ?? '').trim().toLowerCase();
  if (!needle) return [];
  const results = [];
  flattenSearchGroups(schema.server ?? [], { view: 'settings', scopeTitle: 'Server' }, results, needle);
  for (const [provider, page] of Object.entries(schema.providers ?? {})) {
    if (hiddenProviders.has(provider)) continue;
    flattenSearchGroups(page.groups ?? [], { view: 'provider', provider, scopeTitle: page.title ?? provider }, results, needle);
  }
  return results;
}

function numberOr(value, fallback) {
  if (value === '' || value == null) return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}
