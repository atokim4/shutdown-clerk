// The action module the runtime loads through agent-manifest.json "actions.module". Only the names in
// "actions.agentTools" become model tools, called website_<name>. The build writes it as /site-actions.js.
import { registerDeskActions, type ActionRegistrar } from "./desk/actions.ts";
import { desk } from "./desk/instance.ts";

export function registerActions(actions: ActionRegistrar): void {
  registerDeskActions(actions, desk);
}
