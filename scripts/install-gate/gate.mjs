// The install gate: pack the SDK, install it with no flags into four fresh apps (no
// OpenTelemetry, OpenTelemetry JS 2.x, only @opentelemetry/api 1.10, OpenTelemetry JS 3.x) with npm
// and with pnpm, and run each.
// Also bundles the main entry for Workers and Edge. `node scripts/install-gate/gate.mjs`;
// GATE_PMS=npm limits the package managers.
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const here = fileURLToPath(new URL(".", import.meta.url));
const work = mkdtempSync(join(tmpdir(), "agent-sdk-gate-"));
const pms = (process.env.GATE_PMS ?? "npm,pnpm").split(",");
const pnpm = process.env.GATE_PNPM ?? "pnpm";

const APPS = {
  none: {},
  otel2: { "@opentelemetry/api": "~1.9.0", "@opentelemetry/sdk-trace-base": "^2.0.0", "@opentelemetry/sdk-node": "^0.223.0" },
  api110: { "@opentelemetry/api": "~1.10.0" },
  otel3: { "@opentelemetry/api": "~1.10.0", "@opentelemetry/sdk-trace": "^3.0.0", "@opentelemetry/core": "^3.0.0" },
};

const tarball = join(work, execFileSync("npm", ["pack", "--silent", "--pack-destination", work], { cwd: root, encoding: "utf8" }).trim().split("\n").pop());
let failed = false;

function run(cmd, args, cwd) {
  const [bin, ...pre] = cmd.split(" ");
  const result = spawnSync(bin, [...pre, ...args], { cwd, encoding: "utf8", shell: false });
  return { ok: result.status === 0, out: `${result.stdout}${result.stderr}` };
}

for (const pm of pms) {
  for (const [name, deps] of Object.entries(APPS)) {
    const dir = join(work, `${pm}-${name}`);
    cpSync(here, dir, { recursive: true, filter: (src) => !src.endsWith("gate.mjs") });
    // pnpm 11 stops on a dependency's unapproved build script; @opentelemetry/sdk-node's protobufjs
    // has one. That's the app's own setting, not this package's.
    if (pm === "pnpm" && name === "otel2") writeFileSync(join(dir, "pnpm-workspace.yaml"), "onlyBuiltDependencies: []\nallowBuilds:\n  protobufjs: false\n");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: `gate-${name}`, private: true, type: "module", dependencies: { ...deps, "@appcues/agent-sdk": `file:${tarball}` } }, null, 2));
    const install = run(pm === "npm" ? "npm" : pnpm, ["install"], dir);
    const warnings = install.out.split("\n").filter((line) => /warn|ERR|peer/i.test(line)).slice(0, 6);
    console.log(`${install.ok ? "ok  " : "FAIL"} ${pm} ${name}: install${warnings.length ? `\n       ${warnings.join("\n       ")}` : ""}`);
    if (!install.ok) {
      failed = true;
      console.log(install.out.split("\n").slice(-15).join("\n"));
      continue;
    }
    const app = spawnSync("node", ["run.mjs", name], { cwd: dir, encoding: "utf8" });
    process.stdout.write(`${app.stdout}${app.stderr}`.replace(/^/gm, `${pm} `));
    if (app.status !== 0) failed = true;
    if (name === "none" || name === "otel3") {
      const bundle = run(join(root, "node_modules/.bin/esbuild"), ["--bundle", "--format=esm", "--platform=neutral", "--conditions=workerd,worker,browser", "--main-fields=module,main", "--log-level=error", "--outfile=out.js", "entry.mjs"], dir);
      console.log(`${bundle.ok ? "ok  " : "FAIL"} ${pm} ${name}: the main entry bundles for Workers and Edge${bundle.ok ? "" : `\n${bundle.out}`}`);
      if (!bundle.ok) failed = true;
    }
  }
}
console.log(failed ? "gate FAILED" : "gate passed");
process.exit(failed ? 1 : 0);
