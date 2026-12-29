// Lets the examples run with no keys. For each service whose key isn't set, `useStubs` points the
// real client at a local server that stands in for it, through the environment the clients read:
//
// - the model (OpenAI Responses API or Anthropic Messages API): answers in text; on a message
//   about ski, snow or mountains it calls the Appcues tool to load the first library item in its
//   instructions; on "that's wrong" or the like it calls the tool to track `answer_disputed`; on
//   "hours" or "open" it calls the app's `check_hours` tool; it streams when asked to (OpenAI); on
//   "cut off" it stops at its token limit partway through a tool call; on "hang" it starts a stream
//   and never finishes it (OpenAI); on "fail partway" it streams part of its answer, then an error
//   (OpenAI); on "drop" it streams part of its answer, then closes the connection (OpenAI); on "garbled" it calls `check_hours` with arguments that aren't JSON (OpenAI) or lack
//   `day` (Anthropic);
// - Appcues: one immediate item and one "ski trips" library item from context, the tool's load
//   and track, 200 for traces, and the writes (identify, group, track, score), each checking the
//   app key; a boolean score whose value isn't true or false gets a 400.
//
// The examples set only the Appcues key: `./redirect.js` sends the SDK's requests to the stub (it
// reads APPCUES_ENDPOINT, which `useStubs` points at the stub when no Appcues key is set).
//
// With STUB_NO_APPCUES_KEY set, Appcues gets no key at all, so the SDK gives a disabled client that
// sends nothing; its requests still go to the stub, so anything it did send would show in the log.
//
// With STUB_LOG set, it logs each request, and each exported span with its trace id, its user and
// session ids and its URL, so the test scripts can check what reached Appcues.
//
// None of this belongs in your app: there the keys are set and the stubs never start.
import http from "node:http";
import { gunzipSync } from "node:zlib";
import { redirectAppcues } from "./redirect.js";

const TOOL = "appcues_agent_context";
const APP_TOOL = "check_hours"; // the examples' own tool, beside Appcues'
const SKI_ID = "ski-trips";
const STUB_APP_KEY = "stub-app:stub-secret";
// The writes, each on its own endpoint, all keyed by the app key.
const WRITES = ["identify", "group", "track", "score"].map((write) => `/appcues/v1/agent/${write}`);
// Appcues' context items, given once per conversation, and the conversations given them.
const ITEMS = [
  {
    type: "immediate",
    id: "welcome",
    body: "Our travel desk is open 9am to 5pm. If the user says an answer is wrong, track the event `answer_disputed` with the Appcues tool.",
  },
  { type: "conditional", id: SKI_ID, condition: "The user asks about ski resorts, snow or mountain trips" },
];
const given = new Set();
const LOADED = {
  [SKI_ID]: "Snow reports aren't available here. Suggest the resort's own snow report, and our winter packages page.",
};

/**
 * Stubs each service whose key isn't set, and prints one line saying what the example uses.
 * Reads `.env` first, if there is one.
 * @param {"openai" | "anthropic"} model
 */
export async function useStubs(model) {
  try {
    process.loadEnvFile();
  } catch {
    // No .env: the stubs stand in for everything.
  }
  const env = process.env;
  const [keyVar, label] = model === "openai" ? ["OPENAI_API_KEY", "OpenAI"] : ["ANTHROPIC_API_KEY", "Anthropic"];
  const stubModel = !env[keyVar];
  const noAppcuesKey = Boolean(env.STUB_NO_APPCUES_KEY);
  const stubAppcues = !env.APPCUES_APP_KEY && !noAppcuesKey;

  if (stubModel || stubAppcues || noAppcuesKey) {
    const server = http.createServer(handle);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
    server.unref(); // the example's exit isn't held up by it
    const address = server.address();
    const url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    if (stubModel && model === "openai") Object.assign(env, { OPENAI_API_KEY: "stub", OPENAI_BASE_URL: `${url}/openai/v1` });
    if (stubModel && model === "anthropic") Object.assign(env, { ANTHROPIC_API_KEY: "stub", ANTHROPIC_BASE_URL: `${url}/anthropic` });
    if (stubAppcues) Object.assign(env, { APPCUES_APP_KEY: STUB_APP_KEY, APPCUES_ENDPOINT: `${url}/appcues` });
    if (noAppcuesKey) Object.assign(env, { APPCUES_APP_KEY: "", APPCUES_ENDPOINT: `${url}/appcues` });
  }
  redirectAppcues();

  console.log(
    [
      stubModel ? `model: stub (set ${keyVar} to use ${label})` : `model: ${label}`,
      noAppcuesKey ? "Appcues: no key (a disabled client)" : stubAppcues ? "Appcues: stub (set APPCUES_APP_KEY to use Appcues)" : "Appcues: your app",
    ].join(" · "),
  );
}

