const DEFAULT_WORDS_PER_PART = 900;
const DEFAULT_MAX_CHARS = 4000;

/**
 * Splits text into parts of at most `wordsPerPart` words and `maxChars` characters.
 * Whitespace stays attached to the following word, so joining the parts reproduces the input exactly.
 * Returns the text unchanged (one part) when chunking is disabled.
 */
export function splitPrompt(text, options = {}) {
  if (!options.enabled) return [text];

  const maxWords = Math.max(1, Number(options.wordsPerPart) || DEFAULT_WORDS_PER_PART);
  const maxChars = Math.max(1, Number(options.maxChars) || DEFAULT_MAX_CHARS);
  const tokens = String(text).match(/\s*\S+|\s+$/g) ?? [];

  const parts = [];
  let current = '';
  let wordsInCurrent = 0;

  for (const token of tokens) {
    let remaining = token;
    while (remaining) {
      const roomLeft = maxChars - current.length;
      if (roomLeft === 0 || wordsInCurrent >= maxWords) {
        parts.push(current);
        current = '';
        wordsInCurrent = 0;
        continue;
      }
      // A single token longer than the room left is split across parts.
      const piece = remaining.slice(0, roomLeft);
      current += piece;
      remaining = remaining.slice(piece.length);
      if (!remaining) wordsInCurrent += 1;
    }
  }
  if (current) parts.push(current);
  return parts.length ? parts : [''];
}

const DEFAULT_WAIT_NOTE = '[PART {part}/{total}]\nDo not answer yet. Reply only RECEIVED {part}/{total}.';
const DEFAULT_FINAL_NOTE = '[FINAL PART {part}/{total}]\nAll parts received; respond to the complete request.';

function fillNote(template, index, total) {
  return String(template).replaceAll('{part}', String(index + 1)).replaceAll('{total}', String(total));
}

/** Adds the "do not answer yet" framing. Notes and the RECEIVED/OK wording are per-provider. */
export function wrapPart(part, index, total, options = {}) {
  if (total <= 1) return part;
  if (index === total - 1) {
    return `${fillNote(options.finalNote || DEFAULT_FINAL_NOTE, index, total)}\n${part}`;
  }
  return `${fillNote(options.waitNote || DEFAULT_WAIT_NOTE, index, total)}\n${part}`;
}
