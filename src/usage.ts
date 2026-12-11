import type { SpanUsage } from "./types.js";

// Token counts as given to `record` or `span.end`: the SDK's own shape, or the usage object a
// provider SDK returned, recognized by its keys. The SDK's fields follow the OpenTelemetry
// GenAI convention: `input` counts every input token, cache reads and writes included, and
// `cacheRead`/`cacheWrite` are parts of it; `output` counts every output token, and `reasoning` is
// a part of it.

class Malformed extends Error {}

/**
 * The counts in `given`, in the SDK's shape. `null`: nothing given. `"unknown"`: not a shape the
 * SDK reads, or a count that isn't a whole number of zero or more; nothing of it is sent.
 * The same rule as the Python and Elixir SDKs, so all three send the same numbers. Never throws.
 */
export function readUsage(given: unknown): SpanUsage | null | "unknown" {
  if (given == null) return null;
  if (typeof given !== "object") return "unknown";
  try {
    return fromShape(given as Record<string, unknown>) ?? "unknown";
  } catch {
    return "unknown";
  }
}

/** The keys of usage the SDK couldn't read, for the report: never its values. */
export function usageKeys(given: unknown): string[] {
  try {
    return given !== null && typeof given === "object" ? Object.keys(given).sort() : [];
  } catch {
    return [];
  }
}

const has = (u: Record<string, unknown>, keys: string[]) => keys.some((key) => key in u);

function fromShape(u: Record<string, unknown>): SpanUsage | null {
  // The SDK's own shape wins over any other keys. Its counts are whole numbers too, so a whole
  // response passed by mistake (an OpenAI Responses object has an `output` list) is reported.
  if (has(u, ["input", "output"])) {
    return counts({ input: n(u.input), output: n(u.output), cacheRead: n(u.cacheRead), cacheWrite: n(u.cacheWrite), reasoning: n(u.reasoning) });
  }
  // OpenAI Chat Completions: `prompt_tokens` already includes the cached tokens.
  if (has(u, ["prompt_tokens", "completion_tokens"])) {
    return counts({
      input: n(u.prompt_tokens),
      output: n(u.completion_tokens),
      cacheRead: n(details(u.prompt_tokens_details).cached_tokens),
      reasoning: n(details(u.completion_tokens_details).reasoning_tokens),
    });
  }
  // Vercel AI SDK (JS only): `inputTokens` is the whole input, cache reads and writes included.
  // The detail objects are AI SDK 6 and later; `cachedInputTokens` and `reasoningTokens` are 5.
  // AI SDK 5's Anthropic provider is the exception: its `inputTokens` leaves the cache out and its
  // cache writes aren't in `usage`, so the README says to pass `providerMetadata.anthropic.usage`.
  if (has(u, ["inputTokens", "outputTokens"])) {
    const input = details(u.inputTokenDetails);
    const output = details(u.outputTokenDetails);
    return counts({
      input: n(u.inputTokens),
      output: n(u.outputTokens),
      cacheRead: n(input.cacheReadTokens) ?? n(u.cachedInputTokens),
      cacheWrite: n(input.cacheWriteTokens),
      reasoning: n(output.reasoningTokens) ?? n(u.reasoningTokens),
    });
  }
  if (has(u, ["input_tokens", "output_tokens"])) {
    // Anthropic Messages (any `cache_*_input_tokens` key, even null): `input_tokens` leaves out
    // the tokens read from and written to the cache, so they're added to make `input` the whole.
    if (has(u, ["cache_read_input_tokens", "cache_creation_input_tokens"])) {
      const uncached = n(u.input_tokens);
      const cacheRead = n(u.cache_read_input_tokens);
      const cacheWrite = n(u.cache_creation_input_tokens);
      const parts = [uncached, cacheRead, cacheWrite].filter((part) => part !== undefined);
      return counts({
        input: parts.length > 0 ? parts.reduce((sum, part) => sum + part, 0) : undefined,
        output: n(u.output_tokens),
        cacheRead,
        cacheWrite,
      });
    }
    // OpenAI Responses (`input_tokens_details`) and LangChain's `usage_metadata`
    // (`input_token_details`): `input_tokens` already includes the cached tokens.
    return counts({
      input: n(u.input_tokens),
      output: n(u.output_tokens),
      cacheRead: n(details(u.input_tokens_details).cached_tokens) ?? n(details(u.input_token_details).cache_read),
      cacheWrite: n(details(u.input_token_details).cache_creation),
      reasoning: n(details(u.output_tokens_details).reasoning_tokens) ?? n(details(u.output_token_details).reasoning),
    });
  }
  return null;
}

// A count: absent (null or undefined) or a whole number of zero or more.
function n(value: unknown): number | undefined {
  if (value == null) return undefined;
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  throw new Malformed();
}

// A nested details object, or an empty one when it's absent or not an object.
function details(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function compact(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value != null));
}

function counts(usage: SpanUsage): SpanUsage {
  return compact(usage as Record<string, unknown>) as SpanUsage;
}
