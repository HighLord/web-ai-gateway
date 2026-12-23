# Web AI Gateway

A local gateway that exposes the **free public web apps** of **Microsoft Copilot**, **Meta AI** and **Google AI Mode** as **OpenAI-compatible** and **Anthropic-compatible** HTTP APIs, on one port, with one dashboard. Point Claude Code, the OpenAI or Anthropic SDKs, Cline, Aider, Continue, Cursor custom endpoints, or plain `curl` at it.

No paid API keys are involved. You sign in to the same free sites in a browser, and the gateway reuses those sessions.

```
 client (Claude Code, SDKs, curl)
        │  OpenAI  /v1/chat/completions      Anthropic  /v1/messages
        ▼
 ┌──────────────────────── Web AI Gateway :8089 ────────────────────────┐
 │ router (model → provider) · limiter · prompt pipeline (tools, chunking)│
 ├──────────────┬────────────────────────┬───────────────────────────────┤
 │ Copilot      │ Meta AI                │ Google AI Mode                │
 │ WebSocket    │ WebSocket (protobuf)   │ Playwright-driven Chrome      │
 │ ▲ session    │ ▲ session              │ ▲ persistent Chrome profile   │
 └─┼────────────┴─┼──────────────────────┴───────────────────────────────┘
   └─ browser extension captures both ─┘     (Google needs no extension)
```

## Read this first

- This project talks to the free public web apps through **unofficial, reverse-engineered interfaces**. It does not use the providers' paid APIs and does not sell access. The sites can change or break without notice, and automated use may violate their terms of service. Use only your own accounts, at your own risk.
- Everything runs on **your machine**. Credentials are stored in `data/secrets.json` (owner-only permissions) and are never written to the config files. `data/` is git-ignored.
- Never share `data/`, they contain live credentials.

## Requirements

| Needed for | Requirement |
|---|---|
| Everything | Node.js 20 or newer |
| Browser extension (Copilot, Meta AI) | Chrome or Edge 111 or newer (Manifest V3) |
| Google AI Mode | Google Chrome installed on the machine (driven through Playwright; see step 1) |

## Setup from a fresh clone

### 1. Install and start

```bash
git clone https://github.com/HighLord/web-ai-gateway.git
cd web-ai-gateway
npm install
npm start
```

The dashboard is at <http://127.0.0.1:8089> (`http://localhost:8089` also works). `npm start` runs the server under a small supervisor (`src/supervisor.js`), which is what makes **Restart server** in the dashboard work; `npm run start:direct` runs it without the supervisor.

**Google AI Mode only: Playwright and Chrome.** Playwright is an optional dependency, so `npm install` already installs the npm package. Google AI Mode launches your installed Google Chrome through it (`channel: "chrome"`).

- **Chrome is already installed:** nothing more to do. You do **not** need `npx playwright install chrome`.
- **Chrome is not installed:** `npx playwright install chrome` installs stable Chrome system-wide (it may ask for administrator rights).
- **Check the package is present:** `ls node_modules/playwright`. If an optional dependency fails to install, npm continues without it. In that case run `npm install --save playwright`; because it is already declared as optional, this leaves `package.json` unchanged.

Copilot and Meta AI do not use Playwright.

### 2. Load the browser extension

1. Open `chrome://extensions` (Edge: `edge://extensions`).
2. Switch on **Developer mode**.
3. Click **Load unpacked** and select the **`extension/`** folder inside the cloned repository.

The extension captures your signed-in Copilot and Meta AI sessions and sends them to your local server, and only there.

### 3. Pair the extension with the server

Open <http://127.0.0.1:8089> **in the same browser**. The dashboard and the extension pair automatically (Overview → **Browser extension** shows the status). If that tab was already open before you loaded the extension, reload it.

Manual fallback, if automatic pairing does not happen:

1. Dashboard → Overview → **Browser extension** → **Show extension token** → **Copy**.
2. Click the extension's toolbar icon → **Advanced** → paste into **Extension token** → **Save and sync**. Leave **Server URL** as `http://127.0.0.1:8089` unless you changed the port.

### 4. Capture the Copilot and Meta AI sessions

**Copilot.** In the paired browser, open the site you actually use and send a message:

| Site | Account type |
|---|---|
| `copilot.com` | personal (Microsoft account) |
| `copilot.cloud.microsoft` | work or school (Microsoft 365) |

The extension posts the token to your local server.

- Tokens expire after roughly an hour. When one expires the provider shows **Needs connecting** and requests return `503 session_expired`. Send another message in the Copilot tab to capture a fresh one.

