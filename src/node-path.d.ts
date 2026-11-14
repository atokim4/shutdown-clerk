// Types for the `node:path` alias (see vite.config.ts and src/scan/lib/path-shim.ts).
declare module "node:path" {
  export { basename, extname, normalize, posix } from "./scan/lib/path-shim.ts";
}
