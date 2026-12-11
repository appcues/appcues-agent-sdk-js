// `@appcues/agent-sdk/tracing`: export spans to Appcues on OpenTelemetry SDK 2.x, with
// `@opentelemetry/api` 1.9 or 1.10. The main entry imports only `@opentelemetry/api`; everything
// that needs an OpenTelemetry SDK package is here.
import * as api from "@opentelemetry/api";
import { CompositePropagator, W3CBaggagePropagator, W3CTraceContextPropagator } from "@opentelemetry/core";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BasicTracerProvider, BatchSpanProcessor, type ReadableSpan, type Span, type SpanExporter, type SpanProcessor } from "@opentelemetry/sdk-trace-base";
import { asyncContextManager } from "./context.js";
import { traceExporter } from "./exporter.js";
import { APP_CONTEXT_KEY, SDK_PATHS, internals, isSdkPath, type Internal, type Tracing } from "./internal.js";
import type { Client } from "./index.js";
import type { RequestFailure } from "./types.js";
import { RESOURCE_SDK_NAME } from "./version.js";

export interface SpanProcessorOptions {
  /**
   * Whether to send a span, asked once it has ended. Default `isDefaultExportSpan`. A span in
   * another client's turn goes only to that client, whatever this says. If it throws or returns
   * something other than a boolean, the span isn't sent and `onError` hears of it. Set by the
   * first `spanProcessor` or `startTracing` call for a client.
   */
  shouldExportSpan?: (span: ReadableSpan) => boolean;
}

export interface TracingOptions extends SpanProcessorOptions {
  /** The resource's `service.name`. Default `"agent"`. */
  serviceName?: string;
}

/**
 * The default `shouldExportSpan`: a span with an attribute in the OpenTelemetry GenAI conventions
 * (a key starting `gen_ai.`), or a `user.id` or `session.id`. The SDK's own turn, model, tool and
 * MCP spans carry both; a plain HTTP or database span carries neither.
 */
export function isDefaultExportSpan(span: ReadableSpan): boolean {
  const attributes = span.attributes ?? {};
  if (Object.hasOwn(attributes, "user.id") || Object.hasOwn(attributes, "session.id")) return true;
  return Object.keys(attributes).some((key) => key.startsWith("gen_ai."));
}

const SHUT_DOWN = (caller: string) => `${caller}() was called after client.shutdown(), so it does nothing: make a new client with init()`;

const NO_CONTEXT_MANAGER =
  "startTracing() registered no context manager: this runtime has no AsyncLocalStorage (Node below 20.16, or Workers " +
  "without nodejs_compat), so a turn is active only until its first await. Pass parent and traceparent explicitly, or upgrade Node";

// What spanProcessor(client) returns when tracing can't run: a processor that does nothing.
class NoopSpanProcessor implements SpanProcessor {
  onStart(): void {}
  onEnd(): void {}
  async forceFlush(): Promise<void> {}
  async shutdown(): Promise<void> {}
}

// A client's processor exports the spans `shouldExport` accepts once they end, with one routing
// rule first: a span that starts in another client's turn (its context carries that client's app,
// which the SDK sets on a turn, its model, tool and MCP spans, and which spans started inside a
// turn inherit) goes only to that client. Other processors on the provider still see every span.
// Kept spans are held weakly, so a span that never ends is never held.
//
// The SDK's own requests (export, context, writes) run with tracing suppressed, so an
// instrumented fetch or http records no span for them. Suppression needs a context manager; for a
// provider without one, the processor also drops any span for an HTTP request to this client's
// own endpoint: the same origin and one of the SDK's own paths under the endpoint's base path.
// Every other route on that origin is sent. So an export never makes the next one.
class AppSpanProcessor implements SpanProcessor {
  readonly #kept = new WeakSet<object>();

  constructor(
    readonly appId: string,
    readonly batch: BatchSpanProcessor,
    readonly shouldExport: (span: ReadableSpan) => boolean,
    readonly report: (failure: RequestFailure) => void,
    host: string,
  ) {
    const own = parse(host);
    if (own) ENDPOINTS.set(`${own.origin}${own.base}`, own);
  }

