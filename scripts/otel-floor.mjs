// Install the lowest OpenTelemetry versions package.json claims (the @opentelemetry/api peer floor
// and the floor of each OpenTelemetry SDK dependency), over an `npm ci`, and check they are the
// ones loaded. CI then runs the tests on them, so the oldest supported versions are tested too.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const floor = (range) => range.match(/\d+\.\d+\.\d+/)[0];
const wanted = {};
for (const deps of [pkg.peerDependencies, pkg.dependencies]) {
  for (const [name, range] of Object.entries(deps)) if (name.startsWith("@opentelemetry/")) wanted[name] = floor(range);
}
// The tests' own provider, on the same floor as the SDK packages.
wanted["@opentelemetry/sdk-trace-node"] = wanted["@opentelemetry/sdk-trace-base"];

const specs = Object.entries(wanted).map(([name, version]) => `${name}@${version}`);
console.log(`installing ${specs.join(" ")}`);
execFileSync("npm", ["install", "--no-save", "--ignore-scripts", ...specs], { stdio: "inherit" });

// The top-level copy, which the package and the tests load (some packages don't export package.json).
let wrong = 0;
for (const [name, version] of Object.entries(wanted)) {
  const installed = JSON.parse(readFileSync(new URL(`../node_modules/${name}/package.json`, import.meta.url), "utf8")).version;
  console.log(`${installed === version ? "ok  " : "FAIL"} ${name} ${installed}`);
  if (installed !== version) wrong++;
}
process.exit(wrong ? 1 : 0);
