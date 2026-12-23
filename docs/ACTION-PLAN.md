# Webapps AI — action plan (handoff)

Give this file to the next AI together with: `goal.md`, `nextsteps.md`, `docs/ARCHITECTURE.md`, `history.md`, `README.md`. Then read the code; do not rebuild from this document alone.

Workspace: `C:\Users\Lawre\Documents\Hermes\webappsai`  
Read-only references (never edit, never import at runtime, never copy secrets from):

- `C:\Users\Lawre\Documents\Hermes\copilot-proxy`
- `C:\Users\Lawre\Documents\Hermes\googleai`
- `C:\Users\Lawre\Documents\Hermes\meta-ai`

## What this project is

One Node.js process, one port, one dashboard, one browser extension.

Clients talk OpenAI (`/v1/chat/completions`, `/v1/models`) and Anthropic (`/v1/messages`) to a local gateway. The gateway routes by **model id** (no provider prefix) to Copilot, Google AI Mode, or Meta AI. Shared layers: codecs, tool-call emulation, chunking, batch steering, limiter, secrets, dashboard. Provider-specific work lives only in `src/adapters/<id>/`.

Settings are **both unified and per-provider**:

| Layer | File | Examples |
|---|---|---|
| Central | `config.json` | host, port, default model, aliases, unknown-model policy, global instructions, CORS, body limit, global pipeline defaults, which endpoints exist |
| Mini-config | `configs/<provider>.json` | enabled, model ids, limits, timeouts, modes, `promptBudgetChars`, `exposeReasoning`, pipeline overrides, provider URLs |
| Secrets (untracked) | `data/secrets.json` | gateway key, Copilot/Meta sessions, extension token. Write-only via API. Never in git, logs, or config JSON |

Unknown model names fall back to `defaultModel` and set `x-model-fallback`, unless `unknownModelPolicy: "strict"` (404). Duplicate model ids across providers are rejected.

## Current truth (v0.5, 225 tests passing last recorded)

| Piece | Status |
|---|---|
| HTTP server, dashboard static files, Host/Origin guard, CSP | Done |
| OpenAI + Anthropic codecs/sinks, tools, chunking, steering, limiter, activity | Done, SDK-tested |
| Echo adapter (local, no network) | Done, disabled by default |
| Copilot adapter (Chathub WebSocket) | Implemented + mock-tested. **Not live-verified** |
| Meta AI session capture/parse + `status()` | Done. **Transport not implemented** → `complete()` is 503 |
| Google AI Mode | Stub only → `unavailable` / `transport_not_implemented` |
| Extension (Copilot webRequest + Meta WS hook + dashboard pairing) | Code + Node tests. **Never loaded in a real browser** |
| `POST /api/providers/{id}/test` and `POST /api/test-all` | Done (real gateway path, latency, reply or error+action) |
| Dashboard UI | **Placeholder.** Raw JSON editor, paste-token panel, **no Test button**, no playground, no pairing handshake, no activity, no forms |
| Supervisor / `POST /api/restart` | Missing (port change needs a manual restart) |
| File uploads | Out of scope forever |

Shipped `config.json` currently has `"defaultModel": "google-ai-mode"` while Google is a stub. Any client that omits a real model id will 503 until that default is changed or Google is implemented.

Dashboard never calls `/api/providers/*/test`. That is why the user cannot see which providers respond.

## Rules for any implementing AI

1. Smallest change that satisfies the task. ESM, 2-space indent, named constants, comments explain why.
2. Do not modify the three reference repos. Copy protocol code out; never copy `.env`, `.metaai-session.json`, `capture.har`, or any `data/`.
3. Credentials only through `SecretsStore` → `data/secrets.json`. Config files that look like secrets must be rejected.
4. `npm test` before and after each batch. One regression test per bug. `node --test`.
5. A provider is not “working” until a **live** request through that provider’s own session succeeded. Record only observed results in `history.md`.
6. End of batch: update `nextsteps.md` + `history.md`. Do not invent live results.
7. Vanilla dashboard: no build step, no CDN, CSP `default-src 'self'`. Bundle fonts locally with licence if you add any. Light and dark. Keyboard + screen-reader.
8. One user per install. Public GitHub: nothing committed may contain credentials.

## Recommended sequence

Do not start Meta or Google until Batch 5 is usable: the user cannot tell what works without a Test UI, and echo + Copilot (once a session is captured) already exercise the gateway.

