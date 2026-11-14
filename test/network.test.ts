import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { hoconJs, kernelJs } from "./helpers/runtime.ts";

const read = (path: string) => readFileSync(new URL(`../public/${path}`, import.meta.url), "utf8");
const manifest = JSON.parse(read("agent-manifest.json"));
const networkText = read("shutdown_clerk.network.json");
const network = JSON.parse(networkText);

const PEER = "https://worldwideagenticweb.org/wp-content/plugins/wwaw-agent-widget/assets/worldwide_agentic_web_widget/v1.0.9/worldwide_agentic_web_widget";

describe("published network (MVP 0.2 sections 2, 2.1, 2.2)", () => {
  it("is valid for the reference runtime, with the manifest's front agent", () => {
    const net = new kernelJs.AgentNetwork(network, "shutdown_clerk");
    const v = kernelJs.validateNetwork(net);
    expect(v.errors).toEqual([]);
    expect(net.findFrontMan()).toBe(manifest.networks[0].front_man);
    expect(v.externals).toEqual([PEER]);
  });

  it("is resolved, declarative data: no includes, substitutions, coded tools or local paths", () => {
    expect(networkText).not.toMatch(/\$\{|file:\/\/|\/workspace\/|\/home\//);
    const keys: string[] = [];
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) (keys.push(k), walk(x));
    };
    walk(network);
    expect(keys).not.toContain("include");
    const agents: Record<string, unknown>[] = network.tools;
    for (const a of agents) {
      for (const key of ["class", "toolbox", "command", "args", "module"]) expect(a).not.toHaveProperty(key);
    }
    expect(network.metadata.description).toBeTruthy();
  });

  it("has four agents with request schemas, each reachable from the front agent", () => {
    const names = network.tools.map((a: { name: string }) => a.name);
    expect(names).toEqual(["shutdown_clerk", "repo_scanner", "fix_planner", "deadline_explainer"]);
    const front = network.tools[0];
    for (const a of network.tools) {
      expect(a.function.parameters.required).toEqual(["request"]);
      expect(a.instructions.length).toBeLessThan(5500);
      if (a !== front) expect(front.tools).toContain(a.name);
    }
  });

  it("names its private-context fields explicitly: none cross a boundary in either direction", () => {
    const front = network.tools[0];
    expect(front.allow).toEqual({ to_downstream: { sly_data: [] }, to_upstream: { sly_data: [] } });
    expect(kernelJs.filterSlyData({ byok: "k", session: "s" }, kernelJs.allowedDownstreamSly(front) || [])).toEqual({});
  });

  it("matches its HOCON source (the build's --check is up to date)", () => {
    const out = execFileSync("node", ["tools/agentify/scripts/build_network.mjs", "public/shutdown_clerk.hocon", "--manifest", "public/agent-manifest.json", "--check"], {
      cwd: new URL("..", import.meta.url),
      encoding: "utf8",
    });
    expect(out).toMatch(/^OK/m);
    const parsed = hoconJs.parseHocon(read("shutdown_clerk.hocon"));
    expect(parsed.tools.map((a: { name: string }) => a.name)).toEqual(network.tools.map((a: { name: string }) => a.name));
  });
});

describe("manifest and peer metadata (sections 3.2, 3.3, 4)", () => {
  it("lists the network with name, front_man and a hocon path that resolves to the published file", () => {
    expect(manifest.networks).toHaveLength(1);
    const [entry] = manifest.networks;
    expect(entry).toMatchObject({ name: "shutdown_clerk", front_man: "shutdown_clerk", hocon: "./shutdown_clerk.network.json" });
    expect(entry.sample_queries).toEqual(network.metadata.sample_queries);
  });

  it("has a closed peer policy that allows exactly the partners its agents call, each with a consent label", () => {
    expect(manifest.peer_policy.mode).toBe("closed");
    expect(manifest.allowed_peers).toEqual([new URL(PEER).origin]);
    expect(network.link_labels[PEER]).toBe("The Open Agentic Web Challenge");
  });

  it("defaults to the in-browser model, offers a BYOK route, holds no key, and exports the network", () => {
    expect(JSON.stringify(manifest)).not.toMatch(/api[_-]?key|bearer|sk-|otk_/i);
    expect(manifest.llm_router).toEqual({ base_url: "browser://local", mock: false, byok_router: "https://api.otari.ai/api/v1" });
    expect(manifest.linking.exports[0]).toMatchObject({ network: "shutdown_clerk", url: "shutdown_clerk" });
  });

  it("lists every website tool the instructions use, and only read actions", () => {
    const used = new Set([...networkText.matchAll(/website_([a-z_]+)/g)].map((m) => m[1]));
    expect([...used].sort()).toEqual([...manifest.actions.agentTools].sort());
  });

  it("ships CORS headers for the public agent files and a CSP for the page", () => {
    const headers = read("_headers");
    for (const path of ["/agent-manifest.json", "/shutdown_clerk.network.json", "/shutdown_clerk.hocon", "/links.json", "/agent-mcp.json", "/.well-known/*"]) {
      expect(headers).toContain(`${path}\n  Access-Control-Allow-Origin: *`);
    }
    expect(headers).toMatch(/Content-Security-Policy: .*default-src 'self'/);
    expect(headers).toMatch(/script-src 'self';/);
    expect(headers).toMatch(/object-src 'none'/);
  });
});
