// Export to /v1/traces, and flush and shutdown, against an in-process HTTP
// server. Its own file: `startTracing` registers the global provider.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createServer } from "node:http";
import { gunzipSync } from "node:zlib";
import { ROOT_CONTEXT, SpanStatusCode, context, propagation, trace } from "@opentelemetry/api";
import { isTracingSuppressed, suppressTracing } from "@opentelemetry/core";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { BasicTracerProvider as V1TracerProvider } from "@opentelemetry/sdk-trace-base-v1";
import { init } from "../dist/index.js";
import { isDefaultExportSpan, spanProcessor as sdkSpanProcessor, startTracing as sdkStartTracing } from "../dist/tracing.js";
import { MAX_EXPORT_BYTES, fetchTransport } from "../dist/exporter.js";
import { asyncContextManager } from "../dist/context.js";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { spawnSync } from "node:child_process";
import { UndiciInstrumentation } from "@opentelemetry/instrumentation-undici";

// Most tests here are about routing, exporting and shutting down, on plain spans the default
// rule (isDefaultExportSpan) would drop: they send every span unless they pass their own
// shouldExportSpan. The tests of what is sent call sdkSpanProcessor and sdkStartTracing.
const ALL = () => true;
const spanProcessor = (client, opts) => sdkSpanProcessor(client, { shouldExportSpan: ALL, ...opts });
const startTracing = (client, opts) => sdkStartTracing(client, { shouldExportSpan: ALL, ...opts });

const KEY = "agent-app-1:test-secret";

// Every request the server gets: path, headers and the inflated body as text.
const received = [];
const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const raw = Buffer.concat(chunks);
    const body = req.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw;
    received.push({ path: req.url, headers: req.headers, body: body.toString("latin1") });
    res.writeHead(200, { "content-type": "application/x-protobuf" });
    res.end();
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const endpoint = `http://127.0.0.1:${server.address().port}`;
after(() => {
  server.closeAllConnections();
  server.close();
});

const makeClient = (opts = {}) => init({ appKey: KEY, endpoint, ...opts });

// The app's own requests, on a host that isn't the SDK's.
const appServer = createServer((req, res) => res.end("ok"));
await new Promise((resolve) => appServer.listen(0, "127.0.0.1", resolve));
const appEndpoint = `http://127.0.0.1:${appServer.address().port}`;
after(() => {
  appServer.closeAllConnections();
  appServer.close();
});

// A context carrying the app of KEY, as a turn's does: the app's spans started in it go to
// that app's processor. Spans started anywhere else don't.
const APP = ROOT_CONTEXT.setValue(Symbol.for("@appcues/agent-sdk.app"), "agent-app-1");

test("spanProcessor exports protobuf to /v1/traces with the key and gzip, in batches of 128, adding no resource attributes", async () => {
  received.length = 0;
  const client = makeClient();
  const processor = spanProcessor(client);
  assert.equal(spanProcessor(client), processor);
  assert.equal(processor.batch._maxExportBatchSize, 128);
  const provider = new BasicTracerProvider({ spanProcessors: [processor] });
  provider.getTracer("the-app").startSpan("app.work", {}, APP).end();
  await client.flush();

  assert.equal(received.length, 1);
  const [request] = received;
  assert.equal(request.path, "/v1/traces");
  assert.equal(request.headers.authorization, `Bearer ${KEY}`);
  assert.equal(request.headers["content-type"], "application/x-protobuf");
  assert.equal(request.headers["content-encoding"], "gzip");
  assert.ok(request.body.includes("app.work"));
  assert.ok(!request.body.includes("appcues.sdk.name"));
});

test("the exporter sends only its own URL and key, whatever OTEL_EXPORTER_OTLP_* variables the app has set", async () => {
  received.length = 0;
  // Every OTLP exporter variable, for all signals and for traces, each set to break the export
  // or show in it if read.
  const env = {};
  for (const prefix of ["OTEL_EXPORTER_OTLP_", "OTEL_EXPORTER_OTLP_TRACES_"]) {
    Object.assign(env, {
      [`${prefix}HEADERS`]: "authorization=Bearer langfuse-key,x-langfuse-public-key=pk-lf-1",
      [`${prefix}ENDPOINT`]: prefix.includes("TRACES") ? "http://127.0.0.1:9/elsewhere/v1/traces" : "http://127.0.0.1:9/elsewhere",
      [`${prefix}COMPRESSION`]: "none",
      [`${prefix}TIMEOUT`]: "1",
      [`${prefix}PROTOCOL`]: "grpc",
      [`${prefix}CERTIFICATE`]: "/nonexistent/ca.pem",
      [`${prefix}CLIENT_KEY`]: "/nonexistent/client.key",
      [`${prefix}CLIENT_CERTIFICATE`]: "/nonexistent/client.pem",
      [`${prefix}INSECURE`]: "false",
    });
  }
  assert.equal(Object.keys(env).length, 18);
  Object.assign(process.env, env);
  try {
    const client = makeClient();
    const provider = new BasicTracerProvider({ spanProcessors: [spanProcessor(client)] });
    provider.getTracer("the-app").startSpan("app.work", {}, APP).end();
    await client.flush();
  } finally {
    for (const name of Object.keys(env)) delete process.env[name];
  }

  assert.equal(received.length, 1);
  const [request] = received;
  assert.equal(request.path, "/v1/traces");
  assert.equal(request.headers.authorization, `Bearer ${KEY}`);
  // The transport's own: Node's http, or fetch's defaults (undici adds accept, accept-encoding,
  // accept-language and sec-fetch-mode).
  const transport = ["host", "connection", "content-length", "transfer-encoding", "user-agent", "accept", "accept-encoding", "accept-language", "sec-fetch-mode"];
  const sent = Object.keys(request.headers).filter((name) => !transport.includes(name)).sort();
  assert.deepEqual(sent, ["authorization", "content-encoding", "content-type"]);
  assert.equal(request.headers["content-encoding"], "gzip");
  assert.ok(!JSON.stringify(request.headers).includes("langfuse"));
});

test("flush waits for the writes in flight and exports the spans the processor holds", async () => {
  received.length = 0;
  let written = false;
  // The fetch given carries the export too: the write is held a moment, the rest goes on.
  const fetch = (url, init) =>
    url.endsWith("/v1/agent/identify") ? new Promise((resolve) => setImmediate(() => { written = true; resolve(new Response("{}")); })) : globalThis.fetch(url, init);
  const client = makeClient({ fetch });
  const provider = new BasicTracerProvider({ spanProcessors: [spanProcessor(client)] });
  client.identify("user-1");
  provider.getTracer("the-app").startSpan("pending.span", {}, APP).end();
  await client.flush();
  assert.equal(written, true);
  assert.ok(received.some((request) => request.body.includes("pending.span")));
});

test("shutdown flushes, then shuts the processor down; calling it again, or flush after it, resolves", async () => {
  received.length = 0;
  const client = makeClient();
  const provider = new BasicTracerProvider({ spanProcessors: [spanProcessor(client)] });
  provider.getTracer("the-app").startSpan("before.shutdown", {}, APP).end();
  await client.shutdown();
  await client.shutdown();
  provider.getTracer("the-app").startSpan("after.shutdown", {}, APP).end();
  await client.flush();
  await client.flush();
  assert.equal(received.length, 1);
  assert.ok(received[0].body.includes("before.shutdown"));
});

// Fake setTimeout and Date (flush and shutdown share one deadline, read from Date.now).
function fakeTimers(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
}

const tick = async (t, ms) => {
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(ms);
  await new Promise((resolve) => setImmediate(resolve));
};

// An export that never answers (until its own abort signal fires).
const hungFetch = (url, init) =>
  new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(init.signal.reason), { once: true }));

test("flush with an export that never answers resolves at timeoutMs and tells onError the spans weren't exported", async (t) => {
  fakeTimers(t);
  const errors = [];
  const client = makeClient({ fetch: hungFetch, onError: (failure) => errors.push(failure) });
  const provider = new BasicTracerProvider({ spanProcessors: [spanProcessor(client)] });
  provider.getTracer("the-app").startSpan("stuck.span", {}, APP).end();
  const flushed = client.flush({ timeoutMs: 500 });
  await tick(t, 500);
  await flushed;
  assert.deepEqual(
    errors.map(({ endpoint, status, error }) => [endpoint, status, error.message]),
    [["traces", null, "flush timed out after 500 ms before the spans were exported"]],
  );
});

test("with no tracer provider, turn and span ids are null, and a score with them sends nothing and tells onError", async () => {
  // Runs before the startTracing tests register the global provider.
  const posts = [];
  const fetch = async (url, init) => { posts.push(JSON.parse(init.body)); return new Response("{}"); };
  const errors = [];
  const client = makeClient({ fetch, onError: (f) => errors.push(f) });
  const session = client.session("user-1", { sessionId: "s-1" });
  await session.withTurn((turn) => {
    const tool = turn.startToolCall("lookup");
    assert.deepEqual([turn.traceId, turn.spanId, tool.traceId, tool.spanId, turn.traceparent, tool.traceparent], [null, null, null, null, null, null]);
    tool.end();
    session.score("helpful", { traceId: turn.traceId, spanId: tool.spanId, value: 1 });
  });
  await client.flush();
  assert.equal(posts.length, 0, "the score isn't sent");
  assert.deepEqual(errors.map((f) => [f.endpoint, f.status]), [["score", null]]);
  assert.match(errors[0].error.message, /traceId is null/);
});

test("with no tracer provider, track given a turn (from startTurn or withTurn) leaves trace_id out", async () => {
  const posts = [];
  const fetch = async (url, init) => { posts.push(JSON.parse(init.body)); return new Response("{}"); };
  const client = makeClient({ fetch, onError: () => {} });
  const session = client.session("user-1", { sessionId: "s-1" });
  const detached = session.startTurn();
  assert.equal(detached.traceId, null);
  session.track("detached", {}, { turn: detached });
  await session.withTurn((turn) => session.track("in turn", {}, { turn }));
  detached.end();
  await client.flush();
  assert.deepEqual(posts.map((body) => [body.name, "trace_id" in body]), [["detached", false], ["in turn", false]]);
});

test("the global fetch follows no redirect: a 302 is one request, and the call fails open", async () => {
  const hits = [];
  const redirector = createServer((req, res) => {
    hits.push(req.url);
    res.writeHead(302, { location: `${endpoint}/elsewhere` });
    res.end();
  });
  await new Promise((resolve) => redirector.listen(0, "127.0.0.1", resolve));
  try {
    const errors = [];
    const client = makeClient({ endpoint: `http://127.0.0.1:${redirector.address().port}`, onError: (f) => errors.push(f) });
    received.length = 0;
    const result = await client.session("user-1", { sessionId: "s-1" }).handleToolCall({ action: "list" });
    assert.equal(result.isError, true);
    await client.flush();
    assert.equal(hits.filter((path) => path === "/v1/agent/tools/appcues_agent_context").length, 1);
    assert.equal(received.length, 0);
    assert.ok(errors.some((f) => f.endpoint === "tool"));
  } finally {
    redirector.closeAllConnections();
    redirector.close();
  }
});

