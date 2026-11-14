import { expect, test, type Page, type Request } from "@playwright/test";
import { SAMPLE_REPO, SHA, sse, type ChatRequest, type RouterReply } from "../test/helpers/fake-web.ts";

/**
 * The built site in a real Chrome, served with its _headers (CSP and CORS), with GitHub and the AI router
 * replaced by route mocks: deterministic, no key, no network. The router is "https" so the page's CSP allows it.
 */

const ROUTER = "https://llm.test/v1";
const KEY = "e2e-key-41c7";
const PEER_HOST = "worldwideagenticweb.org";
const PEER_TOOL = "wp_content_plugins_wwaw_agent_widget_assets_worldwide_agenti";

const cors = { "access-control-allow-origin": "*", "access-control-expose-headers": "x-ratelimit-remaining, x-ratelimit-reset, x-ratelimit-limit" };
const limit = { "x-ratelimit-limit": "60", "x-ratelimit-remaining": "58", "x-ratelimit-reset": "1794650000" };

async function mockGitHub(page: Page): Promise<string[]> {
  const seen: string[] = [];
  await page.route("https://api.github.com/**", async (route) => {
    const url = new URL(route.request().url());
    seen.push(url.href);
    if (!url.pathname.startsWith("/repos/acme/shop/")) return route.fulfill({ status: 404, headers: { ...cors, ...limit }, json: { message: "Not Found" } });
    if (url.pathname.includes("/commits/")) return route.fulfill({ headers: { ...cors, ...limit }, body: SHA });
    const tree = Object.entries(SAMPLE_REPO).map(([path, text]) => ({ path, type: "blob", size: text.length }));
    return route.fulfill({ headers: { ...cors, ...limit }, json: { sha: SHA, tree, truncated: false } });
  });
  await page.route("https://raw.githubusercontent.com/**", async (route) => {
    const url = new URL(route.request().url());
    seen.push(url.href);
    const file = decodeURIComponent(url.pathname.split("/").slice(4).join("/"));
    const text = SAMPLE_REPO[file];
    return text === undefined ? route.fulfill({ status: 404, headers: cors, body: "404" }) : route.fulfill({ headers: cors, body: text });
  });
  return seen;
}

type Agent = "front" | "scanner" | "planner" | "other";
const agentOf = (req: ChatRequest): Agent => {
  const system = String(req.messages[0]?.content ?? "");
  if (system.startsWith("You are the front desk")) return "front";
  if (system.startsWith("You run the repository scan")) return "scanner";
  if (system.startsWith("You write the fix plan")) return "planner";
  return "other";
};
const toolResult = (req: ChatRequest, name: string) => req.messages.find((m) => m.role === "tool" && m.name === name)?.content;

/** The flow a capable model takes; the front agent's final answer names the first fix-plan step. */
function deskScript(req: ChatRequest): RouterReply {
  const agent = agentOf(req);
  if (agent === "scanner") return toolResult(req, "website_scan_repo") ? { text: String(toolResult(req, "website_scan_repo")) } : { tool: "website_scan_repo", args: { repo: "acme/shop", before: "2027-02-28" } };
  if (agent === "planner") return toolResult(req, "website_plan_fixes") ? { text: String(toolResult(req, "website_plan_fixes")) } : { tool: "website_plan_fixes", args: { scanId: "S1", before: "2027-02-28" } };
  if (!toolResult(req, "repo_scanner")) return { tool: "repo_scanner", args: { request: "acme/shop, before 2027-02-28" } };
  if (!toolResult(req, "fix_planner")) return { tool: "fix_planner", args: { request: "S1, before 2027-02-28" } };
  const plan = String(toolResult(req, "fix_planner")).replaceAll('\\"', '"');
  const first = /"order":1,"deadline":"([^"]+)"/.exec(plan)?.[1] ?? "nothing";
  return { text: `Scanned acme/shop. Fix first: **${first}**.` };
}

const askPeer = (req: ChatRequest): RouterReply =>
  toolResult(req, PEER_TOOL) ? { text: `Partner: ${String(toolResult(req, PEER_TOOL)).slice(0, 80)}` } : { tool: PEER_TOOL, args: { request: "What is the Open Agentic Web Challenge?" } };

