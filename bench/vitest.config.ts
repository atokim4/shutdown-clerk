import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// The benchmark scripts reuse the site's TypeScript (JSON imports, parameter properties), so they run through
// Vitest's loader rather than plain Node. They are slow and touch the network, so `npm test` never runs them.
export default defineConfig({
  test: { include: ["bench/*.run.ts"], testTimeout: 4 * 60 * 60 * 1000, hookTimeout: 600000, fileParallelism: false },
  resolve: { alias: { "node:path": fileURLToPath(new URL("../src/scan/lib/path-shim.ts", import.meta.url)) } },
});
