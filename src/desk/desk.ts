import { runChecks, CHECKERS, type Report } from "../scan/lib/checks.ts";
import { GitHub, GitHubError, type RateLimit } from "../scan/lib/github.ts";
import { loadFromGitHub, type LoadedRepo } from "../scan/lib/loader.ts";
import { InputError, parseRepoInput, repoLabel, type RepoRef } from "../scan/lib/repo-input.ts";
import type { CheckerId, Finding, Severity } from "../scan/lib/types.ts";
import { GITHUB_ORIGINS, GitHubConsent } from "./consent.ts";
import { deadlineOf, timetable, toRow, type DeadlineRow } from "./deadlines.ts";

/** A finding with a stable id inside its scan and the timetable row it belongs to. */
export interface DeskFinding extends Finding {
  id: string;
  checker: CheckerId;
  checkerName: string;
  /** GitHub link to the exact line at the scanned commit. */
  link: string;
  deadline?: DeadlineRow;
}

export interface ScanRecord {
  id: string;
  repo: RepoRef;
  label: string;
  sha: string;
  today: string;
  report: Report;
  findings: DeskFinding[];
  filesInRepo: number;
  filesRead: number;
  listTruncated: boolean;
  unreadable: string[];
  /** CLI commands per checker, for the fix plan. */
  commands: Partial<Record<CheckerId, string>>;
}

/** What a refused call returns. Nothing ran (or nothing was read) and `reason` says why, for the visitor. */
export interface Refusal {
  ok: false;
  reason: string;
}

const SEVERITY_ORDER: Record<Severity, number> = { error: 0, warning: 1, note: 2 };
const MAX_LISTED = 20;
const MAX_DIFF = 4000;
const MAX_SCANS = 8;

export interface DeskOptions {
  fetch?: typeof fetch;
  consent?: GitHubConsent;
  /** Today's date (YYYY-MM-DD). Defaults to the visitor's UTC day. */
  today?: () => string;
}

const utcDay = () => new Date().toISOString().slice(0, 10);

/** Who asked for a scan, and the date limit they asked about (YYYY-MM-DD, inclusive). */
export interface ScanContext {
  source: "form" | "agent" | "webmcp";
  before?: string;
}

export type ScanListener = (scan: ScanRecord, context: ScanContext) => void;

/**
 * The site's own logic behind every action. It keeps the scans of this tab in memory (never stored), so the
 * explainer and the fix planner can refer to a scan by id instead of passing its findings through prompts.
 */
export class Desk {
  readonly consent: GitHubConsent;
  private readonly scans = new Map<string, ScanRecord>();
  private next = 1;
  private readonly fetchImpl: typeof fetch;
  private readonly clock: () => string;
  /** GitHub's anonymous limit as of the last scan. */
  rate: RateLimit | undefined;
  private readonly listeners = new Set<ScanListener>();

  constructor(options: DeskOptions = {}) {
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.consent = options.consent ?? new GitHubConsent();
    this.clock = options.today ?? utcDay;
  }

  /** Today as the checkers see it (YYYY-MM-DD). */
  day(): string {
    return this.clock();
  }

