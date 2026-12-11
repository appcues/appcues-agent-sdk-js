import path from "node:path";

// Only because this example links the SDK from the repository (`file:../..`): Next builds from the
// repository's root so it can read the SDK's files. Your app needs no config.
const root = path.join(import.meta.dirname, "../..");

export default { turbopack: { root }, outputFileTracingRoot: root };
