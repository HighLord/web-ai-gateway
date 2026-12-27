# Project History

## 2026-12-17 — Initial architecture and scaffolding
- User requested a single-server Node.js unification of `copilot-proxy`, `googleai`, and `meta-ai`.
- User specified a new isolated workspace in a separate directory, with the three original projects strictly read-only.
- Architecture decisions: user-set port; direct model-name routing; shared chunking/batch steering with provider overrides; unified browser extension templates; Anthropic compatibility; tool calling; no uploads; one dashboard; central plus provider-specific configuration.
- Inspected the reference projects and handoff documentation.
- `git pull` in `copilot-proxy` previously reported `Already up to date` and a clean working tree. This was performed in the earlier attempt; the original project's files were not manually edited.
- Created `package.json`, `config.json` and `configs/copilot.json`, `configs/googleai.json`, `configs/metaai.json` in the new workspace.
- A subsequent Node.js check returned `v26.12.1`. A `git status` command in the new directory returned `not a git repository`, which is expected for the new workspace.
- Earlier scaffolding erroneously wrote Markdown-formatted URLs into the Copilot and Google AI JSON configs. These need correction before live usage.

## 2026-12-17 — Core server, extension bridge, dashboard, and test suite
- Created `src/configLoader.js`, `src/router.js`, `src/pipeline/promptChunker.js`, `src/pipeline/batchSteering.js`, and `src/protocol/toolNormalizer.js`.
- Created `src/adapters/baseAdapter.js`, `src/adapters/copilotAdapter.js`, `src/adapters/googleaiAdapter.js`, and `src/adapters/metaaiAdapter.js` (returning explicit 503 unavailable errors until live provider transports are wired).
- Corrected URL strings in `configs/copilot.json` and `configs/googleai.json`.
- Created `src/extension/bridge.js` and `src/server.js` (single HTTP server on configured `host:port`, serving `/`, `/v1/models`, `/v1/chat/completions`, `/v1/messages`, `/api/health`, `/api/config`, `/api/default-model`, `/api/steer`, `/extension/*`, and rejecting `/v1/files` with 404).
- Created unified Manifest V3 extension files under `extension/` (`manifest.json`, `background.js`, `content.js`, `popup.html`, `popup.js`) and dashboard files under `public/` (`index.html`, `app.js`, `styles.css`).
- Created `test/unified.test.js` and ran `node --test test/*.test.js`: 7/7 tests passed.

## 2026-12-19 - Review and Batch 1 (stabilise skeleton, make repo GitHub-safe)
Reviewed all four projects (copilot, googleai, metaai, webappsai) in full and wrote the unification plan (layers: transport / compat / shell). Decisions recorded with the user:
- One user per install (single gateway key). Each person who downloads the repo configures their own copy.
- Unknown model names fall back to the default model (`unknownModelPolicy: default`), flagged by `x-model-fallback`; `strict` is available.
- Google AI Mode uses Playwright first; an extension-driven transport may come later behind the same adapter interface.
- The project will be published on GitHub, so no credential may ever live in a tracked file.

Corrections to earlier entries (found by inspection and by running the code):
- The earlier claim that `configs/copilot.json` URLs were corrected was wrong: `chathubBaseUrl` pointed at `/sydney/ChatHub`. It is now `wss://substrate.office.com/m365Copilot/Chathub` (the URL used by the working copilot reference).
- The extension still contained Markdown-mangled URLs in `manifest.json`, `popup.html` and `popup.js`, and defaulted to port 4040 while the server uses 8089.
- `test/unified.test.js` was missing from the uploaded zip, so the "7/7 passed" result could not be reproduced. Replaced by the suite below.

Defects reproduced before fixing, each now covered by a `REGRESSION` test:
1. Dashboard showed secrets as `[configured]` and saving wrote that text over the real token.
2. Chunking enabled with steering disabled joined the parts into one message.
3. The session id needed by `/api/steer` was never returned to the client.
4. Static serving used `startsWith(PUBLIC_DIR)`, so `/public/../public-x/file` style siblings passed.
5. `/extension/*` and `/api/*` accepted cross-site browser requests (CSRF / DNS rebinding) and extension routes needed no token.
6. Every error was OpenAI-shaped, even on `/v1/messages`; validation errors surfaced as HTTP 500.

