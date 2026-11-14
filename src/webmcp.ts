import type { ActionDefinition } from "./desk/actions.ts";

/**
 * The site actions as WebMCP tools, so an AI agent in the visitor's browser (an extension or the browser's
 * own assistant) can call them without the chat on this page.
 *
 * Follows the WebMCP Draft Community Group Report of 13 November 2026: `document.modelContext.registerTool`
 * with a dictionary of name, title, description, inputSchema, outputSchema, execute and annotations, and an
 * AbortSignal in the options that unregisters the tool. Earlier Chrome previews exposed `navigator.modelContext`
 * with the same registerTool, so that is used when the draft's location is missing.
 *
 * The tools are the same handlers the agent network uses, behind the same checks: arguments are validated
 * against inputSchema before anything runs (the reference runtime's validator, passed in), and scan_repo still
 * shows this page's GitHub consent card before any repository is read. Every tool is read-only.
 */

export interface WebMcpTool {
  name: string;
  title?: string;
  description: string;
  inputSchema?: object;
  outputSchema?: object;
  execute: (input: object, options: { signal: AbortSignal }) => Promise<unknown>;
  annotations?: { readOnlyHint?: boolean; untrustedContentHint?: boolean; consequentialHint?: boolean };
}

export interface ModelContextLike {
  registerTool(tool: WebMcpTool, options?: { signal?: AbortSignal; exposedTo?: string[] }): Promise<void> | void;
}

/** Where the browser exposes WebMCP, or null when it does not. */
export function findModelContext(doc: unknown = globalThis.document, nav: unknown = globalThis.navigator): ModelContextLike | null {
  for (const host of [doc, nav]) {
    const mc = (host as { modelContext?: ModelContextLike } | undefined)?.modelContext;
    if (mc && typeof mc.registerTool === "function") return mc;
  }
  return null;
}

const TITLES: Record<string, string> = {
  scan_repo: "Scan a public GitHub repository for upcoming breaking deadlines",
  list_deadlines: "List known vendor shutdowns and breaking releases",
  explain_finding: "Explain one finding of a scan",
  plan_fixes: "Plan the fixes for a scan, soonest deadline first",
};

/** Builds the WebMCP tool for one site action. Exported for tests. */
export function toWebMcpTool(action: ActionDefinition, validate: (schema: object, value: unknown, path?: string) => void): WebMcpTool {
  return {
    name: `shutdown_clerk.${action.name}`,
    title: TITLES[action.name] ?? action.name,
    description: action.description,
    inputSchema: action.inputSchema,
    outputSchema: action.outputSchema,
    annotations: {
      readOnlyHint: action.effect === "read",
      // Results quote lines from someone else's repository: the calling model should treat them as data.
      untrustedContentHint: action.name === "scan_repo" || action.name === "explain_finding",
      consequentialHint: action.effect === "irreversible",
    },
    async execute(input, options) {
      const signal = options?.signal;
      try {
        validate(action.inputSchema, input ?? {});
      } catch (error) {
        return { ok: false, reason: (error as Error).message };
      }
      signal?.throwIfAborted();
      return action.execute(input as Record<string, unknown>, { signal });
    },
  };
}

/**
 * Registers every action. Returns the tool names that registered and a function that unregisters them all;
 * on a browser without WebMCP it registers nothing.
 */
export async function registerWebMcp(
  actions: ActionDefinition[],
  validate: (schema: object, value: unknown, path?: string) => void,
  modelContext: ModelContextLike | null = findModelContext(),
): Promise<{ registered: string[]; unregister: () => void }> {
  const controller = new AbortController();
  const registered: string[] = [];
  if (!modelContext) return { registered, unregister: () => controller.abort() };
  for (const action of actions) {
    const tool = toWebMcpTool(action, validate);
    try {
      await modelContext.registerTool(tool, { signal: controller.signal });
      registered.push(tool.name);
    } catch (error) {
      console.warn(`WebMCP: ${tool.name} was not registered`, error);
    }
  }
  return { registered, unregister: () => controller.abort() };
}
