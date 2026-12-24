import { describe, expect, it, vi } from "vitest";
import { GitHubConsent, type ConsentAnswer } from "../src/desk/consent.ts";
import { deadlineOf, timetable } from "../src/desk/deadlines.ts";
import { deskActions } from "../src/desk/actions.ts";
import { deadlinesAnswer, Desk, explain, plan, summarize, type ScanRecord } from "../src/desk/desk.ts";
import { FakeWeb, SAMPLE_REPO, SHA } from "./helpers/fake-web.ts";

const TODAY = "2026-11-14";

function deskWith(answer: ConsentAnswer | null, web = new FakeWeb({ repo: SAMPLE_REPO })) {
  const asked: string[] = [];
  const consent = new GitHubConsent(
    answer === null
      ? null
      : async (c) => {
          asked.push(c.repo);
          return answer;
        },
  );
  return { desk: new Desk({ fetch: web.fetch, consent, today: () => TODAY }), web, asked };
}

async function scanned(desk: Desk, repo = "acme/shop"): Promise<ScanRecord> {
  const r = await desk.scan(repo);
  if ("ok" in r) throw new Error(r.reason);
  return r;
}

describe("GitHub consent", () => {
  it("contacts nothing when no consent UI is attached (fails closed)", async () => {
    const { desk, web } = deskWith(null);
    const r = await desk.scan("acme/shop");
    expect(r).toMatchObject({ ok: false, reason: expect.stringContaining("declined") });
    expect(web.requests).toHaveLength(0);
  });

  it("contacts nothing when the visitor declines", async () => {
    const { desk, web, asked } = deskWith("decline");
    const r = await desk.scan("https://github.com/acme/shop");
    expect(r).toMatchObject({ ok: false });
    expect(asked).toEqual(["acme/shop"]);
    expect(web.requests).toHaveLength(0);
  });

  it("asks before each scan on 'allow', once per visit on 'always'", async () => {
    const once = deskWith("allow");
    await scanned(once.desk);
    await scanned(once.desk);
    expect(once.asked).toHaveLength(2);

    const visit = deskWith("always");
    await scanned(visit.desk);
    await scanned(visit.desk);
    expect(visit.asked).toHaveLength(1);
    visit.desk.consent.forget();
    await scanned(visit.desk);
    expect(visit.asked).toHaveLength(2);
  });

  it("does not ask for input that is not a repository", async () => {
    const { desk, asked, web } = deskWith("allow");
    const r = await desk.scan("https://gitlab.com/acme/shop");
    expect(r).toMatchObject({ ok: false, reason: expect.stringContaining("github.com") });
    expect(asked).toHaveLength(0);
    expect(web.requests).toHaveLength(0);
  });
});

describe("scan", () => {
  it("makes exactly 2 GitHub API calls, then reads files from raw.githubusercontent.com only", async () => {
    const { desk, web } = deskWith("allow");
    const r = await scanned(desk);
    expect(web.to("https://api.github.com")).toHaveLength(2);
    expect(web.requests.every((q) => /^https:\/\/(api\.github\.com|raw\.githubusercontent\.com)\//.test(q.url))).toBe(true);
    expect(r.sha).toBe(SHA);
    expect(r.filesRead).toBe(Object.keys(SAMPLE_REPO).length);
  });

  it("finds the known hits with file:line links at the scanned commit and their deadlines", async () => {
    const { desk } = deskWith("allow");
    const r = await scanned(desk);
    const byRule = (rule: string) => r.findings.find((f) => f.rule === rule)!;
    expect(byRule("corepack-not-bundled")).toMatchObject({ file: "Dockerfile", line: 4, deadline: { id: "node26-lts", date: "2026-10-28", daysLeft: -17 } });
    expect(byRule("extends-call")).toMatchObject({ file: "src/db.ts", line: 3, deadline: { id: "prisma-accelerate", date: "2026-12-01", daysLeft: 17 } });
    const gpt = byRule("shutdown");
    expect(gpt).toMatchObject({ file: "src/ai.ts", line: 4, deadline: { id: "gpt-4o", date: "2027-01-14" } });
    expect(gpt.link).toBe(`https://github.com/acme/shop/blob/${SHA}/src/ai.ts#L4`);
    // The call-site trap on the same line breaks with the same model, so it gets the same day.
    expect(byRule("default-effort").deadline?.id).toBe("gpt-4o");
    // Ids follow the order of the deadlines.
    expect(r.findings.map((f) => f.deadline?.date)).toEqual([...r.findings.map((f) => f.deadline?.date)].sort());
    expect(r.findings[0]!.id).toBe("F1");
  });

  it("turns GitHub errors into a reason for the visitor", async () => {
    const missing = deskWith("allow");
    expect(await missing.desk.scan("acme/nothing")).toMatchObject({ ok: false, reason: expect.stringContaining("no public repository acme/nothing") });

    const limited = deskWith("allow", new FakeWeb({ repo: SAMPLE_REPO, rateLimited: true }));
    const r = await limited.desk.scan("acme/shop");
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/limit .* used up\. It resets at \d\d:\d\d UTC\./) });
    expect(limited.web.to("https://api.github.com")).toHaveLength(1);
  });
});

