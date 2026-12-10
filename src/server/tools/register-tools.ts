import type { LookupDisplayName } from "../../identity/users.js";
import type { ToolRegistrar } from "./tool-registrar.js";
import { registerWhoami } from "./identity/whoami.js";
import { registerServerStatus } from "./system/server-status.js";

/** Capabilities that tool handlers need beyond the authenticated request context. */
export interface ToolDependencies {
    readonly lookupDisplayName: LookupDisplayName;
}

export function registerTools(tools: ToolRegistrar, version: string, dependencies: ToolDependencies): void {
    registerServerStatus(tools, version);
    registerWhoami(tools, dependencies.lookupDisplayName);
}
