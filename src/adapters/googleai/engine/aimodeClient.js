let chromium;
let env = {};
export function setChromium(next) { chromium = next; }
import { readNidLimit, writeNidLimit } from './nidCount.js';
import { withSaved, roomBesideMemory } from '../../../pipeline/memory.js';
import { SELECTORS } from './selectors.js';
import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { RequestLimiter } from './requestLimiter.js';
import {
	planMessageParts,
	wrapPart,
	wrapSinglePrompt,
	buildUnsentHeader,
	pickRandomFramingVariant,
	INTERMEDIATE_FRAMING_COUNT,
	FINAL_FRAMING_COUNT,
	SINGLE_FRAMING_COUNT,
	UNSENT_HEADER_COUNT
} from './promptChunker.js';
const renderToolsBlock = () => 'The tool-call rules given earlier in this chat still apply.';
import { BatchJob, fillerForReply, renderNotes, stripHermesWrapper } from './batchSteering.js';
import { UsageLimitError, SessionExpiredError, isLimitText, isSessionExpiredText, configureLimits } from '../usageLimit.js';

export { UsageLimitError, SessionExpiredError };

let AIMODE_URL;

// Relative to the working directory, so it stays inside the project on any OS.
// Docker sets USER_DATA_DIR explicitly, and its WORKDIR is /app, so it is unaffected.
const DEFAULT_USER_DATA_DIR = path.resolve('data', 'sessions', 'google-profile');

// Google may shorten a long prompt in the turn header; only prefixes at least
// this long are accepted as a match for the sent message.
const MIN_TRUNCATED_PREFIX_LENGTH = 20;
// Headless browsers cannot be solved by hand, so refuse new requests for a while
// instead of hammering Google while a CAPTCHA is outstanding.
const CAPTCHA_COOLDOWN_MS = 60000;
const CAPTCHA_PATH_PREFIX = '/sorry/';
const CAPTCHA_MESSAGE =
	'Google is asking for a CAPTCHA. Run with HEADLESS=false, solve it in the browser window, then retry.';

