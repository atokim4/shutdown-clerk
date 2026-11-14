import { explain, plan, summarize, type Desk } from "./desk.ts";

/**
 * The site actions the runtime offers the agents as website_<name> tools.
 *
 * Every action is effect "read": nothing here changes anything, on this site or on GitHub. The runtime
 * validates arguments against inputSchema before execute runs and checks each result against outputSchema
 * (MVP 0.2 section 2.1: structured outputs SHOULD declare schemas). The runtime's validator accepts a small
 * JSON Schema subset and rejects unknown keys, so every output field is listed.
 */

type Schema = Record<string, unknown>;

export interface ActionDefinition {
  name: string;
  description: string;
  effect: "read" | "write" | "irreversible";
  inputSchema: Schema;
  outputSchema: Schema;
  timeoutMs?: number;
  execute: (args: Record<string, unknown>, meta?: { requestId?: string; signal?: AbortSignal }) => Promise<unknown> | unknown;
}

export interface ActionRegistrar {
  register(definition: ActionDefinition): unknown;
}

const str = (description?: string): Schema => ({ type: "string", ...(description ? { description } : {}) });
const int: Schema = { type: "integer" };
const bool: Schema = { type: "boolean" };
const date = (description: string): Schema => ({ type: "string", format: "date", description });
const list = (items: Schema, maxItems = 1000): Schema => ({ type: "array", items, maxItems });
const obj = (properties: Record<string, Schema>, required: string[] = Object.keys(properties)): Schema => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

/** Every result is either the success shape or {ok: false, reason}. Only `ok` is always present. */
const result = (properties: Record<string, Schema>): Schema => obj({ ok: bool, reason: str(), ...properties }, ["ok"]);

const findingLine = obj(
  {
    id: str(),
    checker: str(),
    severity: { type: "string", enum: ["error", "warning", "note"] },
    title: str(),
    where: str(),
    link: str(),
    deadline: str(),
    date: str(),
    daysLeft: int,
  },
  ["id", "checker", "severity", "title", "where", "link", "deadline", "date"],
);

const deadlineRow = obj(
  {
    id: str(),
    name: str(),
    what: str(),
    date: str(),
    approx: bool,
    daysLeft: int,
    source: str(),
    sourceLabel: str(),
    checkers: list(str()),
  },
  ["id", "name", "what", "date", "approx", "source", "sourceLabel", "checkers"],
);

const SCAN_ID = str("A scan id from website_scan_repo, such as S1.");
const BEFORE = date("Only deadlines on or before this day (YYYY-MM-DD). Leave it out for all of them.");

const noScan = (scanId: string, desk: Desk) => ({
  ok: false as const,
  reason: desk.latest
    ? `There is no scan ${scanId} in this tab. The latest is ${desk.latest.id} (${desk.latest.label}).`
    : `There is no scan ${scanId} in this tab. Call website_scan_repo first.`,
});

/** `source` tells the page who scanned: the agents through the runtime, or a browser agent through WebMCP. */
export function deskActions(desk: Desk, source: "agent" | "webmcp" = "agent"): ActionDefinition[] {
  return [
    {
      name: "scan_repo",
      description:
        "Read a public GitHub repository in the visitor's browser and run the detect-only checkers on it. The page asks the visitor before contacting GitHub. Returns a scanId, the commit, and findings with file:line, a GitHub link and the deadline each one belongs to. Changes nothing.",
      effect: "read",
      timeoutMs: 120000,
      inputSchema: obj({ repo: { ...str("owner/repo, owner/repo@branch or a github.com URL."), minLength: 3, maxLength: 300 }, before: BEFORE }, ["repo"]),
      outputSchema: result({
        scanId: str(),
        repo: str(),
        commit: str(),
        today: str(),
        filesInRepo: int,
        filesRead: int,
        findingsTotal: int,
        findingsInWindow: int,
        findings: list(findingLine),
        notListed: int,
        clean: list(str()),
        notUsed: list(str()),
        notes: list(str()),
      }),
      async execute(args, meta) {
        const before = args.before as string | undefined;
        const scanned = await desk.scan(String(args.repo), meta?.signal, { source, ...(before ? { before } : {}) });
        if ("ok" in scanned) return scanned;
        return summarize(scanned, before);
      },
    },
    {
      name: "list_deadlines",
      description:
        "Read the timetable of vendor shutdowns and breaking releases the checkers know about: name, what breaks, date, days left, official source. Changes nothing.",
      effect: "read",
      inputSchema: obj({ before: BEFORE, upcomingOnly: { ...bool, description: "Hide days that have already passed." } }, []),
      outputSchema: result({ today: str(), deadlines: list(deadlineRow) }),
      execute(args) {
        const filter = { before: args.before as string | undefined, upcomingOnly: args.upcomingOnly === true };
        return { ok: true, today: desk.day(), deadlines: desk.deadlines(filter) };
      },
    },
    {
      name: "explain_finding",
      description:
        "Read one finding of a scan in full: the matched line, why it breaks, the fix, the official source, the deadline, and the checker's own diff when it can rewrite the line safely. Changes nothing.",
      effect: "read",
      inputSchema: obj({ scanId: SCAN_ID, findingId: str("A finding id from that scan, such as F2.") }),
      outputSchema: result({
        scanId: str(),
        id: str(),
        checker: str(),
        severity: { type: "string", enum: ["error", "warning", "note"] },
        title: str(),
        where: str(),
        link: str(),
        deadline: str(),
        date: str(),
        daysLeft: int,
        message: str(),
        snippet: str(),
        why: str(),
        fix: str(),
        source: str(),
        approximate: bool,
        diff: str(),
        deadlineWhat: str(),
        deadlineSource: str(),
      }),
      execute(args) {
        const record = desk.get(String(args.scanId));
        if (!record) return noScan(String(args.scanId), desk);
        return explain(record, String(args.findingId));
      },
    },
    {
      name: "plan_fixes",
      description:
        "Turn a scan into an ordered fix plan: one step per deadline and checker, soonest first, with the files, the fixes and the CLI command that applies the safe ones. Changes nothing.",
      effect: "read",
      inputSchema: obj({ scanId: SCAN_ID, before: BEFORE }, ["scanId"]),
      outputSchema: result({
        scanId: str(),
        repo: str(),
        commit: str(),
        orderedBy: str(),
        steps: list(
          obj(
            {
              order: int,
              deadline: str(),
              date: str(),
              daysLeft: int,
              checker: str(),
              findingIds: list(str()),
              where: list(str()),
              fix: list(str()),
              patchAvailable: bool,
              command: str(),
            },
            ["order", "deadline", "date", "checker", "findingIds", "where", "fix", "patchAvailable", "command"],
          ),
        ),
      }),
      execute(args) {
        const record = desk.get(String(args.scanId));
        if (!record) return noScan(String(args.scanId), desk);
        return plan(record, args.before as string | undefined);
      },
    },
  ];
}

export function registerDeskActions(registrar: ActionRegistrar, desk: Desk): void {
  for (const action of deskActions(desk)) registrar.register(action);
}
