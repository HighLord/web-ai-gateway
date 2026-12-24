/**
 * Google AI Mode sometimes writes a tool call as bare JSON, often with unescaped quotes and
 * backslashes. This rewrites such calls as <tool_call> blocks so the gateway parser can read them.
 * Only names of tools in the request are accepted.
 */
// What may follow the last string of a call: its closing braces, then a new line, a tag, a fence or a new sentence.
const END_OF_CALL = /^\s*\}\s*\}(?=[ \t]*(?:$|[\r\n<\[`]|Use code|\{\s*"name")|[ \t]+[A-Z][a-z])/;
const ESCAPES = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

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

export function normalizeToolReply(reply, toolList = []) {
  if (!toolList.length) return reply;
  const tools = new Map(toolList.map((tool) => [tool.name, Object.keys(tool.parameters?.properties ?? {})]));
  const found = [];
  let from = 0;
  for (const match of reply.matchAll(/\{\s*"name"\s*:/g)) {
    if (match.index < from) continue; // inside a call already read
    try {
      const { call, end } = readCall(reply, match.index, tools);
      if (!tools.has(call.name) || typeof call.arguments !== 'object' || !call.arguments) continue;
      found.push({ start: match.index, end, call });
      from = end;
    } catch {
      // Not a readable call: leave the text as it is.
    }
  }

  // Calls may have any text before or after them. Rewrite from the end so earlier positions stay valid.
  let out = reply;
  for (const { start, end, call } of found.reverse()) {
    const before = out.slice(0, start).replace(/(?:<tool_call>|```(?:json|tool_call)?|(?<=^|\n)json)\s*$/i, '');
    const after = out.slice(end).replace(/^\s*(?:<\/tool_call>|```)?(?:\s*Use code with caution\.?)?/, '');
    out = `${before}<tool_call>${JSON.stringify({ name: call.name, arguments: call.arguments })}</tool_call>${after}`;
  }
  return out;
}
