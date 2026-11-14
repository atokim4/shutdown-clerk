import { readFileSync } from "node:fs";

/**
 * A stand-in for the network a visitor's browser would see: this site's published files, GitHub, an
 * OpenAI-compatible router and, optionally, a partner agent site. Every request is recorded, so tests can
 * prove what was (and was not) contacted and which headers went where.
 */

export const SITE = "http://desk.test";
export const ROUTER = "http://llm.test/v1";
export const SHA = "c0ffee".padEnd(40, "0");

const PUBLIC = new URL("../../public/", import.meta.url);

export interface Recorded {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

export interface ChatRequest {
  model: string;
  messages: { role: string; content?: string | null; name?: string; tool_calls?: unknown[]; tool_call_id?: string }[];
  tools?: { type: string; function: { name: string; description?: string; parameters?: unknown } }[];
}

/** What the scripted router answers: a tool call, several parallel ones, or text. */
export type RouterReply = { tool: string; args?: Record<string, unknown> } | { tools: { tool: string; args?: Record<string, unknown> }[] } | { text: string };
export type RouterScript = (request: ChatRequest, callIndex: number) => RouterReply;

export interface FakeWebOptions {
  /** Repository files by path, served for owner/repo at SHA. */
  repo?: Record<string, string>;
  /** Changes to the published manifest (applied to a copy). */
  manifest?: (m: Record<string, any>) => void;
  /** Changes to the published network (applied to a copy). */
  network?: (n: Record<string, any>) => void;
  router?: RouterScript;
  /** Partner agent sites by origin: their files by path. A missing origin fails like a CORS error. */
  peers?: Record<string, Record<string, unknown>>;
  /** Make the GitHub API answer 403 with an exhausted limit. */
  rateLimited?: boolean;
}

export function sse(reply: RouterReply): string {
  const chunks: unknown[] = [];
  if ("text" in reply) {
    chunks.push({ model: "scripted-1", choices: [{ index: 0, delta: { content: reply.text } }] });
    chunks.push({ model: "scripted-1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
  } else {
    const calls = "tools" in reply ? reply.tools : [reply];
    chunks.push({
      model: "scripted-1",
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: calls.map((c, i) => ({ index: i, id: `call_${i}_${c.tool}`, type: "function", function: { name: c.tool, arguments: JSON.stringify(c.args ?? {}) } })),
          },
        },
      ],
    });
    chunks.push({ model: "scripted-1", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
  }
  return chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
}

const json = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...headers } });

export class FakeWeb {
  readonly requests: Recorded[] = [];
  readonly chats: ChatRequest[] = [];
  readonly manifest: Record<string, any>;
  readonly network: Record<string, any>;

  constructor(private readonly options: FakeWebOptions = {}) {
    this.manifest = JSON.parse(readFileSync(new URL("agent-manifest.json", PUBLIC), "utf8"));
    this.network = JSON.parse(readFileSync(new URL("shutdown_clerk.network.json", PUBLIC), "utf8"));
    options.manifest?.(this.manifest);
    options.network?.(this.network);
  }

  /** Requests whose URL starts with `prefix`. */
  to(prefix: string): Recorded[] {
    return this.requests.filter((r) => r.url.startsWith(prefix));
  }

  readonly fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => (headers[k] = v));
    const body = typeof init.body === "string" ? init.body : "";
    this.requests.push({ url, method: init.method ?? "GET", headers, body });
    const u = new URL(url);

    if (u.origin === SITE) return this.site(u.pathname);
    if (url.startsWith(`${ROUTER}/chat/completions`)) {
      const request = JSON.parse(body) as ChatRequest;
      this.chats.push(request);
      if (!this.options.router) return json({ error: "no router script" }, 500);
      return new Response(sse(this.options.router(request, this.chats.length - 1)), { headers: { "content-type": "text/event-stream" } });
    }
    if (u.origin === "https://api.github.com") return this.githubApi(u);
    if (u.origin === "https://raw.githubusercontent.com") {
      const path = decodeURIComponent(u.pathname.split("/").slice(4).join("/"));
      const text = this.options.repo?.[path];
      return text === undefined ? new Response("404", { status: 404 }) : new Response(text);
    }
    const peer = this.options.peers?.[u.origin];
    if (peer) {
      const file = peer[u.pathname];
      return file === undefined ? new Response("not found", { status: 404 }) : json(file, 200, { "access-control-allow-origin": "*" });
    }
    // A browser reports a blocked cross-origin read (or an unknown host) as a TypeError.
    throw new TypeError("Failed to fetch");
  };

  private site(path: string): Response {
    if (path === "/agent-manifest.json") return json(this.manifest);
    if (path === "/shutdown_clerk.network.json") return json(this.network);
    try {
      return new Response(readFileSync(new URL(`.${path}`, PUBLIC)));
    } catch {
      return new Response("not found", { status: 404 });
    }
  }

  private githubApi(u: URL): Response {
    const limit = { "x-ratelimit-limit": "60", "x-ratelimit-remaining": this.options.rateLimited ? "0" : "57", "x-ratelimit-reset": "1794650000" };
    if (this.options.rateLimited) return json({ message: "API rate limit exceeded" }, 403, limit);
    const m = /^\/repos\/([^/]+)\/([^/]+)\/(commits|git\/trees)\/(.+)$/.exec(u.pathname);
    if (!m || m[1] !== "acme" || m[2] !== "shop") return json({ message: "Not Found" }, 404, limit);
    if (m[3] === "commits") return new Response(SHA, { headers: limit });
    const tree = Object.entries(this.options.repo ?? {}).map(([path, text]) => ({ path, type: "blob", size: text.length }));
    return json({ sha: SHA, tree, truncated: false }, 200, limit);
  }
}

/** A repo with known hits: GPT-4o (Jan 14), Prisma Accelerate (Dec 1) and a node:26 image with corepack. */
export const SAMPLE_REPO: Record<string, string> = {
  "package.json": JSON.stringify({ name: "shop", dependencies: { openai: "^5.0.0", "@prisma/client": "^6.2.0", "@prisma/extension-accelerate": "^1.2.0" } }, null, 2),
  "src/ai.ts": 'import OpenAI from "openai";\nconst client = new OpenAI();\nexport async function reply(text: string) {\n  return client.chat.completions.create({ model: "gpt-4o", messages: [{ role: "user", content: text }] });\n}\n',
  "src/db.ts": 'import { PrismaClient } from "@prisma/client";\nimport { withAccelerate } from "@prisma/extension-accelerate";\nexport const db = new PrismaClient().$extends(withAccelerate());\n',
  Dockerfile: "FROM node:26-alpine\nWORKDIR /app\nCOPY . .\nRUN corepack enable && pnpm install --frozen-lockfile\nCMD [\"node\", \"server.js\"]\n",
};
