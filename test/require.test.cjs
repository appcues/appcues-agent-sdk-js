// The package works from CommonJS (require) and ESM (import), through its exports map.
const assert = require("node:assert/strict");
const { test } = require("node:test");

test("require loads the CommonJS build with the same API", async () => {
  const cjs = require("@appcues/agent-sdk");
  const esm = await import("@appcues/agent-sdk");
  assert.deepEqual(Object.keys(cjs).sort(), ["init", "tool"]);
  assert.deepEqual(cjs.tool(), esm.tool());
  const client = cjs.init({ appKey: "agent-app-1:secret", endpoint: "http://api.test" });
  assert.equal(client.appId, "agent-app-1");
});

test("require loads the tracing entry, and its functions take the CommonJS client", () => {
  const { init } = require("@appcues/agent-sdk");
  const tracing = require("@appcues/agent-sdk/tracing");
  assert.deepEqual(Object.keys(tracing).sort(), ["isDefaultExportSpan", "spanProcessor", "startTracing"]);
  const client = init({ appKey: "agent-app-1:secret", endpoint: "http://api.test" });
  assert.equal(tracing.spanProcessor(client), tracing.spanProcessor(client));
  assert.throws(() => tracing.spanProcessor({}), /takes the client init\(\) returned/);
});

test("the CommonJS tracing entry takes a client from the ESM build", async () => {
  const esm = await import("@appcues/agent-sdk");
  const { spanProcessor } = require("@appcues/agent-sdk/tracing");
  const client = esm.init({ appKey: "agent-app-1:secret", endpoint: "http://api.test" });
  assert.equal(typeof spanProcessor(client).onEnd, "function");
});

test("a turn from the ESM build reaches the CommonJS build's processor: both read the same app context key", async () => {
  const esm = await import("@appcues/agent-sdk");
  const { spanProcessor } = require("@appcues/agent-sdk/tracing");
  const { trace } = require("@opentelemetry/api");
  const { BasicTracerProvider } = require("@opentelemetry/sdk-trace-base");
  const exports = [];
  const fetch = async (url, init) => (exports.push(url), new Response(null, { status: 200 }));
  const client = esm.init({ appKey: "agent-app-1:secret", endpoint: "http://api.test", fetch });
  assert.equal(trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [spanProcessor(client)] })), true);
  try {
    await client.session("user-1", { sessionId: "s-1" }).withTurn(async () => {});
    await client.flush();
  } finally {
    trace.disable();
  }
  assert.deepEqual(exports, ["http://api.test/v1/traces"]);
});
