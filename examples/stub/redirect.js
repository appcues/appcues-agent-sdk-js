// Not for your app: sends the SDK's requests for Appcues' default host to APPCUES_ENDPOINT instead,
// so the examples' code stays key-only. `useStubs` sets APPCUES_ENDPOINT to the stub when no key is
// set; set it yourself to send a run with a real key to another Appcues host. Unset, nothing changes.
// It wraps the global `fetch`, which the SDK reads at each request. Loaded with `--import`, it
// applies to a server the example starts (the Next.js one).
const HOST = "https://otlp.appcues.net";
const REDIRECTED = Symbol.for("appcues.example.redirected");

export function redirectAppcues() {
  const target = process.env.APPCUES_ENDPOINT?.trim().replace(/\/+$/, "");
  if (!target || globalThis[REDIRECTED]) return;
  globalThis[REDIRECTED] = true;
  const original = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : null;
    return url?.startsWith(`${HOST}/`) ? original(target + url.slice(HOST.length), init) : original(input, init);
  };
}

redirectAppcues();
