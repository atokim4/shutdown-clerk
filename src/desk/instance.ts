import { Desk } from "./desk.ts";

/**
 * The one Desk of this tab. The page (site.ts) and the runtime's action module (site-actions.ts) both import
 * this module by the same URL, so they share its scans and its GitHub consent.
 */
export const desk = new Desk();
