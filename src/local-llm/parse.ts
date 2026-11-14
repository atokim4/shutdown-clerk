/**
 * Turns a small model's raw completion into the runtime's {content, toolCalls} shape.
 *
 * LFM2 models write tool calls as a Python-style list between special tokens:
 *   <|tool_call_start|>[repo_scanner(request="acme/shop, before 2027-02-28")]<|tool_call_end|>
 * and some fine-tunes (and Qwen/Hermes-style templates) write JSON instead:
 *   <tool_call>{"name": "repo_scanner", "arguments": {"request": "..."}}</tool_call>
 * Both are read here. Anything that does not parse stays as text, so a broken call is never run.
 */

export interface ParsedCall {
  name: string;
  arguments: Record<string, unknown>;
}

export interface ParsedCompletion {
  content: string;
  calls: ParsedCall[];
}

// LFM2's block may be cut off by the token limit, so its end marker is optional; the JSON style needs its end tag.
const BLOCKS = [
  /<\|tool_call_start\|>([\s\S]*?)(?:<\|tool_call_end\|>|$)/g,
  /<tool_call>([\s\S]*?)<\/tool_call>/g,
];
/** Markdown code (fenced or inline): a call written there is an example in the text, never run. */
const CODE = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g;
const SPECIAL = /<\|(?:im_end|im_start|endoftext|end_of_text|eot_id)\|>/g;

/** A tiny reader for Python literals: strings, numbers, True/False/None, lists and dicts. */
class Py {
  private i = 0;
  constructor(private readonly s: string) {}

  private ws(): void {
    while (this.i < this.s.length && /\s/.test(this.s[this.i]!)) this.i++;
  }

  private peek(): string {
    this.ws();
    return this.s[this.i] ?? "";
  }

  private expect(ch: string): void {
    if (this.peek() !== ch) throw new SyntaxError(`expected ${ch} at ${this.i}`);
    this.i++;
  }

  done(): boolean {
    return this.peek() === "";
  }

  ident(): string {
    this.ws();
    const m = /^[A-Za-z_][\w.-]*/.exec(this.s.slice(this.i));
    if (!m) throw new SyntaxError(`expected a name at ${this.i}`);
    this.i += m[0].length;
    return m[0];
  }

  value(): unknown {
    const c = this.peek();
    if (c === '"' || c === "'") return this.str();
    if (c === "[") return this.seq("[", "]");
    if (c === "(") return this.seq("(", ")");
    if (c === "{") return this.dict();
    const m = /^(?:-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?|True|False|None|true|false|null)/.exec(this.s.slice(this.i));
    if (!m) throw new SyntaxError(`unexpected ${c || "end"} at ${this.i}`);
    this.i += m[0].length;
    const word = m[0];
    if (word === "True" || word === "true") return true;
    if (word === "False" || word === "false") return false;
    if (word === "None" || word === "null") return null;
    return Number(word);
  }

  private str(): string {
    const quote = this.s[this.i++]!;
    let out = "";
    while (this.i < this.s.length) {
      const ch = this.s[this.i++]!;
      if (ch === quote) return out;
      if (ch !== "\\") {
        out += ch;
        continue;
      }
      const esc = this.s[this.i++] ?? "";
      const map: Record<string, string> = { n: "\n", t: "\t", r: "\r", "\\": "\\", "'": "'", '"': '"' };
      if (esc === "u" && /^[0-9a-fA-F]{4}/.test(this.s.slice(this.i))) {
        out += String.fromCharCode(parseInt(this.s.slice(this.i, this.i + 4), 16));
        this.i += 4;
      } else out += map[esc] ?? esc;
    }
    throw new SyntaxError("unterminated string");
  }

  private seq(open: string, close: string): unknown[] {
    this.expect(open);
    const out: unknown[] = [];
    while (this.peek() !== close) {
      out.push(this.value());
      if (this.peek() === ",") this.i++;
      else break;
    }
    this.expect(close);
    return out;
  }

  private dict(): Record<string, unknown> {
    this.expect("{");
    const out: Record<string, unknown> = {};
    while (this.peek() !== "}") {
      const key = this.value();
      this.expect(":");
      Object.defineProperty(out, String(key), { value: this.value(), enumerable: true, configurable: true, writable: true });
      if (this.peek() === ",") this.i++;
      else break;
    }
    this.expect("}");
    return out;
  }

  /** name(key=value, ...) */
  call(): ParsedCall {
    const name = this.ident();
    this.expect("(");
    const args: Record<string, unknown> = {};
    while (this.peek() !== ")") {
      const key = this.ident();
      this.expect("=");
      Object.defineProperty(args, key, { value: this.value(), enumerable: true, configurable: true, writable: true });
      if (this.peek() === ",") this.i++;
      else break;
    }
    this.expect(")");
    return { name, arguments: args };
  }

  /** [call, call] or a single call. */
  calls(): ParsedCall[] {
    const out: ParsedCall[] = [];
    const listed = this.peek() === "[";
    if (listed) this.i++;
    while (this.peek() && this.peek() !== "]") {
      out.push(this.call());
      if (this.peek() === ",") this.i++;
      else break;
    }
    if (listed) this.expect("]");
    if (!this.done()) throw new SyntaxError("text after the calls");
    return out;
  }
}

function jsonCalls(text: string): ParsedCall[] | null {
  try {
    const value: unknown = JSON.parse(text);
    const list = Array.isArray(value) ? value : [value];
    const calls = list.map((v) => {
      const o = v as { name?: unknown; arguments?: unknown; parameters?: unknown };
      const args = typeof o.arguments === "string" ? JSON.parse(o.arguments) : (o.arguments ?? o.parameters ?? {});
      if (typeof o.name !== "string" || typeof args !== "object" || args === null || Array.isArray(args)) throw new Error("not a call");
      return { name: o.name, arguments: args as Record<string, unknown> };
    });
    return calls;
  } catch {
    return null;
  }
}

/** Reads every tool-call block; a block that does not parse is left in the text. */
export function parseCompletion(raw: string): ParsedCompletion {
  const calls: ParsedCall[] = [];
  // Hide code spans while looking for calls, then put them back as text.
  const code: string[] = [];
  let text = raw.replace(SPECIAL, "").replace(CODE, (m) => `\u0000${code.push(m) - 1}\u0000`);
  for (const re of BLOCKS) {
    text = text.replace(re, (whole, body: string) => {
      const inner = body.trim();
      const parsed = jsonCalls(inner) ?? (() => {
        try {
          return new Py(inner).calls();
        } catch {
          return null;
        }
      })();
      if (!parsed || !parsed.length) return whole;
      calls.push(...parsed);
      return "";
    });
  }
  text = text.replace(/\u0000(\d+)\u0000/g, (_, i: string) => code[Number(i)]!);
  return { content: text.trim(), calls };
}

/**
 * Text that is safe to stream while the model is still writing: stops before a tool-call block, and holds
 * back a trailing tag that is not finished yet ("<|tool_c" may become a call). The router flushes the rest
 * when the completion ends.
 */
export function visibleSoFar(raw: string): string {
  const cut = raw.search(/<\|tool_call_start\|>|<tool_call>/);
  let text = cut >= 0 ? raw.slice(0, cut) : raw;
  const open = text.lastIndexOf("<");
  if (open >= 0 && !text.includes(">", open)) text = text.slice(0, open);
  return text.replace(SPECIAL, "");
}