// Google refuses AI Mode for the default headless user agent, which carries a
// HeadlessChrome token: after the cookie consent it shows "AI Mode is not
// currently available on your device or account" and never renders the prompt
// box. The same headless browser with the headed user agent gets the prompt
// box, so headless mode presents the headed form. Chrome's headed UA is
// reduced to the major version only, which is what this builds.
export function headedUserAgent(version, platform = process.platform, arch = process.arch) {
	const major = String(version ?? '').match(/^(\d+)\./)?.[1];
	if (!major) return undefined;
	const system = platform === 'win32'
		? `Windows NT 10.0; ${arch === 'arm64' ? 'ARM64' : 'Win64; x64'}`
		: platform === 'darwin'
			? 'Macintosh; Intel Mac OS X 10_15_7'
			: `X11; Linux ${arch === 'arm64' ? 'aarch64' : 'x86_64'}`;
	return `Mozilla/5.0 (${system}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

// A very long answer (hundreds of lines of code) can take many minutes to type out, so
// the wait is not a fixed total. It fails when nothing on the page changes for
// COMPLETION_IDLE_TIMEOUT_MS (restarted by every new piece of text), or at the absolute
// ceiling COMPLETION_TIMEOUT_MS as a last resort against a page that never settles.
let COMPLETION_TIMEOUT_MS;
let COMPLETION_IDLE_TIMEOUT_MS;
// Google can pause for several seconds in the middle of a long code block. Once the
// answer is at least LONG_ANSWER_CHARS long, the "text stopped changing" waits below
// are multiplied by LONG_ANSWER_STABLE_FACTOR so a pause is not taken for the end.
let LONG_ANSWER_CHARS;
let LONG_ANSWER_STABLE_FACTOR;
const COMPLETION_POLL_INTERVAL_MS = 300;
// Opening a chat: how long the AI Mode page may take to load and show its prompt box.
// Generous because a slow network is the usual reason this fails. Override with PAGE_LOAD_TIMEOUT_MS.
let PAGE_LOAD_TIMEOUT_MS;
// Sending a message: how long to wait for the prompt box and the send button to be usable.
let UI_WAIT_TIMEOUT_MS;
// Text must stop changing this long once Google announces the answer is ready.
// Google can announce "ready" before trailing content (code blocks, lists) has
// rendered, so this is deliberately generous. Override with READY_STABLE_MS.
let READY_SIGNAL_STABLE_MS;
// Without a trusted ready announcement, the text must stay unchanged this long.
// Long prompts can be sent as several wrapped messages in one chat. Off unless
// CHUNK_THRESHOLD_CHARS is set (prompts longer than that are split).
let CHUNK_THRESHOLD_CHARS;
let CHUNK_SIZE_WORDS;
// Minimum time between the start of one chunk and the start of the next.
let CHUNK_INTERVAL_MS;
let CHUNK_END_KEYWORD;

// Google answers an over-long message with a notice that is not in the reply
// element, so without this the wait would run until the completion timeout. The text
// is locale dependent: set TOO_LONG_PATTERN (a regex source) if yours differs.
let TOO_LONG_PATTERN;
let TOO_LONG_ACTION;
// Optional extra cap on the characters in one chunk; 0 (default) = only CHUNK_SIZE_WORDS applies.
let CHUNK_MAX_CHARS;

// How long the "New thread" button may take to appear and clear the conversation.
let NEW_THREAD_BUTTON_TIMEOUT_MS;

let FALLBACK_STABLE_MS;
// How many times a request is retried in a fresh tab after Google says the session timed out.
let SESSION_EXPIRED_RETRIES;
// REFRESH_ON_SESSION_TIMEOUT=true (default): on "Your session timed out", reload the same tab and wait
// for the page to send the prompt again by itself instead of opening a new tab and resending.
const isRefreshOnSessionTimeout = () => String(env.REFRESH_ON_SESSION_TIMEOUT ?? 'true').trim().toLowerCase() !== 'false';
// Matches Google's "Your session timed out. Refreshing the page should fix that." notice when it is
// the last thing in the turn or on the page (it is not always inside the reply element). The text
// before it is not checked, so a prompt that merely quotes the notice does not trigger it.
let SESSION_NOTICE_PATTERN;
// How many times one send may be recovered by refreshing the tab.
let SESSION_REFRESH_ATTEMPTS;
// After a refresh, how long to wait for the page to send the prompt by itself before sending it again.
let SESSION_AUTOSEND_WAIT_MS;
// When Google shows its usage-limit notice, closing the whole browser and starting it
// again normally clears it. This is how many times one request may do that before the
// pause is kept. 0 turns it off.
let LIMIT_BROWSER_RESETS;
// By default a limit notice never blocks later requests: each one is sent to Google, which
// is the only one that knows whether the limit is still on, and a normal answer clears the
// flag. Set LIMIT_BLOCK_REQUESTS=true to refuse requests until the announced reset time.
let LIMIT_BLOCK_REQUESTS;
// A CAPTCHA in a visible browser is waited for this long, then the interrupted message
// is sent again in the same tab. After CAPTCHA_RESEND_ATTEMPTS the request gives up.
let CAPTCHA_SOLVE_TIMEOUT_MS;
let CAPTCHA_RESEND_ATTEMPTS;
const CAPTCHA_POLL_INTERVAL_MS = 1000;
// A request cut short because another request restarted the browser is retried this often.
const INTERRUPTED_RETRIES = 1;
// Set DEBUG_ANSWER=true to log how much of each answer is dropped by cleanup.
let DEBUG_ANSWER;
// KEEP_BROWSER_ON_LIMIT=true (default): when Google shows the usage-limit notice, do not restart
// the browser and do not close the tab that hit it.
const isKeepOnLimit = () => String(env.KEEP_BROWSER_ON_LIMIT ?? 'true').trim().toLowerCase() !== 'false';
const isNidDeletionEnabled = () => String(env.DELETE_NID_COOKIE ?? '').trim().toLowerCase() === 'true';
// NEW_THREAD_IN_SAME_TAB=true: instead of opening a new tab for every chat, a finished tab is kept
// and its "New thread" button is clicked. Read on every use, so editing it needs no restart of the client.
const isNewThreadInSameTab = () => String(env.NEW_THREAD_IN_SAME_TAB ?? '').trim().toLowerCase() === 'true';
// DELETE_NID_COOKIE is the master switch. NID_DELETE_MODE picks what is counted:
//   batch: delete once every NID_RESET_EVERY_BATCHES batches, which can land in the middle of a chat.
//   chats: delete once every NID_RESET_EVERY_CHATS new chats, before the chat opens.
const NID_MODE_BATCH = 'batch';
const NID_MODE_CHATS = 'chats';
const DEFAULT_NID_RESET_EVERY = 5;
// Fresh tabs one request may use when the NID-deleted text keeps coming back.
const NID_RECOVERY_ATTEMPTS = 2;
// How much other text may surround the NID-deleted text before it counts as part of a real answer.
const NID_NOTICE_MARGIN_CHARS = 300;
const nidDeleteMode = () => (env.NID_DELETE_MODE === NID_MODE_CHATS ? NID_MODE_CHATS : NID_MODE_BATCH);
// Retries of a batch are not counted. Minimum 1.
const readNidInterval = (name) => {
	const parsed = Number.parseInt(env[name] ?? '', 10);
	return Number.isFinite(parsed) && parsed >= 1 ? parsed : DEFAULT_NID_RESET_EVERY;
};
// The text the user pasted in Settings, or '' when recovery does not apply.
// An interval of 0 means "auto": count the messages sent until the session times out, then delete
// one message earlier than that from then on.
const isNidAuto = () => isNidDeletionEnabled()
	&& String(env[nidDeleteMode() === NID_MODE_CHATS ? 'NID_RESET_EVERY_CHATS' : 'NID_RESET_EVERY_BATCHES']).trim() === '0';
// A timeout sooner than this says nothing about a message limit (for example a tab left idle).
const MIN_LEARNED_NID_COUNT = 2;
const nidExpiredNotice = () =>
	isNidDeletionEnabled() && nidDeleteMode() === NID_MODE_BATCH ? String(env.NID_DELETED_TEXT ?? '').trim() : '';

// Matches Google's "Something went wrong and an AI response wasn't generated." failure notice.
let GENERATION_ERROR_PATTERN;
// Matches Google's "It looks like there's no response available for this search. Try asking something else." notice.
let NO_RESPONSE_PATTERN;
// Both notices mean Google produced no answer, so they share one detection and retry path.
let FAILED_GENERATION_PATTERN;
// How many times a failed NON-final batch is resent in the same chat with a different random framing.
// When they are used up, sending simply continues with the next batch.
let GENERATION_ERROR_RETRIES;
// The final batch (or an unchunked prompt, or a steering message) carries the real question, so it is
// resent with different framings this many times before the failure is reported to the caller.
let GENERATION_ERROR_FINAL_RETRIES;
// How long an interrupted mid-batch chat tab is kept open waiting for a steering request.
let STEER_HANDOFF_TTL_MS;
// Steering protocol. A steering request never aborts the chunk that is in flight: it asks the
// running request to pause, and the pause happens as soon as that chunk has been acknowledged.
// Only if the chunk takes longer than this is it cancelled (last resort).
let STEER_PAUSE_MAX_MS;
// STEER_ENABLED=false turns steering off: every request then simply waits in line.
let KEEP_CHAT_LAST_BATCHES;
let KEEP_CHAT_SEND;
let KEEP_CHAT_UNSENT_RETRIES;
const isKeepChatOpen = () => String(env.KEEP_CHAT_OPEN ?? '') === 'true';
// When Keep one chat open is enabled, every chat and retry stays in one tab even if NEW_THREAD_IN_SAME_TAB is off.
const isSingleTabMode = () => isNewThreadInSameTab() || isKeepChatOpen();
const isSteeringEnabled = () => String(env.STEER_ENABLED ?? 'true').trim().toLowerCase() !== 'false';
// What the client of a paused request receives. It is a normal, successful reply (not a 499),
// because the newer steering request carries the real answer.
const SUPERSEDED_REPLY_TEXT = 'This request was superseded by a newer message in the same conversation.';

function readMsEnv(name, fallback) {
	const parsed = Number.parseInt(env[name] ?? '', 10);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}
// Announced through an off-screen aria-live region; locale-dependent, so it is
// only an accelerator and never the sole completion signal.
const READY_ANNOUNCEMENT_TEXT = 'ai mode response is ready';

export class CaptchaRequiredError extends Error {
	constructor() {
		super(CAPTCHA_MESSAGE);
		this.name = 'CaptchaRequiredError';
	}
}

export class ChatLostError extends Error {
	constructor(turns, expected) {
		super(`The chat shows ${Math.max(0, turns)} turn(s) where ${expected} were expected.`);
		this.name = 'ChatLostError';
	}
}

export class MessageTooLongError extends Error {
	constructor() {
		super('Google AI Mode rejected the message as too long.');
		this.name = 'MessageTooLongError';
	}
}

export class CompletionTimeoutError extends Error {
	constructor(timeoutMs, reason = '') {
		super(`AI Mode response did not complete within ${timeoutMs}ms${reason}`);
		this.name = 'CompletionTimeoutError';
	}
}

export class NidExpiredError extends Error {
	constructor() {
		super('Google AI Mode showed the NID-deleted text.');
		this.name = 'NidExpiredError';
	}
}

export class GenerationFailedError extends Error {
	constructor(notice = "Something went wrong and an AI response wasn't generated.") {
		const cleaned = String(notice ?? '').replace(/\s+/g, ' ').trim();
		super(cleaned || "Something went wrong and an AI response wasn't generated.");
		this.name = 'GenerationFailedError';
		this.notice = this.message;
	}
}

export class RequestAbortedError extends Error {
	constructor(message = 'Request was aborted or superseded by a steering message.') {
		super(message);
		this.name = 'RequestAbortedError';
	}
}

let generationErrorRegex;

export function isGenerationErrorText(text) {
	const value = String(text ?? '').replace(/\u2019/g, "'").replace(/\s+/g, ' ').trim();
	return value.length > 0 && value.length < 300 && generationErrorRegex.test(value);
}

function abortableSleep(ms, signal) {
	if (!signal) {
		return new Promise((resolve) => setTimeout(resolve, ms));
	}

	if (signal.aborted) {
		return Promise.reject(new RequestAbortedError());
	}

	return new Promise((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer);
			reject(new RequestAbortedError());
		};

		const timer = setTimeout(() => {
			signal.removeEventListener('abort', onAbort);
			resolve();
		}, ms);

		signal.addEventListener('abort', onAbort, { once: true });
	});
}

function extractMessageText(content) {
	if (typeof content === 'string') {
		return content.trim();
	}

	if (Array.isArray(content)) {
		return content
			.filter((part) => part?.type === 'text' && typeof part.text === 'string')
			.map((part) => part.text)
			.join('\n')
			.trim();
	}

	return '';
}

/**
 * Extracts the new user steering message when a new API request arrives to redirect
 * an active or recently-interrupted mid-batch conversation. Returns null if the new
 * request does not look like a steering/redirect of the previous conversation.
 */
export function findSteeringDelta(prevMessages, nextMessages) {
	if (!Array.isArray(prevMessages) || !Array.isArray(nextMessages) || nextMessages.length === 0) {
		return null;
	}

	const lastNext = nextMessages.at(-1);

	if (lastNext?.role !== 'user') {
		return null;
	}

	const lastNextText = extractMessageText(lastNext.content);

	if (!lastNextText) {
		return null;
	}

	// Find common prefix length by role + text.
	let prefix = 0;
	const minLen = Math.min(prevMessages.length, nextMessages.length);

	while (prefix < minLen) {
		const a = prevMessages[prefix];
		const b = nextMessages[prefix];

		if (a?.role !== b?.role || extractMessageText(a?.content) !== extractMessageText(b?.content)) {
			break;
		}

		prefix += 1;
	}

	// Standard steering: same conversation prefix with one or more new trailing messages.
	if (prefix >= 1 && nextMessages.length > prefix) {
		const trailingUsers = nextMessages
			.slice(prefix)
			.filter((msg) => msg?.role === 'user')
			.map((msg) => extractMessageText(msg.content))
			.filter(Boolean);

		return trailingUsers.length > 0 ? trailingUsers.join('\n\n') : lastNextText;
	}

	// Fallback if earlier history was compacted/edited: same first message (e.g. system prompt)
	// or multi-turn conversation ending with a different user message.
	const prevLastUser = [...prevMessages].reverse().find((msg) => msg?.role === 'user');
	const prevLastUserText = extractMessageText(prevLastUser?.content);

	if (lastNextText !== prevLastUserText && nextMessages.length > 1) {
		return lastNextText;
	}

	return null;
}

function normalizeForCompare(text) {
	return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function toolSignature(tools) {
	if (!Array.isArray(tools)) {
		return '';
	}

	return tools
		.map((tool) => tool?.name ?? tool?.function?.name ?? '')
		.filter(Boolean)
		.sort()
		.join(',');
}

/**
 * Strict steering: nextMessages must be prevMessages unchanged, followed by at least one new
 * message, the last of them from the user. Returns the new user text, or null when the two
 * requests are not the same conversation (a sub-agent, a side call, a retry, a compacted history).
 */
export function findStrictSteeringDelta(prevMessages, nextMessages) {
	if (!Array.isArray(prevMessages) || !Array.isArray(nextMessages)) {
		return null;
	}

	if (prevMessages.length === 0 || nextMessages.length <= prevMessages.length) {
		return null;
	}

	for (let index = 0; index < prevMessages.length; index += 1) {
		const previous = prevMessages[index];
		const next = nextMessages[index];

		if (
			previous?.role !== next?.role ||
			normalizeForCompare(extractMessageText(previous?.content)) !==
				normalizeForCompare(extractMessageText(next?.content))
		) {
			return null;
		}
	}

	const trailing = nextMessages.slice(prevMessages.length);

	if (trailing.at(-1)?.role !== 'user') {
		return null;
	}

	const userTexts = trailing
		.filter((message) => message?.role === 'user')
		.map((message) => extractMessageText(message.content))
		.filter(Boolean);

	return userTexts.length > 0 ? userTexts.join('\n\n') : null;
}

/**
 * The request protocol. An incoming request may pause the running chunked request only when it is
 * a strict continuation of that same conversation (same saved system prompt, same tools, same
 * history plus a new user message). Everything else waits in line and never touches the running one.
 * Returns { steer, reason } so the terminal always says why a request was or was not treated as steering.
 */
export function classifySteeringRequest(active, { messages = null, systemPrompt = '', tools = [] } = {}) {
	if (!active) {
		return { steer: false, reason: 'no request is running' };
	}

	if (active.steered) {
		return { steer: false, reason: 'the running request is already a steering reply' };
	}

	if (!(active.totalCount > 1)) {
		return { steer: false, reason: 'the running request is not chunked' };
	}

	if ((systemPrompt || '') !== (active.systemPrompt || '')) {
		return { steer: false, reason: 'different saved system prompt' };
	}

	if (toolSignature(tools) !== toolSignature(active.tools)) {
		return { steer: false, reason: 'different tool set (side call or sub-agent)' };
	}

	if (!findStrictSteeringDelta(active.messages, messages)) {
		return { steer: false, reason: 'not a strict continuation of the running conversation' };
	}

	return { steer: true, reason: 'same conversation plus a new user message' };
}

function nowIso() {
	return new Date().toISOString();
}

function shortText(text, maxLength = 160) {
	if (!text) return '';

	const normalized = String(text).replace(/\s+/g, ' ').trim();

	if (normalized.length <= maxLength) {
		return normalized;
	}

	return `${normalized.slice(0, maxLength)}...`;
}

/**
 * Runs inside the browser page. Must stay self-contained: no references to
 * module-level variables, because Playwright serializes it.
 */
// Runs inside the page (Playwright serialises it), so it may only use page globals and its
// own argument. Exported so the text extraction can be tested against a DOM.
export function captureConversation(selectors) {
	// Turns the reply element into text laid out the way Google shows it: paragraphs and
	// lines on their own lines, bullets as "* ", headings, tables, bold and fenced code.
	// innerText cannot be used on a detached clone (it falls back to textContent and loses
	// every line break), so the live element is walked and the removable blocks are skipped.
	// Text inside a node is kept verbatim, so tool-call JSON and code keep their layout.
	const extractReplyText = (root, removableSelectors) => {
		const SKIPPED_TAGS = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT', 'SVG']);
		const INLINE_DISPLAYS = new Set([
			'inline', 'inline-block', 'inline-flex', 'inline-grid', 'inline-table', 'contents', 'ruby', 'ruby-text', 'ruby-base'
		]);

		let buf = '';
		let pending = 0;
		let fenceDepth = 0;
		const lists = [];

		const requestBreak = (count) => {
			pending = Math.max(pending, count);
		};

		// Writes the line breaks owed between two blocks: trailing spaces go, and the gap is
		// exactly `pending` newlines however many blocks ended at the same place.
		const flushBreaks = () => {
			if (pending > 0 && buf) {
				buf = buf.replace(/\s+$/, '') + '\n'.repeat(pending);
			}

			pending = 0;
		};

		const emitText = (raw) => {
			let text = raw.replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ');

			if (fenceDepth === 0) {
				if (!text.trim()) {
					text = ' ';
				}

				if (pending > 0 || buf === '' || /\s$/.test(buf)) {
					text = text.replace(/^\s+/, '');
				}
			}

			if (!text) {
				return;
			}

			flushBreaks();
			buf += text;
		};

		const wrapInline = (render, walkChildren) => {
			flushBreaks();

			const before = buf;

			walkChildren();

			if (!buf.startsWith(before)) {
				return;
			}

			const inner = buf.slice(before.length);
			const core = inner.trim();

			if (!core) {
				return;
			}

			buf = before + inner.match(/^\s*/)[0] + render(core) + inner.match(/\s*$/)[0];
		};

		const cellText = (cell) => {
			const savedBuf = buf;
			const savedPending = pending;

			buf = '';
			pending = 0;
			cell.childNodes.forEach(walk);

			const text = buf.replace(/\s*\n\s*/g, ' ').trim().replace(/\|/g, '\\|');

			buf = savedBuf;
			pending = savedPending;

			return text;
		};

		const walk = (node) => {
			if (node.nodeType === 3) {
				emitText(node.nodeValue ?? '');
				return;
			}

			if (node.nodeType !== 1) {
				return;
			}

			const el = node;

			if (el !== root && removableSelectors.some((selector) => el.matches(selector))) {
				return;
			}

			const tag = el.tagName.toUpperCase();

			if (SKIPPED_TAGS.has(tag)) {
				return;
			}

			const style = getComputedStyle(el);

			if (style.display === 'none') {
				return;
			}

			const walkChildren = () => el.childNodes.forEach(walk);
			const gap = lists.length > 0 ? 1 : 2;

			if (tag === 'BR') {
				if (buf) {
					flushBreaks();
					buf += '\n';
				}

				return;
			}

			if (tag === 'HR') {
				requestBreak(2);
				flushBreaks();
				buf += '---';
				requestBreak(2);
				return;
			}

			const headingLevel = /^H([1-6])$/.exec(tag)?.[1]
				?? (el.getAttribute('role') === 'heading' ? Math.min(6, Number(el.getAttribute('aria-level')) || 3) : null);

			if (headingLevel && fenceDepth === 0) {
				requestBreak(2);
				flushBreaks();
				buf += `${'#'.repeat(Number(headingLevel))} `;
				walkChildren();
				requestBreak(2);
				return;
			}

			const isCodeBlock = tag === 'PRE'
				|| (tag === 'CODE' && !INLINE_DISPLAYS.has(style.display) && (el.textContent ?? '').includes('\n'));

			if (isCodeBlock && fenceDepth === 0) {
				const language = /language-([\w+#.-]+)/.exec(`${el.className} ${el.querySelector('code')?.className ?? ''}`)?.[1] ?? '';

				requestBreak(2);
				flushBreaks();
				buf += `\`\`\`${language}\n`;
				fenceDepth += 1;
				walkChildren();
				fenceDepth -= 1;
				buf = `${buf.replace(/\s+$/, '')}\n\`\`\``;
				requestBreak(2);
				return;
			}

			if (tag === 'UL' || tag === 'OL') {
				requestBreak(gap);
				lists.push({ ordered: tag === 'OL', next: Number(el.getAttribute('start')) || 1 });
				walkChildren();
				lists.pop();
				requestBreak(lists.length > 0 ? 1 : 2);
				return;
			}

			if (tag === 'LI' || style.display === 'list-item') {
				const list = lists.at(-1);
				const marker = list?.ordered ? `${list.next++}. ` : '* ';

				requestBreak(1);
				flushBreaks();
				buf += `${'  '.repeat(Math.max(0, lists.length - 1))}${marker}`;
				walkChildren();
				requestBreak(1);
				return;
			}

			if (tag === 'BLOCKQUOTE' && fenceDepth === 0) {
				requestBreak(gap);
				flushBreaks();

				const before = buf;

				walkChildren();

				if (buf.startsWith(before)) {
					buf = before + buf.slice(before.length).split('\n').map((line) => `> ${line}`).join('\n');
				}

				requestBreak(gap);
				return;
			}

			if (tag === 'TABLE' && fenceDepth === 0) {
				const rows = [...el.querySelectorAll('tr')].map((row) =>
					[...row.children]
						.filter((cell) => /^(TD|TH)$/.test(cell.tagName.toUpperCase()))
						.map(cellText)
				).filter((cells) => cells.length > 0);

				requestBreak(2);
				flushBreaks();

				if (rows.length > 1) {
					rows.splice(1, 0, rows[0].map(() => '---'));
				}

				buf += rows.map((cells) => `| ${cells.join(' | ')} |`).join('\n');
				requestBreak(2);
				return;
			}

			if (fenceDepth === 0 && (tag === 'STRONG' || tag === 'B')) {
				wrapInline((text) => `**${text}**`, walkChildren);
				return;
			}

			if (fenceDepth === 0 && tag === 'CODE') {
				wrapInline((text) => `\`${text}\``, walkChildren);
				return;
			}

			const isBlock = tag === 'P' || !INLINE_DISPLAYS.has(style.display);

			if (!isBlock) {
				walkChildren();
				return;
			}

			requestBreak(tag === 'P' ? gap : 1);
			walkChildren();
			requestBreak(tag === 'P' ? gap : 1);
		};

		walk(root);

		return buf.trim();
	};

	const chatBox = document.querySelector(selectors.chatBox);

	// Fall back to the whole document so a stale chatBox selector
	// cannot silently hide an answer that is on the page.
	const blocks = [
		...(chatBox ?? document).querySelectorAll(selectors.conversationBlocks)
	];

	const conversation = blocks.map((block, index) => {
		const userNode = block.querySelector(selectors.userText);
		const replyNode = block.querySelector(selectors.botReply);

		const userText = userNode?.innerText?.trim() ?? '';

		let botText = '';
		const rawLength = replyNode?.innerText?.trim().length ?? 0;

		if (replyNode) {
			botText = extractReplyText(replyNode, selectors.removableBlocks);
		}

		const ignoredLinkHrefs = selectors.ignoredLinkHrefs ?? [];

		const links = replyNode
			? [
				...new Map(
					[...replyNode.querySelectorAll('a[href]')]
						.map((a) => ({
							text: a.innerText?.trim() ?? '',
							href: a.href
						}))
						.filter((link) => {
							return !ignoredLinkHrefs.some((ignoredHref) => {
								return link.href === ignoredHref || link.href.startsWith(ignoredHref);
							});
						})
						.map((link) => [link.href, link])
				).values()
			].sort((a, b) => {
				const hrefCompare = a.href.localeCompare(b.href);

				if (hrefCompare !== 0) {
					return hrefCompare;
				}

				return a.text.localeCompare(b.text);
			})
			: [];

		// Diagnostics only: text that sits in this turn but outside the reply
		// node (a code block rendered in a sibling container would show up here).
		let outsideReply = [];

		if (selectors.__debug) {
			const found = [];

			const walk = (element) => {
				for (const child of element.children) {
					if (child === replyNode) {
						continue;
					}

					if (replyNode && child.contains(replyNode)) {
						walk(child);
						continue;
					}

					const text = child.innerText?.trim() ?? '';

					if (text) {
						found.push({
							node: `${child.tagName.toLowerCase()}.${String(child.className).trim().replace(/\s+/g, '.')}`,
							length: text.length,
							preview: text.slice(0, 80)
						});
					}
				}
			};

			walk(block);
			outsideReply = found.slice(0, 15);
		}

		return {
			index,
			userText,
			botText,
			links,
			// Diagnostics only.
			rawLength,
			blockLength: block.innerText?.trim().length ?? 0,
			outsideReply
		};
	});

	return {
		foundChatBox: Boolean(chatBox),
		blocksCount: blocks.length,
		conversation
	};
}

