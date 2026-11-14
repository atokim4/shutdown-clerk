import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  // Relative URLs, so the same build works at a domain root or under a path (GitHub Pages project sites).
  base: "./",
  worker: { format: "es" },
  // The ported engines import basename/extname/posix from node:path; the browser gets a small shim.
  resolve: { alias: { "node:path": here("./src/scan/lib/path-shim.ts") } },
  appType: "mpa",
  build: {
    target: "es2022",
    sourcemap: false,
    rollupOptions: {
      input: {
        main: here("./index.html"),
        // agent-manifest.json names this file, so it keeps a fixed name next to the manifest.
        "site-actions": here("./src/site-actions.ts"),
      },
      // Keep registerActions exported: the runtime imports the module and calls it.
      preserveEntrySignatures: "exports-only",
      output: {
        entryFileNames: (chunk) => (chunk.name === "site-actions" ? "site-actions.js" : "assets/[name]-[hash].js"),
      },
    },
  },
  test: { include: ["test/**/*.test.ts"] },
});
