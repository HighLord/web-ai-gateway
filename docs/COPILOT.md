# Copilot adapter

Status: implemented and tested against a local mock of Copilot's Chathub WebSocket. **Not yet verified against live Copilot** (the author had no live session). See "Live check" below.

## How it works

Copilot's web apps talk to `wss://substrate.office.com/m365Copilot/Chathub/<oid>@<tid>` using SignalR JSON frames (records separated by `\x1e`). Per request the adapter:

1. checks the stored session (present, not expired);
2. opens a **new WebSocket** (one per turn, like the browser) with the site's own `Origin`, the access token in the URL, and a fresh conversation id;
3. sends the SignalR handshake, a ping, then a `chat` invocation whose `message.text` is the gateway's rendered prompt and whose `tone` selects the model mode;
4. streams `writeAtCursor` / first-chunk messages to `hooks.onText`, and `Progress` / `InternalSearchQuery` / `InternalLoaderMessage` messages to `hooks.onReasoning` (shown to callers only when they ask for reasoning);
5. finishes on the completion frame; a non-`Success` result is mapped to a gateway error.

| Model id | Mode | Wire `tone` | Idle timeout |
|---|---|---|---|
| `copilot` | deep ("Think deeper") | `Gpt_5_6_Reasoning` | 300 s |
| `copilot-quick` | quick | `Gpt_5_6_Chat` | 120 s |

Modes live in `configs/copilot.json` (`modes`, `defaultMode`) and can change the tone, timeout, `addOptionsSets`, `removeOptionsSets`, `argOverrides`, `messageOverrides` and `urlParams`. The idle timeout restarts on every frame except pings.

## Always disabled

Copilot's code sandbox (`*code_interpreter*`), its memory writer and reader (`update_memory_plugin`, `enable_inferred_memory_read`) and its built-in web-search plugin (`plugins: []`) are always switched off, so API traffic never lands in, or draws on, the account holder's personal Copilot memory. This is enforced in `copilotAdapter.js` (`buildMode`) and covered by tests.

## Connecting a session

**Normally automatic:** the browser extension captures it (see `docs/EXTENSION.md`). **Fallback:** dashboard, **Connect a provider session**: paste the `access_token` value from the `Chathub` WebSocket request in the browser's Network tab.

- `copilot.cloud.microsoft` tokens are JWTs: `oid`, `tid`, expiry and email are read from the token.
- `copilot.com` tokens are encrypted (5 segments): enter `oid` and `tid` too; expiry is assumed to be 1 hour.
- API: `POST /api/providers/copilot/session` with `{ token, oid?, tid?, source?, email? }`. The browser extension will use `POST /extension/session` (needs the `x-extension-token` header) with `provider: "copilot"` added.

The session is stored in `data/secrets.json` only. Tokens expire (JWT: about an hour); when that happens requests fail with `session_expired` and an `action`, and the provider shows `needs_auth` in the dashboard.

## Errors

| Situation | Gateway error |
|---|---|
| no session | `503 provider_auth_required` + action |
| stored session expired, or Copilot answers HTTP 401/403 | `503 session_expired` + action |
| result `Throttled` / rate / quota / limit | `429 usage_limit_reached` (Retry-After 5) |
| result `Captcha...` / `Challenge...` | `503 captcha_required` |
| other non-`Success` result, close frame, dropped socket, upgrade failure | `502 provider_error` |
| idle timeout | `504 timeout` |

The result-value patterns are guesses from the protocol; only `Success` is known from captures. Unrecognised values become `provider_error` with Copilot's own message.

## Deliberately not ported from the Copilot proxy

- multi-user accounts, per-user API keys, admin panel, memory features (this gateway is single-user);
- file uploads and the Graph upload path (no uploads, by design);
- "Agent Coder" (it relied on ids belonging to one person's custom agent);
- conversation deletion (`historyClient.js`): each API call creates a conversation in the account's Copilot history that is not cleaned up yet;
- mock login and the debug frame logger (a frame log contains tokens and prompts; this adapter logs nothing).

## Security notes

The token appears in the WebSocket URL, so it is scrubbed from every error message, the `ws` constructor error is replaced (it would print the URL), and tests assert that refused connections, bad URLs and 401 responses never expose it.

## Live check (needs a real session)

1. `npm start`, open the dashboard, paste a token, confirm the Copilot card says `ready`.
2. `curl http://127.0.0.1:8089/v1/chat/completions -H 'Content-Type: application/json' -d '{"model":"copilot-quick","messages":[{"role":"user","content":"Say hi in five words"}]}'`
3. Repeat with `"stream": true`, then `"model":"copilot"`, then with a `tools` array, then through Claude Code.
4. Record what actually happened in `history.md` (including any `Copilot returned <value>` text, so the error patterns above can be corrected).

## Unverified

- Everything above against live Copilot (frame shapes come from the working proxy and the mock, not from a new capture).
- The meaning of non-`Success` result values; the `UTC` default time zone (set `timeZone` / `timeZoneOffset` in `configs/copilot.json` to change it).
- Whether Copilot limits message length. `promptBudgetChars` is unset; set it in `configs/copilot.json` once a limit is known.