  onStart(span: Span, parentContext: api.Context): void {
    const app = parentContext.getValue(APP_CONTEXT_KEY);
    if (app !== undefined && app !== this.appId) return;
    this.#kept.add(span);
    this.batch.onStart(span, parentContext);
  }

  onEnd(span: ReadableSpan): void {
    if (!this.#kept.delete(span)) return;
    const url = span.attributes["url.full"] ?? span.attributes["http.url"];
    if (typeof url === "string" && this.#isOwn(url)) return;
    if (!this.#accepts(span)) return;
    this.batch.onEnd(span);
  }

  // What `shouldExport` says, false when it throws or answers something other than a boolean;
  // each told.
  #accepts(span: ReadableSpan): boolean {
    let verdict: unknown;
    try {
      verdict = this.shouldExport(span);
    } catch (error) {
      this.report({ endpoint: "traces", status: null, error: new Error("shouldExportSpan threw, so the span wasn't sent", { cause: error }) });
      return false;
    }
    if (typeof verdict === "boolean") return verdict;
    this.report({ endpoint: "traces", status: null, error: new Error(`shouldExportSpan returned ${verdict === null ? "null" : typeof verdict}, not a boolean, so the span wasn't sent`) });
    return false;
  }

  // A request an SDK client with tracing makes, this one's or another's on the same provider (so
  // two clients never export each other's exports): its endpoint's origin, and one of the SDK's
  // paths under the endpoint's base path. Other routes on the same origin are not the SDK's.
  #isOwn(url: string): boolean {
    const request = parse(url);
    if (!request) return false;
    for (const own of ENDPOINTS.values()) if (request.origin === own.origin && isSdkPath(request.path, own.base)) return true;
    return false;
  }

  forceFlush(): Promise<void> {
    return this.batch.forceFlush();
  }

  shutdown(): Promise<void> {
    return this.batch.shutdown();
  }
}

// The endpoints of every client with tracing in this process, normalized (scheme and host lower
// case, a default port dropped; the base path with no trailing slash, "" for none). On globalThis,
// so the ESM and CommonJS builds share it. Strings only, one per distinct endpoint.
const ENDPOINTS_KEY = Symbol.for("@appcues/agent-sdk.endpoints");
const ENDPOINTS: Map<string, { origin: string; base: string }> = ((globalThis as Record<symbol, unknown>)[ENDPOINTS_KEY] ??= new Map()) as Map<string, { origin: string; base: string }>;

// A URL's origin, its path and its base path (the path with no trailing slash), or null for one
// that doesn't parse.
function parse(url: string): { origin: string; path: string; base: string } | null {
  try {
    const { origin, pathname } = new URL(url);
    return { origin, path: pathname, base: pathname.replace(/\/+$/, "") };
  } catch {
    return null;
  }
}

class ClientTracing implements Tracing {
  processor: AppSpanProcessor;
  provider: BasicTracerProvider | null = null;
  // The globals startTracing() registered, for unregister().
  registered = { trace: false, context: false, propagation: false };

  exporter: SpanExporter;

  constructor(internal: Internal, options: SpanProcessorOptions) {
    const { host, appId, appKey, fetch } = internal;
    this.exporter = traceExporter(`${host}${SDK_PATHS.traces}`, appKey, (failure) => internal.report(failure), fetch, undefined, () => internal.signal());
    const batch = new BatchSpanProcessor(this.exporter, { maxExportBatchSize: 128 });
    this.processor = new AppSpanProcessor(appId, batch, options.shouldExportSpan ?? isDefaultExportSpan, (failure) => internal.report(failure), host);
  }

  // The processor exports what is queued; an export it started earlier (a full batch, or its
  // timer) may still be sending, so the exporter is flushed too, even when a later export failed.
  async flush(): Promise<void> {
    try {
      await this.processor.forceFlush();
    } finally {
      await this.exporter.forceFlush?.();
    }
  }

