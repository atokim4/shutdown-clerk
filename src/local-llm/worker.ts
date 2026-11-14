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

/**
 * The production build stores the runtime as two files (<url>.part0, <url>.part1), because Cloudflare Pages
 * serves files up to 25 MiB (tools/split-wasm.mjs). Joins them and checks the WebAssembly magic bytes.
 */
async function loadSplitWasm(url: string): Promise<Uint8Array> {
  const parts = await Promise.all(
    [0, 1].map(async (i) => {
      const response = await fetch(`${url}.part${i}`);
      if (!response.ok) throw new Error(`Could not load the model runtime (part ${i}: HTTP ${response.status}).`);
      return new Uint8Array(await response.arrayBuffer());
    }),
  );
  const [head, tail] = parts as [Uint8Array, Uint8Array];
  const joined = new Uint8Array(head.length + tail.length);
  joined.set(head, 0);
  joined.set(tail, head.length);
  if (joined[0] !== 0 || joined[1] !== 0x61 || joined[2] !== 0x73 || joined[3] !== 0x6d) {
    throw new Error("The model runtime download is not WebAssembly.");
  }
  return joined;
}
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
    const wasmUrl = new URL(ortWasm, self.location.href).href;
    backend ??= (import.meta.env.PROD ? loadSplitWasm(wasmUrl) : Promise.resolve(undefined)).then((wasmBinary) =>
      TransformersBackend.load(msg.device, {
        wasmPaths: { mjs: new URL(ortMjs, self.location.href).href, wasm: wasmUrl } as never,
        wasmBinary,
        onProgress: (p) => scope.postMessage({ type: "progress", ...p }),
      }),
    );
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
