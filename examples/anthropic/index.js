// A terminal chat on the Anthropic Messages API, with a full Appcues install: Listen, then Act.
// Run: npm install, npm start. With no keys it runs against stubs: see ../README.md.
import { randomUUID } from "node:crypto";
import readline from "node:readline/promises";
import Anthropic from "@anthropic-ai/sdk";
import * as Appcues from "@appcues/agent-sdk";
import { startTracing } from "@appcues/agent-sdk/tracing";
import { useStubs } from "../stub/index.js";

// Not for your app: reads .env, then stands in for each service whose key isn't set. Without
// it, load your keys your own way (`node --env-file=.env`, or your platform's settings).
await useStubs("anthropic");

const MODEL = process.env.ANTHROPIC_MODEL || "claude-haiku-5-5";
const INSTRUCTIONS = "You are a friendly travel assistant. Keep answers short.";

// Listen: init and tracing send the app's spans to Appcues' agent analytics, the Anthropic client's
// own among them. Each message below is also a turn, for more control: the exact reply, a failure
// status, and a trace id to score.
const client = Appcues.init({ appKey: process.env.APPCUES_APP_KEY });
// No tracer provider in this app yet, so the SDK registers one that sends spans to Appcues.
startTracing(client, { serviceName: "anthropic-example" });

const anthropic = new Anthropic();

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
  inputSchema: { type: /** @type {const} */ ("object"), properties: { day: { type: "string" } }, required: ["day"] },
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

// Both tools in the Messages API's shape.
const tools = [appcuesTool, checkHours].map(({ name, description, inputSchema }) => ({ name, description, input_schema: inputSchema }));

// At most this many model calls per turn; the last one may not call a tool, so it answers.
const MAX_STEPS = 5;

// The conversation, as a server app would save it with its conversation record: the messages,
// Appcues' state, whether its first turn has run, the context's text a failed turn couldn't keep, and each answer with the trace it
// came from, for rating it later.
const conversation = { messages: [], state: null, started: false, unkept: "", answers: [] };

async function chat(message) {
  // Listen: each message is a turn, traced under one span.
  return session.withTurn({ input: message }, async (turn) => {
    // Act: what Appcues has for this user now. Pass the state from the last turn and keep
    // the new one now: Appcues gives each item once, so a turn that fails mustn't lose it. The
    // context's text goes into the conversation on this turn, so later turns still have it: as a
    // system message right after the user's, which only the app can write, with any text an
    // earlier turn couldn't keep. (Claude Sonnet 5 and older models refuse a system message in
    // `messages`; there, add the text to the user's message.)
    const properties = conversation.started ? undefined : PROPERTIES;
    conversation.started = true;
    const context = await session.context({ state: conversation.state, properties });
    conversation.state = context.state;
    const text = [conversation.unkept, context.text].filter(Boolean).join("\n\n");
    conversation.unkept = "";
    conversation.messages.push({ role: "user", content: message });
    const system = text ? { role: /** @type {const} */ ("system"), content: text } : null;
    if (system) conversation.messages.push(system);
    let replied = false; // whether this turn added an assistant message
    try {
      for (let step = 1; ; step++) {
        // Listen: the Anthropic client traces each call itself, tokens included, so there's no span here.
        const response = await anthropic.messages.create({
          model: MODEL,
          max_tokens: 1024,
          system: INSTRUCTIONS,
          messages: conversation.messages,
          tools,
          tool_choice: { type: step < MAX_STEPS ? "auto" : "none" },
        });
        // Cut off at max_tokens, the turn ends here and no tool runs, so no tool_use block gets a
        // result: the next turn would fail on them, so none is kept.
        const blocks = response.stop_reason === "max_tokens" ? response.content.filter((block) => block.type !== "tool_use") : response.content;
        if (blocks.length) {
          conversation.messages.push({ role: "assistant", content: blocks });
          replied = true;
        }

        if (response.stop_reason !== "tool_use") {
          const answer = response.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
          // Listen: the Anthropic client already traces each call, tokens included, so the turn leaves
          // usage off: one call's usage here would replace their sum and undercount.
          turn.record({ output: answer, model: MODEL, provider: "anthropic" });
          // Only a completed answer is numbered, to rate it: not one cut off, nor a blank one.
          if (response.stop_reason !== "end_turn" || !answer.trim()) {
            return { text: `${answer} [incomplete (${response.stop_reason}): not rated]`.trim(), number: null };
          }
          conversation.answers.push({ text: answer, traceId: turn.traceId });
          return { text: answer, number: conversation.answers.length };
        }
        // Each call to its tool, by name. Act: Appcues' goes to the SDK.
        const results = [];
        for (const block of response.content) {
          if (block.type !== "tool_use") continue;
          const { text, isError } =
            block.name === appcuesTool.name
              ? await session.handleToolCall(block.input)
              : block.name === checkHours.name
                ? traceToolCall(turn, checkHours, block.id, block.input)
                : { text: `No tool named ${block.name}.`, isError: true };
          results.push({ type: "tool_result", tool_use_id: block.id, content: text, is_error: isError });
        }
        conversation.messages.push({ role: "user", content: results });
      }
    } finally {
      // A system message must be followed by an assistant message, or end the history. With none this
      // turn (a model call that failed, or one cut off with nothing to keep), every later request would
      // be refused: take the system message out, and keep its text for the next turn's.
      if (system && !replied) {
        conversation.messages.splice(conversation.messages.indexOf(system), 1);
        conversation.unkept = system.content;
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
