// Cloudflare Pages serves files up to 25 MiB; onnxruntime's WebAssembly runtime is bigger.
// After `vite build` this splits each large .wasm in dist/assets into <name>.part0 and <name>.part1,
// and removes the original. The model worker fetches both parts and joins them (src/local-llm/worker.ts).
import { readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const LIMIT = 24 * 1024 * 1024;
const dir = process.argv[2] ?? "dist/assets";

for (const name of readdirSync(dir)) {
  const file = join(dir, name);
  if (!name.endsWith(".wasm") || statSync(file).size <= LIMIT) continue;
  const bytes = readFileSync(file);
  const half = Math.ceil(bytes.length / 2);
  if (half > LIMIT) throw new Error(`${name} is too big to split in two parts under the host limit`);
  writeFileSync(`${file}.part0`, bytes.subarray(0, half));
  writeFileSync(`${file}.part1`, bytes.subarray(half));
  unlinkSync(file);
  console.log(`split ${name} (${bytes.length} bytes) into 2 parts`);
}
