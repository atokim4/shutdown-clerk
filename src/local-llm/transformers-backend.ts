import { AutoModelForCausalLM, AutoTokenizer, InterruptableStoppingCriteria, TextStreamer, env } from "@huggingface/transformers";
import { LOCAL_MODEL, type Backend, type Device, type GenerateResult, type TemplateMessage, type ToolSchema } from "./router.ts";

/**
 * The model behind the local router, on transformers.js. The page runs this inside a Web Worker; the
 * benchmark runs the same class in Node (onnxruntime-node on the CPU). Greedy decoding, so a run repeats.
 */

export interface LoadProgress {
  file: string;
  loaded: number;
  total: number;
}

type Tokenizer = Awaited<ReturnType<typeof AutoTokenizer.from_pretrained>>;
type Model = Awaited<ReturnType<typeof AutoModelForCausalLM.from_pretrained>>;

export class TransformersBackend implements Backend {
  readonly modelId = LOCAL_MODEL.id;

  private constructor(
    private readonly tokenizer: Tokenizer,
    private readonly model: Model,
    readonly device: Device,
  ) {}

  static async load(device: Device, options: { onProgress?: (p: LoadProgress) => void; cacheDir?: string; wasmPaths?: string; wasmBinary?: Uint8Array } = {}): Promise<TransformersBackend> {
    env.allowLocalModels = false;
    if (options.cacheDir) env.cacheDir = options.cacheDir;
    // The page serves onnxruntime's WebAssembly files itself, so no script comes from a CDN (CSP script-src 'self').
    const wasm = env.backends.onnx?.wasm;
    if (options.wasmPaths && wasm) wasm.wasmPaths = options.wasmPaths;
    if (options.wasmBinary && wasm) wasm.wasmBinary = options.wasmBinary;
    const progress_callback = (p: { status?: string; file?: string; loaded?: number; total?: number }) => {
      if (p.status === "progress" && p.file) options.onProgress?.({ file: p.file, loaded: p.loaded ?? 0, total: p.total ?? 0 });
    };
    const tokenizer = await AutoTokenizer.from_pretrained(LOCAL_MODEL.id, { progress_callback });
    const model = await AutoModelForCausalLM.from_pretrained(LOCAL_MODEL.id, {
      dtype: LOCAL_MODEL.dtypes[device].dtype,
      ...(device === "webgpu" ? { device: "webgpu" } : {}),
      progress_callback,
    });
    return new TransformersBackend(tokenizer, model, device);
  }

  async generate(messages: TemplateMessage[], tools: ToolSchema["function"][], options: { maxNewTokens: number; onText?: (full: string) => void; signal?: AbortSignal }): Promise<GenerateResult> {
    const started = performance.now();
    const inputs = this.tokenizer.apply_chat_template(messages, { tools, add_generation_prompt: true, return_dict: true }) as { input_ids: { dims: number[] } };
    const promptTokens = inputs.input_ids.dims[1] ?? 0;
    const stopper = new InterruptableStoppingCriteria();
    const abort = () => stopper.interrupt();
    options.signal?.addEventListener("abort", abort, { once: true });
    let text = "";
    const streamer = new TextStreamer(this.tokenizer, {
      skip_prompt: true,
      skip_special_tokens: false,
      callback_function: (chunk: string) => {
        text += chunk;
        options.onText?.(text);
      },
    });
    try {
      const output = (await this.model.generate({ ...inputs, max_new_tokens: options.maxNewTokens, do_sample: false, streamer, stopping_criteria: stopper } as never)) as { dims: number[]; slice: (...a: unknown[]) => unknown };
      options.signal?.throwIfAborted();
      const outputTokens = (output.dims[1] ?? promptTokens) - promptTokens;
      const full = this.tokenizer.decode(output.slice(null, [promptTokens, null]) as never, { skip_special_tokens: false });
      return { text: full, promptTokens, outputTokens, ms: Math.round(performance.now() - started) };
    } finally {
      options.signal?.removeEventListener("abort", abort);
    }
  }
}
