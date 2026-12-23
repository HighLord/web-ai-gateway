/** Pure completion helpers. Safe to unit-test without Playwright or a live DOM. */

export const READY_ANNOUNCEMENT_TEXT = 'ai mode response is ready';
export const MIN_TRUNCATED_PREFIX_LENGTH = 20;
export const TOO_LONG_PATTERN_SOURCE = 'message is too long|try shortening it';
export const SESSION_NOTICE_PATTERN_SOURCE = 'session (?:has )?timed out';
export const CAPTCHA_PATH_PREFIX = '/sorry/';
export const READY_STABLE_MS = 800;
export const FALLBACK_STABLE_MS = 5000;
export const COMPLETION_POLL_MS = 300;

export function normalizeText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

/** CAPTCHA: Google redirects to a google.* host whose path starts with /sorry/. */
export function isCaptchaUrl(url) {
  try {
    const { hostname, pathname } = new URL(url);
    return hostname.includes('google.') && pathname.startsWith(CAPTCHA_PATH_PREFIX);
  } catch {
    return false;
  }
}

export function isLoginUrl(url) {
  try {
    return new URL(url).hostname.includes('accounts.google.');
  } catch {
    return false;
  }
}

/** Exact header match, or a long-enough prefix of the prompt (optional trailing ellipsis). */
export function matchesExpectedUserText(shownText, expectedUserText, minPrefixLength = MIN_TRUNCATED_PREFIX_LENGTH) {
  const shown = normalizeText(shownText);
  const expected = normalizeText(expectedUserText);
  if (shown === expected) return true;
  const prefix = shown.replace(/(\.{3}|\u2026)$/, '').trim();
  return prefix.length >= minPrefixLength && expected.startsWith(prefix);
}

export function isReadyAnnouncement(text) {
  return normalizeText(text).toLowerCase().includes(READY_ANNOUNCEMENT_TEXT);
}

/** True when `text` ends with Google's too-long notice (locale-dependent source). */
export function isTooLongTail(text, patternSource = TOO_LONG_PATTERN_SOURCE) {
  let regex;
  try {
    regex = new RegExp(`(?:${patternSource})[\\s.!?]*$`, 'i');
  } catch {
    return false;
  }
  return regex.test(normalizeText(text).slice(-400));
}

/**
 * Find the turn for this send. Prefer a header match from the bottom of the list;
 * otherwise the newest block created after the send (`minBlockIndex`).
 * `blocks` is `{ userText, botText, blockText? }[]`.
 */
export function pickTurnBlock(blocks, expectedUserText, { minBlockIndex = 0, minPrefixLength = MIN_TRUNCATED_PREFIX_LENGTH } = {}) {
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    if (matchesExpectedUserText(blocks[i].userText, expectedUserText, minPrefixLength)) {
      return { matched: true, matchedBy: 'text', blockIndex: i, block: blocks[i] };
    }
  }
  if (blocks.length > minBlockIndex) {
    const i = blocks.length - 1;
    return { matched: true, matchedBy: 'position', blockIndex: i, block: blocks[i] };
  }
  return { matched: false, matchedBy: null, blockIndex: -1, block: null };
}

/**
 * Live-region ready is only trusted after it has been seen absent post-send (`readyArmed`).
 * Fallback: the reply text has stopped changing.
 */
export function completionSignal({
  botText,
  readyAnnounced,
  readyArmed,
  stableMs,
  readyStableMs = READY_STABLE_MS,
  fallbackStableMs = FALLBACK_STABLE_MS,
}) {
  if (!botText) return null;
  if (readyArmed && readyAnnounced && stableMs >= readyStableMs) return 'aria-live-ready';
  if (stableMs >= fallbackStableMs) return 'text-stable';
  return null;
}

/**
 * Runs inside the page (Playwright `page.evaluate`). Must not close over module state.
 * TOO_LONG is detected from the tail of the turn/page because Google's notice is not in botReply.
 */
export function captureCompletionSnapshot({
  selectors,
  expectedUserText,
  readyAnnouncementText,
  minBlockIndex,
  minPrefixLength,
  rejectionPattern,
  sessionNoticePattern = '',
}) {
  const normalize = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
  const expected = normalize(expectedUserText);

  const matchesExpected = (shownText) => {
    if (shownText === expected) return true;
    const prefix = shownText.replace(/(\.{3}|\u2026)$/, '').trim();
    return prefix.length >= minPrefixLength && expected.startsWith(prefix);
  };

  const readyAnnounced = [...document.querySelectorAll(selectors.liveRegion)]
    .some((node) => normalize(node.textContent).toLowerCase().includes(readyAnnouncementText));

  const blocks = [...document.querySelectorAll(selectors.conversationBlocks)];

  let rejectionRegex = null;
  try {
    rejectionRegex = new RegExp(`(?:${rejectionPattern})[\\s.!?]*$`, 'i');
  } catch {
    rejectionRegex = null;
  }
  const looksRejected = (text) => rejectionRegex !== null && rejectionRegex.test(text);
  const tailOf = (value) => normalize(value).slice(-400);
  const isRejected = (block) => looksRejected(tailOf(block?.innerText)) || looksRejected(tailOf(document.body?.innerText));

  let sessionRegex = null;
  try {
    sessionRegex = sessionNoticePattern ? new RegExp(`(?:${sessionNoticePattern}).{0,160}$`, 'i') : null;
  } catch {
    sessionRegex = null;
  }
  const sessionTailOf = (value) => normalize(value).slice(-220);
  const findSessionNotice = (block) => {
    if (!sessionRegex) return '';
    for (const text of [sessionTailOf(block?.innerText), sessionTailOf(document.body?.innerText)]) {
      if (sessionRegex.test(text)) return text;
    }
    return '';
  };

  const describeBlock = (index, matchedBy) => {
    const replyNode = blocks[index].querySelector(selectors.botReply);
    const botText = normalize(replyNode?.innerText);
    const sessionNotice = findSessionNotice(blocks[index]);
    return {
      sessionExpired: Boolean(sessionNotice),
      sessionNotice,
      matched: true,
      matchedBy,
      blockIndex: index,
      blockCount: blocks.length,
      botText,
      readyAnnounced,
      rejected: botText ? botText.length < 150 && looksRejected(botText) : isRejected(blocks[index]),
    };
  };

  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const userNode = blocks[i].querySelector(selectors.userText);
    if (matchesExpected(normalize(userNode?.innerText))) return describeBlock(i, 'text');
  }
  if (blocks.length > minBlockIndex) return describeBlock(blocks.length - 1, 'position');

  const pageSessionNotice = findSessionNotice(null);
  return {
    sessionExpired: Boolean(pageSessionNotice),
    sessionNotice: pageSessionNotice,
    matched: false,
    matchedBy: null,
    blockIndex: -1,
    blockCount: blocks.length,
    botText: '',
    readyAnnounced,
    rejected: isRejected(null),
  };
}

/** Browser-side: innerText of each turn. Must not close over module state. */
export function readConversation(selectors) {
  const chatBox = document.querySelector(selectors.chatBox);
  const blocks = [...(chatBox ?? document).querySelectorAll(selectors.conversationBlocks)];
  return blocks.map((block) => ({
    userText: block.querySelector(selectors.userText)?.innerText?.trim() ?? '',
    botText: block.querySelector(selectors.botReply)?.innerText?.trim() ?? '',
  }));
}
