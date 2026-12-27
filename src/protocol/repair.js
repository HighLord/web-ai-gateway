/**
 * Repairs loosely written tool calls for every provider, streaming included.
 * Ordinary text passes straight through. From the first thing that could start a call, the reply is
 * held until it is complete, because an unescaped call can only be read as a whole.
 */
import { normalizeToolReply } from '../adapters/googleai/toolReply.js';

const CALL_START = /<tool_call>|```|\{\s*"name"\s*:/;
// Kept back so a half-arrived opener or a "json" / "Copy" label is never sent early.
const TAIL = 24;
// The label a chat page shows above a code block, sometimes scraped along with it.
const LABEL = /(^|\n)[ \t]*json[ \t]*\r?\n(?:[ \t]*(?:copy(?: code)?)[ \t]*\r?\n)?(?=\s*(?:\{\s*"name"|<tool_call>))/gi;

export function createCallRepair(tools = []) {
  let buffer = '';
  let holding = false;
  return {
    push(chunk) {
      if (!tools.length) return chunk;
      buffer += chunk;
      if (holding) return '';
      const start = buffer.search(CALL_START);
      holding = start >= 0;
      // Cut at a line break before the tail, so a label stays together with its call.
      let cut = Math.max(0, (holding ? start : buffer.length) - TAIL);
      cut = buffer.lastIndexOf('\n', cut) + 1 || cut;
      const out = buffer.slice(0, cut);
      buffer = buffer.slice(cut);
      return out;
    },
    end() {
      const out = normalizeToolReply(buffer.replace(LABEL, '$1'), tools);
      buffer = '';
      holding = false;
      return out;
    },
  };
}
