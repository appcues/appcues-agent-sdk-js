# Examples

Three terminal chats and a web app that use `@appcues/agent-sdk` the way your app would. Each chat is one file:

| Example | Model API | Listen |
|---|---|---|
| [`openai/`](openai/index.js) | The OpenAI Responses API, with the `openai` client | With turns |
| [`anthropic/`](anthropic/index.js) | The Anthropic Messages API, with the `@anthropic-ai/sdk` client | With turns |
| [`vercel-ai/`](vercel-ai/index.js) | The Vercel AI SDK, on OpenAI, with each answer streamed as it arrives | Out of the box, with no turn code |
| [`nextjs/`](nextjs/README.md) | A Next.js App Router chat API: the Vercel AI SDK, streamed (see its README) | Out of the box, with no turn code |

Each one is a full install: Listen first, then Act. The comments mark which lines are which.

1. **Listen, out of the box**, your agent's conversations in Appcues' agent analytics: `init`, then `startTracing(client)` from `@appcues/agent-sdk/tracing` (in `nextjs/`, `spanProcessor(appcues())` beside `registerOTel`'s defaults). The tracing an app already has then reaches Appcues, by default its AI spans (any with a `gen_ai.*` attribute) and the span that names the user; plain web and HTTP spans stay in the app (to change that, `shouldExportSpan`: see [What is sent](../README.md#what-is-sent)). In `vercel-ai/` and `nextjs/`, that's the AI SDK's spans for each model and tool call, tokens included, and the span that names the user, so these two need no turn code. Every example here sends what it needs on the default: none sets `shouldExportSpan`. The user's profile properties go with `context()`, so the turn's targeting has them: on a chat's first turn in the terminal chats, on every request in `nextjs/`, which keeps no per-user record of having sent them. `shutdown()` sends what's left.
2. **Name the user and the conversation**: `user.id` and `session.id` on any span of the trace. `nextjs/` sets them on its request span, one line in the handler. A terminal chat has no request span, so `vercel-ai/` runs each reply in one plain OpenTelemetry span of its own that carries them, as a server app's request span would.
3. **More control, with turns**: `openai/` and `anthropic/` call their model client directly, with no framework, so each message is a turn in `withTurn` with `turn.record`. A turn names the user and the conversation itself, and gives the exact reply and a failure status. Each model call's tokens are on a span: a `startModelCall` span given the client's `usage` as it came in `openai/`, and the Anthropic client's own spans in `anthropic/`.

    In every example, your thumbs up or down on any numbered answer is a `score` on that answer's trace: the turn's `traceId`, or, out of the box, the trace id of the span that names the user (`span.spanContext().traceId`), kept with the answer.
4. **Act**, Appcues changing what the agent does, on each reply: `context()` with the conversation's `state`, its `text` added to the conversation as a message only the app can write (a `developer` message for OpenAI; a `system` message for the AI SDK and, after the user's message, for Anthropic, whose Claude Sonnet 5 and older models refuse one, so there you'd add the text to the user's message), and the Appcues tool with its calls through `handleToolCall`.

Beside the Appcues tool, each chat has one tool of its own, `check_hours`, as your app would: the model's tool calls are routed by name. Its calls are traced as `execute_tool` spans: with `startToolCall` in `openai/` and `anthropic/`, and by the AI SDK in the others. Appcues traces the calls to its own tool. A reply makes at most 5 model calls, and the last one may not call a tool, so a model that keeps calling tools still answers.

An empty line ends the chat.

The SDK keeps nothing between replies. Each example keeps what a server app would save with its conversation record: the messages (with Appcues' context in them), Appcues' `state`, and each answer's `traceId`. The `state` and the context's text are kept as soon as `context()` returns, since Appcues gives each item once: a reply that fails doesn't lose them. Only a completed answer is kept and numbered for rating: one that fails partway, is cut off, or is blank isn't. The messages are the model's history, not what the chat shows: your UI shows the user's messages and the answers, without the context or the tool calls.

## Run

Node 22.3 or later. The examples depend on this checkout (`file:../..`), so install it first. If you copy an example into your own app, depend on the published package instead (`npm install @appcues/agent-sdk`):

```sh
npm install            # at the repo root: builds dist/
cd examples/openai     # or anthropic, vercel-ai
npm install
npm start
```

For `nextjs/`, see [its README](nextjs/README.md).

**It runs as is, with no keys.** For each service whose key isn't set, a local stub stands in ([`stub/`](stub/index.js)), and the first line says which:

```
model: stub (set OPENAI_API_KEY to use OpenAI) · Appcues: stub (set APPCUES_APP_KEY to use Appcues)
```

The example code doesn't change for the stubs: the stub helper sends the SDK's requests to the Appcues stub ([`stub/redirect.js`](stub/redirect.js)). The stub model answers in text (streamed, when asked to stream), loads the library item when you mention ski, snow or mountains, calls `check_hours` when you ask about hours, and tracks `answer_disputed` when you say an answer is wrong. The Appcues stub gives one immediate item and one "ski trips" library item, each once per conversation, as Appcues does: a later reply finds them only in the history.

## Use the real services

Copy `.env.example` to `.env` in the example's folder and set the keys you have. Each part switches on its own:

| Set | To use |
|---|---|
| `APPCUES_APP_KEY` | Appcues: your Agent app's key (Settings → Apps → Agent). The examples pass only the key; for an EU account's host, or your own handling of failures, see the SDK's [options](../README.md#options) |
| `OPENAI_API_KEY` | OpenAI (`openai/`, `vercel-ai/`, `nextjs/`). `OPENAI_MODEL` is optional (default `gpt-6-luna`) |
| `ANTHROPIC_API_KEY` | Anthropic (`anthropic/`). `ANTHROPIC_MODEL` is optional (default `claude-haiku-5-5`) |

With your Appcues app, your conversations show in agent analytics (Listen). Publish an agent experience to see context arrive (Act), and a conditional one about ski trips to see the model load it.

`./test.sh` runs every terminal chat through [`chat.txt`](chat.txt) against the stubs, and [`nextjs/test.sh`](nextjs/test.sh) runs the same conversation through the web app's routes; CI runs both. Each also checks the spans the Appcues stub received: the user and the conversation on them, the score on a trace that carries them, and none of the SDK's own requests to Appcues. Then each runs with no Appcues key (`STUB_NO_APPCUES_KEY=1`), where the SDK gives a disabled client: the chat still answers, and nothing reaches Appcues.