async function mockRouter(page: Page, script: (req: ChatRequest) => RouterReply): Promise<Request[]> {
  const calls: Request[] = [];
  await page.route(`${new URL(ROUTER).origin}/**`, async (route) => {
    const request = route.request();
    // engine.js asks the router's origin for an agent-manifest.json, to spot another site's mock router. A real
    // router answers 404 there (a console line the runtime causes); this one answers "not a mock".
    if (!request.url().startsWith(`${ROUTER}/`)) return route.fulfill({ headers: cors, json: {} });
    if (request.method() === "OPTIONS") {
      return route.fulfill({ status: 204, headers: { ...cors, "access-control-allow-headers": "authorization, content-type", "access-control-allow-methods": "POST" } });
    }
    if (!request.url().endsWith("/chat/completions")) {
      // The settings panel may list the router's models.
      return route.fulfill({ headers: cors, json: { data: [{ id: "scripted-1" }] } });
    }
    calls.push(request);
    return route.fulfill({ headers: { ...cors, "content-type": "text/event-stream" }, body: sse(script(request.postDataJSON() as ChatRequest)) });
  });
  // The settings panel's "Save and start" keeps the tab's setup in sessionStorage; seed the same entries.
  await page.addInitScript(([router, key]) => {
    sessionStorage.setItem("nsweb-byok-tab-key", key);
    sessionStorage.setItem("nsweb-byok-router", router);
    sessionStorage.setItem("nsweb-byok-model", "scripted-1");
  }, [ROUTER, KEY] as const);
  return calls;
}

function watchConsole(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  page.on("pageerror", (e) => errors.push(e.message));
  return errors;
}

async function ask(page: Page, text: string): Promise<void> {
  await page.locator("#ns-input").fill(text);
  await page.locator("#ns-input").press("Enter");
}

test("the page boots the runtime with 4 website actions, under its CSP, with no console errors", async ({ page }) => {
  const errors = watchConsole(page);
  const res = await page.goto("/");
  expect(res!.headers()["content-security-policy"]).toContain("script-src 'self'");
  await expect(page.locator(".ns-action-status summary")).toHaveText("4 website actions connected");
  // Default router: the in-browser model, so no key is asked for.
  await expect(page.locator("#assistant-status")).toContainText("runs a small model in this tab");
  await expect(page.locator(".ns-llmbadge")).toHaveText("In-browser model, no key");
  await expect(page.locator("#timetable li")).toHaveCount(18);
  // COOP + COEP from _headers: isolated, so the CPU model can use threads.
  expect(await page.evaluate(() => crossOriginIsolated)).toBe(true);
  await expect(page.locator("#webmcp-status")).toContainText("does not offer it");
  expect(errors).toEqual([]);
});

test("in-browser model: asks before the download, and declining downloads nothing", async ({ page }) => {
  await mockGitHub(page);
  const hf: string[] = [];
  page.on("request", (r) => /huggingface\.co|hf\.co/.test(r.url()) && hf.push(r.url()));
  await page.goto("/");
  await ask(page, "What breaks in acme/shop before March 2027?");
  const card = page.getByRole("dialog", { name: /Download the in-browser model/ });
  await expect(card).toContainText("https://huggingface.co");
  await expect(card).toContainText(/about \d+ MB/);
  await card.getByRole("button", { name: "Not now" }).click();
  await expect(page.locator("#ns-msgs .ns-msg.bot").last()).toContainText("was not downloaded", { timeout: 15_000 });
  expect(hf).toEqual([]);
});

