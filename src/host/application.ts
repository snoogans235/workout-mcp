import { createMcpExpressApp } from "@modelcontextprotocol/express";
import type { ErrorRequestHandler, Express } from "express";
import type { ServerResponse } from "node:http";
import type { DiagnosticLogger } from "../diagnostics/logger.js";
import { isDevelopment } from "../environment.js";
import type { McpHandler } from "./xmcp-adapter.js";

export const mcpEndpoint = "/mcp";

/**
 * Authentication seam (WOR-25). In adapter mode xmcp does not apply
 * src/middleware.ts, so the host mounts authentication: public routes such as
 * protected-resource metadata, and middleware on `endpoint` that runs after
 * Host/Origin validation and body parsing but before the xmcp handler.
 */
export type MountAuthentication = (app: Express, endpoint: string) => void;

export interface ApplicationOptions {
    readonly logger: DiagnosticLogger;
    readonly mcpHandler: McpHandler;
    readonly mountAuthentication?: MountAuthentication;
}

/** Construct the unbound host app; binding and shutdown belong to the listener. */
export function createApplication(options: ApplicationOptions): Express {
    // Loopback Host and Origin validation (DNS-rebinding protection) and JSON
    // body parsing, exactly as the hand-built server used them.
    const app = createMcpExpressApp({ host: "127.0.0.1" });

    app.disable("x-powered-by");

    options.mountAuthentication?.(app, mcpEndpoint);

    app.all(mcpEndpoint, (request, response, next) => {
        withoutCorsHeaders(response);
        options.mcpHandler(request, response).catch(next);
    });

    app.use(safeErrors(options.logger));

    return app;
}

const corsHeader = /^access-control-/i;

/**
 * The adapter always sets Access-Control-* headers from xmcp's CORS config
 * (WOR-24 repair): `origin: false` drops only Allow-Origin, while methods,
 * headers, expose, credentials and max-age are still written with defaults.
 * This loopback endpoint grants no cross-origin access, as before the rebuild,
 * so the host drops every Access-Control-* header the handler tries to set.
 */
function withoutCorsHeaders(response: ServerResponse): void {
    const setHeader = response.setHeader.bind(response);
    const appendHeader = response.appendHeader.bind(response);

    response.setHeader = (name, value) => {
        if (corsHeader.test(name)) {
            return response;
        }

        return setHeader(name, value);
    };

    response.appendHeader = (name, value) => {
        if (corsHeader.test(name)) {
            return response;
        }

        return appendHeader(name, value);
    };

    // writeHead may also receive headers directly; Express's own writes go
    // through setHeader, which is already filtered.
    const writeHead = response.writeHead.bind(response) as (...args: unknown[]) => ServerResponse;

    response.writeHead = ((...args: unknown[]) => {
        const filtered = args.map(argument => {
            if (argument && typeof argument === "object" && !Array.isArray(argument)) {
                return Object.fromEntries(Object.entries(argument).filter(([name]) => !corsHeader.test(name)));
            }

            return argument;
        });

        return writeHead(...filtered);
    }) as ServerResponse["writeHead"];
}

/** Return JSON-RPC failures without stack traces instead of Express's HTML page. */
function safeErrors(logger: DiagnosticLogger): ErrorRequestHandler {
    return (error: unknown, _request, response, _next) => {
        if (response.headersSent) {
            response.destroy();

            return;
        }

        const malformed = error instanceof SyntaxError && "status" in error && error.status === 400;
        const clientStatus = error
            && typeof error === "object"
            && "status" in error
            && typeof error.status === "number"
            && error.status >= 400
            && error.status < 500
            ? error.status
            : undefined;
        const status = clientStatus ?? 500;

        if (status >= 500) {
            if (isDevelopment()) {
                console.error("[/mcp unhandled error]");
            }

            logger.failure({
                event: "application_failed",
                component: "server",
                errorCode: "INTERNAL_ERROR",
                cause: "unexpected_exception",
            });
        }

        let code = -32603;
        let message = "Internal server error";

        if (malformed) {
            code = -32700;
            message = "Parse error";
        } else if (status < 500) {
            code = -32600;
            message = "Invalid request";
        }

        response.status(status).json({
            jsonrpc: "2.0",
            id: null,
            error: {
                code,
                message,
                ...(status >= 500 ? { data: { code: "INTERNAL_ERROR" } } : {}),
            },
        });
    };
}
