/** True when a captured reply is clearly still being written: a lone code label, or a tool call with no end. */
export function looksUnfinished(text) {
  const reply = String(text ?? '').trim();
  if (/^json(\s+copy( code)?)?$/i.test(reply)) return true;
  const call = reply.search(/<tool_call>|\{\s*"name"\s*:\s*"[\w-]+"\s*,\s*"arguments"/);
  if (call < 0) return false;
  return !/(\}\s*\}|<\/tool_call>|```|Use code with caution\.?)$/.test(reply.slice(call));
}
