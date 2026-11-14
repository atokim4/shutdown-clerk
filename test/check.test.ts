import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkSite, formatReport, resolveTarget, type FetchedFile, type Kernel, type Reader, type Report } from "../src/check/check.ts";
// @ts-expect-error plain JS helper without types
import { headersFor, parseHeaders } from "../tools/serve.mjs";
import { hoconJs, kernelJs } from "./helpers/runtime.ts";

const kernel = { ...kernelJs, parseHocon: hoconJs.parseHocon } as Kernel;
const CALLER = "https://caller.example";
const PUBLIC = new URL("../public/", import.meta.url);
const read = (file: string) => readFileSync(new URL(file, PUBLIC), "utf8");

/** A site as Node sees it: files by URL, each with the header our reader would get for Origin CALLER. */
function site(files: Record<string, { body: unknown; allowOrigin?: string | null; status?: number }>): Reader {
  return async (url) => {
    const f = files[url];
    if (!f) return { url, status: 404, error: null, allowOrigin: null, text: "Not found" };
    return { url, status: f.status ?? 200, error: null, allowOrigin: f.allowOrigin ?? null, text: typeof f.body === "string" ? f.body : JSON.stringify(f.body) };
  };
}

/** Our own published files, with the headers public/_headers gives them on the static host. */
function ourSite(base = "https://desk.example", edit: (manifest: any, network: any) => void = () => {}): Reader {
  const rules = parseHeaders(read("_headers"));
  const manifest = JSON.parse(read("agent-manifest.json"));
  const network = JSON.parse(read("shutdown_clerk.network.json"));
  edit(manifest, network);
  const files: Record<string, unknown> = { "/agent-manifest.json": manifest, "/shutdown_clerk.network.json": network, "/links.json": JSON.parse(read("links.json")) };
  return async (url): Promise<FetchedFile> => {
    const path = new URL(url).pathname;
    if (!url.startsWith(base) || !(path in files)) return { url, status: 404, error: null, allowOrigin: null, text: "" };
    return { url, status: 200, error: null, allowOrigin: headersFor(rules, path).get("access-control-allow-origin") ?? null, text: JSON.stringify(files[path]) };
  };
}

const run = (target: string, reader: Reader, network?: string) => checkSite(target, { read: reader, kernel, callerOrigin: CALLER, ...(network ? { network } : {}) });
const outcome = (r: Report, id: string) => r.results.find((x) => x.id === id)?.outcome;
const failedIds = (r: Report) => r.results.filter((x) => x.outcome === "fail").map((x) => x.id);

describe("resolveTarget", () => {
  it.each([
    ["https://a.example/", "https://a.example/agent-manifest.json", null],
    ["a.example", "https://a.example/agent-manifest.json", null],
    ["https://a.example/agents/agent-manifest.json", "https://a.example/agents/agent-manifest.json", null],
  ])("%s", (input, manifestUrl, network) => {
    expect(resolveTarget(input)).toEqual({ manifestUrl, network });
  });

  it("a peer-network URL keeps the folder reading as a fallback; a network file URL is remembered", () => {
    expect(resolveTarget("https://a.example/agents/transit")).toEqual({
      manifestUrl: "https://a.example/agents/agent-manifest.json",
      network: "transit",
      siteFallback: "https://a.example/agents/transit/agent-manifest.json",
    });
    expect(resolveTarget("https://a.example/x/v1/guide.network.json?v=2")).toEqual({
      manifestUrl: "https://a.example/x/v1/agent-manifest.json",
      network: "guide",
      networkFile: "https://a.example/x/v1/guide.network.json",
    });
  });
});

