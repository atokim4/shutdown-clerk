// The in-browser model on real repositories: whole turns through the reference runtime's Engine, with the
// network and manifest this site publishes, real GitHub reads, and the local router backed by the same
// TransformersBackend the page's worker runs (here on onnxruntime-node, CPU only, greedy decoding).
//
// Scores each answer against bench/ground-truth.json (the deterministic scan): did the agents scan the right
// repository with the right date, how many of the in-window file:line findings the answer names, and how many
// file:line references it names that the scan never returned. Writes bench/local-model-results.json.
//
// Run: npm run bench:truth && npm run bench:model   (slow: minutes per model call on a small CPU)

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { it } from "vitest";
import { deskActions } from "../src/desk/actions.ts";
import { GitHubConsent } from "../src/desk/consent.ts";
import { Desk } from "../src/desk/desk.ts";
import { LOCAL_MODEL, LOCAL_ROUTER_URL, LocalRouter, type Backend } from "../src/local-llm/router.ts";
import { TransformersBackend } from "../src/local-llm/transformers-backend.ts";
import { score } from "./score.ts";

const load = (file: string): Promise<any> => import(new URL(`../public/runtime/${file}`, import.meta.url).href);
const SITE = "http://desk.bench";
const PUBLIC = new URL("../public/", import.meta.url);
const ONLY = process.env.BENCH_REPOS?.split(",");

interface Truth {
  before: string;
  today: string;
  results: { repo: string; commit?: string; findingsInWindow?: number; findings?: { id: string; where: string; deadline: string; date: string }[] }[];
}

/** This site's published files for the Engine, with the manifest's router set to the local model; everything else is the real network. */
function siteFetch(realFetch: typeof fetch): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.origin !== SITE) return realFetch(input, init);
    if (url.pathname === "/agent-manifest.json") {
      const manifest = JSON.parse(readFileSync(new URL("agent-manifest.json", PUBLIC), "utf8"));
      manifest.llm_router = { ...manifest.llm_router, base_url: LOCAL_ROUTER_URL, mock: false };
      delete manifest.actions.module; // registered below: Node cannot import the bundled module over http
      return Response.json(manifest);
    }
    try {
      return new Response(readFileSync(new URL(`.${url.pathname}`, PUBLIC)));
    } catch {
      return new Response("Not found", { status: 404 });
    }
  }) as typeof fetch;
}

/** Times each model call, around the real backend. */
class TimedBackend implements Backend {
  readonly calls: { promptTokens: number; outputTokens: number; ms: number; head: string }[] = [];
  constructor(private readonly inner: Backend) {}
  get modelId() {
    return this.inner.modelId;
  }
  async generate(...args: Parameters<Backend["generate"]>) {
    const r = await this.inner.generate(...args);
    this.calls.push({ promptTokens: r.promptTokens, outputTokens: r.outputTokens, ms: r.ms, head: args[0][0]!.content.slice(0, 30) });
    return r;
  }
}

it("answers the five benchmark questions with the in-browser model", async () => {
  const truth = JSON.parse(readFileSync(new URL("./ground-truth.json", import.meta.url), "utf8")) as Truth;
  const [llmJs, engineJs] = await Promise.all([load("llm.js"), load("engine.js")]);
  const realFetch = globalThis.fetch;
  globalThis.fetch = siteFetch(realFetch);
  (globalThis as any).location = new URL(`${SITE}/`);

  const started = performance.now();
  const backend = new TimedBackend(await TransformersBackend.load("wasm", { cacheDir: fileURLToPath(new URL("../.cache/models", import.meta.url)) }));
  const loadMs = Math.round(performance.now() - started);
  llmJs.registerBrowserRouter(LOCAL_ROUTER_URL, new LocalRouter(backend, { maxNewTokens: 512 }));

  const resultsUrl = new URL("./local-model-results.json", import.meta.url);
  // Runs of other repositories from earlier invocations stay (BENCH_REPOS runs a subset).
  const runs: any[] = ONLY ? ((() => { try { return JSON.parse(readFileSync(resultsUrl, "utf8")).runs; } catch { return []; } })()).filter((r: any) => !ONLY.includes(r.repo)) : [];
  for (const t of truth.results.filter((r) => !ONLY || ONLY.includes(r.repo))) {
    const question = `What breaks in ${t.repo} before March 2027?`;
    const desk = new Desk({ fetch: realFetch, today: () => truth.today, consent: new GitHubConsent(async () => "always") });
    const engine = new engineJs.Engine({ originUrl: SITE });
    engine.onConsent = async () => "decline"; // partner sites are not part of this benchmark
    await engine.loadTop();
    const actionCalls: { name: string; args: Record<string, unknown> }[] = [];
    for (const action of deskActions(desk)) {
      const execute = action.execute;
      engine.actions.register({ base: SITE, network: "shutdown_clerk" }, { ...action, execute: (args: Record<string, unknown>, meta: unknown) => (actionCalls.push({ name: action.name, args }), execute(args, meta as never)) });
    }
    const before = backend.calls.length;
    const t0 = performance.now();
    let answer = "";
    let error: string | null = null;
    try {
      answer = (await engine.runTurn(question)).text;
    } catch (e) {
      error = (e as Error).message;
    }
    const ms = Math.round(performance.now() - t0);
    // The order agents and tools ran in, from the runtime's own trace.
    const path = [...engine.trace.spans.values()].filter((s: any) => s.kind === "agent" || s.kind === "tool").map((s: any) => (s.kind === "agent" ? `agent:${s.agent}` : `tool:${s.tool ?? s.name}`));
    const scanArgs = actionCalls.filter((c) => c.name === "scan_repo").map((c) => c.args);
    const run = { repo: t.repo, question, ms, error, modelCalls: backend.calls.slice(before), path, actionCalls, answer, score: score(answer, t, scanArgs) };
    runs.push(run);
    console.log(JSON.stringify({ repo: t.repo, ms, error, calls: run.modelCalls.length, score: run.score }));
    writeFileSync(resultsUrl, JSON.stringify({ model: LOCAL_MODEL.id, dtype: LOCAL_MODEL.dtypes.wasm.dtype, backend: "onnxruntime-node, CPU", loadMs, today: truth.today, runs }, null, 2) + "\n");
  }
  globalThis.fetch = realFetch;
});
