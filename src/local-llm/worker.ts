/// <reference lib="webworker" />
// onnxruntime's WebAssembly runtime, emitted by Vite into this site's assets: no script from a CDN.
import ortMjs from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url";
import ortWasm from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url";
import { TransformersBackend } from "./transformers-backend.ts";
import type { Device, TemplateMessage, ToolSchema } from "./router.ts";

/**
 * The in-browser model, off the page's main thread. Messages in:
 *   {type: "load", device}                        load (or reuse) the model
 *   {type: "generate", id, messages, tools, maxNewTokens}
 *   {type: "abort", id}
 * Messages out: progress, ready, text (the whole completion so far), done, error.
 */

type In =
  | { type: "load"; device: Device }
  | { type: "generate"; id: number; messages: TemplateMessage[]; tools: ToolSchema["function"][]; maxNewTokens: number }
  | { type: "abort"; id: number };

const scope = self as unknown as DedicatedWorkerGlobalScope;
let backend: Promise<TransformersBackend> | null = null;
const running = new Map<number, AbortController>();
let queue: Promise<void> = Promise.resolve();

scope.addEventListener("message", async (event: MessageEvent<In>) => {
  const msg = event.data;
  if (msg.type === "abort") {
    running.get(msg.id)?.abort();
    return;
  }
  if (msg.type === "load") {
    backend ??= TransformersBackend.load(msg.device, {
      wasmPaths: { mjs: new URL(ortMjs, self.location.href).href, wasm: new URL(ortWasm, self.location.href).href } as never,
      onProgress: (p) => scope.postMessage({ type: "progress", ...p }),
    });
    try {
      await backend;
      scope.postMessage({ type: "ready" });
    } catch (error) {
      backend = null;
      scope.postMessage({ type: "error", message: (error as Error).message || String(error) });
    }
    return;
  }
  const controller = new AbortController();
  running.set(msg.id, controller);
  // One model, one generation at a time: later requests wait their turn.
  const turn = queue;
  let release = () => {};
  queue = new Promise<void>((r) => (release = r));
  await turn;
  try {
    if (!backend) throw new Error("The model is not loaded.");
    const result = await (await backend).generate(msg.messages, msg.tools, {
      maxNewTokens: msg.maxNewTokens,
      signal: controller.signal,
      onText: (text) => scope.postMessage({ type: "text", id: msg.id, text }),
    });
    scope.postMessage({ type: "done", id: msg.id, result });
  } catch (error) {
    scope.postMessage({ type: "error", id: msg.id, message: (error as Error).message || String(error), aborted: controller.signal.aborted });
  } finally {
    running.delete(msg.id);
    release();
  }
});
