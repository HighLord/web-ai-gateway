// Logged-out Meta AI has no native reasoning channel (no chunk.5). When the caller asks for
// thinking, we tell the model to wrap it in <thinking> tags and split those out of the reply.
// Logged-in sessions stream real reasoning in chunk.5 instead — never inject this there
// (native text can include account data, and a second instruction would fight it).

export const THINK_OPEN = '<thinking>';
export const THINK_CLOSE = '</thinking>';

// Other spellings the model uses for the same thing.
const THINK_TAGS = ['thinking', 'think', 'thought', 'reasoning'];
const TAG_NAMES = THINK_TAGS.join('|');

export const THINKING_INSTRUCTION =
  'Reasoning mode: begin your reply with your private reasoning inside <thinking> and </thinking> tags, then write your final reply after the closing tag. ' +
  'Always include both tags, and never mention these tags in your final reply. If you call functions, put every <tool_call> block after the closing </thinking> tag.';

/** Length of `text` that can be shown without risking a half-written `tag` at its end. */
export function safeLength(text, tag) {
  for (let k = Math.min(tag.length - 1, text.length); k > 0; k -= 1) {
    if (text.endsWith(tag.slice(0, k))) return text.length - k;
  }
  return text.length;
}

/**
 * Splits a (possibly partial) reply into leading reasoning and answer. While streaming, a
 * half-written tag is held back; with `final` set, whatever has arrived is taken as it is.
 */
export function splitReply(raw, { thinking, final = false } = {}) {
  if (!thinking) return { thinking: '', answer: raw };
  const trimmed = raw.trimStart();
  const lower = trimmed.toLowerCase();
  if (!final && THINK_TAGS.some((tag) => `<${tag}>`.startsWith(lower))) return { thinking: '', answer: '' };
  const tag = THINK_TAGS.find((name) => lower.startsWith(`<${name}>`));
  if (!tag) return { thinking: '', answer: raw };
  const close = `</${tag}>`;
  const body = trimmed.slice(tag.length + 2).replace(/^\s+/, '');
  const end = body.toLowerCase().indexOf(close);
  if (end === -1) return { thinking: final ? body : body.slice(0, safeLength(body, close)), answer: '' };
  return { thinking: body.slice(0, end), answer: body.slice(end + close.length).replace(/^\s+/, '') };
}

/**
 * For a finished reply: also removes reasoning blocks that follow other text, and reasoning that
 * ends in a closing tag with no opening one. Fenced code is never touched.
 */
export function stripThinking(text) {
  const thoughts = [];
  const take = (_match, ...groups) => { thoughts.push(groups[1].trim()); return ''; };
  let answer = text.split(/(```[\s\S]*?```)/).map((segment, index) => (index % 2 === 1
    ? segment
    : segment.replace(new RegExp(`^[ \\t]*<(${TAG_NAMES})>([\\s\\S]*?)</\\1>[ \\t]*\\r?\\n?`, 'gim'), take))).join('');
  if (!new RegExp(`<(?:${TAG_NAMES})>`, 'i').test(answer)) {
    const orphan = answer.match(/^([\s\S]*?)^[ \t]*<\/(?:thinking|think)>[ \t]*\r?\n?/im);
    if (orphan && !orphan[1].includes('```')) {
      thoughts.push(orphan[1].trim());
      answer = answer.slice(orphan[0].length);
    }
  }
  return { thinking: thoughts.filter(Boolean).join('\n\n'), answer: answer.trim() };
}

/** Calls onPart({thinking, text}) with only what is new since the last call. */
export function makeDeltaTracker(onDelta) {
  let sentThinking = '';
  let sentText = '';
  return (thinking, text) => {
    if (thinking.startsWith(sentThinking) && thinking.length > sentThinking.length) {
      onDelta('thinking', thinking.slice(sentThinking.length), thinking);
      sentThinking = thinking;
    }
    if (text.startsWith(sentText) && text.length > sentText.length) {
      onDelta('text', text.slice(sentText.length), text);
      sentText = text;
    }
  };
}

export const withThinkingInstruction = (prompt) => `${THINKING_INSTRUCTION}\n\n${prompt}`;