function captureCompletionSnapshot({
	selectors,
	expectedUserText,
	readyAnnouncementText,
	minBlockIndex,
	minPrefixLength,
	rejectionPattern,
	sessionNoticePattern = '',
	generationErrorPattern = ''
}) {
	const normalize = (value) =>
		String(value ?? '')
			.replace(/\s+/g, ' ')
			.trim();

	const expected = normalize(expectedUserText);

	// Exact match, or a long-enough prefix of the prompt (optionally ending in an
	// ellipsis) in case Google shortens a long prompt in the turn header.
	const matchesExpected = (shownText) => {
		if (shownText === expected) {
			return true;
		}

		const prefix = shownText.replace(/(\.{3}|\u2026)$/, '').trim();

		return prefix.length >= minPrefixLength && expected.startsWith(prefix);
	};

	const readyAnnounced = [...document.querySelectorAll(selectors.liveRegion)]
		.some((node) => normalize(node.textContent).toLowerCase().includes(readyAnnouncementText));

	const blocks = [...document.querySelectorAll(selectors.conversationBlocks)];

	// Google's "message is too long" notice sits at the very end of the turn (or
	// the page). Only the tail is checked, and only when it ends with the phrase,
	// so a prompt that merely mentions it is not mistaken for a rejection.
	let rejectionRegex = null;

	try {
		rejectionRegex = new RegExp(`(?:${rejectionPattern})[\\s.!?]*$`, 'i');
	} catch {
		rejectionRegex = null;
	}

	const looksRejected = (text) => rejectionRegex !== null && rejectionRegex.test(text);
	const tailOf = (value) => normalize(value).slice(-400);
	const isRejected = (block) =>
		looksRejected(tailOf(block?.innerText)) || looksRejected(tailOf(document.body?.innerText));

	// "Your session timed out. Refreshing the page should fix that. Refresh page" is shown at the end
	// of the turn / page, often outside the reply element, so the tail of both is checked.
	let sessionRegex = null;

	try {
		sessionRegex = sessionNoticePattern ? new RegExp(`(?:${sessionNoticePattern}).{0,160}$`, 'i') : null;
	} catch {
		sessionRegex = null;
	}

	const sessionTailOf = (value) => normalize(value).slice(-220);
	const findSessionNotice = (block) => {
		if (!sessionRegex) {
			return '';
		}

		for (const text of [sessionTailOf(block?.innerText), sessionTailOf(document.body?.innerText)]) {
			if (sessionRegex.test(text)) {
				return text;
			}
		}

		return '';
	};

	let generationErrorRegex = null;

	try {
		generationErrorRegex = generationErrorPattern ? new RegExp(generationErrorPattern, 'i') : null;
	} catch {
		generationErrorRegex = null;
	}

	// Google puts a disclaimer after the notice, and may render it outside the reply element. So the
	// short text that follows this turn's own message is checked, never the message or older turns.
	const findGenerationError = (block, botText) => {
		if (!generationErrorRegex || botText.length >= 300) {
			return '';
		}

		const shown = normalize(block?.querySelector(selectors.userText)?.innerText);
		const after = (element) => {
			const whole = normalize(element?.innerText);
			const at = shown ? whole.lastIndexOf(shown) : -1;
			return at < 0 ? '' : whole.slice(at + shown.length);
		};

		return [botText, after(block), after(document.body)]
			.map((text) => text.replace(/\u2019/g, "'"))
			.find((text) => text && generationErrorRegex.test(text.slice(0, 400))) ?? '';
	};

	const describeBlock = (index, matchedBy) => {
		const replyNode = blocks[index].querySelector(selectors.botReply);
		const botText = normalize(replyNode?.innerText);
		const sessionNotice = findSessionNotice(blocks[index]);
		const generationError = findGenerationError(blocks[index], botText);

		return {
			sessionExpired: Boolean(sessionNotice),
			sessionNotice,
			generationError: Boolean(generationError),
			generationErrorText: generationError,
			matched: true,
			matchedBy,
			blockIndex: index,
			blockCount: blocks.length,
			botText,
			readyAnnounced,
			rejected: botText
				? botText.length < 150 && looksRejected(botText)
				: isRejected(blocks[index])
		};
	};

	// Search from the bottom, and only past the turns that were there before this send: messages can
	// all start alike (saved memory), so an earlier turn's shortened header could match this one.
	for (let i = blocks.length - 1; i >= minBlockIndex; i--) {
		const userNode = blocks[i].querySelector(selectors.userText);

		if (matchesExpected(normalize(userNode?.innerText))) {
			return describeBlock(i, 'text');
		}
	}

	// No header matched, but a block appeared after the send: that is our turn.
	if (blocks.length > minBlockIndex) {
		return describeBlock(blocks.length - 1, 'position');
	}

	const pageSessionNotice = findSessionNotice(null);
	const pageGenerationError = '';

	return {
		sessionExpired: Boolean(pageSessionNotice),
		sessionNotice: pageSessionNotice,
		generationError: Boolean(pageGenerationError),
		generationErrorText: pageGenerationError,
		matched: false,
		matchedBy: null,
		blockIndex: -1,
		blockCount: blocks.length,
		botText: '',
		readyAnnounced,
		rejected: isRejected(null)
	};
}

/**
 * Runs inside the page (Playwright serialises it), so it may only use page globals and its argument.
 * Looks for the NID-deleted text. The counts let the caller ignore copies that were on the page
 * before the send, and the message that was sent is never searched.
 */
export function readNidNotice({ selectors, notice, margin, minBlockIndex = 0 }) {
	const fold = (value) =>
		String(value ?? '')
			.replace(/[\u2018\u2019]/g, "'")
			.replace(/\s+/g, ' ')
			.trim()
			.toLowerCase();
	const needle = fold(notice);
	const count = (text) => text.split(needle).length - 1;
	const page = fold(document.body?.innerText);
	const blocks = [...document.querySelectorAll(selectors.conversationBlocks)];
	const outside = blocks.reduce((text, block) => text.replace(fold(block.innerText), ' '), page);
	const hasNewTurn = blocks.length > minBlockIndex;

	let inNewTurn = false;

	if (hasNewTurn) {
		const block = blocks.at(-1);
		// A long answer that merely quotes the text is not the notice.
		const isShortNotice = (text) => text.length <= needle.length + margin && text.includes(needle);
		const reply = fold(block.querySelector(selectors.botReply)?.innerText);
		const sent = fold(block.querySelector(selectors.userText)?.innerText);
		const whole = fold(block.innerText);
		const at = sent ? whole.lastIndexOf(sent) : -1;

		inNewTurn = isShortNotice(reply) || (at >= 0 && isShortNotice(whole.slice(at + sent.length)));
	}

	return { hasNewTurn, inNewTurn, pageCount: count(page), outsideCount: count(outside) };
}

export class AiModeClient {
	constructor(options = {}) {
		this.context = null;
		this.chats = new Map();

		this.headless = options.headless ?? true;
		this.userDataDir = options.userDataDir ?? DEFAULT_USER_DATA_DIR;
		// true = throwaway in-memory profile (no saved Google login); false = persistent profile.
		this.incognito = options.incognito ?? false;
		this.browser = null;

		this.locale = options.locale ?? 'it-IT';
		this.timezoneId = options.timezoneId ?? 'Europe/Rome';
		this.userAgent = options.userAgent;
		this.channel = options.channel;
		// Headed user agent derived for headless mode, cached across browser restarts.
		this.headlessUserAgent = null;
		// { chatId, lastPrompt }: the chat kept across requests when KEEP_CHAT_OPEN is on.
		this.kept = null;

		this.limiter = new RequestLimiter({
			maxConcurrent: options.maxConcurrentTabs ?? 1,
			minIntervalMs: options.minRequestIntervalMs ?? 0,
			maxQueueLength: options.maxQueueLength ?? 20
		});

		// Set while a CAPTCHA is outstanding: { page, detectedAt }.
		this.captchaState = null;

		// Set while Google's usage limit is active: the UsageLimitError that started it.
		this.limitState = null;

		// Counts browser launches, so a request can tell that its browser was replaced.
		this.generation = 0;
		// Set while the browser is being closed and started again.
		this.restartPromise = null;

		// NEW_THREAD_IN_SAME_TAB: finished tabs waiting to be reused.
		this.idleTabs = [];
		// Sent or opened since the NID cookie was last deleted (or since the browser started).
		this.batchesSinceNidReset = 0;
		this.chatsSinceNidReset = 0;
		// Every message entered in a chat (batches, follow-ups, resends) since the last delete.
		this.messagesSinceNidReset = 0;
		// Where the auto count is saved. Without a path it lasts only as long as this client.
		this.nidStateFile = options.nidStateFile ?? null;
		this.learnedNidCount = null;
		// Tabs loaded with a deleted NID. They are closed once a replacement tab exists.
		this.staleTabs = [];

		// Active mid-batch API session and parked handoff session for immediate user steering.
		this.activeSession = null;
		this.steerableSession = null;
		// Numbers every ask() call, so a paused chat is handed to the steering request it was paused for.
		this.requestSeq = 0;
		this.latestSteerId = 0;
	}

	// The user agent for the next context: the configured one when set, the
	// browser default when headed, and a derived headed one when headless.
	// Incognito passes its launched browser; persistent mode has no browser
	// yet, so the version comes from a short probe launch. Best effort: a
	// failed derivation logs and returns undefined instead of blocking init.
	async resolveUserAgent(launchOptions, browser = null) {
		if (this.userAgent) return this.userAgent;
		if (!this.headless) return undefined;
		if (this.headlessUserAgent) return this.headlessUserAgent;

		try {
			let version;
			if (browser) {
				version = browser.version();
			} else {
				const probe = await chromium.launch(launchOptions);
				try {
					version = probe.version();
				} finally {
					await probe.close().catch(() => {});
				}
			}
			this.headlessUserAgent = headedUserAgent(version);
		} catch (error) {
			console.error(`[${nowIso()}] [INIT] Could not derive a headed user agent for headless mode: ${error.message}`);
			return undefined;
		}

		if (this.headlessUserAgent) {
			console.log(`[${nowIso()}] [INIT] Headless user agent: ${this.headlessUserAgent}`);
		}
		return this.headlessUserAgent;
	}

	async init() {
		try {
			if (!this.incognito) {
				await fs.mkdir(this.userDataDir, { recursive: true });
			}

			const contextOptions = {
				...(this.channel ? { channel: this.channel } : {}),
				headless: this.headless,
				// A visible window keeps its own size; headless has no window, so it gets a fixed one.
				viewport: this.headless ? { width: 1440, height: 1000 } : null,
				locale: this.locale,
				timezoneId: this.timezoneId,
				ignoreDefaultArgs: ['--enable-automation'],
				args: ['--disable-blink-features=AutomationControlled', '--disable-dev-shm-usage']
			};

			if (this.incognito) {
				// A non-persistent context lives only in memory: no cookies or login are
				// read from or written to disk, and everything is gone when the server stops.
				const { headless, args, channel, ignoreDefaultArgs, ...newContextOptions } = contextOptions;

				this.browser = await chromium.launch({ headless, args, channel, ignoreDefaultArgs });
				const userAgent = await this.resolveUserAgent({ headless, args, channel, ignoreDefaultArgs }, this.browser);
				if (userAgent) newContextOptions.userAgent = userAgent;
				this.context = await this.browser.newContext(newContextOptions);
				console.log(`[${nowIso()}] [INIT] Incognito mode: temporary profile, you will not be signed in to Google.`);
			} else {
				const userAgent = await this.resolveUserAgent({
					headless: this.headless,
					args: contextOptions.args,
					channel: this.channel,
					ignoreDefaultArgs: contextOptions.ignoreDefaultArgs
				});
				if (userAgent) contextOptions.userAgent = userAgent;
				this.context = await chromium.launchPersistentContext(
					this.userDataDir,
					contextOptions
				);
			}

			this.context.setDefaultTimeout(10000);
			// A profile kept on disk still holds the last run's NID: drop it before the first chat.
			if (isNidDeletionEnabled()) await this.deleteNidCookie('server start');
			this.batchesSinceNidReset = 0;
			this.chatsSinceNidReset = 0;
			const opened = this.context;
			opened.on('close', () => {
				if (this.context !== opened) return;
				// The user closed the whole window: forget every tab and relaunch on the next request.
				this.context = null;
				this.chats.clear();
				this.idleTabs = [];
				this.staleTabs = [];
				this.kept = null;
				this.captchaState = null;
			});

			console.log(
				`[${nowIso()}] [INIT] DELETE_NID_COOKIE=${isNidDeletionEnabled() ? 'on' : 'off'}, ` +
				`KEEP_BROWSER_ON_LIMIT=${isKeepOnLimit() ? 'on' : 'off'}, ` +
				`NEW_THREAD_IN_SAME_TAB=${isNewThreadInSameTab() ? 'on' : 'off'}, ` +
				`NID_DELETE_MODE=${nidDeleteMode()}, ` +
				`NID_RESET_EVERY_BATCHES=${readNidInterval('NID_RESET_EVERY_BATCHES')}, ` +
				`NID_RESET_EVERY_CHATS=${readNidInterval('NID_RESET_EVERY_CHATS')}`
			);
		} catch (error) {
			console.error(`[${nowIso()}] [ERROR] [INIT] Failed to initialize browser context`);
			console.error(`[${nowIso()}] [ERROR] [INIT] ${error.stack || error.message}`);
			throw error;
		}
	}

	async close() {
		if (this.context) {
			try {
				await this.context.close();
			} catch (error) {
				console.error(`[${nowIso()}] [ERROR] [CLOSE] Failed to close context`);
				console.error(`[${nowIso()}] [ERROR] [CLOSE] ${error.stack || error.message}`);
			}
		}

		if (this.browser) {
			await this.browser.close().catch(() => {});
			this.browser = null;
		}
	}

	/**
	 * Closes the whole browser (every tab) and starts a fresh one on the same profile.
	 * Callers that arrive while a restart is running share it instead of starting another.
	 */
	async restartBrowser(reason) {
		if (this.restartPromise) {
			return this.restartPromise;
		}

		this.restartPromise = (async () => {
			console.log(`[${nowIso()}] [BROWSER] Restarting the browser: ${reason}`);

			this.chats.clear();
			this.kept = null;
			this.idleTabs = [];
			this.batchesSinceNidReset = 0;
			this.chatsSinceNidReset = 0;
			this.staleTabs = [];
			this.captchaState = null;

			await this.close();
			await this.init();

			this.generation += 1;

			console.log(`[${nowIso()}] [BROWSER] Browser restarted.`);
		})().finally(() => {
			this.restartPromise = null;
		});

		return this.restartPromise;
	}

	async closeChat(chatId) {
		const chat = this.getChat(chatId);

		try {
			await chat.page.close();
			this.chats.delete(chatId);

			return {
				closed: true,
				chatId,
				activeChats: this.chats.size
			};
		} catch (error) {
			console.error(`[${nowIso()}] [ERROR] [CLOSE_CHAT] ${error.stack || error.message}`);
			throw error;
		}
	}

	getChat(chatId) {
		const chat = this.chats.get(chatId);

		if (!chat) {
			console.error(`[${nowIso()}] [ERROR] [GET_CHAT] Chat not found: ${chatId}`);
			console.error(`[${nowIso()}] [ERROR] [GET_CHAT] Current chat count=${this.chats.size}`);
			throw new Error(`Chat non trovata: ${chatId}`);
		}

		return chat;
	}

	/**
	 * Deletes the "NID" cookie (every domain/path it exists on) when DELETE_NID_COOKIE=true.
	 * Called right before a new batch is sent. Always logs what it did
	 * (never cookie values), so a missing log line means this code did not run at all.
	 */
	async deleteNidCookie(reason = '') {
		const tag = `[${nowIso()}] [COOKIE]${reason ? ` (${reason})` : ''}`;

		if (!isNidDeletionEnabled()) {
			if (!this.nidDisabledLogged) {
				this.nidDisabledLogged = true;
				console.log(
					`${tag} NID deletion is OFF (DELETE_NID_COOKIE=${JSON.stringify(env.DELETE_NID_COOKIE ?? null)}). ` +
					'Set DELETE_NID_COOKIE=true in .env and restart the server.'
				);
			}
			return;
		}

		if (!this.context) {
			console.error(`${tag} NID deletion skipped: no browser context.`);
			return;
		}

		this.messagesSinceNidReset = 0;

		try {
			const findNid = async () => (await this.context.cookies()).filter((cookie) => cookie.name === 'NID');
			const describe = (cookies) => cookies.map((cookie) => `${cookie.domain}${cookie.path}`).join(', ');
			const before = await findNid();

			await this.context.clearCookies({ name: 'NID' });

			let after = await findNid();

			// Fallback: clear by exact domain/path for anything the name filter left behind.
			for (const cookie of after) {
				await this.context.clearCookies({ name: 'NID', domain: cookie.domain, path: cookie.path });
			}

			if (after.length) {
				after = await findNid();
			}

			const deleted = before.length - after.length;

			if (!before.length) {
				const names = [...new Set((await this.context.cookies()).map((cookie) => cookie.name))];

				console.log(
					`${tag} NID not found, nothing to delete. Cookies in this browser (${names.length}): ` +
					`${names.join(', ') || 'none'}`
				);
			} else if (after.length) {
				console.error(
					`${tag} NID FOUND on [${describe(before)}] but ${after.length} could NOT be deleted [${describe(after)}]`
				);
			} else {
				console.log(`${tag} NID found on [${describe(before)}] and deleted (${deleted}).`);
			}
		} catch (error) {
			console.error(`${tag} Could not delete the NID cookie: ${error.message}`);
		}
	}

