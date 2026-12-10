import type { Request, Response } from "express";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { requireToolScopes, toolScopes, ToolScopeDeclarationError, type ToolScopes } from "../authentication/tool-scopes.js";

/** The request handler exported by xmcp's Express adapter build. */
export type McpHandler = (request: Request, response: Response) => Promise<void>;

// Both src/host (tsx) and dist/host (compiled) sit two levels below the root.
const defaultAdapterPath = fileURLToPath(new URL("../../.xmcp/adapter/index.js", import.meta.url));

/**
 * Read the build's tool scope manifest and check it against the tool files
 * xmcp registered, both from the `.xmcp` directory that holds the adapter.
 * `import-map.js` is xmcp's generated list of tool modules; requiring it
 * evaluates only the list, not the lazily imported tool sources.
 */
export function loadToolScopes(buildDirectory: string): ToolScopes {
    const load = createRequire(import.meta.url);
    const importMap: unknown = load(join(buildDirectory, "import-map.js"));
    const tools = importMap && typeof importMap === "object" && "tools" in importMap ? importMap.tools : undefined;

    if (!tools || typeof tools !== "object") {
        throw new ToolScopeDeclarationError("The xmcp import map does not list tools.");
    }

    let manifest: unknown;

    try {
        manifest = JSON.parse(readFileSync(join(buildDirectory, "tool-scopes.json"), "utf8"));
    } catch {
        throw new ToolScopeDeclarationError("The tool scope manifest is missing or unreadable; run npm run build:tools.");
    }

    return toolScopes(manifest, Object.keys(tools));
}

/**
 * Load the xmcp-built adapter (`npm run build:tools`) behind the per-tool
 * scope gate. The bundle is CommonJS and carries its own copy of xmcp, the
 * MCP SDK, and every tool module. A missing or stale scope manifest fails
 * here, at startup, rather than serving a tool without its scope check.
 */
export function loadXmcpHandler(path: string = defaultAdapterPath): McpHandler {
    const adapter: unknown = createRequire(import.meta.url)(path);

    if (
        !adapter
        || typeof adapter !== "object"
        || !("xmcpHandler" in adapter)
        || typeof adapter.xmcpHandler !== "function"
    ) {
        throw new Error("The xmcp adapter build does not export xmcpHandler.");
    }

    // .xmcp/adapter/index.js -> .xmcp
    const scopes = loadToolScopes(dirname(dirname(path)));

    // Shape checked above; the adapter's declaration file states this signature.
    return requireToolScopes(adapter.xmcpHandler as McpHandler, scopes);
}
