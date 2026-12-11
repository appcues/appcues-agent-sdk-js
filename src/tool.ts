import type { ConditionalItem, ImmediateItem } from "./types.js";

export const NAME = "appcues_agent_context";

/** What the model gets back from a failed tool call. */
export const UNAVAILABLE = "Appcues context is unavailable right now. Continue without it.";

const pairs = (description: string) => ({
  type: ["array", "null"],
  description,
  items: {
    type: "object",
    additionalProperties: false,
    required: ["key", "value"],
    properties: {
      key: { type: "string" },
      value: { type: ["string", "number", "boolean", "null"] },
    },
  },
});

// A copy of Appcues' `GET /v1/agent/tools/appcues_agent_context`. test/fixtures/tool-definition.json
// is Appcues' answer, and a test keeps the two equal.
const DEFINITION = {
  name: NAME,
  description: `Read and update Appcues' context for this chat's user. Events and properties you record shape what context is available later.

- load: fetch context by experience_id. Only ids from the library. Do not invent ids.
- track: event name exactly as given. Only a name the user or loaded context explicitly requested. Do not invent names.
- update_profile: property keys exactly as given. Only keys the user or loaded context explicitly requested. Do not invent keys.
`,
  inputSchema: {
    type: "object" as const,
    additionalProperties: false,
    required: ["action", "experience_id", "name", "attributes", "properties"],
    properties: {
      action: {
        type: ["string", "null"],
        enum: ["load", "track", "update_profile", null],
        description: "load extra context, track an event, or update properties",
      },
      experience_id: { type: ["string", "null"], description: "Context id for action load" },
      name: {
        type: ["string", "null"],
        description: "Event name for action track, exactly as requested. Do not invent names.",
      },
      attributes: pairs("Optional scalar attributes for action track"),
      properties: pairs("User properties for action update_profile. Keys exactly as requested. Do not invent keys."),
    },
  },
};

/** The tool's JSON schema: an object schema, so it fits the tool types of the OpenAI and Anthropic SDKs. */
export interface ToolInputSchema {
  type: "object";
  required: string[];
  properties: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: ToolInputSchema;
}

/**
 * The `appcues_agent_context` tool definition, `{ name, description, inputSchema }`: wrap it in your
 * provider's tool shape (the README shows each).
 */
export function tool(): ToolDefinition {
  const { name, description, inputSchema } = structuredClone(DEFINITION);
  return { name, description, inputSchema };
}

/**
 * The context as text to add to the conversation: each immediate body in `<instruction>` tags, in
 * order, then the library table in `<loadable_context>`, joined by blank lines. Empty when there
 * are no items. The fixture `context-text.json` pins it, byte for byte.
 */
export function contextText(immediate: ImmediateItem[], conditional: ConditionalItem[]): string {
  const parts = immediate.map((item) => `<instruction>\n${unclosable(item.body)}\n</instruction>`);
  if (conditional.length > 0) parts.push(libraryText(conditional));
  return parts.join("\n\n");
}

function libraryText(items: ConditionalItem[]): string {
  const rows = items.map((item) => `| ${item.id} | ${cell(unclosable(item.condition ?? ""))} |`);
  return [
    "<loadable_context>",
    `More instructions for this chat, loaded when their criteria match: call \`${NAME}\` with action \`load\` and the id as \`experience_id\`. Do not invent ids.`,
    "",
    "| id | criteria |",
    "| --- | --- |",
    ...rows,
    "</loadable_context>",
  ].join("\n");
}

// A space after `</`, so text from Appcues can't close one of the tags around it. Case is ignored
// over ASCII only (`/i` without `/u`), so a look-alike such as `ſ` is left as is, as in the other SDKs.
function unclosable(text: string): string {
  return text.replace(/<\/(instruction|loadable_context)/gi, "</ $1");
}

function cell(value: string): string {
  return value.replace(/\r\n|\r|\n/g, " ").replaceAll("|", "\\|");
}
