// Next.js runs register() once when the server starts. The tracing setup is Node-only, like the
// routes that stream, so it loads only in the Node runtime.
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") await import("./instrumentation-node.js");
}
