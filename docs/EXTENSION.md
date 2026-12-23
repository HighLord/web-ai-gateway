# Browser extension

Connects your signed-in Copilot and Meta AI browser sessions to your own Webapps AI server, so you never copy tokens by hand. Chrome and Edge (Manifest V3, Chrome 111 or newer). Status: unit and integration tested in Node against the real server; **not yet loaded in a real browser** by the author (none was available), so see "First run" below.

## Install

1. Open `chrome://extensions` (or `edge://extensions`), switch on **Developer mode**.
2. **Load unpacked** and choose the `extension/` folder of this project.
3. Start the server (`npm start`) and open the dashboard in the same browser. The extension pairs itself; nothing to type.

## What it does

| Provider | How the session is captured |
|---|---|
| Copilot | A passive `webRequest` listener sees the Chathub WebSocket handshake (`wss://substrate.office.com/.../Chathub/<oid>@<tid>?access_token=...`) and sends the token, oid, tid and site to your server. Just use Copilot normally (open a chat). |
| Meta AI | `webRequest` cannot read WebSocket frames, and Meta keeps the user id and device token inside the first chat message. A small script on meta.ai wraps `WebSocket.send`, records the gateway URL and the first chat frames, and reports them once. **Send one message on meta.ai** after installing. |

Sessions are pushed to `POST /extension/session` on your server, which parses them (`src/adapters/copilot/session.js`, `src/adapters/metaai/session.js`). A heartbeat every minute lets the dashboard show whether the extension is connected and retries anything that could not be delivered.

## Pairing

The dashboard sends the extension the server's extension token through a `postMessage` handshake, and the extension stores it. Rules, enforced in `extension/lib/pairing.js` and tested:

- The page must be plain `http` on `127.0.0.1` or `localhost`, and the origin it claims must match the origin the browser reports.
- `http://127.0.0.1:8089` and `http://localhost:8089` (the defaults) and the already-configured server pair silently.
- Any other local page (another port) only produces a pending request with a **!** badge; you approve it in the extension popup. This stops a random local web app from redirecting your captured tokens to itself.
- Manual fallback: popup, **Advanced**, enter the server URL and the extension token shown in the dashboard.

## Privacy and safety

- Captured tokens go **only** to the paired server on your machine. The extension has no other destination.
- Tokens are **not stored by the extension**. It keeps a SHA-256 hash to avoid resending, and holds a failed delivery in `chrome.storage.session` (memory only, cleared when the browser closes).
- Permissions: `webRequest`, `storage`, `alarms`, and host access to Copilot, Meta AI, substrate.office.com, gateway.meta.ai and localhost. No cookies, no tabs, no `<all_urls>`.
- The Meta hook never changes what the page sends and never throws into page code (tested).
- Only the Chathub handshake is captured; other substrate.office.com calls use different tokens and are ignored.

## First run (needs a real browser)

1. Load the extension; the manifest should show no warnings. If Chrome complains about the `wss://` host permissions, report it: the fix is to rely on the `https://` entries.
2. Open the extension popup: it should say **Not paired**, then **Paired with http://127.0.0.1:8089** after you open the dashboard.
3. Open Copilot and start a chat: the popup should show **Connected. Session sent just now**, and the dashboard Copilot card should read ready.
4. Open meta.ai and send one message: same for Meta AI.
5. Record in `history.md` what actually happened.

## Unverified

- Behaviour in a real browser (service-worker lifetime, `world: "MAIN"` injection timing on meta.ai, whether the `wss://` host patterns are accepted).
- Whether Meta's frame layout and token lifetime match the one capture the parser was validated against. The Meta parser reproduces the original proxy's importer output exactly on that capture.
- Firefox is not supported.
