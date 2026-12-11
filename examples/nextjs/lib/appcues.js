// Listen: one Appcues client per process. Next.js loads instrumentation and the routes as separate
// module graphs, so the client lives on globalThis: a module-level `const` would make two, and the
// routes' flush() wouldn't reach the span processor instrumentation registered. It's made on first
// use, when the server starts, not at import: `next build` imports the routes without the keys.
import * as Appcues from "@appcues/agent-sdk";

const KEY = Symbol.for("appcues.client");

/** @returns {import("@appcues/agent-sdk").Client} */
export function appcues() {
  globalThis[KEY] ??= Appcues.init({ appKey: process.env.APPCUES_APP_KEY });
  return globalThis[KEY];
}