Changes made:
- New `src/secretsStore.js`: write-only credentials in `data/secrets.json` (0600, atomic writes, refuses to overwrite a corrupt file). Gateway key moved out of `config.json`; `WEBAPPS_AI_API_KEY` overrides it. Extension token generated on first start.
- `src/configLoader.js` rewritten readable: `ConfigError` (HTTP 400), rejects credential-looking strings and the redaction placeholder in config files, validates `unknownModelPolicy`, `aliases`, `defaultModel`, `maxBodyBytes`, port 1-65535, and requires a gateway key for non-loopback hosts.
- `src/router.js`: exact id -> alias (`*` wildcard, exact beats wildcard) -> default-model fallback or strict 404.
- `src/http/`: `guard.js` (Host and Origin checks, CORS allow-list), `body.js` (size limit, 413), `staticFiles.js` (safe resolve, CSP and nosniff headers).
- `src/server.js`: per-dialect error bodies, `x-session-id` and `x-model-fallback` response headers, `/api/secrets`, `/api/extension-token`, `/api/sessions`, adapter injection for tests (`createAppServer({ adapters })`).
- `src/pipeline/*`: readable rewrites; `runBatch` now treats steering as independent of chunking and supports `ackPattern`.
- Extension: valid manifest match patterns, port 8089, extension token field, provider detection centralised in `background.js`.
- Dashboard: gateway-key prompt, credentials panel, extension token display.
- Repo: `.gitignore`, `README.md`, `docs/ARCHITECTURE.md`, `package.json` (engines >= 20, `npm test`).

Verified: `npm test` -> 80 tests, 80 pass, 0 fail (Node v22.24.0). Booted the real server: `/api/health` and `/v1/messages` answered, `data/` was created with mode 0700 and `secrets.json` with 0600. Not verified: any live provider request (all transports are still stubs); the extension was not loaded in a real browser; dashboard was not viewed in a browser.

## 2026-12-20 - Batch 2 (gateway core)
Goal: everything except real provider transports works end to end. Verified against the official `openai` (7.80.0) and `@anthropic-ai/sdk` (1.23.0) packages, added as dev dependencies used only by tests.

Changes:
- Adapter contract (`src/adapters/baseAdapter.js`): `capabilities`, `models()`, `status()` (`ready|needs_auth|degraded|unavailable`, with `action`), `complete(request, hooks, signal)`, `dispose()`. Stubs migrated; Copilot and Meta stubs return `provider_auth_required` with an action when no session exists.
- New working `echo` adapter (disabled by default, `configs/echo.json`): lets users and tests exercise the whole pipeline without a real provider (`/error`, `/tool`, `/reasoning`, `/slow`, `/empty`).
- `src/errors.js`: `ProviderError` codes with status/type table, per-dialect error bodies, `Retry-After`.
- `src/protocol/tools.js`: ported from `copilot/src/toolProtocol.js` (CommonJS -> ESM, logic unchanged). One fix: the truncation marker in `clip()` was an empty string in the source; it now reads `[... middle omitted to fit the length limit ...]`.
- `src/protocol/codecs.js` (both dialects -> canonical request, tool_choice, response_format, images become a placeholder, malformed tool arguments tolerated) and `src/protocol/sinks.js` (real streaming SSE for OpenAI and Anthropic: role chunk, ping, thinking/text/tool_use blocks, usage, in-stream error events). Old `toolNormalizer.js` and its stream writers removed.
- `src/core/gateway.js`: single orchestrator. Streaming is real when the adapter calls `onText`; otherwise the finished answer is replayed in word pieces. Empty answers become `502 empty_answer`. Client disconnect aborts the adapter (`AbortSignal`).
- `src/core/limiter.js` (ported from `googleai/requestLimiter.js`): per-provider concurrency, spacing, queue; `429 queue_full` with `Retry-After`. Limits come from `configs/<provider>.json` `limits`.
- New endpoints: `POST /v1/messages/count_tokens`, `GET /v1/models/{id}`, Anthropic-shaped model list when `anthropic-version` is sent, `GET /api/activity`.
- Config: global `instructions`, per-provider `limits`, `promptBudgetChars`, `instructions`, `exposeReasoning` (all validated). Shipped defaults are guarded by a test.
- Dashboard: readable provider status (state plus action) instead of raw JSON.

Verified: `npm test` -> 143 tests, 143 pass (Node v22.24.0), including 14 tests driving the real SDKs through streaming, usage, tool call and tool-result continuation, thinking blocks, typed errors, `count_tokens`, models, wrong API key, and client abort. Real server boot smoke test: enabled echo through the dashboard API, then curl on OpenAI and Anthropic endpoints returned correct bodies, headers (`x-model-fallback`, `x-session-id`) and event sequence.
Found and fixed during the batch: the secrets store rejected the new `echo` scope (500 on `/api/health`); an abort test asserted an error the OpenAI SDK intentionally swallows; a smoke test left the shipped config modified (restored, and a test now guards it).