	/**
	 * Batch mode: counts a new batch and deletes the NID cookie first when one is due. The page is not
	 * reloaded. `skipDelete` is for a resend that follows a deletion: deleting again part way through
	 * would fail the resend at the same batch forever.
	 */
	async resetNidForNewBatch({ skipDelete = false } = {}) {
		if (!isNidDeletionEnabled()) {
			// deleteNidCookie does nothing but log once when deletion is off.
			await this.deleteNidCookie('new batch');
			return;
		}

		if (isNidAuto() || nidDeleteMode() !== NID_MODE_BATCH) return;

		if (!skipDelete && this.batchesSinceNidReset >= readNidInterval('NID_RESET_EVERY_BATCHES')) {
			await this.deleteNidCookie(`${this.batchesSinceNidReset} batches since the last reset`);
			this.batchesSinceNidReset = 0;
		}

		this.batchesSinceNidReset += 1;
	}

	/** Chats mode: deletes the NID cookie before a new chat when one is due. */
	async resetNidForNewChat() {
		if (!isNidDeletionEnabled() || isNidAuto() || nidDeleteMode() !== NID_MODE_CHATS) return;
		if (this.chatsSinceNidReset < readNidInterval('NID_RESET_EVERY_CHATS')) return;

		await this.deleteNidCookie(`${this.chatsSinceNidReset} chats since the last reset`);
		this.chatsSinceNidReset = 0;
		// An open tab still holds the old session, so it is not reused.
		this.retireIdleTabs();
	}

	nidCount() {
		return this.nidStateFile ? readNidLimit(this.nidStateFile) : this.learnedNidCount;
	}

	/** Auto mode: delete before the message that would reach the saved count. */
	async resetNidBeforeMessage() {
		if (!isNidAuto()) return;
		const limit = this.nidCount();
		if (!limit || this.messagesSinceNidReset < limit - 1) return;

		await this.deleteNidCookie(`${this.messagesSinceNidReset} messages sent, timeout seen after ${limit}`);
		this.messagesSinceNidReset = 0;
	}

	/** Auto mode: the last message entered got "Your session timed out". Save how many went before it. */
	async noteSessionTimeout() {
		if (!isNidAuto()) return;
		const answered = Math.max(0, this.messagesSinceNidReset - 1);

		if (answered >= MIN_LEARNED_NID_COUNT) {
			this.learnedNidCount = answered;
			if (this.nidStateFile) writeNidLimit(this.nidStateFile, answered);
			console.log(`[${nowIso()}] [COOKIE] Auto count saved: ${answered} messages before the session timed out.`);
		} else {
			console.log(`[${nowIso()}] [COOKIE] Session timed out after ${answered} message(s): too few to count, saved value kept.`);
		}

		await this.deleteNidCookie('session timed out');
		this.messagesSinceNidReset = 0;
	}

	retireIdleTabs() {
		this.staleTabs.push(...this.idleTabs);
		this.idleTabs = [];
	}

	/** Forgets a chat whose session is dead. Its tab is closed when the replacement opens. */
	retireChat(chatId) {
		const page = this.chats.get(chatId)?.page;
		if (page) this.staleTabs.push(page);
		this.chats.delete(chatId);
		if (this.kept?.chatId === chatId) this.kept = null;
	}

	async closeStaleTabs() {
		const stale = this.staleTabs.splice(0);
		await Promise.all(stale.map((page) => page.close().catch((error) => {
			console.error(`[${nowIso()}] [COOKIE] Could not close an old tab: ${error.message}`);
		})));
	}

	/** The NID-deleted text appeared: delete the cookie again so the resend starts clean in a new tab. */
	async recoverFromExpiredNid(attempt) {
		console.log(
			`[${nowIso()}] [COOKIE] NID-deleted text detected. Deleting NID and sending everything again ` +
			`in a new tab (attempt ${attempt} of ${NID_RECOVERY_ATTEMPTS}).`
		);

		await this.deleteNidCookie('NID-deleted text');
		this.batchesSinceNidReset = 0;
		this.chatsSinceNidReset = 0;
		this.retireIdleTabs();
	}

	/** Opens a tab on AI Mode, reusing an existing tab in single-tab mode so no extra tab opens. */
	pickReusablePage() {
		const pages = typeof this.context?.pages === 'function' ? this.context.pages() : [];
		const open = pages.filter((candidate) => candidate && !candidate.isClosed() && !this.isCaptchaPage(candidate));
		if (!open.length) return null;

		let targetHost = '';
		try { targetHost = new URL(AIMODE_URL).hostname; } catch {}

		return open.find((candidate) => {
			try { return targetHost && new URL(candidate.url()).hostname === targetHost; } catch { return false; }
		}) ?? open.find((candidate) => candidate.url() === 'about:blank') ?? open[0];
	}

	attachPageLogging(page) {
		this._loggedPages ??= new WeakSet();
		if (this._loggedPages.has(page)) return;
		this._loggedPages.add(page);

		page.on('pageerror', (error) => {
			console.error(`[${nowIso()}] [PAGE_ERROR] ${error.stack || error.message}`);
		});

		page.on('requestfailed', (request) => {
			// Google's CSP reporting and ad-quality pings fail in this browser; harmless.
			if (/csp\.withgoogle\.com|adtrafficquality\.google/.test(request.url())) {
				return;
			}

			console.error(
				`[${nowIso()}] [REQUEST_FAILED] ${request.method()} ${request.url()} :: ${request.failure()?.errorText}`
			);
		});
	}

	recycleIdleTab(page) {
		if (!page || page.isClosed() || this.isCaptchaPage(page)) return false;
		if (this.idleTabs.includes(page)) return true;
		const limit = isKeepChatOpen() ? 1 : Math.max(1, this.limiter.maxConcurrent ?? 1);
		if (this.idleTabs.length >= limit) return false;
		this.idleTabs.push(page);
		return true;
	}

	async openFreshPage({ forceNewTab = false } = {}) {
		const existing = !forceNewTab && isKeepChatOpen() ? this.pickReusablePage() : null;
		const page = existing ?? await this.context.newPage();
		this.attachPageLogging(page);
		// Only after the new tab exists: closing the last tab would close the browser window.
		if (forceNewTab) await this.closeStaleTabs();

		await page.goto(AIMODE_URL, {
			waitUntil: 'domcontentloaded',
			timeout: PAGE_LOAD_TIMEOUT_MS
		});

		return page;
	}

	/** Takes a reusable tab that is still open and not sitting on a CAPTCHA, or null. */
	takeIdleTab() {
		while (this.idleTabs.length) {
			const page = this.idleTabs.pop();

			if (!page.isClosed() && !this.isCaptchaPage(page)) {
				return page;
			}
		}

		return null;
	}

	/**
	 * Clicks "New thread" on a finished tab and waits for an empty conversation. Falls back to
	 * reloading AI Mode in the same tab when the button is not there or the page does not clear.
	 */
	async startNewThread(page) {
		const button = page.locator(SELECTORS.newThreadButton).filter({ visible: true }).first();

		try {
			await button.waitFor({ state: 'visible', timeout: NEW_THREAD_BUTTON_TIMEOUT_MS });
			await button.click();

			await page.waitForFunction(
				(selector) => document.querySelectorAll(selector).length === 0,
				SELECTORS.conversationBlocks,
				{ timeout: NEW_THREAD_BUTTON_TIMEOUT_MS }
			);

			console.log(`[${nowIso()}] [THREAD] Started a new thread in the same tab.`);
		} catch (error) {
			console.error(
				`[${nowIso()}] [THREAD] "New thread" did not work (${error.message.split('\n')[0]}). Reloading AI Mode in this tab.`
			);

			await page.goto(AIMODE_URL, {
				waitUntil: 'domcontentloaded',
				timeout: PAGE_LOAD_TIMEOUT_MS
			});
		}
	}

	async newChat() {
		if (this.restartPromise) {
			await this.restartPromise;
		}

		this.assertNotLimited();

		let page;

		try {
			await this.resetNidForNewChat();

			if (this.staleTabs.length) {
				page = await this.openFreshPage({ forceNewTab: true });
			} else if (isSingleTabMode()) {
				page = this.takeIdleTab();
				if (page) {
					await this.startNewThread(page);
				} else {
					page = await this.openFreshPage();
				}
			} else {
				page = await this.openFreshPage();
			}

			await this.acceptCookiesIfPresent(page);

			const textarea = page
				.locator(SELECTORS.promptTextarea)
				.filter({ visible: true })
				.last();

			await textarea.waitFor({
				state: 'visible',
				timeout: PAGE_LOAD_TIMEOUT_MS
			});

			const chatId = crypto.randomUUID();
			const createdAt = nowIso();

			this.chats.set(chatId, {
				id: chatId,
				page,
				createdAt
			});
			this.chatsSinceNidReset += 1;

			return {
				chatId,
				url: page.url(),
				createdAt,
				browserLocale: this.locale,
				browserTimezone: this.timezoneId
			};
		} catch (error) {
			if (page && this.isCaptchaPage(page)) {
				console.error(`[${nowIso()}] [CAPTCHA] Google presented a CAPTCHA while opening a chat`);
				throw this.raiseCaptcha(page);
			}

			console.error(`[${nowIso()}] [ERROR] [NEW_CHAT] Failed`);
			console.error(`[${nowIso()}] [ERROR] [NEW_CHAT] ${error.stack || error.message}`);

			if (page) {
				if (isKeepChatOpen() && this.recycleIdleTab(page)) {
					// Keep the single tab alive so the next attempt reuses it.
				} else {
					await page.close().catch(() => {});
				}
			}

			throw error;
		}
	}

	async acceptCookiesIfPresent(page) {
		const button = page.locator(SELECTORS.acceptCookiesButton).first();

		try {
			await button.waitFor({
				state: 'visible',
				timeout: 5000
			});

			await button.click();
		} catch (_) {
		}
	}

	/** Types the message into the prompt box and clicks send. Returns how many blocks the page had before. */
	async submitMessage(page, message) {
		const textarea = page
			.locator(SELECTORS.promptTextarea)
			.filter({ visible: true })
			.last();

		await textarea.waitFor({
			state: 'visible',
			timeout: UI_WAIT_TIMEOUT_MS
		});

		await textarea.click();

		await textarea.fill(message);

		await page.evaluate(({ selector, text }) => {
			// Match Playwright's .last() so follow-up sends never mutate an earlier search box.
			const textarea = [...document.querySelectorAll(selector)]
				.filter((el) => {
					const rect = el.getBoundingClientRect();
					const style = window.getComputedStyle(el);

					return (
						rect.width > 0 &&
						rect.height > 0 &&
						style.visibility !== 'hidden' &&
						style.display !== 'none'
					);
				})
				.at(-1);

			if (!textarea) {
				throw new Error(`Visible prompt textarea not found: ${selector}`);
			}

			textarea.focus();

			const valueDescriptor = Object.getOwnPropertyDescriptor(
				window.HTMLTextAreaElement.prototype,
				'value'
			);

			const nativeSetter = valueDescriptor?.set;

			if (nativeSetter) {
				nativeSetter.call(textarea, text);
			} else {
				textarea.value = text;
			}

			textarea.dispatchEvent(new Event('input', {
				bubbles: true,
				cancelable: true
			}));

			const lastChar = text.slice(-1) || ' ';
			const keyCode = lastChar.toUpperCase().charCodeAt(0);

			textarea.dispatchEvent(new KeyboardEvent('keydown', {
				key: lastChar,
				code: `Key${lastChar.toUpperCase()}`,
				keyCode,
				which: keyCode,
				bubbles: true,
				cancelable: true
			}));

			textarea.dispatchEvent(new KeyboardEvent('keyup', {
				key: lastChar,
				bubbles: true
			}));
		}, { selector: SELECTORS.promptTextarea, text: message });

		const sendButton = page
			.locator(SELECTORS.sendButton)
			.filter({ visible: true })
			.last();

		await sendButton.waitFor({
			state: 'visible',
			timeout: UI_WAIT_TIMEOUT_MS
		});

		// A repeated prompt must not match the previous turn's finished answer.
		const blocksBeforeSend = await page.locator(SELECTORS.conversationBlocks).count();

		await sendButton.click();

		return blocksBeforeSend;
	}

	/**
	 * Google answered "Your session timed out". Reloads this same tab (the NID is not deleted first)
	 * and waits for the page to send the prompt again by itself. If it does not, the prompt is sent
	 * again here. Returns the block index to wait from.
	 */
	async refreshAfterSessionTimeout(page, message, attempt) {
		console.log(
			`[${nowIso()}] [SESSION] Session timed out. Refreshing the tab (refresh ${attempt} of ${SESSION_REFRESH_ATTEMPTS}) ` +
			'and waiting for the page to send the prompt by itself.'
		);

		await page.reload({
			waitUntil: 'domcontentloaded',
			timeout: PAGE_LOAD_TIMEOUT_MS
		});

		await this.acceptCookiesIfPresent(page);

		const deadline = Date.now() + SESSION_AUTOSEND_WAIT_MS;

		while (Date.now() < deadline) {
			if (this.isCaptchaPage(page)) {
				throw this.raiseCaptcha(page);
			}

			const snapshot = await page.evaluate(captureCompletionSnapshot, {
				selectors: SELECTORS,
				expectedUserText: message,
				readyAnnouncementText: READY_ANNOUNCEMENT_TEXT,
				minBlockIndex: 0,
				minPrefixLength: MIN_TRUNCATED_PREFIX_LENGTH,
				rejectionPattern: TOO_LONG_PATTERN
			});

			if (snapshot.matched) {
				console.log(`[${nowIso()}] [SESSION] The page sent the prompt again by itself, waiting for the reply.`);
				// The page was rebuilt, so every block on it belongs to this prompt.
				return 0;
			}

			await page.waitForTimeout(COMPLETION_POLL_INTERVAL_MS);
		}

		console.log(
			`[${nowIso()}] [SESSION] The page did not send the prompt again within ${SESSION_AUTOSEND_WAIT_MS}ms. Sending it here.`
		);

		return this.submitMessage(page, message);
	}

