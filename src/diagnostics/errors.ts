import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { ProtocolError } from "@modelcontextprotocol/server";
import { ErrorDefinitions, type ErrorDefinition } from "./error-definitions.js";
import type { DiagnosticLogger } from "./logger.js";

export class ApplicationError extends Error {
    constructor(public readonly definition: ErrorDefinition, public readonly component: "database" | "application" | "configuration", options?: ErrorOptions) {
        super(definition.code, options);
    }
}

/** What the host knows about the `/mcp` request being served. */
export interface RequestDiagnostics {
    readonly requestId: string;
    readonly logger: ReturnType<DiagnosticLogger["request"]>;
}

/**
 * Bound by the host for each `/mcp` request before anything else runs. Async
 * context carries into xmcp's adapter bundle, so host code that a tool calls,
 * such as `toolFailure`, still sees the request it serves.
 */
export const requestContext = new AsyncLocalStorage<RequestDiagnostics>();

/**
 * Map a failure thrown inside a tool call to the error the tool rethrows.
 *
 * xmcp returns a thrown tool error as an `isError` result whose text is the
 * error's message, so that message is the safe public JSON: code, message,
 * retryability, and the request id sent in `X-Request-Id`. One
 * `application_failed` record carries the same request id and the safe cause
 * category. The original error is kept only as the server-side `cause`; its
 * message, stack, and identifiers reach neither the client nor the log.
 *
 * SDK protocol errors come back unchanged so the SDK keeps handling them. The
 * SDK brands `ProtocolError`, so this also recognises instances created by the
 * SDK copy bundled into the adapter.
 */
export function toolFailure(error: unknown): unknown {
    if (error instanceof ProtocolError) {
        return error;
    }

    const known = error instanceof ApplicationError ? error : undefined;
    const definition = known?.definition ?? ErrorDefinitions.INTERNAL_ERROR;
    const component = known?.component ?? "application";
    const { code, message, retryable, cause } = definition;

    const diagnostics = requestContext.getStore();
    const requestId = diagnostics?.requestId ?? randomUUID();

    diagnostics?.logger.failure({
        event: "application_failed",
        component,
        errorCode: code,
        retryable,
        cause,
    });

    return new Error(JSON.stringify({ code, message, retryable, requestId }), { cause: error });
}
