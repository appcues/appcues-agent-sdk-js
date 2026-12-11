// Bundled by the gate for Workers and Edge: the main entry, with no Node built-in.
import { init } from "@appcues/agent-sdk";
export default { fetch: () => new Response(String(typeof init)) };
