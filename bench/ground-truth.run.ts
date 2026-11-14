// Ground truth for the model benchmark: the deterministic scan (no AI) of each benchmark repository, the
// same one the page's scan form shows. Writes bench/ground-truth.json. Run: npm run bench:truth
import { readFileSync, writeFileSync } from "node:fs";
import { it } from "vitest";
import { GitHubConsent } from "../src/desk/consent.ts";
import { Desk, summarize } from "../src/desk/desk.ts";

export const BEFORE = "2027-02-28";

it("scans every benchmark repository", async () => {
  const repos = JSON.parse(readFileSync(new URL("./repos.json", import.meta.url), "utf8")) as { repo: string }[];
  const desk = new Desk({ consent: new GitHubConsent(async () => "always") });
  const results = [];
  for (const { repo } of repos) {
    const scanned = await desk.scan(repo);
    results.push("ok" in scanned ? { repo, error: scanned.reason } : summarize(scanned, BEFORE));
  }
  writeFileSync(new URL("./ground-truth.json", import.meta.url), JSON.stringify({ before: BEFORE, today: desk.day(), results }, null, 2) + "\n");
});