**Meta AI.** Open `meta.ai` and send one message (signed in or signed out). A small script on the page records the gateway WebSocket URL and the first chat frame, which carry the token, user id and device token. If the tab was open before you loaded the extension, reload it first. Login to Meta to get access to the thinking model. without login, you will not get the thinking version, only the fast one.

The extension popup shows per-provider state (*waiting*, *connected*, *not delivered*). The dashboard shows **Ready** once a session is stored.

### 5. Google AI Mode

Google is driven by Playwright and does not use the extension. On the first **Test**, a Chrome window opens with a **separate, persistent profile** at `data/browser/google/` (not your everyday Chrome profile). Keep `headless` set to `false` (the default) so you can see it.

Two ways to use it:

- **As is.** Works without signing in, but Google may serve a CAPTCHA (a redirect to `/sorry/`). The gateway reports `captcha_required` with an action; solve it in that Chrome window and retry.
- **Signed in.** Sign in to Google once in that window. The profile persists across restarts, so CAPTCHAs are not triggered as often.

### 6. Test it

Dashboard → Overview → **Test** on a provider, or **Test all providers**. Each test sends one real message through the full gateway path (router, limiter, adapter) and shows latency and the reply, or the exact error with the action that fixes it.

States you should see on a fresh install: Copilot and Meta AI **Needs connecting**, Google AI Mode **Ready** (when Playwright resolves). Copilot and Meta AI change after step 4.

## Using the API

| Client speaks | Base URL | Request it makes |
|---|---|---|
| OpenAI (OpenAI SDK, most tools) | `http://127.0.0.1:8089/v1` | `POST /v1/chat/completions` |
| Anthropic (Anthropic SDK, Claude Code) | `http://127.0.0.1:8089` | `POST /v1/messages` |

The Anthropic SDK appends `/v1/messages` itself, so its base URL must **not** end in `/v1`: with `…/v1` it requests `/v1/v1/messages` and gets `404`. The OpenAI SDK appends only `/chat/completions`, so its base URL **must** end in `/v1`.

API key: any non-empty string, unless you set a gateway key (see Security).