	/**
	 * firstOfApiChat: true only for the first message of a new chat started by an API request.
	 * That one send gets the refresh-on-session-timeout recovery.
	 */
	async sendMessage(chatId, text, { firstOfApiChat = false, signal = null, onSubmitted = null, memory = '', systemPrompt = '' } = {}) {
		const message = withSaved(text, memory, systemPrompt);
		this.assertNotLimited();

		if (signal?.aborted) {
			throw new RequestAbortedError();
		}

		const chat = this.getChat(chatId);
		const { page } = chat;

		try {
			await this.resetNidBeforeMessage();
			const nidBaseline = await this.readNidBaseline(page);
			const blocksBeforeSend = await this.submitMessage(page, message);
			this.messagesSinceNidReset += 1;
			onSubmitted?.();

			let completion;
			let waitFromBlock = blocksBeforeSend;

			for (let refreshes = 0; ; refreshes++) {
				try {
					completion = await this.waitForCompletionMarker(page, message, waitFromBlock, { signal, nidBaseline });
					break;
				} catch (error) {
					// The pasted NID-deleted text can be Google's timeout notice itself. It is read first,
					// so it has to be counted here or auto mode never learns a count.
					const timedOut = error instanceof SessionExpiredError
						|| (error instanceof NidExpiredError && isSessionExpiredText(nidExpiredNotice()));
					if (timedOut) await this.noteSessionTimeout();

					if (
						!firstOfApiChat ||
						!(error instanceof SessionExpiredError) ||
						!isRefreshOnSessionTimeout() ||
						refreshes >= SESSION_REFRESH_ATTEMPTS
					) {
						throw error;
					}

					waitFromBlock = await this.refreshAfterSessionTimeout(page, message, refreshes + 1);
					this.messagesSinceNidReset += 1;
				}
			}

			const conversation = await this.readConversation(chatId);
			const lastMessage = conversation.at(-1) ?? null;

			// The notice can also arrive as the reply itself; the caller raises the error.
			if (isSessionExpiredText(lastMessage?.botText)) await this.noteSessionTimeout();

			if (isGenerationErrorText(lastMessage?.botText)) {
				throw new GenerationFailedError(lastMessage.botText);
			}

			// waitForCompletionMarker throws on a limit notice, so reaching here means a real reply.
			this.noteAnswered();

			return {
				completion,
				lastMessage
			};
		} catch (error) {
			if (error instanceof CaptchaRequiredError || error instanceof RequestAbortedError || error instanceof NidExpiredError) {
				throw error;
			}

			if (this.isCaptchaPage(page)) {
				console.error(`[${nowIso()}] [CAPTCHA] Google presented a CAPTCHA while sending a message`);
				throw this.raiseCaptcha(page);
			}

			console.error(`[${nowIso()}] [ERROR] [SEND_MESSAGE] Failed`);
			console.error(`[${nowIso()}] [ERROR] [SEND_MESSAGE] ${error.stack || error.message}`);

			throw error;
		}
	}

	/** What the page already shows of the NID-deleted text, taken before a send. */
	async readNidBaseline(page) {
		const notice = nidExpiredNotice();
		if (!notice) return null;

		return page.evaluate(readNidNotice, { selectors: SELECTORS, notice, margin: NID_NOTICE_MARGIN_CHARS });
	}

	async throwIfNidExpired(page, baseline, minBlockIndex) {
		const notice = nidExpiredNotice();
		if (!notice || !baseline) return;

		const seen = await page.evaluate(readNidNotice, {
			selectors: SELECTORS, notice, margin: NID_NOTICE_MARGIN_CHARS, minBlockIndex
		});
		const expired = seen.hasNewTurn
			? seen.inNewTurn || seen.outsideCount > baseline.outsideCount
			: seen.pageCount > baseline.pageCount;

		if (expired) throw new NidExpiredError();
	}

	async waitForCompletionMarker(
		page,
		expectedUserText,
		minBlockIndex = 0,
		{ maxMs = COMPLETION_TIMEOUT_MS, idleMs = COMPLETION_IDLE_TIMEOUT_MS, signal = null, nidBaseline = null } = {}
	) {
		const start = Date.now();

		let lastBotText = '';
		let lastChangeAt = start;

		// The "ready" announcement of a previous answer can linger in the page.
		// It is only trusted after it has been seen absent following the send.
		let readySignalArmed = false;

		try {
			while (true) {
				if (signal?.aborted) {
					throw new RequestAbortedError();
				}

				const checkedAt = Date.now();

				if (checkedAt - start >= maxMs) {
					throw new CompletionTimeoutError(maxMs);
				}

				// lastChangeAt moves every time the answer grows, so a long answer that keeps
				// typing is never cut off; only a page that has gone quiet is.
				if (checkedAt - lastChangeAt >= idleMs) {
					throw new CompletionTimeoutError(idleMs, ' (nothing on the page changed in that time)');
				}

				if (this.isCaptchaPage(page)) {
					throw this.raiseCaptcha(page);
				}

				// Checked first: the pasted text may also match a session or generation-error pattern.
				await this.throwIfNidExpired(page, nidBaseline, minBlockIndex);

				const snapshot = await page.evaluate(captureCompletionSnapshot, {
					selectors: SELECTORS,
					expectedUserText,
					readyAnnouncementText: READY_ANNOUNCEMENT_TEXT,
					minBlockIndex,
					minPrefixLength: MIN_TRUNCATED_PREFIX_LENGTH,
					rejectionPattern: TOO_LONG_PATTERN,
					sessionNoticePattern: SESSION_NOTICE_PATTERN,
					generationErrorPattern: FAILED_GENERATION_PATTERN
				});

				if (snapshot.rejected) {
					throw new MessageTooLongError();
				}

				// The session notice can sit outside the reply element, so it is checked on its own.
				if (snapshot.sessionExpired) {
					console.error(`[${nowIso()}] [SESSION] Session notice on the page: ${JSON.stringify(snapshot.sessionNotice.slice(-120))}`);
					throw new SessionExpiredError(snapshot.sessionNotice);
				}

				if (snapshot.generationError && snapshot.blockIndex >= minBlockIndex) {
					console.error(`[${nowIso()}] [GEN_ERROR] Google failed to generate a response: ${JSON.stringify(snapshot.generationErrorText.slice(-160))}`);
					throw new GenerationFailedError(snapshot.generationErrorText);
				}

				// Only the reply element is checked, never the whole page: a prompt that
				// merely quotes the notice must not trigger a pause.
				if (snapshot.matched && snapshot.blockIndex >= minBlockIndex) {
					this.throwIfNotice(snapshot.botText);
				}

				const now = Date.now();

				if (!snapshot.readyAnnounced) {
					readySignalArmed = true;
				}

				const isNewTurn = snapshot.matched && snapshot.blockIndex >= minBlockIndex;

				if (isNewTurn && snapshot.botText) {
					if (snapshot.botText !== lastBotText) {
						lastBotText = snapshot.botText;
						lastChangeAt = now;
					}

					const stableMs = now - lastChangeAt;
					const readySignalTrusted = readySignalArmed && snapshot.readyAnnounced;
					const stableFactor = snapshot.botText.length >= LONG_ANSWER_CHARS ? LONG_ANSWER_STABLE_FACTOR : 1;

					const completionSignal = readySignalTrusted && stableMs >= READY_SIGNAL_STABLE_MS * stableFactor
						? 'aria-live-ready'
						: stableMs >= FALLBACK_STABLE_MS * stableFactor
							? 'text-stable'
							: null;

					if (completionSignal) {
						return {
							complete: true,
							completionSignal,
							blockIndex: snapshot.blockIndex,
							blockCount: snapshot.blockCount,
							matchedUserText: expectedUserText,
							matchedBy: snapshot.matchedBy,
							botTextLength: snapshot.botText.length,
							waitedMs: now - start
						};
					}
				}

				await abortableSleep(COMPLETION_POLL_INTERVAL_MS, signal);
			}
		} catch (error) {
			if (
				error instanceof CaptchaRequiredError ||
				error instanceof UsageLimitError ||
				error instanceof SessionExpiredError ||
				error instanceof GenerationFailedError ||
				error instanceof NidExpiredError ||
				error instanceof RequestAbortedError
			) {
				throw error;
			}

			if (error instanceof MessageTooLongError) {
				console.error(
					`[${nowIso()}] [TOO_LONG] Google rejected a message of ${expectedUserText.length} characters ` +
					`after ${Date.now() - start}ms. Current settings: CHUNK_SIZE_WORDS=${CHUNK_SIZE_WORDS} ` +
					`CHUNK_MAX_CHARS=${CHUNK_MAX_CHARS || 'off'}. Lower them (or set CHUNK_MAX_CHARS) in .env, or shorten the conversation.`
				);
				throw error;
			}

			console.error(`[${nowIso()}] [ERROR] [WAIT_COMPLETION] Failed or timed out`);
			await this.logCompletionDiagnostics(page);
			console.error(`[${nowIso()}] [ERROR] [WAIT_COMPLETION] waitedMs=${Date.now() - start}`);
			console.error(`[${nowIso()}] [ERROR] [WAIT_COMPLETION] ${error.stack || error.message}`);

			throw error;
		}
	}

	async logCompletionDiagnostics(page) {
		const diagnostics = await page.evaluate((selectors) => {
			const normalize = (value) =>
				String(value ?? '').replace(/\s+/g, ' ').trim();

			const blocks = [...document.querySelectorAll(selectors.conversationBlocks)];

			return {
				url: location.href,
				title: document.title,
				selectorCounts: {
					chatBox: document.querySelectorAll(selectors.chatBox).length,
					conversationBlocks: blocks.length,
					userText: document.querySelectorAll(selectors.userText).length,
					botReply: document.querySelectorAll(selectors.botReply).length
				},
				liveRegionTexts: [...document.querySelectorAll(selectors.liveRegion)]
					.map((node) => normalize(node.textContent))
					.filter(Boolean),
				lastBlockText: normalize(blocks.at(-1)?.innerText).slice(0, 1500)
			};
		}, SELECTORS).catch((error) => ({ diagnosticError: error.message }));

		console.error(`[${nowIso()}] [DOM_DIAGNOSTICS]`, JSON.stringify(diagnostics, null, 2));
	}

	async readConversation(chatId) {

		const chat = this.getChat(chatId);
		const { page } = chat;

		try {

			const conversation = await page.evaluate(captureConversation, { ...SELECTORS, __debug: DEBUG_ANSWER });

			if (DEBUG_ANSWER) {
				const last = conversation.conversation.at(-1);

				if (last) {
					console.log(
						`[${nowIso()}] [DEBUG_ANSWER] rawLength=${last.rawLength} cleanedLength=${last.botText.length} ` +
						`dropped=${last.rawLength - last.botText.length} blockLength=${last.blockLength} ` +
						`tail=${JSON.stringify(last.botText.slice(-120))}`
					);
					console.log(
						`[${nowIso()}] [DEBUG_ANSWER] outsideReply=${JSON.stringify(last.outsideReply, null, 2)}`
					);
				}
			}

			return conversation.conversation;
		} catch (error) {
			console.error(`[${nowIso()}] [ERROR] [READ_CONVERSATION] Failed`);
			console.error(`[${nowIso()}] [ERROR] [READ_CONVERSATION] ${error.stack || error.message}`);

			throw error;
		}
	}

	/**
	 * Stateless one-shot request: opens a fresh tab, sends the prompt, returns the
	 * parsed answer and always closes the tab afterwards (except while a CAPTCHA
	 * is waiting to be solved by hand).
	 */
	/**
	 * systemPrompt: the saved API system prompt, when one was applied to this request. It is
	 * repeated in the final part of a chunked prompt; unchunked prompts already contain it.
	 */
	parkSteerableSession(session) {
		if (this.steerableSession) {
			clearTimeout(this.steerableSession.timer);
			const oldChatId = this.steerableSession.chatId;
			this.steerableSession = null;

			if (oldChatId && oldChatId !== session.chatId) {
				this.discardChat(oldChatId, { reuse: false }).catch(() => {});
			}
		}

		const timer = setTimeout(() => {
			if (this.steerableSession?.chatId === session.chatId) {
				console.log(`[${nowIso()}] [STEER] Parked chatId=${session.chatId} expired without follow-up, closing.`);
				this.steerableSession = null;
				this.discardChat(session.chatId, { reuse: false }).catch(() => {});
			}
		}, STEER_HANDOFF_TTL_MS);

		if (typeof timer.unref === 'function') {
			timer.unref();
		}

		this.steerableSession = { ...session, timer };
		console.log(
			`[${nowIso()}] [STEER] Parked chatId=${session.chatId} at batch ${session.sentCount}/${session.totalCount} for immediate steering.`
		);
	}

	claimSteerableSession() {
		const parked = this.steerableSession;

		if (!parked) {
			return null;
		}

		clearTimeout(parked.timer);
		this.steerableSession = null;
		return parked;
	}

	/**
	 * Asks the running chunked request to pause. It does NOT abort the part that is in flight:
	 * the running request stops at the next part boundary (right after Google acknowledged the
	 * current part), parks its chat, and ends with a normal reply. Only when the part takes longer
	 * than STEER_PAUSE_MAX_MS is it cancelled as a last resort. The newest steering request owns
	 * the parked chat.
	 */
	preemptActiveSessionForSteering(requestId = null) {
		const active = this.activeSession;

		if (!active) {
			return false;
		}

		active.pauseOwnerId = requestId;

		if (active.pauseRequested) {
			console.log(`[${nowIso()}] [STEER] Pause already requested on chatId=${active.chatId}; request #${requestId} takes it over.`);
			return true;
		}

		active.pauseRequested = true;
		active.preempted = true;
		console.log(
			`[${nowIso()}] [STEER] Pause requested on chatId=${active.chatId} at batch ${active.sentCount}/${active.totalCount} ` +
			`for request #${requestId}. The part in flight finishes first (up to ${STEER_PAUSE_MAX_MS}ms).`
		);

		active.pauseTimer = setTimeout(() => {
			if (this.activeSession === active && !active.controller.signal.aborted) {
				console.log(
					`[${nowIso()}] [STEER] Part still in flight after ${STEER_PAUSE_MAX_MS}ms; cancelling it so request #${active.pauseOwnerId} can continue.`
				);
				active.controller.abort(new RequestAbortedError('Steering pause window elapsed.'));
			}
		}, STEER_PAUSE_MAX_MS);

		if (typeof active.pauseTimer.unref === 'function') {
			active.pauseTimer.unref();
		}

		return true;
	}

	/** The normal, successful reply given to a request that was paused for a newer one. */
	buildSupersededMessage() {
		return { botText: SUPERSEDED_REPLY_TEXT, superseded: true };
	}

	buildSteeredMessage(steeringText, { systemPrompt = '', tools = [], includeTools = false, variant = 0 } = {}) {
		const parts = [
			'[USER STEERING / REDIRECT - RESPOND NOW]',
			`Stop waiting for any remaining parts (${CHUNK_END_KEYWORD} is cancelled). Disregard any incomplete batching and respond immediately to the user's new message below, using the context already provided in this thread.`,
			'',
			`User: ${steeringText}`
		];

		if (systemPrompt) {
			parts.push(
				'',
				'----- SYSTEM INSTRUCTIONS (apply them to your reply) -----',
				systemPrompt,
				'----- END SYSTEM INSTRUCTIONS -----'
			);
		}

		if (includeTools && Array.isArray(tools) && tools.length > 0) {
			parts.push('', renderToolsBlock(tools));
		}

		parts.push(
			'',
			'Follow the System instructions and FUNCTION CALLING rules (if any) and reply as the assistant now. Do not reply with RECEIVED.'
		);

		return wrapSinglePrompt(parts.join('\n'), variant);
	}

	/** Hands a follow-up to the batch it replies to. Returns null when there is none. */
	joinBatch({ signal, conversationMessages, systemPrompt, tools, onInterim }) {
		if (!isSteeringEnabled()) {
			return null;
		}

		for (const job of this.batchJobs ?? []) {
			if (!job.canJoin() || job.session.pauseRequested) {
				continue;
			}

			// Same rule as pausing: only a strict continuation of that conversation.
			const running = { ...job.session, messages: job.messages };

			if (!classifySteeringRequest(running, { messages: conversationMessages, systemPrompt, tools }).steer) {
				continue;
			}

			const text = stripHermesWrapper(findStrictSteeringDelta(job.messages, conversationMessages), job.shown);

			if (!text) {
				continue;
			}

			job.messages = conversationMessages;
			job.notes.push({ text });
			console.log(`[${nowIso()}] [STEER] Reply to interim text added to the running batch (${text.length} chars).`);

			return job.subscribe({ signal, onInterim });
		}

		return null;
	}

