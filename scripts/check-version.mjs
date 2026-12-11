// Fails unless package.json, src/version.ts and (when given) the release tag agree on the version.
// Usage: node scripts/check-version.mjs [v1.2.3]
import { readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const source = readFileSync(new URL("../src/version.ts", import.meta.url), "utf8").match(/SDK_VERSION = "([^"]+)"/)?.[1];
const tag = process.argv[2]?.replace(/^v/, "");

const problems = [];
if (source !== pkg) problems.push(`src/version.ts has ${source}, package.json has ${pkg}`);
if (tag && tag !== pkg) problems.push(`the tag is ${tag}, package.json has ${pkg}`);
if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`version ${pkg}`);
