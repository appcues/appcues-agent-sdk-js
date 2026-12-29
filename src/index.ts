import { INVALID_SPAN_CONTEXT, SpanKind, context, createContextKey, isSpanContextValid, trace } from "@opentelemetry/api";
import { INTERNAL, SDK_PATHS, type Internal } from "./internal.js";
import { UNAVAILABLE, contextText } from "./tool.js";
import { Span, Turn, failSpan, identityAttrs, kindOf, startSpan, toolCallAttrs, withApp, type Identity, type Sink, type UnreadableKind } from "./turn.js";
import { SDK_NAME, SDK_VERSION } from "./version.js";
import type {
  ClientOptions,
  ClientTrackOptions,
  ConditionalItem,
  Context,
  ContextOptions,
  FlushOptions,
  HandleToolCallOptions,
  ImmediateItem,
  McpToolCallOptions,
  Properties,
  RequestFailure,
  ScoreOptions,
  SessionOptions,
  ToolCallResult,
  TrackOptions,
  TurnOptions,
} from "./types.js";

const { context: CONTEXT_PATH, tool: TOOL_PATH } = SDK_PATHS;

export { tool } from "./tool.js";
export type {
  ClientOptions,
  ClientTrackOptions,
  ConditionalItem,
  Context,
  ContextOptions,
  FlushOptions,
  HandleToolCallOptions,
  ImmediateItem,
  McpToolCallOptions,
  Metadata,
  ModelCallOptions,
  Properties,
  RecordOptions,
  TurnEndOptions,
  RequestFailure,
  ScoreOptions,
  ScoreSource,
  SessionOptions,
  SpanEndOptions,
  SpanUsage,
  Awaitable,
  ToolCallOptions,
  ToolCallResult,
  TrackOptions,
  TurnOptions,
} from "./types.js";
export type { ToolDefinition, ToolInputSchema } from "./tool.js";
export type { Span, Turn } from "./turn.js";
export type { Client, Session };

const DEFAULT_HOST = "https://otlp.appcues.net";
const SCORE_SOURCES = ["user", "api", "llm_judge", "human_review"];
const SCORE_DATA_TYPES = ["numeric", "boolean", "categorical"];
const DEFAULT_TIMEOUT_MS = 3000;
const MAX_TIMEOUT_MS = 60_000;
const WRITE_TIMEOUT_MS = 15_000;
// The writes, each on its own endpoint; the endpoint's name is also what `onError` is told.
const WRITE_PATHS = SDK_PATHS.writes;
type Write = keyof typeof WRITE_PATHS;
const USER_AGENT = `${SDK_NAME}/${SDK_VERSION}`;

type Fetch = typeof fetch;

interface Config {
  // Aborted when shutdown's deadline passes: the exports, and the writes made before it, still
  // sending or queued then end, so the process can exit. A write made after it isn't tied to it.
  abort: AbortController;
  appKey: string;
  appId: string;
  host: string;
  // The global `fetch` is read at each request, so one patched later (instrumentation) is used.
  fetch: Fetch | null;
  timeoutMs: number;
  onError: ((failure: RequestFailure) => void) | null;
  // Writes (identify, group, track, score) queued or sending and not yet finished, for every session
  // of this client, each with its endpoint.
  pending: Map<Promise<void>, Write>;
  // Writes waiting for one of the `MAX_SENDING_WRITES` slots, and how many are sending.
  queued: (() => Promise<void>)[];
  sending: number;
  // Where this client's turns and spans tell of a problem.
  sink: Sink;
  // Turns whose function returned and that are waiting for their promises before they end, for
  // every session of this client, each with its end: flush waits for those whose promises have all
  // settled, shutdown for all.
  ending: Map<Promise<void>, Turn>;
  // `withTurn` functions still running, for every session of this client: shutdown waits for them,
  // so a turn whose model call is in flight still ends and is exported.
  running: Set<Promise<unknown>>;
  // No key, or `enabled: false`: every call is a no-op.
  disabled: boolean;
}

// The turn whose function is running, set in its context: `track` inside it sends its trace id.
interface ActiveTurn {
  config: Config;
  userId: string;
  sessionId: string;
  traceId: string | null;
}

const ACTIVE_TURN = createContextKey("@appcues/agent-sdk active turn");

class Client {
  /** The app id: the part of the app key before the first `:`. */
  readonly appId: string;
  #config: Config;
  /** @internal For `@appcues/agent-sdk/tracing`. */
  declare readonly [INTERNAL]: Internal;

