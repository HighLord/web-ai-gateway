import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { AiModeClient, configureEngine, setChromium } from './engine/aimodeClient.js';
import { engineEnv } from './settings.js';

const require = createRequire(import.meta.url);
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

export const DEFAULT_AIMODE_URL = 'https://www.google.com/aimode';
export const DEFAULT_PROFILE_DIR = path.join(PROJECT_ROOT, 'data', 'browser', 'google');
export const NID_STATE_FILE = path.join(PROJECT_ROOT, 'data', 'googleai-nid.json');
export const INSTALL_ACTION = 'npm install playwright && npx playwright install chrome';
export const CAPTCHA_ACTION = 'Run with headless: false, solve the CAPTCHA in the Chrome window, then retry.';
export const SESSION_ACTION = 'Sign in to Google in the persistent profile at data/browser/google/ (headless: false).';
export const LIMIT_ACTION = 'Wait until the announced reset time, then retry.';

/**
 * Browser transport for Google AI Mode, backed by ./engine (ported from the original wrapper).
 *
 *   ask({ prompt, config, signal, messages, tools, systemPrompt, memory, externalNotes, onProgress, onInterim }) -> { text }
 *
 * The engine does its own batching and queueing so that all batches of a request share one chat.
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

export function defaultProfileDir() {
  return DEFAULT_PROFILE_DIR;
}

let client = null;
let clientKey = null;
let starting = Promise.resolve();

export async function disposeBrowser() {
  await starting.catch(() => {});
  await client?.close();
  client = null;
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

async function ensureClient(config, env) {
  const options = {
    headless: env.HEADLESS === 'true',
    incognito: env.INCOGNITO === 'true',
    userDataDir: env.USER_DATA_DIR ? path.resolve(PROJECT_ROOT, env.USER_DATA_DIR) : DEFAULT_PROFILE_DIR,
    channel: env.BROWSER_CHANNEL,
    locale: env.BROWSER_LOCALE,
    timezoneId: env.BROWSER_TIMEZONE,
    userAgent: env.BROWSER_USER_AGENT || undefined,
  };
  const key = JSON.stringify(options);
  const limits = config.limits ?? {};
  const next = starting.catch(() => {}).then(async () => {
    const busy = client && client.limiter.activeCount > 0;
    if (client && clientKey !== key && !busy) {
      await client.close();
      client = null;
    }
    if (!client) {
      const { chromium } = await importPlaywright();
      setChromium(chromium);
      client = new AiModeClient({ ...options, nidStateFile: NID_STATE_FILE });
      clientKey = key;
    }
    if (!client.context) await client.init();
    // A kept chat is one tab, so its requests take turns.
    client.limiter.maxConcurrent = env.KEEP_CHAT_OPEN === 'true' ? 1 : (limits.maxConcurrent ?? 1);
    client.limiter.minIntervalMs = limits.minIntervalMs ?? 2000;
    client.limiter.maxQueueLength = limits.maxQueueLength ?? 20;
    return client;
  });
  starting = next;
  return next;
}

const ENGINE_CODES = {
  CaptchaRequiredError: ['captcha_required', CAPTCHA_ACTION],
  MessageTooLongError: ['context_length_exceeded'],
  CompletionTimeoutError: ['timeout'],
  GenerationFailedError: ['empty_answer'],
  NidExpiredError: ['session_expired', SESSION_ACTION],
  QueueFullError: ['queue_full'],
};

/** Messages sent on the current NID; 0 before the browser has started. */
export function liveNidCount() {
  return client?.messagesSinceNidReset ?? 0;
}

export function newChat() {
  client?.requestNewChat();
}

export async function ask({ prompt, config = {}, signal, messages = null, tools = [], systemPrompt = '', memory = '', externalNotes = null, onProgress = null, onInterim = null } = {}) {
  const env = engineEnv(config);
  configureEngine(env);
  try {
    const engine = await ensureClient(config, env);
    const reply = await engine.ask(prompt, { signal, conversationMessages: messages, tools, systemPrompt, memory, externalNotes, onProgress, onInterim });
    const text = reply?.botText?.trim() ?? '';
    if (!text) throw new GoogleAiError('empty_answer', 'Google AI Mode returned an empty answer.');
    return { text };
  } catch (error) {
    if (signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
    const known = ENGINE_CODES[error?.constructor?.name] ?? ENGINE_CODES[error?.name];
    if (known) throw new GoogleAiError(known[0], error.message, { action: known[1] });
    if (error?.name === 'TimeoutError') throw new GoogleAiError('timeout', error.message);
    throw error;
  }
}