test("in-browser model: after approval the worker starts under its CSP and reports a failed download clearly", async ({ page }) => {
  const errors = watchConsole(page);
  const hf: string[] = [];
  // No real download here: Hugging Face answers 404, so the worker must start, ask for the files and fail cleanly.
  await page.route(/huggingface\.co|hf\.co/, (route) => (hf.push(route.request().url()), route.fulfill({ status: 404, headers: { "access-control-allow-origin": "*" }, body: "Not found" })));
  await page.goto("/");
  await ask(page, "Which shutdowns are still ahead this year?");
  await page.getByRole("dialog", { name: /Download the in-browser model/ }).getByRole("button", { name: /^Download/ }).click();
  await expect(page.locator("#ns-msgs .ns-msg.bot").last()).toContainText("could not load", { timeout: 30_000 });
  expect(hf.some((u) => u.includes("LiquidAI/LFM2.5-1.2B-Instruct-ONNX"))).toBe(true);
  // CSP violations would show up as console errors; a 404 from the model host is expected and the only one.
  expect(errors.filter((e) => !/404|Failed to load resource|Could not locate file|could not load/i.test(e))).toEqual([]);
});

test("WebMCP: the four read-only tools register with document.modelContext and answer", async ({ page }) => {
  // Chrome here has no WebMCP; a stand-in with the draft's registerTool(tool, {signal}) shape records the tools.
  await page.addInitScript(() => {
    const tools = new Map();
    (window as any).__webmcp = tools;
    Object.defineProperty(document, "modelContext", {
      value: { registerTool: (tool: any) => void tools.set(tool.name, tool) },
    });
  });
  await page.goto("/");
  await expect(page.locator("#webmcp-status")).toContainText("offers 4 read-only tools");
  const result = await page.evaluate(async () => {
    const tools = (window as any).__webmcp as Map<string, any>;
    const list = tools.get("shutdown_clerk.list_deadlines");
    const out = await list.execute({ before: "2027-02-28", upcomingOnly: true }, { signal: new AbortController().signal });
    const bad = await list.execute({ before: "soon" }, { signal: new AbortController().signal });
    return { names: [...tools.keys()], readOnly: [...tools.values()].every((t) => t.annotations.readOnlyHint), ok: out.ok, n: out.deadlines.length, bad };
  });
  expect(result.names).toEqual(["shutdown_clerk.scan_repo", "shutdown_clerk.list_deadlines", "shutdown_clerk.explain_finding", "shutdown_clerk.plan_fixes"]);
  expect(result).toMatchObject({ readOnly: true, ok: true, bad: { ok: false, reason: "Invalid arguments.before." } });
  expect(result.n).toBeGreaterThan(0);
});

test("peer, inbound: a site on another origin loads and runs this network after its visitor agrees", async ({ page }) => {
  const caller = "http://127.0.0.1:4175";
  const desk = "http://127.0.0.1:4174";
  const toDesk: { url: string; type: string; headers: Record<string, string> }[] = [];
  // Only what the caller's page itself requests; the bridge frame below runs on this site's own origin.
  page.on("request", (r) => r.url().startsWith(desk) && r.frame() === page.mainFrame() && toDesk.push({ url: r.url(), type: r.resourceType(), headers: r.headers() }));
  const github = await mockGitHub(page);
  await page.goto(`${caller}/`);
  await expect(page.locator("body[data-ready='1']")).toBeAttached();
  await ask(page, "What breaks in acme/shop before March 2027?");
  const card = page.locator(".ns-consent").last();
  await expect(card).toContainText("127.0.0.1:4174");
  await card.getByRole("button", { name: /allow|approve|continue/i }).first().click();
  // Shutdown Clerk's own partner call, one hop further, gets its own card: decline it.
  const second = page.locator(".ns-consent", { hasText: PEER_HOST });
  await second.getByRole("button", { name: /decline/i }).click({ timeout: 20_000 }).catch(() => {});
  await expect(page.locator("#ns-msgs .ns-msg.bot").last()).toContainText("mock", { timeout: 30_000 });
  const files = toDesk.map((r) => new URL(r.url).pathname);
  expect(files).toEqual(expect.arrayContaining(["/agent-manifest.json", "/shutdown_clerk.network.json"]));
  // Agent files are CORS fetches from the caller's origin, without credentials. (The runtime also opens this
  // site's action bridge in a hidden frame: a navigation, so it carries no Origin header; it is not counted.)
  const fetches = toDesk.filter((r) => r.type === "fetch");
  expect(fetches.length).toBeGreaterThanOrEqual(2);
  for (const r of fetches) {
    expect(r.headers.origin, r.url).toBe(caller);
    expect(r.headers.authorization, r.url).toBeUndefined();
    expect(r.headers.cookie, r.url).toBeUndefined();
  }
  // A peer gets no website_* tools (section 3.2: actions stay on their own origin), so nothing reads GitHub.
  expect(github).toEqual([]);
  const answer = await page.locator("#ns-msgs .ns-msg.bot").last().innerText();
  // The caller's tool result names who answered: this site's network, run in the caller's tab.
  expect(answer).toContain('"origin":"127.0.0.1:4174","network":"shutdown_clerk","agent":"shutdown_clerk"');
  const trace = await page.evaluate(() => document.body.innerText);
  expect(trace).not.toContain("failed validation");
});

