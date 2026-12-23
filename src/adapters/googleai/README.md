# Google AI Mode adapter

`client.js` runs `engine/`, ported from the original wrapper: all batches go into one chat, CAPTCHA resend,
session refresh, usage-limit handling, generation retries, steering and new-thread tab reuse.
Every setting is listed once in `settings.js`, which drives both the dashboard and the engine.

**Keep one chat open** (`keepChatOpen`): requests reuse one tab until you close it. A follow-up sends the last
`keepChatLastBatches` batches, or more if the new text needs them. A closed or lost chat gets everything again.
Prompts short enough not to be split are sent whole. Restarting the server or changing Chrome settings closes the chat.

## Install Playwright (optional)

```
npm install playwright
npx playwright install chrome
```

Then sign in to Google once with `headless: false` (see `configs/googleai.json`). The persistent
profile is `data/browser/google/` (gitignored). `status()` never launches a browser.

