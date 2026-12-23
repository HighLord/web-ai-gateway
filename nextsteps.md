# Next Steps

Read first: `README.md`, `goal.md`, `docs/ARCHITECTURE.md`, then `history.md`. Rules for any AI continuing this work:
1. Reference projects (copilot, googleai, metaai) are read-only sources. Copy code out of them; never edit them, and never copy `.env`, `.metaai-session.json`, `capture.har` or any `data/` folder.
2. Smallest change that satisfies the task; deliver complete files; follow the existing style (ESM, 2-space indent, named constants, comments explain why).
3. Credentials only in `data/secrets.json` through `SecretsStore`. Never in config files, logs or test fixtures.
4. Run `npm test` before and after each batch. Add a regression test for every bug fixed.
5. Record only what was actually run or observed in `history.md`. A provider is not "working" until a live request through its own session succeeded.
6. At the end of each batch: update this file and `history.md`, then zip the project (without `node_modules` and `data`).

Decisions already made: one user per install; unknown model -> default model with `x-model-fallback`; Playwright first for Google (extension transport later); single port; no uploads; repo is public on GitHub, so everything committed must be safe to share.

## Batch status

- [x] **Batch 1 - Stabilise and make GitHub-safe.**
- [x] **Batch 2 - Gateway core.** Adapter contract, echo provider, codecs, sinks, tool protocol, limiter, errors, count_tokens, models/{id}; tested with the real OpenAI and Anthropic SDKs.
- [x] **Batch 3 - Copilot adapter.** Implemented and mock-tested. Needs a live check: `docs/COPILOT.md`.
- [x] **Batch 4 - Extension auto-capture + Meta session capture + provider test endpoints.** 225 tests. Extension needs a first run in a real browser: `docs/EXTENSION.md`.
- [x] **Batch 5 - Dashboard v2.** Overview Test / Test-all, playground, settings forms, extension pairing handshake, activity, supervisor restart. Vanilla JS, light/dark. Not visually reviewed in a real browser by the author.
- [x] **Batch 6 - Meta AI transport.** Mock-tested. Needs a live check with a captured session.
- [x] **Batch 7 - Google AI Mode adapter.** Playwright optional. Fake-ask tests pass. Needs `npm install playwright`, Chrome, and a signed-in profile.
- [ ] **Batch 8 - Hardening, live matrix, release polish.**

## Batch 5 - Dashboard v2 (next)
The current `public/` dashboard is an interim placeholder and the user rated it poor. Requirements stated by the user: real settings pages (no raw config editor as the main way), a way to send a test message to each provider and see which respond and which work, no token pasting for Copilot or Meta (the extension pairs itself).
- [ ] Read `/mnt/skills/public/frontend-design/SKILL.md` if available and write a short design plan first (purpose, audience: a developer running a local tool, one memorable idea, type and colour choices). Vanilla JS ES modules, no build step, no external requests (CSP is `default-src 'self'`; bundle any fonts locally with their licence file). Light and dark. Keyboard and screen-reader friendly.
- [ ] Overview: a card per provider (state, detail, `action`, enable toggle, **Test** button showing latency and reply or the error), **Test all providers** with a results table, extension status (connected / not detected / pairing), copyable base URLs for OpenAI and Anthropic clients with a Claude Code snippet.
- [ ] Extension pairing: on load the page posts `{ source: 'webappsai-dashboard', type: 'hello' }`; if `{ source: 'webappsai-extension', type: 'ready' }` comes back, fetch `/api/extension-token` and post `{ ..., type: 'pair', token }`; show the result. If no reply, show install steps from `docs/EXTENSION.md`.
- [ ] Playground: pick any model, optional system prompt, streaming on/off, OpenAI or Anthropic format, reasoning toggle; show the reply as it streams plus model used, fallback, latency, token estimate and session id; copy-as-curl.
- [ ] Models and routing: default model, unknown-model policy, aliases table, endpoint URLs.
- [ ] Settings as forms (server port and host, gateway key set/clear, per-provider limits, timeouts, modes, prompt budget, instructions, reasoning exposure, chunking and steering, CORS origins) with validation messages from the API and a clear "restart required" notice. Raw JSON editor only under Advanced.
- [ ] Restart support: a supervisor (see `googleai/supervisor.js`, exit code 75) and `POST /api/restart`, so a port change can be applied from the page.
- [ ] Activity table (`/api/activity`) and the active-sessions steering panel.
- [ ] Keep logic in plain modules that Node tests can import (formatters, settings diff, alias parsing); I could not render the UI in a browser in the sandbox, so tests must cover the logic and the HTML structure, and the first real look at it needs the user.

