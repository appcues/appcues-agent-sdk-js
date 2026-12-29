# Changelog

All notable changes to this project are documented here. The project follows [Semantic Versioning](https://semver.org). Until 1.0, a minor version may include breaking changes, and each one is called out below.

Changes to event names or attribute names are breaking changes for Appcues analytics and are always listed.

## Unreleased

- **Needs Appcues' API with `request_id` support live** (the change that makes it remember what each conversation was given). Before that, every turn is given the items again.
- **Breaking: `session.context()` no longer takes or returns `state`.** Delete it from your calls, and delete anything you stored: Appcues remembers what each conversation was given. In JavaScript, code that still uses it doesn't fail: the option is ignored and `context.state` is `undefined`, so code that takes an empty `state` to mean the first turn is now wrong, as it is empty on every turn (TypeScript reports most uses).
- `session.context()` sends a new `request_id` with each call and retries once, with the same one, after a connection error or a 5xx, so a lost answer's items still arrive and are counted once. `timeoutMs` is still the most a call waits, the retry included; a timeout isn't retried. `onError` hears once, only if the retry fails too.

## 0.1.0 (2026-12-11)

- First public release: identify, group, track and score, session context and the context tool, and Listen tracing through OpenTelemetry. See the [README](README.md).
- Listen: `spanProcessor(client)` adds Appcues to your own tracer provider, and `startTracing(client)` sets one up if you have none, both from `@appcues/agent-sdk/tracing`.
- Turns: `session.withTurn` and `session.startTurn` record a conversation turn with its model and tool calls, including streamed replies.
- Act: `session.context()` returns what to add to the conversation, and `tool()` with `session.handleToolCall()` lets the model call Appcues' context tool.
- Profiles and events: `client.identify`, `client.group`, `client.track`, `session.track` and `session.score`.
- MCP servers: `session.startMcpToolCall` records each tool call served.
- `client.flush()` and `client.shutdown()` send what's pending before a serverless function returns or the process exits.
- Only programmer errors throw. No config value throws, and network failures fail open; each problem goes to `onError`, or to `console.warn` without it.
- Runs on Node.js 20.16+ or 22.3+, Vercel Edge and Cloudflare Workers, with ESM, CommonJS and TypeScript types.
- Works with `@opentelemetry/api` 1.9 and 1.10; tracing runs on the OpenTelemetry JS SDK 2.x.