Not verified: any real provider request; Claude Code itself (only the SDKs it is built on); token counts are estimates (chars/4); `max_tokens`, `stop`, `temperature`, `top_p` and `n` are accepted but ignored; images are replaced by a text placeholder; chunking and steering have only been tested against fake and echo adapters.

## 2026-12-20 - Batch 3 (Copilot adapter)
Ported the working Chathub client from `copilot/src/copilotClient.js` (+ `config.js` constants, `identity.js`, mode definitions from `defaults.js`, error handling ideas from `compatApi.js`) into `src/adapters/copilot/` and `src/adapters/copilotAdapter.js`. Details and decisions are in `docs/COPILOT.md`.

Changes:
- `client.js`: same protocol logic (handshake, ping, `chat` invocation, `writeAtCursor`/cursor/final message handling, progress messages, idle timeout that restarts on every non-ping frame, upgrade-rejection body capture). Differences from the original: ESM; injectable WebSocket class and base URL (for the mock); typed failure kinds; no debug frame logger; no agent mode; no conversation deletion; token scrubbed from all error text and the `ws` constructor error replaced.
- Adapter: session check (missing / expired), mode and tone selection from `configs/copilot.json` (`modes`, `defaultMode`), Copilot code sandbox, memory and web-search plugin always disabled (as the original's API path did), error mapping (`session_expired`, `usage_limit_reached`, `captcha_required`, `timeout`, `provider_error`), progress messages as reasoning, abort support.
- Session handling: `ingestSession` reads oid/tid/exp/email from a JWT; encrypted `copilot.com` tokens need oid/tid and get an assumed 1 hour lifetime. New routes `POST /api/providers/{provider}/session` and `POST /extension/session`; health reports `acceptsSession`. Secrets store accepts `expiresAt` and `capturedAt`.
- Config: `modes`, `defaultMode`, `chathubBaseUrl` (must be `ws(s)://`) validated; removed the unused `defaultSource`.
- Dashboard: "Connect a provider session" panel.
- Server: graceful shutdown (idle keep-alive connections closed at once, the rest after 500 ms).
- Tests: `test/mocks/chathub.js` is a real WebSocket server speaking Chathub's SignalR framing with scenario functions; `copilot.test.js` (25) covers streaming variants, request frame contents, copilot.com identity, mode overrides, every error mapping, timeout, abort, token-leak safety, status, session parsing; `copilot.gateway.test.js` (13) drives the real server end to end over HTTP in both dialects (tools, reasoning, errors, limits, abort, session endpoints, activity).

Bugs found by the new tests and fixed: an already-aborted signal opened a socket and then crashed on an unhandled `error` event (abort is now checked before any socket exists).
Test-harness findings: the mock's 10 s silence timer kept the process alive (suite 28 s -> 9 s once unref'd); `server.close()` waited on keep-alive sockets (fixed in `stop()`).
Mutation check: deliberately removing (a) the empty `plugins` override, (b) the code-sandbox/memory option removal, (c) token scrubbing each made the suite fail, so those protections are tested for real.

Verified: `npm test` -> 183 tests, 183 pass (Node v22.24.0, about 9 s).
Not verified: anything against live Copilot. The frame handling is a faithful port and works against the mock, but the mock is written from the same understanding of the protocol. The patterns that map non-`Success` result values to error codes are guesses. Each API call leaves a conversation in the Copilot account history (no cleanup yet). No live session was available.

## 2026-12-21 - Batch 4 (extension auto-capture, Meta session capture, provider tests)
Reordered the roadmap after user feedback: sessions for Copilot and Meta AI must come from the extension, not pasted tokens, and the dashboard needs real per-provider testing. This batch does the extension and the server support; the dashboard rebuild is Batch 5; the Meta transport moves to Batch 6.

Changes:
- Extension rewritten (`extension/`, v0.5.0): Copilot capture via `webRequest` on the Chathub handshake (oid/tid read from the URL path, site from the initiator, only the Chathub path accepted); Meta capture via a MAIN-world `WebSocket.send` hook plus an isolated relay; automatic pairing with the dashboard through a `postMessage` handshake, with approval in the popup for any origin other than the default server; heartbeat every minute with retry of queued deliveries; popup with state, pairing approval and a manual fallback. Tokens are never persisted by the extension (hash only; failed deliveries held in memory-only session storage). Narrow permissions (no cookies, tabs or `<all_urls>`).
- Server: `src/extension/bridge.js` replaced. The old register/command/poll/result queue had no consumer and grew without bound; there is now a bounded `ExtensionTracker` (heartbeat plus per-provider capture outcomes, including failures) behind `POST /extension/heartbeat` and `POST /extension/session`. Health reports `extension` (connected, extensions, captures).
- Meta AI: `src/adapters/metaai/{protobuf,frames,session}.js` ported from the Meta proxy (protobuf reader/writer, framing, importer logic). `ingestSession({ url, frames })` extracts token, user id, device token, key name, mode, dpr, user agent, timezone, app id. The adapter now has real `status()` (needs_auth / signed-in vs signed-out); its transport is still not implemented. Secrets scope for Meta updated accordingly.
- Provider tests: `src/core/providerTest.js` plus `POST /api/providers/{id}/test` and `POST /api/test-all` send one message through the real gateway path (router, limiter, adapter, tool parser) and return ok, latency, reply, reasoning size, or the error with its `action`. Timeouts abort the provider call. Traffic is logged in activity with origin `dashboard-test`.
- Activity entries now carry `origin`.

