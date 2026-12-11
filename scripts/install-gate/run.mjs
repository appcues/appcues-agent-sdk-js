// Runs inside a fixture app the gate installed the packed SDK into. `node run.mjs <app>`, where
// <app> is none, otel2, api110 or otel3. Prints one line per check and exits 1 if any failed.
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const app = process.argv[2];
const requests = [];
const server = createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    requests.push(req.url);
    res.setHeader("content-type", "application/json");
    res.end(req.url.endsWith("/agent/context") ? JSON.stringify({ items: [{ type: "immediate", id: "i1", body: "Hello" }], state: null }) : "{}");
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const endpoint = `http://127.0.0.1:${server.address().port}`;

let failed = false;
function check(name, ok, detail = "") {
  console.log(`${ok ? "ok  " : "FAIL"} ${app}: ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) failed = true;
}

const errors = [];
const { init } = await import("@appcues/agent-sdk");
const client = init({ appKey: "app-1:secret", endpoint, onError: (f) => errors.push(`${f.endpoint} ${f.status ?? f.error?.message}`) });
const session = client.session("user-1", { sessionId: "session-1" });
const context = await session.context({});
check("main entry: a context call reaches the stub", requests.includes("/v1/agent/context") && context.text.includes("Hello"), JSON.stringify(context.text));

const require = createRequire(import.meta.url);

// The @opentelemetry/api version the SDK loads (its package.json isn't exported, so found from its
// main file; resolved from the SDK, since pnpm doesn't link an auto-installed peer at the app's root).
function apiVersion() {
  const fromSdk = createRequire(require.resolve("@appcues/agent-sdk"));
  for (let dir = dirname(fromSdk.resolve("@opentelemetry/api")); dir !== dirname(dir); dir = dirname(dir)) {
    const file = join(dir, "package.json");
    if (existsSync(file) && JSON.parse(readFileSync(file, "utf8")).name === "@opentelemetry/api") return JSON.parse(readFileSync(file, "utf8")).version;
  }
  return "unknown";
}
check("main entry loads from CommonJS", typeof require("@appcues/agent-sdk").init === "function");

async function turnReachesTraces(label) {
  await session.withTurn({ input: "hi" }, async () => {});
  await client.flush();
  check(label, requests.includes("/v1/traces"), `errors: ${JSON.stringify(errors)}`);
}

if (app === "none") {
  const tracing = await import("@appcues/agent-sdk/tracing");
  check("the tracing entry imports", typeof tracing.startTracing === "function");
  // npm and pnpm 11 install @opentelemetry/api 1.9 here; pnpm 10 installs the newest the peer range allows (1.10).
  const version = apiVersion();
  check(`startTracing registers a provider (api ${version})`, tracing.startTracing(client, { serviceName: "gate" }) === true, JSON.stringify(errors));
  await turnReachesTraces("a turn's span is exported to the stub");
  check("tracing entry loads from CommonJS", typeof require("@appcues/agent-sdk/tracing").spanProcessor === "function");
} else if (app === "otel2") {
  const { NodeSDK } = await import("@opentelemetry/sdk-node");
  const { spanProcessor } = await import("@appcues/agent-sdk/tracing");
  const sdk = new NodeSDK({ serviceName: "gate", spanProcessors: [spanProcessor(client)], instrumentations: [] });
  sdk.start();
  await turnReachesTraces("spanProcessor(client) on the app's NodeSDK exports a turn's span to the stub");
  await sdk.shutdown();
} else if (app === "api110") {
  const version = apiVersion();
  check("the app has @opentelemetry/api 1.10", version.startsWith("1.10."), version);
  const { startTracing } = await import("@appcues/agent-sdk/tracing");
  check("startTracing registers a provider", startTracing(client, { serviceName: "gate" }) === true, JSON.stringify(errors));
  await turnReachesTraces("a turn's span is exported to the stub");
} else if (app === "otel3") {
  const { TracerProvider } = await import("@opentelemetry/sdk-trace");
  const { trace } = await import("@opentelemetry/api");
  trace.setGlobalTracerProvider(new TracerProvider());
  let traceId = null;
  await session.withTurn({ input: "hi" }, async (turn) => {
    traceId = turn.traceId;
  });
  check("main entry: withTurn makes a span on the app's 3.x provider", typeof traceId === "string" && traceId.length === 32);
  // A provider on OpenTelemetry JS 3.x isn't supported yet; the tracing entry still imports, and
  // startTracing registers nothing over the app's provider.
  const tracing = await import("@appcues/agent-sdk/tracing");
  check("the tracing entry imports", typeof tracing.startTracing === "function");
  const before = errors.length;
  const started = tracing.startTracing(client);
  const reported = errors.slice(before);
  check("startTracing returns false over the app's provider and tells onError", started === false && reported.length === 1 && reported[0].includes("Another tracer provider"), reported.join("; ").slice(0, 160));
}

await client.shutdown();
server.close();
process.exit(failed ? 1 : 0);