describe("scan listeners", () => {
  it("hear every finished scan, not refused ones, and a failing listener does not break the scan", async () => {
    const { desk } = deskWith("always");
    const heard: string[] = [];
    desk.onScan(() => {
      throw new Error("listener bug");
    });
    const off = desk.onScan((s, ctx) => heard.push(`${s.id}:${ctx.source}`));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const first = await scanned(desk);
    expect(await desk.scan("https://gitlab.com/acme/shop")).toMatchObject({ ok: false });
    off();
    await scanned(desk);
    expect(heard).toEqual([`${first.id}:form`]);
    expect(errors).toHaveBeenCalledTimes(2);
    errors.mockRestore();
  });

  it("tell the page whether an agent or WebMCP scanned, with the date limit the agent asked about", async () => {
    const { desk } = deskWith("always");
    const heard: unknown[] = [];
    desk.onScan((_s, ctx) => heard.push(ctx));
    const scanRepo = (source?: "agent" | "webmcp") => deskActions(desk, source).find((a) => a.name === "scan_repo")!;
    await scanRepo().execute({ repo: "acme/shop", before: "2027-02-28" });
    await scanRepo("webmcp").execute({ repo: "acme/shop" });
    expect(heard).toEqual([{ source: "agent", before: "2027-02-28" }, { source: "webmcp" }]);
  });
});

describe("a scan of something that is not a repository", () => {
  it("brings the timetable along for the agents, and contacts nothing", async () => {
    const { desk, web, asked } = deskWith("always");
    const scan = (source?: "agent" | "webmcp") => deskActions(desk, source).find((a) => a.name === "scan_repo")!.execute({ repo: "Deno Deploy" }) as Promise<any>;
    const r = await scan();
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/doesn't look like a repository.*timetable\..*Deno Deploy shuts down: about 2027-04-09/s);
    expect((await scan("webmcp")).reason).not.toContain("timetable");
    expect([asked, web.requests]).toEqual([[], []]);
  });
});

describe("a date limit the model made up", () => {
  it("a day that has passed never hides findings or deadlines", async () => {
    const { desk } = deskWith("always");
    const run = (name: string, args: Record<string, unknown>) => deskActions(desk).find((a) => a.name === name)!.execute(args) as Promise<any>;
    const heard: unknown[] = [];
    desk.onScan((_s, ctx) => heard.push(ctx));
    const all = await run("scan_repo", { repo: "acme/shop" });
    const past = await run("scan_repo", { repo: "acme/shop", before: "2024-06-15" });
    expect(all.findingsInWindow).toBeGreaterThan(0);
    expect(past.findingsInWindow).toBe(all.findingsInWindow);
    expect(past.answer).toContain("The date limit 2024-06-15 has already passed, so this covers every date.");
    expect(all.answer).not.toContain("already passed, so");
    expect(heard[1]).toEqual({ source: "agent" });
    expect((await run("list_deadlines", { before: "2024-06-15" })).deadlines).toEqual((await run("list_deadlines", {})).deadlines);
    expect((await run("plan_fixes", { scanId: "S1", before: "2024-06-15" })).steps).toEqual((await run("plan_fixes", { scanId: "S1" })).steps);
    // Today and later still count as limits.
    expect((await run("scan_repo", { repo: "acme/shop", before: TODAY })).findingsInWindow).toBeLessThan(all.findingsInWindow);
  });
});

describe("summaries for the agents", () => {
  it("filters by the date limit and keeps undated findings", async () => {
    const { desk } = deskWith("allow");
    const r = await scanned(desk);
    const all = summarize(r);
    const beforeDec = summarize(r, "2026-11-30");
    expect(all.findingsInWindow).toBe(r.findings.length);
    expect(beforeDec.findings.map((f) => f.deadline)).toEqual(["Node.js 26 becomes LTS"]);
    expect(all.notUsed.length).toBeGreaterThan(0);
  });

  it("stays well under the runtime's 64 KB action limit on a repo with many findings", async () => {
    const big: Record<string, string> = { "package.json": SAMPLE_REPO["package.json"]! };
    for (let i = 0; i < 40; i++) big[`src/ai${i}.ts`] = SAMPLE_REPO["src/ai.ts"]!;
    const { desk } = deskWith("allow", new FakeWeb({ repo: big }));
    const r = await scanned(desk);
    expect(r.findings.length).toBeGreaterThan(40);
    const s = summarize(r);
    expect(s.findings).toHaveLength(20);
    expect(s.notListed).toBe(r.findings.length - 20);
    expect(JSON.stringify(s).length).toBeLessThan(16_000);
    expect(JSON.stringify(plan(r)).length).toBeLessThan(16_000);
  });

  it("plans soonest deadline first, one step per deadline and checker", async () => {
    const { desk } = deskWith("allow");
    const p = plan(await scanned(desk));
    expect(p.steps.map((s) => [s.deadline, s.date])).toEqual([
      ["Node.js 26 becomes LTS", "2026-10-28"],
      ["Prisma Accelerate shuts down", "2026-12-01"],
      ["GPT-4o and GPT-4.1 shut down", "2027-01-14"],
    ]);
    expect(p.steps[1]!.where).toEqual(["package.json:6", "src/db.ts:2", "src/db.ts:3"]);
    expect(p.steps[0]!.command).toContain("node26-lts-upgrade");
  });

  it("explains a finding and refuses an unknown one", async () => {
    const { desk } = deskWith("allow");
    const r = await scanned(desk);
    const gpt = r.findings.find((f) => f.rule === "shutdown")!;
    const d = explain(r, gpt.id.toLowerCase());
    expect(d).toMatchObject({ ok: true, where: "src/ai.ts:4", source: "https://developers.openai.com/api/docs/deprecations", deadlineWhat: expect.stringContaining("gpt-4o") });
    expect(explain(r, "F99")).toMatchObject({ ok: false, reason: expect.stringContaining("F1 to F") });
  });
});

