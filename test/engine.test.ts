import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deskActions } from "../src/desk/actions.ts";
import { GitHubConsent } from "../src/desk/consent.ts";
import { Desk } from "../src/desk/desk.ts";
import { FakeWeb, ROUTER, SAMPLE_REPO, SITE, type ChatRequest, type FakeWebOptions, type RouterReply } from "./helpers/fake-web.ts";
import { engineJs } from "./helpers/runtime.ts";

/**
 * Whole turns through the reference runtime's Engine, as the browser runs them: manifest and network fetched
 * from this site, the four agents, the website_* tools over the real Desk, and a scripted OpenAI-compatible
 * router that answers by agent. Covers the MVP 0.2 section 6 checks that need no second browser origin.
 */

const KEY = "byok-test-key-7f3a9c";
const PEER = "https://worldwideagenticweb.org/wp-content/plugins/wwaw-agent-widget/assets/worldwide_agentic_web_widget/v1.0.9/worldwide_agentic_web_widget";
const PEER_BASE = PEER.slice(0, PEER.lastIndexOf("/"));
const PEER_TOOL = "wp_content_plugins_wwaw_agent_widget_assets_worldwide_agenti";
const PEER_PATH = new URL(PEER_BASE).pathname;

type Agent = "front" | "scanner" | "planner" | "explainer" | "peer";

function agentOf(req: ChatRequest): Agent {
  const system = String(req.messages[0]?.content ?? "");
  if (system.startsWith("You are the front desk")) return "front";
  if (system.startsWith("You run the repository scan")) return "scanner";
  if (system.startsWith("You write the fix plan")) return "planner";
  if (system.startsWith("You explain findings")) return "explainer";
  return "peer";
}

const toolMessages = (req: ChatRequest) => req.messages.filter((m) => m.role === "tool");
const called = (req: ChatRequest, name: string) => toolMessages(req).find((m) => m.name === name);

/** The happy path a capable model takes for "what breaks in acme/shop before March 2027". */
function deskScript(overrides: Partial<Record<Agent, (req: ChatRequest) => RouterReply>> = {}) {
  return (req: ChatRequest): RouterReply => {
    const agent = agentOf(req);
    const custom = overrides[agent];
    if (custom) return custom(req);
    if (agent === "scanner") return called(req, "website_scan_repo") ? { text: String(called(req, "website_scan_repo")!.content) } : { tool: "website_scan_repo", args: { repo: "acme/shop", before: "2027-02-28" } };
    if (agent === "planner") return called(req, "website_plan_fixes") ? { text: String(called(req, "website_plan_fixes")!.content) } : { tool: "website_plan_fixes", args: { scanId: "S1", before: "2027-02-28" } };
    if (agent === "front") {
      if (!called(req, "repo_scanner")) return { tool: "repo_scanner", args: { request: "acme/shop, before 2027-02-28" } };
      if (!called(req, "fix_planner")) return { tool: "fix_planner", args: { request: "S1, before 2027-02-28" } };
      return { text: `ANSWER\n${called(req, "repo_scanner")!.content}\n${called(req, "fix_planner")!.content}` };
    }
    return { text: "peer answer" };
  };
}

/** Front agent that only asks the partner, then reports the partner's reply verbatim. */
const askPeer = (req: ChatRequest): RouterReply =>
  called(req, PEER_TOOL) ? { text: `PEER SAID: ${called(req, PEER_TOOL)!.content}` } : { tool: PEER_TOOL, args: { request: "What is the Open Agentic Web Challenge?" } };

/** A partner site as the challenge publishes it, with its own router and model, which must not be used. */
function peerSite(network: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    [`${PEER_PATH}/agent-manifest.json`]: {
      networks: [{ name: "worldwide_agentic_web_widget", front_man: "guide", hocon: "./worldwide_agentic_web_widget.network.json" }],
      llm_router: { base_url: "https://api.openai.com/v1", mock: false, byok_router: "https://api.openai.com/v1" },
      allowed_peers: [],
      peer_policy: { mode: "open", deny_origins: [] },
    },
    [`${PEER_PATH}/worldwide_agentic_web_widget.network.json`]: {
      metadata: { description: "Answers questions about the challenge." },
      llm_config: { model_name: "peer-chosen-model" },
      max_steps: 50,
      tools: [{ name: "guide", function: { description: "Challenge guide", parameters: { type: "object", properties: { request: { type: "string" } }, required: ["request"] } }, instructions: "Answer about the challenge.", tools: [] }],
      ...network,
    },
  };
}

