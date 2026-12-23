# Goal: Unified Webapps AI

Build a single, independent Node.js application in this repository that unifies Microsoft Copilot, Google AI Mode, and Meta AI behind one local server, one dashboard, and compatible API endpoints.

## Non-negotiable requirements
- Never modify the three reference codebases (`copilot-proxy`, `googleai`, `meta-ai`). They are read-only sources; this repository must not depend on them at runtime.
- The user controls the listening port. Use exactly one server port.
- Resolve model IDs directly without requiring provider prefixes. Duplicate ids across providers are rejected. Unknown names fall back to the default model (decided 2026-12-19), always visibly: `x-model-fallback` header and the response `model` field; `unknownModelPolicy: strict` returns 404 instead.
- Provide OpenAI `/v1/chat/completions` and `/v1/models` plus Anthropic `/v1/messages` routes, including streaming and tool calls.
- Do not implement file uploads.
- Share the prompt-chunking and batch-steering pipeline, with per-provider overrides.
- Use one central configuration file and provider mini-configurations, editable via the dashboard.
- Supply a unified browser extension capable of bridging all three providers.
- Implement genuine provider connectivity, not fabricated model answers; expose missing credentials, browser sessions, and unfinished transports honestly.
- Write and run tests exclusively in this repository.
- One user per install. The repository is public on GitHub: no credential may exist in any tracked file; credentials live only in `data/secrets.json`.
- Google AI Mode is driven by Playwright first; an extension-driven transport may follow behind the same adapter interface.

## Acceptance criteria
1. Server starts on a configurable port and serves dashboard and API simultaneously.
2. Model routing, config validation, streaming event formats, tool normalization, shared pipeline and endpoint errors pass automated tests.
3. Each provider adapter either completes a live authenticated request or returns an actionable unavailable/authentication error.
4. All files created by this project remain in this repository; reference codebases are not written to.
5. A fresh clone runs with `npm install && npm start`, and `npm test` passes.
