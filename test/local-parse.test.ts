import { describe, expect, it } from "vitest";
import { parseCompletion, visibleSoFar } from "../src/local-llm/parse.ts";

describe("parseCompletion", () => {
  it("reads LFM2 pythonic calls, several in one list, with escapes and literals", () => {
    const raw = `<|tool_call_start|>[website_explain_finding(scanId="S1", findingId='F2'), website_list_deadlines(before="2027-02-28", upcomingOnly=True)]<|tool_call_end|><|im_end|>`;
    expect(parseCompletion(raw)).toEqual({
      content: "",
      calls: [
        { name: "website_explain_finding", arguments: { scanId: "S1", findingId: "F2" } },
        { name: "website_list_deadlines", arguments: { before: "2027-02-28", upcomingOnly: true } },
      ],
    });
    expect(parseCompletion(`<|tool_call_start|>[repo_scanner(request="say \\"hi\\"\\n", n=3, x=None, l=[1, 'a'], d={'k': False})]<|tool_call_end|>`).calls[0]!.arguments).toEqual({ request: 'say "hi"\n', n: 3, x: null, l: [1, "a"], d: { k: false } });
  });

  it("reads JSON calls in both block styles, arguments as an object or a JSON string", () => {
    expect(parseCompletion(`Sure.<tool_call>{"name": "repo_scanner", "arguments": {"request": "acme/shop"}}</tool_call>`)).toEqual({ content: "Sure.", calls: [{ name: "repo_scanner", arguments: { request: "acme/shop" } }] });
    expect(parseCompletion(`<|tool_call_start|>[{"name":"fix_planner","arguments":"{\\"request\\":\\"S1\\"}"}]<|tool_call_end|>`).calls).toEqual([{ name: "fix_planner", arguments: { request: "S1" } }]);
  });

  it("accepts a call cut off before the end token (max tokens reached)", () => {
    expect(parseCompletion(`<|tool_call_start|>[repo_scanner(request="acme/shop")]`).calls).toHaveLength(1);
  });

  it("never runs a call that does not parse: it stays visible as text", () => {
    const raw = `<|tool_call_start|>[repo_scanner(request="acme/shop"</tool>`;
    expect(parseCompletion(raw)).toEqual({ content: raw, calls: [] });
    expect(parseCompletion(`<|tool_call_start|>[__import__('os').system('x')]<|tool_call_end|>`).calls).toEqual([]);
  });

  it("plain answers pass through without special tokens", () => {
    expect(parseCompletion("Two findings in acme/shop.<|im_end|>")).toEqual({ content: "Two findings in acme/shop.", calls: [] });
  });
});

describe("visibleSoFar", () => {
  it("stops streaming text where a tool call starts, even half-written", () => {
    expect(visibleSoFar("Checking.<|tool_call_start|>[repo")).toBe("Checking.");
    expect(visibleSoFar("Checking.<|tool_call")).toBe("Checking.");
    expect(visibleSoFar("Checking.<|tool_c")).toBe("Checking.");
    expect(visibleSoFar("Under <5 days")).toBe("Under ");
    expect(visibleSoFar("Under <5 days> left")).toBe("Under <5 days> left");
    expect(visibleSoFar("All clear<|im_end|>")).toBe("All clear");
  });
});

describe("parseCompletion: reviewer probes", () => {
  it("a call shown as an example in code is text, not a call", () => {
    const raw = 'Calls look like `<tool_call>{"name":"website_scan_repo","arguments":{"repo":"a/b"}}</tool_call>` in my format.\n```\n<|tool_call_start|>[website_scan_repo(repo="a/b")]<|tool_call_end|>\n```';
    expect(parseCompletion(raw)).toEqual({ content: raw, calls: [] });
  });

  it("an unterminated JSON-style block is not run", () => {
    expect(parseCompletion('<tool_call>{"name":"a","arguments":{"x":1}}').calls).toEqual([]);
  });

  it("__proto__ as an argument name is a plain key, not a prototype", () => {
    const { calls } = parseCompletion('<|tool_call_start|>[a(__proto__={"evil": 1}, x=1)]<|tool_call_end|>');
    expect(Object.getPrototypeOf(calls[0]!.arguments)).toBe(Object.prototype);
    expect(Object.keys(calls[0]!.arguments)).toEqual(["__proto__", "x"]);
  });
});
