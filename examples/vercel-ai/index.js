// A terminal chat on the Vercel AI SDK, streamed, with a full Appcues install: Listen, then Act.
// Run: npm install, npm start. With no keys it runs against stubs: see ../README.md.
import { randomUUID } from "node:crypto";
import readline from "node:readline/promises";
import { createOpenAI } from "@ai-sdk/openai";
import { OpenTelemetry } from "@ai-sdk/otel";
import * as Appcues from "@appcues/agent-sdk";
import { startTracing } from "@appcues/agent-sdk/tracing";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import { isStepCount, jsonSchema, registerTelemetry, streamText, tool } from "ai";
import { useStubs } from "../stub/index.js";

// Not for your app: reads .env, then stands in for each service whose key isn't set. Without
// it, load your keys your own way (`node --env-file=.env`, or your platform's settings).
await useStubs("openai");

const MODEL = process.env.OPENAI_MODEL || "gpt-6-luna";
const INSTRUCTIONS = "You are a friendly travel assistant. Keep answers short.";

// Listen, out of the box: init and tracing send the AI SDK's own tracing to Appcues' agent
// analytics: its spans carry gen_ai.* attributes, which the SDK sends by default. There's no turn
// code: the AI SDK already traces each model and tool call.
const client = Appcues.init({ appKey: process.env.APPCUES_APP_KEY });
// No tracer provider in this app yet, so the SDK registers one that sends spans to Appcues.
// The AI SDK's telemetry then traces each model and tool call onto it, tokens included.
startTracing(client, { serviceName: "vercel-ai-example" });
registerTelemetry(new OpenTelemetry());
const tracer = trace.getTracer("vercel-ai-example");

const USER_ID = "example-user";

const openai = createOpenAI(); // reads OPENAI_API_KEY and OPENAI_BASE_URL

// Act: the properties this user's targeting needs (from your user record). They go with the first
// turn's context, which writes them to the profile before Appcues targets.
const PROPERTIES = { plan: "pro", favoriteActivity: "skiing" };

// The app's own tool, beside Appcues'. A mock: a real app would look the hours up.
const checkHours = tool({
  description: "The travel desk's opening hours on a day of the week.",
  inputSchema: jsonSchema({ type: "object", properties: { day: { type: "string" } }, required: ["day"], additionalProperties: false }),
  execute: async ({ day }) => `The travel desk is open 9am to 5pm on ${day}.`,
});

// Act: the Appcues tool, as an AI SDK tool that hands the model's calls to this request's session.
const { name, description, inputSchema } = Appcues.tool();
const toolsFor = (session) => ({
  [name]: tool({ description, inputSchema: jsonSchema(inputSchema), execute: async (args) => (await session.handleToolCall(args)).text }),
  check_hours: checkHours,
});

// At most this many model calls per reply; the last one may not call a tool, so it answers.
const MAX_STEPS = 5;

// The conversation, as a server app would save it with its conversation record: its id, the
// messages, Appcues' state, whether its first reply has run, and each answer with the trace it came from, for rating it later.
const conversation = { id: randomUUID(), messages: [], state: null, started: false, answers: [] };

// A session for each request, as a server would make one, for Act and the score: the user and the
// conversation, whose id is the same on every reply. It sends nothing and holds nothing else.
const sessionFor = () => client.session(USER_ID, { sessionId: conversation.id });

async function chat(message) {
  // Listen: name the user and the conversation. Appcues reads `user.id` and `session.id` from any
  // span of the trace. A server app sets them on its request span, one line in the handler; a
  // terminal chat has no request span, so each reply runs in one plain span of its own, which the
  // AI SDK's spans join.
  const attributes = { "user.id": USER_ID, "session.id": conversation.id };
  return tracer.startActiveSpan("chat request", { attributes }, async (span) => {
    try {
      return await reply(message, span.spanContext().traceId);
    } catch (error) {
      span.recordException(/** @type {Error} */ (error));
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally {
      span.end();
    }
  });
}

/** @param {string} message @param {string} traceId */
async function reply(message, traceId) {
  const session = sessionFor();
  // Act: what Appcues has for this user now. Pass the state from the last reply and keep the new
  // one; the context's text goes into the conversation on this reply, as a system message, so
  // later replies still have it. Appcues gives each item once, so both are kept now, apart from
  // the answer: a reply that fails doesn't lose them.
  const properties = conversation.started ? undefined : PROPERTIES;
  conversation.started = true;
  const context = await session.context({ state: conversation.state, properties });
  conversation.state = context.state;
  if (context.text) conversation.messages.push({ role: "system", content: context.text });

  const messages = [...conversation.messages, { role: "user", content: message }];
  const result = streamText({
    model: openai(MODEL),
    instructions: INSTRUCTIONS,
    messages,
    allowSystemInMessages: true, // for the context's system messages in the history
    tools: toolsFor(session),
    stopWhen: isStepCount(MAX_STEPS),
    prepareStep: ({ steps }) => (steps.length === MAX_STEPS - 1 ? { toolChoice: "none" } : undefined),
  });

  for await (const delta of result.textStream) process.stdout.write(delta); // as it arrives

  // Only a completed answer is kept and numbered for rating. One that failed partway or was cut off
  // has printed partial text: it isn't kept, and neither is the message it answered.
  const [finishReason, text] = await Promise.all([result.finishReason, result.text]);
  if (finishReason !== "stop" || !text.trim()) {
    process.stdout.write(` [incomplete (${finishReason}): not kept]\n`);
    return null;
  }
  conversation.messages = [...messages, ...(await result.responseMessages)]; // every step's: tool calls, results, the answer
  // Listen: the answer keeps its trace id, to score it if the user rates it.
  conversation.answers.push({ text, traceId });
  process.stdout.write(` [${conversation.answers.length}]\n`);
  return text;
}

const rl = readline.createInterface({ input: process.stdin });
const lines = rl[Symbol.asyncIterator]();
const ask = async (prompt) => {
  process.stdout.write(prompt);
  const { value, done } = await lines.next();
  return done ? "" : value.trim();
};

try {
  console.log("Chat with the assistant. An empty line ends the chat.");
  for (let message = await ask("> "); message; message = await ask("> ")) {
    await chat(message); // prints the answer as it streams
  }

  // Listen: a thumbs up or down on any answer, scored on the trace that produced it. This is why each
  // answer keeps its trace id.
  const [number, rating] = (await ask("Rate an answer: its number and y or n (2 y), or Enter to skip: ")).split(/\s+/);
  const rated = conversation.answers[Number(number) - 1];
  if (rated && (rating === "y" || rating === "n")) {
    const up = rating === "y";
    sessionFor().score("user_feedback", { traceId: rated.traceId, source: "user", value: up, label: up ? "up" : "down" });
  }
} finally {
  rl.close();
  await client.shutdown(); // Listen: sends what's still buffered, even when a reply failed
}
