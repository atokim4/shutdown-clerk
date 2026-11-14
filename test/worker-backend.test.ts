import { afterEach, describe, expect, it } from "vitest";
import { WorkerBackend } from "../src/local-llm/worker-backend.ts";

/** A Worker stand-in: answers "load" with "ready", and on "generate" does what the test asks. */
class FakeWorker extends EventTarget {
  static last: FakeWorker | null = null;
  static onGenerate: (w: FakeWorker, msg: any) => void = () => {};
  terminated = false;
  constructor() {
    super();
    FakeWorker.last = this;
  }
  postMessage(msg: any) {
    queueMicrotask(() => {
      if (msg.type === "load") this.dispatchEvent(new MessageEvent("message", { data: { type: "ready" } }));
      if (msg.type === "generate") FakeWorker.onGenerate(this, msg);
    });
  }
  terminate() {
    this.terminated = true;
  }
}

const saved = (globalThis as any).Worker;
afterEach(() => ((globalThis as any).Worker = saved));

function backend() {
  (globalThis as any).Worker = FakeWorker;
  (globalThis as any).navigator ??= {};
  return new WorkerBackend({ approve: async () => true });
}

describe("WorkerBackend", () => {
  it("a crashed worker fails the waiting answer, and the next one starts a fresh worker", async () => {
    FakeWorker.onGenerate = (w) => w.dispatchEvent(new Event("error"));
    const b = backend();
    await expect(b.generate([], [], { maxNewTokens: 8 })).rejects.toThrow(/model worker stopped/);
    const first = FakeWorker.last!;
    expect(first.terminated).toBe(true);
    FakeWorker.onGenerate = (w, msg) => w.dispatchEvent(new MessageEvent("message", { data: { type: "done", id: msg.id, result: { text: "ok", promptTokens: 1, outputTokens: 1, ms: 1 } } }));
    await expect(b.generate([], [], { maxNewTokens: 8 })).resolves.toMatchObject({ text: "ok" });
    expect(FakeWorker.last).not.toBe(first);
  });

  it("Stop rejects at once even if the worker never answers", async () => {
    FakeWorker.onGenerate = () => {};
    const b = backend();
    const ac = new AbortController();
    const answer = b.generate([], [], { maxNewTokens: 8, signal: ac.signal });
    await new Promise((r) => setTimeout(r, 10));
    ac.abort();
    await expect(answer).rejects.toThrow("Stopped");
  });

  it("declining the download loads nothing and can be asked again", async () => {
    (globalThis as any).Worker = FakeWorker;
    FakeWorker.last = null;
    let asked = 0;
    const b = new WorkerBackend({ approve: async () => (asked++, false) });
    await expect(b.generate([], [], { maxNewTokens: 8 })).rejects.toThrow(/not downloaded/);
    await expect(b.generate([], [], { maxNewTokens: 8 })).rejects.toThrow(/not downloaded/);
    expect(asked).toBe(2);
    expect(FakeWorker.last).toBeNull();
  });
});
