import {
  INVALID_SPAN_CONTEXT,
  SpanKind,
  SpanStatusCode,
  context,
  isSpanContextValid,
  trace,
  type Attributes,
  type Context,
  type AttributeValue,
  type Span as OtelSpan,
} from "@opentelemetry/api";
import { APP_CONTEXT_KEY } from "./internal.js";
import { SCOPE_NAME, SDK_VERSION } from "./version.js";
import type { Metadata, ModelCallOptions, Properties, RecordOptions, RequestFailure, TurnEndOptions, SpanEndOptions, ToolCallOptions, TurnOptions } from "./types.js";
import { readUsage, usageKeys } from "./usage.js";

// `record`'s parts once any promises among them have settled.
type Settled = { [K in keyof RecordOptions]?: unknown };

/** The kinds of value told of apart. Usage has its own report. */
export type UnreadableKind = "metadata" | "tools" | "value";

/** Where a turn or span tells of a problem: `onError`, through the client. */
export interface Sink {
  report(failure: RequestFailure): void;
  /** Usage the SDK can't read, by its keys. */
  unknownUsage(keys: string[]): void;
  /**
   * A value the SDK couldn't read (its toString or toJSON threw, or it nests too deep), by kind
   * (metadata, the tools list, any other value).
   */
  unreadable(kind: UnreadableKind): void;
  /**
   * An argument of the wrong shape (a tool name that isn't a non-empty string, metadata that isn't
   * an object, tools that aren't an array): left out, and told.
   */
  misuse(error: Error): void;
}

/**
 * The longest a turn waits for its promises (`waitUntil`, promise parts of `record`) once it is
 * ending. A turn still waiting then ends with what it has, with no status, and `onError` hears of
 * it, so a promise that never settles can't hold the turn, or a `flush`, forever.
 */
export const MAX_TURN_MS = 10 * 60 * 1000;

/** Who a span belongs to: set on every span the SDK starts. */
export interface Identity {
  userId: string;
  sessionId: string;
}

/** The SDK's tracer, from the global provider: the app's, or the one `startTracing` registered. */
export function tracer() {
  return trace.getTracer(SCOPE_NAME, SDK_VERSION);
}

/** `ctx` with the app the spans started in it belong to. */
export function withApp(ctx: Context, appId: string): Context {
  return ctx.setValue(APP_CONTEXT_KEY, appId);
}

/**
 * Start a span of app `appId` with these attributes (null and empty values left out), as a child
 * of `parent`, or of the active span when there is none. If starting it throws (another span
 * processor's onStart), `sink` hears why and the span is one that records nothing. A child of a
 * span that records nothing (a disabled client's turn, or one that couldn't start) records
 * nothing either.
 */
export function startSpan(name: string, kind: SpanKind, attrs: Properties, appId: string, sink: Sink, parent?: OtelSpan): OtelSpan {
  if (parent && !isSpanContextValid(parent.spanContext())) return trace.wrapSpanContext(INVALID_SPAN_CONTEXT);
  try {
    const ctx = withApp(parent ? trace.setSpan(context.active(), parent) : context.active(), appId);
    return tracer().startSpan(name, { kind, attributes: attributes(attrs) }, ctx);
  } catch (error) {
    sink.report({ endpoint: "traces", status: null, error: new Error(`starting the ${name} span threw, so it isn't recorded`, { cause: error }) });
    return trace.wrapSpanContext(INVALID_SPAN_CONTEXT);
  }
}

// A waited promise rejected because the client went away: an `AbortError` (Next.js names its own
// `ResponseAborted`), a response stream cancelled with no reason, or the OpenAI or Anthropic SDK's
// `APIUserAbortError` from a stream helper (`finalText()` and the like) whose response was cancelled.
const DISCONNECTS = new Set(["AbortError", "ResponseAborted", "APIUserAbortError"]);
// `APIUserAbortError`'s message in both SDKs. OpenAI's keeps the name `Error`, and a minifier
// renames the class, so the message is the signal that survives a minified bundle.
const USER_ABORT_MESSAGE = "Request was aborted.";

function isDisconnect(error: unknown): boolean {
  if (error == null) return true;
  try {
    const { name, message } = error as { name?: unknown; message?: unknown };
    const className = (error as { constructor?: { name?: unknown } }).constructor?.name;
    return DISCONNECTS.has(name as string) || DISCONNECTS.has(className as string) || message === USER_ABORT_MESSAGE;
  } catch {
    return false;
  }
}

