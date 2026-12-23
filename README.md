# Webapps AI

One local gateway that exposes the **Microsoft Copilot**, **Google AI Mode** and **Meta AI** web apps through **OpenAI-compatible** (`/v1/chat/completions`) and **Anthropic-compatible** (`/v1/messages`) APIs, with a single dashboard, one port and one place for settings.

> **Status: v0.6.** One dashboard, one port, OpenAI + Anthropic APIs. Copilot, Meta AI and Google AI Mode adapters are implemented. Copilot and Meta are mock-tested (not yet live-verified). Google needs Playwright (`npm install playwright` then `npx playwright install chrome`) and a signed-in Chrome profile. Use **Test** on the dashboard to see which backends answer. Default model is user-settable (shipped default: `copilot`).

## Read this first

- This project talks to web apps through **unofficial, reverse-engineered interfaces**. They can change or break without notice, and automated use may violate the providers' terms of service. Use only your own accounts, at your own risk.
- Everything runs on **your machine**. Credentials are stored in `data/secrets.json` (owner-only permissions) and are never written to the config files, so you can commit config changes safely. `data/` is git-ignored.
- Never share `data/`, HAR captures or session files. They contain live credentials.

## Quick start

Requires Node.js 20 or newer.

```bash
git clone <your-fork-url> webapps-ai
cd webapps-ai
npm install
npm start
```

Open <http://127.0.0.1:8089> for the dashboard (Overview **Test** buttons, playground, settings forms). The default model is whatever you pick under **Models**.

Point any client at it:

```bash
# OpenAI-style
curl http://127.0.0.1:8089/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"copilot","messages":[{"role":"user","content":"Hello"}]}'

# Claude Code / Anthropic SDKs
export ANTHROPIC_BASE_URL=http://127.0.0.1:8089
export ANTHROPIC_AUTH_TOKEN=any-value-if-no-gateway-key-is-set
```

## Connect Copilot

1. Install the browser extension and open the dashboard once (see below).
2. Open Copilot and start a chat. The session is captured automatically.
3. The Copilot card should read `ready`. Models: `copilot` (think deeper) and `copilot-quick`.

Pasting a token by hand still works as a fallback (`docs/COPILOT.md`).

Tokens expire after roughly an hour; when they do, requests answer `503 session_expired` and tell you to capture a new one.

## Connect Meta AI

1. Same extension as Copilot. Open the dashboard once so it pairs.
2. Open meta.ai, sign in if you want logged-in reasoning, and send one message.
3. The Meta card should read `ready`. Model id: `meta-ai`. Click **Test**.

## Connect Google AI Mode

Google is driven by Playwright, not the extension.

```bash
npm install playwright
npx playwright install chrome
```

Keep `headless: false` in `configs/googleai.json` (the default). Start the server, click **Test** on the Google card, sign in in the Chrome window that opens, and retry. The profile is `data/browser/google/`. Model id: `google-ai-mode`.

## Try it now with the echo test provider

The built-in `echo` provider answers locally, so you can check that Claude Code, an OpenAI SDK, or any other client is wired up correctly before a real provider is connected.

1. Open the dashboard, enable **echo** on its card, then under **Models** set the default model to `echo` if you want unnamed requests to hit it.
2. Send a request:

```bash
curl http://127.0.0.1:8089/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"anything","messages":[{"role":"user","content":"hello"}]}'
# -> "Echo: hello"   (header x-model-fallback: anything)
```

Special messages for testing: `/error <code> [message]`, `/tool <name> <json>`, `/reasoning <text>`, `/slow`, `/empty`.

## API

| Endpoint | Notes |
|---|---|
| `POST /v1/chat/completions` | OpenAI format; streaming, tools, `stream_options.include_usage`, `reasoning_content` |
| `POST /v1/messages` | Anthropic format; streaming, tools, `thinking` blocks, usage |
| `POST /v1/messages/count_tokens` | Estimated from the prompt actually sent to the provider |
| `GET /v1/models`, `GET /v1/models/{id}` | OpenAI shape, or Anthropic shape when an `anthropic-version` header is sent |

Responses carry `x-session-id` (use it, or send your own, to steer a long chunked request via the dashboard) and `x-model-fallback` when the default model answered for an unknown name. Errors use each API's own error format. Rate limits include `Retry-After`. Token counts are estimates (about 4 characters per token), not the provider's own numbers.

## Configuration

| What | Where |
|---|---|
| Port, host, default model, aliases, unknown-model policy, `instructions` (optional text added to every prompt), CORS, body size limit | `config.json` (also editable in the dashboard) |
| Per-provider models, limits (`maxConcurrent`, `minIntervalMs`, `maxQueueLength`), `promptBudgetChars`, `instructions`, `exposeReasoning`, pipeline overrides | `configs/<provider>.json` |
| Credentials (gateway key, provider sessions, extension token) | `data/secrets.json`, via the dashboard **Credentials** panel |
| Gateway key from the environment | `WEBAPPS_AI_API_KEY` (takes precedence over the file) |

**Model names.** Exact model ids come first, then `aliases` (for example `"claude-*": "copilot"`), then the default model. With `unknownModelPolicy: "default"` any other name is answered by the default model and the response carries an `x-model-fallback` header naming what was requested. Set it to `"strict"` to return `404 model_not_found` instead.

**Security.** By default the server listens on `127.0.0.1` only. Binding any other host requires a gateway key. Browser requests from other sites are rejected unless listed in `cors.allowedOrigins`.

## Browser extension (no token pasting)

`extension/` is a Chrome/Edge extension that captures your signed-in Copilot and Meta AI sessions automatically and sends them to your own server. Load it unpacked from `chrome://extensions`, open the dashboard once in that browser (it pairs itself), then use Copilot normally and send one message on meta.ai. Details, privacy rules and a first-run checklist are in `docs/EXTENSION.md`.

## Development

```bash
npm test      # node:test; the official `openai` and `@anthropic-ai/sdk` packages are dev dependencies used only by the tests
```

Architecture and the build plan are in `docs/ARCHITECTURE.md`, `goal.md`, `history.md` and `nextsteps.md`.
