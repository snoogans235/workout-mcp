import { z } from "zod";
import { getRequestContext, type InferSchema, type ToolExtraArguments, type ToolMetadata } from "xmcp";

import { requiredScopeMetaKey, toolScopes } from "../auth/scopes";

export const schema = {
    delayMs: z.number().int().min(0).max(5_000).optional().describe("Probe-only delay before answering"),
};

export const metadata: ToolMetadata = {
    name: "whoami",
    description: "Return the verified principal and scopes, plus request-context isolation evidence.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    _meta: { [requiredScopeMetaKey]: toolScopes.whoami },
};

function wait(ms: number): Promise<void> {
    return new Promise(resolve => {
        setTimeout(resolve, ms);
    });
}

export default async function whoami({ delayMs }: InferSchema<typeof schema>, extra: ToolExtraArguments) {
    console.log("probe:tool_executed whoami");

    const fromExtra = extra.authInfo;
    const context = getRequestContext();
    const fromContext = context.authInfo;
    const principal = fromExtra?.extra?.principal as { issuer?: string; subject?: string } | undefined;

    context.set("probe-subject", principal?.subject);

    let scopesMutationRejected = false;

    try {
        (fromExtra?.scopes as string[]).push("workout:write");
    } catch {
        scopesMutationRejected = true;
    }

    if (delayMs) {
        await wait(delayMs);
    }

    const evidence = {
        principal: principal ?? null,
        scopes: fromExtra?.scopes ?? [],
        tokenForwarded: Boolean(fromExtra?.token),
        extraEqualsContext: fromExtra === fromContext,
        authInfoFrozen: Object.isFrozen(fromExtra),
        scopesFrozen: Object.isFrozen(fromExtra?.scopes),
        principalFrozen: Object.isFrozen(principal),
        scopesMutationRejected,
        contextValueAfterDelay: context.get<string>("probe-subject") ?? null,
        contextAuthAfterDelay: (getRequestContext().authInfo?.extra?.principal as { subject?: string } | undefined)?.subject ?? null,
    };

    return {
        content: [{ type: "text" as const, text: JSON.stringify(evidence) }],
        structuredContent: evidence,
    };
}
