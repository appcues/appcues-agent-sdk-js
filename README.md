# @appcues/agent-sdk

Appcues agent SDK for a chat agent you already own. It has two parts:

- **Listen**: send your agent's conversations to Appcues, for agent analytics and insights.
- **Act**: let Appcues change what the agent does, with context targeted by the segments, events, properties and pages you already use for Flows and Banners, and a tool the model calls for more.

Start with Listen, and add Act when you're ready. A full install has both, and is what we recommend. You keep the model, the chat UI and the conversation store.

**Node.js 20.16+ or 22.3+, Vercel Edge and Cloudflare Workers** (anywhere with `fetch`; see [Runtimes](#runtimes)), with `import` (ESM) or `require` (CommonJS). TypeScript types ship in the package.

**Server only.** The SDK authenticates with your agent app's key, `<app_id>:<secret>`. Run it on the server that calls your model. Never ship the key to a browser or a mobile app: nothing but the secret protects your account's data.

[`examples/`](examples/) has runnable chats on OpenAI, Anthropic and the Vercel AI SDK, and a Next.js chat API that streams its answers, each a full install. They run with no keys, against stubs.

## Install

```bash
npm install @appcues/agent-sdk @opentelemetry/api
```

`@opentelemetry/api` is a peer dependency: the app and the SDK must share one copy. **Compatibility:** `@opentelemetry/api` 1.9 and 1.10, everywhere, tracing included. Tracing (`@appcues/agent-sdk/tracing`) runs on the OpenTelemetry JS SDK 2.x, so a provider of your own must be 2.x too; OpenTelemetry JS SDK 3.x providers aren't supported yet. See [Tracing](#tracing).

## Prerequisites

1. An **Agent** app in Appcues (Settings → Apps → Agent → Add app). Note the app's **key**: it names the account and the app, so it's all the SDK needs.
2. For Act, published agent experiences. Drafts do not qualify.

## Step 1: Listen

### Out of the box

Install the SDK, call `init`, and add the SDK's processor to your app's OpenTelemetry setup; an app with no tracing lets the SDK register one. The AI tracing your app already has (your framework's, your model client's) then reaches Appcues' agent analytics as it is, with no other code.

```js
import * as Appcues from "@appcues/agent-sdk";
import { spanProcessor, startTracing } from "@appcues/agent-sdk/tracing";

const client = Appcues.init({ appKey: process.env.APPCUES_APP_KEY });
// With a tracer provider: spanProcessors: [spanProcessor(client), ...your others]
startTracing(client, { serviceName: "support-agent" }); // with none
```

The processor sends a span if it has an attribute from the OpenTelemetry GenAI conventions (any `gen_ai.*` key), or a `user.id` or `session.id`; plain web and database spans stay in your app. See [What is sent](#what-is-sent).

**With no key** (`appKey` unset, null or blank), the SDK is off, silently: it sends nothing and reports nothing, turns still run your function, `context` gives nothing and the tool answers "unavailable", so dev and test need no key. Every call on a client that is off returns before it checks its arguments, so even a call that would throw a `TypeError` on a working client (a bad `score`, properties that aren't an object) does nothing. To switch it off with the key in place, pass `enabled: false`. A client that is off for any reason has `appId` `""`.

### Name the user and the conversation

Set `user.id` and `session.id` on any span of the trace, usually your request span, at the start of the handler. This needs a request span, from your framework's or HTTP server's instrumentation:

```js
trace.getActiveSpan()?.setAttributes({ "user.id": userId, "session.id": conversation.id }); // trace from @opentelemetry/api
```

That span goes to Appcues with all its attributes, so a request span brings its HTTP ones too: the URL with its query string, the route, and any headers your instrumentation records. If those can carry tokens or other secrets, set the ids on a span you start yourself around the reply (`tracer.startActiveSpan`) or use a turn (below), or choose what is sent with `shouldExportSpan` (see [What is sent](#what-is-sent)).

With no request span (an app that only calls `startTracing`, with no HTTP instrumentation), there is no active span and this does nothing: wrap the reply in a turn instead (below), which names the user and the conversation, or use your framework's own way (see [With your framework](#with-your-framework)).

`session.id` is your conversation's id, the same on every request of that conversation. Observability tools such as Langfuse set their own identity keys, which Appcues reads too. Without any ids, conversations still arrive, with no user, and each trace counts as its own session.

### More control, with turns

Turns are optional. A turn records one chat request yourself: the exact reply as your app sees it, a failure status, and a trace id to [score](#scores) the answer by, and it covers an app with no AI tracing. It names the user and the conversation for you. Wrap the reply in `withTurn`, or, where no callback can wrap it, use [`startTurn`](#turns-that-end-elsewhere) with `end` and `fail`.

```js
// In the handler of one chat request:
const session = client.session(userId, { sessionId: conversation.id, groupId: companyId });
const reply = await session.withTurn({ input: userMessage }, async (turn) => {
  const answer = await runModel(conversation.messages);
  turn.record({ output: answer.text, model: "gpt-6-luna", provider: "openai", usage: answer.usage });
  return answer.text;
});
```

**When a framework already traces your model calls, don't also start SDK model-call spans (`turn.startModelCall`) for them, or the model calls are counted twice.**

`client` is made once per process. `session` is made on every request: it sends nothing, and holds only the user, the conversation and the group. Requests go to `https://otlp.appcues.net`. EU accounts set the EU host, and `endpoint` also takes another host, such as a local test server:

```js
const client = Appcues.init({ appKey: process.env.APPCUES_APP_KEY, endpoint: "https://otlp.eu.appcues.net" });
```

- **`client.session(userId, { sessionId, groupId? })`**: `sessionId` is your conversation's id, the same on every request of that conversation (required: a new id each request would split one conversation into many). `groupId` is the user's account or company. A `groupId` that isn't a string is dropped and told to `onError` (`"session"`); the session still works, with no group.
- **`withTurn({ input?, metadata? }, fn)`** runs `fn` inside an `invoke_agent` span (kind `SERVER`) carrying `user.id`, `session.id`, `gen_ai.conversation.id`, `gen_ai.agent.id` and the group. The span is active for `fn`, so your framework's spans and the SDK's calls nest under it. If `fn` throws, the span is marked `ERROR` and the error is rethrown. The options may be left out: `withTurn(fn)`.
- **`turn.record({ input, output, model, provider, usage, cost, tools, metadata })`** sets the turn's messages and totals. Any part may be left out; a later call overrides what it sets. `usage` is the usage object your model SDK returned, as it came (OpenAI, Anthropic, Vercel AI, LangChain; see [Usage](#usage)), or `{ input, output }`. Usage on the turn replaces the sum of its model calls, so it must cover all of them: when a framework or instrumentation traces the model calls, leave `usage` out and Appcues sums their `chat` spans; otherwise pass the turn's complete usage, or give each call its own span with `startModelCall` and leave the turn's out. Don't mix the two: one call's usage on the turn counts only that call.

### Streamed replies

When the reply streams, the response goes back before the model is done. Give `turn.record` the promises your SDK hands out for the final text and usage: it returns at once, and the turn stays open until they settle, then records them. With the Vercel AI SDK:

```js
export async function POST(req) {
  const { id, messages } = await req.json();
  return client.session(userId, { sessionId: id }).withTurn({ input: userText }, async (turn) => {
    const result = streamText({ model, messages: await convertToModelMessages(messages) });
    turn.record({ output: result.text, usage: result.totalUsage });
    return result.toUIMessageStreamResponse();
  });
}
```

With OpenAI's stream helper (`include_usage` puts the usage in the final completion):

```js
const stream = openai.chat.completions.stream({ model, messages, stream_options: { include_usage: true } });
turn.record({ output: stream.finalContent(), usage: stream.finalChatCompletion().then((c) => c.usage) });
return new Response(stream.toReadableStream());
```

With Anthropic's:

```js
const stream = anthropic.messages.stream({ model, max_tokens: 1024, messages });
const message = stream.finalMessage(); // finalText() rejects on a reply that is only a tool call
turn.record({ output: message.then((m) => m.content.filter((b) => b.type === "text").map((b) => b.text).join("")), usage: message.then((m) => m.usage) });
return new Response(stream.toReadableStream());
```

`toReadableStream()` sends the SDK's events; the browser reads them with `ChatCompletionStream.fromReadableStream()` or `MessageStream.fromReadableStream()`. A promise that rejects marks the turn failed.

If the user leaves mid-reply, the turn ends with no error but without its output: the helpers' final promises reject when the response is cancelled. To record what was sent, use the loop below.

For any other work that runs after the response goes back, `turn.waitUntil(promise)` keeps the turn open until it settles. With a raw OpenAI stream, the loop that copies it into the response is the waited work, and it records what was sent:

```js
return session.withTurn({ input: userText }, async (turn) => {
  const stream = await openai.chat.completions.create({ model, messages, stream: true, stream_options: { include_usage: true } });
  const { readable, writable } = new TransformStream();
  turn.waitUntil((async () => {
    const writer = writable.getWriter();
    let text = "", usage;
    try {
      for await (const chunk of stream) {
        const delta = chunk.choices[0]?.delta?.content ?? "";
        usage = chunk.usage ?? usage;
        await writer.write(new TextEncoder().encode(delta));
        text += delta;
      }
      await writer.close();
    } catch (error) {
      await writer.abort(error); // end the response too, not just the turn
      throw error;
    } finally {
      turn.record({ output: text, usage });
    }
  })());
  return new Response(readable);
});
```

Spans started in the waited work belong to the turn. If the user goes away mid-reply, the write fails, the loop stops (closing the model's stream), and the turn ends with what was sent and no error. A waited promise that rejects otherwise marks the turn failed.

For a whole streamed chat route with both steps, see the [Next.js example](examples/nextjs).

### Turns that end elsewhere

When a turn starts in one place and ends in another, with no function around the work (a queue worker, a long-lived connection), start it with `startTurn` and end it from wherever the work finishes:

```js
const turn = session.startTurn({ input: userMessage });
// Later, anywhere: another handler, a job, a callback.
const model = turn.startModelCall({ model: "gpt-6-luna", input: messages });
const answer = await runModel(messages);
model.end({ output: answer.text, usage: answer.usage });
session.track("answer_sent", {}, { turn });
turn.end({ output: answer.text, model: "gpt-6-luna", provider: "openai" }); // or turn.fail(error)
```

- **`session.startTurn({ input?, metadata? }?)`** starts the same `invoke_agent` span as `withTurn`, but doesn't make it active: the caller's context is unchanged. Start its model and tool calls with `turn.startModelCall` and `turn.startToolCall`, and pass `turn.traceparent` to `context()` and `handleToolCall()`, `{ turn }` to `track` (with tracing off, the turn has no trace id and `track` sends none), and `turn.traceId` to `score`.
- **`turn.end({ output?, model?, provider?, usage?, ... }?)`** records what it is given, as `turn.record` does, and ends the turn once every promise it waits for has settled. **`turn.fail(error)`** ends it as `ERROR`. Only the first `end` or `fail` counts: a later one does nothing. `withTurn` ends its turn the same way, so calling `end` inside its function is fine.
- End every turn you start: a turn never ended is never sent, and the SDK holds no reference to it. Once `end` is called, it waits for its promises as any turn does (at most 10 minutes). `flush()` and `shutdown()` export it once it has ended, and don't wait for one still open. Neither `end` nor `fail` throws.

### Tracing

Send your agent's turns to Appcues. The setup is in its own entry, `@appcues/agent-sdk/tracing`, so the main entry needs nothing but `@opentelemetry/api` (1.9 or 1.10). Which way depends on what your app has today:

- **No tracing yet**: `startTracing(client)`.
- **Anything else** (Langfuse, LangSmith, Logfire, Phoenix, an APM, a framework's own setup): add `spanProcessor(client)` to that provider.

**What goes to Appcues**: the spans [What is sent](#what-is-sent) describes, AI spans and the span you name the user on by default. A span in another client's turn goes only to that client. Your other exporters (Langfuse, your APM) are unaffected and still get every span. **Two agent apps in one service**: add one processor per app. What keeps the apps apart is which app a span belongs to, not the export rule. A span the SDK starts (turn, model, tool, MCP) belongs to the client whose session started it, and any other span inside a turn belongs to that turn's app: each goes only to that app's processor. Any other span outside a turn belongs to no app, so it goes to every processor on the provider whose rule passes it. The "only your turns" rule under [What is sent](#what-is-sent) is a filter, not an app boundary: a span of yours outside any turn that carries both `gen_ai.operation.name` and `session.id` (a framework span you put the session on) passes it for both apps. Keep each app's work inside its turns, or give the library that makes those spans its own tracer provider with only that app's processor on it (see [Other ways to send less](#what-is-sent)). Work that runs later, such as a queued task, stays in the turn when you give it the turn's context: capture `context.active()` inside `withTurn`, and run the work in `context.with(captured, fn)` (from `@opentelemetry/api`). Options are set by the first `spanProcessor` or `startTracing` call for a client, and a later call gets the same processor; a `shouldExportSpan` that isn't a function throws a `TypeError`.

**Your app already has an OpenTelemetry tracer provider**: add the SDK's processor beside the others.

```js
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { spanProcessor } from "@appcues/agent-sdk/tracing";

const provider = new NodeTracerProvider({
  spanProcessors: [spanProcessor(client), /* your other processors */],
});
provider.register();
```

**Your app has none**: let the SDK register one, as in the quick start (`serviceName` defaults to `"agent"`). `startTracing(client)` registers three OpenTelemetry globals, as `NodeSDK` does: a tracer provider exporting to Appcues, a context manager on `AsyncLocalStorage` (so the turn stays active across `await`), and the W3C trace-context and baggage propagator. It must be the only tracing setup in the process: OpenTelemetry keeps the first provider registered, so a provider registered afterwards (Sentry, `NodeSDK`) is refused. If another provider is already registered, it registers nothing, tells `onError` (`endpoint: "traces"`) and returns `false`: add `spanProcessor(client)` to that provider instead. Otherwise it returns `true`.

As with `NodeSDK`, callbacks of an `EventEmitter` (a stream's `data` handler, a socket's events) aren't bound to the turn, so spans started in them have no parent: they go to Appcues as traces of their own, if your `shouldExportSpan` sends them. Bind the handler with `context.bind(context.active(), handler)` from `@opentelemetry/api`, or use your own provider with `spanProcessor(client)`.

An export the SDK gives up on (a 401, retries used up) goes to `onError` with `endpoint: "traces"` and the status.

<details>
<summary>The exporter, OpenTelemetry versions, and configuring an exporter yourself</summary>

`spanProcessor(client)` returns a plain `SpanProcessor` (a no-op for a client that is off). It batches the spans it keeps internally, exporting OTLP/HTTP protobuf to `/v1/traces`, gzipped, with the key, in batches of 128 spans (the same processor every call for a client), each request kept under Appcues' 4,000,000-byte limit (a batch over it is split; a single span over it is dropped and `onError` hears of it). The SDK's own requests run with tracing suppressed, so your HTTP instrumentation records no span for them and an export never makes another; on a provider with no context manager, where suppression can't reach the instrumentation, the processor drops spans for the SDK's own HTTP requests instead (the client's endpoint plus the SDK's paths, such as `/v1/traces`). Its exporter ignores the `OTEL_EXPORTER_OTLP_*` environment variables, so headers you set there for another backend (such as a Langfuse key) never reach Appcues, and Appcues' key never reaches them.

The tracing entry runs on the OpenTelemetry JS SDK 2.x packages (from 2.0.0), with `@opentelemetry/api` 1.9 or 1.10, so a provider of your own must be 2.x too (`@opentelemetry/sdk-trace-base` and `sdk-trace-node` 2.x). The exporter can't encode spans from a 1.x provider: it drops them and `onError` hears of it (`endpoint: "traces"`). OpenTelemetry JS SDK 3.x providers aren't supported yet; an app on 3.x installs the SDK and uses context, the tool, turns and scores. With `@opentelemetry/api` 1.10, npm or pnpm may warn about unmet OpenTelemetry peers (the 2.x packages declare api below 1.10): the install still works, and so does tracing.

#### What is sent

By default a span is sent if any of its attribute keys starts with `gen_ai.` (the OpenTelemetry GenAI conventions), or it has a `user.id` or `session.id`: the SDK's own turn, model, tool and MCP spans, your framework's AI spans, and the span you name the user and session on. Plain web and database spans stay in your app. The rule is `isDefaultExportSpan`, exported from `@appcues/agent-sdk/tracing`. To change it, pass `shouldExportSpan(span)` to `spanProcessor` or `startTracing`; it is called once the span has ended, and if it throws or returns something other than a boolean, the span isn't sent and `onError` hears of it, for each span.

- **A framework that doesn't use the GenAI conventions**, such as one instrumented with OpenInference:

  ```js
  spanProcessor(client, { shouldExportSpan: (span) => isDefaultExportSpan(span) || "openinference.span.kind" in span.attributes });
  ```

- **Everything**, web requests and database queries included (possible, not recommended): `shouldExportSpan: () => true`.
- **Only your turns**, if you wrap replies in turns: the SDK's own turn, model, tool and MCP spans, which carry both `gen_ai.operation.name` and `session.id`. This drops your framework's spans too, even those inside a turn. It is a filter, not an app boundary: with two apps on one provider, see **Two agent apps in one service** under [Tracing](#tracing).

  ```js
  spanProcessor(client, { shouldExportSpan: (span) => "gen_ai.operation.name" in span.attributes && "session.id" in span.attributes });
  ```

Other ways to send less:

- give your AI library its own tracer provider with the Appcues processor on it, if the library accepts one (for example, with Vercel AI SDK 7, `new OpenTelemetry({ tracer })` from `@ai-sdk/otel`, given a tracer from a provider whose processors include `spanProcessor(client)`), and put `user.id` and `session.id` on a span from that provider, because spans there don't see the app's request span;
- or, if you run an OpenTelemetry Collector, filter there.

**The raw OTLP endpoint**, for reference: the processor is a preconfigured OTLP export, and the endpoint takes standard OTLP from anything, for platforms that configure exporters only through settings. Use only the trace variables, so the key never reaches another OTLP destination and your metrics and logs are left alone. The endpoint is the full URL, `/v1/traces` included, since the trace-only variable adds no path (EU: `https://otlp.eu.appcues.net/v1/traces`); the protocol is set because some OpenTelemetry SDKs default to gRPC (Appcues takes OTLP/HTTP with protobuf or JSON, uncompressed, gzip or zstd); the header's space is written `%20`; and batches of 128 spans lower the chance of going over Appcues' 4,000,000-byte request limit (a request over it is refused with a 413 and dropped). The batch size counts spans, not bytes: for very large spans, lower it further:

```sh
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://otlp.appcues.net/v1/traces
OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf
OTEL_EXPORTER_OTLP_TRACES_HEADERS="Authorization=Bearer%20<app_id>:<secret>"
OTEL_BSP_MAX_EXPORT_BATCH_SIZE=128
```

</details>

### Identify and groups

Write profile and group properties when your app decides to, such as at login or when a chat starts, not on every turn:

```js
client.identify(userId, { plan: "pro", role: "admin" });
client.group(userId, companyId, { tier: "enterprise" });
client.track(userId, "Invoice Paid", { amount: 120 }, { groupId: companyId });
```

- **`client.identify(userId, properties?)`** writes the user's profile properties. **`client.group(userId, groupId, properties?)`** writes the group's properties and puts the user in it.
- **`client.track(userId, name, properties?, { groupId? }?)`** records a user's event outside a chat, such as from a billing webhook or a background job. It has no session or trace id.
- **`session.track(name, properties?, { turn? }?)`** records an event in the conversation, with the session's id and group. With `{ turn }`, or called inside one of the session's turns (`withTurn`), the event carries the turn's trace id, so it shows beside that turn.
- All four send in the background and return nothing. A user or group id that isn't a non-empty string tells `onError` and sends nothing. At most 4 writes send at once and 1,000 wait; past that a write is dropped and `onError` hears of it. Each write's properties are read when you call it. Send only your own properties: Appcues stamps the app, the SDK, the times and the identity itself. For targeting on this turn, use `context({ properties })`: Appcues writes them to the profile before it decides what to give.

### Scores

Pass along feedback your app already collects. When a user rates an assistant message, score it with the `traceId` you kept with it (`context.traceId` or `turn.traceId`, or your own tracing's trace id):

```js
session.score("user_feedback", { traceId: message.traceId, source: "user", value: true, label: "up" });
session.score("tool_quality", { traceId, spanId: span.spanId, value: 0.25, source: "llm_judge", scorer: "judge-v2" });
session.score("tone", { label: "formal" }); // no traceId: the whole session
session.score("user_feedback", { traceId, source: "user", retract: true }); // a user clearing their rating
```

Give a `value` (a number, or a boolean, which Appcues stores as 1 or 0), a `label`, or both. `dataType` defaults to `boolean` for a boolean value, `numeric` for a number and `categorical` for a label alone; one you give must agree, or `score` throws: `boolean` needs a boolean value, `numeric` a number (not a boolean), `categorical` a label and no value. `source` is `user`, `api` (default), `llm_judge` or `human_review`. A later score with the same target, `name`, `source` and `scorer` replaces the earlier one.

`turn.traceId` is `null` when tracing is off (no tracer provider). A `traceId` or `spanId` that is `null` or malformed sends nothing and `onError` hears of it (`endpoint: "score"`); `score` never throws for it. A missing name, or neither `value` nor `label`, still throws.

### Metadata

Pass `metadata` to `withTurn`, `turn.record`, a span's start or its `end`, to slice analytics by your own values (plan, app version, variant). Values are sent as `metadata.<key>` attributes: a string, a number or a boolean; anything else as its JSON text. Keys keep letters, digits and `_` (anything else becomes `_`) and up to 64 characters, so you can filter and group by them in Appcues. Two keys that become the same (`a-b` and `a_b`) keep one value, the later key's in sorted order, so use distinct keys. No personal data or secrets.

### Your own spans

Where no framework or instrumentation traces the model and tools for you, record them on the turn:

```js
await session.withTurn({ input: userMessage }, async (turn) => {
  const model = turn.startModelCall({ model: "gpt-6-luna", provider: "openai", input: messages });
  const tool = turn.startToolCall("get_order", { callId: "call_1", arguments: { id: 7 }, parent: model });
  try {
    tool.end({ result: await getOrder(7) });
  } catch (error) {
    tool.fail(error);
  }
  model.end({ output: reply, usage: { input: 300, output: 20 }, cost: 0.001 });
});
```

- `startModelCall` makes a `chat` span (kind `CLIENT`), `startToolCall` an `execute_tool` span. Their parent is `parent`, else the turn. Each carries `user.id` and `session.id`.
- These spans aren't made active (only the turn is). A call to the Appcues tool inside one passes `traceparent: span.traceparent` to `handleToolCall`, so Appcues' spans land under it.
- `span.end({ output, result, usage, cost, metadata })` or `span.fail(error)`. A span ended twice is ended once; ending never throws.
- Values are sent as given, however long: a string as is, anything else as its JSON text. Appcues limits sizes on its side.

### MCP tool calls

If you run an MCP server, record each tool call it serves, on a session for the calling user and the MCP session:

```js
const session = client.session(userId, { sessionId: mcpSessionId, groupId });
const span = session.startMcpToolCall(toolName, {
  clientName: clientInfo.name,
  clientVersion: clientInfo.version,
  protocolVersion, // the version the MCP session negotiated, such as "2025-06-18"
  arguments: args,
});
try { span.end({ result: await runTool(args) }); } catch (error) { span.fail(error); }
```

It is a `tools/call <tool>` span of kind `SERVER`, a child of the active span when there is one, else its own trace, with the channel, client, user, session and group Appcues' MCP analytics read. `clientVersion` and `protocolVersion` are sent as `mcp.client.version` and `mcp.protocol.version`, and left out when empty. A `tool` that isn't a non-empty string never throws: the span is named `tools/call`, with no tool name, and `onError` hears of it (`"traces"`). The `tools/call` span goes to Appcues under the default rule and the "only your turns" recipe.

### With your framework

Appcues reads `user.id` and `session.id` from any span in the trace: your request span, or the turn span, which `withTurn` gives them. Where a framework has its own way, it works too:

- **Vercel AI SDK 7** (`@ai-sdk/otel`): set `user.id` and `session.id` on the request span, or wrap the call in `withTurn`. For the context text in `messages`, pass `allowSystemInMessages: true` (see [the tool](#the-tool)).
- **Vercel AI SDK 6**: `experimental_telemetry: { isEnabled: true, metadata: { userId, sessionId } }`, or wrap in `withTurn`.
- **Mastra**: join the turn through `@mastra/otel-bridge` (experimental), on the provider `startTracing(client)` registered: `new Mastra({ observability: new Observability({ configs: { appcues: { serviceName: "agent", bridge: new OtelBridge() } } }) })`, with no `OtelExporter`, which makes its own trace with no user or session. Add the turn's `text` to the messages you pass to `agent.generate(messages)`. The bridge's optional peers resolve to OpenTelemetry 3.x, which clashes with the tracing entry's OpenTelemetry 2.x; pin them in `package.json`: `"overrides": { "@opentelemetry/sdk-node": "0.223.2", "@opentelemetry/auto-instrumentations-node": "0.80.0" }`.
- **LangChain.js / LangGraph.js** with OpenInference: wrap in `withTurn`. In Python, `using_attributes(user_id=, session_id=)`.
- **LangSmith**: keep it and turn on hybrid mode (`LANGSMITH_TRACING_MODE=hybrid`); `metadata: { user_id, session_id }` on the call. If your app has a tracer provider, add `spanProcessor(client)` to it.
- **Langfuse**: point its OpenTelemetry export at Appcues, or add `spanProcessor(client)` to the provider beside Langfuse's.
- **OpenAI Agents, Anthropic and other instrumented SDKs**: wrap the request in `withTurn`.

#### Next.js

Make the client once per process, on `globalThis`. Next.js loads `instrumentation.ts` and the routes as separate module graphs, so a plain `export const appcues = init(...)` makes two clients, and the routes would flush one with no spans:

```ts
// lib/appcues.ts
import { init, type Client } from "@appcues/agent-sdk";

const KEY = Symbol.for("appcues.client");

export function appcues(): Client {
  const g = globalThis as { [KEY]?: Client };
  return (g[KEY] ??= init({ appKey: process.env.APPCUES_APP_KEY! }));
}
```

Register the Appcues processor in `instrumentation.ts`, beside any you already have. `registerOTel` sets up the provider, so `startTracing` isn't needed:

```ts
import { registerOTel } from "@vercel/otel";
import { spanProcessor } from "@appcues/agent-sdk/tracing";
import { appcues } from "./lib/appcues";

export function register() {
  registerOTel({ serviceName: "support-agent", spanProcessors: ["auto", spanProcessor(appcues())] });
}
```

Routes call `appcues()` too. The [Next.js example](examples/nextjs) is a whole streamed route.

Use the Node runtime (the default) for streamed routes: on the Edge runtime, `@vercel/otel` ends a request's open spans when the route returns its response, so a streamed turn ends without its output and usage.

## Step 2: Act

Let Appcues change what the agent does: `context` picks what this user should get this turn, as text to add to the conversation, and the tool lets the model load more, track events and update profile properties. Act is safe to add right away. Until an agent experience is published, nothing qualifies, so `context` returns quickly with no text and the tool has nothing to load: the agent behaves as before. Once you publish content, it takes effect with no deploy.

### Context

```js
const context = await session.context({ state: conversation.appcuesState });
conversation.appcuesState = context.state; // save it with the conversation
if (context.text) conversation.messages.push({ role: "developer", content: context.text }); // into the history, once
```

With Anthropic's Messages API, add it as a system message right after the user's:

```js
conversation.messages.push({ role: "user", content: userText });
if (context.text) conversation.messages.push({ role: "system", content: context.text });
```

Anthropic takes a `system` message in `messages` only after a user message, and only last or followed by an assistant message. Some models (Claude Sonnet 5, among others) refuse it with a 400: on those, put the text in the user message instead.

**Add `context.text` to the conversation history as a message, on the turn it arrives, and keep it there.** Don't rebuild the system prompt or instructions from it each turn: Appcues gives each item once per session, so a later turn's `text` doesn't repeat it, and an item rebuilt away after turn 1 is lost. (OpenAI Responses `instructions` don't carry over between turns, so use an input message there.) `conversation.messages` is the model's history, not what the chat UI shows: keep the display messages separately, or skip system and developer messages when rendering.

`session.context({ state?, url?, properties?, traceparent? })` asks Appcues what this user should get this turn. It resolves to:

```js
{
  immediate: [{ id, body }],          // the immediate items this call gave
  conditional: [{ id, condition }],   // the library items this call offered
  text: "…",                          // each body in <instruction>, then the library in <loadable_context>; "" with no items
  state: "…",                         // pass it to the next turn's context()
  traceId: "…",                       // the trace this turn is recorded on
}
```

`text` reads as your app's own instructions: each immediate item in `<instruction>` tags, with no id, then the library, when this turn offers one, in `<loadable_context>`:

```text
<instruction>
Mention the webinar on Thursday.
</instruction>

<loadable_context>
More instructions for this chat, loaded when their criteria match: call `appcues_agent_context` with action `load` and the id as `experience_id`. Do not invent ids.

| id | criteria |
| --- | --- |
| exp-cond-1 | User asks about invoices |
</loadable_context>
```

The SDK keeps nothing between turns:

- **`state`.** Store it with the conversation and pass it to the next turn's `context()`. Leave it out on the first turn. If it's lost, Appcues starts over: it gives the items again every turn and records each as started again.
- **`traceId`** is the trace Appcues recorded the call on: the one Appcues answers with; when it gives none, the trace of the `traceparent` you passed, else the active span's (the turn's, inside `withTurn`). Keep it with the assistant message it produced; it is how you [score](#scores) that message later. `turn.traceId` is the same id.
- `properties` are set on the user profile before targeting. `url` is the page the user is on.
- Inside `withTurn` the call carries the turn's `traceparent`, so Appcues' own spans (what it qualified, gave and loaded) land on the turn's trace.
- **It fails open.** A non-200, a timeout (`timeoutMs`, 3 seconds by default), a connection error or an unreadable answer returns no items and the `state` you passed, so you keep it, and `onError` hears of it. It never throws and never retries: a retry would record Appcues' events twice.

### The tool

The model loads library items, tracks events and updates profile properties through one tool, `appcues_agent_context`. `tool()` is `{ name, description, inputSchema }`, a copy of Appcues' definition bundled in the SDK. Wrap it in your provider's shape and pass the model's calls to the SDK:

```js
const { name, description, inputSchema } = Appcues.tool();
```

```js
// OpenAI Responses API
const tools = [{ type: "function", name, description, parameters: inputSchema, strict: true }];

input.push(...response.output); // the model's calls go in the history before their results
for (const item of response.output) {
  if (item.type === "function_call" && item.name === name) {
    const { text } = await session.handleToolCall(item.arguments); // the JSON string, as given
    input.push({ type: "function_call_output", call_id: item.call_id, output: text });
  }
}
```

```js
// OpenAI Chat Completions
const tools = [{ type: "function", function: { name, description, parameters: inputSchema, strict: true } }];

messages.push(message); // the assistant message with the calls goes before their results
for (const call of message.tool_calls ?? []) {
  if (call.function.name === name) {
    const { text } = await session.handleToolCall(call.function.arguments);
    messages.push({ role: "tool", tool_call_id: call.id, content: text });
  }
}
```

```js
// Anthropic Messages API
const tools = [{ name, description, input_schema: inputSchema }];

for (const block of message.content) {
  if (block.type === "tool_use" && block.name === name) {
    const { text, isError } = await session.handleToolCall(block.input);
    results.push({ type: "tool_result", tool_use_id: block.id, content: text, is_error: isError });
  }
}
```

**The tool's handler must reach this request's session**, since the session is made per request. Either build the tool (or the agent) per request, as the snippets below do, or register it once and pass the session through the framework's per-request context (Mastra's `requestContext`, below). The schema from `tool()` is the same either way.

`handleToolCall(args, { attributes?, traceparent? })` sends the arguments as the model gave them (an object or a JSON string) and resolves to `{ text, isError }` for the model. `attributes` are set on a tracked event over the model's. When Appcues can't be reached it resolves to `{ text: "Appcues context is unavailable right now. Continue without it.", isError: true }`.

**Vercel AI SDK:**

```js
import { jsonSchema, tool } from "ai";

const tools = {
  [name]: tool({
    description,
    inputSchema: jsonSchema(inputSchema),
    execute: async (args) => (await session.handleToolCall(args)).text,
  }),
};
```

AI SDK 7 has no `developer` role, and refuses a system message inside `messages` unless you pass `allowSystemInMessages: true` to the call, such as `generateText` (else it throws `AI_InvalidPromptError`). Add `context.text` as `{ role: "system", content: context.text }` with that option set.

**LangChain.js:**

```js
import { tool } from "@langchain/core/tools";

const appcuesTool = tool(async (args) => (await session.handleToolCall(args)).text, { name, description, schema: inputSchema });
```

**OpenAI Agents SDK:**

```js
import { tool } from "@openai/agents";

const appcuesTool = tool({ name, description, parameters: inputSchema, strict: true, execute: async (args) => (await session.handleToolCall(args)).text });
```

**Mastra:**

```js
import { createTool } from "@mastra/core/tools";
import { RequestContext } from "@mastra/core/request-context";
import { z } from "zod";

// Registered once, with the agent: it reads this request's session from the request context.
const appcuesTool = createTool({
  id: name,
  description,
  inputSchema: z.fromJSONSchema(inputSchema),
  execute: async (args, { requestContext }) => (await requestContext.get("appcuesSession").handleToolCall(args)).text,
});

// Per request:
const result = await agent.generate(messages, { requestContext: new RequestContext([["appcuesSession", session]]) });
```

Mastra accepts the context text as a system message in `messages`.

**Allowing only load.** The tool can also track events and update profile properties. To let the model only load content, take the other actions out of the schema you give it, and answer any other action yourself, without calling `handleToolCall`:

```js
const { name, description, inputSchema } = Appcues.tool();
const loadOnly = structuredClone(inputSchema);
loadOnly.properties.action.enum = ["load", null]; // give the model `loadOnly`

// Where you handle the model's call:
let action = null;
try {
  action = (typeof args === "string" ? JSON.parse(args) : args)?.action;
} catch {}
const { text } = action === "load" ? await session.handleToolCall(args) : { text: "Only load is allowed." };
```

## Full install: one request, end to end

The recommended setup, with Listen and Act: load the conversation, make the session, run the turn with Appcues' context, save the state.

```js
async function handleChat(req) {
  const conversation = await loadConversation(req.conversationId);
  const session = client.session(req.userId, { sessionId: conversation.id, groupId: req.companyId });

  const reply = await session.withTurn({ input: req.message }, async (turn) => { // Listen: traces the turn
    const context = await session.context({ state: conversation.appcuesState, url: req.pageUrl, properties: { plan: req.plan } }); // Act
    conversation.appcuesState = context.state;
    if (context.text) conversation.messages.push({ role: "developer", content: context.text });
    conversation.messages.push({ role: "user", content: req.message });
    const answer = await runModel({ instructions: systemPrompt, messages: conversation.messages, tools: [appcuesTool] }); // Act: the tool
    turn.record({ output: answer.text, model: "gpt-6-luna", provider: "openai", usage: answer.usage }); // Listen
    return { text: answer.text, traceId: turn.traceId };
  });

  conversation.messages.push({ role: "assistant", content: reply.text, traceId: reply.traceId });
  await saveConversation(conversation);
  return reply.text;
}
```

### Runtimes

The SDK sends everything over `fetch` and imports no Node built-in, so it bundles for Node, Vercel Edge and Cloudflare Workers. Those runtimes have `AsyncLocalStorage`, and `startTracing(client)` uses it to carry the turn across `await` on its own. Workers: enable [`nodejs_compat`](https://developers.cloudflare.com/workers/runtime-apis/nodejs/) (on by default from compatibility date 2026-08-04), which gives `process.getBuiltinModule`. Where a runtime has no `AsyncLocalStorage`, the turn is active only until the first `await`: pass `parent: turn` (or a span) to `startModelCall` and `startToolCall`, and `traceparent: turn.traceparent` to `context()` and `handleToolCall()`. `startTracing(client)` tells `onError` once when it registers no context manager for this reason, as on Node below 20.16. The exporter also runs in a browser (uncompressed, since Appcues' CORS preflight doesn't allow `Content-Encoding`), for demos only: wherever it runs, the key belongs on a server.

## Reference

### Serverless

**Flush before returning.** `identify`, `group`, `track` and `score` writes and spans are sent in the background. Before a serverless function returns, or a script exits:

```js
await client.flush({ timeoutMs: 2000 }); // waits for the writes, exports the spans, then any turns just ending
```

A streamed reply outlives the handler's `return`, so flush once the stream is done: `flush` exports what is ready first, then waits for turns whose promises have all settled. A turn still streaming, such as another request's, isn't waited for or reported; a later flush exports it, and `shutdown` waits for every `withTurn` function still running and every turn that has been ended, including one ended while shutdown waits (a `startTurn` turn never ended isn't known to the SDK), and for the writes those functions and the turns' `waitUntil` work make while it waits. Where the platform keeps the function alive for background work, hand it the flush, started once the stream is done: `after(() => client.flush())` in Next.js (it runs after the response is sent); elsewhere chain it on the promise the turn waits for, as `const flushed = done.catch(() => {}).then(() => client.flush())`, then `waitUntil(flushed)` from `@vercel/functions` or `ctx.waitUntil(flushed)` in Workers (the platform's, not `turn.waitUntil`, which would wait on itself). A flush started before the stream ends doesn't wait for it.

Pass a timeout: with Appcues unreachable, each write can wait out its own 15-second timeout, and the function would wait with it.

`flush({ timeoutMs })` waits at most `timeoutMs` in all (default 15000) and never throws or rejects: a `timeoutMs` that isn't a positive number tells `onError` (`"traces"`) and it waits the default. On a disabled client it returns at once. When the time runs out it resolves, and what it knows is still unsent goes to `onError` (the write's endpoint, such as `"track"`, with how many are unsent, or `"traces"`). Treat the report as a lower bound: a write started by `waitUntil` work late in `shutdown` may not be counted, and a slow write can hold up spans that were ready to export, so they may be cut off at the deadline too. At the deadline, the writes and exports still sending are aborted, so nothing the SDK started keeps the process alive; a write made after `shutdown` still sends. A turn waits at most 10 minutes for its promises once it ends; a turn from `startTurn` never ended is never sent. The span queue holds up to 2048 spans, counted, not sized, so very large spans take memory until they're sent. `client.shutdown({ timeoutMs })` flushes, then shuts the processor down, within the same limit; after `startTracing(client)`, it also unregisters the global provider, so a later client can start tracing with its own key.

### Usage

`usage` (on `turn.record` and `span.end`) takes the usage object your model SDK returned, as it came, or the SDK's own `{ input, output, cacheRead, cacheWrite, reasoning }`. The shape is told by its keys; the SDK's own keys win. `input` is sent as every input token, cached ones included, so input plus output is the total, and the cache counts are parts of it. A turn's `usage` is its total and replaces the sum of its model-call spans; with none, Appcues totals the turn from those spans.

| Shape | Keys read | `input` sent |
|---|---|---|
| The SDK's own | `input`, `output`, `cacheRead`, `cacheWrite`, `reasoning` | `input` |
| OpenAI Chat Completions | `prompt_tokens`, `completion_tokens`, `prompt_tokens_details.cached_tokens`, `completion_tokens_details.reasoning_tokens` | `prompt_tokens` (counts the cached tokens) |
| OpenAI Responses | `input_tokens`, `output_tokens`, `input_tokens_details.cached_tokens`, `output_tokens_details.reasoning_tokens` | `input_tokens` (counts the cached tokens) |
| Anthropic Messages (any `cache_*_input_tokens` key, even null) | `input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens` | `input_tokens` + `cache_read_input_tokens` + `cache_creation_input_tokens` |
| Vercel AI SDK 5 and later | `inputTokens`, `outputTokens`, `inputTokenDetails.cacheReadTokens` / `cacheWriteTokens`, `outputTokenDetails.reasoningTokens` (AI SDK 5: `cachedInputTokens`, `reasoningTokens`) | `inputTokens` (counts the cached tokens, except with AI SDK 5's Anthropic provider: see below) |
| LangChain `usage_metadata` | `input_tokens`, `output_tokens`, `input_token_details.cache_read` / `cache_creation`, `output_token_details.reasoning` | `input_tokens` (counts the cached tokens) |

Another shape, or a count that isn't a whole number of zero or more, sends no token counts, never throws, and tells `onError` (`endpoint: "traces"`, naming the keys, never the values). With AI SDK 5, the Anthropic provider's `inputTokens` leaves out cached tokens, so pass `providerMetadata.anthropic.usage` instead (AI SDK 6 and later count them).

### Errors

- **Programmer errors throw** a `TypeError` at the call: a bad `init` (a `fetch` that isn't a function, options that aren't an object), properties that aren't an object, a bad `score`. A disabled client, or a session made with a bad id, checks nothing and throws nothing. No config value throws (see [Options](#options)). Nor does a bad id, since ids are runtime data: a user or session id at `session` that isn't a non-empty string tells `onError` (`endpoint: "session"`) and the session's calls do nothing, as a disabled client's do; a bad user or group id at `identify`, `group` or `client.track` tells `onError` (that write's endpoint) and sends nothing.
- **Nothing else throws.** Network failures and bad answers fail open. `onError({ endpoint, status, error })` hears each one: `endpoint` is `"identify"`, `"group"`, `"track"`, `"score"`, `"context"`, `"tool"`, `"init"` (a bad config value, given with a key), `"session"` (a bad user or session id) or `"traces"` (a span export the SDK gave up on or dropped, `startTracing(client)` finding another provider or no context manager, or a span the SDK couldn't start because another span processor threw; the turn then runs unrecorded); `status` is the HTTP status, or `null` with `error` set. A write's `4xx` also sets `error` to Appcues' reason, from the response's `message` (at most 300 characters, never the key, with control characters, line separators and bidi controls made spaces). If your hook throws, the SDK ignores it. Without `onError`, each failure is a `console.warn` (your logging decides what to keep); pass `onError: () => {}` to silence it. The key is never in a failure the SDK builds; an error thrown by a `fetch` you pass to `init` is passed on as it is, so check what yours puts in its errors before logging them.
- **A value a turn or span can't read** (its `toString` or `toJSON` throws, or it nests too deep) is left out of the span and told to `onError` (`"traces"`) each time, naming its kind: metadata, the tools list, or any other value. So is usage in a shape the SDK doesn't read, and each argument in the wrong shape, which is left out: a tool name that isn't a non-empty string (`startToolCall`, `startMcpToolCall`), `metadata` that isn't an object, `tools` that isn't an array. A `tools` list with items that aren't strings keeps its strings and drops the rest, and is told like a `tools` that isn't an array. Nothing is deduplicated: each problem is told every time it happens.

### Options

`init({ appKey, ...options })`:

| Option | |
|---|---|
| `appKey` | The app's key, `<app_id>:<secret>`. Unset, null or blank: the SDK is off, silently. |
| `endpoint` | Optional. Unset, null or blank: `https://otlp.appcues.net`. EU apps set `https://otlp.eu.appcues.net`; a test server its own URL. |
| `timeoutMs` | Optional. How long `context` and the tool call wait, in milliseconds (1 to 60000). Default 3000. A lower value fails open sooner, but Appcues may already have given a once-only item to a call the SDK gave up on. The writes (`identify`, `group`, `track`, `score`) give up after 15 seconds. |
| `enabled` | Optional kill switch. Default on. `false` turns the SDK off silently, keeping the key in place; nothing else is then checked or reported. |
| `onError` | Optional hook. Default: a `console.warn` line. See [Errors](#errors). |
| `fetch` | Code-only: a test double or a proxy. It carries `context`, the tool, the writes and this client's span exports. |

- **No key is off and silent.**
- **A bad value is reported and never crashes.** With a key set, a malformed key, an endpoint that isn't a base URL (`http://` or `https://`, a host and an optional path, with no credentials, query or fragment), or an `enabled` that isn't `true` or `false` turns the SDK off; a `timeoutMs` outside 1 to 60000 gives the default. Each is told when the client is made (`endpoint: "init"`), naming the option and what it needs, never the key. Surrounding whitespace is trimmed first. Only code-only mistakes throw: a `fetch` or `onError` that isn't a function, options that aren't an object.
- **Nothing runs until used.** Importing the SDK or making a client does no I/O, starts no timers, reads no environment variables and registers no OpenTelemetry globals or exit hooks; `startTracing` registers its provider when you call it. A client that is off starts nothing, its span processor included.

### API reference

| Call | Returns |
|---|---|
| `init({ appKey, ...options })` | `Client` |
| `tool()` | the tool definition, `{ name, description, inputSchema }` |
| `client.session(userId, { sessionId, groupId? })` | `Session`; sends nothing |
| `client.identify(userId, properties?)` / `client.group(userId, groupId, properties?)` | `void` |
| `client.track(userId, name, properties?, { groupId? }?)` | `void` |
| `client.flush({ timeoutMs? }?)` / `client.shutdown({ timeoutMs? }?)` | `Promise<void>`; never throws or rejects, waits at most `timeoutMs` (default 15000; a bad value is reported and the default used) |
| `session.context({ state?, url?, properties?, traceparent? }?)` | `Promise<{ immediate, conditional, text, state, traceId }>` |
| `session.handleToolCall(args, { attributes?, traceparent? }?)` | `Promise<{ text, isError }>` |
| `session.withTurn({ input?, metadata? }?, fn)` | `Promise<fn's result>` |
| `session.startTurn({ input?, metadata? }?)` | `Turn`, not made active; end it with `turn.end` or `turn.fail` |
| `turn.end({ output?, model?, provider?, usage?, cost?, tools?, metadata? }?)` / `turn.fail(error)` | `void`; only the first counts. `input` is given when the turn starts |
| `turn.waitUntil(promise)` | `void`; the turn ends once `fn` (or `turn.end`) and every waited promise have settled |
| `session.track(name, properties?, { turn? }?)` | `void` |
| `session.score(name, { traceId?, spanId?, value?, label?, dataType?, source?, scorer?, comment?, retract? })` | `void` |
| `session.startMcpToolCall(tool, { clientName?, clientVersion?, protocolVersion?, arguments?, metadata? }?)` | `Span` |
| `turn.record({ input?, output?, model?, provider?, usage?, cost?, tools?, metadata? })` | `void`; any part may be a promise, which the turn waits for |
| `turn.startModelCall({ model?, provider?, input?, metadata?, parent? }?)` / `turn.startToolCall(name, { callId?, arguments?, metadata?, parent? }?)` | `Span` |
| `span.end({ result?, output?, usage?, cost?, metadata? }?)` / `span.fail(error)` | `void` |

From `@appcues/agent-sdk/tracing`:

| Call | Returns |
|---|---|
| `spanProcessor(client, { shouldExportSpan? }?)` | `SpanProcessor`, the same one every call for a client |
| `startTracing(client, { serviceName?, shouldExportSpan? }?)` | `boolean`: `false` when another provider is registered |
| `isDefaultExportSpan(span)` | `boolean`: the default `shouldExportSpan` |

Fields: `client.appId`; `session.userId`, `session.sessionId`, `session.groupId`; `turn.traceId`, `turn.spanId`, `turn.traceparent`; `span.traceId`, `span.spanId`, `span.traceparent` (each `null` with no tracer provider). `parent` takes a span or the turn.

### What the SDK writes

<details>
<summary>The requests</summary>

Each write is one JSON `POST` with the app key, to the same host as `context`. The key names the account and the app. A `4xx` records nothing; the SDK tells `onError` and never retries. Appcues refuses, and the SDK doesn't check:

- a `track` name starting with `appcues:` or `appcues_synthetic:` (in any case), or `NPS Score`, which are reserved;
- in `identify` and `group`, a property name that is empty or starts with `_`;
- in `track`, an empty attribute name (`""`). A name starting with `_` is accepted; `sessionId`, `userId` and `_identity` are dropped, not refused;
- a blank (whitespace-only) `track` or score name;
- more than 50 properties or attributes, names over 255 bytes, a property value over 2,048 bytes as JSON, or values nested over 32 levels;
- a `track` name over 500 bytes or with control characters; a score's `name`, `label` or `scorer` with control characters; a score's `name` or `label` over 255 bytes, its `scorer` over 1,000 bytes or its `comment` over 2,048 bytes; an id over 1,000 bytes.

| Call | Endpoint | Body |
|---|---|---|
| `client.identify(userId, properties)` | `/v1/agent/identify` | `user_id`, `properties` |
| `client.group(userId, groupId, properties)` | `/v1/agent/group` | `user_id`, `group_id`, `properties` |
| `client.track(userId, name, properties, { groupId })` | `/v1/agent/track` | `user_id`, `name`, `attributes` (the properties), `group_id` (when given), `timestamp` |
| `session.track(name, properties)` | `/v1/agent/track` | `user_id`, `name`, `attributes` (the properties), `session_id`, `group_id` (the session's, when it has one), `trace_id` (the `turn` given, else inside one of the session's turns), `timestamp` |
| `session.score(name, opts)` | `/v1/agent/score` | `user_id`, `name`, `session_id`, `data_type`, `source`, and those given of `trace_id`, `span_id`, `value`, `label`, `scorer`, `comment`, `retract`, with the session's `group_id` and a `timestamp` |

`timestamp` is the time of the call, in Unix milliseconds. Appcues adds the rest itself: the app, the SDK's name and version (from the `User-Agent`), the profile's seen and updated times, and each event's identity, session and trace. It builds the `appcues:agent_score` event from a score's fields.

Appcues records sessions, experience starts and its own spans from the context and tool calls; the SDK doesn't send them.

</details>

### Testing

Inject `fetch` to see what the SDK sends without a network:

```js
const calls = [];
const client = Appcues.init({
  appKey: "app-1:secret",
  fetch: async (url, init) => (calls.push({ url, body: JSON.parse(init.body) }), Response.json({ items: [], state: null })),
});
```

`await client.flush()` before asserting on the writes.

```bash
npm test
```

## License

MIT. See [LICENSE](LICENSE).