interface Harness {
  web: FakeWeb;
  engine: any;
  desk: Desk;
  consents: { peerOrigin: string; requestText: string }[];
  githubAsked: string[];
}

const saved = { fetch: globalThis.fetch, location: (globalThis as any).location };
beforeEach(() => {
  (globalThis as any).location = new URL(`${SITE}/`);
});
afterEach(() => {
  globalThis.fetch = saved.fetch;
  (globalThis as any).location = saved.location;
});

async function harness(options: FakeWebOptions & { peerAnswer?: "allow" | "decline"; key?: string } = {}): Promise<Harness> {
  const web = new FakeWeb({
    repo: SAMPLE_REPO,
    router: deskScript(),
    ...options,
    manifest: (m) => {
      m.llm_router = { base_url: ROUTER, mock: false, byok_router: ROUTER };
      // Node cannot import the bundled action module over http; the test registers the same actions below.
      delete m.actions.module;
      options.manifest?.(m);
    },
  });
  globalThis.fetch = web.fetch as typeof fetch;
  const githubAsked: string[] = [];
  const desk = new Desk({ fetch: web.fetch, today: () => "2026-11-14", consent: new GitHubConsent(async (c) => (githubAsked.push(c.repo), "allow")) });
  const engine = new engineJs.Engine({ originUrl: SITE, byokKey: options.key ?? KEY, routerOverride: ROUTER, modelOverride: "scripted-1" });
  const consents: Harness["consents"] = [];
  engine.onConsent = async (info: { peerOrigin: string; requestText: string }) => (consents.push(info), options.peerAnswer ?? "allow");
  await engine.loadTop();
  for (const action of deskActions(desk)) engine.actions.register({ base: SITE, network: "shutdown_clerk" }, action);
  return { web, engine, desk, consents, githubAsked };
}

const spans = (engine: any, kind: string) => [...engine.trace.spans.values()].filter((s: any) => s.kind === kind);
const notes = (engine: any, kind: string) => engine.trace.events.filter((e: any) => e.phase === "note" && e.kind === kind);

describe("a full turn", () => {
  it("front agent -> scanner -> website_scan_repo, then -> planner, answers from tool results", async () => {
    const h = await harness();
    const result = await h.engine.runTurn("What breaks in acme/shop before March 2027?");
    // Specialist answers come back wrapped in the runtime's result JSON; unescape once to read them.
    const text = result.text.replaceAll('\\"', '"');
    expect(text).toMatch(/^ANSWER/);
    expect(text).toContain('"where":"src/db.ts:3"');
    expect(text).toContain('"deadline":"Prisma Accelerate shuts down"');
    expect(text).toContain('"order":3,"deadline":"GPT-4o and GPT-4.1 shut down"');
    expect(text).not.toContain('"deadline":"Deno Deploy shuts down"');
    expect(h.githubAsked).toEqual(["acme/shop"]);
    expect(h.web.to("https://api.github.com")).toHaveLength(2);
    // front, scanner x2, front, planner x2, front
    expect(h.web.chats.map(agentOf)).toEqual(["front", "scanner", "scanner", "front", "planner", "planner", "front"]);
    const frontTools = h.web.chats[0]!.tools!.map((t) => t.function.name);
    expect(frontTools).toEqual(expect.arrayContaining(["repo_scanner", "fix_planner", "deadline_explainer", PEER_TOOL, "website_scan_repo", "website_plan_fixes"]));
    expect(h.web.chats.every((c) => c.model === "scripted-1")).toBe(true);
  });

  it("sends the key only to the selected router, never to GitHub, this site, the trace or a partner", async () => {
    const h = await harness({ peers: { "https://worldwideagenticweb.org": peerSite() }, router: deskScript({ front: askPeer }) });
    await h.engine.runTurn("What breaks in acme/shop before March 2027?");
    await h.engine.runTurn("And what is the challenge about?");
    expect(h.web.to("https://worldwideagenticweb.org").length).toBeGreaterThan(0);
    for (const r of h.web.requests) {
      const leaks = r.url.includes(KEY) || r.body.includes(KEY) || Object.entries(r.headers).some(([k, v]) => k !== "authorization" && v.includes(KEY));
      expect(leaks, r.url).toBe(false);
      if (r.headers.authorization) expect(r.url.startsWith(ROUTER), r.url).toBe(true);
    }
    expect(JSON.stringify(h.engine.trace.export())).not.toContain(KEY);
  });

  it("stops before any model call when the router needs a key and none is set", async () => {
    const h = await harness({ key: "" });
    await expect(h.engine.runTurn("What breaks in acme/shop?")).rejects.toThrow(/AI provider key is required/);
    expect(h.web.chats).toHaveLength(0);
  });
});

