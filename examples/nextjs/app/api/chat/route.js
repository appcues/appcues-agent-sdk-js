// POST /api/chat { userId, conversationId, message }: the answer, streamed as it arrives in the AI
// SDK's UI message stream (server-sent events, what useChat reads). Its last part says how it ended:
// a completed answer's "finish" carries its id, { answerId }, for rating it; an answer that didn't
// complete gets an "error" part, and its "finish" has no id.
import { randomUUID } from "node:crypto";
import { createOpenAI } from "@ai-sdk/openai";
import { trace } from "@opentelemetry/api";
import { createUIMessageStream, createUIMessageStreamResponse, isStepCount, streamText } from "ai";
import { after } from "next/server";
import { appcues } from "../../../lib/appcues.js";
import { conversation as load } from "../../../lib/conversations.js";
import { toolsFor } from "../../../lib/tools.js";

// The Node runtime (Next's default), not Edge: the tracing setup in instrumentation-node.js is Node-only.
export const runtime = "nodejs";

const MODEL = process.env.OPENAI_MODEL || "gpt-6-luna";
const INSTRUCTIONS = "You are a friendly travel assistant. Keep answers short.";
const MAX_STEPS = 5; // at most this many model calls per answer; the last one may not call a tool
const TIMEOUT_MS = Number(process.env.MODEL_TIMEOUT_MS) || 60_000; // an answer's model calls, in all
const openai = createOpenAI(); // reads OPENAI_API_KEY and OPENAI_BASE_URL
// The stream parts sent to the browser: the answer's text and how it ended. The rest (tool calls and
// results, reasoning) stays on the server.
const FORWARD = new Set(["start", "text-start", "text-delta", "text-end", "error"]);

export async function POST(req) {
  const { userId, conversationId, message } = await req.json();
  const strings = [userId, conversationId, message].every((value) => typeof value === "string" && value);
  if (!strings) return Response.json({ error: "userId, conversationId and message are required strings" }, { status: 400 });
  const conversation = load(conversationId, userId);
  if (!conversation) return Response.json({ error: "no such conversation for this user" }, { status: 404 });
  // One answer at a time per conversation: a request while one streams would interleave the history
  // and the state. The flag clears once the stream has settled.
  if (conversation.answering) return Response.json({ error: "this conversation is still answering" }, { status: 409 });
  conversation.answering = true;

  try {
    // Listen: name the user and the conversation on this request's span, which Next.js traces.
    // Appcues reads them from any span of the trace; the AI SDK's spans below join it. The trace id
    // is kept with the answer, to score it if the user rates it.
    const span = trace.getActiveSpan();
    span?.setAttributes({ "user.id": userId, "session.id": conversation.id });
    const traceId = span?.spanContext().traceId ?? null;

    // A session for this request, for Act and the rating: the user and the conversation, whose id is
    // the same on every request of that conversation. It sends nothing.
    const session = appcues().session(userId, { sessionId: conversation.id });

    // Act: what Appcues has for this user now, given the conversation's state. The properties this
    // answer's targeting needs go with it (from your user record), written to the profile first.
    const context = await session.context({ state: conversation.state, properties: { plan: "pro" } });
    // Appcues gives each item once, so the new state and the context's text are saved now, apart from
    // the answer: a failed answer doesn't lose them. The text goes into the history as a system
    // message, so later requests still have it.
    conversation.state = context.state;
    if (context.text) conversation.messages.push({ role: "system", content: context.text });
    const messages = [...conversation.messages, { role: "user", content: message }];

    // Listen: the AI SDK traces each model and tool call, tokens included. There's no turn code.
    const result = streamText({
      model: openai(MODEL),
      instructions: INSTRUCTIONS,
      messages,
      allowSystemInMessages: true, // for the context's system messages in the history
      tools: toolsFor(session),
      stopWhen: isStepCount(MAX_STEPS),
      prepareStep: ({ steps }) => (steps.length === MAX_STEPS - 1 ? { toolChoice: "none" } : undefined),
      abortSignal: req.signal, // the user disconnected: stop the model's stream
      timeout: TIMEOUT_MS, // a stalled stream fails, and frees the conversation
    });

    // Once it has streamed, a completed answer is saved: its messages, and the answer with its trace
    // id, for rating it later. One that failed partway, was cut off or stopped on a disconnect has
    // streamed partial text: it isn't saved, nor can it be rated (it gets no id), and its message
    // isn't kept in the history. The AI SDK's spans record the error.
    const id = randomUUID();
    const saved = Promise.all([result.finishReason, result.text, result.responseMessages])
      .then(
        ([finishReason, text, response]) => {
          if (finishReason !== "stop" || !text.trim()) return false;
          conversation.messages = [...messages, ...response]; // every step's: tool calls, results, the answer
          conversation.answers.push({ id, text, traceId });
          return true;
        },
        () => false, // a stream that failed before any output
      )
      .finally(() => (conversation.answering = false));
    // Listen: once the answer has streamed, or the stream has stopped, send the spans before the
    // function can be frozen.
    after(() => saved.then(() => appcues().flush()));

    // The answer's text as it comes, then how it ended, once it's known: the id only if it was
    // saved, else an explicit error (unless the stream already sent one), so partial text never
    // reads as a whole answer. Only the parts the browser needs go out: the tool calls and their
    // results (Appcues' context among them) stay on the server. A finish part always ends it.
    const stream = createUIMessageStream({
      execute: async ({ writer }) => {
        let failed = false;
        try {
          for await (const part of result.toUIMessageStream({ sendFinish: false, onError: () => "The answer failed." })) {
            if (part.type === "error") failed = true;
            if (FORWARD.has(part.type)) writer.write(part);
          }
        } catch {
          // The stream broke off: said below, as for any answer that didn't complete.
        }
        const kept = await saved;
        if (!kept && !failed) writer.write({ type: "error", errorText: "The answer didn't complete." });
        writer.write({ type: "finish", ...(kept && { messageMetadata: { answerId: id } }) });
      },
      onError: () => "The answer failed.",
    });
    return createUIMessageStreamResponse({ stream });
  } catch (error) {
    conversation.answering = false; // the request failed before its stream started
    throw error;
  }
}