/** @param {http.IncomingMessage} req @param {http.ServerResponse} res */
async function handle(req, res) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);
  const raw = bytes.toString("utf8");
  const url = req.url ?? "";
  if (process.env.STUB_LOG) console.error(`[stub] ${req.method} ${url}${WRITES.includes(url) ? ` ${writeName(raw)}` : ""}`);
  const reply = (/** @type {unknown} */ body) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  if (url === "/openai/v1/responses") {
    const body = JSON.parse(raw);
    const response = openaiResponse(body);
    if (!body.stream) return reply(response);
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const events = openaiEvents(response);
    // "Hang": the stream starts and then never sends another event, as a stalled model would.
    const said = JSON.stringify(body.input?.findLast?.((/** @type {any} */ item) => item.role === "user") ?? "");
    if (/\bhang\b/i.test(said)) return res.write(events[0]);
    // "Fail partway": part of the answer, then an error, as a model that fails mid-stream sends.
    if (/\bfail partway\b/i.test(said)) {
      for (const event of events.slice(0, 3)) res.write(event);
      return res.end(`event: error\ndata: ${JSON.stringify({ type: "error", code: "server_error", message: "The stub failed partway.", param: null, sequence_number: 3 })}\n\n`);
    }
    // "Drop": part of the answer, then the connection closes, as an upstream disconnect does.
    if (/\bdrop\b/i.test(said)) {
      for (const event of events.slice(0, 3)) res.write(event);
      return setTimeout(() => res.destroy(), 100); // once the partial answer has gone out
    }
    for (const event of events) res.write(event);
    return res.end();
  }
  if (url === "/anthropic/v1/messages") {
    const body = JSON.parse(raw);
    const invalid = systemPlacement(body.messages);
    if (invalid) return res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: invalid } }));
    return reply(anthropicMessage(body));
  }
  if (url === "/appcues/v1/agent/context") {
    // Appcues gives each item once per conversation: it remembers which it gave.
    const { user_id, session_id, traceparent, properties } = JSON.parse(raw);
    const conversation = JSON.stringify([user_id, session_id]);
    const items = given.has(conversation) ? [] : ITEMS;
    given.add(conversation);
    if (process.env.STUB_LOG && properties) console.error(`[stub] context properties ${JSON.stringify(properties)}`);
    if (process.env.STUB_LOG) console.error(`[stub] context gave ${items.length} items`);
    return reply({ items, trace_id: traceparent?.split("-")[1] ?? null });
  }
  if (url === `/appcues/v1/agent/tools/${TOOL}`) return reply(toolResult(JSON.parse(raw).arguments));
  if (url === "/appcues/v1/traces") {
    if (process.env.STUB_LOG) {
      const body = req.headers["content-encoding"] === "gzip" ? gunzipSync(bytes) : bytes;
      for (const span of spansOf(body)) console.error(`[stub] span ${spanLine(span)}`);
    }
    return res.writeHead(200).end();
  }
  if (WRITES.includes(url)) {
    if (req.headers.authorization !== `Bearer ${STUB_APP_KEY}`) return res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ message: "unauthorized: the app key is missing or wrong" }));
    // A boolean score carries a JSON true or false, as Appcues requires: 1 or 0 is refused. A
    // retraction may come without a value.
    const write = JSON.parse(raw);
    if (url.endsWith("/score") && write.data_type === "boolean" && ("value" in write || !write.retract) && typeof write.value !== "boolean") {
      return res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ message: "a boolean score's value must be true or false" }));
    }
    return reply({ ok: true });
  }
  res.writeHead(404).end();
}