  constructor(given: ClientOptions | null | undefined) {
    if (given != null && !isObject(given)) throw new TypeError("init takes { appKey, ...options }");
    const opts: ClientOptions = given ?? {};
    // One check per option, never a throw: each can come from the environment or a secret store.
    // With no key the SDK is off and says nothing; with one, each bad value is told.
    const problems: string[] = [];
    const key = text(opts.appKey);
    // Printable ASCII with no space: a header can't carry anything else, and fetch's error for a
    // bad header would quote the key.
    const goodKey = key !== null && /^[!-9;-~]+:[!-~]+$/.test(key);
    if (key !== "" && !goodKey) problems.push("appKey must be <app_id>:<secret> with no spaces, so the SDK is off");
    // A base URL: http(s), a host and an optional path. No user:pass@ (a request error quotes the
    // URL, and so would quote the credentials), and no query or fragment (the SDK's paths are
    // appended to it). Blank is checked before the trailing slashes go, so "/" is bad.
    const url = text(opts.endpoint);
    const goodEndpoint = url === "" || (url !== null && /^https?:\/\/[^/?#@\s]+(\/[^?#\s]*)?$/i.test(url));
    const endpoint = goodEndpoint ? (url as string).replace(/\/+$/, "") : "";
    if (!goodEndpoint) problems.push("endpoint must be an http:// or https:// URL with a host and an optional path, no credentials, query or fragment, so the SDK is off");
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const goodTimeout = Number.isInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= MAX_TIMEOUT_MS;
    if (!goodTimeout) problems.push(`timeoutMs must be a whole number of milliseconds from 1 to ${MAX_TIMEOUT_MS}, so the default ${DEFAULT_TIMEOUT_MS} is used`);
    // A kill switch fails closed: anything but true or false (the string "false", say) is off.
    const enabled = opts.enabled ?? true;
    if (typeof enabled !== "boolean") problems.push("enabled must be true or false, so the SDK is off");
    const appKey = goodKey ? (key as string) : "";
    const disabled = appKey === "" || !goodEndpoint || enabled !== true;
    // An off client has no app id, whatever key it was given.
    this.appId = disabled ? "" : appKey.slice(0, appKey.indexOf(":"));
    if (opts.fetch != null && typeof opts.fetch !== "function") throw new TypeError("fetch must be a function");
    if (opts.onError != null && typeof opts.onError !== "function") throw new TypeError("onError must be a function");
    const config: Config = {
      abort: new AbortController(),
      appKey,
      appId: this.appId,
      // A bad endpoint gets no host, never the default: a typo in an EU endpoint can't send to the US.
      host: goodEndpoint ? endpoint || DEFAULT_HOST : "",
      fetch: opts.fetch ?? null,
      timeoutMs: goodTimeout ? timeoutMs : DEFAULT_TIMEOUT_MS,
      onError: opts.onError ?? null,
      pending: new Map(),
      queued: [],
      sending: 0,
      disabled,
      sink: {
        report: (failure) => report(config, failure),
        unknownUsage: (keys) => {
          const error = new Error(`invalid usage (keys: ${keys.join(", ") || "none"}): not a shape the SDK reads, or a count that isn't a whole number, so no token counts were sent`);
          report(config, { endpoint: "traces", status: null, error });
        },
        unreadable: (kind) => {
          const what = kind === "metadata" ? "metadata" : kind === "tools" ? "the tools list" : "a value";
          report(config, { endpoint: "traces", status: null, error: new Error(`${what} given to the SDK couldn't be read (its toString or toJSON threw, or it nests too deep), so it was left out of the span`) });
        },
        misuse: (error) => report(config, { endpoint: "traces", status: null, error }),
      },
      ending: new Map(),
      running: new Set(),
    };
    this.#config = config;
    const internal: Internal = { host: config.host, appId: config.appId, appKey, fetch: config.fetch, report: (failure) => report(config, failure), signal: () => config.abort.signal, tracing: null, closed: false, disabled: config.disabled };
    Object.defineProperty(this, INTERNAL, { value: internal });
    // enabled: false is off and silent, whatever else is given; so is no key.
    if (key !== "" && enabled !== false) for (const problem of problems) report(config, { endpoint: "init", status: null, error: new Error(problem) });
  }

  /**
   * The handle for one conversation of this user: context, the tool, turns, events and scores.
   * Sends nothing, so build it on every request. `sessionId` is your conversation's id.
   */
  session(userId: string, opts: SessionOptions): Session {
    // A bad id is reported, never thrown: the session's calls then do nothing, as when disabled.
    const sessionId: unknown = isObject(opts) ? opts.sessionId : undefined;
    const bad = [typeof userId === "string" && userId !== "" ? null : "user id", typeof sessionId === "string" && sessionId !== "" ? null : "session id"].filter((what) => what !== null);
    if (bad.length > 0) {
      if (!this.#config.disabled) report(this.#config, { endpoint: "session", status: null, error: new TypeError(`session() needs ${needed(bad)}, so this session does nothing`) });
      return new Session(this.#config, typeof userId === "string" ? userId : "", typeof sessionId === "string" ? sessionId : "", null, true);
    }
    // A groupId that isn't a string is dropped, and told: the session still works.
    const groupId: unknown = (opts as SessionOptions).groupId;
    if (groupId != null && typeof groupId !== "string" && !this.#config.disabled) {
      report(this.#config, { endpoint: "session", status: null, error: new TypeError(`session() was given a groupId that is ${kindOf(groupId)}, not a string, so the session has no group`) });
    }
    return new Session(this.#config, userId, sessionId as string, present(groupId));
  }

  /**
   * Write `properties` to the user's profile, when your app decides (a login, a new chat). For
   * targeting this turn, pass `properties` to `context()` instead: they are written before it
   * qualifies. Sent in the background; `flush()` waits for it.
   */
  identify(userId: string, properties: Properties = {}): void {
    // Disabled: return before checking anything.
    if (this.#config.disabled) return;
    if (!this.#idsGiven("identify", [userId, "user id"])) return;
    write(this.#config, "identify", { user_id: userId, properties: requireProperties(properties) });
  }

  /** Write `properties` to a group (account, company) and put the user in it. Sent in the background. */
  group(userId: string, groupId: string, properties: Properties = {}): void {
    if (this.#config.disabled) return;
    if (!this.#idsGiven("group", [userId, "user id"], [groupId, "group id"])) return;
    write(this.#config, "group", { user_id: userId, group_id: groupId, properties: requireProperties(properties) });
  }

  /**
   * Record an event for a user outside a conversation: a billing webhook, a background job. Sent
   * in the background with no session or trace id. For an event in a conversation, use
   * `session.track`, which adds the session, its group and the turn.
   */
  track(userId: string, name: string, properties: Properties = {}, opts: ClientTrackOptions | null = {}): void {
    if (this.#config.disabled) return;
    const timestamp = Date.now();
    if (opts != null && !isObject(opts)) throw new TypeError("track takes (userId, name, properties, { groupId? })");
    const groupId: unknown = opts?.groupId;
    const ids: [unknown, string][] = groupId == null ? [[userId, "user id"]] : [[userId, "user id"], [groupId, "group id"]];
    const body = maybePut({ user_id: userId, name: requireString(name, "name"), attributes: requireProperties(properties) }, "group_id", groupId == null ? null : groupId);
    if (!this.#idsGiven("track", ...ids)) return;
    write(this.#config, "track", { ...body, timestamp });
  }

  // Ids are runtime data: one that isn't a non-empty string is reported, never thrown, and the
  // write sends nothing.
  #idsGiven(endpoint: Write, ...ids: [unknown, string][]): boolean {
    const bad = ids.filter(([id]) => typeof id !== "string" || id === "").map(([, what]) => what);
    if (bad.length === 0) return true;
    report(this.#config, { endpoint, status: null, error: new TypeError(`${endpoint}() needs ${needed(bad)}, so nothing was sent`) });
    return false;
  }

  /**
   * Wait for the writes in flight (`identify`, `group`, `track`, `score`), then export the spans the client's span processor
   * (from `@appcues/agent-sdk/tracing`) holds, for at most `timeoutMs` in all (default 15000).
   * A turn whose promises have all settled is waited for and exported too; one still waiting for
   * its promises (another request's stream) is not, and a later flush exports it once it ends.
   * Await it before a serverless function returns. It never rejects: when the time runs out it
   * resolves, and what it knows is still unsent goes to `onError` (a lower bound).
   */
  flush(opts: FlushOptions | null = {}): Promise<void> {
    if (this.#config.disabled) return Promise.resolve();
    const timeoutMs = flushTimeout(this.#config, "flush", opts);
    return this.#flush(Date.now() + timeoutMs, timeoutMs);
  }

  /**
   * Flush, waiting for every open turn to end, then shut down the span processor (and the provider `startTracing` registered, which
   * is unregistered so a later client can start tracing with its own key), for at most
   * `timeoutMs` in all (default 15000). It never rejects: when the time runs out it resolves,
   * and what it knows is still unsent goes to `onError` (a lower bound).
   */
  shutdown(opts: FlushOptions | null = {}): Promise<void> {
    if (this.#config.disabled) {
      this[INTERNAL].closed = true;
      return Promise.resolve();
    }
    const timeoutMs = flushTimeout(this.#config, "shutdown", opts);
    return this.#shutdown(Date.now() + timeoutMs, timeoutMs);
  }

  // Export what is ready first, so a turn of another request still streaming never holds this
  // one's spans back. Then wait for the turns that are ending (every promise they wait for has
  // settled), or with `all` (shutdown) for every withTurn function still running and every ending
  // turn, and export again. A turn from startTurn that hasn't been ended isn't known here, and
  // isn't sent.
  async #flush(deadline: number, timeoutMs: number, all = false): Promise<void> {
    const { pending, ending } = this.#config;
    const config = this.#config;
    const writes = [...pending.keys()];
    const seen = new Set(writes);
    // Shutdown: writes made after it started (by withTurn functions, or by work a turn waits for)
    // are waited for too, within the same deadline.
    const waitLate = async () => {
      const late = [...pending.keys()].filter((write) => !seen.has(write));
      for (const write of late) seen.add(write);
      if (late.length > 0 && !(await within(Promise.allSettled(late), deadline - Date.now()))) {
        reportUnsent(config, late, `shutdown timed out after ${timeoutMs} ms`);
      }
    };
    const open = [...ending];
    const tracing = this[INTERNAL].tracing;
    const exportSpans = async () => {
      try {
        await tracing?.flush();
      } catch {
        // never rejects
      }
    };
    let exported = false;
    const ready = await within(
      (async () => {
        await Promise.allSettled(writes);
        await exportSpans();
        exported = true;
      })(),
      deadline - Date.now(),
    );
    if (!ready) {
      reportUnsent(config, writes, `flush timed out after ${timeoutMs} ms`);
      if (tracing && !exported) report(config, { endpoint: "traces", status: null, error: new Error(`flush timed out after ${timeoutMs} ms before the spans were exported`) });
      return;
    }
    // Shutdown then lets the withTurn functions still running finish, so their turns are ending too.
    if (all && config.running.size > 0) {
      const running = [...config.running];
      if (!(await within(Promise.allSettled(running), deadline - Date.now()))) {
        const count = running.filter((fn) => config.running.has(fn)).length;
        report(config, { endpoint: "traces", status: null, error: new Error(`shutdown timed out after ${timeoutMs} ms with ${count} withTurn function(s) still running`) });
      }
      // Writes those functions made (track, score, identify) after shutdown started.
      await waitLate();
    }
    // Flush: the turns open when it was called that have ended since, or are ending. Shutdown:
    // every turn ending now, then those that start ending while it waits (ended by the app
    // meanwhile), until none is left or the time runs out.
    if (all) open.splice(0, open.length, ...ending);
    let turns = open.filter(([end, turn]) => all || !ending.has(end) || turn.settled).map(([end]) => end);
    const waited = new Set<Promise<void>>();
    let ended = true;
    while (turns.length > 0 && ended) {
      for (const turn of turns) waited.add(turn);
      ended = await within(Promise.allSettled(turns), deadline - Date.now());
      turns = all ? [...ending.keys()].filter((end) => !waited.has(end)) : [];
    }
    // Writes made by the work those turns waited for (turn.waitUntil, promise parts of record).
    if (all) await waitLate();
    if (waited.size === 0) return;
    const flushed = await within(exportSpans(), deadline - Date.now());
    const waiting = [...waited].filter((turn) => ending.has(turn)).length;
    // Only shutdown reports a turn still open: on a busy server another request's stream is normal.
    if (all && !ended && waiting > 0) report(config, { endpoint: "traces", status: null, error: new Error(`shutdown timed out after ${timeoutMs} ms with ${waiting} turn(s) still waiting for their promises`) });
    else if (tracing && !flushed) report(config, { endpoint: "traces", status: null, error: new Error(`flush timed out after ${timeoutMs} ms before the spans were exported`) });
  }

  async #shutdown(deadline: number, timeoutMs: number): Promise<void> {
    this[INTERNAL].closed = true;
    try {
      await this.#flush(deadline, timeoutMs, true);
      const tracing = this[INTERNAL].tracing;
      if (!tracing) return;
      const done = await within(
        tracing.shutdown().catch(() => {}),
        deadline - Date.now(),
      );
      tracing.unregister();
      if (!done) report(this.#config, { endpoint: "traces", status: null, error: new Error(`shutdown timed out after ${timeoutMs} ms before the span processor shut down`) });
    } finally {
      // Done, or the deadline has passed: end what is still sending, so nothing holds the process.
      this.#config.abort.abort(new DOMException("shutdown's deadline passed", "AbortError"));
    }
  }
}

class Session implements Identity {
  readonly userId: string;
  readonly sessionId: string;
  readonly groupId: string | null;
  #config: Config;
  // A disabled client's session, or one with a bad id: every call is a no-op.
  #off: boolean;

  /** @internal */
  constructor(config: Config, userId: string, sessionId: string, groupId: string | null, bad = false) {
    this.#config = config;
    this.userId = userId;
    this.sessionId = sessionId;
    this.groupId = groupId;
    this.#off = bad || config.disabled;
  }

  /**
   * Record an event for the user, in this session. It carries a turn's trace id: `opts.turn`'s, or
   * else, inside `withTurn`'s function for this session, that turn's. Sent in the background.
   */
  track(name: string, properties: Properties = {}, opts: TrackOptions = {}): void {
    // Off (a disabled client, or a session with a bad id): return before checking anything.
    if (this.#off) return;
    const timestamp = Date.now();
    let body: Properties = { user_id: this.userId, name: requireString(name, "name"), attributes: requireProperties(properties), session_id: this.sessionId };
    if (opts != null && !isObject(opts)) throw new TypeError("track takes (name, properties, { turn? })");
    const turn = opts?.turn;
    if (turn != null && !(turn instanceof Turn)) throw new TypeError("turn must be a turn from startTurn or withTurn");
    body = maybePut(body, "group_id", this.groupId);
    body = maybePut(body, "trace_id", turn != null ? turn.traceId : this.#activeTurnTraceId());
    write(this.#config, "track", { ...body, timestamp });
  }

  /**
   * Score a turn, one of its spans, or the whole session, and post it as one `appcues:agent_score`
   * event. A score arrives after the turn and can change, so it is attached by id: pass
   * `turn.traceId` and `span.spanId`, or the ids you stored.
   *
   * A later score with the same target, `name`, `source` and `scorer` replaces the earlier one. A
   * retraction (`retract: true`) replaces it too, and readers skip it.
   *
   * Leave `traceId` out to score the session. A `traceId` or `spanId` given as `null` (a turn that
   * wasn't traced) or malformed sends nothing and tells `onError`; it never throws.
   */
  score(name: string, opts: ScoreOptions | null = {}): void {
    if (this.#off) return;
    opts ??= {};
    const timestamp = Date.now();
    const metric = requireString(name, "name");
    // A boolean goes as the JSON boolean: Appcues stores it as 1 or 0, and a boolean score must
    // carry one.
    const value = opts.value ?? null;
    const label = present(opts.label);
    if (value != null && typeof value !== "boolean" && !(typeof value === "number" && Number.isFinite(value))) {
      throw new TypeError("value must be a finite number or a boolean");
    }
    const retract = opts.retract === true;
    if (retract && (value != null || label != null)) throw new TypeError("a retraction takes no value or label");
    if (value == null && label == null && !retract) throw new TypeError("a score needs a value or a label");
    const source = opts.source ?? "api";
    if (!SCORE_SOURCES.includes(source)) throw new TypeError(`source must be one of ${SCORE_SOURCES.join(", ")}`);
    const dataType = opts.dataType ?? (value == null ? "categorical" : typeof value === "boolean" ? "boolean" : "numeric");
    if (!SCORE_DATA_TYPES.includes(dataType)) throw new TypeError(`dataType must be one of ${SCORE_DATA_TYPES.join(", ")}`);
    // A dataType given must agree with the value and label, as Appcues checks; a retraction takes any.
    const mismatch = retract ? null : dataTypeMismatch(dataType, value, label);
    if (mismatch) throw new TypeError(mismatch);

    // The ids come from the app's own feedback store: a bad one is reported, never thrown.
    const problem = scoreIdProblem(opts.traceId, opts.spanId);
    if (problem) {
      report(this.#config, { endpoint: "score", status: null, error: new Error(`score not sent: ${problem}`) });
      return;
    }

    let body: Properties = { user_id: this.userId, name: metric, session_id: this.sessionId, data_type: dataType, source };
    body = maybePut(body, "trace_id", opts.traceId);
    body = maybePut(body, "span_id", opts.spanId);
    body = maybePut(body, "value", value);
    body = maybePut(body, "label", label);
    body = maybePut(body, "scorer", present(opts.scorer) ?? (source === "user" ? this.userId : null));
    body = maybePut(body, "comment", present(opts.comment));
    body = maybePut(body, "retract", retract ? true : null);
    body = maybePut(body, "group_id", this.groupId);
    write(this.#config, "score", { ...body, timestamp });
  }

  /**
   * Appcues' context for this turn: the items this call gave, and `text` to add to the
   * conversation as a message. Call it at the start of each turn, inside `withTurn`. Properties
   * that aren't an object throw a `TypeError` at the call; nothing else does: on a failure, after
   * one retry of a connection error or a 5xx, it returns no items. It waits at most `timeoutMs`.
   */
  context(opts: ContextOptions = {}): Promise<Context> {
    if (this.#off) return Promise.resolve(contextResult([], [], null));
    if (opts?.properties != null) requireProperties(opts.properties);
    return this.#context(opts ?? {});
  }

  async #context(opts: ContextOptions): Promise<Context> {
    const traceparent = present(opts.traceparent);
    // With no trace id in the answer: the trace of the traceparent passed, else the active span's.
    const fallback = traceIdOf(traceparent) ?? activeSpanContext()?.traceId ?? null;
    try {
      let body: Properties = { user_id: this.userId, session_id: this.sessionId, request_id: crypto.randomUUID() };
      body = maybePut(body, "url", present(opts.url));
      body = maybePut(body, "group_id", this.groupId);
      body = maybePut(body, "properties", opts.properties);
      body = maybePut(body, "traceparent", traceparent ?? activeTraceparent());
      const given = readContext(await this.#contextCall(body));
      if (!given) throw new ResponseError(200);
      return contextResult(given.immediate, given.conditional, given.traceId ?? fallback);
    } catch (error) {
      this.#fail("context", error);
      return contextResult([], [], fallback);
    }
  }

  /**
   * Run the model's call to the `appcues_agent_context` tool. Pass `args` as the model gave them,
   * an object or a JSON string. Returns the text for the model. It never throws.
   */
  async handleToolCall(args: unknown, opts: HandleToolCallOptions | null = {}): Promise<ToolCallResult> {
    opts ??= {};
    if (this.#off) return { text: UNAVAILABLE, isError: true };
    let body: Properties = { user_id: this.userId, session_id: this.sessionId, arguments: args };
    body = maybePut(body, "attributes", opts.attributes);
    body = maybePut(body, "traceparent", present(opts.traceparent) ?? activeTraceparent());
    try {
      const result = await this.#agentCall(TOOL_PATH, body);
      if (!isObject(result) || typeof result.text !== "string") throw new ResponseError(200);
      return { text: result.text, isError: result.is_error === true };
    } catch (error) {
      this.#fail("tool", error);
      return { text: UNAVAILABLE, isError: true };
    }
  }

  /**
   * Run one chat turn in an `invoke_agent` span (kind `SERVER`), active for `fn`, so framework
   * spans and `context()` nest under it, and `track` sends its trace id. Ends it when `fn` settles
   * (`turn.end()`); if `fn` throws, the turn fails with the error (`turn.fail(error)`) and the
   * error is rethrown. `opts` (`input`, `metadata`) may be left out.
   */
  withTurn<T>(fn: (turn: Turn) => T | Promise<T>): Promise<T>;
  withTurn<T>(opts: TurnOptions | null | undefined, fn: (turn: Turn) => T | Promise<T>): Promise<T>;
  withTurn<T>(first: TurnOptions | null | undefined | ((turn: Turn) => T | Promise<T>), second?: (turn: Turn) => T | Promise<T>): Promise<T> {
    const [opts, fn] = typeof first === "function" && second === undefined ? [{}, first] : [first ?? {}, second];
    // Off: the function runs with a turn that records nothing, and nothing is checked; with no
    // function there is nothing to run.
    if (this.#off) {
      try {
        return Promise.resolve((typeof fn === "function" ? fn(this.#newTurn(isObject(opts) ? opts : {})) : undefined) as T);
      } catch (error) {
        return Promise.reject(error);
      }
    }
    if (typeof fn !== "function" || typeof opts === "function") throw new TypeError("withTurn takes ({ input?, metadata? }, fn)");
    let turn: Turn;
    try {
      turn = this.#newTurn(opts);
    } catch (error) {
      return Promise.reject(error);
    }
    // The turn's context carries the app, so every span started inside it goes to this app, and the
    // turn, so `track` inside it sends its trace id.
    const config = this.#config;
    const active: ActiveTurn = { config, userId: this.userId, sessionId: this.sessionId, traceId: turn.traceId };
    const turnContext = trace.setSpan(withApp(context.active(), config.appId), turn.otelSpan).setValue(ACTIVE_TURN, active);
    // fn's result goes back at once; the span ends once fn and the work given to turn.waitUntil()
    // have settled (a streamed reply).
    const running = context.with(turnContext, async () => {
      try {
        const result = await fn(turn);
        turn.end();
        return result;
      } catch (error) {
        turn.fail(error);
        throw error;
      }
    });
    config.running.add(running);
    const done = () => void config.running.delete(running);
    void running.then(done, done);
    return running;
  }

  /**
   * Start a chat turn that you end yourself, from anywhere: `turn.end({ output, usage, ... })` or
   * `turn.fail(error)`, for a turn that starts in one place and ends in another (a queue worker, a
   * long-lived connection). Its `invoke_agent` span is not made active: start its model and tool
   * calls with `turn.startModelCall` and `turn.startToolCall`, pass `turn.traceparent` to
   * `context()` and `handleToolCall()`, `{ turn }` to `track`, and `turn.traceId` to `score`.
   * End every turn you start: a turn never ended is never sent, and the SDK holds no reference to
   * it. Once ended, `flush()` and `shutdown()` export it.
   */
  startTurn(opts: TurnOptions | null = {}): Turn {
    return this.#newTurn(opts ?? {});
  }

  // A new turn of this session: its `invoke_agent` span, started as a child of the active span.
  // Once `end` or `fail` is called, the client's flush waits for it.
  #newTurn(opts: TurnOptions): Turn {
    const config = this.#config;
    if (this.#off) return new Turn(trace.wrapSpanContext(INVALID_SPAN_CONTEXT), this, config.appId, SILENT, isObject(opts) ? opts : {});
    const span = startSpan("invoke_agent", SpanKind.SERVER, {
      ...identityAttrs(this),
      "gen_ai.conversation.id": this.sessionId,
      "gen_ai.agent.id": config.appId,
      "gen_ai.operation.name": "invoke_agent",
      "appcues.group_id": this.groupId,
    }, config.appId, config.sink);
    const onEnding = (ending: Promise<void>) => {
      config.ending.set(ending, turn);
      void ending.then(() => config.ending.delete(ending));
    };
    let turn: Turn;
    try {
      turn = new Turn(span, this, config.appId, config.sink, isObject(opts) ? opts : {}, onEnding);
    } catch (error) {
      failSpan(span, error);
      try {
        span.end();
      } catch {
        // fail open
      }
      throw error;
    }
    return turn;
  }

  /**
   * Start the span of one tool call your MCP server serves, for this session's user:
   * `tools/call <tool>`, kind `SERVER`, a child of the active span when there is one, else its own
   * trace. End it with `span.end({ result })` or `span.fail(error)`. Sends no request.
   */
  startMcpToolCall(tool: string, opts: McpToolCallOptions = {}): Span {
    if (this.#off) return new Span(trace.wrapSpanContext(INVALID_SPAN_CONTEXT), SILENT);
    // A bad tool name is reported, never thrown, and the span is named `tools/call`.
    const named = typeof tool === "string" && tool !== "";
    if (!named) this.#config.sink.misuse(new TypeError(`startMcpToolCall takes the tool's name, a non-empty string, not ${kindOf(tool)}, so the span is named tools/call`));
    const attrs: Properties = {
      ...toolCallAttrs(named ? tool : undefined, opts ?? {}, this.#config.sink),
      ...identityAttrs(this),
      // What Appcues' MCP analytics read: the channel and the client.
      channel: "mcp",
      clientName: present(opts?.clientName),
      "mcp.client.version": present(opts?.clientVersion),
      "mcp.protocol.version": present(opts?.protocolVersion),
      "appcues.group_id": this.groupId,
    };
    return new Span(startSpan(named ? `tools/call ${tool}` : "tools/call", SpanKind.SERVER, attrs, this.#config.appId, this.#config.sink), this.#config.sink);
  }

  // The context request, sent once more, at once, after a connection error or a 5xx: the same body, so
  // the same `request_id`, and Appcues gives what the first try was given and counts it once.
  // `timeoutMs` is for both tries: the retry has what is left of it, and a timeout isn't retried.
  async #contextCall(body: Properties): Promise<unknown> {
    const deadline = performance.now() + this.#config.timeoutMs;
    try {
      return await this.#agentCall(CONTEXT_PATH, body);
    } catch (error) {
      const left = Math.floor(deadline - performance.now());
      const final = error instanceof ResponseError ? error.status < 500 : (error as Error | null)?.name === "TimeoutError";
      if (final || left <= 0) throw error;
      return this.#agentCall(CONTEXT_PATH, body, left);
    }
  }

  // One request to an agent endpoint: the 200 response's body. Anything else throws.
  async #agentCall(path: string, body: Properties, timeoutMs = this.#config.timeoutMs): Promise<unknown> {
    const { host, appKey } = this.#config;
    const headers = { authorization: `Bearer ${appKey}`, "content-type": "application/json", "user-agent": USER_AGENT };
    const response = await post(this.#config, `${host}${path}`, headers, JSON.stringify(body), timeoutMs);
    if (response.status !== 200) throw new ResponseError(response.status);
    return response.body;
  }

  // Tell `onError` of a failed context or tool call: the status of a response it couldn't use,
  // else the error.
  #fail(endpoint: "context" | "tool", error: unknown): void {
    if (error instanceof ResponseError) {
      report(this.#config, { endpoint, status: error.status, error: error.status === 200 ? new Error("unreadable response") : null });
    } else {
      report(this.#config, { endpoint, status: null, error });
    }
  }

  // The trace id of this session's turn whose function is running here, or null outside one (or in
  // a turn of another session or client, or one that isn't traced).
  #activeTurnTraceId(): string | null {
    const active = context.active().getValue(ACTIVE_TURN) as ActiveTurn | undefined;
    if (!active || active.config !== this.#config || active.userId !== this.userId || active.sessionId !== this.sessionId) return null;
    return active.traceId;
  }
}

// OpenTelemetry's suppress-tracing key, the one `@opentelemetry/core` sets (`createContextKey`
// returns `Symbol.for` its name), without loading the SDK. An instrumented fetch then records no
// span for the SDK's own requests, so they don't land in the turn and reach every backend.
const SUPPRESS_TRACING = createContextKey("OpenTelemetry SDK Context Key SUPPRESS_TRACING");

// One JSON POST through the client's fetch: the status, and the body parsed (its text when it
// isn't JSON). A timeout or a network error throws. The deadline also holds for an injected fetch
// that ignores its signal. The turn's traceparent goes in the body, set before this.
// `body` is JSON already.
async function post(config: Config, url: string, headers: Record<string, string>, body: string, timeoutMs: number, abort?: AbortSignal): Promise<{ status: number; body: unknown }> {
  // The request's own controller, aborted at its timeout or by `abort`; never a signal combined
  // with the client's long-lived one, which would keep every request's signal alive.
  const controller = new AbortController();
  const send = async () => {
    const init: RequestInit = {
      method: "POST",
      headers,
      body,
      // A redirect would forward the body (ids and properties) to another host.
      redirect: "error",
      signal: controller.signal,
    };
    const response = await context.with(context.active().setValue(SUPPRESS_TRACING, true), () => (config.fetch ?? fetch)(url, init));
    const text = await response.text();
    let parsed: unknown = {};
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    return { status: response.status, body: parsed };
  };
  return withTimeout(send(), timeoutMs, abort, controller);
}

// One failure per endpoint with `writes` still unsent, in the order they were first made.
function reportUnsent(config: Config, writes: Promise<void>[], timedOut: string): void {
  const unsent = new Map<Write, number>();
  for (const write of writes) {
    const endpoint = config.pending.get(write);
    if (endpoint) unsent.set(endpoint, (unsent.get(endpoint) ?? 0) + 1);
  }
  for (const [endpoint, count] of unsent) {
    report(config, { endpoint, status: null, error: new Error(`${timedOut} with ${count} ${endpoint} write(s) unsent`) });
  }
}

// At most this many writes send at once, and this many wait; past that a write is dropped and
// reported.
const MAX_SENDING_WRITES = 4;
const MAX_QUEUED_WRITES = 1000;

// A write (identify, group, track, score), in the background, never retried; `Client.flush` waits
// for it. Its body is read now, so later changes to the caller's objects don't reach it.
function write(config: Config, endpoint: Write, body: Properties): void {
  let json: string;
  try {
    json = JSON.stringify(body);
  } catch (error) {
    report(config, { endpoint, status: null, error });
    return;
  }
  if (config.queued.length >= MAX_QUEUED_WRITES) {
    report(config, { endpoint, status: null, error: new Error(`write dropped: ${MAX_QUEUED_WRITES} writes are already waiting`) });
    return;
  }
  // Tied to the shutdown signal as made, so one still queued at the deadline ends too.
  const signal = config.abort.signal.aborted ? undefined : config.abort.signal;
  const done = new Promise<void>((resolve) => config.queued.push(() => postWrite(config, endpoint, json, signal).then(resolve)));
  config.pending.set(done, endpoint);
  void done.finally(() => config.pending.delete(done));
  sendQueued(config);
}

// Start queued writes while fewer than `MAX_SENDING_WRITES` are sending.
function sendQueued(config: Config): void {
  while (config.sending < MAX_SENDING_WRITES && config.queued.length > 0) {
    const next = config.queued.shift()!;
    config.sending++;
    void next().finally(() => {
      config.sending--;
      sendQueued(config);
    });
  }
}

// Never rejects.
async function postWrite(config: Config, endpoint: Write, body: string, signal?: AbortSignal): Promise<void> {
  try {
    const headers = { authorization: `Bearer ${config.appKey}`, "content-type": "application/json", "user-agent": USER_AGENT };
    const response = await post(config, `${config.host}${WRITE_PATHS[endpoint]}`, headers, body, WRITE_TIMEOUT_MS, signal);
    if (response.status < 200 || response.status >= 300) report(config, { endpoint, status: response.status, error: serverMessage(config, response) });
  } catch (error) {
    report(config, { endpoint, status: null, error });
  }
}

const MAX_MESSAGE_LENGTH = 300;

// A 4xx write's reason, from its `{"message": "..."}` body: at most 300 characters, never the key,
// and every control character (C0, DEL, C1), line or paragraph separator (U+2028, U+2029) and
// bidi control (U+202A-U+202E, U+2066-U+2069) a space, so it can't forge or disguise a log line.
// Null for any other answer.
function serverMessage(config: Config, response: { status: number; body: unknown }): Error | null {
  if (response.status < 400 || response.status >= 500) return null;
  const { body } = response;
  if (!isObject(body) || typeof body.message !== "string" || body.message === "") return null;
  const secret = config.appKey.slice(config.appKey.indexOf(":") + 1);
  const scrubbed = body.message.split(config.appKey).join("[app key]").split(secret).join("[app key]");
  const message = scrubbed.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, " ");
  return new Error(message.length > MAX_MESSAGE_LENGTH ? message.slice(0, MAX_MESSAGE_LENGTH) : message);
}

// Tell `onError`, and never let it break the caller. Without a hook, a console.warn each time: the
// app's logging decides what to keep. The key is never in a failure.
function report(config: Config, failure: RequestFailure): void {
  try {
    if (!config.onError) {
      const { endpoint, status, error } = failure;
      const reason = error instanceof Error ? error.message : String(error);
      const why = status != null ? `status ${status}${error instanceof Error ? `: ${reason}` : ""}` : reason;
      if (endpoint === "init" || endpoint === "session") console.warn(`[@appcues/agent-sdk] ${endpoint}: ${why}. Pass onError to handle this yourself.`);
      else console.warn(`[@appcues/agent-sdk] ${endpoint} request failed: ${why}. Pass onError to handle this yourself.`);
      return;
    }
    // An async hook's rejection is dropped too, so it can't become an unhandled rejection.
    const result: unknown = config.onError(failure);
    if (result instanceof Promise) result.catch(() => {});
  } catch {
    // fail open
  }
}

// A context response's items and trace id, or null when it can't be read. Items of a type
// this SDK doesn't know are skipped.
function readContext(body: unknown): { immediate: ImmediateItem[]; conditional: ConditionalItem[]; traceId: string | null } | null {
  if (!isObject(body) || !Array.isArray(body.items)) return null;
  const immediate = body.items.flatMap((item) => (isObject(item) && item.type === "immediate" ? (immediateItem(item) ?? []) : []));
  const conditional = body.items.flatMap((item) => (isObject(item) && item.type === "conditional" ? (conditionalItem(item) ?? []) : []));
  return { immediate, conditional, traceId: present(body.trace_id) };
}

function immediateItem(item: unknown): ImmediateItem | null {
  return isObject(item) && present(item.id) && typeof item.body === "string" ? { id: item.id as string, body: item.body } : null;
}

function conditionalItem(item: unknown): ConditionalItem | null {
  return isObject(item) && present(item.id) ? { id: item.id as string, condition: typeof item.condition === "string" ? item.condition : null } : null;
}

function contextResult(immediate: ImmediateItem[], conditional: ConditionalItem[], traceId: string | null): Context {
  return { immediate, conditional, text: contextText(immediate, conditional), traceId };
}

// A response the SDK couldn't use: a status other than 200, or a 200 it couldn't read.
class ResponseError extends Error {
  constructor(readonly status: number) {
    super(`status ${status}`);
  }
}

// Why a score's dataType disagrees with its value and label, or null when it agrees: the rules
// Appcues applies to a score that isn't a retraction.
function dataTypeMismatch(dataType: string, value: number | boolean | null, label: string | null): string | null {
  if (dataType === "boolean" && typeof value !== "boolean") return "a boolean score needs a boolean value";
  if (dataType === "numeric" && typeof value !== "number") return "a numeric score needs a number value, not a boolean";
  if (dataType === "categorical" && (value != null || label == null)) return "a categorical score needs a label and no value";
  return null;
}

// Why a score's ids can't be sent, or null when they can. Left out (undefined) is fine: no trace
// id scores the session. Given, each must be lowercase hex of its length and not all zeros.
function scoreIdProblem(traceId: unknown, spanId: unknown): string | null {
  const bad = (id: unknown, name: string, length: number) => {
    if (id === undefined) return null;
    if (id === null) return `${name} is null (the turn or span wasn't traced)`;
    const valid = typeof id === "string" && new RegExp(`^[0-9a-f]{${length}}$`).test(id) && !/^0+$/.test(id);
    return valid ? null : `${name} must be ${length} lowercase hex characters, not all zeros`;
  };
  if (spanId !== undefined && traceId === undefined) return "a spanId needs a traceId";
  return bad(traceId, "traceId", 32) ?? bad(spanId, "spanId", 16);
}

function activeSpanContext() {
  const spanContext = trace.getActiveSpan()?.spanContext();
  return spanContext && isSpanContextValid(spanContext) ? spanContext : null;
}

// The trace id of a W3C traceparent (`00-<trace id>-<span id>-<flags>`), or null when it has none.
function traceIdOf(traceparent: string | null): string | null {
  const traceId = traceparent?.split("-")[1]?.toLowerCase();
  return traceId && /^[0-9a-f]{32}$/.test(traceId) && !/^0+$/.test(traceId) ? traceId : null;
}

// The active span as a W3C traceparent, or null when there is none.
function activeTraceparent(): string | null {
  const spanContext = activeSpanContext();
  if (!spanContext) return null;
  const flags = (spanContext.traceFlags & 0xff).toString(16).padStart(2, "0");
  return `00-${spanContext.traceId}-${spanContext.spanId}-${flags}`;
}

const DEFAULT_FLUSH_TIMEOUT_MS = 15_000;

// flush and shutdown never reject or throw: options they can't use are reported (as `traces`),
// and they wait the default time.
function flushTimeout(config: Config, caller: "flush" | "shutdown", opts: FlushOptions | null | undefined): number {
  if (opts == null) return DEFAULT_FLUSH_TIMEOUT_MS;
  const timeoutMs = isObject(opts) ? opts.timeoutMs : undefined;
  if (isObject(opts) && timeoutMs == null) return DEFAULT_FLUSH_TIMEOUT_MS;
  if (typeof timeoutMs === "number" && timeoutMs > 0 && Number.isFinite(timeoutMs)) return timeoutMs;
  const given = isObject(opts) ? "a timeoutMs that isn't a positive number of milliseconds" : "options that aren't { timeoutMs? }";
  report(config, { endpoint: "traces", status: null, error: new TypeError(`${caller}() was given ${given}, so it waits the default ${DEFAULT_FLUSH_TIMEOUT_MS} ms`) });
  return DEFAULT_FLUSH_TIMEOUT_MS;
}

// Whether `promise` settled within `ms` (false when the time ran out first). Never rejects.
async function within(promise: Promise<unknown>, ms: number): Promise<boolean> {
  if (ms <= 0) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([promise.then(() => true, () => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

// `promise`, or a `TimeoutError` once `ms` pass, whichever comes first.
// `controller`, the request's, is aborted with the same reason, so the request itself is cancelled.
async function withTimeout<T>(promise: Promise<T>, ms: number, abort?: AbortSignal, controller?: AbortController): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort = () => {};
  const late = new Promise<never>((_, reject) => {
    const end = (reason: unknown) => {
      controller?.abort(reason);
      reject(reason);
    };
    timer = setTimeout(() => end(new DOMException(`no answer in ${ms} ms`, "TimeoutError")), ms);
    // Ends at once when aborted, even through a fetch that ignores its signal.
    onAbort = () => end(abort?.reason);
    if (abort?.aborted) onAbort();
    else abort?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
    abort?.removeEventListener("abort", onAbort);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || value === "") {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  return value;
}

function requireProperties(value: unknown): Properties {
  if (!isObject(value)) throw new TypeError("properties must be an object");
  return value;
}

function maybePut(map: Record<string, unknown>, key: string, value: unknown): Record<string, unknown> {
  if (value == null || value === "") return map;
  return { ...map, [key]: value };
}

// "a user id that is a non-empty string", or for two, "a user id and a group id that are non-empty strings".
function needed(ids: string[]): string {
  return ids.length === 1 ? `a ${ids[0]} that is a non-empty string` : `a ${ids.join(" and a ")} that are non-empty strings`;
}

function present(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

// A disabled client's turns and spans, and a no-op session's, report nothing: an init report, or
// the session's one report, has said it all.
const SILENT: Sink = { report() {}, unknownUsage() {}, unreadable() {}, misuse() {} };

// A config value as trimmed text: "" for unset, null or blank; null for anything but a string.
function text(value: unknown): string | null {
  if (value == null) return "";
  return typeof value === "string" ? value.trim() : null;
}

/**
 * A client for one agent app: `init({ appKey, ...options })`. `appKey` is the app's key,
 * `<app_id>:<secret>`: keep it on your server.
 */
export function init(opts?: ClientOptions | null): Client {
  return new Client(opts);
}
