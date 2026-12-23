import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseResetTime, isLimitText, isSessionExpiredText, UsageLimitError, FALLBACK_PAUSE_MS, PAUSE_BUFFER_MS } from '../src/adapters/googleai/usageLimit.js';

const LIMIT_NOTICE = "You've hit your AI Mode limit. Come back at 5:17 AM MST to continue";

test('isLimitText matches the Google notice and ignores empty or long text', () => {
  assert.equal(isLimitText(LIMIT_NOTICE), true);
  assert.equal(isLimitText('hit your AI Mode limit'), true);
  assert.equal(isLimitText(''), false);
  assert.equal(isLimitText('   '), false);
  assert.equal(isLimitText('please come back tomorrow'), false);
  assert.equal(isLimitText(`${'x'.repeat(301)} hit your AI Mode limit`), false);
});

test('isSessionExpiredText matches the short session-timeout notice only', () => {
  assert.equal(isSessionExpiredText('Your session timed out. Refreshing the page should fix that.'), true);
  assert.equal(isSessionExpiredText('session timed out'), true);
  assert.equal(isSessionExpiredText('Your session has timed out.'), true);
  assert.equal(isSessionExpiredText(''), false);
  assert.equal(isSessionExpiredText('The assistant said: your session timed out, but this is a long quoted reply that should not count as the notice because it exceeds the size cap '.repeat(3)), false);
});

test('parseResetTime understands 12-hour times with a known zone', () => {
  const now = Date.UTC(2026, 0, 15, 18, 0, 0); // 18:00 UTC 15 Jan; 5:17 AM MST is 12:17 UTC (already past)
  const reset = parseResetTime(LIMIT_NOTICE, now);
  assert.equal(reset, Date.UTC(2026, 0, 16, 12, 17, 0));
});

test('parseResetTime uses today when the announced time is still ahead', () => {
  const now = Date.UTC(2026, 0, 15, 10, 0, 0); // 10:00 UTC; 5:17 AM MST = 12:17 UTC still ahead
  const reset = parseResetTime('Come back at 5:17 AM MST', now);
  assert.equal(reset, Date.UTC(2026, 0, 15, 12, 17, 0));
});

test('parseResetTime returns null when the zone or clock is not understood', () => {
  assert.equal(parseResetTime('Come back at 5:17 AM XYZ'), null);
  assert.equal(parseResetTime('Come back later'), null);
  assert.equal(parseResetTime('Come back at 25:00 UTC'), null);
  assert.equal(parseResetTime(''), null);
});

test('UsageLimitError uses the parsed reset plus a buffer, or a one-hour fallback', () => {
  const now = Date.UTC(2026, 0, 15, 10, 0, 0);
  const known = new UsageLimitError(LIMIT_NOTICE, now);
  assert.equal(known.resetTimeKnown, true);
  assert.equal(known.resetAt, Date.UTC(2026, 0, 15, 12, 17, 0) + PAUSE_BUFFER_MS);
  assert.equal(known.retryAfterSeconds(now), Math.ceil((known.resetAt - now) / 1000));
  assert.match(known.message, /2026-01-15T12:18:00.000Z/);

  const unknown = new UsageLimitError('hit your AI Mode limit', now);
  assert.equal(unknown.resetTimeKnown, false);
  assert.equal(unknown.resetAt, now + FALLBACK_PAUSE_MS);
  assert.match(unknown.message, /estimated/);
});