/** @param {unknown} args */
function toolResult(args) {
  const { action, experience_id: id, name } = typeof args === "string" ? JSON.parse(args) : /** @type {any} */ (args);
  if (action === "load" && id in LOADED) return { text: LOADED[id], is_error: false };
  if (action === "track" && name) return { text: `Tracked ${name}.`, is_error: false };
  if (action === "update_profile") return { text: "Profile updated.", is_error: false };
  return { text: "Unknown action or id.", is_error: true };
}

// What the stub model does next: call a tool, or answer. `toolOutput` is the result it was just
// given, with the name of the tool that gave it; `canCall` is false when the request allows no tool.
/** @param {string} instructions @param {string} userText @param {{ name: string, text: string } | null} toolOutput @param {boolean} canCall */
function decide(instructions, userText, toolOutput, canCall) {
  if (toolOutput) {
    const tool = toolOutput.name === TOOL ? "The Appcues tool" : `The ${toolOutput.name} tool`;
    return { text: `(stub model) ${tool} answered: ${toolOutput.text}` };
  }
  const libraryId = instructions.match(/\| --- \| --- \|\n\| (.+?) \|/)?.[1];
  if (canCall && /ski|snow|mountain/i.test(userText) && libraryId) return { call: { name: TOOL, args: { action: "load", experience_id: libraryId } } };
  if (canCall && /\b(wrong|incorrect|not right|mistaken)\b/i.test(userText)) return { call: { name: TOOL, args: { action: "track", name: "answer_disputed" } } };
  if (canCall && /\bgarbled\b/i.test(userText)) return { call: { name: APP_TOOL, args: {}, garbled: true } };
  if (canCall && /\b(hours|open)\b/i.test(userText)) return { call: { name: APP_TOOL, args: { day: "Saturday" } } };
  const context = instructions.trim().includes("\n") ? "with" : "without";
  return { text: `(stub model) You said "${userText}". I'm answering ${context} Appcues context in my instructions.` };
}

/** @param {{ name: string, args: Record<string, unknown> }} call */
const callArgs = (call) =>
  call.name === TOOL ? { action: null, experience_id: null, name: null, attributes: null, properties: null, ...call.args } : call.args;
const textOf = (/** @type {unknown} */ content) =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : "";

/** @param {any} body */
function openaiResponse(body) {
  const input = Array.isArray(body.input) ? body.input : [{ role: "user", content: body.input }];
  // The Vercel AI SDK sends instructions as a system message, the OpenAI client as `instructions`.
  const system = input.filter((/** @type {any} */ item) => item.role === "system" || item.role === "developer");
  const instructions = [body.instructions ?? "", ...system.map((/** @type {any} */ item) => textOf(item.content))].join("\n\n");
  const last = input.at(-1);
  const user = input.findLast((/** @type {any} */ item) => item.role === "user");
  const called = last?.type === "function_call_output" ? input.find((/** @type {any} */ item) => item.type === "function_call" && item.call_id === last.call_id) : null;
  const toolOutput = last?.type === "function_call_output" ? { name: called?.name ?? TOOL, text: textOf(last.output) } : null;
  const next = decide(instructions, textOf(user?.content), toolOutput, (body.tools?.length ?? 0) > 0 && body.tool_choice !== "none");
  const output = next.call
    ? [{ type: "function_call", id: "fc_stub", call_id: `call_${input.length}`, name: next.call.name, status: "completed", arguments: next.call.garbled ? '{"day": Satur' : JSON.stringify(callArgs(next.call)) }]
    : [{ type: "message", id: "msg_stub", role: "assistant", status: "completed", content: [{ type: "output_text", text: next.text, annotations: [] }] }];
  const response = { id: "resp_stub", object: "response", status: "completed", created_at: 0, model: body.model, output, usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 } };
  // "Cut off": the reply runs out of tokens partway through a tool call's arguments.
  if (!toolOutput && /\bcut off\b/i.test(textOf(user?.content))) {
    const call = { type: "function_call", id: "fc_stub", call_id: `call_${input.length}`, name: APP_TOOL, status: "incomplete", arguments: '{"day": "Sat' };
    return { ...response, status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [call] };
  }
  return response;
}

