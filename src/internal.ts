// What the tracing entry (`@appcues/agent-sdk/tracing`) needs from a client, kept off the public
// API. The key is a registered symbol, so it is the same in the ESM and CommonJS builds: an app
// that requires one entry and imports the other still gets one client.
import type { RequestFailure } from "./types.js";

/** @internal */
export const INTERNAL: unique symbol = Symbol.for("@appcues/agent-sdk.internal") as never;

/**
 * @internal The OpenTelemetry context key for the app a span belongs to. The SDK sets it to
 * the app id when it starts a turn, a model, tool or MCP span; spans started in that context
 * inherit it. A client's span processor skips a span whose context carries another client's app.
 * A registered symbol, so the ESM and CommonJS builds share it. Never a span attribute.
 */
export const APP_CONTEXT_KEY: symbol = Symbol.for("@appcues/agent-sdk.app");

/**
 * @internal Every path the SDK calls under the client's endpoint. The span processor drops spans
 * for requests to exactly these, when suppression can't reach the app's HTTP instrumentation.
 */
export const SDK_PATHS = {
  traces: "/v1/traces",
  context: "/v1/agent/context",
  tool: "/v1/agent/tools/appcues_agent_context",
  writes: { identify: "/v1/agent/identify", group: "/v1/agent/group", track: "/v1/agent/track", score: "/v1/agent/score" },
} as const;

const OWN_PATHS: readonly string[] = [SDK_PATHS.traces, SDK_PATHS.context, SDK_PATHS.tool, ...Object.values(SDK_PATHS.writes)];

/** @internal Whether `path`, under the endpoint's base path `base`, is one the SDK calls. */
export function isSdkPath(path: string, base: string): boolean {
  return path.startsWith(base) && OWN_PATHS.includes(path.slice(base.length));
}

/** @internal What `startTracing` and `spanProcessor` hold for a client. */
export interface Tracing {
  flush(): Promise<void>;
  shutdown(): Promise<void>;
  // Unregister the globals startTracing registered; runs even when shutdown() ran out of time.
  unregister(): void;
}

/** @internal */
export interface Internal {
  host: string;
  appId: string;
  appKey: string;
  fetch: typeof fetch | null;
  report(failure: RequestFailure): void;
  // Aborted when shutdown's deadline passes: the exports then sending or still to start end, so
  // the process can exit.
  signal(): AbortSignal;
  // Set by the tracing entry, the first time it is used with this client.
  tracing: Tracing | null;
  // Set by client.shutdown(): the tracing entry then sets nothing up for this client.
  closed: boolean;
  // No key, or `enabled: false`: the tracing entry sends nothing for this client.
  disabled: boolean;
}

/** @internal The client's internals, or a TypeError for anything else. */
export function internals(client: unknown, caller: string): Internal {
  const found = client != null && typeof client === "object" ? (client as { [INTERNAL]?: Internal })[INTERNAL] : undefined;
  if (!found) throw new TypeError(`${caller} takes the client init() returned`);
  return found;
}