test("the fetch exporter retries 429, 502, 503, 504 and network errors, and follows no redirect", async () => {
  // Each scenario: what the server does with each export request, and how many it should get.
  const scenarios = [
    [["503", "200"], 2],
    [["429", "502", "504", "200"], 4],
    [["reset", "200"], 2],
    [["500"], 1],
    [["400"], 1],
    [["302"], 1],
  ];
  for (const [script, expected] of scenarios) {
    const hits = [];
    const server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        hits.push(req.url);
        const step = script[Math.min(hits.length - 1, script.length - 1)];
        // Retry-After 0 keeps the test from waiting out the backoff.
        if (step === "reset") req.socket.destroy();
        else if (step === "302") res.writeHead(302, { location: `${endpoint}/v1/traces` }).end();
        else res.writeHead(Number(step), { "retry-after": "0" }).end();
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    received.length = 0;
    try {
      const client = makeClient({ endpoint: `http://127.0.0.1:${server.address().port}` });
      const provider = new BasicTracerProvider({ spanProcessors: [spanProcessor(client)] });
      provider.getTracer("the-app").startSpan("app.work", {}, APP).end();
      await client.flush();
      assert.equal(hits.length, expected, script.join(" "));
      assert.ok(hits.every((path) => path === "/v1/traces"));
      assert.equal(received.length, 0, "the redirect is not followed");
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }
});

test("in a browser the exporter doesn't gzip, since Appcues' CORS preflight doesn't allow Content-Encoding", async () => {
  received.length = 0;
  const client = makeClient();
  const provider = new BasicTracerProvider({ spanProcessors: [spanProcessor(client)] });
  globalThis.document = {};
  try {
    provider.getTracer("the-app").startSpan("browser.work", {}, APP).end();
    await client.flush();
  } finally {
    delete globalThis.document;
  }
  assert.equal(received.length, 1);
  assert.equal(received[0].headers["content-encoding"], undefined);
  assert.equal(received[0].headers["content-type"], "application/x-protobuf");
  assert.ok(received[0].body.includes("browser.work"));
});

test("an export the exporter gives up on tells onError once with the status, never the key; a retry that succeeds tells nothing", async () => {
  const scenarios = [
    [["401"], [401]],
    [["500"], [500]],
    // A redirect isn't followed, and OpenTelemetry would count a 3xx as exported: reported.
    [["302"], [302]],
    [["307"], [307]],
    [["503", "503", "503", "503", "503", "503"], [503]],
    [["503", "200"], []],
    [["200"], []],
  ];
  for (const [script, statuses] of scenarios) {
    let hits = 0;
    const server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        const step = script[Math.min(hits++, script.length - 1)];
        res.writeHead(Number(step), { "retry-after": "0", location: "http://127.0.0.1:9/elsewhere" }).end();
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const errors = [];
      const client = makeClient({ endpoint: `http://127.0.0.1:${server.address().port}`, onError: (f) => errors.push(f) });
      const provider = new BasicTracerProvider({ spanProcessors: [spanProcessor(client)] });
      provider.getTracer("the-app").startSpan("app.work", {}, APP).end();
      await client.flush();
      assert.deepEqual(errors.map((f) => [f.endpoint, f.status]), statuses.map((status) => ["traces", status]), script.join(" "));
      for (const failure of errors) {
        const text = [failure.error?.message, failure.error?.stack, failure.error?.cause?.message].join(" ");
        assert.ok(!text.includes("test-secret"), "no key in the error");
      }
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }
});

test("startTracing registers a provider whose spans from withTurn reach /v1/traces, with service.name and appcues.sdk.name; a second call does nothing", async () => {
  received.length = 0;
  const client = makeClient();
  assert.equal(startTracing(client, { serviceName: "support-bot" }), true);
  const provider = trace.getTracerProvider().getDelegate();
  assert.equal(startTracing(client), true);
  assert.equal(trace.getTracerProvider().getDelegate(), provider);

  const session = client.session("user-1", { sessionId: "s-1" });
  await session.withTurn(async (turn) => {
    // Context crosses an await to the turn's children.
    await new Promise((resolve) => setImmediate(resolve));
    turn.startToolCall("lookup").end();
  });
  await client.flush();

  assert.equal(received.length, 1);
  const { body } = received[0];
  for (const text of ["service.name", "support-bot", "appcues.sdk.name", "appcues-sdk-js", "invoke_agent", "execute_tool lookup", "@appcues/agent-sdk"]) {
    assert.ok(body.includes(text), text);
  }
  await client.shutdown();
});

test("shutdown unregisters what startTracing registered, so a second client traces with its own key", async () => {
  const first = makeClient();
  startTracing(first);
  await first.shutdown();

  received.length = 0;
  const otherKey = "agent-app-2:other-secret";
  const second = makeClient({ appKey: otherKey });
  startTracing(second, { serviceName: "second" });
  await second.session("user-1", { sessionId: "s-1" }).withTurn(async (turn) => {
    await new Promise((resolve) => setImmediate(resolve));
    turn.startToolCall("after").end();
  });
  await second.flush();
  assert.equal(received.length, 1);
  assert.equal(received[0].headers.authorization, `Bearer ${otherKey}`);
  assert.ok(received[0].body.includes("execute_tool after"));
  await second.shutdown();
});

test("with another provider registered first, startTracing registers nothing, tells onError once and returns false", async () => {
  // The repro: the app registered its own provider before calling startTracing().
  const appProvider = new NodeTracerProvider();
  appProvider.register();
  try {
    const errors = [];
    received.length = 0;
    const client = makeClient({ onError: (f) => errors.push(f) });
    assert.equal(startTracing(client), false);
    assert.equal(trace.getTracerProvider().getDelegate(), appProvider);
    assert.deepEqual(errors.map((f) => [f.endpoint, f.status]), [["traces", null]]);
    assert.match(errors[0].error.message, /spanProcessor\(client\)/);
    // Each call that finds another provider reports once.
    assert.equal(startTracing(client), false);
    assert.deepEqual(errors.map((f) => f.endpoint), ["traces", "traces"]);
    // Nothing exported: the turn's spans belong to the app's provider.
    await client.session("user-1", { sessionId: "s-1" }).withTurn(() => undefined);
    await client.flush();
    assert.equal(received.length, 0);
    // shutdown leaves the app's provider registered.
    await client.shutdown();
    assert.equal(trace.getTracerProvider().getDelegate(), appProvider);
  } finally {
    await appProvider.shutdown();
    trace.disable();
    context.disable();
    propagation.disable();
  }
});

test("each export attempt runs with tracing suppressed, even under a context manager that loses it across await", async () => {
  // A stack-based manager: the context lasts only while fn runs synchronously.
  let current = ROOT_CONTEXT;
  const stack = {
    active: () => current,
    with(ctx, fn, thisArg, ...args) {
      const previous = current;
      current = ctx;
      try {
        return fn.call(thisArg, ...args);
      } finally {
        current = previous;
      }
    },
    bind: (_ctx, target) => target,
    enable() { return this; },
    disable() { return this; },
  };
  const realFetch = globalThis.fetch;
  const suppressed = [];
  context.disable();
  context.setGlobalContextManager(stack);
  globalThis.fetch = async () => {
    suppressed.push(isTracingSuppressed(context.active()));
    return new Response("", { status: 503, headers: { "retry-after": "0" } });
  };
  try {
    const transport = fetchTransport("http://127.0.0.1:9/v1/traces", KEY, () => {});
    await context.with(suppressTracing(ROOT_CONTEXT), () => transport.send(new Uint8Array([1, 2, 3]), 10_000));
  } finally {
    globalThis.fetch = realFetch;
    context.disable();
  }
  assert.ok(suppressed.length > 1, "retried");
  assert.deepEqual(suppressed, suppressed.map(() => true));
});

test("the exporter sends through the fetch given", async () => {
  const urls = [];
  const fetch = async (url) => { urls.push(url); return new Response("", { status: 200 }); };
  const client = makeClient({ fetch });
  const provider = new BasicTracerProvider({ spanProcessors: [spanProcessor(client)] });
  provider.getTracer("the-app").startSpan("app.work", {}, APP).end();
  await client.flush();
  assert.deepEqual(urls, [`${endpoint}/v1/traces`]);
});

test("a batch is split so each export stays under Appcues' 4,000,000-byte limit; a span over it alone is dropped and reported", async () => {
  assert.equal(MAX_EXPORT_BYTES, 4_000_000);
  received.length = 0;
  const errors = [];
  const client = makeClient({ onError: (f) => errors.push(f) });
  const provider = new BasicTracerProvider({ spanProcessors: [spanProcessor(client)] });
  const tracer = provider.getTracer("the-app");
  // 12 spans of 1 MB: one batch of about 12 MB.
  for (let i = 0; i < 12; i++) tracer.startSpan(`big.${i}`, { attributes: { text: String(i % 10).repeat(1_000_000) } }, APP).end();
  tracer.startSpan("too.big", { attributes: { text: "z".repeat(4_100_000) } }, APP).end();
  await client.flush();

  assert.ok(received.length >= 4, `${received.length} requests`);
  for (const request of received) assert.ok(Buffer.byteLength(request.body, "latin1") <= MAX_EXPORT_BYTES);
  const sent = received.map((request) => request.body).join("");
  for (let i = 0; i < 12; i++) assert.ok(sent.includes(`big.${i}`), `big.${i}`);
  assert.ok(!sent.includes("too.big"));
  assert.deepEqual(errors.map((f) => [f.endpoint, f.status]), [["traces", null]]);
  assert.match(errors[0].error.message, /"too\.big" is \d+ bytes encoded, over the 4000000-byte limit/);
});

test("spans from an OpenTelemetry 1.x provider can't be encoded: onError hears it, nothing is sent", async () => {
  received.length = 0;
  const errors = [];
  const client = makeClient({ onError: (f) => errors.push(f) });
  const provider = new V1TracerProvider();
  provider.addSpanProcessor(spanProcessor(client));
  provider.getTracer("the-app").startSpan("v1.work", {}, APP).end();
  await client.flush();
  assert.equal(received.length, 0);
  assert.deepEqual(errors.map((f) => [f.endpoint, f.status]), [["traces", null]]);
  assert.match(errors[0].error.message, /could not be encoded/);
});

test("no export request starts once the budget is spent, at the first attempt or after a retry", async (t) => {
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  const calls = [];
  const reports = [];
  // Each answer is a 503 with Retry-After 0, and uses up the whole budget.
  const fetch = async () => {
    calls.push(now);
    now += 10_000;
    return new Response("", { status: 503, headers: { "retry-after": "0" } });
  };
  const expired = fetchTransport("http://127.0.0.1:9/v1/traces", KEY, (f) => reports.push(f), fetch);
  assert.equal((await expired.send(new Uint8Array([1]), 0)).status, "failure");
  assert.equal(calls.length, 0, "a spent budget sends nothing");

  const spent = fetchTransport("http://127.0.0.1:9/v1/traces", KEY, (f) => reports.push(f), fetch);
  assert.equal((await spent.send(new Uint8Array([1]), 10_000)).status, "failure");
  assert.equal(calls.length, 1, "no retry after the budget is gone");
  assert.equal(reports.length, 2);
  for (const failure of reports) assert.equal(failure.endpoint, "traces");
});

test("with no onError, every failed export warns", async (t) => {
  const warned = t.mock.method(console, "warn", () => {});
  const statuses = [400, 400, 200, 400];
  const client = init({ appKey: KEY, endpoint: "http://127.0.0.1:9", fetch: async () => new Response("", { status: statuses.shift() }) });
  const provider = new BasicTracerProvider({ spanProcessors: [spanProcessor(client)] });
  const tracer = provider.getTracer("the-app");
  for (let i = 0; i < 4; i++) {
    tracer.startSpan(`span.${i}`).end();
    await client.flush();
  }
  const lines = warned.mock.calls.map((call) => call.arguments[0]);
  assert.equal(lines.length, 3, lines.join("\n"));
  for (const line of lines) assert.match(line, /traces request failed: status 400/);
  await provider.shutdown();
});

test("an attempt ends at its deadline through a fetch that ignores the abort signal, waiting on the request or on the body", async (t) => {
  fakeTimers(t);
  const neverBody = () => new Response(new ReadableStream({ pull: () => new Promise(() => {}) }), { status: 200 });
  for (const [label, fetch] of [["request", () => new Promise(() => {})], ["body", async () => neverBody()]]) {
    let calls = 0;
    const reports = [];
    const transport = fetchTransport("http://127.0.0.1:9/v1/traces", KEY, (f) => reports.push(f), (...args) => (calls++, fetch(...args)));
    let result = null;
    const sent = transport.send(new Uint8Array([1]), 500).then((r) => (result = r));
    // Compressing runs on real time first; the clock moves only once the request is out.
    while (calls === 0) await new Promise((resolve) => setImmediate(resolve));
    for (let i = 0; i < 5 && result === null; i++) await tick(t, 500);
    await sent;
    assert.notEqual(result.status, "success", label);
    assert.equal(calls, 1, `${label}: no retry once the budget is gone`);
    assert.deepEqual(reports.map((f) => f.endpoint), ["traces"], label);
  }
});

test("shutdown that runs out of time still unregisters what startTracing registered, and tells onError", async (t) => {
  fakeTimers(t);
  const errors = [];
  const client = makeClient({ fetch: hungFetch, onError: (failure) => errors.push(failure) });
  assert.equal(startTracing(client), true);
  trace.getTracer("the-app").startSpan("stuck.span", {}, APP).end();
  const done = client.shutdown({ timeoutMs: 300 });
  await tick(t, 300);
  await done;
  assert.equal(trace.getTracer("probe").startSpan("probe").isRecording(), false, "the global provider is unregistered");
  assert.deepEqual(
    errors.map(({ endpoint, error }) => [endpoint, error.message]),
    [
      ["traces", "flush timed out after 300 ms before the spans were exported"],
      ["traces", "shutdown timed out after 300 ms before the span processor shut down"],
    ],
  );
});

test("where the runtime has no AsyncLocalStorage (Node below 20.16), startTracing still registers, and tells onError once that there is no context manager", async () => {
  const getBuiltinModule = process.getBuiltinModule;
  const errors = [];
  const client = makeClient({ onError: (failure) => errors.push(failure) });
  process.getBuiltinModule = undefined;
  try {
    assert.equal(startTracing(client), true);
    assert.equal(startTracing(client), true);
  } finally {
    process.getBuiltinModule = getBuiltinModule;
  }
  assert.deepEqual(errors.map((f) => [f.endpoint, f.status]), [["traces", null]]);
  assert.match(errors[0].error.message, /no context manager.*Node below 20\.16/);
  await client.shutdown();
});

// --- each client's processor exports only its own app's agent spans ---

const KEY_B = "agent-app-2:test-secret";

// A global provider with two apps' Appcues processors and, listed after them, a plain in-memory
// one (another destination, such as Langfuse), and a context manager: an app with two agents. The
// provider calls every processor whatever ours do, and ours never throw on a span they skip.
function twoApps(t, opts = {}, aOpts = {}) {
  const a = makeClient(aOpts);
  const b = makeClient({ appKey: KEY_B });
  const memory = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [spanProcessor(a, opts), spanProcessor(b, opts), new SimpleSpanProcessor(memory)] });
  assert.equal(trace.setGlobalTracerProvider(provider), true);
  context.setGlobalContextManager(asyncContextManager().enable());
  t.after(() => {
    trace.disable();
    context.disable();
  });
  received.length = 0;
  const flush = () => Promise.all([a.flush(), b.flush()]);
  return { a, b, memory, flush, app: trace.getTracer("the-app") };
}

