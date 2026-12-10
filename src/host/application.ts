import { createMcpExpressApp } from "@modelcontextprotocol/express";
import express, { type ErrorRequestHandler, type Express, type RequestHandler } from "express";
import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { installToolFailureMapper } from "../authentication/context.js";
import { requestContext, toolFailure } from "../diagnostics/errors.js";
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
    // Tool failures inside the adapter bundle reach the host's mapping, which
    // reads the request context that correlateRequests binds below.
    installToolFailureMapper(toolFailure);

    // Correlation comes first, as on the hand-built server, so Host/Origin
    // refusals, parse errors, and 401/403 responses carry a request id too.
    const app = express();

    app.disable("x-powered-by");
    app.use(mcpEndpoint, correlateRequests(options.logger));

    // Loopback Host and Origin validation (DNS-rebinding protection) and JSON
    // body parsing, exactly as the hand-built server used them.
    const mcpApp = createMcpExpressApp({ host: "127.0.0.1" });

    mcpApp.disable("x-powered-by");

    options.mountAuthentication?.(mcpApp, mcpEndpoint);

    mcpApp.all(mcpEndpoint, (request, response, next) => {
        withoutCorsHeaders(response);
        options.mcpHandler(request, response).catch(next);
    });

    mcpApp.use(safeErrors(options.logger));

    app.use(mcpApp);

    return app;
}

/**
 * Give every `/mcp` request a fresh server-owned UUID in `X-Request-Id` (a
 * caller-supplied request header is never echoed), bind it and a request child
 * logger for the rest of the request, and log exactly one `request_completed`
 * or `request_failed` event with its duration when the response finishes or
 * the connection closes first.
 */
function correlateRequests(logger: DiagnosticLogger): RequestHandler {
    return (_request, response, next) => {
        const requestId = randomUUID();
        const requestLogger = logger.request(requestId);
        const started = performance.now();

        response.setHeader("X-Request-Id", requestId);

        let reported = false;

        const report = () => {
            if (reported) {
                return;
            }

            reported = true;

            const succeeded = response.writableFinished && response.statusCode < 400;

            requestLogger.event({
                event: succeeded ? "request_completed" : "request_failed",
                component: "server",
                durationMs: performance.now() - started,
            });
        };

        response.once("finish", report);
        response.once("close", report);

        requestContext.run({ requestId, logger: requestLogger }, next);
    };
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

/**
 * Return JSON-RPC failures without stack traces instead of Express's HTML
 * page. A 500 carries the request id in `data.requestId`, matching the header
 * and the `application_failed` record.
 */
function safeErrors(logger: DiagnosticLogger): ErrorRequestHandler {
    return (error: unknown, _request, response, _next) => {
        const diagnostics = requestContext.getStore();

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

            (diagnostics?.logger ?? logger).failure({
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
                ...(status >= 500 ? { data: { code: "INTERNAL_ERROR", requestId: diagnostics?.requestId } } : {}),
            },
        });
    };
}
