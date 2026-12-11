import type { Span, Turn } from "./turn.js";

/**
 * A request that did not succeed: a non-200 response (`status` set) or an error (`error` set). A
 * write's 4xx also carries Appcues' reason as `error` (its message, at most 300 characters).
 * `traces` is a span export Appcues' exporter gave up on, or `startTracing()` finding another
 * tracer provider registered.
 */
export interface RequestFailure {
  /** Where it failed: a request's endpoint, or `"init"` (no app key) or `"session"` (a bad user or session id). */
  endpoint: "identify" | "group" | "track" | "score" | "context" | "tool" | "traces" | "init" | "session";
  status: number | null;
  error: unknown;
}

export interface ClientOptions {
  /**
   * The agent app's key, `<app_id>:<secret>`. Keep it on your server. Unset, null or blank: the
   * SDK is off, silently. Malformed: off, and `onError` hears of it (never the key).
   */
  appKey?: string | null;
  /**
   * The host every request goes to. Unset, null or blank: `https://otlp.appcues.net`. EU apps set
   * `https://otlp.eu.appcues.net`. One that isn't a base URL (`http://` or `https://`, a host and an
   * optional path; no credentials, query or fragment) turns the SDK off (no host) and is reported.
   */
  endpoint?: string | null;
  /**
   * How long `context` and the tool call wait, in milliseconds: a whole number from 1 to 60000.
   * Default 3000; another value gives the default and is reported. A lower value fails open
   * sooner, but Appcues may already have given a once-only item to a call the SDK gave up on.
   */
  timeoutMs?: number | null;
  /**
   * A kill switch. Default on; `false` turns the SDK off silently, keeping the key in place; nothing
   * else is then checked or reported.
   * Anything but `true` or `false` (the string `"false"`, say) turns it off and is reported.
   */
  enabled?: boolean | null;
  /** The `fetch` every request goes through, the span exports included. Default: the global `fetch`. */
  fetch?: typeof fetch;
  /**
   * Called once for each request that fails. The SDK still fails open: your chat carries on and
   * the request is not retried. A span export is the exception: it retries a 429, 502, 503, 504 or
   * a network error within its time limit, and is reported only if it fails in the end. If it
   * throws, the SDK ignores the error. Without it, each failure is logged with `console.warn`.
   */
  onError?: (failure: RequestFailure) => void;
}

export interface FlushOptions {
  /**
   * The most `flush()` or `shutdown()` waits in all, in milliseconds. Default 15000. When it runs
   * out the call resolves, and what is still unsent goes to `onError`.
   */
  timeoutMs?: number;
}


export type Properties = Record<string, unknown>;

export interface SessionOptions {
  /** Your conversation's id, the same on every request of the conversation. Required. */
  sessionId: string;
  /** The user's group (account, company), for targeting and analytics. */
  groupId?: string | null;
}

export interface ContextOptions {
  /** The `state` the last `context()` of this conversation returned. Omit it on the first turn. */
  state?: string | null;
  /** The page the user is on. */
  url?: string | null;
  /** Set on the user profile before qualifying. */
  properties?: Properties;
  /** W3C traceparent. Default: the active span's. */
  traceparent?: string | null;
}

export interface ImmediateItem {
  id: string;
  body: string;
}

export interface ConditionalItem {
  id: string;
  condition: string | null;
}

/** The items this call gave, the text for the model, and the conversation's new state. */
export interface Context {
  immediate: ImmediateItem[];
  conditional: ConditionalItem[];
  /**
   * This call's immediate bodies and library, to add to the conversation as a message on this
   * turn. `""` when there are none.
   */
  text: string;
  /**
   * Store it with the conversation and pass it to the next `context()`. Without it Appcues gives
   * the items again every turn. On a failure, the `state` you passed.
   */
  state: string | null;
  /**
   * The trace Appcues recorded this call on: the turn's when the call ran inside one. Keep it with
   * the assistant message to `score` it later.
   */
  traceId: string | null;
}

export interface ToolCallResult {
  text: string;
  isError: boolean;
}

export interface HandleToolCallOptions {
  /** Set on a tracked event over the model's attributes. */
  attributes?: Properties;
  /** W3C traceparent. Default: the active span's. */
  traceparent?: string | null;
}

/**
 * Your own values on a turn or span, sent as `metadata.<key>` attributes. Each value is a
 * string, a number or a boolean. Anything else is sent as its JSON text.
 * Keys are limited to `[a-zA-Z0-9_]` and 64 characters (anything else becomes `_`), so Appcues can filter by them.
 * No personal data or secrets: metadata goes into analytics.
 */
export type Metadata = Record<string, unknown>;

export interface TrackOptions {
  /**
   * The turn the event belongs to: it is sent with the turn's trace id. Default: the turn whose
   * `withTurn` function is running, for this session.
   */
  turn?: Turn | null;
}

export interface ClientTrackOptions {
  /** The group (account, company) the event belongs to. */
  groupId?: string | null;
}