// What went to Appcues with `key`, as text.
const exportedWith = (key) => received.filter((request) => request.headers.authorization === `Bearer ${key}`).map((request) => request.body).join("");

test("with two apps' processors, each exports only its own turns and MCP calls, the app's spans inside its turns included", async (t) => {
  const { a, b, flush, app } = twoApps(t);
  for (const [client, tag] of [[a, "a"], [b, "b"]]) {
    const session = client.session("user-1", { sessionId: `session-${tag}` });
    await session.withTurn({ input: "Hi" }, async (turn) => {
      await new Promise((resolve) => setImmediate(resolve));
      app.startSpan(`${tag}.framework`).end();
      const model = turn.startModelCall({ model: `${tag}-model` });
      turn.startToolCall(`${tag}_lookup`, { parent: model }).end();
      model.end();
    });
    session.startMcpToolCall(`${tag}_mcp`).end();
  }
  await flush();
  const sentA = exportedWith(KEY);
  const sentB = exportedWith(KEY_B);
  for (const [sent, own, other] of [[sentA, "a", "b"], [sentB, "b", "a"]]) {
    for (const name of [`${own}.framework`, `chat ${own}-model`, `execute_tool ${own}_lookup`, `tools/call ${own}_mcp`, "invoke_agent", `session-${own}`]) assert.ok(sent.includes(name), `${own}: ${name}`);
    for (const name of [`${other}.framework`, `${other}-model`, `${other}_lookup`, `${other}_mcp`, `session-${other}`]) assert.ok(!sent.includes(name), `${own} got ${name}`);
  }
});

test("every span goes to every Appcues processor, except a span in a client's turn, which goes only to that client", async (t) => {
  const { a, b, memory, flush, app } = twoApps(t);
  app.startSpan("outside.before").end();
  await a.session("user-1", { sessionId: "s-1" }).withTurn(async () => app.startSpan("inside.a").end());
  await b.session("user-1", { sessionId: "s-2" }).withTurn(async () => app.startSpan("inside.b").end());
  app.startSpan("outside.after").end();
  await flush();
  const sentA = exportedWith(KEY);
  const sentB = exportedWith(KEY_B);
  for (const name of ["outside.before", "outside.after"]) {
    assert.ok(sentA.includes(name) && sentB.includes(name), name);
  }
  assert.ok(sentA.includes("inside.a") && !sentB.includes("inside.a"));
  assert.ok(sentB.includes("inside.b") && !sentA.includes("inside.b"));
  assert.deepEqual(memory.getFinishedSpans().map((span) => span.name), ["outside.before", "inside.a", "invoke_agent", "inside.b", "invoke_agent", "outside.after"]);
});

// The "send only turns" recipe in the README: the SDK's own turn, model, tool and MCP spans, which
// carry both an operation name and the session.
const turnsOnly = (span) => Object.hasOwn(span.attributes, "gen_ai.operation.name") && Object.hasOwn(span.attributes, "session.id");

test("by default a span goes if it has a gen_ai.* attribute, a user.id or a session.id: a plain HTTP or database span doesn't", async (t) => {
  const client = makeClient();
  const provider = new BasicTracerProvider({ spanProcessors: [sdkSpanProcessor(client)] });
  assert.equal(trace.setGlobalTracerProvider(provider), true);
  t.after(() => trace.disable());
  received.length = 0;
  const app = provider.getTracer("the-app");
  app.startSpan("GET /orders", { attributes: { "http.request.method": "GET", "url.full": `${appEndpoint}/orders` } }).end();
  app.startSpan("SELECT orders", { attributes: { "db.system.name": "postgresql", "db.query.text": "select 1" } }).end();
  app.startSpan("chat framework-model", { attributes: { "gen_ai.operation.name": "chat", "gen_ai.request.model": "framework-model" } }).end();
  app.startSpan("POST /chat", { attributes: { "user.id": "user-1", "session.id": "s-identity" } }).end();
  app.startSpan("only-user", { attributes: { "user.id": "user-2" } }).end();
  await client.session("user-1", { sessionId: "s-1" }).withTurn(async (turn) => turn.startToolCall("lookup").end());
  client.session("user-1", { sessionId: "s-1" }).startMcpToolCall("list").end();
  await client.flush();
  const sent = exportedWith(KEY);
  for (const name of ["chat framework-model", "POST /chat", "only-user", "invoke_agent", "execute_tool lookup", "tools/call list"]) assert.ok(sent.includes(name), name);
  for (const name of ["GET /orders", "SELECT orders"]) assert.ok(!sent.includes(name), name);
  assert.equal(isDefaultExportSpan({ attributes: { "gen_ai.usage.input_tokens": 3 } }), true);
  assert.equal(isDefaultExportSpan({ attributes: { "http.route": "/gen_ai" } }), false);
  await client.shutdown();
});

test("shouldExportSpan: () => true sends every span; the turns-only recipe sends only the SDK's turn, model, tool and MCP spans, while a processor listed after the Appcues ones gets every span", async (t) => {
  {
    const { a, flush, app } = twoApps(t, { shouldExportSpan: () => true });
    app.startSpan("outside.plain").end();
    await flush();
    assert.ok(exportedWith(KEY).includes("outside.plain"));
    trace.disable();
    context.disable();
  }
  const { a, memory, flush, app } = twoApps(t, { shouldExportSpan: turnsOnly });
  const session = a.session("user-1", { sessionId: "s-1" });
  app.startSpan("outside.before", { attributes: { "session.id": "s-1" } }).end();
  await session.withTurn(async (turn) => {
    app.startSpan("inside.framework", { attributes: { "gen_ai.operation.name": "chat" } }).end();
    turn.startModelCall({ model: "m" }).end();
    turn.startToolCall("lookup").end();
  });
  session.startMcpToolCall("list").end();
  await flush();
  const sentA = exportedWith(KEY);
  for (const name of ["invoke_agent", "chat m", "execute_tool lookup", "tools/call list"]) assert.ok(sentA.includes(name), name);
  for (const name of ["outside.before", "inside.framework"]) assert.ok(!sentA.includes(name), name);
  assert.equal(exportedWith(KEY_B), "");
  assert.deepEqual(memory.getFinishedSpans().map((span) => span.name), ["outside.before", "inside.framework", "chat m", "execute_tool lookup", "invoke_agent", "tools/call list"]);
});

test("a shouldExportSpan that throws or answers something other than a boolean sends nothing and tells onError for each span, never throwing", async (t) => {
  const errors = [];
  let answer;
  const { a, flush, app } = twoApps(t, { shouldExportSpan: () => answer() }, { onError: (failure) => errors.push(failure) });
  answer = () => {
    throw new Error("predicate broke");
  };
  app.startSpan("thrown.1").end();
  app.startSpan("thrown.2").end();
  for (const value of ["yes", undefined, null, 1]) {
    answer = () => value;
    app.startSpan(`odd.${String(value)}`).end();
  }
  answer = () => true;
  app.startSpan("kept").end();
  await flush();
  const sent = exportedWith(KEY);
  assert.ok(sent.includes("kept"));
  assert.ok(!sent.includes("thrown.") && !sent.includes("odd."));
  assert.deepEqual(
    errors.map(({ endpoint, error }) => [endpoint, error.message, error.cause?.message]),
    [
      ["traces", "shouldExportSpan threw, so the span wasn't sent", "predicate broke"],
      ["traces", "shouldExportSpan threw, so the span wasn't sent", "predicate broke"],
      ...["string", "undefined", "null", "number"].map((kind) => ["traces", `shouldExportSpan returned ${kind}, not a boolean, so the span wasn't sent`, undefined]),
    ],
  );
});