test("the public agent files are readable from another origin", async ({ request }) => {
  for (const path of ["/agent-manifest.json", "/shutdown_clerk.network.json", "/links.json", "/agent-mcp.json", "/.well-known/nsdeploy.json"]) {
    const r = await request.get(path, { headers: { Origin: "https://caller.example" } });
    expect(r.status(), path).toBe(200);
    expect(r.headers()["access-control-allow-origin"], path).toBe("*");
  }
  const bridge = await request.get("/bridge/action-bridge.html");
  expect(bridge.headers()["content-security-policy"] ?? "").not.toContain("frame-ancestors");
  expect((await request.get("/runtime/sandbox-worker.js")).headers()["content-security-policy"]).toContain("connect-src 'none'");
});

test("manual scan: asks before contacting GitHub, then shows findings and the fix plan", async ({ page }) => {
  const errors = watchConsole(page);
  const github = await mockGitHub(page);
  await page.goto("/");
  await page.locator('input[name="repo"]').fill("acme/shop");
  await page.locator('input[name="before"]').fill("2027-02-28");
  await page.getByRole("button", { name: "Scan" }).click();

  const dialog = page.getByRole("dialog", { name: "Read acme/shop from GitHub?" });
  await expect(dialog).toContainText("https://api.github.com");
  await expect(dialog).toContainText("https://raw.githubusercontent.com");
  expect(github).toEqual([]);
  await dialog.getByRole("button", { name: "Read it once" }).click();

  const rows = page.locator("#scan-result table.findings tbody tr");
  await expect(rows).toHaveCount(6);
  await expect(rows.first()).toContainText("Node.js 26 becomes LTS");
  await expect(page.locator("#scan-result").getByRole("link", { name: "src/db.ts:3" })).toHaveAttribute("href", `https://github.com/acme/shop/blob/${SHA}/src/db.ts#L3`);
  await expect(page.locator("#scan-result ol.plan > li")).toHaveCount(3);
  // Commands and identifiers in backticks render as code, never as raw backticks.
  await expect(page.locator("#scan-result ol.plan > li").first().locator("p code").first()).toContainText("corepack");
  expect(await page.locator("#scan-result").innerText()).not.toContain("`");
  expect(github.filter((u) => u.startsWith("https://api.github.com"))).toHaveLength(2);
  expect(errors).toEqual([]);
});

test("manual scan: declining sends nothing to GitHub", async ({ page }) => {
  const github = await mockGitHub(page);
  await page.goto("/");
  await page.locator('input[name="repo"]').fill("acme/shop");
  await page.getByRole("button", { name: "Scan" }).click();
  await page.getByRole("button", { name: "Don't read it" }).click();
  await expect(page.locator("#scan-result [role=alert]")).toContainText("declined");
  expect(github).toEqual([]);
});