```
Batch 5  Dashboard v2          ← NEXT (user-facing; APIs exist)
Batch 5b First real-browser pass of the extension (pairing + Copilot capture)
Batch 6  Meta AI WebSocket transport
Batch 7  Google AI Mode Playwright adapter
Batch 8  Live matrix, hardening, GitHub polish
```

If the user asks to reverse 6/7, keep the adapter contract identical so the dashboard does not care.

---

## Batch 5 — Dashboard v2

**Goal:** a developer running a local tool can see provider state, send a test message, pair the extension, change settings as forms, and try a playground — without editing JSON.

Audience: one developer on localhost. Memorable idea: **a status board for three unofficial web-app backends**, not a generic “AI chat product”.

### Pages / panels (single HTML app is fine; hash or tabs)

1. **Overview**
   - Card per provider: `state` (`ready` / `needs_auth` / `degraded` / `unavailable` / `disabled`), `detail`, `action`, enable toggle, **Test** button.
   - Test result on the card: ok/fail, latency ms, truncated reply or error + action.
   - **Test all providers** → table of the `/api/test-all` payload.
   - Extension: connected / not detected / pairing pending. Copyable base URLs for OpenAI and Anthropic plus a Claude Code snippet (`ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`).
   - Enable **echo** from the card so a first-run user can prove the pipeline without any web-app login.

2. **Extension pairing**
   - On load, `postMessage({ source: 'webappsai-dashboard', type: 'hello' })`.
   - If `{ source: 'webappsai-extension', type: 'ready' }` arrives, `GET /api/extension-token` then `{ type: 'pair', token }`.
   - If no reply: install steps from `docs/EXTENSION.md`. Do not make token-paste the primary path.
   - Manual Copilot token paste stays under Advanced only.

3. **Playground**
   - Model picker (from `/v1/models`), optional system prompt, stream on/off, OpenAI vs Anthropic, reasoning toggle.
   - Stream the reply; show model used, `x-model-fallback`, latency, token estimate, `x-session-id`.
   - Copy-as-curl.

4. **Models and routing**
   - Default model, unknown-model policy, aliases table, endpoint URLs.

5. **Settings as forms** (not a JSON textarea)
   - Server: host, port (show “restart required”).
   - Gateway key: set / clear (never display the value).
   - Per-provider: enabled, limits, timeouts, modes, prompt budget, instructions, reasoning exposure, chunking, steering, CORS origins.
   - Surface `ConfigError` messages from the API.
   - Raw JSON editor only under **Advanced**.

6. **Activity + steering**
   - Table from `GET /api/activity`.
   - Active sessions + `POST /api/steer` panel (session id from playground header or activity).

7. **Restart**
   - Port `googleai/supervisor.js` (exit code 75) and add `POST /api/restart` so a port change can apply from the page.

### Implementation notes

- Keep formatters / settings-diff / alias parsing in modules under `public/` or `src/` that `node:test` can import. The implementing environment may not render the UI; tests must cover logic + HTML structure. The user does the first visual pass.
- Wire Test buttons to existing `POST /api/providers/{id}/test` and `POST /api/test-all`. Do not reimplement testing in the browser.
- Do not add a JS framework or a bundler.

### Done when

- User can Test echo (after enabling) and see a reply.
- User can Test Copilot/Meta/Google and see an honest error with an action (auth, capture, not implemented).
- JSON editor is not the main settings UI.
- Extension pairing handshake is in the page (even if the extension is not loaded yet, the empty state is correct).

---

## Batch 5b — Extension in a real browser

Load `extension/` unpacked in Chrome/Edge on the user’s machine. Follow `docs/EXTENSION.md` first-run checklist. Record pass/fail in `history.md`. Fix only what the live run proves is broken (manifest `wss://` permissions, MAIN-world timing on meta.ai, pairing origin).

---

## Batch 6 — Meta AI transport

Session ingest already exists (`src/adapters/metaai/{protobuf,frames,session}.js`). Remaining work is the WebSocket conversation.

Copy from `meta-ai/metaai-openai-server.js` (approx. lines 268–946: varint/frames/`runConversation`; 948–1260 tool prompt pieces → shared `src/protocol/tools.js`; 1273–1340 thinking-tag emulation **only for logged-out** sessions).

