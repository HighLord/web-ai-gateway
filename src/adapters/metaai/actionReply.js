/**
 * Meta AI declines to write <tool_call> tags but will write JSON in several shapes. This rewrites
 * each recognised request as a <tool_call> block for the gateway parser. Only commands offered in
 * the request are accepted. Nothing here executes anything.
 */
import { normalizeToolReply } from '../googleai/toolReply.js';

// English first, then the Spanish, Portuguese and French words a translated protocol produces.
const NAME_KEYS = ['run', 'name', 'tool', 'tool_name', 'action', 'recipient_name', 'ejecutar', 'executar', 'executer', 'exécuter'];
const ARG_KEYS = ['with', 'arguments', 'parameters', 'params', 'input', 'args', 'action_input', 'con', 'com', 'avec'];
const LIST_KEYS = ['tool_calls', 'calls', 'actions', 'commands', 'requests'];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Ranges of top-level `{...}` objects. Quotes only count inside braces, so prose apostrophes are harmless. */
function objectSpans(text) {
  const spans = [];
  let depth = 0;
  let start = 0;
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i += 1;
      else if (ch === '"') inString = false;
    } else if (ch === '"' && depth > 0) inString = true;
    else if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0) spans.push({ start, end: i + 1 });
    }
  }
  return spans;
}

/** Fixes raw newlines and lone backslashes (Windows paths, regexes) inside strings. */
function repairStrings(json) {
  return json.replace(/"(?:\\[\s\S]|[^"\\])*"/g, (string) => string
    .replace(/\\(?!["\\/bfnrt]|u[0-9a-fA-F]{4})/g, '\\\\')
    .replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t'));
}

function parseLoose(source) {
  const decoded = source.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const attempts = [
    () => source,
    () => repairStrings(source),
    () => repairStrings(decoded.replace(/[“”]/g, '"')).replace(/,\s*([}\]])/g, '$1'),
  ];
  for (const attempt of attempts) {
    try {
      return JSON.parse(attempt());
    } catch { /* try the next repair */ }
  }
  return null;
}

function toCall(value, tools) {
  if (!isObject(value)) return null;
  const source = isObject(value.function) ? value.function : value;
  const nameKey = NAME_KEYS.find((key) => typeof source[key] === 'string') ?? (typeof source.function === 'string' ? 'function' : null);
  if (!nameKey) return null;
  const tool = tools.get(source[nameKey].trim().toLowerCase().replace(/^functions\./, ''));
  if (!tool) return null;

  const argKey = ARG_KEYS.find((key) => source[key] !== undefined);
  let args = argKey ? source[argKey] : undefined;
  if (typeof args === 'string') args = parseLoose(args);
  if (args === undefined) {
    // Flat form, {"name": "terminal", "command": "ls"}: every other key must be a real parameter.
    const rest = Object.entries(source).filter(([key]) => key !== nameKey && key !== 'type');
    const known = rest.every(([key]) => tool.params.includes(key));
    if (known && (rest.length > 0 || nameKey === 'run')) args = Object.fromEntries(rest);
  }
  return isObject(args) ? { name: tool.name, arguments: args } : null;
}

function callsIn(value, tools) {
  const listKey = isObject(value) && LIST_KEYS.find((key) => Array.isArray(value[key]));
  const items = listKey ? value[listKey] : [value];
  const calls = items.map((item) => toCall(item, tools));
  return calls.length && calls.every(Boolean) ? calls : [];
}

// Escaping "<" keeps a "</tool_call>" inside the arguments from ending the block early.
const block = (call) => `<tool_call>${JSON.stringify(call).replaceAll('<', '\\u003c')}</tool_call>`;

export function normalizeActionReply(reply, toolList = []) {
  if (!toolList.length) return reply;
  const tools = new Map(toolList.map((tool) => [tool.name.toLowerCase(), { name: tool.name, params: Object.keys(tool.parameters?.properties ?? {}) }]));
  // Handles badly quoted name/arguments calls and invented names such as edit_file.
  const text = normalizeToolReply(reply.replace(/&lt;(\/?tool_call)&gt;/gi, '<$1>'), toolList);

  // Blocks that are already well formed are left untouched.
  return text.split(/(<tool_call>\{"name":[^\n]*?<\/tool_call>)/).map((segment, index) => {
    if (index % 2 === 1) return segment;
    let out = segment;
    for (const { start, end } of objectSpans(segment).reverse()) {
      const calls = callsIn(parseLoose(segment.slice(start, end)), tools);
      if (!calls.length) continue;
      const before = out.slice(0, start).replace(/(?:<tool_call>|```[\w-]*|(?<=^|\n)json)[ \t]*\s*$/i, '');
      const after = out.slice(end).replace(/^\s*(?:<\/tool_call>|```)/, '');
      out = `${before}${calls.map(block).join('\n')}${after}`;
    }
    return out;
  }).join('');
}
