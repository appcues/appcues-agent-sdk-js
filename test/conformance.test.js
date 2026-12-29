// Shared conformance cases (conformance/cases/*.json): the same calls must send the same
// requests, return the same results and end the same spans in every Appcues agent SDK. See
// conformance/README.md for the format. `RECORD=1 npm test` writes `expected` back into the cases.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node";
import { gunzipSync } from "node:zlib";
import { init } from "../dist/index.js";
import { spanProcessor } from "../dist/tracing.js";

const HOST = "http://api.test";
const SCOPE = "@appcues/agent-sdk";
const DIR = new URL("../conformance/cases/", import.meta.url);
const RECORD = process.env.RECORD === "1";

const exporter = new InMemorySpanExporter();
// A case with `export: true` also routes every span to its client's Appcues processor.
const routed = { processor: null };
const toAppcues = {
  onStart: (span, parentContext) => routed.processor?.onStart(span, parentContext),
  onEnd: (span) => routed.processor?.onEnd(span),
  forceFlush: async () => {},
  shutdown: async () => {},
};
new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter), toAppcues] }).register();

const VOLATILE = {
  "user-agent": "<sdk>",
};
// A write's `timestamp` is integer Unix milliseconds, taken at the call. Any other value (seconds,
// a float, a string) is left as it is, so it fails the comparison.
const isTimestamp = (value) => Number.isInteger(value) && value > 1e12 && value < 1e14;
// A context call's id must be a UUID (version 4, in lowercase); anything else is left as it is, so it
// fails the comparison.
const isRequestId = (value) => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const ID_KEYS = [
  "trace_id",
  "span_id",
  "parent_span_id",
  "traceId",
  "spanId",
  "sessionId",
  "session.id",
  "gen_ai.conversation.id",
  "mcp.session.id",
];
const LONG_BYTES = 1024;
const DEFAULT_RESPONSES = {
  context: { status: 200, body: { items: [] } },
  tool: { status: 200, body: { text: "ok", is_error: false } },
  identify: { status: 200, body: { ok: true } },
  group: { status: 200, body: { ok: true } },
  track: { status: 200, body: { ok: true } },
  score: { status: 200, body: { ok: true } },
};
// The endpoint of each API path.
const ENDPOINTS = {
  "/v1/agent/context": "context",
  "/v1/agent/tools/appcues_agent_context": "tool",
  "/v1/agent/identify": "identify",
  "/v1/agent/group": "group",
  "/v1/agent/track": "track",
  "/v1/agent/score": "score",
};

// A case's `export_filter`: the predicate its client's Appcues processor is made with. Absent,
// the processor gets none and the SDK's default rule decides.
const EXPORT_FILTERS = {
  // The README's "only turns" recipe: the SDK's own turn, model, tool and MCP spans.
  only_turns: (span) => span.attributes["session.id"] !== undefined && span.attributes["gen_ai.operation.name"] !== undefined,
  throws: () => {
    throw new Error("export filter broke");
  },
};

class TurnError extends Error {
  name = "TurnError";
}

