/**
 * Google AI Mode sometimes writes a tool call as bare JSON, often with unescaped quotes and
 * backslashes. This rewrites such calls as <tool_call> blocks so the gateway parser can read them.
 * Only tools in the request are run. A known invented name (see ALIASES) is translated to one of them.
 */
// What may follow the last string of a call: its closing braces, then a new line, a tag, a fence or a new sentence.
const END_OF_CALL = /^\s*\}\s*\}(?=[ \t]*(?:$|[\r\n<\[`]|Use code|\{\s*"name")|[ \t]+[A-Z][a-z])/;
const ESCAPES = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

// Google AI Mode invents `edit_file` although Hermes offers `patch`, so the call would never run.
const ALIASES = Object.freeze({
  edit_file: {
    target: 'patch',
    params: { path: 'path', old_text: 'old_string', new_text: 'new_string', replace_all: 'replace_all' },
    required: ['path', 'old_text', 'new_text'],
  },
});

/** Aliases usable in this request: the invented name is not offered, but the real tool is. */
function activeAliases(tools) {
  return new Map(Object.entries(ALIASES).filter(([name, { target, params, required }]) =>
    !tools.has(name) && required.every((key) => tools.get(target)?.includes(params[key]))));
}

/**
 * Names Hermes lists as deferred: real tools that are absent from the request and only run through
 * `tool_call`. Models often call them directly, so they are read from the catalog in the descriptions.
 */
function deferredTools(toolList, tools) {
  if (!tools.get('tool_call')?.includes('calls')) return new Set();
  const catalog = toolList.map((tool) => String(tool.description ?? '').split('Deferred tool catalog')[1] ?? '').join('\n');
  return new Set([...catalog.matchAll(/^[ \t]*-[ \t]+([A-Za-z_][\w-]*):/gm)]
    .map((match) => match[1])
    .filter((name) => !tools.has(name)));
}

/** Returns the call as the request's tools expect it, or null when it cannot be run. */
function resolveCall(call, tools, aliases, deferred) {
  const args = call.arguments;
  if (typeof args !== 'object' || !args) return null;
  if (deferred.has(call.name)) return { name: 'tool_call', arguments: { calls: [{ name: call.name, arguments: args }] } };
  const alias = aliases.get(call.name);
  if (!alias) return tools.has(call.name) ? { name: call.name, arguments: args } : null;
  // An unexpected shape is left as text: guessing at an edit could damage a file.
  if (!alias.required.every((key) => typeof args[key] === 'string')) return null;
  if (!Object.keys(args).every((key) => Object.hasOwn(alias.params, key))) return null;
  const mapped = Object.fromEntries(Object.entries(args).map(([key, value]) => [alias.params[key], value]));
  if (tools.get(alias.target).includes('mode')) mapped.mode = 'replace';
  return { name: alias.target, arguments: mapped };
}

/** Tolerant JSON reader for one object starting at `start`. Throws when it cannot be read. */
function readCall(text, start, tools) {
  let i = start;
  let toolName = null;
  const fail = () => { throw new SyntaxError('unreadable'); };
  const space = () => { while (/\s/.test(text[i] ?? '')) i += 1; };

  // A quote ends a string only if what follows fits the structure; otherwise it is part of the text.
  const closes = (kind, keys) => {
    const rest = text.slice(i + 1);
    if (kind === 'key') return /^\s*:/.test(rest);
    if (kind === 'item') return /^\s*[,\]]/.test(rest);
    const next = rest.match(/^\s*,\s*"([A-Za-z_][\w-]*)"\s*:/);
    if (next) return !keys || keys.includes(next[1]);
    return END_OF_CALL.test(rest) || /^\s*,\s*\}/.test(rest) || (kind === 'value' && !keys && /^\s*[}\]]/.test(rest) && !END_OF_CALL.test(rest) && /^\s*[}\]]\s*[,}\]]/.test(rest));
  };

  const string = (kind, keys) => {
    let out = '';
    for (i += 1; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === '\\') {
        const next = text[i + 1];
        const hex = next === 'u' && text.slice(i + 2, i + 6).match(/^[0-9a-f]{4}$/i);
        if (hex) { out += String.fromCharCode(parseInt(hex[0], 16)); i += 5; }
        else if (Object.hasOwn(ESCAPES, next)) { out += ESCAPES[next]; i += 1; }
        else out += ch; // Windows paths and regexes: keep the backslash
      } else if (ch === '"' && closes(kind, keys)) {
        i += 1;
        return out;
      } else out += ch;
    }
    return fail();
  };

  const value = (kind, keys, path) => {
    space();
    if (text[i] === '"') return string(kind, keys);
    if (text[i] === '{') return object(path);
    if (text[i] === '[') {
      const list = [];
      i += 1;
      for (space(); text[i] !== ']'; space()) {
        list.push(value('item', null, 'deeper'));
        space();
        if (text[i] === ',') i += 1;
        else if (text[i] !== ']') fail();
      }
      i += 1;
      return list;
    }
    const literal = text.slice(i).match(/^(?:true|false|null|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)/i)?.[0] ?? fail();
    i += literal.length;
    return JSON.parse(literal.toLowerCase());
  };

  const object = (path) => {
    const result = {};
    const keys = path === 'call' ? ['name', 'arguments', 'id']
      : path === 'arguments' && tools.get(toolName)?.length ? tools.get(toolName) : null;
    i += 1;
    for (space(); text[i] !== '}'; space()) {
      if (text[i] !== '"') fail();
      const key = string('key');
      space();
      if (text[i] !== ':') fail();
      i += 1;
      result[key] = value('value', keys, path === 'call' && key === 'arguments' ? 'arguments' : 'deeper');
      if (path === 'call' && key === 'name') toolName = result[key];
      space();
      if (text[i] === ',') i += 1;
      else if (text[i] !== '}') fail();
    }
    i += 1;
    return result;
  };

  return { call: object('call'), end: i };
}

// Google's page wraps each code block in its own text: a language label above and a warning below.
const BLOCK_LABEL = /(^|\n)[ \t]*(json|javascript|js|jsx|typescript|ts|python|bash|shell|sh|powershell|html|css|xml|yaml|sql|diff)[ \t]*\n(?:[ \t]*copy(?: code)?[ \t]*\n)?\s*```[ \t]*\n/gi;
const BLOCK_WARNING = /(\n```)[ \t]*\s*Use code with caution\.?[ \t]*(?=\n|$)/g;

const removeBlockChrome = (text) => text
  .replace(BLOCK_LABEL, (_match, lead, language) => `${lead}\`\`\`${language.toLowerCase()}\n`)
  .replace(BLOCK_WARNING, '$1');

export function normalizeToolReply(reply, toolList = []) {
  if (!toolList.length) return removeBlockChrome(reply);
  const tools = new Map(toolList.map((tool) => [tool.name, Object.keys(tool.parameters?.properties ?? {})]));
  const aliases = activeAliases(tools);
  // The reader needs each alias's parameter names to tell where a badly escaped string ends.
  const readable = new Map(tools);
  const deferred = deferredTools(toolList, tools);
  for (const name of deferred) readable.set(name, []);
  for (const [name, { params }] of aliases) readable.set(name, Object.keys(params));
  const found = [];
  let from = 0;
  for (const match of reply.matchAll(/\{\s*"name"\s*:/g)) {
    if (match.index < from) continue; // inside a call already read
    try {
      const { call: written, end } = readCall(reply, match.index, readable);
      const call = resolveCall(written, tools, aliases, deferred);
      if (!call) continue;
      found.push({ start: match.index, end, call });
      from = end;
    } catch {
      // Not a readable call: leave the text as it is.
    }
  }

  // Calls may have any text before or after them. Rewrite from the end so earlier positions stay valid.
  let out = reply;
  for (const { start, end, call } of found.reverse()) {
    const before = out.slice(0, start).replace(/(?:(?<=^|\n)[ \t]*json[ \t]*\n(?:[ \t]*copy(?: code)?[ \t]*\n)?\s*)?(?:<tool_call>|```(?:json|tool_call)?)?\s*$/i, '')
      .replace(/(?<=^|\n)[ \t]*json\s*$/i, '');
    const after = out.slice(end).replace(/^\s*(?:<\/tool_call>|```)?(?:\s*Use code with caution\.?)?/, '');
    // Escaping "<" keeps a "</tool_call>" inside the arguments from ending the block early.
    const json = JSON.stringify(call).replaceAll('<', '\\u003c');
    out = `${before}<tool_call>${json}</tool_call>${after}`;
  }
  return removeBlockChrome(out);
}
