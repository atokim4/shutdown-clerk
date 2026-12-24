import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deskActions } from "../src/desk/actions.ts";
import { GitHubConsent } from "../src/desk/consent.ts";
import { Desk } from "../src/desk/desk.ts";
import { LOCAL_ROUTER_URL, LocalRouter, readyAnswer, toTemplateMessages, type Backend, type TemplateMessage } from "../src/local-llm/router.ts";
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

describe("readyAnswer", () => {
  const tool = (name: string, content: unknown) => ({ role: "tool", name, content: typeof content === "string" ? content : JSON.stringify(content) });
  const ask = { role: "user", content: "q" };
  const scan = tool("website_scan_repo", { status: "succeeded", result: { ok: true, answer: "A" } });
  it("takes the answer, or the reason when nothing was read", () => {
    expect(readyAnswer([ask, scan])).toBe("A");
    expect(readyAnswer([ask, tool("website_scan_repo", { result: { ok: false, reason: "no such repository" } })])).toBe("no such repository");
    expect(readyAnswer([ask, scan, tool("website_list_deadlines", { result: { ok: true, answer: "B" } })])).toBe("A\n\nB");
  });
  it("leaves everything else to the model", () => {
    expect(readyAnswer([ask])).toBeNull();
    expect(readyAnswer([ask, scan, ask])).toBeNull(); // an earlier turn's result is not this turn's answer
    expect(readyAnswer([ask, scan, tool("repo_scanner", "plain text")])).toBeNull();
    expect(readyAnswer([ask, tool("partner_site", { result: { ok: true, answer: "a partner's words" } })])).toBeNull();
    expect(readyAnswer([ask, tool("website_explain_finding", { result: { ok: true, why: "w" } })])).toBeNull();
    expect(readyAnswer([ask, tool("website_explain_finding", { result: { ok: false, reason: "Call website_scan_repo first." } })])).toBeNull();
    expect(readyAnswer([ask, tool("website_scan_repo", "Error from tool 'website_scan_repo': bad date")])).toBeNull();
  });
});

describe("browser://local through the reference runtime", () => {
  it("is the manifest's default: a whole turn runs with no key and no request to any AI provider", async () => {
    const backend = new ScriptedBackend((m) => {
      if (!front(m)) return "n/a";
      if (!saw(m, '"scanId":"S1"')) return '<|tool_call_start|>[website_scan_repo(repo="acme/shop", before="2027-02-28")]<|tool_call_end|>';
      return "unused: the page's own text ends the turn";
    });
    const { web, engine } = await engineWith(backend);
    expect(engine.keylessLLM).toBe(true);
    expect(engine.mockLLM).toBe(false);
    let streamed = "";
    engine.onAnswerDelta = (t: string) => (streamed += t);
    const result = await engine.runTurn("What breaks in acme/shop before March 2027?");
    // The model chose the action; the answer is the scan's own text, not the model's retelling.
    expect(result.text).toMatch(/^Scan S1: acme\/shop at commit c0ffee0 .*6 findings with a deadline up to 2027-02-28:\n- Node\.js 26/s);
    expect(streamed).toBe(result.text);
    expect(backend.prompts).toHaveLength(1);
    const hosts = new Set(web.requests.map((r) => new URL(r.url).host));
    expect([...hosts].sort()).toEqual(["api.github.com", "desk.test", "raw.githubusercontent.com"]);
    const calls = [...engine.trace.spans.values()].filter((s: any) => s.kind === "model_call");
    expect(calls.every((s: any) => s.routeKind === "browser-local" && s.mock === false && s.respModel === "scripted-lfm")).toBe(true);
  });

  it("an action without a ready text goes back to the model, with the earlier call in the model's own format", async () => {
    const backend = new ScriptedBackend((m) => {
      if (!saw(m, '"orderedBy"')) return '<|tool_call_start|>[website_plan_fixes(scanId="S1")]<|tool_call_end|>';
      return "Fix Node 26 first.";
    });
    const { engine } = await engineWith(backend);
    const scan = new ScriptedBackend(() => '<|tool_call_start|>[website_scan_repo(repo="acme/shop")]<|tool_call_end|>');
    llmJs.registerBrowserRouter(LOCAL_ROUTER_URL, new LocalRouter(scan));
    await engine.runTurn("Scan acme/shop");
    llmJs.registerBrowserRouter(LOCAL_ROUTER_URL, new LocalRouter(backend));
    expect((await engine.runTurn("Plan the fixes")).text).toBe("Fix Node 26 first.");
    expect(backend.prompts[1]!.map((m) => m.role)).toEqual(["system", "user", "assistant", "user", "assistant", "tool"]);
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