```bash
# OpenAI format
curl http://127.0.0.1:8089/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"copilot","messages":[{"role":"user","content":"Hello"}]}'

# Anthropic format
curl http://127.0.0.1:8089/v1/messages \
  -H 'Content-Type: application/json' -H 'anthropic-version: 2023-06-01' \
  -d '{"model":"copilot","max_tokens":256,"messages":[{"role":"user","content":"Hello"}]}'
```

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:8089/v1", api_key="any-value")
reply = client.chat.completions.create(model="copilot", messages=[{"role": "user", "content": "Hello"}])
print(reply.choices[0].message.content)
```

```bash
# Claude Code
export ANTHROPIC_BASE_URL=http://127.0.0.1:8089
export ANTHROPIC_AUTH_TOKEN=any-value
export ANTHROPIC_MODEL=copilot     # optional; see "Model names, aliases and fallback"
claude
```

The dashboard's **Client URLs** card (Overview) and **Playground** (OpenAI or Anthropic format, streaming, **Copy as curl**) show the same values for your running instance.

### Models

| Model id | Provider | Notes |
|---|---|---|
| `copilot` | Microsoft Copilot | "Think deeper" mode (reasoning tone) |
| `copilot-quick` | Microsoft Copilot | quick mode |
| `meta-ai` | Meta AI | signed-in sessions can return reasoning |
| `google-ai-mode` | Google AI Mode | browser-driven; the finished answer is replayed as a stream |

`GET /v1/models` lists the enabled ones (OpenAI shape, or Anthropic shape when an `anthropic-version` header is sent).

### Model names, aliases and fallback

Resolution order: exact model id, then `aliases` (pattern to model id, `*` wildcard, for example `claude-* -> copilot`), then the default model. With `unknownModelPolicy: "default"` (shipped), any other name, such as the `claude-…` names Claude Code sends, is answered by the **default model**, and the response carries `x-model-fallback: <requested name>`. Set the policy to `strict` to return `404 model_not_found` instead. The default model, the aliases (one `pattern -> model id` per line) and the policy are set on the **Routing** page. The shipped default is `copilot`.

### What is supported

- Streaming (SSE) in both formats; usage via `stream_options.include_usage` (OpenAI) and Anthropic usage events. **Token counts are estimates** (about 4 characters per token).
- **Tool calling**, emulated for providers without native function calling: the tools are described in the prompt and `<tool_call>` blocks in the reply are parsed back into structured calls. Works in both formats.
- Reasoning, returned as `reasoning_content` (OpenAI) or `thinking` blocks (Anthropic) when the client asks for it (`reasoning_effort`, `thinking`) or the provider is set to always include it.
- `POST /v1/messages/count_tokens` and `GET /v1/models/{id}`.
- Every response carries `x-session-id`. Errors use each API's own error format; rate limits include `Retry-After`; a client disconnect aborts the provider call.
- Not supported: file uploads (`/v1/files` returns 404), images (replaced by a text placeholder), and sampling parameters such as `temperature`, `top_p`, `stop` and `n` (accepted, ignored).

## Dashboard

| Page | What it does |
|---|---|
| Overview | provider list with enable switch and **Test**, **Test all providers**, **Browser extension** card (pairing status, extension token), **Client URLs** |
| Playground | send a message to any model in either API format, streaming, optional reasoning, **Copy as curl** |
| Provider page (click a provider) | **Test** for that provider and its own settings: queue limits, system prompt, long-prompt handling, and provider-specific options |
| Routing | default model, unknown-model policy, aliases |
| Server | host, port, CORS origins, master system prompt, memory and skills mode, gateway key (write-only), **Restart server** (needs `npm start`), **Save / load** settings presets, **Advanced: raw JSON** editor for the config files |
| Memory | shared and per-model memory text, and skills (Markdown files) |
| Activity | recent requests (metadata only), token use, and **Steer a chunked request** |

### Limits, long prompts, memory and skills

- **Per-provider limits** (`configs/<provider>.json` → `limits`): concurrent requests, minimum gap between requests, queue length. A full queue returns `429 queue_full` with `Retry-After`.
- **Chunking**: a provider with a message limit can receive a long prompt in parts, each acknowledged before the next; only the final reply reaches the client. Configured under `pipeline.chunking` globally and `overrides.chunking` per provider. **Steering** adds a note to a multi-part request while it is still being sent: take the request's `x-session-id` (or send your own) and use **Steer a chunked request** on the Activity page.
- **Memory and skills** are plain Markdown added to the prompt after your instructions, as `Memory:` and `Skills:` sections. Memory lives in `data/memory/<scope>.md` and skills in `data/skills/<scope>/*.md`. Mode per scope: `shared` (one set for all providers), `single` (one set per provider), `off`. Set globally (`memory.mode`, `skills.mode`) and override per provider (`memoryMode`, `skillsMode`: `inherit`, `shared`, `single` or `off`).
- **Presets** (`data/presets/*.json`) save and reload a whole settings state.

## Configuration

| What | Where |
|---|---|
| Host, port, default model, aliases, unknown-model policy, instructions, memory and skills mode, CORS, body size limit, pipeline defaults | `config.json` |
| Per-provider models, limits, prompt budget, instructions, reasoning exposure, overrides, provider-specific options | `configs/<provider>.json` |
| Credentials: gateway key, provider sessions, extension token | `data/secrets.json` (write-only through the API) |
| Gateway key from the environment | `WEBAPPS_AI_API_KEY` (takes precedence over the stored key) |

Both the dashboard forms and the raw JSON editor validate before saving. Changing `host` or `port` needs a restart.

## Security

- The server listens on `127.0.0.1` by default. Binding any other host requires a gateway key, sent as `Authorization: Bearer <key>` or `x-api-key`.
- Host and Origin headers are checked (DNS-rebinding and cross-site protection). Browser pages on other origins are rejected unless listed in `cors.allowedOrigins`.
- Credentials are write-only through the HTTP API and never appear in config files or logs. The activity log stores metadata only.
- The extension has no cookie, tab or `<all_urls>` permission and does not persist captured tokens (only a hash, to avoid resending).

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Provider shows **Needs connecting** | No session captured. Redo step 4, and check that the extension popup says it is paired and the provider is connected. |
| Popup says it is not paired | Open the dashboard in the same browser (reload it if it was already open), or use the manual token fallback in step 3. After a server restart, reload the dashboard tab to re-establish pairing. |
| `503 session_expired` | The captured token expired or was rejected. Send another message in the Copilot tab. |
| Meta AI never captures | Send a message on `meta.ai` after loading the extension; reload the tab if it was open before. |
| Google: `captcha_required` | Solve it in the Chrome window (keep `headless: false`) and retry. Signing in to Google in that profile helps. |
| Google: `Headless True` | log in to your chrome profile so it doesnt trigger google's Captcha. works well for headless. |
| Google: Playwright or Chrome not found | Chrome missing: `npx playwright install chrome`. Package missing: `npm install --save playwright`. |
| `404` from an Anthropic client | Remove `/v1` from its base URL (see "Using the API"). |
| `EADDRINUSE` | Port 8089 is taken. Change `port` in `config.json` (or on the Server page) and restart. |
| Every unknown model name answers from the same provider | Intended: unknown names use the default model. Use an exact id or an alias, or set the policy to `strict`. |

## License

See `LICENSE`.