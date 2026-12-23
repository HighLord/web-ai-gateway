import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GoogleAdapter } from '../src/adapters/googleaiAdapter.js';
import { ProviderError } from '../src/errors.js';
import { assertAdapterShape, completionRequest } from './contract.js';
import { GoogleAiError, CompletionTimeoutError, INSTALL_ACTION, deleteNidCookies } from '../src/adapters/googleai/client.js';
import { UsageLimitError, SessionExpiredError } from '../src/adapters/googleai/usageLimit.js';
import {
  isCaptchaUrl,
  matchesExpectedUserText,
  isReadyAnnouncement,
  isTooLongTail,
  pickTurnBlock,
  completionSignal,
} from '../src/adapters/googleai/completion.js';

const SECRET = 'TOKEN-SECRET-VALUE';
const LONG_PROMPT = `${'Explain kilns in detail. '.repeat(4)}END`;

const adapter = (ask) => new GoogleAdapter({ ask, playwrightInstalled: false });

const run = (ask, text = 'hello', extra = {}) => {
  const instance = adapter(ask);
  return instance.complete(completionRequest(text, extra), {}, extra.signal);
};

test('the Google adapter satisfies the adapter contract with an injected ask', () => {
  assertAdapterShape(adapter(async () => ({ text: 'ok' })), { models: [{ id: 'google-ai-mode' }] });
});

test('capabilities: no native streaming, no reasoning, one in-flight request', () => {
  const instance = adapter(async () => ({ text: 'x' }));
  assert.equal(instance.capabilities.nativeStreaming, false);
  assert.equal(instance.capabilities.reasoning, 'none');
  assert.equal(instance.capabilities.maxConcurrency, 1);
});

test('injected ask success returns the reply text', async () => {
  const result = await run(async ({ prompt }) => {
    assert.match(prompt, /hello/);
    return { text: 'Google says hi' };
  });
  assert.equal(result.text, 'Google says hi');
});

test('status is ready when ask is injected, unavailable when Playwright is missing', () => {
  const withAsk = adapter(async () => ({ text: 'x' }));
  assert.equal(withAsk.status().state, 'ready');
  const missing = new GoogleAdapter({ playwrightInstalled: false });
  const status = missing.status();
  assert.equal(status.state, 'unavailable');
  assert.equal(status.action, INSTALL_ACTION);
});

test('complete without Playwright or ask is provider_unavailable with an install action', async () => {
  const error = await new GoogleAdapter({ playwrightInstalled: false }).complete(completionRequest('hi')).catch((caught) => caught);
  assert.ok(error instanceof ProviderError);
  assert.equal(error.code, 'provider_unavailable');
  assert.match(error.action, /npm install playwright/);
});

test('status does not launch a browser (playwrightInstalled true still reports ready)', () => {
  const instance = new GoogleAdapter({ playwrightInstalled: true });
  assert.equal(instance.status().state, 'ready');
  assert.match(instance.status().detail, /data\/browser\/google/);
});

async function expectCode(ask, code, text = 'hello') {
  const error = await run(ask, text).catch((caught) => caught);
  assert.ok(error instanceof ProviderError);
  assert.equal(error.code, code);
  return error;
}

test('captcha, usage limit, timeout, empty answer and session expiry map to ProviderError', async () => {
  const captcha = await expectCode(async () => { throw new GoogleAiError('captcha_required', 'solve it'); }, 'captcha_required');
  assert.equal(captcha.status, 503);
  assert.match(captcha.action, /CAPTCHA|headless/i);

  const limit = await expectCode(async () => { throw new UsageLimitError("You've hit your AI Mode limit. Come back at 5:17 AM MST to continue"); }, 'usage_limit_reached');
  assert.equal(limit.status, 429);
  assert.ok(limit.retryAfterSec >= 1);

  const timeout = await expectCode(async () => { throw new CompletionTimeoutError(90000); }, 'timeout');
  assert.equal(timeout.status, 504);

  const empty = await expectCode(async () => { throw new GoogleAiError('empty_answer', 'empty'); }, 'empty_answer');
  assert.equal(empty.status, 502);

  const session = await expectCode(async () => { throw new SessionExpiredError('Your session timed out.'); }, 'session_expired');
  assert.equal(session.status, 503);
  assert.match(session.action, /Sign in/);
});

test('context_length_exceeded maps from a too-long notice', async () => {
  const error = await expectCode(async () => { throw new GoogleAiError('context_length_exceeded', 'too long'); }, 'context_length_exceeded');
  assert.equal(error.status, 400);
});

test('after captcha or limit, status surfaces needs_auth / degraded with an action', async () => {
  const captchaAdapter = adapter(async () => { throw new GoogleAiError('captcha_required', 'solve it'); });
  await captchaAdapter.complete(completionRequest('hi')).catch(() => {});
  const captchaStatus = captchaAdapter.status();
  assert.equal(captchaStatus.state, 'needs_auth');
  assert.equal(typeof captchaStatus.action, 'string');

  const limitAdapter = adapter(async () => { throw new UsageLimitError('hit your AI Mode limit'); });
  await limitAdapter.complete(completionRequest('hi')).catch(() => {});
  const limitStatus = limitAdapter.status();
  assert.equal(limitStatus.state, 'degraded');
  assert.equal(typeof limitStatus.action, 'string');
});

