import type { ToolMetadata } from "xmcp";

import { requiredScopeMetaKey, toolScopes } from "../auth/scopes";
import { probeDatabase } from "../database/client";

export const schema = {};

export const metadata: ToolMetadata = {
    name: "database_probe",
    description: "Construct the bundled Prisma client and attempt one query.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    _meta: { [requiredScopeMetaKey]: toolScopes.database_probe },
};

function errorCode(error: unknown): string | null {
    if (error && typeof error === "object" && "code" in error && typeof error.code === "string") {
        return error.code;
    }

    return null;
}

/** Prisma 7 driver-adapter errors carry the classified cause in `meta`. */
function adapterErrorKind(error: unknown): string | null {
    if (!error || typeof error !== "object" || !("meta" in error)) {
        return null;
    }

    const meta = error.meta as { driverAdapterError?: { cause?: { kind?: unknown } } } | undefined;
    const kind = meta?.driverAdapterError?.cause?.kind;

    return typeof kind === "string" ? kind : null;
}

export default async function databaseProbe() {
    console.log("probe:tool_executed database_probe");

    const { client } = probeDatabase();
    let evidence: Record<string, unknown>;

    try {
        await client.$queryRaw`SELECT 1`;
        evidence = { constructed: true, connected: true };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);

        evidence = {
            constructed: true,
            connected: false,
            errorName: error instanceof Error ? error.constructor.name : typeof error,
            errorCode: errorCode(error),
            adapterErrorKind: adapterErrorKind(error),
            bundlingError: /Cannot find module|wasm|__webpack|is not a function|query_compiler/i.test(message),
        };
    }

    return {
        content: [{ type: "text" as const, text: JSON.stringify(evidence) }],
        structuredContent: evidence,
    };
}
