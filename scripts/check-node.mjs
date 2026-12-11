// Run before the tests: on a Node outside the package's engines range they fail in many unrelated
// ways, so say why once instead. Usage: node scripts/check-node.mjs
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Whether `version` is in `range`: `^X.Y.Z` and `>=X.Y.Z` parts joined by `||`, the forms
// package.json's engines.node uses.
export function satisfies(version, range) {
  const parse = (text) => text.split(".").map(Number);
  const atLeast = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  const have = parse(version);
  return range.split("||").some((part) => {
    const [, op, floor] = part.trim().match(/^(\^|>=)(\d+\.\d+\.\d+)$/) ?? [];
    if (!floor) throw new Error(`can't read the engines range part "${part.trim()}"`);
    const want = parse(floor);
    return atLeast(have, want) >= 0 && (op === ">=" || have[0] === want[0]);
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const range = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).engines.node;
  if (!satisfies(process.versions.node, range)) {
    console.error(`Node ${process.versions.node} is outside this package's engines range (${range}); run the tests on a supported Node.`);
    process.exit(1);
  }
}