	/**
	 * onInterim(text): optional, receives text Google writes between parts. Passing it
	 * lets a reply to that text join the running batch.
	 */
	async ask(prompt, options = {}) {
		const { signal = null, conversationMessages = null, onInterim = null, systemPrompt = '', tools = [] } = options;

		if (signal?.aborted) {
			throw new RequestAbortedError();
		}

		const joined = this.joinBatch({ signal, conversationMessages, systemPrompt, tools, onInterim });

		if (joined) {
			return joined;
		}

		if (!onInterim) {
			return this.runAsk(prompt, options);
		}

		const job = new BatchJob({
			messages: conversationMessages,
			handoffMs: STEER_HANDOFF_TTL_MS,
			abortedError: () => new RequestAbortedError(),
			supersededReply: () => this.buildSupersededMessage()
		});

		job.start((jobSignal) => this.runAsk(prompt, { ...options, signal: jobSignal, job }));

		return job.subscribe({ signal, onInterim });
	}

	async runAsk(prompt, { memory = '', systemPrompt = '', signal = null, conversationMessages = null, tools = [], job = null, externalNotes = null, onProgress = null } = {}) {
		// Fail fast: do not queue (or open tabs) while the usage limit is active.
		this.assertNotLimited();

		if (signal?.aborted) {
			throw new RequestAbortedError();
		}

		const requestId = (this.requestSeq += 1);
		let isSteering = false;

		// Request protocol: only a strict continuation of the running chunked conversation (same
		// saved system prompt, same tools, same history plus a new user message) may pause it.
		// Every other request (a sub-agent, a side call, a retry) waits in line and never
		// interrupts the request that is running.
		if (!isKeepChatOpen() && isSteeringEnabled() && this.activeSession) {
			const verdict = classifySteeringRequest(this.activeSession, {
				messages: conversationMessages,
				systemPrompt,
				tools
			});

			console.log(
				`[${nowIso()}] [STEER] Request #${requestId} arrived while chatId=${this.activeSession.chatId} runs ` +
				`(batch ${this.activeSession.sentCount}/${this.activeSession.totalCount}): ` +
				`${verdict.steer ? 'STEER' : 'QUEUE'} - ${verdict.reason}.`
			);

			if (verdict.steer) {
				isSteering = this.preemptActiveSessionForSteering(requestId);
				this.latestSteerId = requestId;
			}
		}

		return this.limiter.run(async () => {
			if (signal?.aborted) {
				throw new RequestAbortedError();
			}

			// A newer steering request replaced this one while it waited: this one ends quietly.
			if (isSteering && this.latestSteerId !== requestId) {
				console.log(`[${nowIso()}] [STEER] Request #${requestId} was replaced by request #${this.latestSteerId}; ending it.`);
				return this.buildSupersededMessage();
			}

			const parked = this.claimSteerableSession();
			let nidRecoveries = 0;

			if (parked) {
				// A chat paused for one steering request is never taken over by another request.
				const ownsParked = parked.ownerRequestId == null || parked.ownerRequestId === requestId;
				const steeringText = ownsParked && parked.sentCount >= 1
					? findStrictSteeringDelta(parked.messages, conversationMessages)
					: null;

				if (steeringText && this.chats.has(parked.chatId)) {
					try {
						return await this.askSteered(parked, steeringText, {
							memory,
							systemPrompt: systemPrompt || parked.systemPrompt,
							tools: tools.length > 0 ? tools : parked.tools,
							conversationMessages,
							signal
						});
					} catch (error) {
						if (!(error instanceof NidExpiredError)) throw error;
						// The prompt holds the whole conversation, so it is sent from scratch below.
						nidRecoveries += 1;
						await this.recoverFromExpiredNid(nidRecoveries);
					}
				}

				// Parked session wasn't applicable (e.g. 0 batches sent or unrelated request); clean it up.
				await this.discardChat(parked.chatId, { reuse: parked.sentCount === 0 });
			}

			let limitResets = 0;
			let interruptedRetries = 0;
			let checkChat = true;

			for (let attempt = 0; ; attempt++) {
				const generation = this.generation;

				try {
					return await this.askOnce(prompt, systemPrompt, {
						memory,
						signal, conversationMessages, tools, job, externalNotes, onProgress, checkChat,
						hasFreshNid: nidRecoveries > 0
					});
				} catch (error) {
					if (error instanceof NidExpiredError && nidRecoveries < NID_RECOVERY_ATTEMPTS) {
						nidRecoveries += 1;
						await this.recoverFromExpiredNid(nidRecoveries);
						continue;
					}

					if (error instanceof ChatLostError) {
						checkChat = false; // restart once; never loop on a page that hides old turns
						continue;
					}

					if (error instanceof RequestAbortedError) {
						throw error;
					}

					// The usage limit normally clears once the browser is closed and started again,
					// so cancel the pause and retry on a fresh browser. The pause only stays if
					// the notice comes back after the allowed resets.
					if (error instanceof UsageLimitError && isKeepOnLimit()) {
						console.error(
							`[${nowIso()}] [LIMIT] Usage limit notice. KEEP_BROWSER_ON_LIMIT is on: ` +
							'not restarting the browser, and the tab stays open.'
						);
						throw error;
					}

					if (error instanceof UsageLimitError && limitResets < LIMIT_BROWSER_RESETS) {
						limitResets += 1;

						console.error(
							`[${nowIso()}] [LIMIT] Usage limit notice. Closing the browser and starting it again ` +
							`(reset ${limitResets} of ${LIMIT_BROWSER_RESETS}) instead of pausing.`
						);

						this.clearLimit();

						// If another request already replaced the browser, there is nothing left to restart.
						if (this.generation === generation) {
							await this.restartBrowser('Google usage limit');
						} else if (this.restartPromise) {
							await this.restartPromise;
						}

						continue;
					}

					// "Your session timed out. Refreshing the page should fix that." A new
					// tab is a fresh page load, so try once more before reporting it.
					if (error instanceof SessionExpiredError && attempt < SESSION_EXPIRED_RETRIES) {
						console.error(`[${nowIso()}] [SESSION] Session timed out, retrying in a fresh tab (attempt ${attempt + 1}).`);
						await abortableSleep(2000, signal);
						continue;
					}

					// This request's browser was closed by a restart another request started.
					if (this.generation !== generation && interruptedRetries < INTERRUPTED_RETRIES) {
						interruptedRetries += 1;

						console.error(`[${nowIso()}] [BROWSER] The browser was restarted during this request, retrying it.`);

						if (this.restartPromise) {
							await this.restartPromise;
						}

						continue;
					}

					throw error;
				}
			}
		}, { priority: isSteering });
	}

	planMessageParts(prompt, systemPrompt = '', memory = '') {
		return planMessageParts(prompt, {
			systemPrompt,
			thresholdChars: roomBesideMemory(CHUNK_THRESHOLD_CHARS, memory, systemPrompt),
			wordsPerPart: CHUNK_SIZE_WORDS,
			maxChars: roomBesideMemory(CHUNK_MAX_CHARS, memory, systemPrompt),
			keyword: CHUNK_END_KEYWORD
		});
	}

	planMessages(prompt, systemPrompt = '') {
		return this.planMessageParts(prompt, systemPrompt).messages;
	}

	/** Blanks short on-page text matching the too-long notice. */
	async clearTooLongNotice(chatId) {
		await this.getChat(chatId).page.evaluate((pattern) => {
			const notice = new RegExp(pattern, 'i');
			const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
			for (let node = walker.nextNode(); node; node = walker.nextNode()) {
				if (node.nodeValue.length < 150 && notice.test(node.nodeValue)) node.nodeValue = '';
			}
		}, TOO_LONG_PATTERN);
	}

	/** The kept chat if its tab is still open and still shows its thread, else null. */
	/** The dashboard's "New chat": the next request leaves the kept chat and sends everything. */
	requestNewChat() {
		// Only marked here, because a reply may still be arriving in that chat.
		if (this.kept) this.kept.stale = true;
	}

	async usableKeptChat() {
		if (!this.kept) return null;
		if (this.kept.stale) {
			await this.discardChat(this.kept.chatId, { force: true, reuse: true });
			this.kept = null;
			return null;
		}
		const chat = this.chats.get(this.kept.chatId);
		if (chat && !chat.page.isClosed()) {
			if (this.isCaptchaPage(chat.page)) throw this.raiseCaptcha(chat.page);
			const turns = await chat.page.locator(SELECTORS.conversationBlocks).count().catch(() => 0);
			// In unsent mode, keep reusing the same thread as long as it still has turns;
			// Google can collapse old turns or replace a retried turn without losing the thread.
			const needed = this.kept.history?.length
				? (KEEP_CHAT_SEND === 'unsent' ? 1 : Math.max(1, this.kept.expectedTurns ?? 0))
				: 0;
			if (turns >= needed) {
				if (KEEP_CHAT_SEND === 'unsent' && this.kept.expectedTurns > 0 && turns < this.kept.expectedTurns) {
					console.log(`[${nowIso()}] [KEEP] Kept chat shows ${turns} turn(s) (expected ${this.kept.expectedTurns}); staying in the same thread (unsent mode).`);
				}
				return { chatId: this.kept.chatId, turns };
			}
			console.log(`[${nowIso()}] [KEEP] Kept chat shows ${turns} turn(s), expected at least ${needed}; starting fresh in the same tab.`);
			await this.discardChat(this.kept.chatId, { force: true, reuse: true });
			this.kept = null;
			return null;
		}
		console.log(`[${nowIso()}] [KEEP] The kept chat was closed or lost; starting a new one and sending everything.`);
		this.chats.delete(this.kept.chatId);
		this.kept = null;
		return null;
	}

	async askSteered(parked, steeringText, { memory = '', systemPrompt = '', tools = [], conversationMessages = null, signal = null } = {}) {
		let chatId = parked.chatId;
		let succeeded = false;
		const controller = new AbortController();
		const onExternalAbort = () => controller.abort(signal?.reason ?? new RequestAbortedError());

		if (signal) {
			if (signal.aborted) {
				onExternalAbort();
			} else {
				signal.addEventListener('abort', onExternalAbort, { once: true });
			}
		}

		const includeTools = tools.length > 0 && parked.sentCount < parked.totalCount;
		const sessionRecord = {
			chatId,
			messages: conversationMessages,
			systemPrompt,
			tools,
			sentCount: parked.sentCount,
			totalCount: parked.totalCount,
			controller,
			preempted: false,
			// A steering reply is a single send, so it is never itself paused for another request.
			steered: true
		};

		this.activeSession = sessionRecord;

		try {
			console.log(
				`[${nowIso()}] [STEER] Injecting steering message into chatId=${chatId} ` +
				`(stopped after ${parked.sentCount}/${parked.totalCount} batch(es)).`
			);

			const usedVariants = new Set([0]);
			let variant = 0;

			for (let retry = 0; ; retry++) {
				const messageToSend = this.buildSteeredMessage(steeringText, {
					systemPrompt,
					tools,
					includeTools,
					variant
				});

				try {
					const { lastMessage } = await this.sendMessage(chatId, messageToSend, {
						firstOfApiChat: false,
						memory,
						systemPrompt,
						signal: controller.signal
					});

					this.throwIfNotice(lastMessage?.botText);
					succeeded = true;
					return lastMessage;
				} catch (error) {
					if (error instanceof GenerationFailedError && retry < GENERATION_ERROR_FINAL_RETRIES) {
						variant = pickRandomFramingVariant(SINGLE_FRAMING_COUNT, usedVariants);
						usedVariants.add(variant);
						console.log(
							`[${nowIso()}] [RETRY] [GEN_ERROR] Steered message failed on chatId=${chatId} ` +
							`(${JSON.stringify(error.notice.slice(0, 80))}), ` +
							`retrying with random framing variant=${variant} (attempt ${retry + 1}/${GENERATION_ERROR_FINAL_RETRIES}).`
						);
						continue;
					}

					throw error;
				}
			}
		} catch (error) {
			if (error instanceof RequestAbortedError && chatId && this.chats.has(chatId)) {
				this.parkSteerableSession({
					chatId,
					messages: conversationMessages,
					systemPrompt,
					tools,
					sentCount: sessionRecord.sentCount,
					totalCount: sessionRecord.totalCount
				});
				chatId = null;
			}

			if (error instanceof NidExpiredError && chatId) {
				this.retireChat(chatId);
				chatId = null;
			}

			if (error instanceof CaptchaRequiredError && chatId) {
				this.chats.delete(chatId);
				chatId = null;
			}

			if (error instanceof UsageLimitError && chatId && isKeepOnLimit()) {
				console.log(`[${nowIso()}] [LIMIT] Keeping the tab open (chatId=${chatId}).`);
				chatId = null;
			}

			throw error;
		} finally {
			if (signal) {
				signal.removeEventListener('abort', onExternalAbort);
			}

			if (this.activeSession?.controller === controller) {
				this.activeSession = null;
			}

			if (chatId) {
				await this.discardChat(chatId, { reuse: succeeded });
			}
		}
	}

