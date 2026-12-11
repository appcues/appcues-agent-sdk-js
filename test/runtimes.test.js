// The SDK runs wherever `fetch` exists. A child process with Node's http modules blocked runs
// a turn, context and an export, for the ESM and the CommonJS build; and a browser bundle of the
// package imports no Node built-in.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { build } from "esbuild";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BLOCKED = ["http", "https", "http2", "net", "tls"];

const received = [];
const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const raw = Buffer.concat(chunks);
    const body = req.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw;
    received.push({ path: req.url, body: body.toString("latin1") });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(req.url === "/v1/agent/context" ? JSON.stringify({ items: [{ id: "A", type: "immediate", body: "Body A" }], state: "s1" }) : "");
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const endpoint = `http://127.0.0.1:${server.address().port}`;
after(() => {
  server.closeAllConnections();
  server.close();
});

// The child's work, the same in both builds: a turn whose context call carries its traceparent
// across an await, then an export. It prints what it saw.
const work = `
  const blocked = await import("node:http").then(() => false, () => true);
  const client = init({ appKey: "agent-app-1:test-secret", endpoint: process.env.ENDPOINT });
  startTracing(client, { serviceName: "runtime-check" });
  const session = client.session("user-1", { sessionId: "s-1" });
  let traceId = null;
  const context = await session.withTurn(async (turn) => {
    traceId = turn.traceId;
    await new Promise((resolve) => setTimeout(resolve, 1));
    const result = await session.context();
    turn.startToolCall("lookup").end();
    return result;
  });
  await client.shutdown();
  console.log(JSON.stringify({ blocked, traceId, text: context.text }));
`;

const esm = `
  import { register } from "node:module";
  register("data:text/javascript," + encodeURIComponent(\`
    const blocked = ${JSON.stringify(BLOCKED)};
    export async function resolve(specifier, context, next) {
      if (blocked.includes(specifier.replace(/^node:/, ""))) throw new Error("blocked: " + specifier);
      return next(specifier, context);
    }
  \`));
  const { init } = await import(${JSON.stringify(`${ROOT}dist/index.js`)});
  const { startTracing } = await import(${JSON.stringify(`${ROOT}dist/tracing.js`)});
  ${work}
`;

const cjs = `
  const Module = require("node:module");
  const load = Module._load;
  const blocked = ${JSON.stringify(BLOCKED)};
  Module._load = function (request, ...rest) {
    if (blocked.includes(request.replace(/^node:/, ""))) throw new Error("blocked: " + request);
    return load.call(this, request, ...rest);
  };
  const { init } = require(${JSON.stringify(`${ROOT}dist/cjs/index.js`)});
  const { startTracing } = require(${JSON.stringify(`${ROOT}dist/cjs/tracing.js`)});
  (async () => {
    ${work.replace('await import("node:http")', 'await Promise.resolve().then(() => require("node:http"))')}
  })();
`;

function run(args) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, args, { env: { ...process.env, ENDPOINT: endpoint } }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${error.message}\n${stderr}`));
      else resolve(JSON.parse(stdout.trim().split("\n").at(-1)));
    });
  });
}

for (const [name, args] of [
  ["ESM", ["--input-type=module", "-e", esm]],
  ["CommonJS", ["-e", cjs]],
]) {
  test(`with Node's http unavailable, withTurn, context and an export work (${name})`, async () => {
    received.length = 0;
    const out = await run(args);
    assert.equal(out.blocked, true, "node:http is blocked in the child");
    assert.match(out.traceId, /^[0-9a-f]{32}$/);
    assert.match(out.text, /Body A/);
    const contextRequest = received.find((request) => request.path === "/v1/agent/context");
    assert.ok(contextRequest, "context was posted");
    assert.match(JSON.parse(contextRequest.body).traceparent, new RegExp(`^00-${out.traceId}-[0-9a-f]{16}-0[0-9a-f]$`), "the turn crossed the await");
    const exported = received.filter((request) => request.path === "/v1/traces");
    assert.equal(exported.length, 1);
    for (const text of ["invoke_agent", "execute_tool lookup", "runtime-check"]) assert.ok(exported[0].body.includes(text), text);
  });
}

test("a browser bundle of the package (esbuild --platform=browser) imports no Node built-in", async () => {
  const nodeModules = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));
  for (const entry of ["dist/index.js", "dist/cjs/index.js", "dist/tracing.js", "dist/cjs/tracing.js"]) {
    const result = await build({
      entryPoints: [`${ROOT}${entry}`],
      bundle: true,
      platform: "browser",
      format: "esm",
      write: false,
      metafile: true,
      logLevel: "silent",
    });
    const imports = Object.values(result.metafile.inputs).flatMap((input) => input.imports.map((imported) => imported.path));
    assert.deepEqual(imports.filter((path) => nodeModules.has(path)), [], entry);
    assert.deepEqual(Object.values(result.metafile.outputs).flatMap((output) => output.imports.map((imported) => imported.path)), [], entry);
  }
});

test("the main entry bundles only @opentelemetry/api, no OpenTelemetry SDK package", async () => {
  for (const entry of ["dist/index.js", "dist/cjs/index.js"]) {
    const result = await build({ entryPoints: [`${ROOT}${entry}`], bundle: true, platform: "browser", format: "esm", write: false, metafile: true, logLevel: "silent" });
    const packages = new Set(Object.keys(result.metafile.inputs).flatMap((path) => path.match(/node_modules\/(@opentelemetry\/[^/]+)/)?.[1] ?? []));
    assert.deepEqual([...packages], ["@opentelemetry/api"], entry);
  }
});

test("npm test first checks the Node version against package.json's engines range", async () => {
  const { satisfies } = await import("../scripts/check-node.mjs");
  const range = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).engines.node;
  for (const version of ["20.16.0", "20.20.2", "22.3.0", "24.19.0", "26.0.0"]) assert.equal(satisfies(version, range), true, version);
  for (const version of ["18.20.0", "20.10.0", "21.7.0", "22.2.0"]) assert.equal(satisfies(version, range), false, version);
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.match(pkg.scripts.test, /^node scripts\/check-node\.mjs && /);
});
