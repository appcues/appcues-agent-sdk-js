// Not for your app: runs `next <command>` with the stubs standing in for each service whose key
// isn't set (see ../../stub), and the server loading ../../stub/redirect.js, which sends the SDK's
// requests to the stub. Your app runs `next start` with its keys set.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { useStubs } from "../../stub/index.js";

await useStubs("openai");
const bin = createRequire(import.meta.url).resolve("next/dist/bin/next");
const redirect = new URL("../../stub/redirect.js", import.meta.url).href;
const env = { ...process.env, NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${redirect}`].filter(Boolean).join(" ") };
const next = spawn(process.execPath, [bin, ...process.argv.slice(2)], { stdio: "inherit", env });
for (const signal of /** @type {const} */ (["SIGINT", "SIGTERM"])) process.on(signal, () => next.kill(signal));
next.on("exit", (code) => process.exit(code ?? 1));
