/** Display helpers the dashboard and its Node tests share. */

const STATE_LABELS = Object.freeze({
  ready: 'Ready',
  needs_auth: 'Needs sign-in',
  degraded: 'Degraded',
  unavailable: 'Unavailable',
  disabled: 'Disabled',
});

export function stateLabel(state, enabled = true) {
  if (enabled === false) return STATE_LABELS.disabled;
  return STATE_LABELS[state] ?? state ?? 'Unknown';
}

export function formatLatency(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
}

export function truncate(text, max = 400) {
  const value = String(text ?? '');
  if (value.length <= max) return value;
  return `${value.slice(0, max)}…`;
}

export function clientBase(host, port) {
  return `http://${host}:${port}`;
}

export function openaiCurl({ host, port, model, key }) {
  const auth = key ? ` \\\n  -H "Authorization: Bearer YOUR_GATEWAY_KEY"` : '';
  return `curl ${clientBase(host, port)}/v1/chat/completions \\
  -H "Content-Type: application/json"${auth} \\
  -d '{"model":${JSON.stringify(model)},"messages":[{"role":"user","content":"Hello"}]}'`;
}

export function anthropicEnv({ host, port, key }) {
  const token = key ? 'YOUR_GATEWAY_KEY' : 'any-value';
  return `export ANTHROPIC_BASE_URL=${clientBase(host, port)}
export ANTHROPIC_AUTH_TOKEN=${token}`;
}

export function formatTime(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString();
}

export function testSummary(result) {
  if (!result) return { kind: 'idle', text: '' };
  if (result.skipped) return { kind: 'skip', text: result.error?.message ?? 'Disabled' };
  if (result.ok) return { kind: 'ok', text: `${formatLatency(result.latencyMs)} · ${truncate(result.reply || '(empty)', 160)}` };
  const action = result.error?.action ? ` → ${result.error.action}` : '';
  return { kind: 'fail', text: `${result.error?.code ?? 'error'}: ${result.error?.message ?? 'failed'}${action}` };
}