test("when another processor throws as a span starts, withTurn and startTurn still run with an unrecorded turn, and onError hears why", async (t) => {
  const errors = [];
  const client = makeClient({ onError: (failure) => errors.push(failure) });
  const throwing = { onStart() { throw new Error("processor broke"); }, onEnd() {}, forceFlush: async () => {}, shutdown: async () => {} };
  assert.equal(trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [spanProcessor(client), throwing] })), true);
  t.after(() => trace.disable());
  const session = client.session("user-1", { sessionId: "s-1" });
  let seen;
  const reply = await session.withTurn({ input: "Hi" }, async (turn) => {
    seen = turn;
    turn.startModelCall({ model: "m" }).end();
    turn.startToolCall("lookup").end();
    return "answer";
  });
  assert.equal(reply, "answer", "fn ran");
  assert.equal(seen.traceId, null, "an unrecorded turn");
  const detached = session.startTurn({ input: "Hi" });
  assert.equal(detached.traceId, null);
  detached.end({ output: "ok" });
  session.startMcpToolCall("search").end();
  assert.deepEqual(
    errors.map(({ endpoint, status, error }) => [endpoint, status, error.message, error.cause?.message]),
    // The turn's model and tool calls aren't started: a child of a span that records nothing records nothing.
    ["invoke_agent", "invoke_agent", "tools/call search"].map((name) => ["traces", null, `starting the ${name} span threw, so it isn't recorded`, "processor broke"]),
  );
  await client.shutdown();
});

test("the processor doesn't hold a span that never ends", async () => {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc");
  const client = makeClient();
  const provider = new BasicTracerProvider({ spanProcessors: [spanProcessor(client)] });
  const tracer = provider.getTracer("the-app");
  // Kept spans (started in the app's context) that are never ended, then dropped by the app.
  const refs = Array.from({ length: 100 }, (_, i) => new WeakRef(tracer.startSpan(`never.${i}`, {}, APP)));
  await new Promise((resolve) => setImmediate(resolve));
  gc();
  await new Promise((resolve) => setImmediate(resolve));
  gc();
  assert.equal(refs.filter((ref) => ref.deref() !== undefined).length, 0);
});

// --- a streamed reply keeps the turn open with turn.waitUntil() ---

const settle = () => new Promise((resolve) => setImmediate(resolve));
const turnSpan = (memory) => memory.getFinishedSpans().find((span) => span.name === "invoke_agent");

// A route that streams the model's chunks into the Response it returns, as the README shows: the
// copy loop runs as waited work and records the reply when it ends. `next` hands out the chunks.
function streamingRoute(session, app, next) {
  return session.withTurn({ input: "Hi" }, async (turn) => {
    const { readable, writable } = new TransformStream();
    const pipe = async () => {
      const writer = writable.getWriter();
      let text = "";
      try {
        for (let chunk = await next(); chunk !== null; chunk = await next()) {
          app.startSpan("stream.chunk").end();
          await writer.write(new TextEncoder().encode(chunk));
          text += chunk;
        }
        await writer.close();
      } catch (error) {
        await writer.abort(error);
        throw error;
      } finally {
        turn.record({ output: text, usage: { input: 12, output: 5 } });
      }
    };
    turn.waitUntil(pipe());
    return new Response(readable);
  });
}

test("withTurn returns the streaming response at once; the turn ends after the stream, with its output and usage, and the spans inside it kept and ended first", async (t) => {
  const { a, memory, flush, app } = twoApps(t);
  const timersBefore = process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
  const chunks = ["Hel", "lo"];
  const response = await streamingRoute(a.session("user-1", { sessionId: "s-1" }), app, async () => (await settle(), chunks.shift() ?? null));
  assert.equal(turnSpan(memory), undefined, "the turn is still open when the response goes back");
  assert.equal(await response.text(), "Hello");
  await settle();
  const turn = turnSpan(memory);
  assert.ok(turn, "the turn ended once the stream did");
  assert.equal(turn.status.code, SpanStatusCode.OK);
  assert.match(turn.attributes["gen_ai.output.messages"], /Hello/);
  assert.equal(turn.attributes["gen_ai.usage.input_tokens"], 12);
  // The exporter holds spans in the order they ended (span times come from per-span clocks, too
  // coarse to compare across spans).
  const order = memory.getFinishedSpans().map((span) => span.name);
  assert.deepEqual(order, ["stream.chunk", "stream.chunk", "invoke_agent"], "the spans inside the stream end before the turn");
  for (const span of memory.getFinishedSpans().filter((span) => span.name === "stream.chunk")) {
    assert.equal(span.parentSpanContext.spanId, turn.spanContext().spanId);
  }
  await flush();
  assert.ok(exportedWith(KEY).includes("stream.chunk"), "the spans inside the stream are kept");
  // The count is process-wide: an earlier test's timer may expire meanwhile, but a leaked one would raise it.
  assert.ok(process.getActiveResourcesInfo().filter((name) => name === "Timeout").length <= timersBefore, "no timer left behind");
});

test("a waited promise that rejects marks the turn ERROR and isn't rethrown; the client going away ends it with no status", async (t) => {
  const { a, memory } = twoApps(t);
  const session = a.session("user-1", { sessionId: "s-1" });
  const run = async (reason) => {
    memory.reset();
    const result = await session.withTurn(async (turn) => {
      turn.waitUntil(Promise.reject(reason));
      return "response";
    });
    assert.equal(result, "response");
    await settle();
    return turnSpan(memory);
  };
  const failed = await run(new TypeError("model failed"));
  assert.equal(failed.status.code, SpanStatusCode.ERROR);
  assert.equal(failed.attributes["error.type"], "TypeError");
  for (const reason of [new DOMException("The operation was aborted", "AbortError"), Object.assign(new Error("aborted"), { name: "ResponseAborted" }), undefined]) {
    const gone = await run(reason);
    assert.equal(gone.status.code, SpanStatusCode.UNSET, String(reason?.name));
    assert.equal(gone.attributes["error.type"], undefined);
  }
});

test("a client that disconnects mid-stream ends the turn with no status, recording what was sent", async (t) => {
  const { a, memory, app } = twoApps(t);
  let n = 0;
  const response = await streamingRoute(a.session("user-1", { sessionId: "s-1" }), app, async () => (await settle(), `chunk${n++}`));
  const reader = response.body.getReader();
  await reader.read();
  await reader.cancel(); // the browser went away: the stream is cancelled with no reason
  for (let i = 0; i < 5 && !turnSpan(memory); i++) await settle();
  const turn = turnSpan(memory);
  assert.ok(turn, "the turn ended");
  assert.equal(turn.status.code, SpanStatusCode.UNSET);
  assert.match(turn.attributes["gen_ai.output.messages"], /chunk0/);
});

test("a waited rejection is handled at once, while the turn's function or earlier work is still running", async (t) => {
  const { a, memory } = twoApps(t);
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  let release;
  const earlier = new Promise((resolve) => (release = resolve));
  await a.session("user-1", { sessionId: "s-1" }).withTurn(async (turn) => {
    turn.waitUntil(earlier);
    turn.waitUntil(Promise.reject(new TypeError("model failed")));
    await new Promise((resolve) => setTimeout(resolve, 5)); // the function still awaiting I/O
  });
  await new Promise((resolve) => setTimeout(resolve, 5)); // earlier work still pending
  release();
  for (let i = 0; i < 5 && !turnSpan(memory); i++) await settle();
  assert.deepEqual(unhandled, []);
  assert.equal(turnSpan(memory).status.code, SpanStatusCode.ERROR);
});

test("a failure outranks the client going away, whichever settles first", async (t) => {
  const { a, memory } = twoApps(t);
  const session = a.session("user-1", { sessionId: "s-1" });
  const abort = () => Promise.reject(new DOMException("The operation was aborted", "AbortError"));
  const fail = () => Promise.reject(new TypeError("model failed"));
  for (const order of [[abort, fail], [fail, abort]]) {
    memory.reset();
    await session.withTurn(async (turn) => {
      for (const make of order) turn.waitUntil(make());
    });
    await settle();
    assert.equal(turnSpan(memory).status.code, SpanStatusCode.ERROR);
    assert.equal(turnSpan(memory).attributes["error.type"], "TypeError");
  }
  memory.reset();
  await session.withTurn(async (turn) => {
    turn.waitUntil(abort());
    turn.waitUntil(Promise.reject(undefined));
  });
  await settle();
  assert.equal(turnSpan(memory).status.code, SpanStatusCode.UNSET, "disconnects only: no status");
});

test("a model stream that fails mid-reply ends the response as well as the turn", async (t) => {
  const { a, memory, app } = twoApps(t);
  const chunks = ["Hel"];
  const response = await streamingRoute(a.session("user-1", { sessionId: "s-1" }), app, async () => {
    await settle();
    if (chunks.length) return chunks.shift();
    throw new TypeError("model stream failed");
  });
  await assert.rejects(response.text(), TypeError);
  for (let i = 0; i < 5 && !turnSpan(memory); i++) await settle();
  const turn = turnSpan(memory);
  assert.equal(turn.status.code, SpanStatusCode.ERROR);
  assert.match(turn.attributes["gen_ai.output.messages"], /Hel/);
});

test("a write that fails doesn't count its chunk as sent", async (t) => {
  const { a, memory, app } = twoApps(t);
  let n = 0;
  const response = await streamingRoute(a.session("user-1", { sessionId: "s-1" }), app, async () => (await settle(), `chunk${n++}`));
  const reader = response.body.getReader();
  await reader.read();
  await reader.cancel();
  for (let i = 0; i < 5 && !turnSpan(memory); i++) await settle();
  const sent = turnSpan(memory).attributes["gen_ai.output.messages"];
  assert.ok(sent.includes("chunk0"));
  assert.ok(!sent.includes(`chunk${n - 1}`), "the chunk whose write failed isn't recorded");
});

test("waitUntil after the turn ended tells onError and does nothing else", async (t) => {
  const errors = [];
  const { memory } = twoApps(t);
  const client = makeClient({ onError: (failure) => errors.push(failure) });
  let kept;
  await client.session("user-1", { sessionId: "s-1" }).withTurn(async (turn) => (kept = turn));
  assert.equal(turnSpan(memory).status.code, SpanStatusCode.OK);
  assert.doesNotThrow(() => kept.waitUntil(new Promise(() => {})));
  assert.deepEqual(errors.map((f) => [f.endpoint, f.status]), [["traces", null]]);
  assert.match(errors[0].error.message, /after the turn ended/);
});

// --- record and span.end take the provider's usage object as it came ---

const usageAttrs = (span) => Object.fromEntries(Object.entries(span.attributes).filter(([key]) => key.startsWith("gen_ai.usage.")));
const U = (input, output, cacheRead, cacheWrite, reasoning) => {
  const attrs = { "gen_ai.usage.input_tokens": input, "gen_ai.usage.output_tokens": output };
  if (cacheRead !== undefined) attrs["gen_ai.usage.cache_read.input_tokens"] = cacheRead;
  if (cacheWrite !== undefined) attrs["gen_ai.usage.cache_creation.input_tokens"] = cacheWrite;
  if (reasoning !== undefined) attrs["gen_ai.usage.reasoning.output_tokens"] = reasoning;
  return attrs;
};

