// Unit tests, by rule id. The conformance cases cover the request and span
// shapes; these cover the rest.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node";
import * as sdk from "../dist/index.js";

const { init, tool } = sdk;
const KEY = "agent-app-1:test-secret";
const SID = "3f2a6c1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UNAVAILABLE = { text: "Appcues context is unavailable right now. Continue without it.", isError: true };
const fixture = (name) => JSON.parse(readFileSync(new URL(`fixtures/${name}`, import.meta.url), "utf8"));
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

const exporter = new InMemorySpanExporter();
new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }).register();

// The write endpoints, by name.
const WRITES = { identify: "/v1/agent/identify", group: "/v1/agent/group", track: "/v1/agent/track", score: "/v1/agent/score" };
const isWrite = (url) => Object.values(WRITES).some((path) => url.endsWith(path));

// A fetch that records every request. The context and tool calls are answered by `handler`, by
// default a 200 with no context, and the writes by `write`. An answer is `{ status, body }` (a
// string body is sent as text, anything else as JSON), or a throw.
function fakeHttp(handler = () => ({ status: 200, body: { items: [] } }), write = () => ({ status: 200, body: { ok: true } })) {
  const calls = [];
  return {
    calls,
    async fetch(url, init) {
      const call = { url, headers: Object.fromEntries(new Headers(init.headers).entries()), body: JSON.parse(init.body), init };
      calls.push(call);
      const { status, body } = await (isWrite(url) ? write(call) : handler(call));
      return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
    },
  };
}

const ok = (body) => ({ status: 200, body });
// The calls to one endpoint (`context`, `tool`, a write's name), or to any write (`writes`).
const of = (calls, endpoint) =>
  calls.filter((call) =>
    endpoint === "writes" ? isWrite(call.url) : call.url.endsWith(WRITES[endpoint] ?? (endpoint === "context" ? "/v1/agent/context" : "/v1/agent/tools/appcues_agent_context")),
  );

function client(opts = {}) {
  const http = opts.http ?? fakeHttp();
  const { http: _, ...rest } = opts;
  return { http, client: init({ appKey: KEY, endpoint: "http://api.test", ...rest, fetch: http.fetch }) };
}

const session = (c, userId = "user-1", opts = {}) => c.session(userId, { sessionId: SID, ...opts });

// Fake timers, on Node 20.10's API (a list) or later ones (`{ apis }`).
function fakeTimers(t) {
  try {
    t.mock.timers.enable({ apis: ["setTimeout"] });
  } catch {
    t.mock.timers.enable(["setTimeout"]);
  }
}

// Fake setTimeout and Date, for tests that tick to the exact flush deadline: flush reads the
// deadline from Date.now, so a real clock crossing a millisecond would arm its timer 1 ms short.
function fakeClock(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
}

const tick = async (t, ms) => {
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(ms);
  await new Promise((resolve) => setImmediate(resolve));
};

// --- configuration ---

test("init takes named options: a key of <app_id>:<secret>; the app id is before the first colon", () => {
  const good = { appKey: KEY };
  // A malformed key gives a disabled client, never a throw; surrounding whitespace is trimmed.
  const quiet = () => {};
  for (const appKey of ["nocolon", ":secret", "app:", 42, "app:se cret", "app:sec\nret", "app:sec\0ret", "app:secr\u00e9t"]) {
    assert.equal(init({ ...good, appKey, onError: quiet }).appId, "", JSON.stringify(appKey));
  }
  assert.equal(init({ appKey: ` ${KEY}\n` }).appId, "agent-app-1");
  assert.throws(() => init("app:key"), TypeError);
  assert.equal(init({ ...good, appKey: "app-1:se:cret" }).appId, "app-1");
  assert.deepEqual(Object.keys(sdk).sort(), ["init", "tool"]);
  // Tracing setup is in @appcues/agent-sdk/tracing, not on the client.
  const client = sdk.init({ appKey: "agent-app-1:secret", endpoint: "http://api.test" });
  assert.equal(client.spanProcessor, undefined);
  assert.equal(client.startTracing, undefined);
});

test("no key (unset, null or blank) is off and silent: nothing is reported, whatever else is given", async () => {
  for (const appKey of [undefined, null, "", "  \n"]) {
    const failures = [];
    const calls = [];
    const c = init({ appKey, endpoint: "nope", timeoutMs: -1, enabled: "false", fetch: async (url) => (calls.push(url), new Response("{}")), onError: (failure) => failures.push(failure) });
    assert.equal(c.appId, "");
    assert.deepEqual(await session(c).handleToolCall({}), UNAVAILABLE);
    await c.flush();
    assert.deepEqual([calls, failures], [[], []], JSON.stringify(appKey));
  }
});

test("each bad config value given with a key is reported once to that client, never quoting the key, and never throws", async () => {
  const INTERNAL = Symbol.for("@appcues/agent-sdk.internal");
  const ENDPOINT = "endpoint must be an http:// or https:// URL with a host and an optional path, no credentials, query or fragment, so the SDK is off";
  const cases = [
    // [options, the report, disabled, host, timeout]
    [{ endpoint: "/" }, ENDPOINT, true, "", 3000],
    [{ endpoint: "https://" }, ENDPOINT, true, "", 3000],
    [{ endpoint: "https://h.test/proxy?x=1" }, ENDPOINT, true, "", 3000],
    [{ endpoint: "https://h.test#frag" }, ENDPOINT, true, "", 3000],
    [{ appKey: "myapp-7 Zx9secret" }, "appKey must be <app_id>:<secret> with no spaces, so the SDK is off", true, "https://otlp.appcues.net", 3000],
    [{ endpoint: "otlp.eu.appcues.net" }, ENDPOINT, true, "", 3000],
    [{ endpoint: "https://user:hunter2@h.test/proxy" }, ENDPOINT, true, "", 3000],
    [{ endpoint: "https://:hunter2@h.test" }, ENDPOINT, true, "", 3000],
    [{ endpoint: 42 }, ENDPOINT, true, "", 3000],
    [{ timeoutMs: 60_001 }, "timeoutMs must be a whole number of milliseconds from 1 to 60000, so the default 3000 is used", false, "https://otlp.appcues.net", 3000],
    [{ timeoutMs: "5000" }, "timeoutMs must be a whole number of milliseconds from 1 to 60000, so the default 3000 is used", false, "https://otlp.appcues.net", 3000],
    [{ timeoutMs: 1.5 }, "timeoutMs must be a whole number of milliseconds from 1 to 60000, so the default 3000 is used", false, "https://otlp.appcues.net", 3000],
    [{ enabled: "false" }, "enabled must be true or false, so the SDK is off", true, "https://otlp.appcues.net", 3000],
  ];
  for (const [opts, message, disabled, host, timeoutMs] of cases) {
    for (let client = 0; client < 2; client++) {
      const failures = [];
      let c;
      assert.doesNotThrow(() => { c = init({ appKey: KEY, ...opts, onError: (failure) => failures.push(failure) }); });
      const internal = c[INTERNAL];
      assert.deepEqual(
        [failures.map(({ endpoint, status, error }) => [endpoint, status, error.message]), internal.disabled, internal.host],
        [[["init", null, message]], disabled, host],
        JSON.stringify(opts),
      );
      assert.doesNotMatch(failures[0].error.message, /myapp|Zx9|test-secret|hunter2/);
    }
  }
  // Null, unset or blank is not given: the defaults, with nothing reported.
  for (const opts of [{ endpoint: null, timeoutMs: null, enabled: null }, { endpoint: " " }, { enabled: true, timeoutMs: 60_000 }]) {
    const failures = [];
    const c = init({ appKey: KEY, ...opts, onError: (failure) => failures.push(failure) });
    assert.deepEqual([failures, c[INTERNAL].disabled], [[], false], JSON.stringify(opts));
  }
  // enabled: false is off and silent: nothing else is checked or reported.
  for (const opts of [{}, { endpoint: "/", timeoutMs: -1 }, { appKey: "bad key", endpoint: "nope" }]) {
    const failures = [];
    const off = init({ appKey: KEY, ...opts, enabled: false, onError: (failure) => failures.push(failure) });
    assert.deepEqual([failures, off[INTERNAL].disabled], [[], true], JSON.stringify(opts));
  }
  // An off client has no app id.
  for (const opts of [{ enabled: false }, { endpoint: "nope" }, { enabled: "false" }]) assert.equal(init({ appKey: KEY, ...opts, onError: () => {} }).appId, "", JSON.stringify(opts));
});

test("without onError, a bad config value is one console.warn per client", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  init({ appKey: KEY, enabled: "no" });
  init({ appKey: KEY, enabled: "no" });
  assert.equal(warn.mock.callCount(), 2);
  assert.equal(warn.mock.calls[0].arguments[0], "[@appcues/agent-sdk] init: enabled must be true or false, so the SDK is off. Pass onError to handle this yourself.");
});

test("importing the SDK, and a client with nothing set, does nothing: no output, timers, exit hooks or environment reads", async () => {
  const { spawnSync } = await import("node:child_process");
  const dist = (file) => JSON.stringify(new URL(`../dist/${file}`, import.meta.url).href);
  const script = `
    const reads = [];
    const env = process.env;
    Object.defineProperty(process, "env", { value: new Proxy(env, { get: (target, key) => (typeof key === "string" && !/node:internal/.test(new Error().stack.split("\\n")[2]) && reads.push(key), target[key]) }) });
    const exits = () => ["exit", "beforeExit", "SIGTERM", "SIGINT"].map((event) => process.listenerCount(event));
    const before = { resources: process.getActiveResourcesInfo(), exits: exits() };
    const { init } = await import(${dist("index.js")});
    const { spanProcessor } = await import(${dist("tracing.js")});
    const c = init();
    const processor = spanProcessor(c);
    processor.onStart({}, {});
    processor.onEnd({});
    await processor.forceFlush();
    // Node's module loader may still be closing the SDK's files (CloseReq); let that settle first.
    await new Promise((resolve) => setImmediate(resolve));
    const after = { resources: process.getActiveResourcesInfo(), exits: exits() };
    console.log(JSON.stringify({ reads, before, after, processor: processor.constructor.name }));`;
  const started = Date.now();
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const { reads, before, after, processor } = JSON.parse(result.stdout);
  // Node's own module loader reads a few variables (its reads are skipped); the SDK reads none.
  assert.deepEqual(reads, [], "no environment reads by the SDK");
  assert.deepEqual(after, before, "no timers, handles or exit hooks");
  assert.equal(processor, "NoopSpanProcessor", "a disabled client's span processor starts nothing");
  assert.ok(Date.now() - started < 5000, "the process exits at once");
});

