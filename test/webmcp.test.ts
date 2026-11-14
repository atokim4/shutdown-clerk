import { describe, expect, it } from "vitest";
import { deskActions } from "../src/desk/actions.ts";
import { GitHubConsent } from "../src/desk/consent.ts";
import { Desk } from "../src/desk/desk.ts";
import { findModelContext, registerWebMcp, type WebMcpTool } from "../src/webmcp.ts";
import { actionsJs } from "./helpers/runtime.ts";

const validate = actionsJs.validateData as (schema: object, value: unknown) => void;

function fakeContext() {
  const tools = new Map<string, WebMcpTool>();
  return {
    tools,
    registerTool(tool: WebMcpTool, options?: { signal?: AbortSignal }) {
      if (!/^[A-Za-z0-9_.-]{1,128}$/.test(tool.name) || !tool.description) throw new TypeError("invalid tool");
      tools.set(tool.name, tool);
      options?.signal?.addEventListener("abort", () => tools.delete(tool.name));
    },
  };
}

describe("WebMCP tools", () => {
  it("finds document.modelContext (current draft) before navigator.modelContext", () => {
    const a = fakeContext();
    const b = fakeContext();
    expect(findModelContext({ modelContext: a }, { modelContext: b })).toBe(a);
    expect(findModelContext({}, { modelContext: b })).toBe(b);
    expect(findModelContext({}, {})).toBeNull();
  });

  it("registers the four actions read-only with valid draft names, and unregisters through the signal", async () => {
    const mc = fakeContext();
    const { registered, unregister } = await registerWebMcp(deskActions(new Desk()), validate, mc);
    expect(registered).toEqual(["shutdown_clerk.scan_repo", "shutdown_clerk.list_deadlines", "shutdown_clerk.explain_finding", "shutdown_clerk.plan_fixes"]);
    for (const tool of mc.tools.values()) expect(tool.annotations).toMatchObject({ readOnlyHint: true, consequentialHint: false });
    expect(mc.tools.get("shutdown_clerk.scan_repo")!.annotations!.untrustedContentHint).toBe(true);
    unregister();
    expect(mc.tools.size).toBe(0);
  });

  it("validates input before running and answers with the same data as the site action", async () => {
    const mc = fakeContext();
    const desk = new Desk({ today: () => "2026-11-14" });
    await registerWebMcp(deskActions(desk), validate, mc);
    const list = mc.tools.get("shutdown_clerk.list_deadlines")!;
    const signal = new AbortController().signal;
    expect(await list.execute({ before: "March" }, { signal })).toEqual({ ok: false, reason: "Invalid arguments.before." });
    expect(await list.execute({ extra: 1 }, { signal })).toEqual({ ok: false, reason: "Unexpected arguments.extra." });
    const ok = (await list.execute({ before: "2027-02-28", upcomingOnly: true }, { signal })) as { ok: boolean; deadlines: { date: string }[] };
    expect(ok.ok).toBe(true);
    expect(ok.deadlines.length).toBeGreaterThan(0);
    // Undated rows stay listed (the timetable keeps them); dated ones fall inside the window.
    expect(ok.deadlines.filter((d) => d.date).every((d) => d.date >= "2026-11-14" && d.date <= "2027-02-28")).toBe(true);
  });

  it("still asks the page's GitHub consent before a scan, and reads nothing when declined", async () => {
    const mc = fakeContext();
    const fetched: string[] = [];
    const desk = new Desk({
      fetch: (async (url: string) => (fetched.push(String(url)), new Response("{}"))) as typeof fetch,
      consent: new GitHubConsent(async () => "decline"),
    });
    await registerWebMcp(deskActions(desk), validate, mc);
    const result = (await mc.tools.get("shutdown_clerk.scan_repo")!.execute({ repo: "acme/shop" }, { signal: new AbortController().signal })) as { ok: boolean };
    expect(result.ok).toBe(false);
    expect(fetched).toEqual([]);
  });
});

describe("WebMCP execute without options", () => {
  it("works when the browser passes no second argument", async () => {
    const mc = fakeContext();
    await registerWebMcp(deskActions(new Desk({ today: () => "2026-11-14" })), validate, mc);
    const out = (await (mc.tools.get("shutdown_clerk.list_deadlines")!.execute as any)({})) as { ok: boolean };
    expect(out.ok).toBe(true);
  });
});
