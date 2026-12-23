import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { SELECTORS } from './selectors.js';
import { UsageLimitError, SessionExpiredError, isLimitText, isSessionExpiredText } from './usageLimit.js';
import {
  READY_ANNOUNCEMENT_TEXT,
  MIN_TRUNCATED_PREFIX_LENGTH,
  TOO_LONG_PATTERN_SOURCE,
  SESSION_NOTICE_PATTERN_SOURCE,
  READY_STABLE_MS,
  FALLBACK_STABLE_MS,
  COMPLETION_POLL_MS,
  isCaptchaUrl,
  isLoginUrl,
  captureCompletionSnapshot,
  readConversation,
  completionSignal,
} from './completion.js';

const require = createRequire(import.meta.url);
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

export const DEFAULT_AIMODE_URL = 'https://www.google.com/aimode';
export const DEFAULT_PROFILE_DIR = path.join(PROJECT_ROOT, 'data', 'browser', 'google');
export const INSTALL_ACTION = 'npm install playwright && npx playwright install chrome';
export const CAPTCHA_ACTION = 'Run with headless: false, solve the CAPTCHA in the Chrome window, then retry.';
export const SESSION_ACTION = 'Sign in to Google in the persistent profile at data/browser/google/ (headless: false).';
export const LIMIT_ACTION = 'Wait until the announced reset time, then retry.';

const PAGE_LOAD_TIMEOUT_MS = 50000;
const UI_WAIT_TIMEOUT_MS = 30000;
const CAPTCHA_MESSAGE = 'Google is asking for a CAPTCHA. Run with headless: false, solve it in the browser window, then retry.';

/**
 * Browser transport for Google AI Mode.
 *
 * Transport interface (replaceable):
 *   ask({ prompt, config, signal, userDataDir }) -> { text }
 *
 * `GoogleAdapter` injects `ask` in tests. An extension-driven Google transport can
 * supply the same function later without changing the adapter contract. This client
 * sends `prompt` as a single page message; the gateway already chunks long prompts.
 */

export class GoogleAiError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'GoogleAiError';
    this.code = code;
    this.action = extra.action;
    this.retryAfterSec = extra.retryAfterSec;
  }
}

export class CompletionTimeoutError extends Error {
  constructor(timeoutMs) {
    super(`AI Mode response did not complete within ${timeoutMs}ms`);
    this.name = 'CompletionTimeoutError';
    this.code = 'timeout';
  }
}

export function isPlaywrightInstalled() {
  try {
    require.resolve('playwright');
    return true;
  } catch {
    return false;
  }
}

export async function importPlaywright() {
  try {
    return await import('playwright');
  } catch {
    throw new GoogleAiError('provider_unavailable', 'Playwright is not installed.', { action: INSTALL_ACTION });
  }
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  const error = signal.reason instanceof Error ? signal.reason : new Error('Aborted');
  if (!error.name || error.name === 'Error') error.name = 'AbortError';
  throw error;
}

