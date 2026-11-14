import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deskActions } from "../src/desk/actions.ts";
import { GitHubConsent } from "../src/desk/consent.ts";
import { Desk } from "../src/desk/desk.ts";
import { LOCAL_ROUTER_URL, LocalRouter, toTemplateMessages, type Backend, type TemplateMessage } from "../src/local-llm/router.ts";
import { FakeWeb, SAMPLE_REPO, SITE } from "./helpers/fake-web.ts";
import { engineJs } from "./helpers/runtime.ts";

const llmJs = await import(new URL("../public/runtime/llm.js", import.meta.url).href);

/** A model stand-in that writes what LFM2.5 writes, chosen by the agent's system prompt and what it has seen. */
class ScriptedBackend implements Backend {
  readonly modelId = "scripted-lfm";
  readonly prompts: TemplateMessage[][] = [];
  constructor(private readonly reply: (messages: TemplateMessage[]) => string) {}
  async generate(messages: TemplateMessage[], _tools: unknown, options: { onText?: (t: string) => void }) {
    this.prompts.push(messages);
    const text = this.reply(messages);
    for (let i = 1; i <= text.length; i += 7) options.onText?.(text.slice(0, i));
    return { text, promptTokens: 100, outputTokens: 20, ms: 1 };
  }
}

const saw = (m: TemplateMessage[], marker: string) => m.some((x) => x.role === "tool" && x.content.includes(marker));
const front = (m: TemplateMessage[]) => m[0]!.content.startsWith("You are the front desk");

const saved = { fetch: globalThis.fetch, location: (globalThis as any).location };
beforeEach(() => ((globalThis as any).location = new URL(`${SITE}/`)));
afterEach(() => {
  globalThis.fetch = saved.fetch;
  (globalThis as any).location = saved.location;
});

async function engineWith(backend: Backend, key = "") {
  const web = new FakeWeb({ repo: SAMPLE_REPO, manifest: (m) => delete m.actions.module });
  globalThis.fetch = web.fetch as typeof fetch;
  llmJs.registerBrowserRouter(LOCAL_ROUTER_URL, new LocalRouter(backend));
  const desk = new Desk({ fetch: web.fetch, today: () => "2026-11-14", consent: new GitHubConsent(async () => "allow") });
  const engine = new engineJs.Engine({ originUrl: SITE, byokKey: key });
  engine.onConsent = async () => "decline";
  await engine.loadTop();
  for (const action of deskActions(desk)) engine.actions.register({ base: SITE, network: "shutdown_clerk" }, action);
  return { web, engine };
}

describe("toTemplateMessages", () => {
  it("writes earlier tool calls the way LFM2 writes them, since its template drops tool_calls", () => {
    const out = toTemplateMessages([
      { role: "system", content: "s" },
      { role: "assistant", content: null, tool_calls: [{ id: "1", type: "function", function: { name: "website_scan_repo", arguments: '{"repo":"acme/shop","deep":true,"n":2}' } }] },
      { role: "tool", tool_call_id: "1", name: "website_scan_repo", content: '{"ok":true}' },
    ]);
    expect(out).toEqual([
      { role: "system", content: "s" },
      { role: "assistant", content: '<|tool_call_start|>[website_scan_repo(repo="acme/shop", deep=True, n=2)]<|tool_call_end|>' },
      { role: "tool", content: '{"ok":true}' },
    ]);
  });
});

describe("browser://local through the reference runtime", () => {
  it("is the manifest's default: a whole turn runs with no key and no request to any AI provider", async () => {
    const backend = new ScriptedBackend((m) => {
      if (!front(m)) return "n/a";
      if (!saw(m, '"scanId":"S1"')) return '<|tool_call_start|>[website_scan_repo(repo="acme/shop", before="2027-02-28")]<|tool_call_end|>';
      if (!saw(m, '"orderedBy"')) return '<|tool_call_start|>[website_plan_fixes(scanId="S1", before="2027-02-28")]<|tool_call_end|>';
      return "acme/shop: fix Prisma Accelerate first (2026-12-01).";
    });
    const { web, engine } = await engineWith(backend);
    expect(engine.keylessLLM).toBe(true);
    expect(engine.mockLLM).toBe(false);
    let streamed = "";
    engine.onAnswerDelta = (t: string) => (streamed += t);
    const result = await engine.runTurn("What breaks in acme/shop before March 2027?");
    expect(result.text).toBe("acme/shop: fix Prisma Accelerate first (2026-12-01).");
    expect(streamed).toBe(result.text);
    expect(backend.prompts).toHaveLength(3);
    // Earlier calls are in the prompt in the model's own format, followed by the tool's result.
    expect(backend.prompts[2]!.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool", "assistant", "tool"]);
    const hosts = new Set(web.requests.map((r) => new URL(r.url).host));
    expect([...hosts].sort()).toEqual(["api.github.com", "desk.test", "raw.githubusercontent.com"]);
    const calls = [...engine.trace.spans.values()].filter((s: any) => s.kind === "model_call");
    expect(calls.every((s: any) => s.routeKind === "browser-local" && s.mock === false && s.respModel === "scripted-lfm")).toBe(true);
  });

  it("a call to a tool the agent does not have is shown as text, never run", async () => {
    const backend = new ScriptedBackend(() => '<|tool_call_start|>[delete_repo(repo="acme/shop")]<|tool_call_end|>');
    const { engine } = await engineWith(backend);
    const result = await engine.runTurn("Delete acme/shop");
    expect(result.text).toContain("tried to call delete_repo, which this agent does not have");
    expect(backend.prompts).toHaveLength(1);
  });

  it("a visitor key switches the turn to the BYOK router instead", async () => {
    const backend = new ScriptedBackend(() => "unused");
    const { engine } = await engineWith(backend, "visitor-key-123456");
    expect(engine.top.llm.baseUrl).toBe("https://api.otari.ai/api/v1");
    expect(engine.keylessLLM).toBe(false);
  });

  it("refuses to register over the mock or under a malformed URL", () => {
    const router = new LocalRouter(new ScriptedBackend(() => ""));
    expect(() => llmJs.registerBrowserRouter("browser://mock", router)).toThrow(/Invalid browser router/);
    expect(() => llmJs.registerBrowserRouter("https://evil.example", router)).toThrow(/Invalid browser router/);
    expect(() => llmJs.registerBrowserRouter("browser://x", {})).toThrow(/chat\(\) method/);
  });
});

describe("router edge cases (reviewer probes)", () => {
  it("history with arguments that are not an object does not break the prompt", () => {
    const calls = ["null", '"just text"', "[1,2]", '{"bad key":1,"ok":2}'].map((a, i) => ({ id: `${i}`, type: "function", function: { name: "f", arguments: a } }));
    const out = toTemplateMessages([{ role: "assistant", content: "", tool_calls: calls }]);
    expect(out[0]!.content).toBe('<|tool_call_start|>[f(request="null"), f(request="\\"just text\\""), f(request="[1,2]"), f(ok=2)]<|tool_call_end|>');
  });

  it("names an unknown tool even when a known one runs too", async () => {
    const backend = new ScriptedBackend(() => '<|tool_call_start|>[website_list_deadlines(), rm_rf(path="/")]<|tool_call_end|>');
    const router = new LocalRouter(backend);
    const r = await router.chat({ messages: [{ role: "user", content: "x" }], tools: [{ type: "function", function: { name: "website_list_deadlines" } }] });
    expect(r.toolCalls.map((c) => c.function.name)).toEqual(["website_list_deadlines"]);
    expect(r.content).toContain("tried to call rm_rf");
  });
});
