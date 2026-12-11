// The span exporter: OTLP/HTTP protobuf to Appcues over `fetch`, so it runs wherever `fetch` does
// (Node, Vercel Edge, Cloudflare Workers; a browser, for demos only). It sends exactly its own URL and key and
// never reads the OTLP environment variables. The serializer and the export queue are the
// stock ones; the transport keeps the stock exporter's retry rules.
import {
  ExporterMetrics,
  OTLPExporterBase,
  createOtlpNetworkExportDelegate,
  getSharedConfigurationDefaults,
  type ExportResponse,
  type IExporterTransport,
} from "@opentelemetry/otlp-exporter-base";
import { context, type Context } from "@opentelemetry/api";
import { ExportResultCode, type ExportResult } from "@opentelemetry/core";
import { ProtobufTraceSerializer, TraceExporterMetricsHelper } from "@opentelemetry/otlp-transformer";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace-base";
import type { RequestFailure } from "./types.js";

// One attempt's result, and the HTTP status when there was a response.
type Attempt = ExportResponse & { httpStatus: number | null };

// The stock retrying transport's rules: up to 5 retries, backing off from 1 s by 1.5x to at most
// 5 s with 20% jitter, or after the server's Retry-After, all within the export's timeout.
const RETRIES = 5;
const FIRST_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 5000;
const BACKOFF_MULTIPLIER = 1.5;
const JITTER = 0.2;
const RETRYABLE_STATUSES = [429, 502, 503, 504];
// Appcues' limit on an export's body, as sent and once inflated.
export const MAX_EXPORT_BYTES = 4_000_000;

type Report = (failure: RequestFailure) => void;

// `report` hears each export the transport gives up on, and each span too big to send alone.
// `fetchFn` defaults to the global `fetch`, read at each request.
// `signal` gives the client's shutdown signal: an export in flight when it aborts ends at once.
export function traceExporter(url: string, appKey: string, report: Report, fetchFn: typeof fetch | null = null, maxBytes = MAX_EXPORT_BYTES, signal?: () => AbortSignal): SpanExporter {
  const delegate = createOtlpNetworkExportDelegate(
    getSharedConfigurationDefaults(),
    ProtobufTraceSerializer,
    new ExporterMetrics({
      componentType: "otlp_http_span_exporter",
      metricsHelper: TraceExporterMetricsHelper,
      url,
      meterProvider: undefined,
      responseAttributesFromError: () => ({}),
    }),
    fetchTransport(url, appKey, report, fetchFn, signal),
  );
  return new SizedExporter(new OTLPExporterBase(delegate), report, maxBytes);
}

// Serialized bytes between yields to the event loop while sizing a batch.
const YIELD_EVERY_BYTES = 1_000_000;

// Sends a batch as requests that each stay under `maxBytes` encoded. Each span is sized once, alone
// (its own request envelope included, so the sum over-counts and a part never runs over), and the
// spans are packed into parts in order, yielding to the event loop as it goes so a batch of large
// spans doesn't stall the app. A span over the limit alone is dropped and reported; the rest still
// go. A batch that can't be encoded at all (spans from an OpenTelemetry 1.x provider) is reported
// too. `forceFlush` waits for every export in flight, its parts included.
class SizedExporter implements SpanExporter {
  #inner: SpanExporter;
  #report: Report;
  #maxBytes: number;
  #inFlight = new Set<Promise<void>>();

  constructor(inner: SpanExporter, report: Report, maxBytes: number) {
    this.#inner = inner;
    this.#report = report;
    this.#maxBytes = maxBytes;
  }

