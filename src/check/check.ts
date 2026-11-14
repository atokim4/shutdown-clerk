/**
 * agentweb-check: tests a published agentic website against the Worldwide Agentic Web MVP Profile 0.2.
 *
 * It reads only the public agent files a calling browser would read (agent-manifest.json, the network
 * definition, links.json), sends no credentials, and reports each check with the spec section and the exact
 * MUST or SHOULD sentence it tests. The same code runs in the CLI (Node, which can read CORS headers itself)
 * and on the page (the browser enforces CORS, so a blocked read is the CORS result).
 *
 * The Neuro SAN graph checks are delegated to the reference runtime's own validator (kernel.js), passed in by
 * the caller, so this tool and the runtime agree on what a valid network is.
 */

/**
 * MUST and SHOULD are sentences of the spec. REQUIRED is content the spec lists as required without a MUST
 * sentence (the section 2.1 "Minimum Network Content" bullets, the section 3.3 "Required content" column); it is
 * reported apart from the MUST count.
 */
export type Level = "MUST" | "REQUIRED" | "SHOULD" | "INFO";
/** "error": the file could not be read at all (timeout, DNS, 5xx, bot wall), so nothing is claimed about the site. */
export type Outcome = "pass" | "fail" | "skip" | "error";

export interface Result {
  id: string;
  level: Level;
  section: string;
  outcome: Outcome;
  /** The spec sentence this check tests, quoted from MVP 0.2. */
  rule: string;
  detail: string;
}

export interface FetchedFile {
  url: string;
  status: number;
  /** null when the read was blocked or failed before a response (a browser CORS block looks like this). */
  error: string | null;
  /** Access-Control-Allow-Origin, or undefined when this environment cannot see it (the browser). */
  allowOrigin: string | null | undefined;
  text: string;
}

/** Reads one public file the way a calling browser does: GET, no credentials. */
export type Reader = (url: string) => Promise<FetchedFile>;

/** The parts of the reference runtime this tool uses (kernel.js, plus parseHocon from hocon.js when given). */
export interface Kernel {
  AgentNetwork: new (config: unknown, name: string) => { findFrontMan(): string | null };
  validateNetwork(network: unknown): { errors: string[]; externals: string[] };
  parseHocon?: (text: string) => unknown;
}

export interface Report {
  target: string;
  manifestUrl: string;
  network: string | null;
  networkUrl: string | null;
  results: Result[];
  /** MUST checks that failed. A conforming site has none. */
  failedMust: number;
  /** Section 2.1 minimum-content and section 3.3 table items that are missing. */
  failedRequired: number;
  /** Checks that could not run because a file could not be read; they say nothing about the site. */
  inconclusive: number;
}

/** MVP 0.2 sentences, quoted. Kept together so the report and the README cite the same words. */
export const RULES = {
  https: "Production deployments MUST use HTTPS; loopback HTTP is acceptable for local development.",
  manifestGet: "agent-manifest.json: One or more networks with name, front_man, and hocon; top-site LLM router metadata; peer policy (...) Public GET from the derived site base; CORS enabled for callers.",
  cors: "Cross-origin artifacts MUST be published with appropriate CORS headers. (Section 3.4: a site used only on its own origin needs none; this checks the site as a peer other sites can call.)",
  exactName: "If no exact match exists, it MUST fail rather than select another published network.",
  networkGet: "Network definition: HTTP(S) location declared by the manifest; public GET access. When retrieved from another origin, the publisher MUST permit browser access using standard cross-origin controls.",
  resolved: "The published form MUST preserve the Neuro SAN data model and MUST NOT depend on local includes, environment substitutions, or publisher-only file paths.",
  schema: "The canonical representation MUST follow the Neuro SAN Agent Network HOCON File Reference as a working schema for the agent network description.",
  frontAgent: "Identity and metadata: A stable network name, a short description, and the name of its front agent.",
  agents: "Internal Agent definitions: Each agent has a unique name (...), a function description, instructions when it uses an LLM, and a list of agents or tools it may call.",
  inputs: "Invocation schemas: Callable agents and tools expose JSON Schema-compatible inputs.",
  declarative: "The minimum interoperable network definition MUST be declarative data.",
  slyData: "Private data is separate from chat content and is deny-by-default across agent-site boundaries. A network MUST explicitly name fields that may pass downstream or upstream.",
  noKey: "Users' keys MUST never appear in URLs, manifests, network specifications, prompts, action arguments, traces, analytics, or peer requests.",
  links: "links.json: Publisher-owned default peer-network bindings (...) Public GET.",
  limits: "Limits SHOULD be configurable by network, subject to runtime-defined maximums.",
  outputs: "Structured outputs SHOULD also declare schemas.",
  peerHttps: "HTTPS is required except during local development.",
} as const;

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Strings shaped like provider keys or bearer tokens. A public agent file has no reason to hold one. */
const KEY_SHAPES: [string, RegExp][] = [
  ["OpenAI-style key", /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/],
  ["Otari key", /\botk_[A-Za-z0-9]{16,}/],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["GitHub token", /\b(?:ghp|gho|ghs|github_pat)_[A-Za-z0-9_]{20,}/],
  ["Bearer token", /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/],
];