const USAGE_SHAPES = [
  ["the SDK's own shape, unchanged", { input: 1200, output: 80, cacheRead: 1000, cacheWrite: 0, reasoning: 30 }, U(1200, 80, 1000, 0, 30)],
  ["the SDK's own keys win over a provider's", { input: 5, output: 6, prompt_tokens: 99 }, U(5, 6)],
  ["OpenAI Chat Completions: prompt_tokens already counts the cached tokens", { prompt_tokens: 1200, completion_tokens: 80, total_tokens: 1280, prompt_tokens_details: { cached_tokens: 1000, audio_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 30 } }, U(1200, 80, 1000, undefined, 30)],
  ["OpenAI Responses: input_tokens already counts the cached tokens", { input_tokens: 1200, output_tokens: 80, total_tokens: 1280, input_tokens_details: { cached_tokens: 1000 }, output_tokens_details: { reasoning_tokens: 30 } }, U(1200, 80, 1000, undefined, 30)],
  ["Anthropic: the cache reads and writes are added to input_tokens", { input_tokens: 150, output_tokens: 80, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50, cache_creation: null, service_tier: "standard" }, U(1200, 80, 1000, 50)],
  ["Anthropic with null cache keys", { input_tokens: 150, output_tokens: 80, cache_read_input_tokens: null, cache_creation_input_tokens: null }, U(150, 80)],
  ["Vercel AI 6 and later: inputTokens is the whole input", { inputTokens: 1200, inputTokenDetails: { noCacheTokens: 150, cacheReadTokens: 1000, cacheWriteTokens: 50 }, outputTokens: 80, outputTokenDetails: { textTokens: 50, reasoningTokens: 30 }, totalTokens: 1280 }, U(1200, 80, 1000, 50, 30)],
  ["Vercel AI 5", { inputTokens: 1200, outputTokens: 80, totalTokens: 1280, cachedInputTokens: 1000, reasoningTokens: 30 }, U(1200, 80, 1000, undefined, 30)],
  ["LangChain usage_metadata: input_tokens already counts the cached tokens", { input_tokens: 1200, output_tokens: 80, total_tokens: 1280, input_token_details: { cache_read: 1000, cache_creation: 50 }, output_token_details: { reasoning: 30 } }, U(1200, 80, 1000, 50, 30)],
];

test("each usage shape maps to the GenAI usage attributes, input counting the cached tokens, on the turn and on a model call", async (t) => {
  const { a, memory } = twoApps(t);
  const session = a.session("user-1", { sessionId: "s-1" });
  for (const [label, given, expected] of USAGE_SHAPES) {
    memory.reset();
    await session.withTurn(async (turn) => {
      turn.startModelCall({ model: "m" }).end({ usage: given });
      turn.record({ usage: given });
    });
    for (const name of ["chat m", "invoke_agent"]) {
      const span = memory.getFinishedSpans().find((s) => s.name === name);
      assert.deepEqual(usageAttrs(span), expected, `${label} (${name})`);
    }
  }
});

test("usage the SDK can't read sends no counts, never throws, and tells onError each time, by its keys only", async (t) => {
  const { memory } = twoApps(t);
  const bad = [{ tokens: 3 }, "12", 7, { prompt_tokens: 1.5, completion_tokens: 2 }, { input_tokens: -1, output_tokens: 2 }, { prompt_tokens: "3" }, { cache_read_input_tokens: 4, input_tokens: "secret-value" }];
  const errors = [];
  const client = makeClient({ onError: (failure) => errors.push(failure) });
  const session = client.session("user-1", { sessionId: "s-1" });
  for (const given of bad) {
    memory.reset();
    await session.withTurn(async (turn) => {
      assert.doesNotThrow(() => turn.startModelCall().end({ usage: given }));
      assert.doesNotThrow(() => turn.record({ usage: given, cost: 0.5 }));
    });
    for (const span of memory.getFinishedSpans()) {
      assert.deepEqual(usageAttrs(span), {}, JSON.stringify(given));
      assert.equal(span.status.code, SpanStatusCode.OK);
    }
    assert.equal(turnSpan(memory).attributes["appcues.usage.cost_usd"], 0.5, "cost is sent without the usage");
  }
  // Two reports for each bad value: the model call's end and the record.
  assert.deepEqual(errors.map((f) => [f.endpoint, f.status]), Array(bad.length * 2).fill(["traces", null]));
  assert.match(errors[0].error.message, /invalid usage \(keys: tokens\)/);
  // The values are never in the message.
  assert.match(errors.at(-1).error.message, /keys: cache_read_input_tokens, input_tokens/);
  for (const { error } of errors) assert.doesNotMatch(error.message, /secret-value/);
});

test("record's parts may be promises: it returns at once and the turn records them, then ends, once they settle", async (t) => {
  const { a, memory } = twoApps(t);
  let resolveText, resolveUsage, recordedAtOnce;
  const result = await a.session("user-1", { sessionId: "s-1" }).withTurn(async (turn) => {
    const returned = turn.record({ model: "gpt-6.2", output: new Promise((r) => (resolveText = r)), usage: new Promise((r) => (resolveUsage = r)) });
    assert.equal(returned, undefined);
    recordedAtOnce = turn.otelSpan.attributes["gen_ai.request.model"];
    return "response";
  });
  assert.equal(result, "response");
  assert.equal(recordedAtOnce, undefined, "a record with a promise records nothing until it settles");
  await settle();
  assert.equal(turnSpan(memory), undefined, "the turn waits for the promises");
  resolveText("Hello");
  await settle();
  assert.equal(turnSpan(memory), undefined);
  resolveUsage({ prompt_tokens: 12, completion_tokens: 5 });
  for (let i = 0; i < 5 && !turnSpan(memory); i++) await settle();
  const turn = turnSpan(memory);
  assert.equal(turn.status.code, SpanStatusCode.OK);
  assert.match(turn.attributes["gen_ai.output.messages"], /Hello/);
  assert.equal(turn.attributes["gen_ai.request.model"], "gpt-6.2");
  assert.deepEqual(usageAttrs(turn), U(12, 5));
});

test("plain record parts are set at once, as before; the turn's usage is written when it ends", async (t) => {
  const { a, memory } = twoApps(t);
  await a.session("user-1", { sessionId: "s-1" }).withTurn(async (turn) => {
    turn.record({ output: "Hi", usage: { input: 3, output: 4 } });
    assert.match(turn.otelSpan.attributes["gen_ai.output.messages"], /Hi/);
  });
  assert.equal(turnSpan(memory).attributes["gen_ai.usage.input_tokens"], 3);
});

test("a rejected record part marks the turn ERROR and isn't rethrown, keeping the parts that resolved; the client going away ends it with no status", async (t) => {
  const { a, memory } = twoApps(t);
  const session = a.session("user-1", { sessionId: "s-1" });
  // The OpenAI SDK's abort error keeps the name `Error`; its class name tells it apart.
  class APIUserAbortError extends Error {}
  const run = async (reason) => {
    memory.reset();
    const result = await session.withTurn(async (turn) => {
      turn.record({ output: Promise.resolve("partial"), usage: Promise.reject(reason) });
      return "response";
    });
    assert.equal(result, "response");
    for (let i = 0; i < 5 && !turnSpan(memory); i++) await settle();
    return turnSpan(memory);
  };
  const failed = await run(new TypeError("stream failed"));
  assert.equal(failed.status.code, SpanStatusCode.ERROR);
  assert.equal(failed.attributes["error.type"], "TypeError");
  assert.match(failed.attributes["gen_ai.output.messages"], /partial/);
  const anthropicAbort = Object.assign(new Error("Request was aborted."), { name: "APIUserAbortError" });
  for (const reason of [new DOMException("aborted", "AbortError"), new APIUserAbortError("Request was aborted."), anthropicAbort, undefined]) {
    const gone = await run(reason);
    assert.equal(gone.status.code, SpanStatusCode.UNSET, String(reason?.constructor?.name));
    assert.equal(gone.attributes["error.type"], undefined);
  }
});

test("a record promise after the turn ended tells onError and records nothing", async (t) => {
  const errors = [];
  const { memory } = twoApps(t);
  const client = makeClient({ onError: (failure) => errors.push(failure) });
  let kept;
  await client.session("user-1", { sessionId: "s-1" }).withTurn(async (turn) => (kept = turn));
  assert.doesNotThrow(() => kept.record({ output: Promise.reject(new Error("late")) }));
  await settle();
  assert.deepEqual(errors.map((f) => [f.endpoint, f.status]), [["traces", null]]);
  assert.match(errors[0].error.message, /record\(\) was given a promise after the turn ended/);
  assert.equal(turnSpan(memory).attributes["gen_ai.output.messages"], undefined);
});

// --- flush and streamed turns, in-flight exports, hostile values, turn limit ---

test("flush waits for a streamed turn still waiting for its promises, then exports it", async (t) => {
  const { a } = twoApps(t);
  await a.session("user-1", { sessionId: "s-1" }).withTurn(async (turn) => {
    turn.record({ output: Promise.resolve("streamed reply") });
    return "response";
  });
  await a.flush();
  assert.match(exportedWith(KEY), /streamed reply/, "the turn ended and was exported within the flush");
});

test("flush neither waits for nor reports a turn still streaming; shutdown waits for it and reports it", async (t) => {
  twoApps(t);
  const errors = [];
  const client = makeClient({ onError: (failure) => errors.push(failure) });
  await client.session("user-1", { sessionId: "s-1" }).withTurn(async (turn) => turn.waitUntil(new Promise(() => {})));
  // A minute's budget: waiting on the open turn would time the test out.
  await client.flush({ timeoutMs: 60_000 });
  assert.deepEqual(errors, []);
  await client.shutdown({ timeoutMs: 30 });
  assert.equal(errors.length, 1);
  assert.match(errors[0].error.message, /shutdown timed out after 30 ms with 1 turn\(s\) still waiting/);
});

// The test's own timeout is far below the SDK's minute budget: waiting on the open turn fails it.
test("a turn from startTurn: flush neither waits for nor exports it while open, exports it once ended; shutdown neither waits for nor sends one never ended", { timeout: 10_000 }, async (t) => {
  const { a: client } = twoApps(t);
  const session = client.session("user-1", { sessionId: "s-1" });
  const turn = session.startTurn({ input: "queued job" });
  // A minute's budget: waiting on the open turn would time the test out.
  await client.flush({ timeoutMs: 60_000 });
  assert.doesNotMatch(exportedWith(KEY), /queued job/);
  turn.end({ output: "job done" });
  await client.flush();
  assert.match(exportedWith(KEY), /job done/);

  received.length = 0;
  session.startTurn({ input: "second job" });
  // A minute's budget: waiting on the open turn would time the test out.
  await client.shutdown({ timeoutMs: 60_000 });
  assert.doesNotMatch(exportedWith(KEY), /second job/, "a turn never ended is never sent");
});

test("shutdown waits for a withTurn function still running, so its turn ends and is exported within the budget", { timeout: 10_000 }, async (t) => {
  const errors = [];
  const { a: client } = twoApps(t, {}, { onError: (failure) => errors.push(failure) });
  let answer;
  const reply = client.session("user-1", { sessionId: "s-1" }).withTurn({ input: "slow model" }, async (turn) => {
    turn.record({ output: await new Promise((resolve) => (answer = resolve)) });
  });
  await settle();
  let done = false;
  const shutdown = client.shutdown({ timeoutMs: 60_000 }).then(() => (done = true));
  await settle();
  assert.equal(done, false, "shutdown waits for the running function");
  answer("model answered");
  await reply;
  await shutdown;
  assert.match(exportedWith(KEY), /model answered/);
  assert.deepEqual(errors, []);
});

test("shutdown exports a turn the app ends while shutdown is waiting, after that turn's work settles", { timeout: 10_000 }, async (t) => {
  const errors = [];
  const { a: client } = twoApps(t, {}, { onError: (failure) => errors.push(failure) });
  const session = client.session("user-1", { sessionId: "s-late" });
  const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  // A turn still streaming when shutdown starts, so shutdown waits for it.
  const first = session.startTurn({ input: "Hi" });
  first.waitUntil(later(60));
  first.end({ output: "first answer" });
  const second = session.startTurn({ input: "Hi again" });
  const shutdown = client.shutdown({ timeoutMs: 5000 });
  // While shutdown waits, the app ends its other turn, whose work settles after the first's.
  await later(20);
  second.waitUntil(later(100));
  second.end({ output: "second answer" });
  await shutdown;
  const sent = exportedWith(KEY);
  assert.ok(sent.includes("first answer"));
  assert.ok(sent.includes("second answer"), "the turn ended during shutdown was exported");
  assert.deepEqual(errors, []);
});