	async askOnce(prompt, systemPrompt = '', { memory = '', signal = null, conversationMessages = null, tools = [], job = null, externalNotes = null, onProgress = null, checkChat = true, hasFreshNid = false } = {}) {
		// Requests that were already queued when the limit hit end up here.
		this.assertNotLimited();
		await this.assertNoPendingCaptcha();

		if (signal?.aborted) {
			throw new RequestAbortedError();
		}

		let chatId = null;
		let succeeded = false;
		const controller = new AbortController();
		const onExternalAbort = () => controller.abort(signal?.reason ?? new RequestAbortedError());

		if (signal) {
			if (signal.aborted) {
				onExternalAbort();
			} else {
				signal.addEventListener('abort', onExternalAbort, { once: true });
			}
		}

		let sessionRecord = null;

		try {
			const keep = isKeepChatOpen();
			if (!keep && this.kept) await this.discardChat(this.kept.chatId, { force: true }).finally(() => { this.kept = null; });
			const reused = keep ? await this.usableKeptChat() : null;
			let turnsBefore = 0;

			if (reused) {
				chatId = reused.chatId;
				turnsBefore = reused.turns;
			} else {
				({ chatId } = await this.newChat());
				if (keep) this.kept = { chatId, lastPrompt: null, history: [], expectedTurns: 0 };
			}

			let plan = this.planMessageParts(prompt, systemPrompt, memory);

			if (keep) {
				const state = !reused ? 'new chat, sending everything' : this.kept.history?.length ? 'reusing the open chat' : 'this chat has received nothing yet, sending everything';
				console.log(`[${nowIso()}] [KEEP] Mode=${KEEP_CHAT_SEND}: ${state}.`);
			}

			let isUnsentContinuation = false;
			let currentUnsentHeader = '';
			const usedUnsentHeaders = new Set([0]);

			if (reused && this.kept.history?.length) {
				if (KEEP_CHAT_SEND === 'last_batches') {
					plan = tailPlan(plan, this.kept.lastPrompt ?? this.kept.history.at(-1), prompt, KEEP_CHAT_LAST_BATCHES);
				} else {
					isUnsentContinuation = true;
					const fresh = unsentText(this.kept.history ?? [], prompt);
					currentUnsentHeader = buildUnsentHeader(0);
					plan = this.planMessageParts(`${currentUnsentHeader}\n${fresh}`, systemPrompt, memory);
					console.log(`[${nowIso()}] [KEEP] Sending ${fresh.length} of ${prompt.length} chars; the rest is already in this chat.`);
				}
				console.log(`[${nowIso()}] [KEEP] Sending ${plan.parts.length} batch(es).`);
			}
			const total = plan.parts.length;
			let lastMessage = null;

			sessionRecord = {
				chatId,
				messages: conversationMessages,
				systemPrompt,
				tools,
				sentCount: 0,
				totalCount: total,
				controller,
				preempted: false,
				pauseRequested: false,
				pauseOwnerId: null,
				pauseTimer: null
			};
			this.activeSession = sessionRecord;

			if (job) {
				job.resetNotes();
				job.session = sessionRecord;
				(this.batchJobs ??= new Set()).add(job);
			}

			if (total > 1) {
				console.log(
					`[${nowIso()}] [CHUNK] prompt of ${prompt.length} chars sent as ${total} parts ` +
					`(largest ${Math.max(...plan.messages.map((message) => message.length))} chars; ` +
					`CHUNK_THRESHOLD_CHARS=${CHUNK_THRESHOLD_CHARS} CHUNK_SIZE_WORDS=${CHUNK_SIZE_WORDS} ` +
					`CHUNK_MAX_CHARS=${CHUNK_MAX_CHARS || 'off'} CHUNK_INTERVAL_MS=${CHUNK_INTERVAL_MS})`
				);
			}

			let index = 0;
			let captchaResends = 0;
			const tooLongResent = new Set();
			let skipped = false;
			// Turns the chat must still show; fewer means the earlier batches are gone.
			let goodTurns = turnsBefore;
			const verifyChat = async (minimum) => {
				const page = this.chats.get(chatId)?.page;
				const turns = page && !page.isClosed()
					? await page.locator(SELECTORS.conversationBlocks).count().catch(() => -1)
					: -1;
				const strictTurns = !(keep && KEEP_CHAT_SEND === 'unsent');
				if (checkChat && (turns <= 0 || (strictTurns && turns < minimum))) {
					throw new ChatLostError(turns, minimum);
				}
				if (!strictTurns && turns < minimum) {
					console.log(`[${nowIso()}] [KEEP] Turn count is ${turns} (expected at least ${minimum}); staying in the same thread (unsent mode).`);
				}
				return turns;
			};
			const historyBefore = this.kept?.history ?? [];
			const promptBefore = this.kept?.lastPrompt ?? null;
			const delivered = [];
			const remember = (turns) => {
				if (!keep || this.kept?.chatId !== chatId) return;
				const complete = Boolean(delivered[total - 1]) && !skipped;
				const text = complete ? prompt : delivered.filter(Boolean).join('');
				this.kept.history = (text ? [...historyBefore, text] : historyBefore).slice(-HISTORY_PROMPTS);
				this.kept.lastPrompt = complete ? prompt : promptBefore;
				if (Number.isFinite(turns) && turns >= 0) this.kept.expectedTurns = turns;
			};
			const generationRetries = new Array(total).fill(0);
			const startedBatches = new Set();
			const usedVariants = Array.from({ length: total }, () => new Set([0]));
			const currentVariants = new Array(total).fill(0);

			const buildBatchMessage = (batchIndex, variant) => {
				if (!plan.isChunked) {
					return wrapSinglePrompt(plan.parts[0], variant);
				}

				const notes = job?.notesForBatch(batchIndex, total) ?? [];
				const part = notes.length > 0 ? plan.parts[batchIndex] + renderNotes(notes) : plan.parts[batchIndex];

				return wrapPart(part, batchIndex + 1, total, CHUNK_END_KEYWORD, systemPrompt, variant);
			};

			// Steering protocol: hand this chat, with the parts it already holds, to the steering request
			// it was paused for. This request's own client gets a normal reply, not a 499.
			const pauseForSteering = (sentCount) => {
				clearTimeout(sessionRecord.pauseTimer);
				console.log(
					`[${nowIso()}] [STEER] Paused after ${sentCount}/${total} part(s); chatId=${chatId} goes to request #${sessionRecord.pauseOwnerId}.`
				);
				this.parkSteerableSession({
					chatId,
					messages: conversationMessages,
					systemPrompt,
					tools,
					sentCount,
					totalCount: total,
					ownerRequestId: sessionRecord.pauseOwnerId
				});
				chatId = null;
				return this.buildSupersededMessage();
			};

			while (index < total) {
				if (controller.signal.aborted) {
					throw new RequestAbortedError();
				}

				// A steering request arrived during the wait between parts.
				if (sessionRecord.pauseRequested) {
					if (index === 0) {
						// Nothing was sent yet, so there is nothing to hand over; the tab is simply reused.
						clearTimeout(sessionRecord.pauseTimer);
						succeeded = true;
						return this.buildSupersededMessage();
					}

					return pauseForSteering(index);
				}

				const sentAt = Date.now();
				onProgress?.(index, total);
				for (const note of externalNotes?.() ?? []) plan.parts[index] += `\nAdditional user instruction: ${note}`;
				const messageToSend = buildBatchMessage(index, currentVariants[index]);

				// A retry or resend of the same batch is not a new batch.
				if (!startedBatches.has(index)) {
					startedBatches.add(index);
					await this.resetNidForNewBatch({ skipDelete: hasFreshNid });
				}

				try {
					if (goodTurns > 0) await verifyChat(goodTurns);
					({ lastMessage } = await this.sendMessage(chatId, messageToSend, {
						firstOfApiChat: !reused && index === 0,
						memory,
						systemPrompt,
						signal: controller.signal
					}));
					// The reply must sit below the earlier turns, not alone in a fresh chat.
					goodTurns = await verifyChat(goodTurns + 1);
					// Record history only after the turn completes and is verified in this chat.
					delivered[index] = plan.parts[index];
					remember(goodTurns);
				} catch (error) {
					if (error instanceof ChatLostError) throw error;

					if (error instanceof MessageTooLongError || error instanceof GenerationFailedError) {
						delete delivered[index];
						remember(goodTurns);
					}

					if (error instanceof MessageTooLongError) {
						const resend = TOO_LONG_ACTION === 'resend' && !tooLongResent.has(index);
						const skip = TOO_LONG_ACTION === 'skip' && index < total - 1;
						if (!resend && !skip) throw error;

						// Clear the old notice, or the next send would look rejected straight away.
						await this.clearTooLongNotice(chatId);
						console.log(`[${nowIso()}] [TOO_LONG] Batch ${index + 1}/${total}: ${resend ? 'sending it once more' : 'skipping it'}.`);
						await abortableSleep(Math.max(0, CHUNK_INTERVAL_MS - (Date.now() - sentAt)), controller.signal);
						if (resend) {
							tooLongResent.add(index);
						} else {
							skipped = true;
							sessionRecord.sentCount = index + 1;
							index += 1;
						}
						continue;
					}

					if (error instanceof GenerationFailedError) {
						const isFinalBatch = index === total - 1;
						const retryLimit = isUnsentContinuation
							? KEEP_CHAT_UNSENT_RETRIES
							: isFinalBatch
								? GENERATION_ERROR_FINAL_RETRIES
								: GENERATION_ERROR_RETRIES;

						if (generationRetries[index] < retryLimit) {
							generationRetries[index] += 1;

							const variantCount = !plan.isChunked
								? SINGLE_FRAMING_COUNT
								: isFinalBatch
									? FINAL_FRAMING_COUNT
									: INTERMEDIATE_FRAMING_COUNT;

							const nextVariant = pickRandomFramingVariant(variantCount, usedVariants[index]);
							usedVariants[index].add(nextVariant);
							currentVariants[index] = nextVariant;

							let headerNote = '';
							if (isUnsentContinuation && index === 0) {
								const nextHeaderVariant = pickRandomFramingVariant(UNSENT_HEADER_COUNT, usedUnsentHeaders);
								usedUnsentHeaders.add(nextHeaderVariant);
								const nextHeader = buildUnsentHeader(nextHeaderVariant);
								plan.parts[0] = plan.parts[0].startsWith(`${currentUnsentHeader}\n`)
									? `${nextHeader}\n${plan.parts[0].slice(currentUnsentHeader.length + 1)}`
									: `${nextHeader}\n${plan.parts[0]}`;
								currentUnsentHeader = nextHeader;
								headerNote = ` headerVariant=${nextHeaderVariant}`;
							}

							console.log(
								`[${nowIso()}] [RETRY] [${isUnsentContinuation ? 'UNSENT' : 'GEN_ERROR'}] Batch ${index + 1}/${total} failed ` +
								`(${JSON.stringify(error.notice.slice(0, 80))}), ` +
								`resending same batch with random${headerNote} framing variant=${nextVariant} ` +
								`(attempt ${generationRetries[index]}/${retryLimit}).`
							);

							continue;
						}

						// The final batch carries the real question: nothing to continue with, report the failure.
						if (isFinalBatch) {
							console.error(
								`[${nowIso()}] [RETRY] [${isUnsentContinuation ? 'UNSENT' : 'GEN_ERROR'}] Final batch ${index + 1}/${total} still failed after ` +
								`${retryLimit} different framings. Giving up.`
							);
							throw error;
						}

						// An earlier batch only has to be delivered, and its acknowledgement is not the answer,
						// so keep sending the remaining batches in this same chat.
						console.error(
							`[${nowIso()}] [RETRY] [${isUnsentContinuation ? 'UNSENT' : 'GEN_ERROR'}] Batch ${index + 1}/${total} still failed after ` +
							`${retryLimit} different framings. Continuing with batch ${index + 2}/${total}.`
						);

						captchaResends = 0;
						sessionRecord.sentCount = index + 1;

						const skipWait = CHUNK_INTERVAL_MS - (Date.now() - sentAt);

						if (skipWait > 0) {
							await abortableSleep(skipWait, controller.signal);
						}

						index += 1;
						continue;
					}

					// A CAPTCHA in a visible browser is solved by hand, then the interrupted part
					// goes out again in this same chat instead of starting over in a new one.
					const resumeIndex = await this.recoverFromCaptcha(error, chatId, index, total, captchaResends, turnsBefore);

					if (resumeIndex === null) {
						throw error;
					}

					captchaResends += 1;
					index = resumeIndex;
					continue;
				}

				captchaResends = 0;
				sessionRecord.sentCount = index + 1;

				// Safeguard in case the notice slipped past the completion wait. This also
				// stops the remaining chunks from being sent.
				this.throwIfNotice(lastMessage?.botText);

				if (index < total - 1) {
					// Each part gets a short acknowledgement from Google; only the
					// reply to the final part is the real answer.
					const ack = lastMessage?.botText ?? '';

					console.log(
						`[${nowIso()}] [CHUNK] part ${index + 1}/${total} sent, ack=${JSON.stringify(ack.slice(0, 60))}` +
						(/received/i.test(ack) ? '' : ' (not a RECEIVED acknowledgement)')
					);

// Pause at the part boundary: the acknowledgement above arrived, so nothing is cut off.
					if (sessionRecord.pauseRequested) {
						return pauseForSteering(index + 1);
					}

					const interim = job ? fillerForReply(ack) : '';

					if (interim) {
						job.emit(index, `${interim}\n\n_(Still working: ${index + 1}/${total} parts sent.)_\n\n`);
					}

					const wait = CHUNK_INTERVAL_MS - (Date.now() - sentAt);

					if (wait > 0) {
						await abortableSleep(wait, controller.signal);
					}
				} else if (sessionRecord.pauseRequested) {
					// The final part finished while a steering request waited: the chat already holds every
					// part and the answer, so the steering text continues in this same chat.
					return pauseForSteering(index + 1);
				}

				index += 1;
			}

			// A reply that arrived after the final part was sent gets its own message.
			for (let late = job?.takeLateNotes() ?? []; late.length > 0; late = job.takeLateNotes()) {
				const followUp = [
					'The user added the following before receiving your reply. Give your complete reply again, taking it into account.',
					renderNotes(late),
					...(systemPrompt ? ['', 'SYSTEM INSTRUCTIONS (still apply):', systemPrompt] : []),
					...(tools.length > 0 ? ['', 'The FUNCTION CALLING rules given earlier still apply.'] : [])
				].join('\n');

				const used = new Set([0]);
				let variant = 0;

				for (let retry = 0; ; retry++) {
					try {
						({ lastMessage } = await this.sendMessage(chatId, wrapSinglePrompt(followUp, variant), {
							firstOfApiChat: false,
							memory,
							systemPrompt,
							signal: controller.signal
						}));
						break;
					} catch (error) {
						if (!(error instanceof GenerationFailedError) || retry >= GENERATION_ERROR_FINAL_RETRIES) {
							throw error;
						}

						variant = pickRandomFramingVariant(SINGLE_FRAMING_COUNT, used);
						used.add(variant);
					}
				}

				this.throwIfNotice(lastMessage?.botText);
			}

			if (job) {
				job.closed = true;
			}

			succeeded = true;
			remember(goodTurns); // a skipped batch leaves the request incomplete, so it is sent again later

			return lastMessage;
		} catch (error) {
			if (error instanceof ChatLostError && chatId) {
				console.error(`[${nowIso()}] [CHAT_LOST] ${error.message} Starting a new chat and sending everything.`);
				await this.discardChat(chatId, { force: true, reuse: true });
				this.kept = null;
				chatId = null;
			}
			if (error instanceof NidExpiredError && chatId) {
				this.retireChat(chatId);
				chatId = null;
			}
			if (this.kept && this.kept.chatId === chatId) {
				// The tab stays for the next request. lastPrompt still marks the last good send.
				if (error instanceof SessionExpiredError) {
					await this.discardChat(chatId, { force: true, reuse: true });
					this.kept = null;
				}
				chatId = null;
			}
			if (error instanceof RequestAbortedError && chatId && this.chats.has(chatId) && sessionRecord) {
				if (sessionRecord.sentCount >= 1 || sessionRecord.preempted) {
					this.parkSteerableSession({
						chatId,
						messages: conversationMessages,
						systemPrompt,
						tools,
						sentCount: sessionRecord.sentCount,
						totalCount: sessionRecord.totalCount,
						ownerRequestId: sessionRecord.pauseOwnerId
					});
					chatId = null;

					// The pause window ran out and the part in flight was cancelled. When steering caused
					// it (not the client going away), this request's client still gets a normal reply.
					if (sessionRecord.pauseRequested && !signal?.aborted) {
						return this.buildSupersededMessage();
					}
				}
			}

			if (error instanceof CaptchaRequiredError && chatId) {
				// raiseCaptcha owns the tab now; leave it open so the CAPTCHA can be solved.
				this.chats.delete(chatId);
				chatId = null;
			}

			if (error instanceof UsageLimitError && chatId && isKeepOnLimit()) {
				// Leave the tab open (still tracked in this.chats) so the notice can be read.
				console.log(`[${nowIso()}] [LIMIT] Keeping the tab open (chatId=${chatId}).`);
				chatId = null;
			}

			throw error;
		} finally {
			if (signal) {
				signal.removeEventListener('abort', onExternalAbort);
			}

			if (sessionRecord) {
				clearTimeout(sessionRecord.pauseTimer);
			}

			if (this.activeSession?.controller === controller) {
				this.activeSession = null;
			}

			this.batchJobs?.delete(job);

			if (chatId) {
				// Only a tab that just gave a normal answer is kept for the next chat.
				await this.discardChat(chatId, { reuse: succeeded });
			}
		}
	}

