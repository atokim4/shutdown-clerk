// Scores one benchmark answer against the deterministic scan of the same repository.

export interface TruthRow {
  repo: string;
  commit?: string;
  findingsInWindow?: number;
  findings?: { id: string; where: string; deadline: string; date: string }[];
}

const FILE_LINE = /[\w./@-]+\.[A-Za-z]\w*:\d+/g;
// A GitHub line link names a finding too: .../blob/<sha>/<path>#L<n> is <path>:<n>.
const LINE_LINK = /github\.com\/[^/\s]+\/[^/\s]+\/blob\/[0-9a-f]{7,40}\/([^#\s)|]+)#L(\d+)/g;

/** Every file:line the answer names, as text or as a GitHub line link. */
export function namedLocations(answer: string): Set<string> {
  const out = new Set(answer.replace(LINE_LINK, " ").match(FILE_LINE) ?? []);
  for (const m of answer.matchAll(LINE_LINK)) out.add(`${decodeURIComponent(m[1]!)}:${m[2]}`);
  return out;
}

export function score(answer: string, truth: TruthRow, scanArgs: Record<string, unknown>[]) {
  const expected = [...new Set((truth.findings ?? []).map((f) => f.where))];
  const named = namedLocations(answer);
  const known = new Set(expected);
  return {
    scannedRepo: scanArgs.some((a) => String(a.repo ?? "").toLowerCase().includes(truth.repo.toLowerCase())),
    beforeArgs: scanArgs.map((a) => a.before ?? null),
    expectedWhere: expected.length,
    namedOfExpected: expected.filter((w) => named.has(w)).length,
    invented: [...named].filter((w) => !known.has(w)),
    commitNamed: !!truth.commit && answer.includes(truth.commit.slice(0, 7)),
  };
}
