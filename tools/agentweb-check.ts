// agentweb-check: test a published agentic website against the Worldwide Agentic Web MVP Profile 0.2.
//
// Usage: node tools/agentweb-check.ts <site, manifest, network or peer-network URL> [--network <name>]
//                                     [--origin <caller origin>] [--json]
//
// Reads only public agent files, with no credentials, and sends an Origin header for a site that is not the
// target, so CORS is tested the way a calling browser meets it. Exit code 1 when a MUST check fails, 2 on a
// usage error. Missing section 3.3 table items (REQUIRED) are printed but do not fail the run.
// Node 22.18+ runs this file directly (type stripping).

import { checkSite, formatReport, nodeReader, type Kernel } from "../src/check/check.ts";
// The reference runtime's own network validator, so this tool and the runtime agree.
import { parseHocon } from "../public/runtime/hocon.js";
import * as kernelJs from "../public/runtime/kernel.js";

const kernel = { ...kernelJs, parseHocon } as unknown as Kernel;

const USAGE = "Usage: node tools/agentweb-check.ts <url> [--network <name>] [--origin <caller origin>] [--json]";
const ANY_SITE = "https://caller.example";

function parseArgs(argv: string[]): { target: string; network?: string; origin: string; json: boolean } {
  const out: { target?: string; network?: string; origin: string; json: boolean } = { origin: ANY_SITE, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--json") out.json = true;
    else if (arg === "--network" || arg === "--origin") {
      const value = argv[++i];
      if (!value) throw new Error(`${arg} needs a value`);
      if (arg === "--network") out.network = value;
      else out.origin = new URL(value).origin;
    } else if (arg.startsWith("-")) throw new Error(`unknown option ${arg}`);
    else if (out.target) throw new Error("give one URL");
    else out.target = arg;
  }
  if (!out.target) throw new Error("a URL is required");
  return { ...out, target: out.target };
}

let args: ReturnType<typeof parseArgs>;
try {
  args = parseArgs(process.argv.slice(2));
} catch (error) {
  console.error(`${(error as Error).message}\n${USAGE}`);
  process.exit(2);
}

const report = await checkSite(args.target, {
  read: nodeReader(args.origin),
  kernel,
  callerOrigin: args.origin,
  ...(args.network ? { network: args.network } : {}),
});
console.log(args.json ? JSON.stringify({ checkedAt: new Date().toISOString(), callerOrigin: args.origin, spec: "MVP Profile 0.2", ...report }, null, 2) : formatReport(report));
process.exit(report.failedMust ? 1 : 0);