test("a disabled client (no key, a malformed key, enabled: false) sends nothing and starts no span: turns run the function, context and the tool fail open, the rest does nothing", async () => {
  const { spanProcessor, startTracing } = await import("../dist/tracing.js");
  for (const opts of [{}, { appKey: "nocolon" }, { appKey: KEY, enabled: false }]) {
    exporter.reset();
    const calls = [];
    const failures = [];
    const c = init({ ...opts, endpoint: "http://api.test", fetch: async (url) => (calls.push(url), new Response("{}")), onError: (failure) => failures.push(failure) });
    const s = c.session("user-1", { sessionId: SID });
    const answer = await s.withTurn({ input: "Hi" }, async (turn) => {
      assert.equal(turn.traceId, null);
      turn.startModelCall({ model: "m" }).end();
      turn.startToolCall("lookup").end();
      return "answer";
    });
    assert.equal(answer, "answer", "the turn runs the function and returns its value");
    await assert.rejects(s.withTurn(async () => { throw new Error("app error"); }), /app error/);
    const turn = s.startTurn({ input: "Hi" });
    assert.equal(turn.traceId, null);
    turn.end({ output: "ok" });
    turn.fail(new Error("late"));
    assert.deepEqual(await s.context(), { immediate: [], conditional: [], text: "", traceId: null });
    assert.deepEqual(await s.handleToolCall({ action: "load", experience_id: "x" }), UNAVAILABLE);
    assert.equal(c.identify("user-1", { plan: "pro" }), undefined);
    assert.equal(c.group("user-1", "acme", {}), undefined);
    assert.equal(s.track("Viewed"), undefined);
    assert.equal(s.score("helpful", { value: true }), undefined);
    s.startMcpToolCall("search").end();
    assert.equal(startTracing(c), false);
    spanProcessor(c).onEnd({});
    await c.flush();
    await c.shutdown();
    assert.deepEqual(calls, [], JSON.stringify(opts));
    assert.equal(exporter.getFinishedSpans().length, 0, JSON.stringify(opts));
    assert.deepEqual(failures.filter((failure) => failure.endpoint !== "init"), []);
  }
});

test("a disabled client, and a no-op session, given bad runtime values report nothing past the init or session report", async () => {
  const unreadable = { toJSON() { throw new Error("no"); } };
  const exercise = async (c, s) => {
    c.identify("");
    c.group(null, "");
    c.track("", "Paid", {}, { groupId: 7 });
    s.score("helpful", { value: true, traceId: null });
    s.score("helpful", { value: true, traceId: "0".repeat(32) });
    s.score("helpful", { value: 1, traceId: "zz", spanId: "bad" });
    s.track("Viewed", { odd: unreadable });
    await s.context({ url: unreadable });
    await s.handleToolCall({ action: "nonsense" });
    await s.withTurn({ metadata: { odd: unreadable } }, async (turn) => {
      turn.record({ output: unreadable, usage: { weird: 1 } });
      turn.startToolCall(undefined).end({ result: unreadable });
      turn.startModelCall({ model: 7 }).end({ usage: { nope: true } });
    });
    const late = s.startTurn();
    late.end({ output: unreadable, usage: { odd: 1 } });
    late.end();
    s.startMcpToolCall("search").end({ result: unreadable, usage: { odd: 1 } });
  };
  const off = [];
  const disabled = init({ appKey: KEY, enabled: false, onError: (failure) => off.push(failure) });
  await exercise(disabled, disabled.session("user-1", { sessionId: SID }));
  await exercise(disabled, disabled.session("", { sessionId: "" }));
  assert.deepEqual(off, [], "enabled: false says nothing");
  const failures = [];
  const { http, client: c } = client({ onError: (failure) => failures.push(failure) });
  const noop = c.session("user-1", { sessionId: "" });
  await exercise({ identify() {}, group() {}, track() {} }, noop);
  await c.flush();
  assert.equal(http.calls.length, 0);
  assert.deepEqual(failures.map(({ endpoint }) => endpoint), ["session"], "only the one session report");
});

test("a disabled client, and a no-op session, return before checking any argument: bad names, properties, options and types neither throw nor report", async () => {
  const exercise = async (c, s) => {
    c.identify("user-1", "not properties");
    c.identify("user-1", null);
    c.group("user-1", "acme", []);
    c.track("user-1", "", []);
    c.track("user-1", "Paid", {}, "not options");
    s.track("", "not properties");
    s.track("Viewed", {}, { turn: "not a turn" });
    s.track(42);
    s.score("", {});
    s.score("helpful", { value: "high" });
    s.score("helpful", { value: 1, label: "x", retract: true });
    s.score("helpful", { value: true, source: "nobody", dataType: "numeric" });
    assert.deepEqual(await s.context({ properties: "not properties" }), { immediate: [], conditional: [], text: "", traceId: null });
    assert.deepEqual(await s.context("not options"), { immediate: [], conditional: [], text: "", traceId: null });
    s.startMcpToolCall("").end();
    s.startMcpToolCall(undefined, "not options").end();
    assert.equal(await s.withTurn("not options"), undefined);
    assert.equal(await s.withTurn("not options", async () => 7), 7);
    await c.flush({ timeoutMs: -1 });
    await c.flush("not options");
  };
  const off = [];
  const disabled = init({ appKey: KEY, enabled: false, onError: (failure) => off.push(failure) });
  await exercise(disabled, disabled.session("user-1", { sessionId: SID }));
  await disabled.shutdown({ timeoutMs: "soon" });
  assert.deepEqual(off, []);
  const failures = [];
  const { http, client: c } = client({ onError: (failure) => failures.push(failure) });
  const noop = c.session("", { sessionId: SID });
  // Only the session's calls: the client's own run as usual.
  await exercise({ identify() {}, group() {}, track() {}, flush: async () => {} }, noop);
  await c.flush();
  assert.equal(http.calls.length, 0);
  assert.deepEqual(failures.map(({ endpoint }) => endpoint), ["session"]);
});

test("turn.end takes no input: the turn keeps the input it started with, and an input given to end anyway is left out", async () => {
  exporter.reset();
  const { client: c } = client();
  const turn = session(c).startTurn({ input: "Hi" });
  turn.end({ input: "Changed", output: "Hello" });
  await c.flush();
  const span = exporter.getFinishedSpans().find((span) => span.name === "invoke_agent");
  assert.match(span.attributes["gen_ai.input.messages"], /Hi/);
  assert.doesNotMatch(span.attributes["gen_ai.input.messages"], /Changed/);
  assert.match(span.attributes["gen_ai.output.messages"], /Hello/);
});

test("the public types: no vendor usage shapes (usage takes unknown, read as the README says); TurnEndOptions has no input", async () => {
  const { readFileSync } = await import("node:fs");
  const types = readFileSync(new URL("../dist/index.d.ts", import.meta.url), "utf8");
  for (const name of ["OpenAIChatUsage", "OpenAIResponsesUsage", "AnthropicUsage", "VercelAIUsage", "LangChainUsage"]) {
    assert.doesNotMatch(types, new RegExp(`\\b${name}\\b`), name);
  }
  assert.match(types, /\bSpanUsage\b/);
  assert.match(types, /\bTurnEndOptions\b/);
  const declared = readFileSync(new URL("../dist/types.d.ts", import.meta.url), "utf8");
  assert.match(declared, /export type TurnEndOptions = Omit<RecordOptions, "input">/);
});

test("session with a bad user or session id tells onError and gives a session that does nothing, never throwing", async () => {
  exporter.reset();
  const failures = [];
  const { http, client: c } = client({ onError: (failure) => failures.push(failure) });
  const cases = [["", { sessionId: SID }], ["user-1", { sessionId: "" }], ["user-1", {}], ["user-1", undefined], [42, null]];
  for (const [userId, opts] of cases) {
    const s = c.session(userId, opts);
    assert.equal((await s.context()).text, "");
    assert.deepEqual(await s.handleToolCall({}), UNAVAILABLE);
    s.track("Viewed");
    assert.equal(await s.withTurn(async () => 7), 7);
    s.startTurn().end();
  }
  await c.flush();
  assert.equal(http.calls.length, 0);
  assert.equal(exporter.getFinishedSpans().length, 0);
  assert.deepEqual(
    failures.map(({ endpoint, error }) => [endpoint, error.message]),
    ["a user id that is a non-empty string", "a session id that is a non-empty string", "a session id that is a non-empty string", "a session id that is a non-empty string", "a user id and a session id that are non-empty strings"].map((what) => ["session", `session() needs ${what}, so this session does nothing`]),
  );
});

test("a session groupId that isn't a string is dropped and told under session each time; the session still works", async () => {
  const failures = [];
  const { http, client: c } = client({ onError: (failure) => failures.push(failure) });
  for (const groupId of [42, { id: "acme" }]) {
    const s = session(c, "user-1", { groupId });
    assert.equal(s.groupId, null);
    s.track("Viewed");
  }
  // No group, or an empty one, is no group: nothing is told.
  session(c, "user-1", { groupId: null }).track("Viewed");
  session(c, "user-1", { groupId: "" }).track("Viewed");
  await c.flush();
  const tracks = of(http.calls, "track");
  assert.equal(tracks.length, 4, "the session still sends");
  for (const call of tracks) assert.equal("group_id" in call.body, false);
  assert.deepEqual(
    failures.map(({ endpoint, status, error }) => [endpoint, status, error.name, error.message]),
    [
      ["session", null, "TypeError", "session() was given a groupId that is a number, not a string, so the session has no group"],
      ["session", null, "TypeError", "session() was given a groupId that is an object, not a string, so the session has no group"],
    ],
  );
  // A disabled client tells nothing.
  const quiet = [];
  init({ enabled: false, onError: (failure) => quiet.push(failure) }).session("user-1", { sessionId: SID, groupId: 42 });
  assert.deepEqual(quiet, []);
});

test("init still throws for a mistake in code: a fetch that isn't a function, options that aren't an object (no config value does)", () => {
  for (const opts of [{ appKey: KEY, fetch: "fetch" }, { appKey: KEY, onError: "log" }, "app:key"]) {
    assert.throws(() => init(opts), TypeError, JSON.stringify(opts));
  }
});

test("the US host by default, the endpoint given otherwise (EU accounts set the EU host), without a trailing slash", async () => {
  const hosts = [
    [{}, "https://otlp.appcues.net"],
    [{ endpoint: "https://otlp.eu.appcues.net" }, "https://otlp.eu.appcues.net"],
    [{ endpoint: " https://otlp.example.test/ " }, "https://otlp.example.test"],
    [{ endpoint: "https://h.test/proxy/" }, "https://h.test/proxy"],
    [{ endpoint: "https://h.test/@team" }, "https://h.test/@team"],
    [{ endpoint: "http://127.0.0.1:4318" }, "http://127.0.0.1:4318"],
    // Empty or blank is not given (an unset variable from a .env): the US host, and nothing told.
    [{ endpoint: "" }, "https://otlp.appcues.net"],
    [{ endpoint: "  " }, "https://otlp.appcues.net"],
    [{ endpoint: "\t\n" }, "https://otlp.appcues.net"],
  ];
  for (const [opts, host] of hosts) {
    const failures = [];
    const http = fakeHttp((call) => (call.url.endsWith("/v1/agent/context") ? ok({ items: [] }) : ok({ text: "ok", is_error: false })));
    const c = init({ appKey: KEY, ...opts, fetch: http.fetch, onError: (failure) => failures.push(failure) });
    c.identify("user-1");
    const s = session(c);
    await s.context();
    await s.handleToolCall({ action: "load" });
    await c.flush();
    assert.deepEqual(
      http.calls.map((call) => call.url),
      [`${host}/v1/agent/identify`, `${host}/v1/agent/context`, `${host}/v1/agent/tools/appcues_agent_context`],
    );
    assert.deepEqual(failures, [], JSON.stringify(opts));
  }
});