test("shutdown waits for a write made inside a withTurn function that was still running when shutdown started", { timeout: 10_000 }, async (t) => {
  const writes = [];
  let releaseWrite;
  const held = new Promise((resolve) => (releaseWrite = resolve));
  const fetchHeld = async (url, init) => {
    if (!String(url).includes("/v1/agent/")) return fetch(url, init);
    writes.push(new URL(String(url)).pathname);
    await held;
    return new Response("{}");
  };
  const errors = [];
  const { a: client } = twoApps(t, {}, { fetch: fetchHeld, onError: (failure) => errors.push(failure) });
  const session = client.session("user-1", { sessionId: "s-1" });
  let open;
  const gate = new Promise((resolve) => (open = resolve));
  const reply = session.withTurn(async () => {
    await gate;
    session.track("late");
  });
  await settle();
  let done = false;
  const shutdown = client.shutdown({ timeoutMs: 60_000 }).then(() => (done = true));
  await settle();
  open();
  await reply;
  for (let i = 0; i < 10; i++) await settle();
  assert.deepEqual(writes, ["/v1/agent/track"], "the late track was sent");
  assert.equal(done, false, "shutdown waits for it");
  releaseWrite();
  await shutdown;
  assert.deepEqual(errors, []);
});

test("shutdown waits for a write made by turn.waitUntil() work that settles after shutdown started", { timeout: 10_000 }, async (t) => {
  const writes = [];
  let releaseWrite;
  const held = new Promise((resolve) => (releaseWrite = resolve));
  const fetchHeld = async (url, init) => {
    if (!String(url).includes("/v1/agent/")) return fetch(url, init);
    writes.push(new URL(String(url)).pathname);
    await held;
    return new Response("{}");
  };
  const errors = [];
  const { a: client } = twoApps(t, {}, { fetch: fetchHeld, onError: (failure) => errors.push(failure) });
  const session = client.session("user-1", { sessionId: "s-1" });
  let open;
  const gate = new Promise((resolve) => (open = resolve));
  // The function returns at once; the deferred work writes later, as a stream's end would.
  await session.withTurn(async (turn) => {
    turn.waitUntil((async () => {
      await gate;
      session.track("late");
    })());
  });
  let done = false;
  const shutdown = client.shutdown({ timeoutMs: 60_000 }).then(() => (done = true));
  await settle();
  open();
  for (let i = 0; i < 10; i++) await settle();
  assert.deepEqual(writes, ["/v1/agent/track"], "the late track was sent");
  assert.equal(done, false, "shutdown waits for it");
  releaseWrite();
  await shutdown;
  assert.deepEqual(errors, []);
});

test("a write made by turn.waitUntil() work and still unsent at shutdown's deadline is reported", { timeout: 10_000 }, async (t) => {
  const never = async (url, init) => {
    if (!String(url).includes("/v1/agent/")) return fetch(url, init);
    return new Promise(() => {});
  };
  const errors = [];
  const { a: client } = twoApps(t, {}, { fetch: never, onError: (failure) => errors.push(failure) });
  const session = client.session("user-1", { sessionId: "s-1" });
  let open;
  const gate = new Promise((resolve) => (open = resolve));
  await session.withTurn(async (turn) => {
    turn.waitUntil((async () => {
      await gate;
      session.track("late");
    })());
  });
  const shutdown = client.shutdown({ timeoutMs: 200 });
  await settle();
  open();
  await shutdown;
  // The deadline is spent, so the span exports that follow time out too.
  assert.deepEqual(errors.filter(({ endpoint }) => endpoint === "track").map(({ error }) => error.message), ["shutdown timed out after 200 ms with 1 track write(s) unsent"]);
});

test("context() with no trace id in the answer gives the trace of the traceparent passed, else the active span's", async (t) => {
  const { app } = twoApps(t);
  const answer = async () => new Response(JSON.stringify({ items: [], state: "s2" }), { status: 200, headers: { "content-type": "application/json" } });
  const session = makeClient({ fetch: answer }).session("user-1", { sessionId: "s-1" });
  const detached = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
  await app.startActiveSpan("request", async (span) => {
    assert.equal((await session.context({ traceparent: detached })).traceId, "0af7651916cd43dd8448eb211c80319c");
    assert.equal((await session.context()).traceId, span.spanContext().traceId);
    assert.equal((await session.context({ traceparent: "not a traceparent" })).traceId, span.spanContext().traceId);
    span.end();
  });
  const failing = makeClient({ fetch: async () => new Response("", { status: 503 }), onError: () => {} }).session("user-1", { sessionId: "s-1" });
  assert.equal((await failing.context({ traceparent: detached })).traceId, "0af7651916cd43dd8448eb211c80319c", "on a failure too");
});

test("shutdown doesn't let a stuck withTurn function hold back what is ready: it exports first, then reports the function", async (t) => {
  const errors = [];
  const { a: client, app } = twoApps(t, {}, { onError: (failure) => errors.push(failure) });
  app.startSpan("ready.before").end();
  void client.session("user-1", { sessionId: "s-1" }).withTurn(() => new Promise(() => {}));
  await settle();
  await client.shutdown({ timeoutMs: 50 });
  assert.match(exportedWith(KEY), /ready\.before/);
  // The function used the rest of the budget, so the processor's shutdown is reported too.
  assert.equal(errors[0].error.message, "shutdown timed out after 50 ms with 1 withTurn function(s) still running");
});

test("work given to a turn as it closes is either waited for or refused and reported, never left unawaited", async (t) => {
  // Each pass gives the turn new work a different number of microtasks after its last work settles,
  // across the gap between the drain and the span's end.
  const { memory } = twoApps(t);
  for (let delay = 0; delay < 12; delay++) {
    const errors = [];
    memory.reset();
    const client = makeClient({ onError: (failure) => errors.push(failure) });
    const turn = client.session("user-1", { sessionId: "s-1" }).startTurn();
    let finishLate;
    const late = new Promise((resolve) => (finishLate = resolve));
    const first = Promise.resolve();
    let chain = first;
    for (let i = 0; i < delay; i++) chain = chain.then(() => {});
    void chain.then(() => turn.waitUntil(late));
    turn.waitUntil(first);
    turn.end();
    for (let i = 0; i < 30; i++) await settle();
    const refused = errors.some((f) => /waitUntil\(\) was called after the turn ended/.test(f.error.message));
    const endedEarly = memory.getFinishedSpans().length === 1;
    assert.ok(refused || !endedEarly, `delay ${delay}: the work was neither waited for nor reported`);
    finishLate();
    for (let i = 0; i < 5; i++) await settle();
    assert.equal(memory.getFinishedSpans().length, 1, `delay ${delay}: the turn ends`);
  }
});

test("a request's flush exports its own turn while another request's turn streams; a later flush exports that one", async (t) => {
  const { a } = twoApps(t);
  const session = a.session("user-1", { sessionId: "s-1" });
  // Request B: a streamed reply still coming.
  let finishB;
  await session.withTurn({ input: "B asks" }, async (turn) => {
    turn.record({ output: new Promise((resolve) => (finishB = resolve)) });
  });
  // Request A: a plain turn, then the flush before it returns.
  await session.withTurn({ input: "A asks" }, async (turn) => turn.record({ output: "A reply" }));
  await a.flush({ timeoutMs: 60_000 });
  assert.match(exportedWith(KEY), /A reply/);
  assert.doesNotMatch(exportedWith(KEY), /B asks/);
  finishB("B reply");
  await a.flush();
  assert.match(exportedWith(KEY), /B reply/);
});

test("flush waits for an export the processor already started (a full batch of 128)", async () => {
  let finished = 0;
  const fetch = async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
    finished++;
    return new Response(null, { status: 200 });
  };
  const client = makeClient({ fetch });
  const provider = new BasicTracerProvider({ spanProcessors: [spanProcessor(client)] });
  const tracer = provider.getTracer("the-app");
  for (let i = 0; i < 128; i++) tracer.startSpan(`work.${i}`, {}, APP).end(); // the 128th starts the export
  await client.flush();
  assert.equal(finished, 1, "flush returned only after the in-flight export was answered");
});

test("flush still waits for an export in flight when a later export fails", async () => {
  let calls = 0;
  let finished = 0;
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const fetch = async () => {
    if (++calls > 1) return new Response(null, { status: 400 });
    await held;
    finished++;
    return new Response(null, { status: 200 });
  };
  const client = makeClient({ fetch, onError: () => {} });
  const provider = new BasicTracerProvider({ spanProcessors: [spanProcessor(client)] });
  const tracer = provider.getTracer("the-app");
  for (let i = 0; i < 128; i++) tracer.startSpan(`work.${i}`, {}, APP).end(); // the 128th starts the export
  tracer.startSpan("work.last", {}, APP).end(); // flushed now, and refused
  let flushed = false;
  const flushing = client.flush().then(() => (flushed = true));
  for (let i = 0; i < 50 && calls < 2; i++) await settle();
  for (let i = 0; i < 5; i++) await settle();
  assert.equal(calls, 2, "the second export was refused");
  assert.equal(flushed, false, "flush still waits for the first, held export");
  release();
  await flushing;
  assert.equal(finished, 1, "flush returned only after the in-flight export was answered");
});

test("another processor that throws in onEnd doesn't reach the app, with or without waited work", async (t) => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  const client = makeClient();
  const thrower = { onStart() {}, onEnd() { throw new Error("boom"); }, forceFlush: async () => {}, shutdown: async () => {} };
  assert.equal(trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [spanProcessor(client), thrower] })), true);
  context.setGlobalContextManager(asyncContextManager().enable());
  t.after(() => {
    trace.disable();
    context.disable();
  });
  const session = client.session("user-1", { sessionId: "s-1" });
  assert.equal(await session.withTurn(async (turn) => (turn.waitUntil(Promise.resolve()), "a")), "a");
  assert.equal(await session.withTurn(async () => "b"), "b");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(unhandled, []);
});

test("values the SDK can't read are left out and told each time, by kind (a value, metadata, the tools list); the turn still runs and ends", async (t) => {
  const { memory } = twoApps(t);
  const errors = [];
  const client = makeClient({ onError: (failure) => errors.push(failure) });
  const session = client.session("user-1", { sessionId: "s-1" });
  const hostile = JSON.parse('{"toString":1}');
  let deep = [];
  for (let i = 0; i < 20000; i++) deep = [deep];
  let ran = false;
  await session.withTurn({ input: hostile, metadata: { bad: hostile, good: "yes" } }, async (turn) => {
    ran = true;
    assert.doesNotThrow(() => turn.record({ output: hostile, model: hostile }));
    assert.doesNotThrow(() => turn.startToolCall("t", { arguments: deep }).end({ result: deep }));
    assert.doesNotThrow(() => turn.startModelCall({ input: Object.create(null, { toJSON: { value: () => { throw new Error("no"); } } }) }).end());
  });
  assert.equal(ran, true);
  const turn = turnSpan(memory);
  assert.equal(turn.status.code, SpanStatusCode.OK);
  assert.equal(turn.attributes["gen_ai.input.messages"], undefined);
  assert.equal(turn.attributes["metadata.good"], "yes");
  assert.equal(memory.getFinishedSpans().find((s) => s.name === "execute_tool t").attributes["gen_ai.tool.call.arguments"], undefined);
  assert.ok(errors.length > 1, "each unreadable value is told");
  for (const { endpoint, status, error } of errors) {
    assert.deepEqual([endpoint, status], ["traces", null]);
    assert.equal(error.message, "a value given to the SDK couldn't be read (its toString or toJSON threw, or it nests too deep), so it was left out of the span");
  }
  const first = errors.length;

  // Metadata and the tools list are told apart, and each time they come.
  const brokenTools = new Proxy([], { get: (target, key) => (key === "filter" ? () => { throw new Error("no"); } : Reflect.get(target, key)) });
  const perTurn = [];
  for (let i = 0; i < 2; i++) {
    const before = errors.length;
    await session.withTurn({ metadata: { nested: deep } }, async (turn) => {
      turn.record({ tools: brokenTools, output: hostile, metadata: { again: deep } });
      turn.startModelCall({ metadata: { deeper: deep } }).end();
    });
    perTurn.push(errors.slice(before).map((f) => f.error.message.split(" given")[0]));
  }
  assert.deepEqual(perTurn[0], perTurn[1], "the second turn is told the same again");
  assert.deepEqual([...new Set(perTurn[0])].sort(), ["a value", "metadata", "the tools list"]);
  assert.equal(errors.length, first + 2 * perTurn[0].length);
});