// The same response as server-sent events, as the Responses API streams it: the text comes in a few
// deltas, and the usage on `response.completed`.
/** @param {ReturnType<typeof openaiResponse>} response */
function openaiEvents(response) {
  const { output, usage, ...head } = response;
  const item = output[0];
  /** @type {object[]} */
  const events = [{ type: "response.created", response: { ...head, status: "in_progress", output: [] } }];
  if (item.type === "message") {
    events.push({ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } });
    const text = item.content[0].text;
    for (const delta of text.match(/.{1,16}/gs) ?? []) events.push({ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta });
  } else {
    events.push({ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", arguments: "" } });
    events.push({ type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: item.arguments });
  }
  events.push({ type: "response.output_item.done", output_index: 0, item });
  events.push({ type: head.status === "incomplete" ? "response.incomplete" : "response.completed", response: { ...head, output, usage } });
  return events.map((event, i) => `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number: i })}\n\n`);
}

// Anthropic's rules for a system message in `messages`: not first, right after a user message, and
// last or followed by an assistant message. The stub refuses the request as the API does.
/** @param {any[]} messages */
function systemPlacement(messages) {
  for (const [i, m] of messages.entries()) {
    if (m.role !== "system") continue;
    if (i === 0 || messages[i - 1].role !== "user") return `messages.${i}: a system message must follow a user message`;
    if (i < messages.length - 1 && messages[i + 1].role !== "assistant") return `messages.${i}: a system message must be last or followed by an assistant message`;
  }
  return null;
}

/** @param {any} body */
function anthropicMessage(body) {
  const last = body.messages.at(-1);
  const result = Array.isArray(last.content) ? last.content.find((/** @type {any} */ block) => block.type === "tool_result") : null;
  const uses = body.messages.flatMap((/** @type {any} */ m) => (m.role === "assistant" && Array.isArray(m.content) ? m.content : []));
  const called = result ? uses.find((/** @type {any} */ block) => block.type === "tool_use" && block.id === result.tool_use_id) : null;
  const user = body.messages.findLast((/** @type {any} */ m) => m.role === "user" && !(Array.isArray(m.content) && m.content.some((/** @type {any} */ b) => b.type === "tool_result")));
  // Appcues' context comes as system messages in `messages`, each right after a user message.
  const context = body.messages.filter((/** @type {any} */ m) => m.role === "system").map((/** @type {any} */ m) => textOf(m.content));
  const toolOutput = result ? { name: called?.name ?? TOOL, text: textOf(result.content) } : null;
  const canCall = (body.tools?.length ?? 0) > 0 && body.tool_choice?.type !== "none";
  const next = decide([textOf(body.system), ...context].join("\n\n"), user ? textOf(user.content) : "", toolOutput, canCall);
  const content = next.call ? [{ type: "tool_use", id: `toolu_${body.messages.length}`, name: next.call.name, input: callArgs(next.call) }] : [{ type: "text", text: next.text }];
  const message = { id: "msg_stub", type: "message", role: "assistant", model: body.model, content, stop_reason: next.call ? "tool_use" : "end_turn", stop_sequence: null, usage: { input_tokens: 50, output_tokens: 10 } };
  // "Cut off": the reply runs out of tokens partway through a tool call, so it has nothing to keep.
  if (!toolOutput && /\bcut off\b/i.test(user ? textOf(user.content) : "")) {
    return { ...message, content: [{ type: "tool_use", id: `toolu_${body.messages.length}`, name: APP_TOOL, input: {} }], stop_reason: "max_tokens" };
  }
  return message;
}

/** @param {string} raw */
function writeName(raw) {
  try {
    const body = JSON.parse(raw);
    return [body.name ?? body.group_id ?? body.user_id ?? "", body.trace_id ? `trace=${body.trace_id}` : ""].filter(Boolean).join(" ");
  } catch {
    return "";
  }
}

// A span as one log line: its trace id, the attributes the test scripts check, and its name.
/** @param {{ name: string, traceId: string, attributes: Record<string, unknown> }} span */
function spanLine({ name, traceId, attributes }) {
  const url = attributes["url.full"] ?? attributes["http.url"];
  const parts = [`trace=${traceId}`, ...["user.id", "session.id"].filter((key) => key in attributes).map((key) => `${key}=${attributes[key]}`)];
  if (url) parts.push(`url=${url}`);
  return `${parts.join(" ")} name=${name}`;
}

// The spans in an OTLP/HTTP protobuf export, read just far enough for the log: each span's name,
// trace id and attributes. Not a general protobuf reader.
/** @param {Buffer} body */
function spansOf(body) {
  return all(body, 1) // ExportTraceServiceRequest.resource_spans
    .flatMap((resource) => all(resource, 2)) // ResourceSpans.scope_spans
    .flatMap((scope) => all(scope, 2)) // ScopeSpans.spans
    .map((span) => ({
      name: String(one(span, 5) ?? ""),
      traceId: one(span, 1)?.toString("hex") ?? "",
      attributes: Object.fromEntries(all(span, 9).map((kv) => [String(one(kv, 1)), anyValue(one(kv, 2))])),
    }));
}

// An AnyValue: a string, bool, int or double; anything else as "...".
/** @param {Buffer | bigint | undefined} value */
function anyValue(value) {
  if (!Buffer.isBuffer(value)) return null;
  const [field] = fields(value);
  if (!field) return null;
  const [number, raw] = field;
  if (number === 1) return String(raw);
  if (number === 2) return raw === 1n;
  if (number === 3) return Number(BigInt.asIntN(64, /** @type {bigint} */ (raw)));
  if (number === 4) return /** @type {Buffer} */ (raw).readDoubleLE();
  return "...";
}

// A field's values (a message's bytes, for the fields read here), and its first value.
/** @param {Buffer} buf @param {number} number @returns {any[]} */
const all = (buf, number) => fields(buf).filter(([n]) => n === number).map(([, value]) => value);
/** @param {Buffer} buf @param {number} number @returns {any} */
const one = (buf, number) => all(buf, number)[0];

// A protobuf message's fields, in order: [field number, value], a varint as a bigint and anything
// else as its bytes.
/** @param {Buffer} buf @returns {[number, Buffer | bigint][]} */
function fields(buf) {
  /** @type {[number, Buffer | bigint][]} */
  const out = [];
  let at = 0;
  const varint = () => {
    let n = 0n;
    for (let shift = 0n; ; shift += 7n) {
      const byte = buf[at++];
      n |= BigInt(byte & 0x7f) << shift;
      if (byte < 0x80) return n;
    }
  };
  const take = (/** @type {number} */ length) => buf.subarray(at, (at += length));
  while (at < buf.length) {
    const key = Number(varint());
    const [number, wire] = [key >> 3, key & 7];
    if (wire === 0) out.push([number, varint()]);
    else if (wire === 1) out.push([number, take(8)]);
    else if (wire === 2) out.push([number, take(Number(varint()))]);
    else if (wire === 5) out.push([number, take(4)]);
    else throw new Error(`protobuf wire type ${wire}`);
  }
  return out;
}
