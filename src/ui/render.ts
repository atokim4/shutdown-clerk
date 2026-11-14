import type { FixPlan, ScanSummary } from "../desk/desk.ts";
import type { DeadlineRow } from "../desk/deadlines.ts";

type Attrs = Record<string, string>;

/** createElement with text and attributes. Text always goes in as textContent, never as HTML. */
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  node.append(...children);
  return node;
}

const link = (href: string, text: string) => el("a", { href, rel: "noopener", target: "_blank" }, text);

/** Text with `code` spans (the checkers write commands and identifiers in backticks) as nodes; never parsed as HTML. */
export function richText(text: string): (Node | string)[] {
  const parts = text.split("`");
  // An odd backtick out leaves the text as it is rather than eating the rest of the sentence.
  if (parts.length % 2 === 0) return [text];
  const nodes: (Node | string)[] = [];
  parts.forEach((part, i) => {
    if (part) nodes.push(i % 2 === 1 ? el("code", {}, part) : part);
  });
  return nodes;
}

export function daysText(daysLeft: number | undefined, date: string): string {
  if (!date || daysLeft === undefined) return "no date yet";
  if (daysLeft === 0) return "today";
  return daysLeft > 0 ? `${daysLeft} days left` : `${-daysLeft} days ago`;
}

/** The findings table and the counts line under it. */
export function renderSummary(s: ScanSummary): HTMLElement {
  const box = el("div", { class: "result" });
  box.append(
    el(
      "p",
      { class: "result-head" },
      el("strong", {}, s.repo),
      ` at `,
      link(`https://github.com/${s.repo.split("@")[0]}/tree/${s.commit}`, s.commit.slice(0, 7)),
      ` · ${s.filesRead} of ${s.filesInRepo} files read · ${s.findingsInWindow} finding${s.findingsInWindow === 1 ? "" : "s"}`,
    ),
  );
  if (!s.findings.length) {
    box.append(el("p", { class: "result-clean" }, `Nothing the checkers know about matched${s.clean.length ? `. Ran clean: ${s.clean.join(", ")}` : ""}. That covers only their rules.`));
  } else {
    // Explicit roles: on phones the rows are restyled as blocks, which drops the table semantics in Chrome and Safari.
    const table = el("table", { class: "findings", role: "table" });
    table.append(el("thead", { role: "rowgroup" }, el("tr", { role: "row" }, ...["Deadline", "When", "Where", "What"].map((h) => el("th", { scope: "col", role: "columnheader" }, h)))));
    const body = el("tbody", { role: "rowgroup" });
    for (const f of s.findings) {
      body.append(
        el(
          "tr",
          { role: "row", ...(f.daysLeft !== undefined && f.daysLeft < 0 ? { "data-past": "" } : {}) },
          el("td", { role: "cell", "data-label": "Deadline" }, f.deadline || f.checker),
          el("td", { role: "cell", class: "when", "data-label": "When" }, f.date ? `${f.date} · ${daysText(f.daysLeft, f.date)}` : "depends on the finding"),
          el("td", { role: "cell", class: "where", "data-label": "Where" }, link(f.link, f.where)),
          el("td", { role: "cell", "data-label": "What" }, el("span", {}, el("span", { class: "fid" }, f.id), " ", ...richText(f.title))),
        ),
      );
    }
    table.append(body);
    box.append(el("div", { class: "table-scroll" }, table));
    if (s.notListed) box.append(el("p", { class: "muted" }, `${s.notListed} more not listed.`));
  }
  if (s.notes.length) box.append(el("ul", { class: "notes" }, ...s.notes.map((n) => el("li", {}, ...richText(n)))));
  return box;
}

export function renderPlan(p: FixPlan): HTMLElement {
  const ol = el("ol", { class: "plan" });
  for (const step of p.steps) {
    ol.append(
      el(
        "li",
        {},
        el("p", { class: "plan-head" }, el("strong", {}, step.deadline), ` · ${step.date ? `${step.date}, ${daysText(step.daysLeft, step.date)}` : "date depends on the finding"} · ${step.checker}`),
        el("p", { class: "where" }, step.where.join("  ")),
        ...step.fix.map((f) => el("p", {}, ...richText(f))),
        ...(step.command ? [el("pre", {}, el("code", {}, step.command))] : []),
      ),
    );
  }
  return ol;
}

export function renderTimetable(rows: readonly DeadlineRow[]): HTMLElement {
  const ul = el("ul", { class: "timetable" });
  for (const r of rows) {
    const past = r.daysLeft !== undefined && r.daysLeft < 0;
    ul.append(
      el(
        "li",
        past ? { class: "past" } : {},
        el("span", { class: "tt-date" }, r.date ? `${r.approx ? "about " : ""}${r.date}` : "no date"),
        el("span", { class: "tt-name" }, link(r.source, r.name)),
        el("span", { class: "tt-days" }, daysText(r.daysLeft, r.date)),
      ),
    );
  }
  return ul;
}