test("a disconnect is recognized in a minified bundle by its message; an error merely caused by an abort is a failure", async (t) => {
  const { a, memory } = twoApps(t);
  const session = a.session("user-1", { sessionId: "s-1" });
  // What esbuild --minify leaves of OpenAI's class: a one-letter name and the message.
  class e extends Error {}
  // An app's own error wrapping an abort, such as an upstream timeout, is a failure it should see.
  const cases = [[new e("Request was aborted."), SpanStatusCode.UNSET], [new Error("upstream timed out", { cause: new DOMException("aborted", "AbortError") }), SpanStatusCode.ERROR]];
  for (const [reason, code] of cases) {
    memory.reset();
    await session.withTurn(async (turn) => turn.waitUntil(Promise.reject(reason)));
    for (let i = 0; i < 5 && !turnSpan(memory); i++) await settle();
    assert.equal(turnSpan(memory).status.code, code, reason.message);
  }
});

test("a turn waits at most 10 minutes for its promises, then ends with what it has, no status, and tells onError", async (t) => {
  const { memory } = twoApps(t);
  const errors = [];
  const client = makeClient({ onError: (failure) => errors.push(failure) });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let late;
  await client.session("user-1", { sessionId: "s-1" }).withTurn(async (turn) => {
    turn.record({ output: "so far" });
    turn.record({ usage: new Promise((resolve) => (late = resolve)) });
    turn.waitUntil(new Promise(() => {}));
  });
  t.mock.timers.tick(10 * 60 * 1000 - 1);
  await settle();
  assert.equal(turnSpan(memory), undefined, "still open just before the limit");
  t.mock.timers.tick(1);
  for (let i = 0; i < 5 && !turnSpan(memory); i++) await settle();
  const turn = turnSpan(memory);
  assert.equal(turn.status.code, SpanStatusCode.UNSET);
  assert.match(turn.attributes["gen_ai.output.messages"], /so far/);
  assert.equal(errors.length, 1);
  assert.match(errors[0].error.message, /waited 10 minutes/);
  late({ input: 1, output: 1 });
  await settle();
  assert.equal(turn.attributes["gen_ai.usage.input_tokens"], undefined, "a part that settles after the end isn't recorded");
});

test("turn.end() never throws: options that can't be read still end the turn, and onError hears of them", async (t) => {
  const { memory } = twoApps(t);
  const errors = [];
  const client = makeClient({ onError: (failure) => errors.push(failure) });
  const session = client.session("user-1", { sessionId: "s-1" });
  const turn = session.startTurn({ input: "Hi" });
  assert.doesNotThrow(() => turn.end({ get output() { throw new Error("boom"); } }));
  const other = session.startTurn({ input: "Hi again" });
  assert.doesNotThrow(() => other.end({ output: { get then() { throw new Error("boom"); } } }));
  for (let i = 0; i < 5 && memory.getFinishedSpans().length < 2; i++) await settle();
  assert.equal(memory.getFinishedSpans().length, 2, "both turns ended");
  assert.ok(errors.length >= 1);
});

test("a turn from startTurn waits for its promises once ended, as withTurn's does", async (t) => {
  const { memory } = twoApps(t);
  const errors = [];
  const client = makeClient({ onError: (failure) => errors.push(failure) });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let finish;
  const ended = client.session("user-1", { sessionId: "s-1" }).startTurn();
  t.mock.timers.tick(9 * 60 * 1000);
  ended.waitUntil(new Promise((resolve) => (finish = resolve)));
  ended.end({ output: "streaming" });
  t.mock.timers.tick(2 * 60 * 1000);
  await settle();
  assert.equal(turnSpan(memory), undefined, "still waiting for its promise");
  finish();
  for (let i = 0; i < 5 && !turnSpan(memory); i++) await settle();
  assert.equal(turnSpan(memory).status.code, SpanStatusCode.OK);
  assert.deepEqual(errors, []);
});

test("a later record() wins over an earlier one whose promise settles after it", async (t) => {
  const { a, memory } = twoApps(t);
  let resolve;
  await a.session("user-1", { sessionId: "s-1" }).withTurn(async (turn) => {
    turn.record({ output: new Promise((r) => (resolve = r)), model: "m1" });
    turn.record({ output: "partial, given later" });
  });
  resolve("from the promise");
  for (let i = 0; i < 5 && !turnSpan(memory); i++) await settle();
  const turn = turnSpan(memory);
  assert.match(turn.attributes["gen_ai.output.messages"], /partial, given later/);
  assert.equal(turn.attributes["gen_ai.request.model"], "m1", "the earlier call's other parts still apply");
});

test("a later record() usage replaces the whole snapshot: no count of the earlier one is left, and an unreadable one sends none", async (t) => {
  const { a, memory } = twoApps(t);
  const session = a.session("user-1", { sessionId: "s-1" });
  await session.withTurn(async (turn) => {
    turn.record({ usage: { input: 10, output: 4, cacheRead: 8 }, cost: 0.5 });
    turn.record({ usage: { prompt_tokens: 3, completion_tokens: 1 } });
  });
  assert.deepEqual(usageAttrs(turnSpan(memory)), { "gen_ai.usage.input_tokens": 3, "gen_ai.usage.output_tokens": 1 });
  assert.equal(turnSpan(memory).attributes["appcues.usage.cost_usd"], 0.5, "cost is its own part");
  memory.reset();
  await session.withTurn(async (turn) => {
    turn.record({ usage: { input: 10, output: 4 } });
    turn.record({ usage: { tokens: 3 } });
  });
  assert.deepEqual(usageAttrs(turnSpan(memory)), {});
});

test("at the 10-minute limit, the parts of a record() call that resolved are kept", async (t) => {
  const { memory } = twoApps(t);
  const client = makeClient({ onError: () => {} });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await client.session("user-1", { sessionId: "s-1" }).withTurn(async (turn) => {
    turn.record({ output: Promise.resolve("sent"), usage: new Promise(() => {}) });
  });
  await settle();
  t.mock.timers.tick(10 * 60 * 1000);
  for (let i = 0; i < 5 && !turnSpan(memory); i++) await settle();
  assert.match(turnSpan(memory).attributes["gen_ai.output.messages"], /sent/);
  assert.deepEqual(usageAttrs(turnSpan(memory)), {});
});

test("the SDK's own usage shape is validated: non-whole counts, or a whole response object, send nothing and are told", async (t) => {
  const { memory } = twoApps(t);
  const errors = [];
  const client = makeClient({ onError: (failure) => errors.push(failure) });
  const response = { id: "resp_1", output: [{ type: "message" }], usage: { input_tokens: 5, output_tokens: 2 } };
  for (const usage of [{ input: "3", output: 2 }, { input: 1.5 }, response]) {
    memory.reset();
    await client.session("user-1", { sessionId: "s-1" }).withTurn(async (turn) => turn.record({ usage }));
    assert.deepEqual(usageAttrs(turnSpan(memory)), {}, JSON.stringify(usage));
  }
  assert.equal(errors.length, 3);
  assert.match(errors[0].error.message, /invalid usage \(keys: input, output\)/);
});

test("after client.shutdown(), startTracing and spanProcessor do nothing and say so", async () => {
  const errors = [];
  const client = makeClient({ onError: (failure) => errors.push(failure) });
  await client.shutdown();
  assert.equal(startTracing(client), false);
  const processor = spanProcessor(client);
  processor.onStart({}, ROOT_CONTEXT);
  assert.deepEqual(errors.map((f) => f.endpoint), ["traces", "traces"]);
  for (const failure of errors) assert.match(failure.error.message, /after client\.shutdown\(\)/);
});

test("a fetch that doesn't return a promise is a programming error: no retries, reported once", async () => {
  const reports = [];
  let calls = 0;
  const transport = fetchTransport("http://127.0.0.1:9/v1/traces", KEY, (f) => reports.push(f), () => (calls++, "not a promise"));
  const result = await transport.send(new Uint8Array([1, 2, 3]), 10_000);
  assert.equal(result.status, "failure");
  assert.equal(calls, 1);
  assert.equal(reports.length, 1);
});

test("no export loop: the SDK's export, context and write requests make no spans for an instrumented fetch, so a processor sending every span has nothing more to send", async (t) => {
  received.length = 0;
  const memory = new InMemorySpanExporter();
  const client = makeClient({ onError: () => {} });
  const provider = new BasicTracerProvider({ spanProcessors: [spanProcessor(client), new SimpleSpanProcessor(memory)] });
  assert.equal(trace.setGlobalTracerProvider(provider), true);
  context.setGlobalContextManager(asyncContextManager().enable());
  const instrumentation = new UndiciInstrumentation();
  instrumentation.setTracerProvider(provider);
  t.after(() => {
    instrumentation.disable();
    trace.disable();
    context.disable();
  });
  const session = client.session("user-1", { sessionId: "s-1" });
  await (await fetch(`${appEndpoint}/the-app/own`)).text();
  await session.context();
  client.identify("user-1", { plan: "pro" });
  session.track("asked");
  await client.flush();
  const exports = () => received.filter((request) => request.path === "/v1/traces").length;
  assert.equal(exports(), 1, "the app's own request span was exported");
  assert.match(received.find((request) => request.path === "/v1/traces").body, /the-app\/own/);
  for (let i = 0; i < 3; i++) await client.flush();
  await settle();
  assert.equal(exports(), 1, "the export made no span to export");
  const urls = memory.getFinishedSpans().map((span) => span.attributes["url.full"]).filter(Boolean);
  assert.deepEqual(urls, [`${appEndpoint}/the-app/own`], "only the app's own request is traced");
});

test("no export loop without a context manager either: the processor drops spans for requests to its own host, so the export's span is never exported", async (t) => {
  received.length = 0;
  const memory = new InMemorySpanExporter();
  const client = makeClient({ onError: () => {} });
  const provider = new BasicTracerProvider({ spanProcessors: [spanProcessor(client), new SimpleSpanProcessor(memory)] });
  assert.equal(trace.setGlobalTracerProvider(provider), true);
  // No context manager: suppression can't reach the instrumentation.
  const instrumentation = new UndiciInstrumentation();
  instrumentation.setTracerProvider(provider);
  t.after(() => {
    instrumentation.disable();
    trace.disable();
  });
  const session = client.session("user-1", { sessionId: "s-1" });
  await (await fetch(`${appEndpoint}/the-app/own`)).text();
  await session.context();
  session.track("asked");
  await client.flush();
  for (let i = 0; i < 3; i++) await client.flush();
  await settle();
  const exports = received.filter((request) => request.path === "/v1/traces");
  assert.equal(exports.length, 1, "only the first export, with the app's request");
  assert.match(exports[0].body, /the-app\/own/);
  assert.doesNotMatch(exports[0].body, /v1\/agent|v1\/traces/, "no span for the SDK's own requests");
  const urls = memory.getFinishedSpans().map((span) => span.attributes["url.full"]).filter(Boolean);
  assert.ok(urls.some((url) => url.endsWith("/v1/traces")), "without a context manager the instrumentation does trace the export");
});