describe("ready-made answers for the small model", () => {
  it("state only the scan's own facts: count, every deadline, real places, the first fix", async () => {
    const { desk } = deskWith("allow");
    const r = await scanned(desk);
    const s = summarize(r);
    expect(s.answer).toContain(`Scan S1: acme/shop at commit ${SHA.slice(0, 7)}`);
    expect(s.answer).toContain(`${s.findingsTotal} findings:`);
    for (const step of plan(r).steps) expect(s.answer).toContain(step.deadline);
    const first = r.findings[0]!;
    expect(s.answer).toContain(`Fix first: ${first.title} (${first.file}:${first.line}). ${first.fix}`);
    const known = new Set(r.findings.map((f) => `${f.file}:${f.line}`));
    const listed = s.answer.split("\n").filter((l) => l.startsWith("- ")).flatMap((l) => l.match(/[\w./-]+\.\w+:\d+/g) ?? []);
    expect(listed.length).toBeGreaterThan(0);
    for (const where of listed) expect(known).toContain(where);
  });

  it("say what could not be read, also when nothing was found", async () => {
    const { desk } = deskWith("allow");
    const r = { ...(await scanned(desk)), listTruncated: true, unreadable: ["a.ts", "b.ts"] };
    for (const before of [undefined, "2020-01-01"]) {
      expect(summarize(r, before).answer).toMatch(/some files were not seen\. 2 files could not be downloaded and were skipped\./);
    }
  });

  it("say so when nothing is in the window", async () => {
    const { desk } = deskWith("allow");
    expect(summarize(await scanned(desk), "2020-01-01").answer).toMatch(/No findings with a deadline up to 2020-01-01\..*only the rules/);
  });

  it("split the timetable by year and never list a past day as ahead", () => {
    const text = deadlinesAnswer(timetable("2026-12-24"), "2026-12-24");
    expect(text).toMatch(/^As of 2026-12-24\. Still ahead in 2026:\n- Google Perspective API[^\n]*2026-12-31, 7 days left\nStill ahead in 2027:/);
    expect(text).toMatch(/Already passed: .*Claude Sonnet 4\.5 retires \(2026-11-30\)/);
    expect(text.split("Already passed")[0]).not.toContain("2026-11-30");
    expect(deadlinesAnswer(timetable("2027-06-01"), "2027-06-01")).toContain("nothing on this site's timetable");
  });
});

describe("timetable", () => {
  it("is sorted, with undated rows last, and honours the filters", () => {
    const rows = timetable(TODAY);
    expect(rows.at(-1)!.date).toBe("");
    const dated = rows.filter((r) => r.date).map((r) => r.date);
    expect(dated).toEqual([...dated].sort());
    const ahead = timetable(TODAY, { upcomingOnly: true, before: "2027-02-28" });
    expect(ahead.every((r) => !r.date || (r.date >= TODAY && r.date <= "2027-02-28"))).toBe(true);
    expect(ahead.some((r) => r.id === "gpt-4o")).toBe(true);
    expect(ahead.some((r) => r.id === "deno-deploy")).toBe(false);
  });

  it("maps model findings to their own shutdown day, and refuses to guess", () => {
    const f = (message: string) => ({ rule: "shutdown", title: "OpenAI model ID that shuts down", message });
    expect(deadlineOf("llm", f("gpt-5-mini shuts down on 2026-12-11 (in 27 days)."))?.id).toBe("gpt-5-o3");
    expect(deadlineOf("llm", f("gpt-4.1 shuts down on 2027-01-14."))?.id).toBe("gpt-4o");
    expect(deadlineOf("llm", f("claude-sonnet-4-5-20250929 retires."))?.id).toBe("claude-sonnet-4-5");
    expect(deadlineOf("llm", f("Tools on Chat Completions without reasoning_effort."))).toBeUndefined();
    expect(deadlineOf("prisma", f("anything"))?.id).toBe("prisma-accelerate");
    expect(deadlineOf("deno", { rule: "x", title: "", message: "imports from esm.town" })?.id).toBe("val-town-off");
  });
});