  async shutdown(): Promise<void> {
    await (this.provider ?? this.processor).shutdown();
  }

  // So a later client can start tracing with its own key.
  unregister(): void {
    if (this.registered.trace) api.trace.disable();
    if (this.registered.context) api.context.disable();
    if (this.registered.propagation) api.propagation.disable();
    this.registered = { trace: false, context: false, propagation: false };
  }
}

// The client's tracing, made on its first use with `options`; a later call gets the same one.
function tracingOf(internal: Internal, options: SpanProcessorOptions | null | undefined): ClientTracing {
  return ((internal.tracing as ClientTracing | null) ??= new ClientTracing(internal, options ?? {}));
}

function checkOptions(opts: SpanProcessorOptions | null | undefined, caller: string): void {
  const shouldExportSpan = opts?.shouldExportSpan;
  if (shouldExportSpan != null && typeof shouldExportSpan !== "function") throw new TypeError(`${caller}(): shouldExportSpan must be a function`);
}

/**
 * A span processor exporting to Appcues' `/v1/traces` with the client's app key, in batches, the
 * spans `shouldExportSpan` accepts (default `isDefaultExportSpan`), except spans in another
 * client's turn. Add it to your own tracer provider; your other processors still get every span. The same processor every call for a client; `client.flush()` and
 * `client.shutdown()` flush and shut it down.
 */
export function spanProcessor(client: Client, opts: SpanProcessorOptions = {}): SpanProcessor {
  const internal = internals(client, "spanProcessor");
  checkOptions(opts, "spanProcessor");
  if (internal.disabled) return new NoopSpanProcessor();
  if (internal.closed) {
    internal.report({ endpoint: "traces", status: null, error: new Error(SHUT_DOWN("spanProcessor")) });
    return new NoopSpanProcessor();
  }
  return tracingOf(internal, opts).processor;
}

/**
 * For an app with no tracer provider: register a global one that exports to Appcues, and return
 * `true` (also when this client already started one). If another provider is already registered,
 * register nothing, tell `onError` (`endpoint: "traces"`) and return `false`: add
 * `spanProcessor(client)` to that provider instead. Never throws for a client, except a `TypeError` for a `shouldExportSpan` that isn't a function.
 */
export function startTracing(client: Client, opts: TracingOptions = {}): boolean {
  const internal = internals(client, "startTracing");
  checkOptions(opts, "startTracing");
  if (internal.disabled) return false;
  if (internal.closed) {
    internal.report({ endpoint: "traces", status: null, error: new Error(SHUT_DOWN("startTracing")) });
    return false;
  }
  const tracing = tracingOf(internal, opts);
  if (tracing.provider) return true;
  const provider = new BasicTracerProvider({
    resource: resourceFromAttributes({ "service.name": opts?.serviceName ?? "agent", "appcues.sdk.name": RESOURCE_SDK_NAME }),
    spanProcessors: [tracing.processor],
  });
  // The API refuses a second global provider; its default no-op and proxy providers don't count.
  if (!api.trace.setGlobalTracerProvider(provider)) {
    internal.report({
      endpoint: "traces",
      status: null,
      error: new Error("Another tracer provider is registered, so startTracing() registered nothing: add spanProcessor(client) to that provider"),
    });
    return false;
  }
  tracing.provider = provider;
  // The rest of what NodeTracerProvider.register() does, on any runtime: a context manager on
  // AsyncLocalStorage where the runtime has one (else the default), and the W3C propagators.
  const manager = asyncContextManager();
  if (!manager) internal.report({ endpoint: "traces", status: null, error: new Error(NO_CONTEXT_MANAGER) });
  tracing.registered = {
    trace: true,
    context: manager ? api.context.setGlobalContextManager(manager.enable()) : false,
    propagation: api.propagation.setGlobalPropagator(new CompositePropagator({ propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()] })),
  };
  return true;
}