test("the processor recognizes its own host however the URL is written: scheme and host case, and an explicit port, make no difference", async () => {
  received.length = 0;
  const client = makeClient();
  const provider = new BasicTracerProvider({ spanProcessors: [spanProcessor(client)] });
  const tracer = provider.getTracer("the-app");
  const port = new URL(endpoint).port;
  tracer.startSpan("own.case", { attributes: { "url.full": `HTTP://127.0.0.1:${port}/v1/traces` } }).end();
  tracer.startSpan("own.semconv.old", { attributes: { "http.url": `http://127.0.0.1:${port}/v1/agent/track` } }).end();
  tracer.startSpan("app.request", { attributes: { "url.full": `${appEndpoint}/the-app/own` } }).end();
  tracer.startSpan("unparsable", { attributes: { "url.full": "not a url" } }).end();
  await client.flush();
  const sent = received.map((request) => request.body).join("");
  assert.ok(!sent.includes("own.case") && !sent.includes("own.semconv.old"), "the client's own requests are dropped");
  assert.ok(sent.includes("app.request") && sent.includes("unparsable"), "everything else is sent");

  // An explicit default port and an upper-case host match a client endpoint written without them.
  const bodies = [];
  const https = makeClient({ endpoint: "https://Otlp.Example.test", fetch: async (url, init) => (bodies.push(gunzipSync(Buffer.from(init.body)).toString("latin1")), new Response("")) });
  const other = new BasicTracerProvider({ spanProcessors: [spanProcessor(https)] }).getTracer("the-app");
  other.startSpan("own.port", { attributes: { "url.full": "https://otlp.example.TEST:443/v1/traces" } }).end();
  other.startSpan("app.port", { attributes: { "url.full": "https://otlp.example.test:8443/v1/traces" } }).end();
  await https.flush();
  const sentHttps = bodies.join("");
  assert.ok(!sentHttps.includes("own.port"));
  assert.ok(sentHttps.includes("app.port"), "another port is another origin");
});

test("the processor drops only its own endpoint's requests: other routes on the same origin are sent", async () => {
  const bodies = [];
  const urls = [];
  const capture = async (url, init) => (urls.push(String(url)), bodies.push(gunzipSync(Buffer.from(init.body)).toString("latin1")), new Response(""));
  for (const endpoint of ["http://127.0.0.1:1234/appcues", "http://127.0.0.1:1234/appcues/", "http://127.0.0.1:1234/appcues//"]) {
    bodies.length = 0;
    urls.length = 0;
    const client = makeClient({ endpoint, fetch: capture });
    const tracer = new BasicTracerProvider({ spanProcessors: [spanProcessor(client)] }).getTracer("the-app");
    tracer.startSpan("own.traces", { attributes: { "url.full": "http://127.0.0.1:1234/appcues/v1/traces" } }).end();
    tracer.startSpan("own.track", { attributes: { "url.full": "http://127.0.0.1:1234/appcues/v1/agent/track?x=1" } }).end();
    tracer.startSpan("own.base", { attributes: { "url.full": "http://127.0.0.1:1234/appcues" } }).end();
    tracer.startSpan("other.openai", { attributes: { "url.full": "http://127.0.0.1:1234/openai/v1/chat/completions" } }).end();
    tracer.startSpan("other.anthropic", { attributes: { "url.full": "http://127.0.0.1:1234/anthropic/v1/messages" } }).end();
    tracer.startSpan("other.prefix", { attributes: { "url.full": "http://127.0.0.1:1234/appcues-admin/v1/traces" } }).end();
    tracer.startSpan("other.root", { attributes: { "url.full": "http://127.0.0.1:1234/" } }).end();
    tracer.startSpan("other.samelength", { attributes: { "url.full": "http://127.0.0.1:1234/appcuez/v1/traces" } }).end();
    await client.flush();
    const sent = bodies.join("");
    // The export goes to the path the drop rule matches, however many trailing slashes the endpoint has.
    assert.deepEqual(urls, ["http://127.0.0.1:1234/appcues/v1/traces"], endpoint);
    for (const name of ["own.traces", "own.track"]) assert.ok(!sent.includes(name), `${endpoint}: ${name} dropped`);
    for (const name of ["own.base", "other.openai", "other.anthropic", "other.prefix", "other.root", "other.samelength"]) assert.ok(sent.includes(name), `${endpoint}: ${name} sent`);
  }
});

test("with an endpoint at an origin's root, only the SDK's own paths are dropped; every other route there is sent", async () => {
  const bodies = [];
  const capture = async (url, init) => (bodies.push(gunzipSync(Buffer.from(init.body)).toString("latin1")), new Response(""));
  for (const endpoint of ["https://proxy.example.test", "https://proxy.example.test/"]) {
    bodies.length = 0;
    const client = makeClient({ endpoint, fetch: capture });
    const tracer = new BasicTracerProvider({ spanProcessors: [spanProcessor(client)] }).getTracer("the-app");
    const own = ["/v1/traces", "/v1/agent/context", "/v1/agent/tools/appcues_agent_context", "/v1/agent/identify", "/v1/agent/group", "/v1/agent/track", "/v1/agent/score"];
    own.forEach((path, i) => tracer.startSpan(`own.${i}`, { attributes: { "url.full": `https://proxy.example.test${path}` } }).end());
    const others = ["/openai/v1/chat/completions", "/v1/agent/other", "/v1/traces/extra", "/", "/v1/agent"];
    others.forEach((path, i) => tracer.startSpan(`other.${i}`, { attributes: { "url.full": `https://proxy.example.test${path}` } }).end());
    await client.flush();
    const sent = bodies.join("");
    own.forEach((path, i) => assert.ok(!sent.includes(`own.${i}`), `${endpoint}: ${path} dropped`));
    others.forEach((path, i) => assert.ok(sent.includes(`other.${i}`), `${endpoint}: ${path} sent`));
  }
});

test("no export loop between two clients on different endpoints without a context manager: neither exports the other's export spans", async (t) => {
  received.length = 0;
  const a = makeClient({ onError: () => {} });
  const b = makeClient({ appKey: KEY_B, endpoint: `${endpoint}/b`, onError: () => {} });
  const provider = new BasicTracerProvider({ spanProcessors: [spanProcessor(a), spanProcessor(b)] });
  assert.equal(trace.setGlobalTracerProvider(provider), true);
  // No context manager: suppression can't reach the instrumentation.
  const instrumentation = new UndiciInstrumentation();
  instrumentation.setTracerProvider(provider);
  t.after(() => {
    instrumentation.disable();
    trace.disable();
  });
  await (await fetch(`${appEndpoint}/the-app/own`)).text();
  for (let i = 0; i < 4; i++) {
    await a.flush();
    await b.flush();
  }
  await settle();
  const exportsTo = (path) => received.filter((request) => request.path === path);
  assert.equal(exportsTo("/v1/traces").length, 1, "a exported once: the app's request");
  assert.equal(exportsTo("/b/v1/traces").length, 1, "b exported once: the app's request");
  for (const request of [...exportsTo("/v1/traces"), ...exportsTo("/b/v1/traces")]) {
    assert.match(request.body, /the-app\/own/);
    assert.doesNotMatch(request.body, /v1\/traces/, "no export span of either client");
  }
});

test("the SDK's own requests run with tracing suppressed: an instrumented fetch records no span for them, and still records the app's", async (t) => {
  const memory = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(memory)] });
  assert.equal(trace.setGlobalTracerProvider(provider), true);
  context.setGlobalContextManager(asyncContextManager().enable());
  // Enabled at construction: enable() after `enabled: false` doesn't subscribe it.
  const instrumentation = new UndiciInstrumentation();
  instrumentation.setTracerProvider(provider);
  t.after(() => {
    instrumentation.disable();
    trace.disable();
    context.disable();
  });
  const client = makeClient({ onError: () => {} });
  const session = client.session("user-1", { sessionId: "s-1" });
  let traceId;
  await session.withTurn(async (turn) => {
    traceId = turn.traceId;
    await session.context();
    await session.handleToolCall({ action: "load", id: "x" });
    session.track("asked");
    await client.flush();
    await (await fetch(`${endpoint}/the-app/own`)).text();
  });
  await settle();
  const urls = memory.getFinishedSpans().map((span) => span.attributes["url.full"]).filter(Boolean);
  assert.deepEqual(urls, [`${endpoint}/the-app/own`], "only the app's own request is traced");
  const sent = received.filter((request) => request.path === "/v1/agent/context").at(-1);
  assert.match(sent.body, new RegExp(traceId), "the turn's traceparent still goes out");
});

test("a turn from startTurn never ended doesn't keep the process alive, with or without startTracing", () => {
  const dist = new URL("../dist/index.js", import.meta.url).href;
  const tracingEntry = new URL("../dist/tracing.js", import.meta.url).href;
  for (const traced of [false, true]) {
    const script = `
      const { init } = await import(${JSON.stringify(dist)});
      const { startTracing } = await import(${JSON.stringify(tracingEntry)});
      const client = init({ appKey: "agent-app-1:test-secret", endpoint: "http://127.0.0.1:9", onError: () => {}, fetch: async () => new Response("{}") });
      if (${traced}) startTracing(client);
      const turn = client.session("user-1", { sessionId: "s-1" }).startTurn({ input: "forgotten" });
      turn.waitUntil(new Promise(() => {}));
    `;
    const started = Date.now();
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { timeout: 20_000, encoding: "utf8" });
    assert.equal(result.signal, null, `traced=${traced}: still running after 20 s`);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(Date.now() - started < 10_000, `traced=${traced}: exited at once`);
  }
});

test("shutdown's deadline ends the writes and exports still in flight, so the process exits", async () => {
  const { createServer } = await import("node:http");
  const { spawn } = await import("node:child_process");
  const seen = [];
  // Takes each request and never answers.
  const server = createServer((req) => seen.push(req.url));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const script = `
    import { init } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
    import { startTracing } from ${JSON.stringify(new URL("../dist/tracing.js", import.meta.url).href)};
    const client = init({ appKey: "agent-app-1:test-secret", endpoint: "http://127.0.0.1:${port}", onError: () => {} });
    startTracing(client);
    const session = client.session("user-1", { sessionId: "s-1" });
    await session.withTurn(async () => "answer");
    // A short flush starts the export, which then hangs (a flush waits for writes first, so the
    // write comes after).
    await client.flush({ timeoutMs: 200 });
    session.track("Viewed");
    await new Promise((resolve) => setTimeout(resolve, 100));
    // A string, not a number: under FORCE_COLOR (node --test in a terminal) console.log colours numbers.
    console.log(String(Date.now()));
    await client.shutdown({ timeoutMs: 500 });
  `;
  try {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    const killer = setTimeout(() => child.kill(), 20_000);
    const code = await new Promise((resolve) => child.on("exit", resolve));
    const exited = Date.now();
    clearTimeout(killer);
    assert.equal(code, 0, err);
    assert.ok(seen.includes("/v1/agent/track") && seen.includes("/v1/traces"), JSON.stringify(seen));
    const elapsed = exited - Number(out.trim());
    assert.ok(elapsed < 500 + 1500, `exited ${elapsed} ms after shutdown began`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("shouldExportSpan must be a function", () => {
  const client = makeClient();
  for (const value of [true, "all", {}]) {
    assert.throws(() => sdkSpanProcessor(client, { shouldExportSpan: value }), { name: "TypeError", message: "spanProcessor(): shouldExportSpan must be a function" });
    assert.throws(() => sdkStartTracing(client, { shouldExportSpan: value }), TypeError);
  }
});