function abortableSleep(ms, signal) {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      const error = signal.reason instanceof Error ? signal.reason : new Error('Aborted');
      if (!error.name || error.name === 'Error') error.name = 'AbortError';
      reject(error);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

let context = null;
let contextKey = null;
let starting = null;

export function defaultProfileDir() {
  return DEFAULT_PROFILE_DIR;
}

export async function disposeBrowser() {
  if (starting) {
    try { await starting; } catch { /* launch failed */ }
  }
  if (context) {
    await context.close().catch(() => {});
    context = null;
    contextKey = null;
  }
}

async function ensureContext(playwright, config, userDataDir) {
  const dir = userDataDir || defaultProfileDir();
  const headless = config.headless ?? false;
  const channel = config.browserChannel || 'chrome';
  const locale = config.locale || 'en-US';
  const timezoneId = config.timezone || 'UTC';
  const key = JSON.stringify({ dir, headless, channel, locale, timezoneId });
  const contextAlive = (candidate) => {
    try {
      return Boolean(candidate) && candidate.browser()?.isConnected() !== false && !candidate.pages().every((page) => page.isClosed());
    } catch {
      return false;
    }
  };
  if (contextAlive(context) && contextKey === key) return context;
  if (context && !contextAlive(context)) {
    await context.close().catch(() => {});
    context = null;
    contextKey = null;
  }
  if (starting) {
    await starting;
    if (contextAlive(context) && contextKey === key) return context;
  }

  const start = (async () => {
    if (context) {
      await context.close().catch(() => {});
      context = null;
      contextKey = null;
    }
    await fs.mkdir(dir, { recursive: true });
    const next = await playwright.chromium.launchPersistentContext(dir, {
      headless,
      channel,
      locale,
      timezoneId,
      viewport: { width: 1440, height: 1000 },
      ignoreDefaultArgs: ['--enable-automation'],
      args: ['--disable-blink-features=AutomationControlled', '--disable-dev-shm-usage'],
    });
    next.setDefaultTimeout(10000);
    context = next;
    contextKey = key;
    return next;
  })();

  starting = start;
  try {
    return await start;
  } finally {
    if (starting === start) starting = null;
  }
}

export async function deleteNidCookies(context) {
  if (!context?.cookies || !context.clearCookies) return 0;
  const found = (await context.cookies()).filter((cookie) => cookie.name === 'NID');
  if (!found.length) return 0;
  try {
    await context.clearCookies({ name: 'NID' });
  } catch {
    for (const cookie of found) {
      await context.clearCookies({ name: 'NID', domain: cookie.domain, path: cookie.path }).catch(() => {});
    }
  }
  return found.length;
}

function checkPageUrl(page) {
  const url = page.url();
  if (isCaptchaUrl(url)) throw new GoogleAiError('captcha_required', CAPTCHA_MESSAGE, { action: CAPTCHA_ACTION });
  if (isLoginUrl(url)) throw new SessionExpiredError('Redirected to Google sign-in');
}

async function acceptCookiesIfPresent(page) {
  const button = page.locator(SELECTORS.acceptCookiesButton).first();
  try {
    await button.waitFor({ state: 'visible', timeout: 5000 });
    await button.click();
  } catch {
    // Banner not shown.
  }
}

/** Types the message into the prompt box and clicks send. Returns how many blocks the page had before. */
async function submitMessage(page, message) {
  const textarea = page.locator(SELECTORS.promptTextarea).filter({ visible: true }).last();
  await textarea.waitFor({ state: 'visible', timeout: UI_WAIT_TIMEOUT_MS });
  await textarea.click();
  await textarea.fill(message);
  await page.evaluate((text) => {
    const box = [...document.querySelectorAll('textarea.ITIRGe')].find((el) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    });
    if (!box) throw new Error('Visible prompt textarea was not found');
    box.focus();
    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
    if (nativeSetter) nativeSetter.call(box, text);
    else box.value = text;
    box.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    const lastChar = text.slice(-1) || ' ';
    const keyCode = lastChar.toUpperCase().charCodeAt(0);
    box.dispatchEvent(new KeyboardEvent('keydown', {
      key: lastChar, code: `Key${lastChar.toUpperCase()}`, keyCode, which: keyCode, bubbles: true, cancelable: true,
    }));
    box.dispatchEvent(new KeyboardEvent('keyup', { key: lastChar, bubbles: true }));
  }, message);

  const sendButton = page.locator(SELECTORS.sendButton).filter({ visible: true }).last();
  await sendButton.waitFor({ state: 'visible', timeout: UI_WAIT_TIMEOUT_MS });
  const blocksBeforeSend = await page.locator(SELECTORS.conversationBlocks).count();
  await sendButton.click();
  return blocksBeforeSend;
}

function raiseFromSnapshot(snapshot) {
  if (snapshot.rejected) {
    throw new GoogleAiError('context_length_exceeded', 'Google AI Mode rejected the message as too long.');
  }
  if (snapshot.sessionExpired) throw new SessionExpiredError(snapshot.sessionNotice);
  if (snapshot.matched && isLimitText(snapshot.botText)) throw new UsageLimitError(snapshot.botText);
  if (snapshot.matched && isSessionExpiredText(snapshot.botText)) throw new SessionExpiredError(snapshot.botText);
}