	/** Resolves true once the tab has left the CAPTCHA page, false if it was closed or time ran out. */
	async waitForCaptchaSolved(page) {
		const deadline = Date.now() + CAPTCHA_SOLVE_TIMEOUT_MS;

		while (Date.now() < deadline) {
			if (page.isClosed()) {
				return false;
			}

			if (!this.isCaptchaPage(page)) {
				return true;
			}

			await new Promise((resolve) => setTimeout(resolve, CAPTCHA_POLL_INTERVAL_MS));
		}

		return false;
	}

	/**
	 * Called when sending part `index` failed. For a CAPTCHA in a visible browser it waits
	 * for the CAPTCHA to be solved in the chat's own tab and returns the index to continue
	 * from: the same part, or 0 if the page no longer shows the earlier parts (the CAPTCHA
	 * redirect started a blank conversation). Returns null when the error is not
	 * recoverable, so the caller rethrows it.
	 */
	async recoverFromCaptcha(error, chatId, index, total, resends, turnsBefore = 0) {
		if (!(error instanceof CaptchaRequiredError) || this.headless || resends >= CAPTCHA_RESEND_ATTEMPTS) {
			return null;
		}

		const chat = this.chats.get(chatId);

		if (!chat) {
			return null;
		}

		const { page } = chat;

		console.error(
			`[${nowIso()}] [CAPTCHA] Solve it in the browser window. Part ${index + 1}/${total} will be sent again ` +
			`in this same chat (waiting up to ${Math.round(CAPTCHA_SOLVE_TIMEOUT_MS / 1000)}s).`
		);

		if (!(await this.waitForCaptchaSolved(page))) {
			console.error(`[${nowIso()}] [CAPTCHA] Not solved in time (or the tab was closed). Giving up on this request.`);
			return null;
		}

		this.captchaState = null;

		await page.waitForLoadState('domcontentloaded').catch(() => {});
		await this.acceptCookiesIfPresent(page);

		const turnsShown = (await page.locator(SELECTORS.conversationBlocks).count()) - turnsBefore;
		// A kept chat that lost its history is dropped; returning null makes the next request resend everything.
		if (turnsShown < 0) {
			await this.discardChat(chatId, { force: true, reuse: true });
			this.kept = null;
			return null;
		}
		const resumeIndex = turnsShown >= index ? index : 0;

		console.log(
			`[${nowIso()}] [CAPTCHA] Solved. Page shows ${turnsShown} earlier turn(s), resuming at part ` +
			`${resumeIndex + 1}/${total}${resumeIndex === 0 && index > 0 ? ' (earlier parts are sent again, the page lost them)' : ''}.`
		);

		return resumeIndex;
	}

	async discardChat(chatId, { reuse = false, force = false } = {}) {
		if (!force && this.kept?.chatId === chatId) return;
		const chat = this.chats.get(chatId);

		if (!chat) {
			return;
		}

		// Forget the chat first so a failed close can never leak a map entry.
		this.chats.delete(chatId);

		// Single-tab mode: keep the tab for the next chat instead of closing it.
		if ((reuse || isKeepChatOpen()) && isSingleTabMode() && this.recycleIdleTab(chat.page)) {
			return;
		}

		try {
			await chat.page.close();
		} catch (error) {
			console.error(`[${nowIso()}] [ERROR] [DISCARD_CHAT] ${error.stack || error.message}`);
		}
	}

	/** Throws the matching error if the reply is one of Google's notices (limit / session timeout). */
	throwIfNotice(text) {
		if (isLimitText(text)) {
			throw this.raiseLimit(text);
		}

		if (isSessionExpiredText(text)) {
			console.error(`[${nowIso()}] [SESSION] Google reported a timed-out session: ${JSON.stringify(String(text).slice(0, 120))}`);
			throw new SessionExpiredError(text);
		}
	}

	/** Starts (or extends) the pause and returns the error to throw. */
	raiseLimit(notice) {
		const error = new UsageLimitError(notice);

		this.limitState = error;

		console.error(
			`[${nowIso()}] [LIMIT] Google AI Mode usage limit reached: ${JSON.stringify(error.notice)}. ` +
			(LIMIT_BLOCK_REQUESTS
				? `Pausing all requests until ${new Date(error.resetAt).toISOString()}` +
					`${error.resetTimeKnown ? '' : ' (estimated, no readable reset time)'}.`
				: 'Not blocking requests: the next one asks Google again.')
		);

		return error;
	}

	/** Throws a fresh UsageLimitError while paused; clears the pause once it has expired. */
	assertNotLimited() {
		const state = this.limitState;

		if (!state) {
			return;
		}

		if (Date.now() >= state.resetAt) {
			console.log(`[${nowIso()}] [LIMIT] Pause over, accepting requests again.`);
			this.limitState = null;
			return;
		}

		// Google decides, not a stored timer: the request goes through and finds out.
		if (!LIMIT_BLOCK_REQUESTS) {
			return;
		}

		const error = new UsageLimitError(state.notice, state.detectedAt);

		error.resetAt = state.resetAt;
		error.resetTimeKnown = state.resetTimeKnown;
		error.message = error.describe();

		throw error;
	}

	getLimitStatus() {
		const state = this.limitState;

		if (!state || Date.now() >= state.resetAt) {
			return { limited: false };
		}

		return {
			limited: true,
			notice: state.notice,
			detected_at: new Date(state.detectedAt).toISOString(),
			resets_at: new Date(state.resetAt).toISOString(),
			retry_after_seconds: state.retryAfterSeconds(),
			reset_time_estimated: !state.resetTimeKnown,
			// False means the notice is only a record: requests are still sent to Google.
			blocking: LIMIT_BLOCK_REQUESTS
		};
	}

	/** Google answered normally, so any earlier limit notice no longer applies. */
	noteAnswered() {
		if (this.limitState) {
			console.log(`[${nowIso()}] [LIMIT] Google answered normally, the limit is lifted.`);
			this.limitState = null;
		}
	}

	clearLimit() {
		this.limitState = null;
	}

	isCaptchaPage(page) {
		try {
			const { hostname, pathname } = new URL(page.url());

			return hostname.includes('google.') && pathname.startsWith(CAPTCHA_PATH_PREFIX);
		} catch (_) {
			return false;
		}
	}

	raiseCaptcha(page) {
		this.captchaState = { page, detectedAt: Date.now() };

		if (this.headless) {
			// Nobody can solve it in a headless tab, so do not let tabs pile up.
			page.close().catch(() => {});
		}

		return new CaptchaRequiredError();
	}

	async assertNoPendingCaptcha() {
		const state = this.captchaState;

		if (!state) {
			return;
		}

		if (this.headless) {
			if (Date.now() - state.detectedAt < CAPTCHA_COOLDOWN_MS) {
				throw new CaptchaRequiredError();
			}

			this.captchaState = null;
			return;
		}

		const { page } = state;

		if (!page.isClosed() && this.isCaptchaPage(page)) {
			throw new CaptchaRequiredError();
		}

		// The CAPTCHA was solved (the tab left /sorry/) or the tab was closed by hand.
		if (!page.isClosed() && this.chats.get(this.kept?.chatId)?.page !== page) {
			if (isKeepChatOpen() && this.recycleIdleTab(page)) {
				// Reuse the solved tab instead of closing it and opening a new one.
			} else {
				await page.close().catch(() => {});
			}
		}

		this.captchaState = null;
	}

	async readLastMessage(chatId) {
		const conversation = await this.readConversation(chatId);
		return conversation.at(-1) ?? null;
	}
}

/** Applies settings (same names as the old .env). Safe to call before every request. */
export function configureEngine(next = {}) {
	env = next;
	configureLimits(next);
	KEEP_CHAT_SEND = env.KEEP_CHAT_SEND || 'unsent';
	KEEP_CHAT_UNSENT_RETRIES = readMsEnv('KEEP_CHAT_UNSENT_RETRIES', 5);
	KEEP_CHAT_LAST_BATCHES = Math.max(1, readMsEnv('KEEP_CHAT_LAST_BATCHES', 2));
	AIMODE_URL = env.AIMODE_URL || 'https://www.google.com/aimode';
	COMPLETION_TIMEOUT_MS = readMsEnv('COMPLETION_TIMEOUT_MS', 600000);
	COMPLETION_IDLE_TIMEOUT_MS = readMsEnv('COMPLETION_IDLE_TIMEOUT_MS', 120000);
	LONG_ANSWER_CHARS = readMsEnv('LONG_ANSWER_CHARS', 3000);
	LONG_ANSWER_STABLE_FACTOR = Math.max(1, readMsEnv('LONG_ANSWER_STABLE_FACTOR', 3));
	PAGE_LOAD_TIMEOUT_MS = readMsEnv('PAGE_LOAD_TIMEOUT_MS', 50000);
	UI_WAIT_TIMEOUT_MS = readMsEnv('UI_WAIT_TIMEOUT_MS', 30000);
	READY_SIGNAL_STABLE_MS = readMsEnv('READY_STABLE_MS', 2500);
	CHUNK_THRESHOLD_CHARS = readMsEnv('CHUNK_THRESHOLD_CHARS', 0);
	CHUNK_SIZE_WORDS = Math.max(50, readMsEnv('CHUNK_SIZE_WORDS', 600));
	CHUNK_INTERVAL_MS = readMsEnv('CHUNK_INTERVAL_MS', 3500);
	CHUNK_END_KEYWORD = env.CHUNK_END_KEYWORD || '<<END_OF_MESSAGE>>';
	TOO_LONG_ACTION = env.TOO_LONG_ACTION || 'resend';
	TOO_LONG_PATTERN = env.TOO_LONG_PATTERN || 'message is too long|try shortening it';
	CHUNK_MAX_CHARS = readMsEnv('CHUNK_MAX_CHARS', 0);
	NEW_THREAD_BUTTON_TIMEOUT_MS = readMsEnv('NEW_THREAD_BUTTON_TIMEOUT_MS', 8000);
	FALLBACK_STABLE_MS = readMsEnv('FALLBACK_STABLE_MS', 12000);
	SESSION_EXPIRED_RETRIES = readMsEnv('SESSION_EXPIRED_RETRIES', 1);
	SESSION_NOTICE_PATTERN = env.SESSION_NOTICE_PATTERN || 'session (?:has )?timed out';
	SESSION_REFRESH_ATTEMPTS = readMsEnv('SESSION_REFRESH_ATTEMPTS', 2);
	SESSION_AUTOSEND_WAIT_MS = readMsEnv('SESSION_AUTOSEND_WAIT_MS', 15000);
	LIMIT_BROWSER_RESETS = readMsEnv('LIMIT_BROWSER_RESETS', 1);
	LIMIT_BLOCK_REQUESTS = String(env.LIMIT_BLOCK_REQUESTS ?? '').toLowerCase() === 'true';
	CAPTCHA_SOLVE_TIMEOUT_MS = readMsEnv('CAPTCHA_SOLVE_TIMEOUT_MS', 300000);
	CAPTCHA_RESEND_ATTEMPTS = readMsEnv('CAPTCHA_RESEND_ATTEMPTS', 3);
	DEBUG_ANSWER = String(env.DEBUG_ANSWER ?? '').toLowerCase() === 'true';
	GENERATION_ERROR_PATTERN =
	env.GENERATION_ERROR_PATTERN || "something went wrong.{0,80}(?:ai response wasn'?t generated|wasn'?t generated)";
	NO_RESPONSE_PATTERN =
	env.NO_RESPONSE_PATTERN || 'no response available for this search(?:.{0,40}try asking something else)?';
	FAILED_GENERATION_PATTERN = `${GENERATION_ERROR_PATTERN}|${NO_RESPONSE_PATTERN}`;

try {
	generationErrorRegex = new RegExp(FAILED_GENERATION_PATTERN, 'i');
} catch {
	generationErrorRegex = /something went wrong.{0,80}ai response wasn'?t generated|no response available for this search/i;
}
	GENERATION_ERROR_RETRIES = readMsEnv('GENERATION_ERROR_RETRIES', 5);
	GENERATION_ERROR_FINAL_RETRIES = readMsEnv('GENERATION_ERROR_FINAL_RETRIES', 10);
	STEER_HANDOFF_TTL_MS = readMsEnv('STEER_HANDOFF_TTL_MS', 15000);
	STEER_PAUSE_MAX_MS = readMsEnv('STEER_PAUSE_MAX_MS', 25000);
}
configureEngine();

const HISTORY_PROMPTS = 5;
// A repeated run is only left out when it is at least this long, so stray lines like "}" are never dropped.
const MIN_REPEAT_CHARS = 200;
const MAX_RETRY_TAIL_CHARS = 4000;

function retryTail(lines, maxChars = MAX_RETRY_TAIL_CHARS) {
	const kept = [];
	let length = 0;
	for (let i = lines.length - 1; i >= 0; i -= 1) {
		const line = lines[i];
		const addedLen = line.length + (kept.length > 0 ? 1 : 0);
		if (kept.length > 0 && length + addedLen > maxChars) break;
		kept.unshift(line);
		length += addedLen;
	}
	const joined = kept.join('\n');
	if (joined.length <= maxChars) return joined;
	const sliced = joined.slice(-maxChars);
	const boundary = sliced.search(/\s/);
	return boundary > 0 && boundary < 200 ? sliced.slice(boundary + 1) : sliced;
}

/** `prompt` without the runs of lines found, word for word, in text already sent to this chat. */
export function unsentText(history, prompt) {
	const old = history.flatMap((text) => [...text.split('\n'), null]);
	const where = new Map();
	old.forEach((line, i) => where.get(line)?.push(i) ?? where.set(line, [i]));

	const lines = prompt.split('\n');
	const out = [];
	let added = false;
	for (let i = 0; i < lines.length; ) {
		let run = 0;
		for (const start of (where.get(lines[i]) ?? []).slice(-50)) {
			let length = 0;
			while (i + length < lines.length && old[start + length] === lines[i + length]) length += 1;
			run = Math.max(run, length);
		}
		if (run && lines.slice(i, i + run).join('\n').length >= MIN_REPEAT_CHARS) {
			out.push('[unchanged text, already sent above]');
			i += run;
		} else {
			added ||= lines[i].trim() !== '';
			out.push(lines[i]);
			i += 1;
		}
	}
	// An exact retry has nothing new: repeat the end on a line/word boundary so there is still a question to answer.
	return added ? out.join('\n') : retryTail(lines);
}

const inkOf = (text) => text.replace(/\s+/g, '').length;

/**
 * For a chat that already holds `previous`: keep only the last `lastN` batches of `prompt`,
 * or more when the text added since `previous` would not fit in them (nothing new is ever dropped).
 */
export function tailPlan(plan, previous, prompt, lastN) {
	const fullCount = plan.parts.length;
	if (!plan.isChunked) return { ...plan, fullCount };
	let common = 0;
	while (common < previous.length && previous[common] === prompt[common]) common += 1;
	const added = inkOf(prompt.slice(common));
	let count = 0;
	let covered = 0;
	while (count < fullCount && (count < Math.max(1, lastN) || covered < added)) {
		count += 1;
		covered += inkOf(plan.parts[fullCount - count]);
	}
	const parts = plan.parts.slice(fullCount - count);
	parts[0] = `(This continues our conversation above. It repeats the latest part of the transcript; use the whole chat as context.)\n${parts[0]}`;
	return { isChunked: parts.length > 1, parts, messages: parts, fullCount };
}