test("assistant: four agents answer through the website tools, the key goes only to the router", async ({ page }) => {
  const errors = watchConsole(page);
  const github = await mockGitHub(page);
  const calls = await mockRouter(page, deskScript);
  const sent: Request[] = [];
  page.on("request", (r) => sent.push(r));
  await page.goto("/");
  await expect(page.locator("#assistant-status")).toHaveText("Assistant connected.");
  await ask(page, "What breaks in acme/shop before March 2027?");
  await page.getByRole("dialog", { name: "Read acme/shop from GitHub?" }).getByRole("button", { name: "Allow GitHub for this visit" }).click();
  await expect(page.locator("#ns-msgs .ns-msg.bot").last()).toContainText("Fix first: Node.js 26 becomes LTS", { timeout: 20_000 });

  expect(calls.map((c) => agentOf(c.postDataJSON()))).toEqual(["front", "scanner", "scanner", "front", "planner", "planner", "front"]);
  // The exact scan the agents read is rendered by the page under the chat; the form's own result stays empty.
  const behind = page.locator("#agent-scan");
  await expect(behind).toBeVisible();
  await expect(behind.locator("table.findings tbody tr")).toHaveCount(6);
  await expect(behind.getByRole("link", { name: "src/db.ts:3" })).toHaveAttribute("href", `https://github.com/acme/shop/blob/${SHA}/src/db.ts#L3`);
  await expect(page.locator("#scan-result")).toBeEmpty();
  expect(github.filter((u) => u.startsWith("https://api.github.com"))).toHaveLength(2);
  for (const r of sent) {
    const auth = (await r.allHeaders())["authorization"];
    if (auth) expect(r.url().startsWith(ROUTER), r.url()).toBe(true);
    expect(r.url()).not.toContain(KEY);
    expect(r.postData() ?? "").not.toContain(KEY);
  }
  expect(errors).toEqual([]);
});

test("assistant: the consent card names the partner site, and declining contacts nothing there", async ({ page }) => {
  await mockRouter(page, (req) => (agentOf(req) === "front" ? askPeer(req) : { text: "n/a" }));
  const peer: string[] = [];
  page.on("request", (r) => r.url().includes(PEER_HOST) && peer.push(r.url()));
  await page.goto("/");
  await ask(page, "What is the Open Agentic Web Challenge?");
  const card = page.locator(".ns-consent").last();
  await expect(card).toContainText(PEER_HOST);
  await expect(card).toContainText("What is the Open Agentic Web Challenge?");
  await card.getByRole("button", { name: /decline/i }).click();
  await expect(page.locator("#ns-msgs .ns-msg.bot").last()).toContainText("declined", { timeout: 15_000 });
  expect(peer).toEqual([]);
});

test("peer, outbound: after the visitor agrees, the partner's network runs here on this visitor's router", async ({ page }) => {
  const calls = await mockRouter(page, (req) => (agentOf(req) === "front" ? askPeer(req) : { text: "The challenge runs until 2027-01-11 (fixture answer)." }));
  const base = "/wp-content/plugins/wwaw-agent-widget/assets/worldwide_agentic_web_widget/v1.0.9";
  const partner: { url: string; headers: Record<string, string> }[] = [];
  // The real partner sends no CORS header today (see agentweb-check); this stand-in serves the same files with it.
  await page.route(`https://${PEER_HOST}/**`, async (route) => {
    const r = route.request();
    partner.push({ url: r.url(), headers: r.headers() });
    const path = new URL(r.url()).pathname;
    if (path === `${base}/agent-manifest.json`) {
      return route.fulfill({ headers: cors, json: { networks: [{ name: "worldwide_agentic_web_widget", front_man: "guide", hocon: "./worldwide_agentic_web_widget.network.json" }], llm_router: { base_url: "https://api.openai.com/v1", mock: false, byok_router: "https://api.openai.com/v1" }, allowed_peers: [], peer_policy: { mode: "open", deny_origins: [] } } });
    }
    if (path === `${base}/worldwide_agentic_web_widget.network.json`) {
      return route.fulfill({ headers: cors, json: { metadata: { description: "Challenge guide (fixture)" }, llm_config: { model_name: "peer-chosen-model" }, tools: [{ name: "guide", function: { description: "Guide", parameters: { type: "object", properties: { request: { type: "string" } }, required: ["request"] } }, instructions: "Answer about the challenge.", tools: [] }] } });
    }
    return route.fulfill({ status: 404, headers: cors, body: "" });
  });
  await page.goto("/");
  await ask(page, "What is the Open Agentic Web Challenge?");
  const card = page.locator(".ns-consent").last();
  await expect(card).toContainText(PEER_HOST);
  await card.getByRole("button", { name: /allow|approve|continue/i }).first().click();
  await expect(page.locator("#ns-msgs .ns-msg.bot").last()).toContainText("Partner:", { timeout: 20_000 });
  // The partner's agent ran on this visitor's router and model, never the partner's (section 3.2 local execution).
  const models = calls.map((c) => (c.postDataJSON() as ChatRequest).model);
  expect(models.length).toBeGreaterThanOrEqual(3);
  expect(new Set(models)).toEqual(new Set(["scripted-1"]));
  expect(calls.some((c) => String((c.postDataJSON() as ChatRequest).messages[0]?.content).startsWith("Answer about the challenge."))).toBe(true);
  for (const r of partner) {
    expect(r.headers.authorization, r.url).toBeUndefined();
    expect(JSON.stringify(r.headers)).not.toContain(KEY);
  }
});

