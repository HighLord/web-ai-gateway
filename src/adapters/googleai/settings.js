/** Google settings. `env` is the name the original wrapper used; `path` is the key in configs/googleai.json. */
export const GOOGLE_GROUPS = [
  { id: 'google-keep', title: "Chats and batches", help: "All batches of a request always go into one chat.", rows: [
    ["KEEP_CHAT_OPEN", "keepChatOpen", "toggle", false, "Keep one chat open", "Reuse the same chat across requests until you close its tab. Only the newest batches are sent; after you close it, the next request resends everything into a new chat."],
    ["KEEP_CHAT_SEND", "keepChatSend", "select", "unsent", "Follow-ups send", "unsent: only text this chat has not received. last_batches: the last batches of the whole prompt."],
    ["KEEP_CHAT_UNSENT_RETRIES", "keepChatUnsentRetries", "number", 5, "Retries for unsent follow-ups", "How many times to retry a failed unsent continuation (e.g. \"no response available for this search\") with a random header. 0 = no retries."],
    ["KEEP_CHAT_LAST_BATCHES", "keepChatLastBatches", "number", 2, "Batches sent per follow-up", "Only with last_batches. More are sent if the new text does not fit, so nothing is lost."],
    ["CHUNK_ON", "overrides.chunking.enabled", "toggle", true, "Split long prompts into batches"],
    ["CHUNK_THRESHOLD_CHARS", "overrides.chunking.thresholdChars", "number", 6000, "Split above (characters)"],
    ["CHUNK_SIZE_WORDS", "overrides.chunking.wordsPerPart", "number", 1800, "Words per batch", "Minimum 50."],
    ["CHUNK_MAX_CHARS", "overrides.chunking.maxChars", "number", 17000, "Max characters per batch", "0 = no cap."],
    ["CHUNK_INTERVAL_MS", "overrides.chunking.delayMs", "number", 3500, "Pause between batches (ms)"],
    ["CHUNK_END_KEYWORD", "overrides.chunking.endKeyword", "text", "<<END_OF_MESSAGE>>", "End keyword"],
    ["STEER_ENABLED", "overrides.batchSteering.enabled", "toggle", true, "Steering", "A follow-up message can redirect a running batch. Pausing is off while a chat is kept open."],
    ["STEER_HANDOFF_TTL_MS", "overrides.batchSteering.handoffMs", "number", 15000, "Steering handoff (ms)"],
    ["STEER_PAUSE_MAX_MS", "overrides.batchSteering.pauseMaxMs", "number", 25000, "Steering max pause (ms)"],
  ] },
  { id: 'google-browser', title: "Chrome", help: "Changing these restarts Chrome before the next request.", rows: [
    ["HEADLESS", "headless", "toggle", false, "Headless", "Off shows Chrome so you can sign in and solve CAPTCHAs."],
    ["INCOGNITO", "incognito", "toggle", false, "Incognito", "Temporary profile, no saved Google login."],
    ["BROWSER_CHANNEL", "browserChannel", "select", "chrome", "Browser"],
    ["BROWSER_LOCALE", "locale", "text", "en-US", "Locale"],
    ["BROWSER_TIMEZONE", "timezone", "text", "Africa/Lagos", "Timezone"],
    ["BROWSER_USER_AGENT", "userAgent", "text", "", "User agent", "Empty = browser default when headed; headless derives a headed Chrome user agent."],
    ["USER_DATA_DIR", "userDataDir", "text", "", "Profile folder", "Empty = data/browser/google/"],
    ["AIMODE_URL", "aimodeUrl", "text", "https://www.google.com/aimode", "AI Mode URL"],
    ["PAGE_LOAD_TIMEOUT_MS", "pageLoadTimeoutMs", "number", 50000, "Page load timeout (ms)"],
    ["UI_WAIT_TIMEOUT_MS", "uiWaitTimeoutMs", "number", 30000, "Prompt box timeout (ms)"],
  ] },
  { id: 'google-session', title: "Tabs, cookies and sessions", rows: [
    ["DELETE_NID_COOKIE", "deleteNidCookie", "toggle", true, "Delete NID cookie", "Master switch for the NID settings below."],
    ["NID_DELETE_MODE", "nidDeleteMode", "select", "batch", "Delete NID per", "batch: every N batches, even in the middle of a chat. chats: every N new chats, before the chat opens."],
    ["NID_RESET_EVERY_BATCHES", "nidResetEveryBatches", "number", 5, "Batches before a delete", "Only with batch. 0 = auto: count every message until Google says the session timed out, then delete just before that."],
    ["NID_RESET_EVERY_CHATS", "nidResetEveryChats", "number", 5, "New chats before a delete", "Only with chats. 0 = auto (counts messages, so it can delete during a chat)."],
    ["NID_DELETED_TEXT", "nidDeletedText", "textarea", "", "Text the AI sends after NID is deleted", "Only with batch. Paste it exactly. When it appears, NID is deleted, a new tab opens and every batch is sent again. Empty = off."],
    ["NEW_THREAD_IN_SAME_TAB", "newThreadInSameTab", "toggle", true, "New thread in same tab"],
    ["NEW_THREAD_BUTTON_TIMEOUT_MS", "newThreadButtonTimeoutMs", "number", 8000, "New thread button timeout (ms)"],
    ["KEEP_BROWSER_ON_LIMIT", "keepBrowserOnLimit", "toggle", true, "Keep browser on usage limit"],
    ["LIMIT_BROWSER_RESETS", "limitBrowserResets", "number", 1, "Browser restarts on usage limit", "When Keep browser is off."],
    ["REFRESH_ON_SESSION_TIMEOUT", "refreshOnSessionTimeout", "toggle", true, "Refresh on session timeout"],
    ["SESSION_REFRESH_ATTEMPTS", "sessionRefreshAttempts", "number", 2, "Refresh attempts"],
    ["SESSION_AUTOSEND_WAIT_MS", "sessionAutosendWaitMs", "number", 15000, "Wait for auto re-send (ms)"],
    ["SESSION_EXPIRED_RETRIES", "sessionExpiredRetries", "number", 2, "Fresh-tab retries"],
  ] },
  { id: 'google-answers', title: "Answer detection", rows: [
    ["READY_STABLE_MS", "readyStableMs", "number", 1000, "Stable after ready (ms)"],
    ["FALLBACK_STABLE_MS", "fallbackStableMs", "number", 50000, "Stable without ready (ms)", "Lower it if answers feel slow."],
    ["COMPLETION_IDLE_TIMEOUT_MS", "completionIdleTimeoutMs", "number", 500000, "Idle timeout (ms)"],
    ["COMPLETION_TIMEOUT_MS", "turnTimeoutMs", "number", 1000000, "Answer hard limit (ms)"],
    ["LONG_ANSWER_CHARS", "longAnswerChars", "number", 1000, "Long answer (characters)"],
    ["LONG_ANSWER_STABLE_FACTOR", "longAnswerStableFactor", "number", 10, "Long answer wait factor"],
    ["DEBUG_ANSWER", "debugAnswer", "toggle", false, "Debug answers"],
  ] },
  { id: 'google-notices', title: "Google notices, CAPTCHA and retries", rows: [
    ["CAPTCHA_SOLVE_TIMEOUT_MS", "captchaSolveTimeoutMs", "number", 300000, "CAPTCHA solve wait (ms)"],
    ["CAPTCHA_RESEND_ATTEMPTS", "captchaResendAttempts", "number", 3, "CAPTCHA resends"],
    ["GENERATION_ERROR_RETRIES", "generationErrorRetries", "number", 5, "Retries for a failed batch"],
    ["GENERATION_ERROR_FINAL_RETRIES", "generationErrorFinalRetries", "number", 10, "Retries for the last batch"],
    ["GENERATION_ERROR_PATTERN", "generationErrorPattern", "text", "something went wrong.{0,80}(?:ai response wasn'?t generated|wasn'?t generated)", "Failed generation pattern"],
    ["NO_RESPONSE_PATTERN", "noResponsePattern", "text", "no response available for this search(?:.{0,40}try asking something else)?", "No response pattern"],
    ["TOO_LONG_ACTION", "tooLongAction", "select", "resend", "On \"message is too long\"", "resend: send it once more, stop if rejected again. skip: ignore it and send the other batches (the last batch cannot be skipped). stop: give up at once."],
    ["TOO_LONG_PATTERN", "tooLongPattern", "text", "message is too long|try shortening it", "Too long pattern"],
    ["SESSION_NOTICE_PATTERN", "sessionNoticePattern", "text", "session (?:has )?timed out", "Session notice pattern"],
    ["SESSION_EXPIRED_PATTERN", "sessionExpiredPattern", "text", "^(?:your )?session (?:has )?timed out\\b.{0,120}$", "Session expired pattern"],
    ["LIMIT_PATTERN", "limitPattern", "text", "hit your AI Mode limit|come back at\\s+[^\\n]{0,30}to continue", "Usage limit pattern"],
    ["LIMIT_BLOCK_REQUESTS", "limitBlockRequests", "toggle", false, "Block until limit resets"],
    ["LIMIT_FALLBACK_PAUSE_MS", "limitFallbackPauseMs", "number", 3600000, "Fallback block (ms)"],
    ["LIMIT_PAUSE_BUFFER_MS", "limitPauseBufferMs", "number", 60000, "Block buffer (ms)"],
    ["LIMIT_TZ_OFFSETS", "limitTzOffsets", "text", "", "Extra time zones", "NAME=minutes, comma separated."],
  ] },
  { id: 'google-api', title: "API replies, tools and streaming", rows: [
    ["INSTRUCTIONS_MODE", "instructionsMode", "select", "always", "System prompt mode", "Applies to the master and model prompts."],
    ["ANTHROPIC_ANSWER_PROBES", "answerProbes", "toggle", true, "Answer Claude Code probes locally"],
    ["MAX_TOOL_RESULT_CHARS", "maxToolResultChars", "number", 12000, "Max tool result characters"],
    ["TOOL_KEEP_TEXT", "toolKeepText", "toggle", true, "Keep text around tool calls"],
    ["STREAM_WORDS_PER_CHUNK", "streamWordsPerChunk", "number", 2, "Words per stream chunk"],
    ["STREAM_CHUNK_DELAY_MS", "streamChunkDelayMs", "number", 15, "Stream chunk delay (ms)"],
    ["STREAM_MAX_DURATION_MS", "streamMaxDurationMs", "number", 20000, "Max stream duration (ms)"],
    ["STREAM_HEARTBEAT_MS", "streamHeartbeatMs", "number", 20000, "Stream heartbeat (ms)", "0 = off."],
  ] },
];

const SELECT_OPTIONS = {
  keepChatSend: ['unsent', 'last_batches'],
  nidDeleteMode: ['batch', 'chats'],
  tooLongAction: ['resend', 'skip', 'stop'],
  browserChannel: ['chrome', 'chrome-beta', 'msedge', 'chromium'],
  instructionsMode: ['always', 'if_missing'],
};

/** Dashboard form of the table. */
export const googleSchemaGroups = () => GOOGLE_GROUPS.map(({ rows, ...group }) => ({
  ...group,
  fields: rows.map(([, path, type, , label, help]) => ({
    path, type, label, ...(help ? { help } : {}),
    ...(SELECT_OPTIONS[path] ? { options: SELECT_OPTIONS[path].map((value) => ({ value, label: value })) } : {}),
  })),
}));

/** Config object -> the string map the engine reads. */
export function engineEnv(config = {}) {
  const env = {};
  for (const { rows } of GOOGLE_GROUPS) {
    for (const [name, path, , fallback] of rows) {
      const value = path.split('.').reduce((node, key) => node?.[key], config);
      env[name] = String(value ?? fallback);
    }
  }
  if (env.CHUNK_ON === 'false') env.CHUNK_THRESHOLD_CHARS = '0';
  return env;
}