## Batch 6 - Meta AI transport
Session capture, parsing and `status()` already exist (`src/adapters/metaai/`). What remains is the WebSocket transport: port `metaai/metaai-openai-server.js` lines ~395-946 (frame handling, `runConversation`, chat request builder, reasoning), plus the Meta tool prompt pieces into the shared tool protocol.
Follow the pattern Batch 3 set (read `docs/COPILOT.md`, `src/adapters/copilotAdapter.js`, `src/adapters/copilot/`, `test/mocks/chathub.js`, `test/copilot*.test.js`): protocol code in `src/adapters/metaai/`, injectable socket and URL so a mock server can stand in for Meta, `ingestSession(input)` for session capture (it gives you the dashboard panel and `/extension/session` for free once `acceptsSession` is true), `status()` with `needs_auth` and an `action`, errors as `ProviderError`, a mock-server test file plus a gateway-level test file, token-leak and abort tests, and mutation-check the security-relevant behaviours.
- [ ] Extract from `metaai/metaai-openai-server.js`: protobuf helpers and frames (lines ~268-946: `encodeVarint` ... `runConversation`) into `src/adapters/metaai/{proto,gateway,session}.js`. Tool prompt pieces (lines ~948-1260) go to the shared tool protocol; thinking-tag emulation (lines ~1273-1340) stays in the adapter for logged-out sessions only.
- [ ] Session import without committing anything: dashboard upload of a HAR parsed in memory, or extension capture. Never persist the HAR.
- [ ] Native reasoning on logged-in sessions is opt-in and never logged raw.
- [ ] Meta uses `OK` as chunk acknowledgement: set `chunking.ackPattern` and the wrapper wording in `configs/metaai.json`.
- [ ] Offline decode tests using synthetic frames; live checks only with a user session.
Unknown (ask the user for a capture): modes other than `mode_thinking`, token lifetime, whether cookies are required.

## Batch 7 - Google AI Mode adapter
- [ ] Port `googleai/aimodeClient.js` (2,813 lines), `selectors.js`, `usageLimit.js` to `src/adapters/googleai/`; import Playwright lazily so the app runs without it (`optionalDependencies` or documented `npm i playwright`). Keep the browser profile in `data/browser/google/`.
- [ ] Surface CAPTCHA and usage-limit state on the provider `status()` with an `action`.
- [ ] Keep googleai's automatic steering/handoff inside this adapter (it is coupled to tab handoff). Do not unify with the explicit steer endpoint until verified live.
- [ ] Tests: fake-DOM tests ported from `googleai/test/steer.test.mjs`. Google's own HANDOFF lists unverified items; carry those caveats into history.md.
- [ ] Keep a transport interface so an extension-driven Google transport can be added later.

## Batch 8 - Hardening and release
- [ ] Live matrix per provider: non-stream, stream, tool call, tool-result continuation, reasoning, long chunked prompt, no auth, expired auth. Write only observed results.
- [ ] Per-provider queue and timeout tuning; graceful shutdown; log redaction check (no tokens or prompts in logs).
- [ ] GitHub: choose a LICENSE (the owner must decide; none is included), add CI running `npm test`, screenshots in README, issue templates, security note.

## Known gaps from Batch 2 (decide when relevant)
- `max_tokens`, `stop`, `temperature`, `top_p`, `n`, `logprobs` are accepted and ignored. Decide whether to enforce `max_tokens` by truncating (stop reason `max_tokens` / `length`).
- Images are replaced with a text placeholder; PDFs and other blocks are dropped.
- Token counts are chars/4 estimates everywhere (usage, count_tokens).
- `promptBudgetChars` is unset for all providers (no known limit). Measure each provider's real limit during its batch and set it in `configs/<provider>.json`.
- Steering requires the client to know the session id: send your own `x-session-id`, or read `/api/sessions` in the dashboard. Streaming responses expose `x-session-id` in the first bytes.
- Tool prompt language is English-only.

## Known gaps from Batch 3
- Live Copilot behaviour is unverified; see `docs/COPILOT.md`. Update the result-value error patterns from real observations.
- Copilot conversations created by API calls are not deleted (the original `historyClient.js` did this through a `_serverFn` endpoint whose hash changes between Copilot builds). Decide whether to port it.
- `promptBudgetChars` for Copilot is unset; find the real message-length limit during the live check.

## Known issues outside the current batch
- `src/extension/bridge.js` keeps sessions and commands in memory and has no size or age limits (unbounded growth). Add TTL and caps.
- Chunk wording (`wrapPart`) is English-only and fixed to `RECEIVED i/n`; make it configurable per provider (needed for Meta, which acknowledges with `OK`, in Batch 4).
- Every API call starts a new provider-side conversation, which may be saved in the user's account history. Document, and add optional cleanup where the reference clients support it (copilot `historyClient.js`).
