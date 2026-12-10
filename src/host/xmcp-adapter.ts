import type { Request, Response } from "express";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

/** The request handler exported by xmcp's Express adapter build. */
export type McpHandler = (request: Request, response: Response) => Promise<void>;

// Both src/host (tsx) and dist/host (compiled) sit two levels below the root.
const defaultAdapterPath = fileURLToPath(new URL("../../.xmcp/adapter/index.js", import.meta.url));

/**
 * Load the xmcp-built adapter (`npm run build:tools`). The bundle is CommonJS
 * and carries its own copy of xmcp, the MCP SDK, and every tool module.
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

    // Shape checked above; the adapter's declaration file states this signature.
    return adapter.xmcpHandler as McpHandler;
}
