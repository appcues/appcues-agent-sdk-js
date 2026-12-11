# Next.js example

A chat API on the Next.js App Router that streams each answer with the Vercel AI SDK (`streamText`), with a full Appcues install: Listen, then Act.

Listen works out of the box: the app has no turn code. Next.js traces each request and the AI SDK each model and tool call. The SDK's processor sends, by default, the AI SDK's spans and the request span that names the user; Next.js's other request spans and the model's HTTP calls stay in the app.

- [`instrumentation-node.js`](instrumentation-node.js): `registerOTel` from `@vercel/otel`, with `spanProcessor(appcues())` beside the defaults, and the AI SDK's telemetry.
- [`app/api/chat/route.js`](app/api/chat/route.js): one answer per request. It names the user and the conversation with `user.id` and `session.id` on the request's span, one line, and keeps that span's trace id with the answer. Then a session for Act: Appcues' context with the conversation's `state` and the `properties` this answer's targeting needs, the Appcues tool and the app's `check_hours` tool. At most 5 model calls, and `after(() => appcues().flush())`. Appcues' new `state` and the context's text are saved as soon as `context` returns, since Appcues gives each item once; the user's message and the answer are saved only once the answer has completed. The answer streams in the AI SDK's UI message stream, which `useChat` reads, with only the parts the browser needs: the text, an `error` if the answer failed, and a `finish` part that always ends the stream and says how the answer ended. The tool calls and their results, Appcues' context among them, stay on the server. One answer at a time per conversation: a request while one streams gets a 409.
- [`app/api/rate/route.js`](app/api/rate/route.js): a thumbs up or down on an answer, by its id, as a `score` on the trace of the request that produced it. Only a completed answer can be rated. A conversation belongs to the user who started it: both routes return 404 for anyone else's. In this example `userId` comes from the request body; a real app takes it from its own authenticated session, or the check isn't a boundary (see `lib/conversations.js`).
- [`lib/appcues.js`](lib/appcues.js): one client per process, kept on `globalThis`. Next loads instrumentation and the routes as separate module graphs, and a module-level client would be two, so the routes' `flush()` would miss the spans.
- [`lib/conversations.js`](lib/conversations.js): each conversation's messages, Appcues `state` and completed answers with their ids and trace ids. They're kept in memory here; your app keeps them with its conversations.

The routes run on the Node runtime, as the tracing setup does.

If the user disconnects mid-answer, `req.signal` stops the model's stream. An answer whose model calls take more than 60 seconds in all (`MODEL_TIMEOUT_MS`) is stopped, and the AI SDK's spans record the error. An answer that doesn't complete (it fails partway, the model's connection drops, it is cut off, or it is stopped) has streamed partial text, then an `error` part, and its `finish` part has no answer id: it isn't saved and can't be rated, and the UI can show it failed; the conversation keeps Appcues' context and answers the next message.

## Run it

Node 22.3 or later. Install the SDK at the repository root first (`npm install` there builds `dist/`), then:

```sh
cd examples/nextjs
npm install
npm run build
npm start              # http://localhost:3000; with no keys, against the stubs in ../stub
```

To use the real services, copy `.env.example` to `.env` and set `APPCUES_APP_KEY` and `OPENAI_API_KEY` (see [../README.md](../README.md)).

Chat, and watch the answer stream in as server-sent events (`-N` turns off curl's buffering):

```sh
curl -N localhost:3000/api/chat -H 'content-type: application/json' \
  -d '{"userId":"u1","conversationId":"c1","message":"Any tips for a ski trip?"}'
```

Each `text-delta` part carries a piece of the text. A completed answer ends with a `finish` part carrying its id, `"messageMetadata":{"answerId":"…"}`; one that didn't complete has an `error` part, then a `finish` part with no id. Rate it by that id:

```sh
curl localhost:3000/api/rate -H 'content-type: application/json' \
  -d '{"userId":"u1","conversationId":"c1","answerId":"<answerId>","up":true}'
```

## What reaches Appcues

- **Listen:** for each request, the route's span with the user and the conversation, and under it the AI SDK's spans for each model call, with its tokens, and for each tool call. Next.js's other spans and the model's HTTP calls aren't sent (they have no `gen_ai.*` attribute and don't name the user), and the SDK's own requests to Appcues are never traced. Also the rating as a `user_feedback` score on the answer's trace.
- **Act:** the context call, with the user's `properties` (written to their profile before targeting), and each call the model makes to the Appcues tool, on the same trace.

In CI, [`test.sh`](test.sh) builds the app, starts it against the stubs, runs a conversation, rates an answer by its id, checks that a timed-out answer keeps Appcues' state and context that a failed or dropped one says so in its stream, with no answer id, that no tool data reaches the browser, and checks what reached the stubs, spans included.