describe("agentweb-check on Shutdown Clerk's own published files", () => {
  it("passes every MUST with the headers from public/_headers", async () => {
    const r = await run("https://desk.example/shutdown_clerk", ourSite());
    expect(failedIds(r)).toEqual([]);
    expect(r.failedMust).toBe(0);
    expect(outcome(r, "manifest.exact-name")).toBe("pass");
    expect(outcome(r, "network.schema")).toBe("pass");
    expect(outcome(r, "network.sly-data")).toBe("pass");
    expect(formatReport(r)).toContain("No MUST failed");
  });

  it("fails CORS and prints the MUST line when the host drops Access-Control-Allow-Origin", async () => {
    const files = {
      "https://p.example/v1/agent-manifest.json": { body: JSON.parse(read("agent-manifest.json")) },
      "https://p.example/v1/shutdown_clerk.network.json": { body: JSON.parse(read("shutdown_clerk.network.json")), allowOrigin: "https://other.example" },
    };
    const r = await run("https://p.example/v1/shutdown_clerk.network.json", site(files));
    expect(failedIds(r)).toEqual(["manifest.cors", "network.cors"]);
    expect(r.results.find((x) => x.id === "network.cors")!.detail).toContain("https://other.example, not https://caller.example");
    const text = formatReport(r);
    expect(text).toContain("2 MUST failed");
    expect(text).toContain("§3.2 Cross-origin artifacts MUST be published with appropriate CORS headers.");
  });

  it("never picks another network when the exact name is missing (section 3.2)", async () => {
    const r = await run("https://desk.example/Shutdown_Clerk", ourSite());
    expect(outcome(r, "manifest.exact-name")).toBe("fail");
    expect(r.results.find((x) => x.id === "manifest.exact-name")!.detail).toContain("only shutdown_clerk, which a runtime must not pick");
    expect(r.networkUrl).toBeNull();
  });

  it("flags substitutions, local paths and key-shaped strings in the published network", async () => {
    const key = ["sk", "proj", "A1b2C3d4E5f6G7h8I9j0K1l2"].join("-");
    const r = await run("https://desk.example/", ourSite(undefined, (_m, n) => {
      n.tools[0].instructions += " Use ${HOME} in prose: not a substitution.";
      n.llm_config.model_name = "${MODEL_NAME}";
      n.metadata.path = "/home/publisher/agents/desk.hocon";
      n.tools[1].instructions += ` Header: Bearer ${key}`;
    }));
    expect(failedIds(r)).toEqual(["network.resolved", "network.no-keys"]);
    const resolved = r.results.find((x) => x.id === "network.resolved")!.detail;
    expect(resolved).toContain("$.llm_config.model_name: substitution ${MODEL_NAME}");
    expect(resolved).not.toContain("HOME");
    expect(resolved).toContain("local path /home/publisher");
    // The report names where it is, never the value.
    expect(JSON.stringify(r)).not.toContain(key);
  });

  it("reports a broken graph through the reference validator and a missing description", async () => {
    const r = await run("https://desk.example/", ourSite(undefined, (_m, n) => {
      n.tools[0].tools.push("no_such_agent");
      delete n.metadata.description;
      n.tools.push({ ...n.tools[1] });
    }));
    expect(failedIds(r)).toEqual(expect.arrayContaining(["network.schema", "network.agents"]));
    // The manifest entry still has a description, which counts.
    expect(outcome(r, "network.front-agent")).toBe("pass");
    expect(r.results.find((x) => x.id === "network.agents")!.level).toBe("REQUIRED");
    expect(r.results.find((x) => x.id === "network.schema")!.detail).toContain("no_such_agent");
    expect(r.results.find((x) => x.id === "network.agents")!.detail).toContain("duplicate agent names: repo_scanner");
  });

  it("asks for explicit allow rules (SHOULD) and requires https peer references (MUST)", async () => {
    const r = await run("https://desk.example/", ourSite(undefined, (_m, n) => {
      delete n.tools[0].allow;
      n.tools[0].tools.push("http://peer.example/agents/guide");
    }));
    expect(r.results.find((x) => x.id === "network.sly-data")).toMatchObject({ level: "SHOULD", outcome: "fail" });
    expect(outcome(r, "network.peer-https")).toBe("fail");
    expect(r.failedMust).toBe(1);
  });

  it("checks the manifest's required content", async () => {
    const r = await run("https://desk.example/", ourSite(undefined, (m) => {
      delete m.llm_router;
      delete m.peer_policy;
      delete m.allowed_peers;
    }));
    expect(failedIds(r)).toEqual(["manifest.router", "manifest.peer-policy"]);
    expect(r).toMatchObject({ failedMust: 0, failedRequired: 2 });
    expect(formatReport(r)).toContain('2 item(s) of the §3.3 "Required content" column missing');
  });
});

describe("agentweb-check on broken sites", () => {
  it("stops at a missing manifest", async () => {
    const r = await run("https://nothing.example/", site({}));
    expect(failedIds(r)).toEqual(["manifest.get"]);
    expect(r.results.find((x) => x.id === "manifest.get")!.detail).toBe("HTTP 404 for https://nothing.example/agent-manifest.json");
  });

  it("fails plain http off loopback, accepts loopback http", async () => {
    expect(outcome(await run("http://site.example/", site({})), "site.https")).toBe("fail");
    expect(outcome(await run("http://127.0.0.1:4174/", site({})), "site.https")).toBe("pass");
  });

  it("treats a read the browser blocked as a CORS failure", async () => {
    const blocked: Reader = async (url) => ({ url, status: 0, error: "Failed to fetch", allowOrigin: undefined, text: "" });
    const r = await run("https://p.example/", blocked);
    expect(r.results.find((x) => x.id === "manifest.get")!.detail).toBe("Failed to fetch");
  });

  it("asks for links.json only when the network names link slots", async () => {
    const r = await run("https://desk.example/", ourSite(undefined, (_m, n) => (n.link_slots = { transit: {} })));
    expect(outcome(r, "links.shape")).toBe("pass");
    const noLinks = ourSite(undefined, (_m, n) => (n.link_slots = { transit: {} }));
    const withoutFile: Reader = async (url) => (url.endsWith("/links.json") ? { url, status: 404, error: null, allowOrigin: null, text: "" } : noLinks(url));
    const r2 = await run("https://desk.example/", withoutFile);
    // The runtime treats a missing links.json as no bindings, so this is a SHOULD, never a MUST.
    expect(r2.results.find((x) => x.id === "links.shape")).toMatchObject({ level: "SHOULD", outcome: "fail" });
    expect(r2.failedMust).toBe(0);
  });
});