Follow Copilot’s Batch 3 pattern:

- Protocol in `src/adapters/metaai/`
- Injectable socket + URL so tests use a mock WS server
- `ingestSession` already gives dashboard + `/extension/session` once `acceptsSession` is true
- `status()` already distinguishes needs_auth vs captured-but-no-transport; after this batch it must become `ready` when a session exists
- Errors as `ProviderError`
- Mock-server tests + gateway-level tests + token-leak + abort tests
- Set `chunking.ackPattern` for Meta (`OK`) in `configs/metaai.json`

Logged-in native reasoning (`chunk.5`) is opt-in (`exposeReasoning` / client thinking flag) and must never be logged raw (it can contain account PII). See `meta-ai/META_AI_HANDOFF.md`.

Do not guess: other modes besides `mode_thinking`; token lifetime; whether cookies are required. Ask for a fresh capture if the existing one is insufficient. Never commit HARs.

---

## Batch 7 — Google AI Mode adapter

Port from `googleai/`: `aimodeClient.js`, `selectors.js`, `usageLimit.js` → `src/adapters/googleai/`. Import Playwright lazily (`optionalDependencies` or documented extra install) so `npm start` works without it.

- Persistent profile: `data/browser/google/` (gitignored)
- `status()` must surface CAPTCHA (`/sorry/`) and usage-limit with an `action`
- Keep Google’s automatic steering/handoff **inside this adapter**; do not merge with `/api/steer` until live-verified
- Fake-DOM tests from `googleai/test/steer.test.mjs`
- Leave a transport interface so an extension-driven Google path can be added later
- Carry unverified items from `googleai/HANDOFF.md` into `history.md` (selectors drift, simulated streaming, message-too-long lives outside the reply node)

---

## Batch 8 — Hardening and release

Live matrix **per provider** (write only what was observed):

non-stream, stream, tool call, tool-result continuation, reasoning, long chunked prompt, no auth, expired auth

Then: queue/timeout tuning, graceful shutdown, log redaction (no tokens or prompts), LICENSE (owner decides), CI `npm test`, README screenshots, security note.

Also: TTL/caps on `src/extension/bridge.js`; per-provider `wrapPart` / ack wording; document that every API call may create a new conversation in the user’s web-app history.

---

## API the dashboard must use (already in `src/server.js`)

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/health` | host, port, defaultModel, providers[].state/detail/action/acceptsSession, extension |
| GET/POST | `/api/config` | central + provider JSON (POST validates) |
| POST | `/api/default-model` | `{ model }` |
| GET/POST | `/api/secrets` | write-only fields |
| GET | `/api/extension-token` | pairing |
| POST | `/api/providers/{id}/session` | ingest captured session |
| POST | `/api/providers/{id}/test` | `{ prompt?, model?, timeoutMs? }` → `{ ok, latencyMs, reply, error }` |
| POST | `/api/test-all` | same, array `results` |
| GET | `/api/activity` | ring buffer, includes `origin: dashboard-test` |
| GET | `/api/sessions` | for steering |
| POST | `/api/steer` | chunked-request steering |
| POST | `/v1/chat/completions` | OpenAI |
| POST | `/v1/messages` | Anthropic |
| GET | `/v1/models` | list |

Add in Batch 5: `POST /api/restart` (with supervisor).

---

## Suggested file work per batch

**Batch 5:** `public/index.html`, `public/app.js` (split modules), `public/styles.css`, tests for HTML landmarks + settings diff; `supervisor.js`; restart route in `src/server.js`.

**Batch 6:** `src/adapters/metaaiAdapter.js`, `src/adapters/metaai/*.js`, `test/mocks/metaai.js`, `test/meta*.test.js`, `configs/metaai.json` ack pattern.

**Batch 7:** `src/adapters/googleaiAdapter.js`, `src/adapters/googleai/*.js`, Playwright optional dep, `test/googleai*.test.js`, `configs/googleai.json`.

Do not “finish” Google or Meta by returning canned text. `status()` and Test must stay honest.

## Out of scope

- Uploads (`/v1/files` stays 404)
- Multi-user / multi-tenant
- Rewriting Copilot (already ported)
- Merging the three old dashboards; they remain references
- Real provider token counts (chars/4 estimates until measured)
- Enforcing `temperature` / `top_p` / `n` / `logprobs` (accepted, ignored, until a later decision)