test("the timeout given is honoured, 3000 ms by default; a bad one gives the default and the client stays enabled", async (t) => {
  fakeTimers(t);
  for (const [timeoutMs, expected] of [[undefined, 3000], [null, 3000], [500, 500], [5000, 5000], [0, 3000], [-1, 3000], [NaN, 3000], [Infinity, 3000], ["5000", 3000], ["500", 3000], [1.5, 3000], [60_001, 3000], [60_000, 60_000]]) {
    const http = fakeHttp(() => new Promise(() => {}));
    const { client: c } = client({ http, timeoutMs, onError: () => {} });
    let settled = false;
    const pending = session(c).context().then(() => { settled = true; });
    await tick(t, expected - 1);
    assert.equal(settled, false, String(timeoutMs));
    await tick(t, 1);
    await pending;
    assert.equal(settled, true, String(timeoutMs));
    assert.equal(http.calls.length, 1, `enabled: ${String(timeoutMs)}`);
  }
});

test("every request carries the app key and JSON headers: the writes, context and the tool", async () => {
  const { http, client: c } = client();
  c.identify("user-1");
  c.group("user-1", "acme");
  const s = session(c);
  s.track("Viewed");
  s.score("helpful", { value: 1 });
  await s.context();
  await s.handleToolCall({});
  await c.flush();
  assert.deepEqual(
    http.calls.map((call) => call.url),
    ["identify", "group", "track", "score"].map((name) => `http://api.test${WRITES[name]}`).concat("http://api.test/v1/agent/context", "http://api.test/v1/agent/tools/appcues_agent_context"),
  );
  for (const call of http.calls) {
    assert.equal(call.headers.authorization, `Bearer ${KEY}`);
    assert.equal(call.headers["content-type"], "application/json");
  }
});

test("onError hears each endpoint's failure once, and a throwing onError breaks nothing", async () => {
  const failures = [];
  const http = fakeHttp(
    (call) => {
      if (call.url.endsWith("/context")) return { status: 503, body: {} };
      throw new Error("socket hang up");
    },
    () => ({ status: 500, body: {} }),
  );
  const { client: c } = client({ http, onError: (failure) => failures.push(failure) });
  c.identify("user-1");
  await c.flush();
  const s = session(c);
  await s.context();
  await s.handleToolCall({});
  assert.deepEqual(
    failures.map(({ endpoint, status, error }) => [endpoint, status, error?.message ?? null]),
    [["identify", 500, null], ["context", 503, null], ["tool", null, "socket hang up"]],
  );

  const { client: throwing } = client({ http, onError: () => { throw new Error("hook failed"); } });
  const other = session(throwing);
  assert.equal((await other.context()).text, "");
  assert.deepEqual(await other.handleToolCall({}), UNAVAILABLE);
  throwing.identify("user-1");
  await throwing.flush();
});

test("with no onError, a failure is a console.warn that names the endpoint and never the key", async (t) => {
  const warned = t.mock.method(console, "warn", () => {});
  const http = fakeHttp(() => ({ status: 503, body: {} }), () => { throw new Error("refused connection"); });
  const { client: c } = client({ http });
  const s = session(c);
  await s.context();
  await s.handleToolCall({});
  c.identify("user-1");
  await c.flush();
  const messages = warned.mock.calls.map((call) => call.arguments.join(" "));
  assert.equal(messages.length, 3);
  assert.match(messages[0], /context request failed: status 503/);
  assert.match(messages[1], /tool request failed: status 503/);
  assert.match(messages[2], /identify request failed: refused connection/);
  for (const message of messages) assert.ok(!message.includes("test-secret"));
});

test("writes send 4 at a time with up to 1,000 waiting; past that a write is dropped and reported", async (t) => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  // Released even when an assertion fails, so the held writes never wait out their timeouts.
  t.after(() => release());
  const http = fakeHttp(undefined, async () => {
    await held;
    return ok({ ok: true });
  });
  const failures = [];
  const { client: c } = client({ http, onError: (failure) => failures.push(failure) });
  const s = session(c);
  const properties = { n: 0 };
  for (let i = 0; i < 1004; i++) s.track("e", i === 1003 ? properties : { n: i });
  properties.n = "changed";
  s.track("over");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(http.calls.length, 4, "4 sending");
  assert.deepEqual(failures.map(({ endpoint, status, error }) => [endpoint, status, error.message]), [["track", null, "write dropped: 1000 writes are already waiting"]]);
  release();
  await c.flush();
  const sent = of(http.calls, "track");
  assert.equal(sent.length, 1004, "every queued write is sent");
  assert.equal(sent[1003].body.attributes.n, 0, "a queued write sends its properties as they were when it was made");
  assert.ok(!sent.some((call) => call.body.name === "over"));
  assert.equal(failures.length, 1);
});

test("null works as every options argument, as if left out", async () => {
  exporter.reset();
  const failures = [];
  const { client: c } = client({ http: fakeHttp(() => ok({ text: "loaded" })), onError: (failure) => failures.push(failure) });
  const s = session(c);
  assert.deepEqual(await s.handleToolCall({}, null), { text: "loaded", isError: false });
  const turn = s.startTurn(null);
  turn.startModelCall(null).end(null);
  turn.startToolCall("lookup", null).end(null);
  turn.end(null);
  assert.throws(() => s.score("helpful", null), { name: "TypeError", message: /needs a value or a label/ }, "null reaches score's own check");
  await c.flush(null);
  await c.shutdown(null);
  assert.deepEqual(exporter.getFinishedSpans().map((span) => span.name).sort(), ["chat", "execute_tool lookup", "invoke_agent"]);
  assert.deepEqual(failures, []);
});

test("startMcpToolCall with no tool name, or one that isn't a string, makes a tools/call span and tells onError each time, never throwing", async () => {
  exporter.reset();
  const failures = [];
  const { client: c } = client({ onError: (failure) => failures.push(failure) });
  const s = session(c);
  for (const tool of [undefined, "", 42, null]) {
    let span;
    assert.doesNotThrow(() => { span = s.startMcpToolCall(tool, { arguments: { limit: 1 } }); }, String(tool));
    span.end({ result: "ok" });
  }
  const spans = exporter.getFinishedSpans();
  assert.deepEqual(spans.map((span) => span.name), ["tools/call", "tools/call", "tools/call", "tools/call"]);
  assert.equal(spans[0].attributes["gen_ai.tool.name"], undefined);
  assert.equal(spans[0].attributes["gen_ai.operation.name"], "execute_tool");
  assert.equal(spans[0].attributes.channel, "mcp");
  assert.deepEqual(
    failures.map(({ endpoint, status, error }) => [endpoint, status, error.name, error.message]),
    ["undefined", "a string", "a number", "null"].map((kind) => ["traces", null, "TypeError", `startMcpToolCall takes the tool's name, a non-empty string, not ${kind}, so the span is named tools/call`]),
  );
});

test("startToolCall with no name, or one that isn't a string, makes an execute_tool span and tells onError each time", async () => {
  exporter.reset();
  const failures = [];
  const { client: c } = client({ onError: (failure) => failures.push(failure) });
  const s = session(c);
  const turn = s.startTurn();
  for (const name of [undefined, 42, ""]) turn.startToolCall(name).end();
  turn.end();
  s.startMcpToolCall("").end();
  await c.flush();
  const tools = exporter.getFinishedSpans().filter((span) => span.name.startsWith("execute_tool"));
  assert.deepEqual(tools.map((span) => [span.name, span.attributes["gen_ai.tool.name"]]), Array(3).fill(["execute_tool", undefined]));
  assert.deepEqual(failures.map(({ endpoint, error }) => [endpoint, error.message]), [
    ["traces", "startToolCall takes the tool's name, a non-empty string, not undefined, so the span is named execute_tool"],
    ["traces", "startToolCall takes the tool's name, a non-empty string, not a number, so the span is named execute_tool"],
    ["traces", "startToolCall takes the tool's name, a non-empty string, not a string, so the span is named execute_tool"],
    ["traces", "startMcpToolCall takes the tool's name, a non-empty string, not a string, so the span is named tools/call"],
  ]);
});

test("metadata that isn't an object, and tools that aren't an array, are left out and told each time", async () => {
  exporter.reset();
  const failures = [];
  const { client: c } = client({ onError: (failure) => failures.push(failure) });
  const s = session(c);
  for (const metadata of ["x", ["a", "b"], 5, true]) {
    const turn = s.startTurn({ metadata });
    turn.startModelCall({ metadata }).end({ metadata });
    turn.startToolCall("lookup", { metadata }).end();
    turn.end({ metadata, tools: "search" });
  }
  s.startMcpToolCall("search", { metadata: "x" }).end();
  const turn = s.startTurn();
  turn.end({ tools: { search: true } });
  await c.flush();
  const spans = exporter.getFinishedSpans();
  assert.ok(spans.length > 0);
  for (const span of spans) {
    assert.deepEqual(Object.keys(span.attributes).filter((key) => key.startsWith("metadata.")), [], span.name);
    assert.equal(span.attributes.toolsUsed, undefined, span.name);
  }
  assert.deepEqual(
    failures.map(({ endpoint, status, error }) => [endpoint, status, error.name, error.message]),
    [
      ...["a string", "an array", "a number", "a boolean"].flatMap((kind) => [
        ...Array(4).fill(["traces", null, "TypeError", `metadata must be an object of keys and values, not ${kind}, so it was left out`]),
        ["traces", null, "TypeError", "tools must be an array of tool names, not a string, so it was left out"],
        ["traces", null, "TypeError", `metadata must be an object of keys and values, not ${kind}, so it was left out`],
      ]),
      ["traces", null, "TypeError", "metadata must be an object of keys and values, not a string, so it was left out"],
      ["traces", null, "TypeError", "tools must be an array of tool names, not an object, so it was left out"],
    ],
  );
  const told = failures.length;
  // Metadata and tools of the right shape are still sent, and with nothing more told.
  exporter.reset();
  const ok = s.startTurn({ metadata: { plan: "pro" } });
  ok.end({ tools: ["search", "search"] });
  await c.flush();
  const [sent] = exporter.getFinishedSpans();
  assert.equal(sent.attributes["metadata.plan"], "pro");
  assert.deepEqual(sent.attributes.toolsUsed, ["search"]);
  assert.equal(failures.length, told);
});

test("a tools list with items that aren't strings keeps its strings and tells onError each time", async () => {
  exporter.reset();
  const failures = [];
  const { client: c } = client({ onError: (failure) => failures.push(failure) });
  const s = session(c);
  s.startTurn().end({ tools: ["search", 3, "search", null, "lookup"] });
  s.startTurn().end({ tools: [{}, "fetch"] });
  s.startTurn().end({ tools: "search" });
  await c.flush();
  assert.deepEqual(exporter.getFinishedSpans().map((span) => span.attributes.toolsUsed), [["search", "lookup"], ["fetch"], undefined]);
  assert.deepEqual(
    failures.map(({ endpoint, status, error }) => [endpoint, status, error.name, error.message]),
    [
      ["traces", null, "TypeError", "tools must be an array of tool names, and an item was a number, so the items that aren't strings were left out"],
      ["traces", null, "TypeError", "tools must be an array of tool names, and an item was an object, so the items that aren't strings were left out"],
      ["traces", null, "TypeError", "tools must be an array of tool names, not a string, so it was left out"],
    ],
  );
});

test("a gzip-encoded context or tool answer is read like a plain one", async (t) => {
  const { createServer } = await import("node:http");
  const { gzipSync } = await import("node:zlib");
  const answers = {
    "/v1/agent/context": { items: [{ id: "A", type: "immediate", body: "Body A" }] },
    "/v1/agent/tools/appcues_agent_context": { text: "zipped", is_error: false },
  };
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
      res.end(gzipSync(JSON.stringify(answers[req.url])));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const failures = [];
  const s = session(init({ appKey: KEY, endpoint: `http://127.0.0.1:${server.address().port}`, onError: (failure) => failures.push(failure) }));
  const context = await s.context();
  assert.deepEqual(context.immediate.map((item) => item.id), ["A"]);
  assert.deepEqual(await s.handleToolCall({}), { text: "zipped", isError: false });
  assert.deepEqual(failures, []);
});