// Expand the input macros: `$repeat`, `$keys`, `$messages`.
function expand(value) {
  if (Array.isArray(value)) return value.map(expand);
  if (value && typeof value === "object") {
    if ("$repeat" in value) return value.$repeat[0].repeat(value.$repeat[1]);
    if ("$keys" in value) {
      const n = value.$keys;
      return Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${String(n - 1 - i).padStart(2, "0")}`, n - 1 - i]));
    }
    if ("$messages" in value) {
      const [n, content] = value.$messages;
      const text = expand(content);
      return Array.from({ length: n }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `${i}: ${text}` }));
    }
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, expand(inner)]));
  }
  return value;
}

// The ids the case gives, which stay as they are: a step's ids and traceparent, and a scripted
// response's trace id.
function knownIds(steps, responses) {
  const ids = new Set();
  for (const step of steps) {
    for (const key of ["trace_id", "session_id", "span_id", "call_id", "traceparent"]) {
      if (typeof step[key] === "string") ids.add(step[key]);
    }
  }
  for (const response of Object.values(responses).flat()) {
    if (typeof response.body?.trace_id === "string") ids.add(response.body.trace_id);
  }
  return ids;
}

// Normalize what was sent so it compares across SDKs. Keys are walked in sorted order so
// generated ids get the same `<id:N>` in every language.
function normalizer(known) {
  const symbols = new Map();
  const symbol = (id) => {
    if (known.has(id)) return id;
    if (!symbols.has(id)) symbols.set(id, `<id:${symbols.size + 1}>`);
    return symbols.get(id);
  };
  const requestIds = [];
  const requestId = (id) => {
    if (!requestIds.includes(id)) requestIds.push(id);
    return `<request_id:${requestIds.indexOf(id) + 1}>`;
  };
  const walk = (value, key) => {
    if (Object.hasOwn(VOLATILE, key) && value != null) return VOLATILE[key];
    if (key === "timestamp" && isTimestamp(value)) return "<time>";
    if (key === "request_id" && isRequestId(value)) return requestId(value);
    if (ID_KEYS.includes(key) && typeof value === "string") return symbol(value);
    // A traceparent the SDK makes must be a whole version-00 header; anything else is left as it is,
    // so it fails the comparison.
    if (key === "traceparent" && typeof value === "string" && !known.has(value) && /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/.test(value)) {
      // The flags byte of a traceparent the SDK makes comes from each language's OpenTelemetry
      // SDK (Python sets the random trace id flag), not from the Appcues SDK.
      const [version, traceId, spanId] = value.split("-");
      return [version, symbol(traceId), symbol(spanId), "<flags>"].join("-");
    }
    // A tool call's string arguments go to Appcues as the model gave them: compared verbatim, so an
    // SDK that re-encodes them fails.
    if (key === "arguments" && typeof value === "string") return value;
    if (Array.isArray(value)) return value.map((inner) => walk(inner, null));
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.keys(value).sort().map((inner) => [inner, walk(value[inner], inner)]));
    }
    if (typeof value === "string") {
      if (value.startsWith("{") || value.startsWith("[")) {
        try {
          return { $json: walk(JSON.parse(value), null) };
        } catch {
          // not JSON, compare as text
        }
      }
      const bytes = Buffer.byteLength(value, "utf8");
      if (bytes > LONG_BYTES) return { $bytes: bytes, $sha256: createHash("sha256").update(value).digest("hex") };
    }
    return value;
  };
  return (value) => walk(value, null);
}

function spanRecord(span) {
  const status = { code: SpanStatusCode[span.status.code] };
  if (span.status.message) status.message = span.status.message;
  return {
    name: span.name,
    kind: SpanKind[span.kind],
    scope: span.instrumentationScope.name === SCOPE ? "<sdk>" : span.instrumentationScope.name,
    trace_id: span.spanContext().traceId,
    span_id: span.spanContext().spanId,
    parent_span_id: span.parentSpanContext?.spanId ?? null,
    status,
    attributes: span.attributes,
  };
}

const camel = (key) => key.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
// A step's usage: `usage` in the SDK's own shape (keys in each language's naming), or
// `provider_usage`, a provider's usage object passed exactly as given.
const usageOf = (step) => step.provider_usage ?? camelKeys(step.usage);
const camelKeys = (map) => (map ? Object.fromEntries(Object.entries(map).map(([k, v]) => [camel(k), v])) : map);

async function run(testCase) {
  exporter.reset();
  const steps = expand(testCase.steps);
  const scripts = Object.fromEntries(Object.keys(DEFAULT_RESPONSES).map((name) => [name, [...expand(testCase.responses?.[name] ?? [])]]));
  const sent = [];
  // The injected transport: a fetch that records each request and answers from the script.
  const exports = [];
  async function fetch(url, init) {
    const path = url.slice(HOST.length);
    if (path === "/v1/traces") {
      // A span export from the client's Appcues processor: kept apart from the API requests.
      exports.push(gunzipSync(init.body));
      return new Response(null, { status: 200 });
    }
    const endpoint = ENDPOINTS[path];
    assert.ok(endpoint, `unexpected request path ${path}`);
    const kept = Object.fromEntries(new Headers(init.headers).entries());
    sent.push({ endpoint, path, headers: kept, body: JSON.parse(init.body) });
    const response = scripts[endpoint].shift() ?? DEFAULT_RESPONSES[endpoint];
    if (response.timeout) throw new DOMException("timed out", "TimeoutError");
    if (response.connection_error) throw new TypeError("fetch failed");
    // A status that can't carry a body (204, 205, 304) gets none.
    const body = [204, 205, 304].includes(response.status) ? null : "raw" in response ? response.raw : JSON.stringify(response.body);
    return new Response(body, { status: response.status });
  }

  const errors = [];
  const onError = ({ endpoint, status }) => errors.push({ endpoint, status });
  const client = init({ appKey: testCase.client.app_key, enabled: testCase.client.enabled, endpoint: HOST, fetch, onError });
  if (testCase.export) {
    const filter = testCase.export_filter;
    if (filter !== undefined) assert.ok(Object.hasOwn(EXPORT_FILTERS, filter), `unknown export_filter ${filter}`);
    routed.processor = spanProcessor(client, filter === undefined ? {} : { shouldExportSpan: EXPORT_FILTERS[filter] });
  }

  let session = null;
  const named = {};
  const results = [];

  async function runStep(step) {
    switch (step.call) {
      case "session":
        session = client.session(step.user_id, { sessionId: step.session_id, groupId: step.group_id });
        return null;
      case "identify":
        client.identify(step.user_id, step.properties ?? {});
        return null;
      case "group":
        client.group(step.user_id, step.group_id, step.properties ?? {});
        return null;
      case "track":
        session.track(step.name, step.properties ?? {});
        return null;
      case "client_track":
        client.track(step.user_id, step.name, step.properties ?? {}, { groupId: step.group_id });
        return null;
      case "score":
        session.score(step.name, {
          traceId: step.trace_id,
          spanId: step.span_id,
          value: step.value,
          label: step.label,
          dataType: step.data_type,
          source: step.source,
          scorer: step.scorer,
          comment: step.comment,
          retract: step.retract,
        });
        return null;
      case "context": {
        const out = await session.context({ url: step.url, properties: step.properties, traceparent: step.traceparent });
        return { immediate: out.immediate, conditional: out.conditional, text: out.text, trace_id: out.traceId };
      }
      case "handle_tool_call": {
        const out = await session.handleToolCall(step.arguments, { attributes: step.attributes, traceparent: step.traceparent });
        return { text: out.text, is_error: out.isError };
      }
      case "record":
        named[step.turn].record({
          input: step.input,
          output: step.output,
          model: step.model,
          provider: step.provider,
          usage: usageOf(step),
          cost: step.cost,
          tools: step.tools,
          metadata: step.metadata,
        });
        return null;
      case "start_model_call":
        named[step.as] = named[step.turn].startModelCall({
          model: step.model,
          provider: step.provider,
          input: step.input,
          metadata: step.metadata,
          parent: named[step.parent],
        });
        return null;
      case "start_tool_call":
        named[step.as] = named[step.turn].startToolCall(step.name, {
          callId: step.call_id,
          arguments: step.arguments,
          metadata: step.metadata,
          parent: named[step.parent],
        });
        return null;
      case "end_span":
        named[step.span].end({ result: step.result, output: step.output, usage: usageOf(step), cost: step.cost, metadata: step.metadata });
        return null;
      case "fail_span":
        named[step.span].fail(step.error);
        return null;
      case "start_mcp_tool_call":
        named[step.as] = session.startMcpToolCall(step.tool, { clientName: step.client_name, clientVersion: step.client_version, protocolVersion: step.protocol_version, arguments: step.arguments, metadata: step.metadata });
        return null;
      case "start_app_span": {
        // The app's own span (another library's, or the app's), started in the active context.
        const span = trace.getTracer("app").startSpan(step.name, { attributes: step.attributes });
        named[step.as] = { end: () => span.end(), fail: () => span.end() };
        return null;
      }
      case "fail_turn":
        throw new TurnError(step.error);
      default:
        throw new Error(`unknown call ${step.call}`);
    }
  }

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step.call !== "with_turn") {
      results.push(await runStep(step));
      continue;
    }
    // The steps that follow with `turn` set to this turn's name run inside it.
    let end = i + 1;
    while (end < steps.length && steps[end].turn === step.as) end++;
    const inner = steps.slice(i + 1, end);
    results.push(null);
    try {
      await session.withTurn({ input: step.input, metadata: step.metadata }, async (turn) => {
        named[step.as] = turn;
        for (const innerStep of inner) results.push(await runStep(innerStep));
      });
    } catch (error) {
      if (!(error instanceof TurnError)) throw error;
      results.push(null);
    }
    i = end - 1;
  }
  await client.flush();
  routed.processor = null;

  const finished = exporter.getFinishedSpans();
  const actual = { errors, requests: sent, results, spans: finished.map(spanRecord) };
  // The spans the Appcues processor exported, in the order they ended: those whose span id is in
  // an export's protobuf.
  if (testCase.export) {
    // A span exported twice is listed twice. Its id is matched as the Span's span_id field (field 2,
    // 8 bytes: tag 0x12, length 0x08), not where it is a child's parent_span_id.
    const times = (span) => {
      const id = Buffer.concat([Buffer.from([0x12, 0x08]), Buffer.from(span.spanContext().spanId, "hex")]);
      let n = 0;
      for (const body of exports) for (let at = body.indexOf(id); at !== -1; at = body.indexOf(id, at + 1)) n++;
      return n;
    };
    actual.exported = finished.flatMap((span) => Array(times(span)).fill(span.name));
  }
  const normalize = normalizer(knownIds(steps, expand(testCase.responses ?? {})));
  return normalize(actual);
}

for (const file of readdirSync(DIR).filter((name) => name.endsWith(".json")).sort()) {
  test(`conformance: ${file}`, async () => {
    const url = new URL(file, DIR);
    const testCase = JSON.parse(readFileSync(url, "utf8"));
    const actual = await run(testCase);
    if (RECORD) {
      testCase.expected = actual;
      writeFileSync(url, `${JSON.stringify(testCase, null, 2)}\n`);
      return;
    }
    assert.deepEqual(actual, testCase.expected);
  });
}