test('a successful turn clears the last captcha/limit error', async () => {
  let fail = true;
  const instance = adapter(async () => {
    if (fail) throw new GoogleAiError('captcha_required', 'solve it');
    return { text: 'ok' };
  });
  await instance.complete(completionRequest('hi')).catch(() => {});
  assert.equal(instance.status().state, 'needs_auth');
  fail = false;
  await instance.complete(completionRequest('hi'));
  assert.equal(instance.status().state, 'ready');
});

test('AbortSignal is honoured and does not become a ProviderError', async () => {
  const controller = new AbortController();
  const ask = ({ signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => {
      const error = new Error('Aborted');
      error.name = 'AbortError';
      reject(error);
    }, { once: true });
  });
  const running = run(ask, 'hello', { signal: controller.signal });
  controller.abort();
  const error = await running.catch((caught) => caught);
  assert.equal(error instanceof ProviderError, false);
  assert.equal(error.name, 'AbortError');
});

test('already-aborted signals fail before ask is called', async () => {
  let called = false;
  const controller = new AbortController();
  controller.abort();
  const error = await run(async () => { called = true; return { text: 'nope' }; }, 'hello', { signal: controller.signal }).catch((caught) => caught);
  assert.equal(called, false);
  assert.equal(error.name, 'AbortError');
});

test('the prompt and a secret token never appear in mapped error messages', async () => {
  const prompt = `User: leak ${SECRET} please`;
  const error = await run(async () => {
    throw new Error(`upstream failed for ${prompt} token=${SECRET}`);
  }, 'x', { prompt }).catch((caught) => caught);
  assert.ok(error instanceof ProviderError);
  assert.equal(error.message.includes(SECRET), false);
  assert.equal(error.message.includes(prompt), false);
  assert.equal(JSON.stringify({ message: error.message, action: error.action }).includes(SECRET), false);
});

// ------------------------------------------------------------------ fake-DOM completion matching

test('isCaptchaUrl keys on google.* /sorry/', () => {
  assert.equal(isCaptchaUrl('https://www.google.com/sorry/index?continue=https://www.google.com/aimode'), true);
  assert.equal(isCaptchaUrl('https://www.google.co.uk/sorry/index'), true);
  assert.equal(isCaptchaUrl('https://www.google.com/aimode'), false);
  assert.equal(isCaptchaUrl('not a url'), false);
});

test('prefix match accepts an exact header or a truncated prompt with ellipsis', () => {
  assert.equal(matchesExpectedUserText(LONG_PROMPT, LONG_PROMPT), true);
  const prefix = LONG_PROMPT.slice(0, 40);
  assert.equal(matchesExpectedUserText(`${prefix}...`, LONG_PROMPT), true);
  assert.equal(matchesExpectedUserText(`${prefix}\u2026`, LONG_PROMPT), true);
  assert.equal(matchesExpectedUserText('short', LONG_PROMPT), false);
  assert.equal(matchesExpectedUserText('totally different prompt text here', LONG_PROMPT), false);
});

test('pickTurnBlock prefers a header match from the bottom, else the newest block after send', () => {
  const blocks = [
    { userText: 'old', botText: 'previous' },
    { userText: `${LONG_PROMPT.slice(0, 32)}...`, botText: 'answer' },
  ];
  const matched = pickTurnBlock(blocks, LONG_PROMPT, { minBlockIndex: 1 });
  assert.equal(matched.matchedBy, 'text');
  assert.equal(matched.blockIndex, 1);
  assert.equal(matched.block.botText, 'answer');

  const positional = pickTurnBlock([{ userText: 'other', botText: 'x' }, { userText: 'also other', botText: 'new' }], 'not on page', { minBlockIndex: 1 });
  assert.equal(positional.matchedBy, 'position');
  assert.equal(positional.blockIndex, 1);

  const none = pickTurnBlock([{ userText: 'only old', botText: 'x' }], 'missing', { minBlockIndex: 1 });
  assert.equal(none.matched, false);
});

test('live-region ready plus stability, with stale-ready ignored until the signal re-arms', () => {
  assert.equal(isReadyAnnouncement('AI Mode response is ready'), true);
  assert.equal(isReadyAnnouncement('still thinking'), false);
  assert.equal(completionSignal({ botText: 'hi', readyAnnounced: true, readyArmed: false, stableMs: 5000 }), 'text-stable');
  assert.equal(completionSignal({ botText: 'hi', readyAnnounced: true, readyArmed: true, stableMs: 800 }), 'aria-live-ready');
  assert.equal(completionSignal({ botText: 'hi', readyAnnounced: true, readyArmed: false, stableMs: 100 }), null);
  assert.equal(completionSignal({ botText: '', readyAnnounced: true, readyArmed: true, stableMs: 800 }), null);
});

test('too-long notice is detected from the tail, not from quoting it mid-prompt', () => {
  assert.equal(isTooLongTail('That message is too long. Try shortening it.'), true);
  assert.equal(isTooLongTail('Please try shortening it'), true);
  assert.equal(isTooLongTail(`The user wrote: "try shortening it" and then continued with a lot of other text that does not end with the notice.`), false);
});

test('deleteNidCookies clears NID and leaves other cookies', async () => {
  const jar = [{ name: 'NID', domain: '.google.com', path: '/' }, { name: 'SID', domain: '.google.com', path: '/' }];
  const removed = await deleteNidCookies({
    cookies: async () => jar,
    clearCookies: async ({ name }) => {
      for (let i = jar.length - 1; i >= 0; i -= 1) if (jar[i].name === name) jar.splice(i, 1);
    },
  });
  assert.equal(removed, 1);
  assert.deepEqual(jar.map((cookie) => cookie.name), ['SID']);
});
