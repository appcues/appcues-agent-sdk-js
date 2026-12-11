// A terminal chat on the OpenAI Responses API, with a full Appcues install: Listen, then Act.
// Run: npm install, npm start. With no keys it runs against stubs: see ../README.md.
import { randomUUID } from "node:crypto";
import readline from "node:readline/promises";
import * as Appcues from "@appcues/agent-sdk";
import { startTracing } from "@appcues/agent-sdk/tracing";
import OpenAI from "openai";
import { useStubs } from "../stub/index.js";

// Not for your app: reads .env, then stands in for each service whose key isn't set. Without
// it, load your keys your own way (`node --env-file=.env`, or your platform's settings).
await useStubs("openai");

const MODEL = process.env.OPENAI_MODEL || "gpt-6-luna";
const INSTRUCTIONS = "You are a friendly travel assistant. Keep answers short.";

// Listen: init and tracing send the app's spans to Appcues' agent analytics. Nothing else traces this
// model client, so each message below is a turn, for more control: the exact reply, a failure
// status, and a trace id to score.
const client = Appcues.init({ appKey: process.env.APPCUES_APP_KEY });
// No tracer provider in this app yet, so the SDK registers one that sends spans to Appcues.
startTracing(client, { serviceName: "openai-example" });

const openai = new OpenAI();

// Act: the properties this user's targeting needs (from your user record). They go with the first
// turn's context, which writes them to the profile before Appcues targets.
const PROPERTIES = { plan: "pro", favoriteActivity: "skiing" };
// One session per chat: its id is the conversation's, the same on every turn.
const session = client.session("example-user", { sessionId: randomUUID() });

// Act: the Appcues tool, which the model calls to load library items and track events.
const appcuesTool = Appcues.tool();

// The app's own tool, beside Appcues'. A mock: a real app would look the hours up.
const checkHours = {
  name: "check_hours",
  description: "The travel desk's opening hours on a day of the week.",
  inputSchema: { type: "object", properties: { day: { type: "string" } }, required: ["day"], additionalProperties: false },
  run: ({ day }) => {
    if (typeof day !== "string") throw new TypeError("day must be a string, such as Saturday");
    return `The travel desk is open 9am to 5pm on ${day}.`;
  },
};

// Listen: a call to the app's own tool, as an `execute_tool` span on the turn with its arguments and
// result. (Appcues traces the calls to its own tool.) Arguments the model got wrong, or a tool that
// throws, fail the span and go back to the model as an error it can correct; the turn goes on.
function traceToolCall(turn, tool, callId, args) {
  const span = turn.startToolCall(tool.name, { callId, arguments: args });
  try {
    const text = tool.run(typeof args === "string" ? JSON.parse(args) : args);
    span.end({ result: text });
    return { text, isError: false };
  } catch (error) {
    span.fail(error);
    return { text: `${tool.name} failed: ${error instanceof Error ? error.message : String(error)}`, isError: true };
  }
}

// Both tools in the Responses API's shape.
const tools = [appcuesTool, checkHours].map(({ name, description, inputSchema }) => ({
  type: /** @type {const} */ ("function"),
  name,
  description,
  parameters: inputSchema,
  strict: true,
}));

// At most this many model calls per turn; the last one may not call a tool, so it answers.
const MAX_STEPS = 5;

// The conversation, as a server app would save it with its conversation record: the Responses API
// input items, Appcues' state, whether its first turn has run, and each answer with the trace it came from, for rating it later.
const conversation = { input: [], state: null, started: false, answers: [] };

async function chat(message) {
  // Listen: each message is a turn, traced under one span.
  return session.withTurn({ input: message }, async (turn) => {
    // Act: what Appcues has for this user now. Pass the state from the last turn and keep
    // the new one; the context's text goes into the conversation on this turn, as a developer
    // message, so later turns still have it (Appcues gives each item once).
    const properties = conversation.started ? undefined : PROPERTIES;
    conversation.started = true;
    const context = await session.context({ state: conversation.state, properties });
    conversation.state = context.state;
    if (context.text) conversation.input.push({ role: "developer", content: context.text });

    conversation.input.push({ role: "user", content: message });
    for (let step = 1; ; step++) {
      // Listen: nothing traces the OpenAI client here, so each model call is a span, ended with the
      // usage the client returned, as it came.
      const call = turn.startModelCall({ model: MODEL, provider: "openai" });
      const response = await openai.responses
        .create({
          model: MODEL,
          instructions: INSTRUCTIONS,
          input: conversation.input,
          tools,
          tool_choice: step < MAX_STEPS ? "auto" : "none",
        })
        .catch((error) => (call.fail(error), Promise.reject(error))); // a rate limit, a timeout, a 5xx
      call.end({ output: response.output_text, usage: response.usage });
      // Cut off (at the token limit) or otherwise incomplete: its tool calls may be partial, so none
      // runs and none is kept, and its text isn't an answer to number or rate.
      if (response.status !== "completed") {
        conversation.input.push(...response.output.filter((item) => item.type !== "function_call"));
        turn.record({ output: response.output_text, model: MODEL, provider: "openai" });
        return { text: `${response.output_text} [incomplete (${response.incomplete_details?.reason ?? response.status}): not rated]`, number: null };
      }
      conversation.input.push(...response.output);

      const calls = response.output.filter((item) => item.type === "function_call");
      if (calls.length === 0) {
        // Listen: the turn's answer and model. Each model call's span already has its usage, so the
        // turn leaves usage off: one call's usage here would replace their sum and undercount.
        turn.record({ output: response.output_text, model: MODEL, provider: "openai" });
        if (!response.output_text.trim()) return { text: "[a blank answer: not rated]", number: null };
        conversation.answers.push({ text: response.output_text, traceId: turn.traceId });
        return { text: response.output_text, number: conversation.answers.length };
      }
      // Each call to its tool, by name. Act: Appcues' goes to the SDK, as the JSON string given.
      for (const item of calls) {
        const output =
          item.name === appcuesTool.name
            ? (await session.handleToolCall(item.arguments)).text
            : item.name === checkHours.name
              ? traceToolCall(turn, checkHours, item.call_id, item.arguments).text
              : `No tool named ${item.name}.`;
        conversation.input.push({ type: "function_call_output", call_id: item.call_id, output });
      }
    }
  });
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
    const { text, number } = await chat(message);
    console.log(number ? `[${number}] ${text}` : text); // only a completed answer is numbered, to rate it
  }

  // Listen: a thumbs up or down on any answer, scored on the turn that produced it. This is why each
  // answer keeps its trace id.
  const [number, rating] = (await ask("Rate an answer: its number and y or n (2 y), or Enter to skip: ")).split(/\s+/);
  const rated = conversation.answers[Number(number) - 1];
  if (rated && (rating === "y" || rating === "n")) {
    const up = rating === "y";
    session.score("user_feedback", { traceId: rated.traceId, source: "user", value: up, label: up ? "up" : "down" });
  }
} finally {
  rl.close();
  await client.shutdown(); // Listen: sends what's still buffered, even when a turn failed
}
