// Listen, out of the box: registerOTel sets up the tracer provider, with Appcues' span processor
// beside the defaults. Next.js traces each request onto it, and the AI SDK each model and tool call.
// Appcues gets the AI SDK's spans and the request span that names the user; the rest stay here.
import { OpenTelemetry } from "@ai-sdk/otel";
import { spanProcessor } from "@appcues/agent-sdk/tracing";
import { registerOTel } from "@vercel/otel";
import { registerTelemetry } from "ai";
import { appcues } from "./lib/appcues.js";

registerOTel({ serviceName: "nextjs-example", spanProcessors: ["auto", spanProcessor(appcues())] });
registerTelemetry(new OpenTelemetry());
