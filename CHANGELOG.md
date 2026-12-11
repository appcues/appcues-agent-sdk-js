# Changelog

All notable changes to this project are documented here. The project follows [Semantic Versioning](https://semver.org). Until 1.0, a minor version may include breaking changes, and each one is called out below.

Changes to event names or attribute names are breaking changes for Appcues analytics and are always listed.

## Unreleased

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