Verified: `npm test` -> 225 tests, 225 pass (Node v22.24.0). The Meta parser reproduces the proven importer's output exactly, for all ten fields, on the real capture in the uploaded `metaai` project (checked ad hoc outside the repo; the capture itself is a credential and is not in the repo or tests). Content scripts run inside Node `vm` sandboxes against fake `window` and `chrome`; the Meta hook output was fed through the real server to produce a Meta session (full-chain test). Mutation checks: removing the pairing trust rule, the origin-match rule, the token-persistence rule, the Chathub-path filter or the Meta origin check each fails tests.
Test-harness finding: objects created inside a `vm` context have another `Object.prototype`, so strict deep-equality fails on identical data; sandbox output is normalised through JSON in the tests.

Not verified: loading the extension in a real browser (none available): manifest acceptance of `wss://` host permissions, service-worker lifetime, MAIN-world injection timing on meta.ai, the popup rendering. Meta frame layout beyond the single capture used for validation; Meta token lifetime. The dashboard in this version is still the interim one and does not yet pair with the extension.

## 2026-12-23 - Batches 5–7 (dashboard v2, Meta transport, Google adapter)

Dashboard (`public/`): Overview provider rows with enable + Test + Test-all, playground (OpenAI/Anthropic, stream), Models routing form (user-settable default), Settings forms, Advanced JSON, activity + steer, extension pairing `postMessage` handshake. Supervisor (`src/supervisor.js`, `POST /api/restart`, exit 75). Shipped default model set to `copilot` (was `google-ai-mode` while Google was a stub); change it under Models.

Meta AI: `src/adapters/metaai/client.js` WebSocket transport, mock server tests. `status()` is `ready` once a session is captured.

Google AI Mode: Playwright client behind `src/adapters/googleaiAdapter.js`, injectable `ask` for tests. `optionalDependencies.playwright`. Without Playwright, `complete()` is `provider_unavailable` with an install action.

Verified: `npm test` -> 289 tests, 288 pass, 1 skip (secrets-file mode on Windows). Dashboard HTML served at `/` with CSP.

Live Test endpoint (observed on 127.0.0.1:8089, prompt "Reply with exactly the word pong."):
- Copilot: ok, 5297 ms, reply `pong`
- Meta AI: first call ENOTFOUND (665 ms); retry ok, 6433 ms, reply `pong`
- Google AI Mode: after a stale Playwright context fix, ok, 12368 ms, reply started with `pong`

## 2026-12-23 — Dashboard redesign (cards, switches, per-model settings)

Replaced the dashboard with a sidebar + card layout, light/dark, and `role="switch"` toggles. Echo is hidden from the UI. Chunking is per-provider (`configs/*.json` `overrides.chunking`, including Meta `OK` wait/final notes). Settings catalog is `src/settingsSchema.js`, served at `GET /api/settings-schema`. Original Meta prefix / Google browser fields / Copilot modes imported into those JSON files (not `.env`). Extension token is shown on the Overview **Browser extension** card for first-run pairing.

Verified: `npm test` → 290 tests, 289 pass, 1 skip.

Not verified: dashboard look in a real browser; extension pairing handshake after the supervisor restart (heartbeat dropped until the page is reloaded).

## Verification policy
Record only tests actually run and responses actually observed. Do not report adapter integrations operational before completing a live request using the target provider's own session.

## 2026-12-25 - Auto NID count, saved prompt on every send, tags in Google tool calls

- NID is deleted when the Google browser starts (if deletion is on). An interval of 0 means auto: the count of messages before "session timed out" is saved in `data/googleai-nid.json`; clear it on the Google page.
- The saved system prompt is now added to every message that does not already hold it, like memory.
- Google tool calls are requested inside a code block, because tags written outside one were lost. Not verified against live Google.
- `public/index.html` was checked: all tags balance.

Verified: `npm test` -> 339 tests, 335 pass, 4 fail (the same 4 fail without these changes).
