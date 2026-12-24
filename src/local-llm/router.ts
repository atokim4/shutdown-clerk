import { parseCompletion, visibleSoFar } from "./parse.ts";

/**
 * The `browser://local` router: the runtime's LlmClient hands it OpenAI-style chat requests, and it answers
 * them with a small model that runs in this browser (transformers.js on WebGPU, or WebAssembly on the CPU).
 * No key, no provider, nothing leaves the page except the one-time model download from Hugging Face.
 *
 * The model itself sits behind a Backend (a Web Worker on the page, onnxruntime-node in the benchmark), so
 * this file is the same code in both and the benchmark measures what the page runs.
 */

export const LOCAL_ROUTER_URL = "browser://local";

/** LFM2.5 1.2B Instruct: tool calling in its chat template, 32k context, under 1 GB at 4 bits. */
export const LOCAL_MODEL = {
  id: "LiquidAI/LFM2.5-1.2B-Instruct-ONNX",
  label: "LFM2.5 1.2B Instruct",
  /** Download size by device, in MB, from the model repository's file list (2026-11-14). */
  dtypes: { webgpu: { dtype: "q4f16", mb: 760 }, wasm: { dtype: "q4", mb: 850 } },
  license: "LFM Open License v1.0",
  licenseUrl: "https://huggingface.co/LiquidAI/LFM2.5-1.2B-Instruct-ONNX/blob/main/LICENSE",
} as const;

export type Device = keyof typeof LOCAL_MODEL.dtypes;

export interface ChatMessage {
  role: string;
  content?: string | null;
  name?: string;
  tool_call_id?: string;
  tool_calls?: { id?: string; type?: string; function: { name: string; arguments: string } }[];
}

export interface ToolSchema {
  type: string;
  function: { name: string; description?: string; parameters?: unknown };
}

/** What the chat template gets: plain role/content messages; tool calls are written the way the model writes them. */
export interface TemplateMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
}

export interface GenerateResult {
  text: string;
  promptTokens: number;
  outputTokens: number;
  ms: number;
}

export interface Backend {
  readonly modelId: string;
  generate(
    messages: TemplateMessage[],
    tools: ToolSchema["function"][],
    options: { maxNewTokens: number; onText?: (fullTextSoFar: string) => void; signal?: AbortSignal },
  ): Promise<GenerateResult>;
}

export interface RouterResult {
  content: string;
  toolCalls: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  finishReason: "stop" | "tool_calls";
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  model: string;
}