export interface TurnOptions {
  /** The user's message. */
  input?: string;
  metadata?: Metadata;
}

/** A value, or a promise of one. */
export type Awaitable<T> = T | PromiseLike<T>;

/**
 * What `turn.record` takes. Any field may be a promise, such as a streamed reply's final text or
 * usage: the turn then records once they settle, and ends only after that.
 */
export interface RecordOptions {
  input?: Awaitable<string | null | undefined>;
  output?: Awaitable<string | null | undefined>;
  model?: Awaitable<string | null | undefined>;
  /** Sent as `gen_ai.provider.name`, for example `openai`. */
  provider?: Awaitable<string | null | undefined>;
  /**
   * Token counts summed over the turn's model calls: the usage object your model SDK returned, as
   * it is, or the SDK's own shape (`SpanUsage`). See the README for the shapes it reads.
   */
  usage?: Awaitable<unknown>;
  /** USD cost of the whole turn, sent as `appcues.usage.cost_usd`. */
  cost?: Awaitable<number | null | undefined>;
  /** Names of the tools the turn used. */
  tools?: Awaitable<string[] | null | undefined>;
  /** Merged over the turn's metadata. */
  metadata?: Awaitable<Metadata | null | undefined>;
}

/** What `turn.end` takes: what `record` takes, but `input`, which is given when the turn starts. */
export type TurnEndOptions = Omit<RecordOptions, "input">;

export type ScoreSource = "user" | "api" | "llm_judge" | "human_review";

export interface ScoreOptions {
  /**
   * The turn the score is for: `turn.traceId`, kept with the message being rated. Leave it out to
   * score the whole session. `null` or a malformed id sends nothing and tells `onError`.
   */
  traceId?: string | null;
  /** A span inside the turn (`span.spanId`). Needs `traceId`; `null` or malformed is reported. */
  spanId?: string | null;
  /** A number, or a boolean (sent as the boolean; Appcues stores it as 1 or 0). Give `value`, `label`, or both. */
  value?: number | boolean | null;
  /** A string, such as the category of a categorical score. */
  label?: string | null;
  /**
   * Default: `boolean` for a boolean `value`, `numeric` for any other `value`, `categorical` for a
   * `label` alone. One given must agree: `boolean` needs a boolean `value`, `numeric` a number
   * `value` (not a boolean), `categorical` a `label` and no `value`; else `score` throws. A
   * retraction takes any.
   */
  dataType?: "boolean" | "numeric" | "categorical";
  /** Default `"api"`. */
  source?: ScoreSource;
  /** Who or what gave the score. Default: the session's user for source `"user"`. */
  scorer?: string | null;
  /** Free text. It is end-user text and follows the retention of prompts. */
  comment?: string | null;
  /**
   * `true` withdraws an earlier score, for example a user clearing their thumbs rating. Pass the
   * same target, name, `source` and `scorer` as that score; no `value` or `label` is needed.
   */
  retract?: boolean;
}

export interface ToolCallOptions {
  callId?: string;
  arguments?: unknown;
  metadata?: Metadata;
  /** The parent span: a span, or the turn (the default). */
  parent?: Span | Turn;
}

export interface McpToolCallOptions {
  /** The MCP client, from `clientInfo.name`. */
  clientName?: string | null;
  /** The MCP client's version, from `clientInfo.version`. Sent as `mcp.client.version`. */
  clientVersion?: string | null;
  /** The MCP protocol version the session negotiated, such as `2025-06-18`. Sent as `mcp.protocol.version`. */
  protocolVersion?: string | null;
  arguments?: unknown;
  metadata?: Metadata;
}

/** Token counts in the SDK's own shape. */
export interface SpanUsage {
  /** Input tokens, including any cache tokens (OpenTelemetry GenAI convention). */
  input?: number;
  /** Output tokens, including any reasoning tokens. */
  output?: number;
  /** Input tokens served from a provider cache. A subset of `input`. */
  cacheRead?: number;
  /** Input tokens written to a provider cache. A subset of `input`. */
  cacheWrite?: number;
  /** Output tokens spent on reasoning. A subset of `output`. */
  reasoning?: number;
}

export interface ModelCallOptions {
  model?: string;
  /** Sent as `gen_ai.provider.name` when given, for example `openai`. */
  provider?: string;
  input?: unknown;
  metadata?: Metadata;
  /** The parent span: a span, or the turn (the default). */
  parent?: Span | Turn;
}

export interface SpanEndOptions {
  /** Merged over the metadata given when the span started. */
  metadata?: Metadata;
  result?: unknown;
  output?: unknown;
  /** Your SDK's usage object for this call, or `{ input, output }`. */
  /** The usage object your model SDK returned, as it is, or the SDK's own shape (`SpanUsage`). See the README for the shapes it reads. */
  usage?: unknown;
  /** USD cost of this model call, sent as `appcues.usage.cost_usd`. */
  cost?: number;
}
