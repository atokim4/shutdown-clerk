import { DEADLINES, READ_ON, type Deadline } from "../scan/deadlines/data.ts";
import { daysBetween } from "../scan/deadlines/time.ts";
import type { CheckerId, Finding } from "../scan/lib/types.ts";

export { READ_ON };

/** One timetable row as the agents see it. Dates are calendar days (YYYY-MM-DD). */
export interface DeadlineRow {
  id: string;
  name: string;
  what: string;
  /** Empty when the vendor has not set a day yet. */
  date: string;
  /** The vendor gives a period, not a day: `date` is an estimate. */
  approx: boolean;
  /** Negative once the day has passed. Absent when there is no date. */
  daysLeft?: number;
  source: string;
  sourceLabel: string;
  checkers: CheckerId[];
}

export function toRow(d: Deadline, today: string): DeadlineRow {
  return {
    id: d.id,
    name: d.name,
    what: d.what,
    date: d.date ?? "",
    approx: d.approx === true,
    ...(d.date ? { daysLeft: daysBetween(today, d.date) } : {}),
    source: d.source.url,
    sourceLabel: d.source.label,
    checkers: [...d.checkers],
  };
}

export interface DeadlineFilter {
  /** Only days on or before this one (YYYY-MM-DD). Undated rows are kept: they may land before it. */
  before?: string;
  /** Hide days that passed before `today`. */
  upcomingOnly?: boolean;
}

/** The timetable sorted by date (undated last), filtered. */
export function timetable(today: string, filter: DeadlineFilter = {}): DeadlineRow[] {
  return DEADLINES.map((d) => toRow(d, today))
    .filter((r) => !filter.before || !r.date || r.date <= filter.before)
    .filter((r) => !filter.upcomingOnly || !r.date || r.date >= today)
    .sort((a, b) => (a.date || "9999").localeCompare(b.date || "9999") || a.id.localeCompare(b.id));
}

// Model IDs named in a deadline's "what" line, so an LLM finding can be matched to its own shutdown day.
const MODEL_ID = /\b(?:gpt-[\w.-]+|o3(?:-pro)?|chatgpt-image-latest|claude-[\w.-]+)\b/g;
const modelsOf = (text: string) => new Set([...text.matchAll(MODEL_ID)].map((m) => m[0].replace(/[.,]$/, "")));

const DEADLINE_MODELS = new Map(DEADLINES.map((d) => [d.id, modelsOf(d.what)]));

/**
 * The timetable row a finding belongs to. A checker that covers one deadline maps straight to it. For the
 * checkers that cover several (OpenAI/Claude models, Val Town/Deno Deploy), the finding's own text decides:
 * a date it names, then a model ID it names. When neither decides, the result is undefined and the caller
 * says so instead of guessing.
 */
export function deadlineOf(checker: CheckerId, finding: Pick<Finding, "rule" | "message" | "title">): Deadline | undefined {
  const candidates = DEADLINES.filter((d) => d.checkers.includes(checker));
  if (candidates.length <= 1) return candidates[0];
  const text = `${finding.title} ${finding.message}`;
  const dates = new Set(text.match(/\b\d{4}-\d{2}-\d{2}\b/g) ?? []);
  const byDate = candidates.filter((d) => d.date && dates.has(d.date));
  if (byDate.length === 1) return byDate[0];
  const models = modelsOf(text.toLowerCase());
  const byModel = candidates.filter((d) => [...(DEADLINE_MODELS.get(d.id) ?? [])].some((m) => models.has(m)));
  if (byModel.length === 1) return byModel[0];
  if (checker === "deno") {
    const valTown = /val\s?town|esm\.town|val\.town/i.test(text);
    return candidates.find((d) => (valTown ? d.id === "val-town-off" : d.id === "deno-deploy"));
  }
  return undefined;
}