  export(spans: ReadableSpan[], done: (result: ExportResult) => void): void {
    // The processor exports with tracing suppressed; the parts after a yield run in that context too.
    const suppressed = context.active();
    const exporting = this.#send(spans, suppressed).then(done, (error: unknown) => done({ code: ExportResultCode.FAILED, error: error instanceof Error ? error : new Error(String(error)) }));
    this.#inFlight.add(exporting);
    void exporting.then(() => this.#inFlight.delete(exporting));
  }

  async #send(spans: ReadableSpan[], suppressed: Context): Promise<ExportResult> {
    let parts: ReadableSpan[][];
    try {
      parts = await this.#split(spans);
    } catch (error) {
      this.#report({ endpoint: "traces", status: null, error: new Error("spans could not be encoded, so they were dropped (is the tracer provider on OpenTelemetry JS 2.x?)", { cause: error }) });
      return { code: ExportResultCode.FAILED, error: error instanceof Error ? error : new Error(String(error)) };
    }
    // One request at a time; the batch failed if any part did.
    let failed: ExportResult | null = null;
    for (const part of parts) {
      const result = await new Promise<ExportResult>((resolve) => context.with(suppressed, () => this.#inner.export(part, resolve)));
      if (result.code !== ExportResultCode.SUCCESS) failed ??= result;
    }
    return failed ?? { code: ExportResultCode.SUCCESS };
  }

  async #split(spans: ReadableSpan[]): Promise<ReadableSpan[][]> {
    const parts: ReadableSpan[][] = [];
    let part: ReadableSpan[] = [];
    let partBytes = 0;
    let sinceYield = 0;
    for (const span of spans) {
      if (sinceYield >= YIELD_EVERY_BYTES) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        sinceYield = 0;
      }
      const size = ProtobufTraceSerializer.serializeRequest([span])?.byteLength ?? 0;
      sinceYield += size;
      if (size > this.#maxBytes) {
        this.#report({
          endpoint: "traces",
          status: null,
          error: new Error(`span "${span.name}" is ${size} bytes encoded, over the ${this.#maxBytes}-byte limit, so it was dropped`),
        });
        continue;
      }
      if (partBytes + size > this.#maxBytes && part.length > 0) {
        parts.push(part);
        part = [];
        partBytes = 0;
      }
      part.push(span);
      partBytes += size;
    }
    if (part.length > 0) parts.push(part);
    return parts;
  }

  async forceFlush(): Promise<void> {
    await Promise.allSettled([...this.#inFlight]);
    await this.#inner.forceFlush?.();
  }

  shutdown(): Promise<void> {
    return this.#inner.shutdown();
  }
}

export function fetchTransport(url: string, appKey: string, report: Report, fetchFn: typeof fetch | null = null, signal?: () => AbortSignal): IExporterTransport {
  return {
    async send(data: Uint8Array, timeoutMillis: number): Promise<ExportResponse> {
      const deadline = Date.now() + timeoutMillis;
      const abort = signal?.();
      // The processor runs the export with tracing suppressed. Each attempt runs in that context
      // again, since a context manager may lose it across the awaits here, and an instrumented
      // fetch would then trace the export and feed the next batch.
      const suppressed = context.active();
      const { body, encoding } = await gzip(data);
      const headers: Record<string, string> = { Authorization: `Bearer ${appKey}`, "Content-Type": "application/x-protobuf" };
      if (encoding) headers["Content-Encoding"] = encoding;
      // No request starts once the budget is spent (compressing or a retry's wait can use it up).
      const attempt = (): Promise<Attempt> => {
        const left = deadline - Date.now();
        if (left <= 0) return Promise.resolve({ status: "failure", error: new Error(`export timed out after ${timeoutMillis} ms`), httpStatus: null });
        if (abort?.aborted) return Promise.resolve({ status: "failure", error: new Error("export ended: shutdown's deadline passed"), httpStatus: null });
        return context.with(suppressed, () => post(fetchFn ?? fetch, url, headers, body, left, abort));
      };

      let backoff = FIRST_BACKOFF_MS;
      // Compressing counts against the budget too.
      let result = await attempt();
      for (let retries = RETRIES; result.status === "retryable" && retries > 0; retries--) {
        const jittered = Math.min(backoff * (1 + (Math.random() * 2 - 1) * JITTER), MAX_BACKOFF_MS);
        backoff *= BACKOFF_MULTIPLIER;
        const wait = result.retryInMillis ?? jittered;
        const left = deadline - Date.now();
        if (wait > left || abort?.aborted) break;
        // The wait ends early when shutdown's deadline passes; the next attempt then gives up.
        await new Promise<void>((resolve) => {
          const done = () => (clearTimeout(timer), abort?.removeEventListener("abort", done), resolve());
          const timer = setTimeout(done, wait);
          abort?.addEventListener("abort", done, { once: true });
        });
        result = await attempt();
      }
      // Given up on: a non-retryable answer, retries exhausted or out of time. Reported; the
      // processor still gets the result as before. The errors never carry the headers.
      // An export the SDK itself ended at shutdown isn't reported: shutdown's own report says it.
      if (result.status !== "success" && !abort?.aborted) report({ endpoint: "traces", status: result.httpStatus, error: result.error ?? new Error(`export failed with status ${result.httpStatus}`) });
      const { httpStatus: _, ...response } = result;
      return response;
    },
    shutdown() {},
  };
}

async function post(fetchFn: typeof fetch, url: string, headers: Record<string, string>, body: Uint8Array, timeoutMs: number, abort?: AbortSignal): Promise<Attempt> {
  // The request and the body read are each raced against the time left, so an attempt ends on
  // time even through a fetch that ignores the abort signal. The signal still cancels the request
  // where the fetch honors it.
  // The attempt's own controller, aborted at its timeout or by `abort`; never a signal combined
  // with the client's long-lived one, which would keep every attempt's signal alive.
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort = () => {};
  const late = new Promise<never>((_, reject) => {
    const end = (reason: unknown) => {
      controller.abort(reason);
      reject(reason);
    };
    timer = setTimeout(() => end(new DOMException(`no answer in ${timeoutMs} ms`, "TimeoutError")), timeoutMs);
    // Shutdown's deadline ends the attempt at once, even through a fetch that ignores its signal.
    onAbort = () => end(abort?.reason);
    abort?.addEventListener("abort", onAbort, { once: true });
  });
  late.catch(() => {});
  // A fetch that throws at once or doesn't return a promise is a programming error, not a network
  // one: it fails without retries.
  let sent: Promise<Response>;
  try {
    const returned: unknown = fetchFn(url, {
      method: "POST",
      headers,
      body,
      // Not followed: the body would go to another host. A redirect is a failure.
      redirect: "manual",
      signal: controller.signal,
    });
    if (returned == null || typeof (returned as { then?: unknown }).then !== "function") throw new TypeError("fetch didn't return a promise");
    sent = Promise.resolve(returned as PromiseLike<Response>);
  } catch (error) {
    clearTimeout(timer);
    abort?.removeEventListener("abort", onAbort);
    return { status: "failure", error: new Error("export request failed: the fetch function failed before sending", { cause: error }), httpStatus: null };
  }
  try {
    sent.catch(() => {}); // settled after the race is lost: nothing waits for it
    const response = await Promise.race([sent, late]);
    await Promise.race([response.arrayBuffer().catch(() => undefined), late]);
    // A browser hides a redirect it didn't follow as status 0 ("opaqueredirect"); Node gives the 3xx.
    if (response.type === "opaqueredirect") return { status: "failure", error: new Error("export was redirected"), httpStatus: null };
    const httpStatus = response.status;
    if (httpStatus >= 200 && httpStatus < 300) return { status: "success", httpStatus };
    if (RETRYABLE_STATUSES.includes(httpStatus)) {
      return { status: "retryable", retryInMillis: retryAfter(response.headers.get("retry-after")), httpStatus };
    }
    return { status: "failure", error: new Error(`export failed with status ${httpStatus}`), httpStatus };
  } catch (error) {
    // A network error (fetch's TypeError) or the timeout: retried, as by the stock transport.
    const name = (error as { name?: unknown } | null)?.name;
    if (error instanceof TypeError || name === "TimeoutError" || name === "AbortError") {
      return { status: "retryable", error: new Error("export request failed", { cause: error }), httpStatus: null };
    }
    return { status: "failure", error: new Error("export request failed", { cause: error }), httpStatus: null };
  } finally {
    clearTimeout(timer);
    abort?.removeEventListener("abort", onAbort);
  }
}

// Retry-After as milliseconds: seconds or an HTTP date.
function retryAfter(value: string | null): number | undefined {
  if (value == null) return undefined;
  const seconds = Number.parseInt(value, 10);
  if (Number.isInteger(seconds)) return seconds > 0 ? seconds * 1000 : 0;
  const delay = new Date(value).getTime() - Date.now();
  return Number.isNaN(delay) ? undefined : Math.max(delay, 0);
}

// Gzip with the runtime's CompressionStream, which Node, Edge, Workers and browsers all have;
// without it, the body goes uncompressed. A body that gzip would make larger goes uncompressed
// too, so a request never grows past the bytes the batch split kept under the limit.
async function gzip(data: Uint8Array): Promise<{ body: Uint8Array; encoding: string | null }> {
  // Not in a browser: Appcues' CORS preflight for /v1/traces doesn't allow Content-Encoding.
  if (typeof CompressionStream !== "function" || "document" in globalThis) return { body: data, encoding: null };
  try {
    const stream = new Blob([data]).stream().pipeThrough(new CompressionStream("gzip"));
    const body = new Uint8Array(await new Response(stream).arrayBuffer());
    return body.length < data.length ? { body, encoding: "gzip" } : { body: data, encoding: null };
  } catch {
    return { body: data, encoding: null };
  }
}
