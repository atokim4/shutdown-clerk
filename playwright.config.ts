import { defineConfig } from "@playwright/test";

// BASE_URL runs the suite against a deployed copy instead of the local build.
const baseURL = process.env.BASE_URL ?? "http://127.0.0.1:4174";

// Uses an installed Chrome (CHROME_PATH, default /usr/bin/google-chrome) instead of a downloaded browser.
// The local server applies dist/_headers, so the page runs under its real CSP.
export default defineConfig({
  testDir: "e2e",
  timeout: 60_000,
  retries: 0,
  workers: 1,
  reporter: "list",
  use: {
    baseURL,
    launchOptions: { executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"] },
  },
  // A second origin (port 4175) hosts e2e/caller-site, an agentic site whose network calls this one as a peer.
  webServer: process.env.BASE_URL
    ? undefined
    : [
        { command: "node tools/serve.mjs dist --port 4174", url: "http://127.0.0.1:4174", reuseExistingServer: false },
        { command: "node tools/serve.mjs e2e/caller-site --port 4175", url: "http://127.0.0.1:4175/agent-manifest.json", reuseExistingServer: false },
      ],
});
