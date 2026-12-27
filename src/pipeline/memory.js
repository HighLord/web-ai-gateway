/**
 * Saved memory travels with every message a provider receives: every batch, retry, resend and
 * follow-up. It is added at the point of sending, so it is never treated as "already in the chat".
 */
const MIN_ROOM_CHARS = 1000;

export function withMemory(message, memory = '') {
  const text = String(memory ?? '').trim();
  return text ? `Memory:\n${text}\n\n${message}` : message;
}

/** The saved system prompt travels like memory. A message that already holds it is left alone. */
export function withSystemPrompt(message, systemPrompt = '') {
  const text = String(systemPrompt ?? '').trim();
  return !text || message.includes(text) ? message : `System instructions:\n${text}\n\n${message}`;
}

/** Everything saved that must go with each message: memory on top, then the system prompt. */
export function withSaved(message, memory = '', systemPrompt = '') {
  return withMemory(withSystemPrompt(message, systemPrompt), memory);
}

/** A per-message character limit, lowered to leave room for what is added on top. */
export function roomBesideMemory(limit, memory = '', systemPrompt = '') {
  const added = withSaved('', memory, systemPrompt).length;
  if (!added || !(limit > 0)) return limit;
  return Math.max(Math.min(limit, MIN_ROOM_CHARS), limit - added);
}