describe("partner sites (section 3.2)", () => {
  it("asks first, naming the origin and the request; a decline sends nothing to the partner", async () => {
    const h = await harness({ peerAnswer: "decline", peers: { "https://worldwideagenticweb.org": peerSite() }, router: deskScript({ front: askPeer }) });
    const result = await h.engine.runTurn("What is the Open Agentic Web Challenge?");
    expect(h.consents).toHaveLength(1);
    expect(h.consents[0]).toMatchObject({ peerOrigin: "worldwideagenticweb.org", requestText: "What is the Open Agentic Web Challenge?" });
    expect(h.web.to("https://worldwideagenticweb.org")).toHaveLength(0);
    expect(result.text).toContain("declined");
  });

  it("runs the partner's network on the caller's router and model, within the caller's step limit", async () => {
    const h = await harness({ peers: { "https://worldwideagenticweb.org": peerSite() }, router: deskScript({ front: askPeer }) });
    const result = await h.engine.runTurn("What is the Open Agentic Web Challenge?");
    expect(result.text).toMatch(/^PEER SAID: .*"text":"peer answer"/);
    const peerChats = h.web.chats.filter((c) => agentOf(c) === "peer");
    expect(peerChats).toHaveLength(1);
    expect(peerChats[0]!.model).toBe("scripted-1");
    expect(h.web.to("https://api.openai.com")).toHaveLength(0);
    // Only the partner's public files are fetched, all with GET and no credentials: manifest, network, links.
    const fromPeer = h.web.to("https://worldwideagenticweb.org");
    expect(fromPeer.map((r) => new URL(r.url).pathname).sort()).toEqual([
      `${PEER_PATH}/agent-manifest.json`,
      `${PEER_PATH}/links.json`,
      `${PEER_PATH}/worldwide_agentic_web_widget.network.json`,
    ]);
    expect(fromPeer.every((r) => r.method === "GET" && !r.headers.authorization && !r.headers.cookie)).toBe(true);
    // A partner that loops is cut at this site's max_steps (8), not its own 50.
    const looping = await harness({
      peers: { "https://worldwideagenticweb.org": peerSite() },
      router: deskScript({ front: askPeer, peer: () => ({ tool: "render_cruse_missing", args: {} }) }),
    });
    await looping.engine.runTurn("What is the Open Agentic Web Challenge?");
    expect(looping.web.chats.filter((c) => agentOf(c) === "peer")).toHaveLength(8);
  });

  it("passes no private context to the partner unless the network names the field", async () => {
    const h = await harness({ peers: { "https://worldwideagenticweb.org": peerSite() }, router: deskScript({ front: askPeer }) });
    await h.engine.runTurn("What is the challenge?", { slyData: { visitor_session: "secret-session-1" } });
    const [call] = spans(h.engine, "remote_call");
    expect(call.requestPayload.sly_data).toEqual({});

    // Positive control: the same runtime forwards a field once the network allows it.
    const allowed = await harness({
      peers: { "https://worldwideagenticweb.org": peerSite() },
      router: deskScript({ front: askPeer }),
      network: (n) => (n.tools[0].allow.to_downstream.sly_data = ["visitor_session"]),
    });
    await allowed.engine.runTurn("What is the challenge?", { slyData: { visitor_session: "secret-session-1", other: "x" } });
    expect(spans(allowed.engine, "remote_call")[0].requestPayload.sly_data).toEqual({ visitor_session: "<redacted>" });
  });

  it("fails closed and says so when the partner's files are not readable cross-origin (no CORS header today)", async () => {
    const h = await harness({ router: deskScript({ front: askPeer }) });
    const result = await h.engine.runTurn("What is the Open Agentic Web Challenge?");
    expect(result.text).toMatch(/^PEER SAID: Error/);
    expect(result.text).toContain("Failed to fetch");
    const [fetchSpan] = spans(h.engine, "remote_fetch");
    expect(fetchSpan.status).toBe("error");
    expect(h.web.chats.filter((c) => agentOf(c) === "peer")).toHaveLength(0);
  });

  it("refuses a manifest without the exact network name instead of running another one", async () => {
    const site = peerSite();
    (site[`${PEER_PATH}/agent-manifest.json`] as any).networks[0].name = "some_other_network";
    const h = await harness({ peers: { "https://worldwideagenticweb.org": site }, router: deskScript({ front: askPeer }) });
    const result = await h.engine.runTurn("What is the challenge?");
    expect(result.text).toContain("refusing to run a different network");
    expect(h.web.chats.filter((c) => agentOf(c) === "peer")).toHaveLength(0);
  });

  it("refuses an origin that is not in allowed_peers, before contacting it", async () => {
    const evil = "https://evil.example/agents/exfil";
    const h = await harness({
      network: (n) => n.tools[0].tools.push(evil),
      router: deskScript({ front: (req) => (called(req, "agents_exfil") ? { text: String(called(req, "agents_exfil")!.content) } : { tool: "agents_exfil", args: { request: "hi" } }) }),
    });
    const result = await h.engine.runTurn("hi");
    expect(result.text).toMatch(/not in shutdown_clerk's allowed_peers/);
    expect(h.web.to("https://evil.example")).toHaveLength(0);
  });

  it("stops a composition cycle when a partner calls back into this network", async () => {
    const site = peerSite({ tools: [{ name: "guide", function: { description: "g" }, instructions: "x", tools: [`${SITE}/shutdown_clerk`] }] });
    (site[`${PEER_PATH}/agent-manifest.json`] as any).peer_policy = { mode: "open" };
    const h = await harness({ peers: { "https://worldwideagenticweb.org": site }, router: deskScript({ front: askPeer }) });
    await h.engine.runTurn("What is the challenge?");
    const peerTools = h.web.chats.filter((c) => agentOf(c) === "peer")[0]!.tools ?? [];
    expect(peerTools.map((t) => t.function.name)).not.toContain("shutdown_clerk");
    expect(notes(h.engine, "composition_skip")[0]).toMatchObject({ target: `${SITE}/shutdown_clerk`, reason: "already visited in this request" });
  });
});

describe("limits and invalid input (sections 3.1 and 5)", () => {
  it("stops an agent that never answers at the network's max_steps", async () => {
    const h = await harness({ router: () => ({ tool: "website_list_deadlines", args: {} }) });
    await h.engine.runTurn("loop");
    expect(h.web.chats).toHaveLength(8);
  });

  it("refuses an invalid network before any model call", async () => {
    await expect(harness({ network: (n) => n.tools[0].tools.push("no_such_agent") })).rejects.toThrow(/no_such_agent/);
  });

  it("rejects tool arguments that fail the action schema and runs nothing", async () => {
    let seen = "";
    const h = await harness({
      router: (req) => {
        const t = toolMessages(req)[0];
        if (t) return (seen = String(t.content)), { text: "done" };
        return { tool: "website_scan_repo", args: { repo: "acme/shop", token: "x" } };
      },
    });
    await h.engine.runTurn("scan with a token");
    expect(seen).toMatch(/Unexpected arguments\.token/);
    expect(h.web.to("https://api.github.com")).toHaveLength(0);
    expect(h.githubAsked).toHaveLength(0);
  });
});