describe("no false failures about other sites (reviewer probes)", () => {
  const base = "https://u.example/proj";
  const network = JSON.parse(read("shutdown_clerk.network.json"));
  const manifest = (over: Record<string, unknown> = {}) => ({ ...JSON.parse(read("agent-manifest.json")), ...over });

  it("placeholder credentials are not keys", async () => {
    const r = await run(`${base}/`, site({
      [`${base}/agent-manifest.json`]: { body: manifest({ note: "Authorization: Bearer YOUR_ACCESS_TOKEN_GOES_HERE, key sk-proj-XXXXXXXXXXXXXXXXXXXXXXXX" }), allowOrigin: "*" },
      [`${base}/shutdown_clerk.network.json`]: { body: network, allowOrigin: "*" },
    }));
    expect(outcome(r, "manifest.no-keys")).toBe("pass");
  });

  it("a HOCON network file loads, as the runtime parses it", async () => {
    const r = await run(`${base}/`, site({
      [`${base}/agent-manifest.json`]: { body: manifest({ networks: [{ name: "shutdown_clerk", front_man: "shutdown_clerk", hocon: "./shutdown_clerk.hocon" }] }), allowOrigin: "*" },
      [`${base}/shutdown_clerk.hocon`]: { body: read("shutdown_clerk.hocon"), allowOrigin: "*" },
    }));
    expect(r.results.find((x) => x.id === "network.get")!.detail).toContain("HOCON (the runtime parses it)");
    expect(r.failedMust).toBe(0);
  });

  it("a network file named apart from its entry is matched by its hocon path", async () => {
    const r = await run(`${base}/support.network.json`, site({
      [`${base}/agent-manifest.json`]: { body: manifest({ networks: [{ name: "shutdown_clerk", front_man: "shutdown_clerk", hocon: "support.network.json" }] }), allowOrigin: "*" },
      [`${base}/support.network.json`]: { body: network, allowOrigin: "*" },
    }));
    expect(outcome(r, "manifest.exact-name")).toBe("pass");
    expect(r.network).toBe("shutdown_clerk");
  });

  it("a site folder URL without a trailing slash, and a hocon path starting with / at a sub-path", async () => {
    const r = await run(base, site({
      [`${base}/agent-manifest.json`]: { body: manifest({ networks: [{ name: "shutdown_clerk", front_man: "shutdown_clerk", hocon: "/shutdown_clerk.network.json" }] }), allowOrigin: "*" },
      [`${base}/shutdown_clerk.network.json`]: { body: network, allowOrigin: "*" },
    }));
    expect(r.manifestUrl).toBe(`${base}/agent-manifest.json`);
    expect(r.networkUrl).toBe(`${base}/shutdown_clerk.network.json`);
    expect(r.failedMust).toBe(0);
  });

  it("an unreachable or rate-limited site is inconclusive, not a failure, after one retry", async () => {
    let reads = 0;
    const down: Reader = async (url) => (reads++, { url, status: 503, error: null, allowOrigin: null, text: "" });
    const r = await run(`${base}/`, down);
    expect(reads).toBe(2);
    expect(r).toMatchObject({ failedMust: 0, inconclusive: 1 });
    expect(formatReport(r)).toContain("could not run");
  });

  it("files on the caller's own origin are not CORS-checked", async () => {
    const r = await checkSite("https://desk.example/", { read: ourSite(), kernel, callerOrigin: "https://desk.example" });
    expect(r.results.map((x) => x.id)).not.toContain("manifest.cors");
    expect(r.results.map((x) => x.id)).not.toContain("network.cors");
  });

  it("parameters with properties but no type still count as an object schema", async () => {
    const r = await run("https://desk.example/", ourSite(undefined, (_m, n) => delete n.tools[1].function.parameters.type));
    expect(outcome(r, "network.inputs")).toBe("pass");
  });
});
