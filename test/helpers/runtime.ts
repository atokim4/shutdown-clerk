/**
 * The reference runtime, loaded from public/runtime exactly as the browser loads it. It is plain JavaScript
 * without type declarations, so its modules are typed loosely here, in one place.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */

const load = (file: string): Promise<any> => import(new URL(`../../public/runtime/${file}`, import.meta.url).href);

export const actionsJs = await load("actions.js");
export const kernelJs = await load("kernel.js");
export const hoconJs = await load("hocon.js");
export const engineJs = await load("engine.js");
export const traceJs = await load("trace.js");
