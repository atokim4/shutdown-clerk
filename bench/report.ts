// Writes the benchmark section of README.md from bench/ground-truth.json and bench/local-model-results.json, rescoring every
// answer with bench/score.ts and writing the new scores back into the results file. Usage: node bench/report.ts
import { readFileSync, writeFileSync } from "node:fs";
import { score, type TruthRow } from "./score.ts";
import { writeReadmeSection } from "../tools/readme-section.ts";

const read = (f: string) => JSON.parse(readFileSync(new URL(f, import.meta.url), "utf8"));
const truth = read("./ground-truth.json") as { before: string; today: string; results: TruthRow[] };
const bench = read("./local-model-results.json");
const byRepo = new Map(truth.results.map((t) => [t.repo, t]));
const secs = (ms: number) => `${Math.round(ms / 1000)} s`;

const rows = [];
const missing: string[] = [];
let calls = 0, callMs = 0, promptTok = 0, outTok = 0;
for (const t of truth.results) {
  const run = bench.runs.find((r: any) => r.repo === t.repo);
  if (!run) {
    missing.push(t.repo);
    continue;
  }
  const scanArgs = run.actionCalls.filter((c: any) => c.name === "scan_repo").map((c: any) => c.args);
  const s = score(run.answer, byRepo.get(run.repo)!, scanArgs);
  run.score = s; // the stored score always matches the scoring code that produced this report
  for (const c of run.modelCalls) (calls++, (callMs += c.ms), (promptTok += c.promptTokens), (outTok += c.outputTokens));
  rows.push(`| ${run.repo} | ${t.findingsInWindow ?? 0} | ${run.path.join(" → ")} | ${s.scannedRepo ? "yes" : "no"} | ${s.beforeArgs.join(", ") || "-"} | ${s.namedOfExpected} of ${s.expectedWhere} | ${s.invented.join(", ") || "none"} | ${run.modelCalls.length} | ${secs(run.ms)} |${run.error ? ` error: ${run.error}` : ""}`);
}
const md = `Question asked for each: "What breaks in <owner/repo> before March 2027?" (today ${truth.today}). Expected
findings come from the deterministic scan (\`npm run bench:truth\`, no AI): the file:line the checkers report for
deadlines on or before ${truth.before}.

Model: ${bench.model} (${bench.dtype}), greedy decoding, through the reference runtime's Engine with this site's
published network and the \`browser://local\` router code the page uses. Backend: ${bench.backend}, on a
2-core server with no GPU. **These are CPU numbers only. Speed in a browser with WebGPU was not measured.**

| Repository | Findings in window | Path the agents took | Right repo scanned | \`before\` passed | Findings named (file:line) | Locations named that the scan never returned | Model calls | Time |
|---|---|---|---|---|---|---|---|---|
${rows.join("\n")}
${bench.runs.some((r: any) => r.path.some((p: string) => p.includes("deadline_desk"))) ? "\n`deadline_desk` is this network's name before the rename to Shutdown Clerk; the runs predate it.\n" : ""}${missing.length ? `\nNo result for: ${missing.join(", ")} (see the notes below the table).\n` : ""}
Model calls: ${calls}, ${secs(callMs)} in total, mean prompt ${Math.round(promptTok / Math.max(calls, 1))} tokens, mean
output ${Math.round(outTok / Math.max(calls, 1))} tokens, ${callMs ? `about ${(outTok / (callMs / 1000)).toFixed(1)} output tokens a second including prefill` : "no timed calls"}.

How it is scored: "Findings named" counts expected file:line pairs that appear in the answer as text or as a
GitHub line link. "Locations named that the scan never returned" are file:line pairs in the answer that are not
in the scan: an invented or mangled location. The notes below read every answer by hand.
`;
writeReadmeSection("benchmark", md);
writeFileSync(new URL("./local-model-results.json", import.meta.url), JSON.stringify(bench, null, 2) + "\n");
console.log(md);
