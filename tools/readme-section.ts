// Replaces a generated section of README.md, between <!-- name:start --> and <!-- name:end -->.
// The census and the benchmark write their tables there, so the README always shows the latest results.
import { readFileSync, writeFileSync } from "node:fs";

const README = new URL("../README.md", import.meta.url);

export function writeReadmeSection(name: string, markdown: string): void {
  const start = `<!-- ${name}:start -->`;
  const end = `<!-- ${name}:end -->`;
  const text = readFileSync(README, "utf8");
  const from = text.indexOf(start);
  const to = text.indexOf(end);
  if (from < 0 || to < from) throw new Error(`README.md has no ${start} ... ${end} markers`);
  writeFileSync(README, `${text.slice(0, from + start.length)}\n${markdown.trim()}\n${text.slice(to)}`);
}
