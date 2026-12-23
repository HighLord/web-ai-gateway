/** Parse an SSE body (already fully read) into named events. Used by the playground. */

export function parseSse(text) {
  const events = [];
  let event = 'message';
  let data = [];
  const flush = () => {
    if (!data.length) return;
    const payload = data.join('\n');
    data = [];
    if (payload === '[DONE]') {
      events.push({ event: 'done', data: '[DONE]' });
      event = 'message';
      return;
    }
    try {
      events.push({ event, data: JSON.parse(payload) });
    } catch {
      events.push({ event, data: payload });
    }
    event = 'message';
  };
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
    else if (line === '') flush();
  }
  flush();
  return events;
}

export function collectOpenAI(events) {
  let text = '';
  let reasoning = '';
  let model = null;
  for (const item of events) {
    if (item.event === 'done' || typeof item.data !== 'object' || !item.data) continue;
    if (item.data.model) model = item.data.model;
    const delta = item.data.choices?.[0]?.delta ?? {};
    if (typeof delta.content === 'string') text += delta.content;
    if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
    const message = item.data.choices?.[0]?.message;
    if (typeof message?.content === 'string' && !text) text = message.content;
  }
  return { text, reasoning, model };
}

export function collectAnthropic(events) {
  let text = '';
  let reasoning = '';
  let model = null;
  for (const item of events) {
    const payload = item.data;
    if (!payload || typeof payload !== 'object') continue;
    if (payload.model) model = payload.model;
    if (payload.type === 'content_block_delta' && payload.delta?.type === 'text_delta') text += payload.delta.text ?? '';
    if (payload.type === 'content_block_delta' && payload.delta?.type === 'thinking_delta') reasoning += payload.delta.thinking ?? '';
    if (payload.type === 'content_block_start' && payload.content_block?.type === 'text') text += payload.content_block.text ?? '';
  }
  return { text, reasoning, model };
}
