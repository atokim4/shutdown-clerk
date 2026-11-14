// Serve the built site (dist/) the way the static host will: the same files, and the headers from
// dist/_headers (Netlify / Cloudflare Pages format), so CORS and CSP are tested before deploying.
//
// Usage: node tools/serve.mjs [dir=dist] [--port 4174] [--host 127.0.0.1]
// Only GET and HEAD. Paths that leave the folder are refused. Unknown paths are 404 (no SPA fallback).

import { readFile, stat } from "node:fs/promises";
import http from "node:http";
import path from "node:path";

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".hocon": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".txt": "text/plain; charset=utf-8",
};

/** Parses a _headers file into [{pattern, headers}] in file order. */
export function parseHeaders(text) {
  const rules = [];
  let current = null;
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim() || raw.trim().startsWith("#")) continue;
    if (!/^\s/.test(raw)) {
      current = { pattern: raw.trim(), headers: [] };
      rules.push(current);
    } else if (current) {
      const i = raw.indexOf(":");
      if (i > 0) current.headers.push([raw.slice(0, i).trim(), raw.slice(i + 1).trim()]);
    }
  }
  return rules;
}

/** Netlify path matching: exact path, or a trailing * that matches any rest (including nothing). */
export function matches(pattern, urlPath) {
  if (pattern.endsWith("*")) return urlPath.startsWith(pattern.slice(0, -1));
  return pattern === urlPath;
}

/** Every header that applies to a path. Later rules win for the same header name, like Netlify. */
export function headersFor(rules, urlPath) {
  const out = new Map();
  for (const rule of rules) if (matches(rule.pattern, urlPath)) for (const [k, v] of rule.headers) out.set(k.toLowerCase(), v);
  return out;
}

export async function serve(dir, { port = 4174, host = "127.0.0.1" } = {}) {
  const root = path.resolve(dir);
  let rules = [];
  try {
    rules = parseHeaders(await readFile(path.join(root, "_headers"), "utf8"));
  } catch {
    console.warn("No _headers file: serving without extra headers.");
  }
  const server = http.createServer(async (req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD" }).end();
      return;
    }
    const urlPath = decodeURIComponent(new URL(req.url, "http://x").pathname);
    let file = path.join(root, urlPath);
    if (!file.startsWith(root + path.sep) && file !== root) {
      res.writeHead(403).end();
      return;
    }
    try {
      if ((await stat(file)).isDirectory()) file = path.join(file, "index.html");
      const body = await readFile(file);
      const headers = { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream", "cache-control": "no-store" };
      for (const [k, v] of headersFor(rules, urlPath)) headers[k] = v;
      res.writeHead(200, headers).end(req.method === "HEAD" ? undefined : body);
    } catch {
      res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
    }
  });
  await new Promise((resolve) => server.listen(port, host, resolve));
  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const opt = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
  const dir = args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--")) ?? "dist";
  const port = Number(opt("--port", "4174"));
  const host = opt("--host", "127.0.0.1");
  await serve(dir, { port, host });
  console.log(`Serving ${dir} on http://${host}:${port}`);
}