// Of two failures, the one to mark the turn with: a failure outranks the client going away.
function worse(kept: { error: unknown } | null, next: { error: unknown } | null): { error: unknown } | null {
  if (next === null) return kept;
  if (kept === null || (isDisconnect(kept.error) && !isDisconnect(next.error))) return next;
  return kept;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (typeof value === "object" || typeof value === "function") && value !== null && typeof (value as { then?: unknown }).then === "function";
}

/** Mark `span` failed with `error`: status `ERROR` with its message, and `error.type`. Never throws. */
export function failSpan(span: OtelSpan, error: unknown): void {
  try {
    const isError = error instanceof Error;
    const message = isError ? error.message : error;
    span.setAttribute("error.type", isError ? (toText(error.name) ?? "Error") : "_OTHER");
    span.setStatus({ code: SpanStatusCode.ERROR, message: message == null ? undefined : toText(message) });
  } catch {
    // fail open
  }
}

/**
 * One chat turn: the `invoke_agent` span `session.withTurn` or `session.startTurn` starts. Model
 * calls and tool calls started from it are its children, and so are framework spans started
 * inside `withTurn`'s function. `end` or `fail` ends it; `withTurn` calls them for you.
 */
export class Turn {
  /** The turn's trace id, 32 hex characters, for `session.score`; null with no tracer provider. */
  readonly traceId: string | null;
  /** The turn span's id, 16 hex characters; null with no tracer provider. */
  readonly spanId: string | null;
  /**
   * The turn span as a W3C traceparent, for `context()` and `handleToolCall()` where the runtime
   * has no AsyncLocalStorage; null with no tracer provider.
   */
  readonly traceparent: string | null;
  #span: OtelSpan;
  #identity: Identity;
  #appId: string;
  #sink: Sink;
  #waits: Promise<{ error: unknown } | null>[] = [];
  // Waited promises not yet settled: none means the turn is ending now.
  #unsettled = 0;
  #ended = false;
  // The latest record() call to set each part, so a later call wins over an earlier one whose
  // promises settle after it.
  #calls = 0;
  #latest = new Map<string, number>();
  // The usage and cost of the latest call to give each, written when the turn ends: a later
  // usage replaces the whole snapshot, so no count of an earlier one is left behind.
  #usage: Properties = {};
  #cost: Properties = {};
  // For each record() call still waiting for its promises, applying the parts that resolved so
  // far: the turn's 10-minute limit ends it with what it has.
  #partials = new Set<() => void>();
  // Told of the turn's end once `end` or `fail` is called, so the client's flush can wait for it.
  #onEnding: (ending: Promise<void>) => void;
  // Set by the first `end` or `fail`: later ones do nothing.
  #closing = false;

  /** @internal */
  constructor(span: OtelSpan, identity: Identity, appId: string, sink: Sink, opts: TurnOptions = {}, onEnding: (ending: Promise<void>) => void = () => {}) {
    this.#span = span;
    this.#identity = identity;
    this.#appId = appId;
    this.#sink = sink;
    this.#onEnding = onEnding;
    ({ traceId: this.traceId, spanId: this.spanId, traceparent: this.traceparent } = ids(span));
    this.record({ input: opts.input, metadata: opts.metadata });
  }