test("timeoutMs bounds the whole context and tool call, including a body that keeps trickling in", async (t) => {
  const { createServer } = await import("node:http");
  const timers = new Set();
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.write("{");
    const timer = setInterval(() => res.write(" "), 20);
    timers.add(timer);
    res.on("close", () => clearInterval(timer));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const timer of timers) clearInterval(timer);
    server.closeAllConnections();
    server.close();
  });
  const failures = [];
  const c = init({ appKey: KEY, endpoint: `http://127.0.0.1:${server.address().port}`, timeoutMs: 200, onError: (failure) => failures.push(failure) });
  const s = session(c);
  for (const call of [() => s.context(), () => s.handleToolCall({})]) {
    const started = Date.now();
    await call();
    const took = Date.now() - started;
    assert.ok(took >= 190 && took < 2000, `took ${took} ms`);
  }
  assert.deepEqual(failures.map(({ endpoint, status, error }) => [endpoint, status, error.name]), [["context", null, "TimeoutError"], ["tool", null, "TimeoutError"]]);
});

test("every request carries User-Agent appcues-agent-js/<version>", async () => {
  const { http, client: c } = client();
  c.identify("user-1");
  const s = session(c);
  s.track("Viewed");
  await s.context();
  await s.handleToolCall({});
  await c.flush();
  assert.equal(http.calls.length, 4);
  for (const call of http.calls) assert.equal(call.headers["user-agent"], `appcues-agent-js/${version}`);
});

test("requests go through the fetch given, with no redirect followed", async () => {
  const { http, client: c } = client();
  await session(c).context();
  assert.equal(http.calls[0].init.method, "POST");
  assert.equal(http.calls[0].init.redirect, "error");
  assert.ok(http.calls[0].init.signal instanceof AbortSignal);
  assert.throws(() => init({ appKey: KEY, fetch: "fetch" }), TypeError);
});

// Every conformance case's requests and spans, as recorded.
function conformance() {
  const dir = new URL("../conformance/cases/", import.meta.url);
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(new URL(name, dir), "utf8")));
}

test("the key goes only in the authorization header: never in a body or a span", () => {
  // A case with no key (a disabled client) has none to leak.
  for (const testCase of conformance().filter((testCase) => testCase.client.app_key)) {
    const secret = testCase.client.app_key.split(":")[1];
    for (const request of testCase.expected.requests) {
      assert.ok(!JSON.stringify(request.body).includes(secret), testCase.name);
    }
    assert.ok(!JSON.stringify(testCase.expected.spans).includes(secret), testCase.name);
  }
});

test("a failed call's onError holds no key, through the global fetch too", async () => {
  const failures = [];
  const { client: faked } = client({ http: fakeHttp(() => { throw new Error("refused"); }), onError: (failure) => failures.push(failure) });
  // The global fetch, to a port nothing listens on.
  const real = init({ appKey: KEY, endpoint: "http://127.0.0.1:9", onError: (failure) => failures.push(failure) });
  for (const c of [faked, real]) {
    c.identify("user-1");
    const s = session(c);
    await s.context();
    await s.handleToolCall({});
    await c.flush();
  }
  assert.equal(failures.length, 5);
  for (const { error } of failures) {
    const text = [error?.message, error?.stack, error?.cause?.message, error?.cause?.stack].join(" ");
    assert.ok(!text.includes("test-secret"));
  }
});

// --- identity and the writes ---

test("session sends nothing; identify and group each post one write and return nothing", async () => {
  const { http, client: c } = client();
  const s = c.session("user-1", { sessionId: SID, groupId: "acme" });
  assert.deepEqual([s.userId, s.sessionId, s.groupId], ["user-1", SID, "acme"]);
  assert.equal(session(c).groupId, null);
  await c.flush();
  assert.equal(http.calls.length, 0);
  assert.equal(c.identify("user-1", { plan: "pro" }), undefined);
  assert.equal(c.group("user-1", "acme", { tier: "enterprise" }), undefined);
  await c.flush();
  const [profile, group] = http.calls.map((call) => call.body);
  assert.deepEqual(profile, { user_id: "user-1", properties: { plan: "pro" } });
  assert.deepEqual(group, { user_id: "user-1", group_id: "acme", properties: { tier: "enterprise" } });
  // The removed session writes.
  assert.equal(s.group, undefined);
  assert.equal(s.updateProfile, undefined);
});

test("track and score send their own timestamp, integer Unix milliseconds taken at the call; identify and group send none", async (t) => {
  let now = 1_700_000_000_123;
  t.mock.method(Date, "now", () => now);
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  // The writes are held, so the timestamps are the call's, not the send's.
  const { http, client: c } = client({ http: fakeHttp(undefined, () => held.then(() => ok({ ok: true }))) });
  c.identify("user-1");
  c.group("user-1", "group-1");
  const s = session(c);
  s.track("clicked");
  now += 5;
  s.score("helpful", { value: 1 });
  now += 1000;
  release();
  await c.flush();
  const [profile, group, track, score] = of(http.calls, "writes").map((call) => call.body);
  assert.equal(track.timestamp, 1_700_000_000_123);
  assert.equal(score.timestamp, 1_700_000_000_128);
  assert.ok(Number.isInteger(track.timestamp) && Number.isInteger(score.timestamp));
  assert.ok(!("timestamp" in profile) && !("timestamp" in group));
});

test("no write sends what Appcues now stamps: app, SDK, seen and updated times, identity, session or trace keys", () => {
  const stamped = /"(_appId|_sdkName|_sdkVersion|_lastSeenAt|_updatedAt|_lastGroupId|_identity|userId|sessionId|traceId|_session[^"]*|request_id|events|context)":/;
  let writes = 0;
  for (const testCase of conformance()) {
    for (const request of testCase.expected.requests.filter((r) => Object.hasOwn(WRITES, r.endpoint))) {
      writes += 1;
      assert.ok(!stamped.test(JSON.stringify(request.body)), `${testCase.name} ${JSON.stringify(request.body)}`);
    }
  }
  assert.ok(writes >= 10);
});

test("track sends the event's name, the caller's attributes, the session and its group", async () => {
  const { http, client: c } = client();
  c.session("user-1", { sessionId: SID, groupId: "acme" }).track("Report Viewed", { report: "weekly" });
  session(c).track("Signed Out");
  await c.flush();
  const [grouped, plain] = of(http.calls, "track").map(({ body: { timestamp, ...body } }) => body);
  assert.deepEqual(grouped, { user_id: "user-1", name: "Report Viewed", attributes: { report: "weekly" }, session_id: SID, group_id: "acme" });
  assert.deepEqual(plain, { user_id: "user-1", name: "Signed Out", attributes: {}, session_id: SID });
});

test("client.track sends an event outside a conversation: the user, name, attributes, an optional group and its own timestamp, with no session or trace id, even inside a turn", async (t) => {
  t.mock.method(Date, "now", () => 1_700_000_000_123);
  const { http, client: c } = client();
  c.track("user-1", "Invoice Paid", { amount: 120 }, { groupId: "acme" });
  c.track("user-1", "Export Finished");
  c.track("user-1", "Job Ran", undefined, null);
  await session(c).withTurn(async () => c.track("user-1", "In A Turn"));
  await c.flush();
  assert.deepEqual(of(http.calls, "track").map(({ body }) => body), [
    { user_id: "user-1", name: "Invoice Paid", attributes: { amount: 120 }, group_id: "acme", timestamp: 1_700_000_000_123 },
    { user_id: "user-1", name: "Export Finished", attributes: {}, timestamp: 1_700_000_000_123 },
    { user_id: "user-1", name: "Job Ran", attributes: {}, timestamp: 1_700_000_000_123 },
    { user_id: "user-1", name: "In A Turn", attributes: {}, timestamp: 1_700_000_000_123 },
  ]);
});

test("client.track with a bad user or group id tells onError once per call and sends nothing, never throwing; a bad name, properties or options still throw; disabled, it sends nothing", async () => {
  const failures = [];
  const { http, client: c } = client({ onError: (failure) => failures.push(failure) });
  assert.equal(c.track("", "Paid"), undefined);
  assert.equal(c.track(null, "Paid", {}, { groupId: "acme" }), undefined);
  assert.equal(c.track("user-1", "Paid", {}, { groupId: "" }), undefined);
  assert.equal(c.track(7, "Paid", {}, { groupId: 7 }), undefined);
  await c.flush();
  assert.equal(http.calls.length, 0);
  assert.deepEqual(
    failures.map(({ endpoint, status, error }) => [endpoint, status, error.message]),
    [
      ["track", null, "track() needs a user id that is a non-empty string, so nothing was sent"],
      ["track", null, "track() needs a user id that is a non-empty string, so nothing was sent"],
      ["track", null, "track() needs a group id that is a non-empty string, so nothing was sent"],
      ["track", null, "track() needs a user id and a group id that are non-empty strings, so nothing was sent"],
    ],
  );
  assert.throws(() => c.track("user-1", ""), TypeError);
  assert.throws(() => c.track("user-1", "Paid", []), TypeError);
  assert.throws(() => c.track("user-1", "Paid", {}, "acme"), TypeError);
  const calls = [];
  const off = init({ appKey: KEY, enabled: false, endpoint: "http://api.test", fetch: async (url) => (calls.push(url), new Response("{}")) });
  off.track("user-1", "Paid", {}, { groupId: "acme" });
  await off.flush();
  assert.deepEqual(calls, []);
});

test("track inside this session's turn sends the turn's trace id; outside a turn, or in another session's turn, none", async () => {
  const { http, client: c } = client();
  const s = session(c);
  const other = c.session("user-1", { sessionId: "another-session" });
  const otherUser = c.session("user-2", { sessionId: SID });
  const { client: otherClient, http: otherHttp } = client();
  const elsewhere = session(otherClient);
  s.track("before");
  let traceId;
  await s.withTurn(async (turn) => {
    traceId = turn.traceId;
    s.track("in the turn");
    await Promise.resolve();
    // A rebuilt session (one per request) of the same conversation is the same session.
    session(c).track("in the turn, rebuilt session");
    turn.startToolCall("t").end();
    other.track("another session");
    otherUser.track("another user");
    elsewhere.track("another client");
  });
  s.track("after");
  await c.flush();
  await otherClient.flush();
  assert.match(traceId, /^[0-9a-f]{32}$/);
  const sent = of(http.calls, "track").map((call) => [call.body.name, call.body.trace_id]);
  assert.deepEqual(sent, [
    ["before", undefined],
    ["in the turn", traceId],
    ["in the turn, rebuilt session", traceId],
    ["another session", undefined],
    ["another user", undefined],
    ["after", undefined],
  ]);
  assert.equal(otherHttp.calls[0].body.trace_id, undefined);
});

