# Shutdown Clerk

Vendors retire things on fixed dates: OpenAI and Claude model IDs, Gemini 2.5, Prisma Accelerate, Postgres 14
images, corepack in Node 26, Supabase CLI v3, Deno Deploy, n8n 3.0, ESLint 9. Shutdown Clerk is an open
agentic website for the [Open Agentic Web](https://github.com/cognizant-ai-labs/agentic-web) MVP profile 0.2
where you ask "what breaks in owner/repo before March?". Four agents in your browser read the public
repository and answer with the file, line and date of each finding. The page adds a table with links to the exact
commit and a fix plan ordered by date, and the timetable links the official notice for each deadline.

It also ships `agentweb-check`, a validator that tests any published agentic website against the spec, as a
CLI and on the page, with a census of 13 public sites.

Live: https://shutdown-clerk.pages.dev/ (agent network:
https://shutdown-clerk.pages.dev/shutdown_clerk.network.json). A personal project by Sunnatulla E. GPU speed in
a browser has not been measured (see [the benchmark](#benchmark)).

## What it does

- **Scan form (no AI):** paste `owner/repo`, agree to the GitHub card, get the findings table and the fix plan.
- **Chat with the clerk:** ask in plain language. With the default 1.2B model, the model picks the action and its
  arguments, and the text of a scan or timetable answer is then written by the site's code from the result
  (`readyAnswer` in `src/local-llm/router.ts`), because the model garbled places and dates when it retold them.
  Explanations, fix plans and partner answers are in the model's own words and can get a detail wrong. The exact
  scan is always rendered under the chat. With your own key, a hosted model writes the whole answer.
- **Agent network** (`public/shutdown_clerk.hocon`, published as `shutdown_clerk.network.json`):
  `shutdown_clerk` (front) delegates to `repo_scanner`, `fix_planner` and `deadline_explainer`, and can ask the
  challenge's own site (`worldwideagenticweb.org`) behind the runtime's consent card.
- **Site actions** (all `read`, with input and output schemas): `scan_repo`, `list_deadlines`,
  `explain_finding`, `plan_fixes`. They run detect-only checkers for OpenAI and Claude model retirements,
  Prisma Accelerate, Postgres 18 images, Node 26, Supabase CLI v3 and platform changes, Deno Deploy and Val
  Town, n8n 3.0, ESLint 10, Gemini 2.5, Google Custom Search and Perspective, against a dated timetable.
- **Default model in your tab** (`browser://local`): LFM2.5 1.2B Instruct (Liquid AI) on transformers.js in a
  Web Worker, WebGPU when the browser has it, else WebAssembly on the CPU. The page asks before the one-time
  download (760 MB on WebGPU, 850 MB on CPU, from huggingface.co). No key, no provider. With your own key
  (AI model settings) the same network runs on a hosted model instead.
- **WebMCP:** the four site actions are registered with `document.modelContext.registerTool` (WebMCP draft of
  13 November 2026), read-only, with the same input validation and the same GitHub consent card, so an AI agent
  in the browser can call them without the chat.
- **agentweb-check:** `node tools/agentweb-check.ts <url>` or the form on the page. It reads the manifest, the
  network and `links.json` with no credentials, checks CORS, exact network names, the resolved data-only form,
  the graph (with the reference runtime's own validator), keys in public files and the limits, and prints the
  spec sentence behind every failed check. [The census](#census) has the results for 13 public sites.
- **Privacy:** the repository is fetched by your browser (2 GitHub API calls, then files from
  raw.githubusercontent.com), only after you agree. Nothing is sent to this site or stored. With the default
  model, chat and scan results never leave the tab. With your own key, they go to the provider you pick and the
  key is sent only to that provider.

## How it meets the spec

| MVP 0.2 | Here |
|---|---|
| 2, 2.2 data-only resolved network | Built from HOCON by the reference build script; test walks the JSON for includes, substitutions and code fields |
| 2.1 private context named | Front agent `allow` passes no sly_data either way; test proves a partner gets `{}`, and gets a field only once allowed |
| 1, 4 default router | `browser://local`: an in-browser model, so neither the site nor the visitor pays; BYOK switches to `byok_router` (tested in Node and Chrome) |
| 3 browser runtime | The reference runtime in `public/runtime/` (Apache-2.0) with one documented edit for keyless in-browser routers (see its README) |
| 3.1 limits | `max_steps` 8; a looping agent or partner stops at 8 model calls (tested) |
| 3.2 consent, exact network name, fail closed | Partner card before any contact; wrong network name refused; unreadable partner reported as an error (tested) |
| 3.2 consent for GitHub | The page asks before the first GitHub request, naming both origins; declining sends nothing (tested) |
| 3.2 peers, both ways | Chrome test with two origins: a caller site on port 4175 loads and runs this network after its visitor agrees (CORS fetches, no credentials); this site runs a partner's network on its own visitor's router (tested) |
| 3.3, 3.4 public files with CORS | `public/_headers`; `tools/serve.mjs` applies it locally and the e2e suite checks it |
| 4 key handling | Key only in the `Authorization` header to the chosen router; never in GitHub, partner or trace data (tested) |
| 5 restrictive CSP | `script-src 'self'`, no third-party scripts (sent by `_headers`, see Hosting) |

## Run it

Node 22+.

```sh
npm install
npm run network     # HOCON -> network JSON + discovery files
npm run build       # checks the network is up to date, type-checks, builds dist/
node tools/serve.mjs dist --port 4174   # serves dist/ with the _headers rules
```

Open http://127.0.0.1:4174. The scan form and the validator work without any model. The chat asks before it
downloads the in-browser model; or add a key in AI model settings for an OpenAI-compatible router that allows
browser calls.

Hosting: `dist/` is a static site. Host it at a domain root on a host that reads `_headers` (Cloudflare Pages
or Netlify): that file carries the CORS headers for the agent files, the page and worker CSP, and COOP/COEP
so the CPU model can use several threads. Asset URLs are relative, so the build also runs under a path (a
GitHub Pages project site), but such hosts ignore `_headers`: agent files still get CORS there (GitHub Pages
sends `Access-Control-Allow-Origin: *`), while the CSP and cross-origin isolation are lost and the CPU model
runs on one thread. Cloudflare Pages serves files up to 25 MiB, so `npm run build` splits onnxruntime's
WebAssembly file into two parts (`tools/split-wasm.mjs`) and the model worker joins them before it starts
onnxruntime.

Check any agentic site:

```sh
node tools/agentweb-check.ts https://site.example/agents/network_name     # or a manifest / network URL
node tools/agentweb-check.ts https://site.example/ --json
node tools/census.ts                                                       # every site in census/sites.txt
```

Exit code 1 means a MUST failed.

## Tests

```sh
npm test            # vitest: checkers, desk logic, network and manifest, full runtime turns
npm run e2e         # Playwright in Chrome (CHROME_PATH), GitHub and the router mocked
```

The runtime tests drive the real `Engine` with a scripted router: the full four-agent turn, key isolation,
partner consent, private context, CORS failure, wrong network name, denied origin, composition cycle, step
limits, invalid network and schema-rejected arguments. The local-router tests run whole turns through
`browser://local` with a scripted model and check that nothing goes to a provider.

The model benchmark (slow, real network, not part of `npm test`):

```sh
npm run bench:truth   # deterministic scans of bench/repos.json -> bench/ground-truth.json
npm run bench:model   # the in-browser model's code path on those questions -> bench/local-model-results.json
node bench/report.ts  # rescore and rewrite the benchmark section below
```

## Layout

- `public/` published files: page assets copied as-is, the HOCON, manifest, network JSON, `links.json`,
  `_headers`, `runtime/`
- `src/desk/` site actions and the scan logic; `src/scan/` the checkers and GitHub loader
- `src/local-llm/` the `browser://local` router, its model worker and the tool-call parser
- `src/check/` agentweb-check; `tools/agentweb-check.ts` and `tools/census.ts` run it from Node
- `src/webmcp.ts` the WebMCP registration
- `bench/` the real-repository benchmark; `census/` the validator's census (`node tools/census.ts` rewrites
  the census section below)
- `tools/agentify/` the build and partner-check scripts from the spec repo's agentify-website skill (Apache-2.0)

## Benchmark

The in-browser model on real repositories.

<!-- benchmark:start -->
Question asked for each: "What breaks in <owner/repo> before March 2027?" (today 2026-11-14). Expected
findings come from the deterministic scan (`npm run bench:truth`, no AI): the file:line the checkers report for
deadlines on or before 2027-02-28.

Model: LiquidAI/LFM2.5-1.2B-Instruct-ONNX (q4), greedy decoding, through the reference runtime's Engine with this site's
published network and the `browser://local` router code the page uses. Backend: onnxruntime-node, CPU, on a
2-core server with no GPU. **These are CPU numbers only. Speed in a browser with WebGPU was not measured.**

| Repository | Findings in window | Path the agents took | Right repo scanned | `before` passed | Findings named (file:line) | Locations named that the scan never returned | Model calls | Time |
|---|---|---|---|---|---|---|---|---|
| spliit-app/spliit | 6 | agent:deadline_desk → tool:website_scan_repo | yes | 2027-03-01 | 3 of 6 | .devcontainer/docker-compose.yml:16 | 2 | 587 s |
| go-cart-io/cartogram-docker | 1 | agent:deadline_desk → tool:website_scan_repo | yes | 2027-03-01 | 1 of 1 | none | 2 | 413 s |
| vaibhavchavhan45/blog-app-hono-cf-workers | 5 | agent:deadline_desk → tool:website_scan_repo | yes | 2027-03-01 | 3 of 5 | none | 2 | 549 s |
| 5ouma/reproxy | 0 | agent:deadline_desk → tool:website_scan_repo | yes | 2027-03-01 | 0 of 0 | none | 2 | 384 s |

`deadline_desk` is this network's name before the rename to Shutdown Clerk; the runs predate it.

No result for: getzep/graphiti (see the notes below the table).

Model calls: 8, 1919 s in total, mean prompt 3048 tokens, mean
output 237 tokens, about 1.0 output tokens a second including prefill.

How it is scored: "Findings named" counts expected file:line pairs that appear in the answer as text or as a
GitHub line link. "Locations named that the scan never returned" are file:line pairs in the answer that are not
in the scan: an invented or mangled location. The notes below read every answer by hand.
<!-- benchmark:end -->

Notes from reading every answer (2026-11-14):

- In all four finished runs the front agent made the right call: `website_scan_repo` on the right repository.
  For "before March 2027" it passed `before: 2027-03-01`, and that limit is inclusive, so it is one day past
  the expected window; no deadline falls on that day, so the findings are the same. Dates, deadline names and
  the commit came through right.
- The free text around the facts is where it slips. On cartogram-docker it advised Postgres "≥15.4" (not from the
  scan) and claimed a Node 26 pin that does not exist. On spliit it mangled one location (`compose.yaml:16` became `.devcontainer/docker-compose.yml:16`)
  and dropped `/blob/<commit>` from one link. On reproxy (no findings in the window) it turned a scan note
  into an "issue" with made-up advice. This is why the page shows the exact scan under the chat.
- getzep/graphiti (10 findings) has no result: the benchmark process was killed partway through on this
  2-core, 4 GB server, most likely out of memory with the longer scan in the prompt. Not retried here.
- The runs were made on 2026-11-14 before the project was renamed from "Deadline Desk"; the prompts differ
  only in that name.

Changed on 2026-12-24, after asking the five sample questions through the same code in Node: the router passes the
scan's own text on instead of asking the model to retell it, and the prompt goes in 512 tokens at a time, because
this model file computes scores for every prompt token (over 1 GB for a 4,000-token prompt in one pass). The table
above predates both changes. The model has not been run end to end inside a browser by the author yet.

## Census

agentweb-check on every public agentic website found for the challenge.

<!-- census:start -->
Checked 2026-12-18 17:20 UTC against MVP Profile 0.2, reading only public agent files with
`Origin: https://caller.example` and no credentials. "listed" is the challenge repository's `docs/agentic_websites.md`;
"found" is a public challenge entry whose README links a live site. Full details per check: `census/results.json`.

11 of 13 sites pass every MUST check. Levels: MUST = a MUST sentence of the spec; REQUIRED =
content the spec lists as required without a MUST sentence (section 2.1 minimum content, section 3.3 table);
SHOULD = a SHOULD sentence. CORS is checked as a peer would meet it: section 3.4 lets a site that is only used on
its own origin skip CORS, but then no other site can call its network.

| Kind | Site | Network | MUST failed | Required content missing | SHOULD not met | Could not read |
|---|---|---|---|---|---|---|
| listed | worldwideagenticweb.org/…/worldwide_agentic_web_widget.network.json | worldwide_agentic_web_widget | none | none | none | none |
| found | jaw1jennaira.github.io/jennaira-store/ | jennaira_laptop | none | none | network.sly-data | none |
| found | class-now.github.io/deadline-desk/deadline_desk | deadline_desk | manifest.get | none | none | none |
| found | dawai-saathi-362.pages.dev/ | dawai_saathi | none | none | network.limits | none |
| found | janaushadhi-price-desk.pages.dev/ | jan_aushadhi_prices | none | none | network.limits | none |
| found | hkmpn9s6dh-commits.github.io/hackathon-2026-saddle-spoke/ | saddle_and_spoke | none | none | network.sly-data | none |
| found | hkmpn9s6dh-commits.github.io/hackathon-2026-saddle-spoke/peer/ | bellwether_parts | none | manifest.router | none | none |
| found | hkmpn9s6dh-commits.github.io/hackathon-2026-saddle-and-spoke/ | saddle_and_spoke | network.schema | none | network.limits | none |
| found | pham-canh.github.io/trip-relay/ | skyline_air | none | none | network.sly-data | none |
| found | gpaschercher-sudo.github.io/homeconnect-agentic-peer/ | homeconnect_scheduler | none | none | network.sly-data | none |
| found | gpaschercher-sudo.github.io/moveco-agentic-peer/ | moveco_dispatch | none | none | network.sly-data | none |
| found | gpaschercher-sudo.github.io/permitflow-agentic-peer/ | permitflow_advisor | none | none | network.sly-data | none |
| found | gpaschercher-sudo.github.io/powerflow-agentic-peer/ | powerflow_grid | none | none | network.sly-data | none |

What the checks mean: run `node tools/agentweb-check.ts <url>` for any row; each failed line prints the spec sentence it tests.
<!-- census:end -->

## Licence

Apache-2.0. The runtime and the agentify scripts are from cognizant-ai-labs/agentic-web (Apache-2.0). The
model is not part of this repository: the visitor's browser downloads it from Hugging Face under the
[LFM Open License v1.0](https://huggingface.co/LiquidAI/LFM2.5-1.2B-Instruct-ONNX/blob/main/LICENSE).