  /**
   * End the turn, recording `opts` as `record` does (`output`, `model`, `provider`, `usage` and the
   * rest; not `input`, which the turn takes when it starts). The span ends once every promise the
   * turn waits for has settled, at most 10 minutes later. Only the first `end` or `fail` counts: a
   * later one does nothing. Never throws.
   */
  end(opts: TurnEndOptions = {}): void {
    if (this.#closing) return;
    try {
      // `input` isn't taken here: an `input` given anyway is left out.
      const { input: _input, ...rest } = (opts ?? {}) as RecordOptions;
      this.record(rest);
    } catch {
      // options that can't be read: the turn still ends
      this.#sink.unreadable("value");
    }
    this.#begin(false);
  }

  /**
   * End the turn as failed: status `ERROR` with the error's message. `error` is an Error or a
   * message. Only the first `end` or `fail` counts: a later one does nothing. Never throws.
   */
  fail(error: unknown): void {
    if (this.#closing) return;
    failSpan(this.#span, error);
    this.#begin(true);
  }

  #begin(failed: boolean): void {
    this.#closing = true;
    const ending = this.#close(failed).catch(() => {});
    try {
      this.#onEnding(ending);
    } catch {
      // fail open
    }
  }

  /** @internal */
  get otelSpan(): OtelSpan {
    return this.#span;
  }

  /**
   * Set the turn's messages and totals. Any part may be left out; a later call overrides the keys
   * it sets. `usage` and `cost` are for the whole turn; `usage` may be your SDK's usage object as
   * it came back.
   *
   * Any part may also be a promise, such as a streamed reply's final text and usage: `record`
   * returns at once, the turn waits for them as for `waitUntil`, and records what they resolve to
   * once all have settled. A rejection marks the turn `ERROR` (the client going away ends it with
   * no status) and the parts that resolved are still recorded.
   */
  record(opts: RecordOptions = {}): void {
    const entries = Object.entries(opts ?? {}).filter(([, value]) => value != null);
    const call = ++this.#calls;
    for (const [key] of entries) this.#latest.set(key, call);
    if (!entries.some(([, value]) => isThenable(value))) {
      this.#set(Object.fromEntries(entries), call);
      return;
    }
    const resolved: Settled = {};
    const apply = () => {
      if (!this.#ended) this.#set(resolved, call);
    };
    this.#partials.add(apply);
    const parts = entries.map(([key, value]) => Promise.resolve(value).then((part) => void (resolved[key as keyof Settled] = part)));
    const settling = Promise.allSettled(parts).then((results) => {
      this.#partials.delete(apply);
      let problem: { error: unknown } | null = null;
      for (const result of results) if (result.status === "rejected") problem = worse(problem, { error: result.reason });
      apply();
      if (problem !== null) throw (problem as { error: unknown }).error;
    });
    this.#wait(settling, "record() was given a promise after the turn ended: it isn't recorded");
  }

  // Set the parts `call` was the latest to give. A part that can't be read is left out and
  // reported; nothing here throws into the caller.
  #set(given: Settled, call: number): void {
    const opts: Settled = {};
    for (const [key, value] of Object.entries(given)) if (this.#latest.get(key) === call) opts[key as keyof Settled] = value;
    const sink = this.#sink;
    try {
      const attrs: Properties = {};
      if (opts.input != null) putMessage(attrs, "user", opts.input, sink);
      if (opts.output != null) putMessage(attrs, "assistant", opts.output, sink);
      if (opts.model) putString(attrs, "gen_ai.request.model", opts.model, sink);
      if (opts.provider) putString(attrs, "gen_ai.provider.name", opts.provider, sink);
      if ("usage" in opts) {
        this.#usage = {};
        putUsage(this.#usage, opts.usage, undefined, sink);
      }
      if ("cost" in opts) {
        this.#cost = {};
        putUsage(this.#cost, undefined, opts.cost as number | null | undefined, sink);
      }
      try {
        if (opts.tools != null && !Array.isArray(opts.tools)) {
          sink.misuse(new TypeError(`tools must be an array of tool names, not ${kindOf(opts.tools)}, so it was left out`));
        }
        const given: unknown[] = Array.isArray(opts.tools) ? opts.tools : [];
        const names = given.filter((tool) => typeof tool === "string");
        if (names.length < given.length) {
          const bad = given.find((tool) => typeof tool !== "string");
          sink.misuse(new TypeError(`tools must be an array of tool names, and an item was ${kindOf(bad)}, so the items that aren't strings were left out`));
        }
        const tools = [...new Set(names)];
        if (tools.length > 0) attrs.toolsUsed = tools;
      } catch {
        sink.unreadable("tools");
      }
      putMetadata(attrs, opts.metadata as Metadata | undefined, sink);
      this.#span.setAttributes(attributes(attrs));
    } catch {
      sink.unreadable("value");
    }
  }

  /**
   * Keep the turn open until `work` settles, for a reply that streams after `withTurn`'s function
   * has returned its response. The turn ends once the function and every promise given here have
   * settled. A rejection marks the turn `ERROR`, as the function throwing does, and isn't rethrown;
   * one from the client going away (an `AbortError`, or a stream cancelled with no reason) ends it
   * with no status. After the turn has ended, `onError` hears of it and the work isn't waited for.
   */
  waitUntil(work: PromiseLike<unknown>): void {
    this.#wait(work, "waitUntil() was called after the turn ended: the work isn't part of the turn");
  }

  #wait(work: PromiseLike<unknown>, late: string): void {
    if (this.#ended) {
      this.#sink.report({ endpoint: "traces", status: null, error: new Error(late) });
      Promise.resolve(work).then(undefined, () => {});
      return;
    }
    // Handle the rejection now, not when end() reaches it: the turn's function, or earlier work,
    // may still be running, and Node treats a rejection with no handler by then as unhandled.
    this.#unsettled++;
    this.#waits.push(Promise.resolve(work).then(
      () => (this.#unsettled--, null),
      (error: unknown) => (this.#unsettled--, { error }),
    ));
  }

  /** @internal Whether every promise the turn waits for has settled, so it is about to end. */
  get settled(): boolean {
    return this.#unsettled === 0;
  }

  // End the turn span once every waited promise has settled (including those added meanwhile).
  // `failed`: the turn failed, and its span is already marked.
  async #close(failed: boolean): Promise<void> {
    let problem: { error: unknown } | null = null;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const settled = (async () => {
        // A for-of over the array also visits promises pushed while an earlier one is awaited.
        for (const work of this.#waits) {
          // A failure outranks the client going away, whichever came first.
          problem = worse(problem, await work);
        }
        // Drained: from here, work given to the turn is refused and reported, never left unawaited.
        this.#ended = true;
      })();
      if (this.#waits.length > 0) {
        const limit = new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, MAX_TURN_MS);
          // The limit alone never keeps a process alive.
          (timer as { unref?: () => void }).unref?.();
        });
        await Promise.race([settled, limit]);
      }
      if (timedOut) for (const apply of this.#partials) apply();
      this.#ended = true;
      if (timedOut) {
        this.#sink.report({ endpoint: "traces", status: null, error: new Error(`a turn waited ${MAX_TURN_MS / 60000} minutes for its promises (waitUntil, or record's) and was ended with what it had`) });
      } else if (!failed) {
        const found = problem as { error: unknown } | null;
        if (found === null) this.#span.setStatus({ code: SpanStatusCode.OK });
        else if (!isDisconnect(found.error)) failSpan(this.#span, found.error);
      }
    } catch {
      // fail open: the span still ends
    } finally {
      clearTimeout(timer);
      this.#ended = true;
      try {
        this.#span.setAttributes(attributes({ ...this.#usage, ...this.#cost }));
        // Another span processor's onEnd may throw: it must not reach the app.
        this.#span.end();
      } catch {
        // fail open
      }
    }
  }

  /** Start a model call span (`chat`, kind `CLIENT`). `input` is what the model was sent. */
  startModelCall(opts: ModelCallOptions | null = {}): Span {
    opts ??= {};
    const attrs: Properties = { "gen_ai.operation.name": "chat", "gen_ai.request.model": opts.model, "gen_ai.provider.name": opts.provider };
    putPayload(attrs, "gen_ai.input.messages", opts.input, this.#sink);
    putMetadata(attrs, opts.metadata, this.#sink);
    const name = opts.model ? `chat ${opts.model}` : "chat";
    return new Span(startSpan(name, SpanKind.CLIENT, { ...attrs, ...identityAttrs(this.#identity) }, this.#appId, this.#sink, this.#parent(opts.parent)), this.#sink);
  }

  /**
   * Start a tool call span (`execute_tool <name>`). A name that isn't a non-empty string is told
   * to `onError`, and the span is named `execute_tool`.
   */
  startToolCall(name: string, opts: ToolCallOptions | null = {}): Span {
    opts ??= {};
    const named = typeof name === "string" && name !== "";
    if (!named) this.#sink.misuse(new TypeError(`startToolCall takes the tool's name, a non-empty string, not ${kindOf(name)}, so the span is named execute_tool`));
    const attrs = { ...toolCallAttrs(named ? name : undefined, opts, this.#sink), "gen_ai.tool.call.id": opts.callId, ...identityAttrs(this.#identity) };
    return new Span(startSpan(named ? `execute_tool ${name}` : "execute_tool", SpanKind.INTERNAL, attrs, this.#appId, this.#sink, this.#parent(opts.parent)), this.#sink);
  }

  #parent(parent?: Span | Turn): OtelSpan {
    return parent ? parent.otelSpan : this.#span;
  }
}

/** One model call, tool call or MCP tool call: an OpenTelemetry span the SDK started. */
export class Span {
  /** 16 hex characters, for `session.score`; null with no tracer provider. */
  readonly spanId: string | null;
  readonly traceId: string | null;
  /** The span as a W3C traceparent; null with no tracer provider. */
  readonly traceparent: string | null;
  #span: OtelSpan;
  #sink: Sink;
  #ended = false;

  /** @internal */
  constructor(span: OtelSpan, sink: Sink) {
    this.#span = span;
    this.#sink = sink;
    ({ traceId: this.traceId, spanId: this.spanId, traceparent: this.traceparent } = ids(span));
  }

  /** @internal */
  get otelSpan(): OtelSpan {
    return this.#span;
  }

  /** End it. `result` (tool calls) and `output` (model calls) are sent when given. */
  end(opts: SpanEndOptions = {}): void {
    this.#finish(() => {
      const attrs: Properties = {};
      putUsage(attrs, opts.usage, opts.cost, this.#sink);
      putPayload(attrs, "gen_ai.tool.call.result", opts.result, this.#sink);
      putPayload(attrs, "gen_ai.output.messages", opts.output, this.#sink);
      putMetadata(attrs, opts.metadata, this.#sink);
      this.#span.setAttributes(attributes(attrs));
      this.#span.setStatus({ code: SpanStatusCode.OK });
    });
  }

  /** End it as failed. `error` is an Error or a message. */
  fail(error: unknown): void {
    this.#finish(() => failSpan(this.#span, error));
  }

  // Once only, and never throwing.
  #finish(set: () => void): void {
    if (this.#ended) return;
    this.#ended = true;
    // The span ends even when setting its attributes throws, and ending never throws.
    try {
      set();
    } catch {
      // fail open
    }
    try {
      this.#span.end();
    } catch {
      // fail open
    }
  }
}

// A span's ids, or nulls when it isn't recorded: with no tracer provider they are all zeros.
function ids(span: OtelSpan): { traceId: string | null; spanId: string | null; traceparent: string | null } {
  if (!span.isRecording()) return { traceId: null, spanId: null, traceparent: null };
  const { traceId, spanId, traceFlags } = span.spanContext();
  return { traceId, spanId, traceparent: `00-${traceId}-${spanId}-${(traceFlags & 0xff).toString(16).padStart(2, "0")}` };
}

export function identityAttrs(identity: Identity): Properties {
  return { "user.id": identity.userId, "session.id": identity.sessionId };
}

// Span attributes: what OpenTelemetry takes, without null and empty values.
function attributes(attrs: Properties): Attributes {
  const kept: Attributes = {};
  for (const [key, value] of Object.entries(attrs)) {
    if (value != null && value !== "") kept[key] = value as AttributeValue;
  }
  return kept;
}

/**
 * Token counts and cost, as the OpenTelemetry GenAI usage attributes. Only what is given is sent;
 * usage the SDK can't read sends no counts and tells the sink.
 */
function putUsage(status: Properties, given: unknown, cost: number | null | undefined, sink: Sink): void {
  const read = readUsage(given);
  if (read === "unknown") sink.unknownUsage(usageKeys(given));
  const usage = read === "unknown" || read === null ? {} : read;
  if (usage.input != null) status["gen_ai.usage.input_tokens"] = usage.input;
  if (usage.output != null) status["gen_ai.usage.output_tokens"] = usage.output;
  if (usage.cacheRead != null) status["gen_ai.usage.cache_read.input_tokens"] = usage.cacheRead;
  if (usage.cacheWrite != null) status["gen_ai.usage.cache_creation.input_tokens"] = usage.cacheWrite;
  if (usage.reasoning != null) status["gen_ai.usage.reasoning.output_tokens"] = usage.reasoning;
  if (cost != null) status["appcues.usage.cost_usd"] = cost;
}

export function toolCallAttrs(name: string | undefined, opts: { arguments?: unknown; metadata?: Metadata }, sink: Sink): Properties {
  const attrs: Properties = { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": name };
  putPayload(attrs, "gen_ai.tool.call.arguments", opts.arguments, sink);
  putMetadata(attrs, opts.metadata, sink);
  return attrs;
}

// `String(value)`, or undefined when that throws (a `toString` that isn't a function, say).
function stringOf(value: unknown): string | undefined {
  try {
    return String(value);
  } catch {
    return undefined;
  }
}

function putString(attrs: Properties, key: string, value: unknown, sink: Sink): void {
  const text = stringOf(value);
  if (text === undefined) sink.unreadable("value");
  else attrs[key] = text;
}

// The turn's prompt or reply, as one GenAI message.
function putMessage(attrs: Properties, role: "user" | "assistant", value: unknown, sink: Sink): void {
  const text = stringOf(value);
  if (text === undefined) {
    sink.unreadable("value");
    return;
  }
  attrs[role === "user" ? "gen_ai.input.messages" : "gen_ai.output.messages"] = JSON.stringify([{ role, parts: [{ type: "text", content: text }] }]);
}

// Customer metadata, sent as `metadata.<key>` so it can never replace a `gen_ai.*` or status
// attribute. Keys are cut to 64 characters with anything outside [a-zA-Z0-9_] replaced by `_`: the
// keys Appcues' analytics can filter and group by. Two keys that become the same keep the value of
// the later one in sorted order, the same in every SDK. A value is a string, a number or a
// boolean. Anything else is sent as its JSON text, so no value adds JSON paths (which would read
// as more keys).
const MAX_METADATA_KEY = 64;

function putMetadata(attrs: Properties, metadata: Metadata | undefined, sink: Sink): void {
  if (metadata == null) return;
  if (typeof metadata !== "object" || Array.isArray(metadata)) {
    sink.misuse(new TypeError(`metadata must be an object of keys and values, not ${kindOf(metadata)}, so it was left out`));
    return;
  }
  let entries: [string, unknown][];
  try {
    entries = Object.entries(metadata).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  } catch {
    sink.unreadable("metadata");
    return;
  }
  for (const [rawKey, value] of entries) {
    const key = rawKey.replace(/[^a-zA-Z0-9_]/g, "_").slice(0, MAX_METADATA_KEY);
    if (key === "" || value == null) continue;
    const sent = metadataValue(value);
    if (sent === undefined) sink.unreadable("metadata");
    else attrs[`metadata.${key}`] = sent;
  }
}

function metadataValue(value: unknown): string | number | boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return typeof value === "number" ? String(value) : toText(value);
}

// Tool arguments and results, and a model's input and output: a string as given, anything else as
// its JSON text. Sent whole: Appcues' pipeline handles oversized values. A value that can't
// be read is left out and reported.
function putPayload(attrs: Properties, key: string, value: unknown, sink: Sink): void {
  if (value == null) return;
  const text = toText(value);
  if (text === undefined) sink.unreadable("value");
  else attrs[key] = text;
}

// A value as text: a string as is, anything else as its JSON text, else `String(value)`; undefined
// when neither can be made (a throwing toString or toJSON, or nesting too deep for either).
function toText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(plain(value, [])) ?? String(value);
  } catch {
    return stringOf(value);
  }
}

// What JSON.stringify can write, for whatever a model loop passes: a BigInt as its digits, a Map as
// an object, a Set as a list, and a reference back to an enclosing object as "[Circular]". Only
// ancestors count as a cycle, so an object referenced twice side by side is written twice.
function plain(value: unknown, ancestors: object[]): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value === null || typeof value !== "object") return value;
  const toJSON = (value as { toJSON?: unknown }).toJSON;
  if (typeof toJSON === "function") {
    const json: unknown = toJSON.call(value);
    if (json !== value) return plain(json, ancestors);
  }
  if (ancestors.includes(value)) return "[Circular]";
  ancestors.push(value);
  try {
    if (value instanceof Map) return Object.fromEntries([...value].map(([k, v]) => [String(k), plain(v, ancestors)]));
    if (value instanceof Set) return [...value].map((v) => plain(v, ancestors));
    if (Array.isArray(value)) return value.map((v) => plain(v, ancestors));
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v, ancestors)]));
  } finally {
    ancestors.pop();
  }
}

// What a wrong-shaped argument is, for the message: its type, never its value (it may be private).
export function kindOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  const type = typeof value;
  return type === "undefined" ? "undefined" : /^[aeiou]/.test(type) ? `an ${type}` : `a ${type}`;
}