/**
 * Where the manifest lives and which network is asked for, from whatever URL the user gave. For a network file
 * URL, `networkFile` is that file: the entry whose hocon resolves to it is the one checked (the
 * <name>.network.json filename is only a convention). For a URL whose last part has no dot, `siteFallback` is
 * the same URL read as a site folder, tried when no manifest sits one level up.
 */
export function resolveTarget(input: string): { manifestUrl: string; network: string | null; networkFile?: string; siteFallback?: string } {
  const url = new URL(input.includes("://") ? input : `https://${input}`);
  url.hash = "";
  url.search = "";
  const path = url.pathname;
  const last = path.slice(path.lastIndexOf("/") + 1);
  const dir = path.slice(0, path.lastIndexOf("/") + 1);
  if (last === "agent-manifest.json") return { manifestUrl: url.href, network: null };
  // The reference build publishes <network>.network.json next to the manifest.
  const published = /^(.+)\.network\.json$/.exec(last);
  if (published) return { manifestUrl: new URL(`${dir}agent-manifest.json`, url).href, network: published[1]!, networkFile: url.href };
  if (/\.(?:json|hocon|conf)$/.test(last)) return { manifestUrl: new URL(`${dir}agent-manifest.json`, url).href, network: null, networkFile: url.href };
  // A peer-network URL: the last path part is the network name, the rest is the site base (section 3.2).
  if (last && !last.includes(".")) return { manifestUrl: new URL(`${dir}agent-manifest.json`, url).href, network: last, siteFallback: new URL(`${path}/agent-manifest.json`, url).href };
  return { manifestUrl: new URL(`${dir}agent-manifest.json`, url).href, network: null };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Every string inside a JSON value, with its path, for the resolved-form and key scans. */
function* strings(value: unknown, path = "$"): Generator<[string, string]> {
  if (typeof value === "string") yield [path, value];
  else if (Array.isArray(value)) for (const [i, v] of value.entries()) yield* strings(v, `${path}[${i}]`);
  else if (isObject(value)) for (const [k, v] of Object.entries(value)) {
    yield [`${path}.${k}#key`, k];
    yield* strings(v, `${path}.${k}`);
  }
}

class Checks {
  readonly results: Result[] = [];
  add(id: string, level: Level, section: string, outcome: Outcome, rule: string, detail: string): void {
    this.results.push({ id, level, section, outcome, rule, detail });
  }
}

/** CORS as a caller sees it. In the browser a blocked read already failed, so a 200 means allowed. */
function corsOutcome(file: FetchedFile, callerOrigin: string): [Outcome, string] {
  if (file.allowOrigin === undefined) return file.error ? ["fail", `the browser blocked the read: ${file.error}`] : ["pass", "the browser was allowed to read it"];
  if (file.allowOrigin === "*" || file.allowOrigin === callerOrigin) return ["pass", `Access-Control-Allow-Origin: ${file.allowOrigin}`];
  return ["fail", file.allowOrigin ? `Access-Control-Allow-Origin is ${file.allowOrigin}, not ${callerOrigin} or *` : `no Access-Control-Allow-Origin header for Origin ${callerOrigin}`];
}

function httpsOutcome(url: string): Outcome {
  const u = new URL(url);
  return u.protocol === "https:" || (u.protocol === "http:" && LOOPBACK.has(u.hostname)) ? "pass" : "fail";
}

function checkResolved(c: Checks, network: unknown): void {
  const hits: string[] = [];
  for (const [path, s] of strings(network)) {
    if (path.endsWith("#key")) continue;
    // Only a whole value counts: "${var}" inside instructions or a description is prose, not a substitution.
    const value = s.trim();
    if (/^\$\{\??[A-Za-z_][\w.-]*\}$/.test(value)) hits.push(`${path}: substitution ${value}`);
    if (/^(?:file:\/\/|\/(?:home|Users|var|etc|opt|srv)\/|[A-Za-z]:\\)\S*$/.test(value)) hits.push(`${path}: local path ${value.slice(0, 60)}`);
  }
  c.add("network.resolved", "MUST", "2", hits.length ? "fail" : "pass", RULES.resolved, hits.length ? hits.slice(0, 5).join("; ") : "resolved JSON: no ${...} substitutions or local file paths");
}

/** A real key looks random; "sk-proj-XXXXXXXX…" or "YOUR_ACCESS_TOKEN" is a placeholder. */
function looksLikeRealKey(token: string): boolean {
  if (/x{6,}|\.{3}|your|example|placeholder|token_here|goes_here|redacted|<[^>]*>/i.test(token)) return false;
  const body = token.replace(/^(?:sk-(?:proj-|ant-)?|otk_|AIza|gh[pos]_|github_pat_|Bearer\s+)/i, "");
  return new Set(body).size >= 12 && /\d/.test(body) && /[A-Za-z]/.test(body);
}

function checkKeys(c: Checks, label: string, value: unknown): void {
  const hits: string[] = [];
  for (const [path, s] of strings(value)) {
    for (const [name, re] of KEY_SHAPES) {
      const m = re.exec(s);
      if (m && looksLikeRealKey(m[0])) hits.push(`${path}: ${name}`);
    }
  }
  c.add(`${label}.no-keys`, "MUST", "4", hits.length ? "fail" : "pass", RULES.noKey, hits.length ? `${label} holds something shaped like a credential at ${hits.slice(0, 3).join(", ")}` : `nothing shaped like a key or token in the ${label}`);
}

function checkAgents(c: Checks, net: Record<string, unknown>, kernel: Kernel, name: string, entryDescription: unknown): void {
  const tools = Array.isArray(net.tools) ? net.tools.filter(isObject) : [];
  if (!tools.length) {
    c.add("network.schema", "MUST", "2", "fail", RULES.schema, "the network has no tools array of agent objects");
    return;
  }
  let validation: { errors: string[]; externals: string[] };
  let front: string | null = null;
  try {
    const graph = new kernel.AgentNetwork(net, name);
    validation = kernel.validateNetwork(graph);
    front = graph.findFrontMan();
  } catch (error) {
    validation = { errors: [`the reference validator could not read it: ${(error as Error).message}`], externals: [] };
  }
  c.add("network.schema", "MUST", "2", validation.errors.length ? "fail" : "pass", RULES.schema,
    validation.errors.length ? `the reference runtime's validator (skills/agentify-website/runtime) rejects it, so a caller on that runtime cannot load it as a peer: ${validation.errors.slice(0, 3).join("; ")}${validation.errors.length > 3 ? ` (+${validation.errors.length - 3} more)` : ""}` : `the reference runtime's validator accepts all ${tools.length} agents`);

  const meta = isObject(net.metadata) ? net.metadata : {};
  const description = (typeof meta.description === "string" && meta.description.trim()) || (typeof entryDescription === "string" && entryDescription.trim());
  c.add("network.front-agent", "REQUIRED", "2.1", front && description ? "pass" : "fail", RULES.frontAgent, front ? (description ? `front agent ${front}` : "no description in the network's metadata or its manifest entry") : "the reference runtime finds no front agent");

  const names = tools.map((t) => String(t.name ?? ""));
  const dupes = names.filter((n, i) => names.indexOf(n) !== i);
  const coded: string[] = [];
  const incomplete: string[] = [];
  const badInputs: string[] = [];
  for (const agent of tools) {
    const n = String(agent.name ?? "?");
    if (typeof agent.class === "string" || typeof agent.toolbox === "string") coded.push(n);
    const fn = isObject(agent.function) ? agent.function : null;
    const llm = !agent.class && !agent.toolbox;
    if (!fn || typeof fn.description !== "string" || (llm && typeof agent.instructions !== "string")) incomplete.push(n);
    const params = fn?.parameters;
    // JSON Schema-compatible: an object schema. A missing "type" next to "properties" still reads as one.
    if (params !== undefined && (!isObject(params) || (params.type !== undefined && params.type !== "object"))) badInputs.push(n);
  }
  c.add("network.agents", "REQUIRED", "2.1", dupes.length || incomplete.length ? "fail" : "pass", RULES.agents,
    dupes.length ? `duplicate agent names: ${[...new Set(dupes)].join(", ")}` : incomplete.length ? `missing function.description or instructions: ${incomplete.join(", ")}` : `${tools.length} agents, unique names, each with a description and instructions`);
  c.add("network.inputs", "REQUIRED", "2.1", badInputs.length ? "fail" : "pass", RULES.inputs, badInputs.length ? `function.parameters is not a JSON Schema object for: ${badInputs.join(", ")}` : "every declared input is a JSON Schema object");
  c.add("network.declarative", "INFO", "2.2", "pass", RULES.declarative,
    coded.length ? `coded tools (class/toolbox) in: ${coded.join(", ")}. Allowed, but outside the minimum portable profile; a caller needs the declared bundle` : "no coded tools: the whole network is data");

  const external = tools.flatMap((t) => (Array.isArray(t.tools) ? t.tools : [])).filter((r): r is string => typeof r === "string" && /^https?:\/\//.test(r));
  const allowSet = tools.filter((t) => isObject(t.allow));
  const callsOut = tools.filter((t) => Array.isArray(t.tools) && t.tools.some((r) => typeof r === "string" && /^https?:\/\//.test(r)));
  const undeclared = callsOut.filter((t) => !isObject(t.allow)).map((t) => String(t.name));
  // Deny-by-default already meets the MUST when nothing passes, and the reference template has no allow
  // blocks, so a missing block is a SHOULD (say it explicitly), not a MUST failure.
  c.add("network.sly-data", external.length ? "SHOULD" : "INFO", "2.1", undeclared.length ? "fail" : "pass", RULES.slyData,
    !external.length ? `no external networks referenced; ${allowSet.length} agents declare allow rules` : undeclared.length ? `agents that call other sites without an allow block: ${undeclared.join(", ")}. The runtime then passes no private fields (deny by default); an explicit empty allow block says so in the file` : "every agent that calls another site declares allow rules");
  const insecure = external.filter((r) => httpsOutcome(r) === "fail");
  if (external.length) c.add("network.peer-https", "MUST", "3.2", insecure.length ? "fail" : "pass", RULES.peerHttps, insecure.length ? `peer references over http: ${insecure.join(", ")}` : `${external.length} peer reference(s), all https`);

  const steps = net.max_steps;
  c.add("network.limits", "SHOULD", "3.1", typeof steps === "number" && steps > 0 ? "pass" : "fail", RULES.limits, typeof steps === "number" ? `max_steps ${steps}` : "no max_steps: only the runtime's defaults bound it");
}

/** A read that tells nothing about the site: no response, a server error, or a bot wall / rate limit. */
const unreadable = (f: FetchedFile) => f.allowOrigin !== undefined && (f.status === 0 || f.status >= 500 || f.status === 403 || f.status === 429);

/** Reads once more after an unreadable answer, so one network hiccup is not reported. */
async function readTwice(read: Reader, url: string): Promise<FetchedFile> {
  const first = await read(url);
  return unreadable(first) ? read(url) : first;
}

/** The runtime's own rule (remote.js resolveUrl): absolute http(s) as is, anything else appended to the site base. */
function runtimeResolve(manifestUrl: string, path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const base = manifestUrl.slice(0, manifestUrl.lastIndexOf("/"));
  return new URL(base + (path.startsWith("/") ? path : `/${path}`)).href;
}

/**
 * Runs every check against one site. `callerOrigin` is the origin the reads come from (the CLI sends it as
 * Origin; the page is that origin). Files on the caller's own origin are not CORS-checked.
 */
export async function checkSite(target: string, opts: { read: Reader; kernel: Kernel; callerOrigin: string; network?: string }): Promise<Report> {
  const resolved = resolveTarget(target);
  let manifestUrl = resolved.manifestUrl;
  let wanted = opts.network ?? resolved.network;
  const c = new Checks();
  const report = (network: string | null, networkUrl: string | null): Report => ({
    target,
    manifestUrl,
    network,
    networkUrl,
    results: c.results,
    failedMust: c.results.filter((r) => r.level === "MUST" && r.outcome === "fail").length,
    failedRequired: c.results.filter((r) => r.level === "REQUIRED" && r.outcome === "fail").length,
    inconclusive: c.results.filter((r) => r.outcome === "error").length,
  });
  const crossOrigin = (url: string) => new URL(url).origin !== new URL(opts.callerOrigin).origin;

  let mf = await readTwice(opts.read, manifestUrl);
  // "https://user.github.io/site" (no slash) may be a site folder rather than a peer-network URL.
  if (mf.status === 404 && resolved.siteFallback && !opts.network) {
    const folder = await readTwice(opts.read, resolved.siteFallback);
    if (folder.status === 200) {
      mf = folder;
      manifestUrl = resolved.siteFallback;
      wanted = null;
    }
  }
  c.add("site.https", "MUST", "3.3", httpsOutcome(manifestUrl), RULES.https,
    new URL(manifestUrl).protocol === "https:" ? "https" : httpsOutcome(manifestUrl) === "pass" ? "loopback http (local development only)" : `served over ${new URL(manifestUrl).protocol.replace(":", "")}`);

  if (unreadable(mf)) {
    c.add("manifest.get", "MUST", "3.3", "error", RULES.manifestGet, `could not read ${manifestUrl} (${mf.error ?? `HTTP ${mf.status}`}, twice); nothing is claimed about this site`);
    return report(wanted, null);
  }
  const manifest = mf.status === 200 ? parseJson(mf.text) : undefined;
  if (!isObject(manifest)) {
    c.add("manifest.get", "MUST", "3.3", "fail", RULES.manifestGet, mf.error ?? (mf.status === 200 ? "agent-manifest.json is not a JSON object" : `HTTP ${mf.status} for ${manifestUrl}`));
    return report(wanted, null);
  }
  c.add("manifest.get", "MUST", "3.3", "pass", RULES.manifestGet, `HTTP 200, JSON object`);
  if (crossOrigin(manifestUrl)) {
    const [mCors, mCorsDetail] = corsOutcome(mf, opts.callerOrigin);
    c.add("manifest.cors", "MUST", "3.2", mCors, RULES.cors, mCorsDetail);
  }

  const entries = (Array.isArray(manifest.networks) ? manifest.networks : []).filter(isObject);
  const complete = entries.filter((e) => typeof e.name === "string" && typeof e.front_man === "string" && typeof e.hocon === "string");
  c.add("manifest.networks", "REQUIRED", "3.3", complete.length ? (complete.length === entries.length ? "pass" : "fail") : "fail", RULES.manifestGet,
    !entries.length ? "no networks array" : complete.length === entries.length ? `${entries.length} network(s): ${complete.map((e) => e.name).join(", ")}` : `${entries.length - complete.length} networks entr${entries.length - complete.length === 1 ? "y lacks" : "ies lack"} name, front_man or hocon`);
  const router = isObject(manifest.llm_router) ? manifest.llm_router : null;
  c.add("manifest.router", "REQUIRED", "3.3", router && typeof router.base_url === "string" ? "pass" : "fail", RULES.manifestGet, router ? (typeof router.base_url === "string" ? `llm_router.base_url ${router.base_url}${router.mock ? " (mock)" : ""}` : "llm_router has no base_url") : "no llm_router metadata");
  const policy = isObject(manifest.peer_policy) || Array.isArray(manifest.allowed_peers);
  c.add("manifest.peer-policy", "REQUIRED", "3.3", policy ? "pass" : "fail", RULES.manifestGet,
    policy ? `peer_policy ${isObject(manifest.peer_policy) ? String(manifest.peer_policy.mode ?? "set") : "absent"}, allowed_peers ${Array.isArray(manifest.allowed_peers) ? manifest.allowed_peers.length : "absent"}` : "neither peer_policy nor allowed_peers");
  checkKeys(c, "manifest", manifest);

  // A network file URL picks the entry that points at that file; otherwise the name decides (section 3.2).
  const byFile = resolved.networkFile && !opts.network ? complete.find((e) => runtimeResolve(manifestUrl, String(e.hocon)) === resolved.networkFile) : undefined;
  if (byFile) wanted = String(byFile.name);
  const entry = byFile ?? (wanted ? complete.find((e) => e.name === wanted) : complete[0]);
  if (wanted && !byFile) {
    const near = complete.find((e) => String(e.name).toLowerCase() === wanted!.toLowerCase());
    c.add("manifest.exact-name", "MUST", "3.2", entry ? "pass" : "fail", RULES.exactName,
      entry ? `${wanted} is listed` : `${wanted} is not listed${near ? ` (only ${near.name}, which a runtime must not pick)` : ""}; published: ${complete.map((e) => e.name).join(", ") || "none"}`);
  } else if (byFile) {
    c.add("manifest.exact-name", "MUST", "3.2", "pass", RULES.exactName, `${wanted} is the entry whose hocon is this file`);
  }
  if (!entry) return report(wanted, null);

  const networkUrl = runtimeResolve(manifestUrl, String(entry.hocon));
  const nf = await readTwice(opts.read, networkUrl);
  if (unreadable(nf)) {
    c.add("network.get", "MUST", "3.3", "error", RULES.networkGet, `could not read ${networkUrl} (${nf.error ?? `HTTP ${nf.status}`}, twice); nothing is claimed about it`);
    return report(String(entry.name), networkUrl);
  }
  let net: unknown = nf.status === 200 ? parseJson(nf.text) : undefined;
  let format = "JSON";
  if (nf.status === 200 && net === undefined && opts.kernel.parseHocon) {
    // The runtime parses the file with parseHocon, so a HOCON network loads too.
    try {
      net = opts.kernel.parseHocon(nf.text);
      format = "HOCON (the runtime parses it)";
    } catch {
      net = undefined;
    }
  }
  if (!isObject(net)) {
    c.add("network.get", "MUST", "3.3", "fail", RULES.networkGet, nf.error ?? (nf.status === 200 ? "the network file is neither JSON nor HOCON the runtime can parse" : `HTTP ${nf.status} for ${networkUrl}`));
    return report(String(entry.name), networkUrl);
  }
  c.add("network.get", "MUST", "3.3", "pass", RULES.networkGet, `HTTP 200, ${(nf.text.length / 1024).toFixed(1)} KB of ${format}`);
  if (crossOrigin(networkUrl)) {
    const [nCors, nCorsDetail] = corsOutcome(nf, opts.callerOrigin);
    c.add("network.cors", "MUST", "3.3", nCors, RULES.cors, nCorsDetail);
  }
  checkResolved(c, net);
  checkAgents(c, net, opts.kernel, String(entry.name), entry.description);
  checkKeys(c, "network", net);

  // The runtime reads <site base>/links.json and treats a missing file as no bindings (engine.js).
  const linksUrl = runtimeResolve(manifestUrl, "/links.json");
  const lf = await readTwice(opts.read, linksUrl);
  const links = lf.status === 200 ? parseJson(lf.text) : undefined;
  const linkSlots = isObject(net.link_slots) ? Object.keys(net.link_slots) : [];
  const inline = isObject(net.links) ? Object.keys(net.links) : [];
  if (lf.status === 200) {
    const shaped = isObject(links) && isObject(links.networks);
    c.add("links.shape", "SHOULD", "3.3", shaped ? "pass" : "fail", RULES.links, shaped ? "links.json has a networks map" : "links.json is not {version, networks: {...}}");
    if (crossOrigin(linksUrl)) {
      const [lCors, lCorsDetail] = corsOutcome(lf, opts.callerOrigin);
      c.add("links.cors", "SHOULD", "3.3", lCors, RULES.cors, lCorsDetail);
    }
  } else {
    const unbound = linkSlots.filter((slot) => !inline.includes(slot));
    c.add("links.shape", unbound.length ? "SHOULD" : "INFO", "3.3", unbound.length ? "fail" : "skip", RULES.links,
      unbound.length ? `link slots without a published binding (${unbound.join(", ")}): links.json gave ${lf.error ?? `HTTP ${lf.status}`}, so each caller must supply one` : `no links.json (${lf.error ?? `HTTP ${lf.status}`}); none is needed, the runtime treats it as no bindings`);
  }
  return report(String(entry.name), networkUrl);
}

/** Node's fetch does not enforce CORS: send the caller's Origin and read the header ourselves. */
export function nodeReader(callerOrigin: string, timeoutMs = 15000): Reader {
  return async (url) => {
    try {
      const res = await fetch(url, { headers: { Origin: callerOrigin, Accept: "application/json, */*" }, credentials: "omit", redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
      return { url: res.url || url, status: res.status, error: null, allowOrigin: res.headers.get("access-control-allow-origin"), text: await res.text() };
    } catch (error) {
      return { url, status: 0, error: (error as Error).message, allowOrigin: null, text: "" };
    }
  };
}

/** In the page the browser enforces CORS: a blocked read throws, which is the CORS result. */
export function browserReader(timeoutMs = 15000): Reader {
  return async (url) => {
    try {
      const res = await fetch(url, { credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(timeoutMs) });
      return { url: res.url || url, status: res.status, error: null, allowOrigin: undefined, text: await res.text() };
    } catch (error) {
      return { url, status: 0, error: `the browser could not read it (no CORS permission, or the site is unreachable): ${(error as Error).message || "blocked"}`, allowOrigin: undefined, text: "" };
    }
  };
}

/** Plain-text report: every check on one line, then the MUST sentences that failed. */
export function formatReport(r: Report): string {
  const mark = { pass: "PASS", fail: "FAIL", skip: "SKIP", error: "N/A " } as const;
  const lines = [`agentweb-check ${r.target}`, `  manifest ${r.manifestUrl}`, ...(r.networkUrl ? [`  network  ${r.network} -> ${r.networkUrl}`] : []), ""];
  for (const x of r.results) lines.push(`${x.outcome === "fail" && x.level !== "MUST" ? "WARN" : mark[x.outcome]} ${x.level.padEnd(8)} §${x.section.padEnd(4)} ${x.id}: ${x.detail}`);
  const failed = r.results.filter((x) => x.level === "MUST" && x.outcome === "fail");
  lines.push("");
  if (!failed.length) lines.push("No MUST failed (MVP Profile 0.2).");
  else {
    lines.push(`${failed.length} MUST failed (MVP Profile 0.2):`);
    for (const line of new Set(failed.map((x) => `  §${x.section} ${x.rule}`))) lines.push(line);
  }
  if (r.inconclusive) lines.push(`${r.inconclusive} check(s) could not run: a file could not be read (see N/A lines). Run again later.`);
  if (r.failedRequired) lines.push(`${r.failedRequired} item(s) of the §3.3 "Required content" column missing (see REQUIRED lines).`);
  return lines.join("\n");
}