test("the writes are fire-and-forget, and flush waits for them", async () => {
  let release;
  const http = fakeHttp(undefined, () => new Promise((resolve) => { release = () => resolve(ok({})); }));
  const { client: c } = client({ http });
  c.identify("user-1");
  let flushed = false;
  const flushing = c.flush({ timeoutMs: 20_000 }).then(() => { flushed = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(flushed, false);
  release();
  await flushing;
  assert.equal(flushed, true);
});

test("identify and group with a bad user or group id tell onError once per call and send nothing, never throwing; properties that aren't an object still throw", async () => {
  const failures = [];
  const { http, client: c } = client({ onError: (failure) => failures.push(failure) });
  assert.equal(c.identify(""), undefined);
  assert.equal(c.identify(null, { plan: "pro" }), undefined);
  assert.equal(c.identify(42), undefined);
  assert.equal(c.group("user-1", ""), undefined);
  assert.equal(c.group(undefined, 7, {}), undefined);
  await c.flush();
  assert.equal(http.calls.length, 0);
  assert.deepEqual(
    failures.map(({ endpoint, status, error }) => [endpoint, status, error.message]),
    [
      ["identify", null, "identify() needs a user id that is a non-empty string, so nothing was sent"],
      ["identify", null, "identify() needs a user id that is a non-empty string, so nothing was sent"],
      ["identify", null, "identify() needs a user id that is a non-empty string, so nothing was sent"],
      ["group", null, "group() needs a group id that is a non-empty string, so nothing was sent"],
      ["group", null, "group() needs a user id and a group id that are non-empty strings, so nothing was sent"],
    ],
  );
  assert.throws(() => c.identify("user-1", null), TypeError);
  assert.throws(() => c.group("user-1", "acme", []), TypeError);
});

// --- context ---

test("context posts the session and a new request_id with the key and JSON headers, and no message field", async () => {
  const { http, client: c } = client();
  const s = c.session("user-1", { sessionId: SID, groupId: "acme" });
  await s.context({ url: "https://app.example.com", properties: { plan: "pro" } });
  const [call] = of(http.calls, "context");
  assert.match(call.body.request_id, UUID);
  assert.deepEqual(call.body, { user_id: "user-1", session_id: SID, request_id: call.body.request_id, url: "https://app.example.com", group_id: "acme", properties: { plan: "pro" } });
  assert.equal(call.headers.authorization, `Bearer ${KEY}`);
  assert.equal(call.headers["content-type"], "application/json");
});

test("context properties must be an object, like identify, group and track: else it throws at the call and sends nothing", async () => {
  const { http, client: c } = client();
  const s = session(c);
  for (const properties of ["plan=pro", 42, true, ["pro"]]) {
    assert.throws(() => s.context({ properties }), { name: "TypeError", message: "properties must be an object" }, JSON.stringify(properties));
  }
  assert.equal(of(http.calls, "context").length, 0);
  await s.context({ properties: null });
  await s.context({ properties: { plan: "pro" } });
  assert.equal(of(http.calls, "context").length, 2);
});

test("traceparent is the one given, else the active span's (the turn's), else left out", async () => {
  const { http, client: c } = client();
  const s = session(c);
  await s.context();
  await s.context({ traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" });
  let expected;
  await s.withTurn(async (turn) => {
    expected = `00-${turn.traceId}-${turn.spanId}-01`;
    await s.context();
    await s.handleToolCall({});
  });
  const [none, given, inTurn] = of(http.calls, "context").map((call) => call.body.traceparent);
  assert.equal(none, undefined);
  assert.equal(given, "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01");
  assert.equal(inTurn, expected);
  assert.equal(of(http.calls, "tool")[0].body.traceparent, expected);
});

test("each context call returns the items, text and trace id of its own answer", async () => {
  const answers = [
    ok({ items: [{ id: "A", type: "immediate", body: "Body A" }, { id: "L", type: "conditional", condition: "asks" }], trace_id: "0af7651916cd43dd8448eb211c80319c" }),
    ok({ items: [{ id: "B", type: "immediate", body: "Body B" }] }),
  ];
  const { client: c } = client({ http: fakeHttp(() => answers.shift()) });
  const s = session(c);
  const first = await s.context();
  assert.deepEqual(first, {
    immediate: [{ id: "A", body: "Body A" }],
    conditional: [{ id: "L", condition: "asks" }],
    text: first.text,
    traceId: "0af7651916cd43dd8448eb211c80319c",
  });
  assert.deepEqual(await s.context(), { immediate: [{ id: "B", body: "Body B" }], conditional: [], text: "<instruction>\nBody B\n</instruction>", traceId: null });
});

test("text matches the shared fixture byte for byte, case by case", async () => {
  const { cases } = fixture("context-text.json");
  assert.ok(cases.length > 0);
  for (const { name, immediate, conditional, text } of cases) {
    const items = [...immediate.map((item) => ({ type: "immediate", ...item })), ...conditional.map((item) => ({ type: "conditional", ...item }))];
    const { client: c } = client({ http: fakeHttp(() => ok({ items })) });
    const context = await session(c).context();
    assert.deepEqual([context.immediate, context.conditional], [immediate, conditional], name);
    assert.equal(context.text, text, name);
  }
});

test("items of an unknown type and unknown fields are skipped", async () => {
  const body = { items: [{ id: "X", type: "carousel", slides: [] }, { id: "A", type: "immediate", body: "Hi", extra: 1 }], future: true };
  const { client: c } = client({ http: fakeHttp(() => ok(body)) });
  const context = await session(c).context();
  assert.deepEqual(context.immediate, [{ id: "A", body: "Hi" }]);
  assert.deepEqual(context.conditional, []);
});

test("every failure returns no items, tells onError once and never throws", async () => {
  const failures = [
    ["500", () => ({ status: 500, body: { message: "boom" } })],
    ["429", () => ({ status: 429, body: {} })],
    ["connection", () => { throw new TypeError("fetch failed"); }],
    ["timeout", () => { throw new DOMException("timed out", "TimeoutError"); }],
    ["unreadable", () => ({ status: 200, body: "<html>" })],
    ["no items", () => ok({})],
  ];
  for (const [name, fail] of failures) {
    const errors = [];
    const { client: c } = client({ http: fakeHttp(fail), onError: (f) => errors.push(f) });
    const s = session(c);
    assert.deepEqual(await s.context(), { immediate: [], conditional: [], text: "", traceId: null }, name);
    assert.deepEqual(errors.map((e) => e.endpoint), ["context"], name);
  }
});

test("with nothing published, Act changes nothing: empty text, the tool's answer passed on, no other request", async () => {
  const http = fakeHttp((call) => (call.url.endsWith("/v1/agent/context") ? ok({ items: [] }) : ok({ text: "No context with that id.", is_error: true })));
  const { client: c } = client({ http });
  const s = session(c);
  const context = await s.context();
  assert.deepEqual([context.immediate, context.conditional, context.text], [[], [], ""]);
  assert.deepEqual(await s.handleToolCall({ action: "load", experience_id: "x" }), { text: "No context with that id.", isError: true });
  await c.flush();
  assert.deepEqual([of(http.calls, "context").length, of(http.calls, "tool").length, http.calls.length], [1, 1, 2]);
});

test("context retries once, with the same request_id, after a connection error or a 5xx; another call has a new one", async () => {
  const lost = [
    ["500", () => ({ status: 500, body: {} })],
    ["503", () => ({ status: 503, body: {} })],
    ["connection", () => { throw new TypeError("fetch failed"); }],
  ];
  for (const [name, fail] of lost) {
    const errors = [];
    const answers = [fail, () => ok({ items: [{ id: "A", type: "immediate", body: "Body A" }] }), () => ok({ items: [] })];
    const { http, client: c } = client({ http: fakeHttp(() => answers.shift()()), onError: (f) => errors.push(f) });
    const s = session(c);
    assert.deepEqual((await s.context({ properties: { plan: "pro" } })).immediate, [{ id: "A", body: "Body A" }], name);
    await s.context();
    const [first, retry, next] = http.calls.map((call) => call.body);
    assert.match(first.request_id, UUID, name);
    assert.deepEqual(retry, first, name);
    assert.notEqual(next.request_id, first.request_id, name);
    assert.deepEqual(errors, [], name);
  }
});

test("a context retry that fails too tells onError once, of the retry, and the next call has a new request_id", async () => {
  const errors = [];
  const statuses = [500, 401, 502, 503];
  const { http, client: c } = client({ http: fakeHttp(() => ({ status: statuses.shift(), body: {} })), onError: (f) => errors.push(f) });
  const s = session(c);
  assert.equal((await s.context()).text, "");
  assert.equal((await s.context()).text, "");
  assert.deepEqual(errors.map(({ endpoint, status }) => [endpoint, status]), [["context", 401], ["context", 503]]);
  const ids = http.calls.map((call) => call.body.request_id);
  assert.deepEqual(ids, [ids[0], ids[0], ids[2], ids[2]]);
  assert.notEqual(ids[0], ids[2]);
});

test("context isn't retried after a timeout, a 4xx or a 200 it can't read, nor a tool call after anything", async () => {
  const timeout = () => { throw new DOMException("t", "TimeoutError"); };
  for (const answer of [timeout, () => ({ status: 400, body: {} }), () => ({ status: 401, body: {} }), () => ({ status: 429, body: {} }), () => ({ status: 200, body: "<html>" }), () => ok({})]) {
    const { http, client: c } = client({ http: fakeHttp(answer), onError: () => {} });
    await session(c).context();
    assert.equal(http.calls.length, 1, String(answer));
  }
  for (const answer of [() => ({ status: 500, body: {} }), () => ({ status: 503, body: {} }), () => ({ status: 429, body: {} }), timeout]) {
    const { http, client: c } = client({ http: fakeHttp(answer), onError: () => {} });
    assert.deepEqual(await session(c).handleToolCall({ action: "track" }), UNAVAILABLE);
    assert.equal(http.calls.length, 1);
  }
});

test("a slow failure and the retry after it share timeoutMs", async () => {
  const errors = [];
  let calls = 0;
  const http = fakeHttp(() => (++calls === 1 ? new Promise((resolve) => setTimeout(() => resolve({ status: 500, body: {} }), 200)) : new Promise(() => {})));
  const { client: c } = client({ http, timeoutMs: 300, onError: (f) => errors.push(f) });
  const started = performance.now();
  assert.equal((await session(c).context()).text, "");
  const took = performance.now() - started;
  assert.ok(took >= 290 && took < 400, `took ${took} ms`);
  assert.equal(calls, 2);
  assert.deepEqual(errors.map((e) => [e.endpoint, e.error.name]), [["context", "TimeoutError"]]);
});

test("a context call that can't make its request_id fails open", async (t) => {
  t.mock.method(crypto, "randomUUID", () => { throw new Error("no random source"); });
  const errors = [];
  const { http, client: c } = client({ onError: (f) => errors.push(f) });
  assert.deepEqual(await session(c).context(), { immediate: [], conditional: [], text: "", traceId: null });
  assert.deepEqual(errors.map((e) => [e.endpoint, e.error.message]), [["context", "no random source"]]);
  assert.equal(http.calls.length, 0);
});

test("a fetch that never answers gives the fail-open result at the timeout", async (t) => {
  fakeTimers(t);
  const errors = [];
  const { client: c } = client({ http: fakeHttp(() => new Promise(() => {})), onError: (f) => errors.push(f) });
  const s = session(c);
  let settled = null;
  const pending = Promise.all([s.context(), s.handleToolCall({})]).then((value) => { settled = value; });
  await tick(t, 2999);
  assert.equal(settled, null);
  await tick(t, 1);
  await pending;
  assert.equal(settled[0].text, "");
  assert.deepEqual(settled[1], UNAVAILABLE);
  assert.deepEqual(errors.map((e) => [e.endpoint, e.error.name]).sort(), [["context", "TimeoutError"], ["tool", "TimeoutError"]]);
});

// --- the tool ---

test("the bundled definition is Appcues' GET, generic only", () => {
  const api = fixture("tool-definition.json");
  assert.deepEqual(tool(), api);
  tool().inputSchema.required.push("mutated");
  assert.deepEqual(tool(), api);
  assert.equal(tool.length, 0);
});

test("the arguments go as the model gave them, and the result comes back", async () => {
  const { http, client: c } = client({ http: fakeHttp(() => ok({ text: "Loaded.", is_error: false, extra: 1 })) });
  const s = session(c);
  const text = '{"action":"load","experience_id":"e1"}';
  assert.deepEqual(await s.handleToolCall(text, { attributes: { assistantSessionId: "as-1" } }), { text: "Loaded.", isError: false });
  assert.deepEqual(of(http.calls, "tool")[0].body, { user_id: "user-1", session_id: SID, arguments: text, attributes: { assistantSessionId: "as-1" } });
});

test("an unreadable 200 is the unavailable result", async () => {
  for (const body of ["<html>", { is_error: false }, null]) {
    const errors = [];
    const { client: c } = client({ http: fakeHttp(() => ok(body)), onError: (f) => errors.push(f) });
    assert.deepEqual(await session(c).handleToolCall({}), UNAVAILABLE);
    assert.deepEqual(errors.map((e) => [e.endpoint, e.status]), [["tool", 200]]);
  }
});

// --- turns and spans ---

test("the turn span is active in fn, so other spans nest under it; a raise marks it ERROR and is rethrown", async () => {
  exporter.reset();
  const { client: c } = client();
  const s = session(c);
  const result = await s.withTurn(async () => {
    trace.getTracer("some-framework").startSpan("framework.call").end();
    return 42;
  });
  assert.equal(result, 42);
  const [child, turn] = exporter.getFinishedSpans();
  assert.equal(child.parentSpanContext.spanId, turn.spanContext().spanId);
  assert.equal(turn.kind, SpanKind.SERVER);
  assert.equal(turn.status.code, SpanStatusCode.OK);

  exporter.reset();
  const boom = new RangeError("model failed");
  await assert.rejects(s.withTurn({ input: "hi" }, () => { throw boom; }), (error) => error === boom);
  const [failed] = exporter.getFinishedSpans();
  assert.deepEqual(failed.status, { code: SpanStatusCode.ERROR, message: "model failed" });
  assert.equal(failed.attributes["error.type"], "RangeError");
});

test("withTurn takes its options first, and they may be left out or null", async () => {
  exporter.reset();
  const { client: c } = client();
  const s = session(c);
  assert.equal(await s.withTurn({ input: "hello", metadata: { plan: "pro" } }, () => "a"), "a");
  assert.equal(await s.withTurn(null, () => "b"), "b");
  assert.equal(await s.withTurn(undefined, () => "c"), "c");
  assert.equal(await s.withTurn(() => "d"), "d");
  const [first] = exporter.getFinishedSpans();
  assert.equal(first.attributes["metadata.plan"], "pro");
  assert.match(first.attributes["gen_ai.input.messages"], /hello/);
  assert.equal(exporter.getFinishedSpans().length, 4);
  // The old order, and no function, are programming errors.
  assert.throws(() => s.withTurn(() => "e", { input: "hello" }), TypeError);
  assert.throws(() => s.withTurn({ input: "hello" }), TypeError);
});

test("startTurn starts a turn that isn't made active; its model and tool calls nest under it, and end records and ends it", async () => {
  exporter.reset();
  const { http, client: c } = client();
  const s = c.session("user-1", { sessionId: SID, groupId: "acme" });
  const turn = s.startTurn({ input: "Hi", metadata: { plan: "pro" } });
  assert.equal(trace.getActiveSpan(), undefined, "the caller's context is unchanged");
  trace.getTracer("some-framework").startSpan("framework.call").end();
  // Elsewhere: no context carries the turn.
  await new Promise((resolve) => setImmediate(resolve));
  const model = turn.startModelCall({ model: "m" });
  turn.startToolCall("lookup", { parent: model }).end({ result: "found" });
  model.end();
  await s.context({ traceparent: turn.traceparent });
  await s.handleToolCall({}, { traceparent: turn.traceparent });
  s.score("helpful", { traceId: turn.traceId, value: true });
  assert.equal(exporter.getFinishedSpans().some((span) => span.name === "invoke_agent"), false, "open until end");
  turn.end({ output: "Hello", model: "m", provider: "openai", usage: { input: 3, output: 2 } });
  await c.flush();
  const spans = Object.fromEntries(exporter.getFinishedSpans().map((span) => [span.name, span]));
  const root = spans.invoke_agent;
  assert.equal(root.kind, SpanKind.SERVER);
  assert.equal(root.status.code, SpanStatusCode.OK);
  assert.equal(root.parentSpanContext?.spanId, undefined);
  assert.equal(root.spanContext().traceId, turn.traceId);
  assert.equal(root.spanContext().spanId, turn.spanId);
  assert.match(root.attributes["gen_ai.input.messages"], /Hi/);
  assert.match(root.attributes["gen_ai.output.messages"], /Hello/);
  assert.equal(root.attributes["gen_ai.request.model"], "m");
  assert.equal(root.attributes["gen_ai.provider.name"], "openai");
  assert.equal(root.attributes["gen_ai.usage.input_tokens"], 3);
  assert.equal(root.attributes["metadata.plan"], "pro");
  assert.equal(root.attributes["appcues.group_id"], "acme");
  assert.equal(spans["chat m"].parentSpanContext.spanId, turn.spanId);
  assert.equal(spans["execute_tool lookup"].parentSpanContext.spanId, model.spanId);
  assert.notEqual(spans["framework.call"].spanContext().traceId, turn.traceId, "a span started after startTurn isn't the turn's");
  assert.equal(of(http.calls, "context")[0].body.traceparent, turn.traceparent);
  assert.equal(of(http.calls, "tool")[0].body.traceparent, turn.traceparent);
  assert.equal(of(http.calls, "score")[0].body.trace_id, turn.traceId);
});

test("a turn's end and fail count once: a second end or fail does nothing, and fail marks it ERROR", async () => {
  exporter.reset();
  const { client: c } = client();
  const s = session(c);
  // Each turn still waits for a promise when the later calls come, so its span is still open.
  let release;
  const pending = new Promise((resolve) => (release = resolve));
  const ended = s.startTurn({ input: "a" });
  ended.waitUntil(pending);
  ended.end({ output: "first" });
  ended.end({ output: "second" });
  ended.fail(new Error("late"));
  const failed = s.startTurn({ input: "b" });
  failed.waitUntil(pending);
  failed.fail(new RangeError("model failed"));
  failed.fail(new Error("again"));
  failed.end({ output: "late" });
  release();
  await c.flush();
  const [first, second] = exporter.getFinishedSpans();
  assert.equal(exporter.getFinishedSpans().length, 2);
  assert.equal(first.status.code, SpanStatusCode.OK);
  assert.match(first.attributes["gen_ai.output.messages"], /first/);
  assert.deepEqual(second.status, { code: SpanStatusCode.ERROR, message: "model failed" });
  assert.equal(second.attributes["error.type"], "RangeError");
  assert.equal(second.attributes["gen_ai.output.messages"], undefined);
});

test("startTurn's options may be left out or null; withTurn ends its turn through the same end and fail", async () => {
  exporter.reset();
  const { client: c } = client();
  const s = session(c);
  s.startTurn().end();
  s.startTurn(null).end();
  // Ended inside withTurn's function: withTurn's own end does nothing more.
  await s.withTurn({ input: "x" }, (turn) => turn.end({ output: "early" }));
  const boom = new Error("after end");
  await assert.rejects(s.withTurn((turn) => { turn.end({ output: "ok" }); throw boom; }), (error) => error === boom);
  await c.flush();
  const spans = exporter.getFinishedSpans();
  assert.equal(spans.length, 4);
  assert.match(spans[2].attributes["gen_ai.output.messages"], /early/);
  assert.equal(spans[3].status.code, SpanStatusCode.OK, "the first end counts");
});

test("track sends the trace id of the turn it is given, in or out of any turn; without one it keeps the context's", async () => {
  const { http, client: c } = client();
  const s = session(c);
  const detached = s.startTurn();
  s.track("given", {}, { turn: detached });
  s.track("none given");
  s.track("null", {}, { turn: null });
  let inner;
  await s.withTurn(async (turn) => {
    inner = turn.traceId;
    s.track("in a turn, another given", {}, { turn: detached });
    s.track("in a turn");
  });
  assert.throws(() => s.track("bad", {}, { turn: { traceId: "0af7651916cd43dd8448eb211c80319c" } }), TypeError);
  assert.throws(() => s.track("bad", {}, "turn"), TypeError);
  detached.end();
  await c.flush();
  const sent = of(http.calls, "track").map((call) => [call.body.name, call.body.trace_id]);
  assert.match(detached.traceId, /^[0-9a-f]{32}$/);
  assert.deepEqual(sent, [
    ["given", detached.traceId],
    ["none given", undefined],
    ["null", undefined],
    ["in a turn, another given", detached.traceId],
    ["in a turn", inner],
  ]);
});

test("turn and span ids are the exported ids; spans carry the SDK's scope and version", async () => {
  exporter.reset();
  const { client: c } = client();
  let ids;
  await session(c).withTurn((turn) => {
    const model = turn.startModelCall({ model: "m" });
    const call = turn.startToolCall("t", { parent: model });
    call.end();
    model.end();
    ids = [call.spanId, model.spanId, turn.spanId, turn.traceId];
  });
  const spans = exporter.getFinishedSpans();
  assert.deepEqual(spans.map((span) => span.spanContext().spanId), ids.slice(0, 3));
  for (const span of spans) {
    assert.equal(span.spanContext().traceId, ids[3]);
    assert.deepEqual(span.instrumentationScope, { name: "@appcues/agent-sdk", version, schemaUrl: undefined });
  }
});

test("turn.traceparent and span.traceparent are the real spans' W3C headers; parent takes the turn", async () => {
  exporter.reset();
  const { client: c } = client();
  let headers;
  await session(c).withTurn((turn) => {
    const model = turn.startModelCall({ model: "m" });
    // Inside the model span's context, parent: turn still nests under the turn.
    const call = trace.getTracer("t").startActiveSpan("framework", (framework) => {
      const span = turn.startToolCall("t", { parent: turn });
      framework.end();
      return span;
    });
    call.end();
    model.end();
    headers = { tool: call.traceparent, model: model.traceparent, turn: turn.traceparent };
  });
  const spans = Object.fromEntries(exporter.getFinishedSpans().map((span) => [span.name, span]));
  const header = (span) => `00-${span.spanContext().traceId}-${span.spanContext().spanId}-${span.spanContext().traceFlags.toString(16).padStart(2, "0")}`;
  assert.deepEqual(headers, { tool: header(spans["execute_tool t"]), model: header(spans["chat m"]), turn: header(spans.invoke_agent) });
  assert.match(headers.turn, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  assert.equal(spans["execute_tool t"].parentSpanContext.spanId, spans.invoke_agent.spanContext().spanId);
});

test("a span ended twice is ended once, and ending never throws", () => {
  exporter.reset();
  const { client: c } = client();
  const span = session(c).startMcpToolCall("t");
  span.end({ result: "first" });
  span.fail(new Error("late"));
  span.end({ result: "second" });
  const spans = exporter.getFinishedSpans();
  assert.equal(spans.length, 1);
  assert.equal(spans[0].attributes["gen_ai.tool.call.result"], "first");
  assert.equal(spans[0].status.code, SpanStatusCode.OK);
});

test("startMcpToolCall is on the session and carries what the MCP analytics read", async () => {
  exporter.reset();
  const { http, client: c } = client();
  const s = c.session("user-1", { sessionId: "mcp-1", groupId: "acme" });
  s.startMcpToolCall("list", { clientName: "cursor", clientVersion: "1.2.0", protocolVersion: "2025-06-18", arguments: { limit: 1 } }).end({ result: "ok" });
  const [span] = exporter.getFinishedSpans();
  assert.equal(span.name, "tools/call list");
  assert.equal(span.kind, SpanKind.SERVER);
  assert.deepEqual(span.attributes, {
    "gen_ai.operation.name": "execute_tool",
    "gen_ai.tool.name": "list",
    "gen_ai.tool.call.arguments": '{"limit":1}',
    "gen_ai.tool.call.result": "ok",
    "user.id": "user-1",
    "session.id": "mcp-1",
    "appcues.group_id": "acme",
    channel: "mcp",
    clientName: "cursor",
    "mcp.client.version": "1.2.0",
    "mcp.protocol.version": "2025-06-18",
  });
  await c.flush();
  assert.equal(http.calls.length, 0);
  // Left out when null, empty or not a string.
  exporter.reset();
  s.startMcpToolCall("list", { clientVersion: null, protocolVersion: "" }).end();
  s.startMcpToolCall("list", { clientVersion: 2 }).end();
  for (const span of exporter.getFinishedSpans()) {
    assert.equal("mcp.client.version" in span.attributes, false);
    assert.equal("mcp.protocol.version" in span.attributes, false);
  }
});

// --- no all-signal OTLP variables ---

test("the SDK never reads or sets the all-signal OTLP variables, and the README names only the trace ones", () => {
  const sources = readdirSync(new URL("../src/", import.meta.url)).map((name) => readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8"));
  for (const source of sources) assert.ok(!source.includes("OTEL_"));
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  assert.ok(!/OTEL_EXPORTER_OTLP_(HEADERS|ENDPOINT|PROTOCOL)\b/.test(readme));
});

test("README shows flush for serverless, the session per request, and that the key is for servers only", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  assert.match(readme, /await client\.flush\(\)/);
  assert.match(readme, /client\.session\(/);
  assert.doesNotMatch(readme, /updateProfile|keep the session/);
  assert.match(readme, /server/);
});

test("a write that never answers gives up at 15 seconds, so flush resolves", async (t) => {
  fakeTimers(t);
  const errors = [];
  const { client: c } = client({ http: fakeHttp(undefined, () => new Promise(() => {})), onError: (f) => errors.push(f) });
  c.identify("user-1");
  let flushed = false;
  const flushing = c.flush({ timeoutMs: 20_000 }).then(() => { flushed = true; });
  await tick(t, 14_999);
  assert.equal(flushed, false);
  await tick(t, 1);
  await flushing;
  assert.deepEqual(errors.map((e) => [e.endpoint, e.error.name]), [["identify", "TimeoutError"]]);
});

test("a null or malformed trace or span id sends nothing and tells onError once; left out, the score is on the session", async () => {
  const errors = [];
  const { http, client: c } = client({ onError: (f) => errors.push(f) });
  const s = session(c);
  const TRACE = "0af7651916cd43dd8448eb211c80319c";
  const bad = [
    { traceId: null },
    { traceId: TRACE, spanId: null },
    { traceId: "0".repeat(32) },
    { traceId: TRACE, spanId: "0".repeat(16) },
    { traceId: TRACE.toUpperCase() },
    { traceId: TRACE.slice(1) },
    { traceId: 42 },
    { spanId: "00f067aa0ba902b7" },
  ];
  for (const ids of bad) assert.doesNotThrow(() => s.score("helpful", { ...ids, value: 1 }), JSON.stringify(ids));
  s.score("helpful", { value: 1 });
  s.score("helpful", { traceId: undefined, value: 1 });
  s.score("helpful", { traceId: TRACE, spanId: "00f067aa0ba902b7", value: 1 });
  await c.flush();
  assert.deepEqual(errors.map((e) => [e.endpoint, e.status]), bad.map(() => ["score", null]));
  assert.match(errors[0].error.message, /traceId is null/);
  assert.match(errors.at(-1).error.message, /spanId needs a traceId/);
  const sent = of(http.calls, "score").map((call) => call.body);
  assert.deepEqual(sent.map((body) => [body.trace_id, body.span_id]), [[undefined, undefined], [undefined, undefined], [TRACE, "00f067aa0ba902b7"]]);
  // Name and value problems still throw.
  assert.throws(() => s.score("", { traceId: null, value: 1 }), TypeError);
  assert.throws(() => s.score("helpful", { traceId: null }), TypeError);
});

test("every metadata key is kept, as [a-zA-Z0-9_] of up to 64 characters; a later call updates a key", async () => {
  exporter.reset();
  const keys = (from, to) => Object.fromEntries(Array.from({ length: to - from }, (_, i) => [`k${String(from + i).padStart(3, "0")}`, from + i]));
  const { client: c } = client();
  await session(c).withTurn((turn) => {
    turn.record({ metadata: keys(0, 60) });
    turn.record({ metadata: { k000: "updated", "a.b c!": 1, ["x".repeat(70)]: true } });
    // Two keys that become the same: the later in sorted order wins.
    turn.record({ metadata: { "z-1": "dash", z_1: "underscore" } });
    const call = turn.startToolCall("t", { metadata: keys(0, 40) });
    call.end({ metadata: keys(40, 80) });
  });
  const [call, turn] = exporter.getFinishedSpans();
  const metadata = (span) => Object.keys(span.attributes).filter((key) => key.startsWith("metadata."));
  assert.equal(metadata(call).length, 80);
  assert.equal(turn.attributes["metadata.k000"], "updated");
  assert.equal(turn.attributes["metadata.k059"], 59);
  assert.equal(turn.attributes["metadata.a_b_c_"], 1);
  assert.equal(turn.attributes[`metadata.${"x".repeat(64)}`], true);
  assert.equal(turn.attributes["metadata.z_1"], "underscore");
  for (const key of metadata(turn)) assert.match(key, /^metadata\.[a-zA-Z0-9_]{1,64}$/);
});

test("values go as given, however large: no cut and no truncated flag", async () => {
  exporter.reset();
  const { client: c } = client();
  const long = "x".repeat(70_000);
  const messages = Array.from({ length: 2000 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `${i}: ${"y".repeat(100)}` }));
  await session(c).withTurn({ input: long }, (turn) => {
    turn.startModelCall({ model: "m", input: messages }).end({ output: long });
    turn.startToolCall("t", { arguments: { q: long } }).end({ result: long, metadata: { note: "n".repeat(1000) } });
    turn.startToolCall("failed").fail(new Error(long));
    turn.record({ output: long });
  });
  const spans = Object.fromEntries(exporter.getFinishedSpans().map((span) => [span.name, span]));
  assert.deepEqual(JSON.parse(spans["chat m"].attributes["gen_ai.input.messages"]), messages);
  assert.equal(spans["chat m"].attributes["gen_ai.output.messages"], long);
  assert.equal(spans["execute_tool t"].attributes["gen_ai.tool.call.arguments"], JSON.stringify({ q: long }));
  assert.equal(spans["execute_tool t"].attributes["gen_ai.tool.call.result"], long);
  assert.equal(spans["execute_tool t"].attributes["metadata.note"], "n".repeat(1000));
  assert.equal(spans["execute_tool failed"].status.message, long);
  assert.equal(JSON.parse(spans.invoke_agent.attributes["gen_ai.input.messages"])[0].parts[0].content, long);
  assert.equal(JSON.parse(spans.invoke_agent.attributes["gen_ai.output.messages"])[0].parts[0].content, long);
  for (const span of Object.values(spans)) assert.ok(!("truncated" in span.attributes), span.name);
});

test("an object referenced twice is written twice; only a reference to an ancestor is a cycle; Maps, Sets and BigInts are kept", async () => {
  exporter.reset();
  const addr = { city: "Paris" };
  const looped = { name: "loop" };
  looped.self = looped;
  looped.list = [looped, addr];
  const { client: c } = client();
  await session(c).withTurn((turn) => {
    turn.startToolCall("shared", { arguments: { from: addr, to: addr, both: [addr, addr] } }).end();
    turn.startToolCall("loop", { arguments: looped }).end();
    turn.startToolCall("kinds", { arguments: { map: new Map([["a", 1]]), set: new Set(["s"]), big: 10n, when: new Date(0) } }).end();
  });
  const args = (name) => JSON.parse(exporter.getFinishedSpans().find((s) => s.name === `execute_tool ${name}`).attributes["gen_ai.tool.call.arguments"]);
  assert.deepEqual(args("shared"), { from: { city: "Paris" }, to: { city: "Paris" }, both: [{ city: "Paris" }, { city: "Paris" }] });
  assert.deepEqual(args("loop"), { name: "loop", self: "[Circular]", list: ["[Circular]", { city: "Paris" }] });
  assert.deepEqual(args("kinds"), { map: { a: 1 }, set: ["s"], big: "10", when: "1970-01-01T00:00:00.000Z" });
});

// --- input checks and fail-open edges ---

test("a user id goes in the body as given, never in the path", async () => {
  const { http, client: c } = client();
  c.identify("user 1/é?x#y");
  await c.flush();
  assert.equal(http.calls[0].url, "http://api.test/v1/agent/identify");
  assert.equal(http.calls[0].body.user_id, "user 1/é?x#y");
});

test("score takes a finite value, a known dataType, and a retraction with no value or label", async () => {
  const { http, client: c } = client();
  const s = session(c);
  for (const opts of [
    { value: NaN },
    { value: Infinity },
    { value: -Infinity },
    { value: 1, dataType: "numberic" },
    { retract: true, value: 1 },
    { retract: true, value: false },
    { retract: true, label: "good" },
  ]) {
    assert.throws(() => s.score("q", opts), TypeError, JSON.stringify(opts));
  }
  s.score("q", { retract: true });
  s.score("q", { value: 0.5, dataType: "numeric" });
  await c.flush();
  assert.equal(of(http.calls, "score").length, 2);
});

test("a boolean value goes as the JSON boolean, with data_type boolean; a number as the number", async () => {
  const { http, client: c } = client();
  const s = session(c);
  s.score("thumbs", { value: true, label: "up" });
  s.score("thumbs", { value: false, dataType: "boolean" });
  s.score("quality", { value: 1 });
  s.score("quality", { value: 0, dataType: "numeric", label: "bad" });
  s.score("topic", { label: "billing", dataType: "categorical" });
  await c.flush();
  const sent = of(http.calls, "score").map(({ body }) => [body.value, body.data_type, body.label]);
  assert.deepEqual(sent, [
    [true, "boolean", "up"],
    [false, "boolean", undefined],
    [1, "numeric", undefined],
    [0, "numeric", "bad"],
    [undefined, "categorical", "billing"],
  ]);
});

test("a dataType given must agree with the value and label, as Appcues checks: else score throws and sends nothing", async () => {
  const { http, client: c } = client();
  const s = session(c);
  const mismatched = [
    [{ value: 1, dataType: "boolean" }, /boolean score needs a boolean value/],
    [{ value: 0, dataType: "boolean" }, /boolean score needs a boolean value/],
    [{ label: "up", dataType: "boolean" }, /boolean score needs a boolean value/],
    [{ value: true, dataType: "numeric" }, /numeric score needs a number value/],
    [{ label: "high", dataType: "numeric" }, /numeric score needs a number value/],
    [{ value: 1, label: "billing", dataType: "categorical" }, /categorical score needs a label and no value/],
    [{ value: false, label: "no", dataType: "categorical" }, /categorical score needs a label and no value/],
    [{ value: 0.5, dataType: "categorical" }, /categorical score needs a label and no value/],
    [{ value: 1, label: "", dataType: "categorical" }, /categorical score needs a label and no value/],
  ];
  for (const [opts, message] of mismatched) assert.throws(() => s.score("q", opts), (e) => e instanceof TypeError && message.test(e.message), JSON.stringify(opts));
  // A retraction takes any dataType, as Appcues does.
  for (const dataType of ["boolean", "numeric", "categorical"]) s.score("q", { retract: true, dataType });
  await c.flush();
  assert.deepEqual(of(http.calls, "score").map(({ body }) => [body.retract, body.data_type]), [[true, "boolean"], [true, "numeric"], [true, "categorical"]]);
});

test("usage null is the same as no usage", async () => {
  exporter.reset();
  const { client: c } = client();
  await session(c).withTurn((turn) => {
    turn.record({ usage: null, output: "hi" });
    turn.startToolCall("t").end({ usage: null });
  });
  const [call, turn] = exporter.getFinishedSpans();
  assert.ok("gen_ai.output.messages" in turn.attributes);
  assert.equal(call.status.code, SpanStatusCode.OK);
  assert.equal(turn.status.code, SpanStatusCode.OK);
});

test("a span whose attributes throw while ending still ends, and nothing throws", async () => {
  exporter.reset();
  const { client: c } = client();
  const throwing = { get k() { throw new Error("bad metadata"); } };
  const badError = { get message() { throw new Error("bad error"); }, get name() { throw new Error("bad name"); } };
  const s = session(c);
  await s.withTurn((turn) => {
    turn.startToolCall("ended").end({ metadata: throwing });
    const failed = turn.startToolCall("failed");
    Object.setPrototypeOf(badError, Error.prototype);
    failed.fail(badError);
    s.startMcpToolCall("mcp").end({ metadata: throwing });
  });
  const names = exporter.getFinishedSpans().map((span) => span.name);
  assert.deepEqual(names, ["execute_tool ended", "execute_tool failed", "tools/call mcp", "invoke_agent"]);
});

test("each write's failure names its endpoint, once, with no retry: a 4xx, a 5xx and a network error", async () => {
  const errors = [];
  const answers = { identify: { status: 400, body: { message: "invalid properties" } }, group: { status: 422, body: { message: "bad" } }, track: { status: 503, body: {} } };
  const http = fakeHttp(undefined, (call) => {
    const name = Object.keys(WRITES).find((key) => call.url.endsWith(WRITES[key]));
    if (name === "score") throw new Error("socket hang up");
    return answers[name];
  });
  const { client: c } = client({ http, onError: (f) => errors.push(f) });
  c.identify("user-1");
  await c.flush();
  c.group("user-1", "group-1");
  await c.flush();
  const s = session(c);
  s.track("clicked");
  await c.flush();
  s.score("q", { value: 1 });
  await c.flush();
  assert.equal(http.calls.length, 4);
  assert.deepEqual(errors.map((f) => [f.endpoint, f.status, f.error?.message ?? null]), [
    ["identify", 400, "invalid properties"],
    ["group", 422, "bad"],
    ["track", 503, null],
    ["score", null, "socket hang up"],
  ]);
});

test("an async onError that rejects is ignored, never an unhandled rejection", async () => {
  const unhandled = [];
  const listen = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", listen);
  try {
    const http = fakeHttp(() => ({ status: 503, body: {} }), () => ({ status: 500, body: {} }));
    const { client: c } = client({ http, onError: async () => { throw new Error("hook failed"); } });
    c.identify("user-1");
    assert.equal((await session(c).context()).text, "");
    await c.flush();
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off("unhandledRejection", listen);
  }
  assert.deepEqual(unhandled, []);
});

test("a write's 4xx carries Appcues' message, at most 300 characters and never the key; other answers carry none", async () => {
  const errors = [];
  const long = `${"x".repeat(290)} key ${KEY} secret test-secret end`;
  const answers = [
    { status: 400, body: { message: long } },
    { status: 413, body: { message: `too big for ${KEY}` } },
    { status: 400, body: { error: "no message field" } },
    { status: 404, body: "not json" },
    { status: 500, body: { message: "a 5xx message is not passed on" } },
  ];
  const http = fakeHttp(undefined, () => answers.shift());
  const { client: c } = client({ http, onError: (f) => errors.push(f) });
  for (let i = 0; i < 5; i++) {
    c.identify("user-1");
    await c.flush();
  }
  assert.deepEqual(errors.map((f) => [f.endpoint, f.status]), [["identify", 400], ["identify", 413], ["identify", 400], ["identify", 404], ["identify", 500]]);
  const [first, second, ...rest] = errors.map((f) => f.error);
  assert.equal(first.message.length, 300);
  assert.equal(first.message, `${"x".repeat(290)} key [app `);
  assert.equal(second.message, "too big for [app key]");
  assert.deepEqual(rest, [null, null, null]);
  for (const f of errors) assert.ok(!String(f.error?.message).includes("test-secret"));
});

test("a write's 4xx message has every control character (C0, DEL, C1), line separator and bidi control made a space, after the key scrub and before the cut", async (t) => {
  const warned = t.mock.method(console, "warn", () => {});
  const errors = [];
  const answers = [
    { status: 400, body: { message: "a\r\nfake line\u001b[31m" } },
    { status: 400, body: { message: "tab\there\u0000nul\u007fdel\u0085nel\u009bcsi é ok" } },
    { status: 400, body: { message: "ls\u2028ps\u2029lre\u202arlo\u202epdf\u202clri\u2066pdi\u2069end\u2027\u202f\u2065\u206a kept" } },
    // 296 characters, then the key: scrubbed first, so the cut lands inside "[app key]", not the key.
    { status: 400, body: { message: `${"\n".repeat(296)}${KEY}` } },
  ];
  const http = fakeHttp(undefined, () => answers.shift());
  const { client: c } = client({ http, onError: (f) => errors.push(f) });
  for (let i = 0; i < 4; i++) {
    c.identify("user-1");
    await c.flush();
  }
  assert.deepEqual(errors.map((f) => f.error.message), [
    "a  fake line [31m",
    "tab here nul del nel csi é ok",
    "ls ps lre rlo pdf lri pdi end\u2027\u202f\u2065\u206a kept",
    `${" ".repeat(296)}[app`,
  ]);
  // The default warning gets the cleaned message too: one line, no escape sequence.
  const { client: quiet } = client({ http: fakeHttp(undefined, () => ({ status: 400, body: { message: "a\r\nfake line\u001b[31m" } })) });
  quiet.identify("user-1");
  await quiet.flush();
  const line = warned.mock.calls[0].arguments[0];
  assert.match(line, /identify request failed: status 400: a {2}fake line \[31m\./);
  assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(line));
});

test("without onError, a write's 4xx warning gives the status and Appcues' message", async (t) => {
  const warned = t.mock.method(console, "warn", () => {});
  const { client: c } = client({ http: fakeHttp(undefined, () => ({ status: 400, body: { message: "event names starting with \"appcues:\" are reserved" } })) });
  session(c).track("appcues:x");
  await c.flush();
  assert.match(warned.mock.calls[0].arguments[0], /track request failed: status 400: event names starting with "appcues:" are reserved\./);
});

test("track with the score event's name is still an ordinary track", async () => {
  const { client: c, http } = client();
  session(c).track("appcues:agent_score", { report: "weekly" });
  await c.flush();
  const [call] = http.calls;
  assert.equal(call.url, "http://api.test/v1/agent/track");
  assert.equal(call.body.name, "appcues:agent_score");
  assert.deepEqual(call.body.attributes, { report: "weekly" });
});

// --- flush and shutdown ---

test("flush waits at most timeoutMs, then resolves and tells onError how many writes are unsent, per endpoint", async (t) => {
  fakeClock(t);
  const errors = [];
  const hung = fakeHttp(undefined, () => new Promise(() => {}));
  const { client: c } = client({ http: hung, onError: (failure) => errors.push(failure) });
  c.identify("user-1");
  c.group("user-1", "group-1");
  c.identify("user-2");
  let resolved = false;
  const flushed = c.flush({ timeoutMs: 2000 }).then(() => (resolved = true));
  await tick(t, 1999);
  assert.equal(resolved, false);
  await tick(t, 1);
  await flushed;
  assert.equal(resolved, true);
  assert.deepEqual(
    errors.map(({ endpoint, status, error }) => [endpoint, status, error.message]),
    [
      ["identify", null, "flush timed out after 2000 ms with 2 identify write(s) unsent"],
      ["group", null, "flush timed out after 2000 ms with 1 group write(s) unsent"],
    ],
  );
});

test("flush and shutdown wait 15000 ms by default, and never longer", async (t) => {
  fakeClock(t);
  const hung = fakeHttp(undefined, () => new Promise(() => {}));
  for (const call of ["flush", "shutdown"]) {
    const { client: c } = client({ http: hung, onError: () => {} });
    c.identify("user-1");
    let resolved = false;
    const done = c[call]().then(() => (resolved = true));
    await tick(t, 14_999);
    assert.equal(resolved, false, call);
    await tick(t, 1);
    await done;
    assert.equal(resolved, true, call);
  }
});

test("flush and shutdown given a timeoutMs that isn't a positive number, or options that aren't an object, never throw: onError hears once per call and they wait the default time", async () => {
  const bad = [0, -1, Number.NaN, Infinity, "2000"];
  for (const call of ["flush", "shutdown"]) {
    for (const opts of [...bad.map((timeoutMs) => ({ timeoutMs })), "fast", 5]) {
      const failures = [];
      // A write held 30 ms: waiting the default 15 s, the call sees it sent.
      const { http, client: c } = client({
        http: fakeHttp(undefined, () => new Promise((resolve) => setTimeout(() => resolve(ok({ ok: true })), 30))),
        onError: (failure) => failures.push(failure),
      });
      c.identify("user-1");
      let result;
      assert.doesNotThrow(() => { result = c[call](opts); }, `${call} ${String(opts?.timeoutMs ?? opts)}`);
      await result;
      assert.equal(of(http.calls, "identify").length, 1);
      const given = typeof opts === "object" ? "a timeoutMs that isn't a positive number of milliseconds" : "options that aren't { timeoutMs? }";
      assert.deepEqual(failures.map(({ endpoint, error }) => [endpoint, error.message]), [["traces", `${call}() was given ${given}, so it waits the default 15000 ms`]]);
    }
  }
});

test("a flush with nothing in flight resolves at once and tells onError nothing", async () => {
  const errors = [];
  const { client: c } = client({ onError: (failure) => errors.push(failure) });
  await c.flush({ timeoutMs: 1 });
  await c.shutdown({ timeoutMs: 1 });
  assert.deepEqual(errors, []);
});
