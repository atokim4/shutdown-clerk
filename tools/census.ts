// Runs agentweb-check on every site in census/sites.txt and writes census/results.json and the census
// section of README.md.
// Usage: node tools/census.ts
import { readFileSync, writeFileSync } from "node:fs";
import { checkSite, nodeReader, type Kernel, type Report } from "../src/check/check.ts";
import { parseHocon } from "../public/runtime/hocon.js";
import * as kernelJs from "../public/runtime/kernel.js";
import { writeReadmeSection } from "./readme-section.ts";

const kernel = { ...kernelJs, parseHocon } as unknown as Kernel;

const ORIGIN = "https://caller.example";
const here = (p: string) => new URL(`../census/${p}`, import.meta.url);
const sites = readFileSync(here("sites.txt"), "utf8")
  .split("\n")
  .map((l) => l.trim())
  .filter((l) => l && !l.startsWith("#"))
  .map((l) => {
    const [kind, url] = l.split(/\s+/);
    return { kind: kind!, url: url! };
  });

const checkedAt = new Date().toISOString();
const reports: (Report & { kind: string })[] = [];
for (const site of sites) {
  const report = await checkSite(site.url, { read: nodeReader(ORIGIN), kernel, callerOrigin: ORIGIN });
  reports.push({ kind: site.kind, ...report });
  console.log(`${report.inconclusive ? "N/A " : report.failedMust ? "FAIL" : "ok  "} ${site.url}`);
}
writeFileSync(here("results.json"), JSON.stringify({ checkedAt, callerOrigin: ORIGIN, spec: "MVP Profile 0.2", reports }, null, 2) + "\n");

const cell = (r: Report, level: "MUST" | "REQUIRED" | "SHOULD") =>
  r.results.filter((x) => x.level === level && x.outcome === "fail").map((x) => x.id).join(", ") || "none";
const unread = (r: Report) => r.results.filter((x) => x.outcome === "error").map((x) => x.id).join(", ") || "none";
const rows = reports.map((r) => `| ${r.kind} | ${r.target.replace(/^https:\/\//, "").replace(/\/wp-content\/.*\//, "/…/")} | ${r.network ?? "?"} | ${cell(r, "MUST")} | ${cell(r, "REQUIRED")} | ${cell(r, "SHOULD")} | ${unread(r)} |`);
const clean = reports.filter((r) => !r.failedMust && !r.inconclusive).length;
writeReadmeSection(
  "census",
  `Checked ${checkedAt.slice(0, 16).replace("T", " ")} UTC against MVP Profile 0.2, reading only public agent files with
\`Origin: ${ORIGIN}\` and no credentials. "listed" is the challenge repository's \`docs/agentic_websites.md\`;
"found" is a public challenge entry whose README links a live site. Full details per check: \`census/results.json\`.

${clean} of ${reports.length} sites pass every MUST check. Levels: MUST = a MUST sentence of the spec; REQUIRED =
content the spec lists as required without a MUST sentence (section 2.1 minimum content, section 3.3 table);
SHOULD = a SHOULD sentence. CORS is checked as a peer would meet it: section 3.4 lets a site that is only used on
its own origin skip CORS, but then no other site can call its network.

| Kind | Site | Network | MUST failed | Required content missing | SHOULD not met | Could not read |
|---|---|---|---|---|---|---|
${rows.join("\n")}

What the checks mean: run \`node tools/agentweb-check.ts <url>\` for any row; each failed line prints the spec sentence it tests.
`,
);