/** A Python literal for one argument value, as LFM2 writes them in its tool-call lists. */
function pyLiteral(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(pyLiteral).join(", ")}]`;
  return `{${Object.entries(value as Record<string, unknown>).map(([k, v]) => `${JSON.stringify(k)}: ${pyLiteral(v)}`).join(", ")}}`;
}

function callText(calls: NonNullable<ChatMessage["tool_calls"]>): string {
  const items = calls.map((c) => {
    let parsed: unknown = {};
    try {
      parsed = c.function.arguments ? JSON.parse(c.function.arguments) : {};
    } catch {
      parsed = { request: c.function.arguments };
    }
    // The runtime wraps non-object arguments the same way (runner.js); keys that are not names are dropped
    // from the history line rather than written in a form the model cannot read back.
    const args = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : { request: c.function.arguments };
    const pairs = Object.entries(args).filter(([k]) => /^[A-Za-z_]\w*$/.test(k));
    return `${c.function.name}(${pairs.map(([k, v]) => `${k}=${pyLiteral(v)}`).join(", ")})`;
  });
  return `<|tool_call_start|>[${items.join(", ")}]<|tool_call_end|>`;
}

/** OpenAI-style messages to the template's plain messages. Exported for tests. */
export function toTemplateMessages(messages: ChatMessage[]): TemplateMessage[] {
  return messages.map((m): TemplateMessage => {
    const content = typeof m.content === "string" ? m.content : m.content == null ? "" : JSON.stringify(m.content);
    if (m.role === "assistant" && m.tool_calls?.length) return { role: "assistant", content: `${content}${callText(m.tool_calls)}` };
    if (m.role === "system" || m.role === "user" || m.role === "assistant" || m.role === "tool") return { role: m.role, content };
    return { role: "user", content };
  });
}

/**
 * The site's own text for the actions that just ran, when every one of them brought one: `answer`, or `reason`
 * when a scan read nothing. A 1.2B model picks the right action but garbles file lines and dates when it retells the
 * result (measured 2026-12-24), so this router passes the site's text on instead of asking the model to retell it.
 * Anything else (a partner's or another agent's reply, an action without a text) still goes to the model.
 */
export function readyAnswer(messages: ChatMessage[]): string | null {
  const results = messages.slice(messages.findLastIndex((m) => m.role !== "tool") + 1);
  const texts = results.map((m) => {
    try {
      const { result } = JSON.parse(m.content ?? "") as { result?: { ok?: boolean; answer?: string; reason?: string } };
      // A refused scan's reason is written for the visitor; the other actions' reasons tell the agent what to do.
      if (result?.ok === false) return m.name === "website_scan_repo" ? result.reason : undefined;
      return m.name?.startsWith("website_") ? result?.answer : undefined;
    } catch {
      return undefined; // plain text: not one of this site's actions
    }
  });
  return texts.length && texts.every((t) => typeof t === "string" && t) ? texts.join("\n\n") : null;
}

export class LocalRouter {
  private calls = 0;

  constructor(
    private readonly backend: Backend,
    private readonly options: { maxNewTokens?: number } = {},
  ) {}

  /** The interface the runtime's LlmClient calls for a registered browser router. */
  async chat({ messages, tools, onContentDelta, signal }: { model?: string; messages: ChatMessage[]; tools?: ToolSchema[]; onContentDelta?: (text: string) => void; signal?: AbortSignal }): Promise<RouterResult> {
    const ready = readyAnswer(messages);
    if (ready) {
      onContentDelta?.(ready);
      return { content: ready, toolCalls: [], finishReason: "stop", usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }, model: this.backend.modelId };
    }
    let streamedText = "";
    const result = await this.backend.generate(toTemplateMessages(messages), (tools ?? []).map((t) => t.function), {
      maxNewTokens: this.options.maxNewTokens ?? 768,
      signal,
      onText: (full) => {
        const visible = visibleSoFar(full);
        if (visible.length > streamedText.length && visible.startsWith(streamedText)) {
          onContentDelta?.(visible.slice(streamedText.length));
          streamedText = visible;
        }
      },
    });
    const parsed = parseCompletion(result.text);
    // Flush what the stream held back (an unfinished tag that turned out to be text).
    const shown = streamedText.trim();
    if (!parsed.calls.length && parsed.content.startsWith(shown) && parsed.content.length > shown.length) {
      onContentDelta?.(parsed.content.slice(shown.length));
    }
    const known = new Set((tools ?? []).map((t) => t.function.name));
    // A call to a tool the agent does not have goes back as text the runtime shows, never as a call.
    const calls = parsed.calls.filter((c) => known.has(c.name));
    const unknown = parsed.calls.filter((c) => !known.has(c.name)).map((c) => c.name);
    const note = unknown.length ? `(The in-browser model tried to call ${unknown.join(", ")}, which this agent does not have.)` : "";
    const content = `${parsed.content}${parsed.content && note ? "\n" : ""}${note}`;
    return {
      content,
      toolCalls: calls.map((c) => ({ id: `local_${++this.calls}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.arguments) } })),
      finishReason: calls.length ? "tool_calls" : "stop",
      usage: { prompt_tokens: result.promptTokens, completion_tokens: result.outputTokens, total_tokens: result.promptTokens + result.outputTokens },
      model: this.backend.modelId,
    };
  }
}
