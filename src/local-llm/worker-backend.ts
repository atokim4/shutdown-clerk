import { LOCAL_MODEL, type Backend, type Device, type GenerateResult, type TemplateMessage, type ToolSchema } from "./router.ts";

/**
 * The page side of the model worker. Nothing downloads until the first answer needs the model, and only after
 * the visitor agrees (`approve`), since the download is a contact with a third-party origin (huggingface.co)
 * and close to a gigabyte.
 */

export interface DownloadPlan {
  device: Device;
  mb: number;
  origin: string;
}

export interface WorkerBackendOptions {
  /** Asks the visitor before the download. Resolve false to stop. */
  approve: (plan: DownloadPlan) => Promise<boolean>;
  onProgress?: (fraction: number) => void;
  onReady?: (device: Device) => void;
}

/** WebGPU when the browser gives an adapter, else WebAssembly on the CPU. */
export async function pickDevice(): Promise<Device> {
  const gpu = (navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } }).gpu;
  try {
    return gpu && (await gpu.requestAdapter()) ? "webgpu" : "wasm";
  } catch {
    return "wasm";
  }
}

export class WorkerBackend implements Backend {
  readonly modelId = LOCAL_MODEL.id;
  private worker: Worker | null = null;
  private ready: Promise<void> | null = null;
  private nextId = 0;
  private readonly pending = new Map<number, { resolve: (r: GenerateResult) => void; reject: (e: Error) => void; onText?: (t: string) => void }>();
  private readonly files = new Map<string, { loaded: number; total: number }>();
  /** Rejects the load in progress, if any: used when the worker dies before it says "ready". */
  private failLoad: ((error: Error) => void) | null = null;

  constructor(private readonly options: WorkerBackendOptions) {}

  private start(): Worker {
    const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module", name: "shutdown-clerk-model" });
    // A worker that crashes (out of memory, a script that fails to load) sends no message: fail everything
    // waiting on it and start a fresh one next time.
    const crashed = (event: Event) => {
      const message = (event as Event & { message?: unknown }).message;
      const reason = typeof message === "string" && message ? message : "the model worker stopped";
      this.reset(new Error(`In-browser model: ${reason}`));
    };
    worker.addEventListener("error", crashed);
    worker.addEventListener("messageerror", crashed);
    worker.addEventListener("message", (event: MessageEvent) => {
      const msg = event.data as { type: string; id?: number; text?: string; result?: GenerateResult; message?: string; aborted?: boolean; file?: string; loaded?: number; total?: number };
      if (msg.type === "progress" && msg.file) {
        this.files.set(msg.file, { loaded: msg.loaded ?? 0, total: msg.total ?? 0 });
        const all = [...this.files.values()];
        const total = all.reduce((n, f) => n + f.total, 0);
        // The small tokenizer files come first: until the weights show up, their sum is not the download.
        if (total > 100e6) this.options.onProgress?.(all.reduce((n, f) => n + f.loaded, 0) / total);
        return;
      }
      if (msg.id === undefined) return;
      const job = this.pending.get(msg.id);
      if (!job) return;
      if (msg.type === "text") job.onText?.(msg.text ?? "");
      else if (msg.type === "done") {
        this.pending.delete(msg.id);
        job.resolve(msg.result!);
      } else if (msg.type === "error") {
        this.pending.delete(msg.id);
        job.reject(msg.aborted ? new DOMException("Stopped", "AbortError") : new Error(`In-browser model: ${msg.message}`));
      }
    });
    return worker;
  }

  private reset(error: Error): void {
    this.worker?.terminate();
    this.worker = null;
    this.ready = null;
    this.files.clear();
    this.failLoad?.(error);
    this.failLoad = null;
    for (const job of this.pending.values()) job.reject(error);
    this.pending.clear();
  }

  /** Loads the model once, after the visitor agrees. A refusal or failure can be retried on the next message. */
  private load(): Promise<void> {
    this.ready ??= (async () => {
      const device = await pickDevice();
      const plan = { device, mb: LOCAL_MODEL.dtypes[device].mb, origin: "https://huggingface.co" };
      if (!(await this.options.approve(plan))) throw new Error("The in-browser model was not downloaded. Use the scan form above, or add your own AI provider key in AI model settings.");
      this.worker ??= this.start();
      const worker = this.worker;
      this.files.clear();
      await new Promise<void>((resolve, reject) => {
        this.failLoad = reject;
        const onMessage = (event: MessageEvent) => {
          const msg = event.data as { type: string; id?: number; message?: string };
          if (msg.id !== undefined) return;
          if (msg.type === "ready") resolve();
          else if (msg.type === "error") reject(new Error(`The in-browser model could not load: ${msg.message}`));
          else return;
          this.failLoad = null;
          worker.removeEventListener("message", onMessage);
        };
        worker.addEventListener("message", onMessage);
        worker.postMessage({ type: "load", device });
      });
      this.options.onReady?.(device);
    })().catch((error: unknown) => {
      this.ready = null;
      throw error;
    });
    return this.ready;
  }

  async generate(messages: TemplateMessage[], tools: ToolSchema["function"][], options: { maxNewTokens: number; onText?: (full: string) => void; signal?: AbortSignal }): Promise<GenerateResult> {
    await this.load();
    options.signal?.throwIfAborted();
    const id = ++this.nextId;
    const worker = this.worker!;
    const done = new Promise<GenerateResult>((resolve, reject) => this.pending.set(id, { resolve, reject, onText: options.onText }));
    // Stop answers at once; the worker is told too, and drops the rest of the generation.
    const abort = () => {
      worker.postMessage({ type: "abort", id });
      const job = this.pending.get(id);
      this.pending.delete(id);
      job?.reject(new DOMException("Stopped", "AbortError"));
    };
    options.signal?.addEventListener("abort", abort, { once: true });
    worker.postMessage({ type: "generate", id, messages, tools, maxNewTokens: options.maxNewTokens });
    try {
      return await done;
    } finally {
      options.signal?.removeEventListener("abort", abort);
    }
  }
}
