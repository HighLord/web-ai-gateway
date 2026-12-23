# Google AI Mode adapter

Sends `request.prompt` as **one** message in a fresh AI Mode tab and returns the reply text.
The gateway already chunks long prompts and applies tools / limits; this adapter does not.

## Install Playwright (optional)

```
npm install playwright
npx playwright install chrome
```

Then sign in to Google once with `headless: false` (see `configs/googleai.json`). The persistent
profile is `data/browser/google/` (gitignored). `status()` never launches a browser.

## Not ported from `googleai/`

- RequestLimiter, OpenAI/Anthropic routes, Express UI
- promptChunker / wrapPart / RECEIVED acknowledgements
- batch steering / handoff / `steer.test.mjs` protocol
- NID cookie deletion, new-thread tab reuse, browser restart on limit
- CAPTCHA wait-and-resend, session-timeout refresh recovery
- Markdown reply extractor (this client uses `botReply` innerText)

An extension-driven transport can replace `ask({ prompt, config, signal }) -> { text }` via the
`GoogleAdapter` constructor.
