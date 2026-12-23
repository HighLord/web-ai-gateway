# Architecture

## Layers

Every provider used to ship three layers glued together. This project separates them:

1. **Transport** (provider specific): SignalR WebSocket for Copilot, Playwright browser automation for Google AI Mode, protobuf WebSocket for Meta AI. Lives in `src/adapters/<provider>/`.
2. **Compat** (shared): OpenAI and Anthropic request parsing, prompt rendering, tool-call emulation, streaming sinks, per-dialect errors.
3. **Shell** (shared): dashboard, settings, secrets, auth, extension bridge.

An adapter's only job is: send text, stream text back.

```
clients -> HTTP server (guard, auth, body limit) -> dialect codec -> model router
        -> prompt pipeline (tools, chunking, steering) -> adapter -> transport
        <- output sinks (OpenAI SSE / Anthropic SSE / JSON, per-dialect errors) <-
```

## Files today (v0.6)

| Path | Role |
|---|---|
| `src/server.js` | HTTP routing, auth, guard, admin API, extension API |
| `src/core/gateway.js` | `runCompletion`: route -> render prompt -> limiter -> chunking -> adapter -> tool parsing -> sink. `prepareRequest` is shared with `count_tokens` |
| `src/core/limiter.js` | `RequestLimiter` (concurrency, spacing, queue) and per-provider `LimiterRegistry` |
| `src/core/activity.js` | metadata-only request log (ring buffer, `/api/activity`) |
| `src/errors.js` | `ProviderError`, `RequestError`, per-dialect error bodies, `Retry-After` |
| `src/protocol/codecs.js` | OpenAI and Anthropic request -> canonical request |
| `src/protocol/tools.js` | shared tool-call emulation: streaming parser, budgeted prompt renderer (ported from the Copilot proxy) |
| `src/protocol/sinks.js` | canonical events -> OpenAI JSON/SSE or Anthropic JSON/SSE; lazy start so early errors keep real HTTP status |
| `src/adapters/` | `baseAdapter.js` (contract), `echoAdapter.js`, `copilotAdapter.js` + `copilot/`, `metaaiAdapter.js` + `metaai/` (WebSocket transport), `googleaiAdapter.js` + `googleai/` (Playwright, lazy import), `index.js` registry |
| `src/router.js` | exact id -> alias -> default-model fallback; pipeline option merge |
| `src/configLoader.js`, `src/secretsStore.js` | validated config; write-only credentials in `data/secrets.json` |
| `src/http/` | `guard.js` (Host/Origin), `body.js` (size limit), `staticFiles.js` |
| `src/pipeline/` | `promptChunker.js`, `batchSteering.js` |
| `src/core/providerTest.js` | send one test message through the real gateway path and report ok / latency / reply / error |
| `src/extension/bridge.js` | `ExtensionTracker`: bounded record of which extensions are connected and what they last captured |
| `src/supervisor.js`, `src/restart.js` | dashboard restart (exit 75) |
| `extension/` | MV3 extension: `lib/` (pure capture, pairing, client, popup text), `content/` (dashboard pairing, Meta page hook and relay), `background.js` (chrome wiring) |
| `public/` | dashboard v2: Overview Test, playground, settings forms |
| `test/` | `node:test` suites incl. `mocks/chathub.js`, `mocks/metaai.js`, `copilot*.test.js`, `meta*.test.js`, `googleai*.test.js`, `sdk.test.js` and `contract.js` |

## Request flow

1. `codecs` turn the request into the canonical form (system, messages, tools, tool choice).
2. `router` picks the model (exact, alias, or default fallback). `tools.renderPrompt` builds the one prompt string, honouring the provider's `promptBudgetChars`.
3. The provider's limiter admits the request (or answers `429 queue_full`).
4. The prompt is optionally chunked; intermediate parts must be acknowledged, only the final part's output reaches the caller.
5. The adapter streams through `hooks.onText` / `hooks.onReasoning` (or returns text, which the gateway replays in word-sized pieces).
6. `createToolCallParser` turns `<tool_call>` blocks into structured calls; the sink writes them in the caller's dialect.
7. A client disconnect aborts the adapter through its `AbortSignal`; the request is logged as `aborted`.

## Session ingest

An adapter may implement `ingestSession(input)` returning the secrets to store (and throwing `RequestError` on bad input). The gateway exposes it as `POST /api/providers/{provider}/session` (dashboard) and `POST /extension/session` (extension, token-guarded; also `POST /extension/heartbeat`), and reports `acceptsSession` in `/api/health`.

## Rules that tests enforce

- Config files never hold credentials or the `[configured]` placeholder.
- Credentials are write-only through the API.
- Chunking and steering are independent switches.
- Static files cannot escape `public/`; Host and Origin headers are checked; bodies are size-limited.
- Unknown model names fall back to the default model and say so in `x-model-fallback`.
- Both dialects stream, call tools, report usage and errors in their own formats, verified with the vendor SDKs.
- Provider tokens never appear in errors, logs, responses or config files.
- Every adapter passes `test/contract.js`; new adapters add a mock transport and run it.

## Adapter contract (implemented in `src/adapters/baseAdapter.js`)

```js
export const adapter = {
  id: 'copilot',
  capabilities: { nativeStreaming: true, reasoning: 'status', maxConcurrency: 3 },
  models(config) {},                       // [{ id, displayName, mode }]
  status(config, secrets) {},              // { state: 'ready'|'needs_auth'|'degraded'|'unavailable', detail, action }
  async complete(req, hooks, signal) {},   // hooks: { onText(delta), onReasoning(delta) } -> { text }
  async dispose() {},
};
```

Adapters throw `ProviderError { status, type, code, message, retryAfterSec, action }`; the gateway maps it per dialect.
