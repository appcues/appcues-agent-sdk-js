import * as Appcues from "@appcues/agent-sdk";
import { jsonSchema, tool } from "ai";

// The app's own tool, beside Appcues'. A mock: a real app would look the hours up.
const checkHours = tool({
  description: "The travel desk's opening hours on a day of the week.",
  inputSchema: jsonSchema({ type: "object", properties: { day: { type: "string" } }, required: ["day"], additionalProperties: false }),
  execute: async ({ day }) => `The travel desk is open 9am to 5pm on ${day}.`,
});

// Act: the Appcues tool, as an AI SDK tool that hands the model's calls to this request's session.
const { name, description, inputSchema } = Appcues.tool();

/** The tools for one request. @param {import("@appcues/agent-sdk").Session} session */
export const toolsFor = (session) => ({
  [name]: tool({ description, inputSchema: jsonSchema(inputSchema), execute: async (args) => (await session.handleToolCall(args)).text }),
  check_hours: checkHours,
});