test("in-page agentweb-check: this site passes; a site without CORS fails at the browser", async ({ page }) => {
  // The caller fixture on port 4175 is served without _headers, so it sends no CORS header: a real block.
  await page.goto("/");
  const form = page.locator("#check-form");
  await form.getByLabel(/Site, manifest or network URL/).fill("http://127.0.0.1:4174/shutdown_clerk");
  await form.getByRole("button", { name: "Check" }).click();
  await expect(page.locator("#check-result .ok")).toHaveText("Every MUST check passed.");
  // Same origin as the page, so no CORS rows; every other row is there and none failed.
  await expect(page.locator("#check-result tbody tr.check-fail")).toHaveCount(0);
  expect(await page.locator("#check-result tbody tr").count()).toBeGreaterThan(15);
  await expect(page.locator("#check-result tbody")).not.toContainText("manifest.cors");
  await form.getByLabel(/Site, manifest or network URL/).fill("http://127.0.0.1:4175/caller");
  await form.getByRole("button", { name: "Check" }).click();
  await expect(page.locator("#check-result .error")).toHaveText("1 MUST check failed.");
  await expect(page.locator("#check-result tbody tr.check-fail")).toContainText("manifest.get");
  await expect(page.locator("#check-result tbody tr.check-fail")).toContainText("Failed to fetch");
});

test("phone width: no horizontal overflow, findings stacked with their labels", async ({ page }) => {
  await mockGitHub(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(page.locator(".ns-action-status summary")).toBeVisible();
  await page.locator('input[name="repo"]').fill("acme/shop");
  await page.getByRole("button", { name: "Scan" }).click();
  await page.getByRole("button", { name: "Read it once" }).click();
  await expect(page.locator("#scan-result ol.plan > li")).toHaveCount(3);
  const label = await page.locator("#scan-result td.where").first().evaluate((td) => getComputedStyle(td, "::before").content);
  expect(label).toBe('"Where"');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

// SHOTS=<folder> saves screenshots of the scan result at 1440 and 390 px (for the README and review).
test("screenshots", async ({ page }) => {
  test.skip(!process.env.SHOTS, "set SHOTS=<folder> to save screenshots");
  await mockGitHub(page);
  for (const [width, height] of [[1440, 1000], [390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await page.goto("/");
    await page.locator('input[name="repo"]').fill("acme/shop");
    await page.getByRole("button", { name: "Scan" }).click();
    await page.getByRole("button", { name: "Read it once" }).click();
    await expect(page.locator("#scan-result ol.plan > li")).toHaveCount(3);
    await page.screenshot({ path: `${process.env.SHOTS}/scan-${width}.png`, fullPage: true });
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/");
  await page.locator('input[name="url"]').fill(new URL("/", page.url()).href);
  await page.getByRole("button", { name: "Check" }).click();
  await expect(page.locator("#check-result .ok")).toBeVisible();
  await page.locator('section[aria-labelledby="check-heading"]').screenshot({ path: `${process.env.SHOTS}/check-1440.png` });
});