async function waitForCompletion(page, expectedUserText, minBlockIndex, { signal, timeoutMs }) {
  const start = Date.now();
  let lastBotText = '';
  let lastChangeAt = start;
  let readyArmed = false;

  while (true) {
    throwIfAborted(signal);
    const now = Date.now();
    if (now - start >= timeoutMs) throw new CompletionTimeoutError(timeoutMs);
    checkPageUrl(page);

    const snapshot = await page.evaluate(captureCompletionSnapshot, {
      selectors: SELECTORS,
      expectedUserText,
      readyAnnouncementText: READY_ANNOUNCEMENT_TEXT,
      minBlockIndex,
      minPrefixLength: MIN_TRUNCATED_PREFIX_LENGTH,
      rejectionPattern: TOO_LONG_PATTERN_SOURCE,
      sessionNoticePattern: SESSION_NOTICE_PATTERN_SOURCE,
    });
    raiseFromSnapshot(snapshot);
    if (!snapshot.readyAnnounced) readyArmed = true;

    const isNewTurn = snapshot.matched && snapshot.blockIndex >= minBlockIndex;
    if (isNewTurn && snapshot.botText) {
      if (snapshot.botText !== lastBotText) {
        lastBotText = snapshot.botText;
        lastChangeAt = now;
      }
      const signalName = completionSignal({
        botText: snapshot.botText,
        readyAnnounced: snapshot.readyAnnounced,
        readyArmed,
        stableMs: now - lastChangeAt,
        readyStableMs: READY_STABLE_MS,
        fallbackStableMs: FALLBACK_STABLE_MS,
      });
      if (signalName) {
        return { complete: true, completionSignal: signalName, blockIndex: snapshot.blockIndex, botText: snapshot.botText };
      }
    }

    await abortableSleep(COMPLETION_POLL_MS, signal);
  }
}

/**
 * Launch (or reuse) the persistent Chromium profile, open a tab, send one prompt, wait for
 * Google's answer, then close the tab. Playwright is imported only here so `npm start` works
 * without it.
 */
export async function ask({ prompt, config = {}, signal, userDataDir } = {}) {
  throwIfAborted(signal);
  const playwright = await importPlaywright();
  const browser = await ensureContext(playwright, config, userDataDir);
  const timeoutMs = Number.isInteger(config.turnTimeoutMs) && config.turnTimeoutMs > 0 ? config.turnTimeoutMs : 90000;
  const aimodeUrl = config.aimodeUrl || DEFAULT_AIMODE_URL;
  let page;
  try {
    page = await browser.newPage();
    throwIfAborted(signal);
    await page.goto(aimodeUrl, { waitUntil: 'domcontentloaded', timeout: PAGE_LOAD_TIMEOUT_MS });
    checkPageUrl(page);
    if (config.deleteNidCookie) await deleteNidCookies(browser);
    await acceptCookiesIfPresent(page);
    throwIfAborted(signal);
    const blocksBefore = await submitMessage(page, prompt);
    await waitForCompletion(page, prompt, blocksBefore, { signal, timeoutMs });
    const conversation = await page.evaluate(readConversation, SELECTORS);
    const last = conversation.at(-1);
    const botText = last?.botText?.trim() ?? '';
    if (isLimitText(botText)) throw new UsageLimitError(botText);
    if (isSessionExpiredText(botText)) throw new SessionExpiredError(botText);
    if (!botText) throw new GoogleAiError('empty_answer', 'Google AI Mode returned an empty answer.');
    return { text: botText };
  } catch (error) {
    if (page && !page.isClosed()) {
      try { checkPageUrl(page); } catch (detected) { throw detected; }
    }
    if (error?.name === 'TimeoutError') throw new CompletionTimeoutError(timeoutMs);
    throw error;
  } finally {
    if (page && !page.isClosed()) await page.close().catch(() => {});
  }
}