  /** Calls `listener` after every finished scan, with who started it and their date limit. Returns the unsubscribe. */
  onScan(listener: ScanListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get(scanId: string): ScanRecord | undefined {
    return this.scans.get(scanId.trim().toUpperCase());
  }

  get latest(): ScanRecord | undefined {
    return [...this.scans.values()].at(-1);
  }

  /** Reads a public repository from GitHub (after consent) and runs every checker on it. */
  async scan(input: string, signal?: AbortSignal, context: ScanContext = { source: "form" }): Promise<ScanRecord | Refusal> {
    let ref: RepoRef;
    try {
      ref = parseRepoInput(input);
    } catch (err) {
      if (err instanceof InputError) return { ok: false, reason: err.message };
      throw err;
    }
    const label = repoLabel(ref);
    const allowed = await this.consent.ask({
      repo: label,
      origins: GITHUB_ORIGINS,
      purpose: "2 API calls (the commit and its file list), then up to 90 config and source files as plain text.",
    });
    if (!allowed) return { ok: false, reason: `The visitor declined reading ${label} from GitHub, so nothing was fetched.` };

    const gh = new GitHub(this.fetchImpl, (rate) => (this.rate = rate));
    let loaded: LoadedRepo;
    try {
      loaded = await loadFromGitHub(ref, gh, () => {}, signal);
    } catch (err) {
      if (err instanceof GitHubError) {
        const reset = err.rate ? ` It resets at ${err.rate.resetAt.toISOString().slice(11, 16)} UTC.` : "";
        return { ok: false, reason: `${err.message}${err.kind === "rate-limited" ? reset : ""}` };
      }
      throw err;
    }
    const today = this.clock();
    const report = await runChecks(loaded, today);
    const scanned = this.record(ref, loaded, report, today);
    for (const listener of this.listeners) {
      try {
        listener(scanned, context);
      } catch (err) {
        console.error("Scan listener failed", err);
      }
    }
    return scanned;
  }

  /** Builds and keeps a scan record from a loaded repo. Exposed for tests and for local folders. */
  record(ref: RepoRef, loaded: LoadedRepo, report: Report, today: string): ScanRecord {
    if (loaded.source.kind !== "github") throw new Error("Only GitHub scans are kept.");
    const sha = loaded.source.sha;
    const findings: DeskFinding[] = [];
    for (const c of report.checkers) {
      for (const f of c.findings) {
        const deadline = deadlineOf(c.id, f);
        findings.push({
          ...f,
          id: "",
          checker: c.id,
          checkerName: c.name,
          link: `https://github.com/${ref.owner}/${ref.repo}/blob/${sha}/${f.file.split("/").map(encodeURIComponent).join("/")}#L${f.line}`,
          ...(deadline ? { deadline: toRow(deadline, today) } : {}),
        });
      }
    }
    // A call-site trap (tools, effort, sampling) has no date of its own: it breaks with the model ID on the
    // same line, so it takes that finding's deadline.
    for (const f of findings) {
      if (f.deadline) continue;
      const sibling = findings.find((g) => g.deadline && g.checker === f.checker && g.file === f.file && g.line === f.line);
      if (sibling?.deadline) f.deadline = sibling.deadline;
    }
    findings.sort(
      (a, b) =>
        (a.deadline?.date || "9999").localeCompare(b.deadline?.date || "9999") ||
        SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
        a.file.localeCompare(b.file) ||
        a.line - b.line,
    );
    findings.forEach((f, i) => (f.id = `F${i + 1}`));
    const id = `S${this.next++}`;
    const record: ScanRecord = {
      id,
      repo: ref,
      label: repoLabel(ref),
      sha,
      today,
      report,
      findings,
      filesInRepo: loaded.paths.length,
      filesRead: loaded.texts.size,
      listTruncated: loaded.listTruncated,
      unreadable: loaded.unreadable,
      commands: Object.fromEntries(report.checkers.filter((c) => c.cli).map((c) => [c.id, c.cli!.command])),
    };
    this.scans.set(id, record);
    if (this.scans.size > MAX_SCANS) this.scans.delete(this.scans.keys().next().value!);
    return record;
  }

  deadlines(filter: { before?: string; upcomingOnly?: boolean } = {}): DeadlineRow[] {
    return timetable(this.clock(), filter);
  }
}

// ---- What the agents get back. Small, flat JSON: the runtime caps action data at 64 KB, and a small model
// ---- reads short results better.

export interface FindingLine {
  id: string;
  checker: string;
  severity: Severity;
  title: string;
  where: string;
  link: string;
  deadline: string;
  date: string;
  daysLeft?: number;
}

export function findingLine(f: DeskFinding): FindingLine {
  return {
    id: f.id,
    checker: f.checkerName,
    severity: f.severity,
    title: f.title,
    where: `${f.file}:${f.line}`,
    link: f.link,
    deadline: f.deadline?.name ?? "",
    date: f.deadline?.date ?? "",
    ...(f.deadline?.daysLeft !== undefined ? { daysLeft: f.deadline.daysLeft } : {}),
  };
}

const inWindow = (f: DeskFinding, before?: string) => !before || !f.deadline?.date || f.deadline.date <= before;

export interface ScanSummary {
  ok: true;
  /** The answer in plain text, built from the findings. The in-browser router passes it on as it is. */
  answer: string;
  scanId: string;
  repo: string;
  commit: string;
  today: string;
  filesInRepo: number;
  filesRead: number;
  findingsTotal: number;
  findingsInWindow: number;
  findings: FindingLine[];
  /** Findings in the window that are not listed (beyond MAX_LISTED). */
  notListed: number;
  /** Checkers that ran and found nothing. */
  clean: string[];
  /** Checkers whose subject is not in the repo, so they did not run. */
  notUsed: string[];
  notes: string[];
}

export function summarize(record: ScanRecord, before?: string): ScanSummary {
  const inside = record.findings.filter((f) => inWindow(f, before));
  const notes = record.report.checkers.flatMap((c) => c.notes.map((n) => `${c.name}: ${n}`));
  notes.push(...readGaps(record));
  if (inside.some((f) => !f.deadline)) notes.push("Findings with an empty date belong to a checker that covers several deadlines; explain_finding has the details.");
  return {
    ok: true,
    answer: scanAnswer(record, before),
    scanId: record.id,
    repo: record.label,
    commit: record.sha,
    today: record.today,
    filesInRepo: record.filesInRepo,
    filesRead: record.filesRead,
    findingsTotal: record.findings.length,
    findingsInWindow: inside.length,
    findings: inside.slice(0, MAX_LISTED).map(findingLine),
    notListed: Math.max(0, inside.length - MAX_LISTED),
    clean: record.report.checkers.filter((c) => !c.findings.length).map((c) => c.name),
    notUsed: record.report.notUsed.map((c) => c.name),
    notes: notes.slice(0, 8),
  };
}

const when = (date: string, daysLeft?: number, approx = false) =>
  !date || daysLeft === undefined ? date || "no date yet" : `${approx ? "about " : ""}${date}, ${daysLeft < 0 ? `${-daysLeft} days ago` : daysLeft === 0 ? "today" : `${daysLeft} days left`}`;
const some = (items: string[], max: number) => (items.length > max ? `${items.slice(0, max).join(", ")} and ${items.length - max} more` : items.join(", "));

/** What the scan could not read. A clean result means less when this is not empty. */
function readGaps(record: ScanRecord): string[] {
  return [
    ...(record.listTruncated ? ["GitHub cut the file list short, so some files were not seen."] : []),
    ...(record.unreadable.length ? [`${record.unreadable.length} files could not be downloaded and were skipped.`] : []),
  ];
}

/** What the scan found, soonest deadline first, and the first fix: every fact is the checkers' own. */
function scanAnswer(record: ScanRecord, before?: string): string {
  const { steps } = plan(record, before);
  const limit = before ? ` with a deadline up to ${before}` : "";
  const gaps = readGaps(record).map((g) => ` ${g}`).join("");
  const head = `Scan ${record.id}: ${record.label} at commit ${record.sha.slice(0, 7)} (${record.filesRead} of ${record.filesInRepo} files read).`;
  if (!steps.length) {
    const clean = record.report.checkers.filter((c) => !c.findings.length).map((c) => c.name);
    return `${head} No findings${limit}.${clean.length ? ` Ran clean: ${clean.join(", ")}.` : ""} That covers only the rules this site knows.${gaps}`;
  }
  const total = steps.reduce((n, s) => n + s.findingIds.length, 0);
  const lines = steps.map((s) => {
    const all = record.findings.filter((f) => s.findingIds.includes(f.id)).map((f) => `${f.file}:${f.line}`);
    return `- ${s.deadline} (${when(s.date, s.daysLeft, record.findings.find((f) => f.id === s.findingIds[0])?.deadline?.approx)}): ${some([...new Set(all)], 5)}`;
  });
  const first = record.findings.find((f) => f.id === steps[0]!.findingIds[0])!;
  return `${head} ${total} finding${total === 1 ? "" : "s"}${limit}:\n${lines.join("\n")}\nFix first: ${first.title} (${first.file}:${first.line}). ${first.fix}${gaps}`.trim();
}

/** The timetable in plain text, split by year, so "this year" needs no date arithmetic from the model. */
export function deadlinesAnswer(rows: readonly DeadlineRow[], today: string): string {
  const line = (r: DeadlineRow) => `- ${r.name}: ${when(r.date, r.daysLeft, r.approx)}`;
  const ahead = rows.filter((r) => r.date && r.date >= today);
  const years = [...new Set([today.slice(0, 4), ...ahead.map((r) => r.date.slice(0, 4))])];
  const parts = years.map((y) => {
    const inYear = ahead.filter((r) => r.date.startsWith(y));
    return `Still ahead in ${y}:\n${inYear.length ? inYear.map(line).join("\n") : "- nothing on this site's timetable"}`;
  });
  const undated = rows.filter((r) => !r.date).map((r) => r.name);
  const past = rows.filter((r) => r.date && r.date < today).map((r) => `${r.name} (${r.date})`);
  if (undated.length) parts.push(`No date yet: ${undated.join(", ")}.`);
  if (past.length) parts.push(`Already passed: ${past.join(", ")}.`);
  return `As of ${today}. ${parts.join("\n")}`;
}

export interface FindingDetail extends FindingLine {
  ok: true;
  scanId: string;
  message: string;
  snippet: string;
  why: string;
  fix: string;
  source: string;
  /** Text-pattern match, worth a look but not proof. */
  approximate: boolean;
  /** This finding's own unified diff, when the checker can rewrite it safely. Empty otherwise. */
  diff: string;
  deadlineWhat: string;
  deadlineSource: string;
}

export function explain(record: ScanRecord, findingId: string): FindingDetail | Refusal {
  const f = record.findings.find((x) => x.id === findingId.trim().toUpperCase());
  if (!f) return { ok: false, reason: `Scan ${record.id} has no finding ${findingId}. Its findings are F1 to F${record.findings.length}.` };
  const diff = f.diff ?? "";
  return {
    ok: true,
    scanId: record.id,
    ...findingLine(f),
    message: f.message,
    snippet: f.snippet ?? "",
    why: f.why,
    fix: f.fix,
    source: f.sourceUrl,
    approximate: f.approx === true,
    diff: diff.length > MAX_DIFF ? `${diff.slice(0, MAX_DIFF)}\n... (diff cut at ${MAX_DIFF} characters)` : diff,
    deadlineWhat: f.deadline?.what ?? "",
    deadlineSource: f.deadline?.source ?? "",
  };
}

export interface PlanStep {
  order: number;
  deadline: string;
  date: string;
  daysLeft?: number;
  checker: string;
  findingIds: string[];
  where: string[];
  fix: string[];
  /** The checker can produce a git-apply patch for some of these. */
  patchAvailable: boolean;
  command: string;
}

export interface FixPlan {
  ok: true;
  scanId: string;
  repo: string;
  commit: string;
  steps: PlanStep[];
  /** Plain-language order rule, so the agent can explain the plan. */
  orderedBy: string;
}

/** One step per (deadline, checker), soonest first; undated ones last. */
export function plan(record: ScanRecord, before?: string): FixPlan {
  const groups = new Map<string, DeskFinding[]>();
  for (const f of record.findings.filter((x) => inWindow(x, before))) {
    const key = `${f.deadline?.date || "9999"}|${f.deadline?.id ?? "undated"}|${f.checker}`;
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }
  const steps = [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, fs], i): PlanStep => {
      const first = fs[0]!;
      return {
        order: i + 1,
        deadline: first.deadline?.name ?? `${first.checkerName} (date depends on the finding)`,
        date: first.deadline?.date ?? "",
        ...(first.deadline?.daysLeft !== undefined ? { daysLeft: first.deadline.daysLeft } : {}),
        checker: first.checkerName,
        findingIds: fs.map((f) => f.id),
        where: fs.slice(0, 10).map((f) => `${f.file}:${f.line}`),
        fix: [...new Set(fs.map((f) => f.fix).filter(Boolean))].slice(0, 4),
        patchAvailable: fs.some((f) => !!f.diff),
        command: record.commands[first.checker] ?? "",
      };
    });
  return {
    ok: true,
    scanId: record.id,
    repo: record.label,
    commit: record.sha,
    steps,
    orderedBy: "Soonest deadline first, then by checker. Days already passed come first: those calls fail today.",
  };
}

/** Checker names, for the network's descriptions and the page. */
export const CHECKER_LIST = CHECKERS.map((c) => c.name);
