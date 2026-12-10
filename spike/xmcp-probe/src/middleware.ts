import type { McpMiddleware } from "xmcp";

import { cachedVerifier, createAuthenticationMiddleware } from "./auth/authentication";
import { isWorkoutScope, requiredScopeMetaKey, toolScopes } from "./auth/scopes";
import { oauthConfiguration } from "./auth/tokens";

// Read at server start, not at build time: the probe checks that rspack does
// not inline these values (see WOR-23, Q2).
const configuration = oauthConfiguration(process.env);

export default createAuthenticationMiddleware(configuration, cachedVerifier(configuration));

/**
 * MCP-level defense in depth: fail closed unless the tool declares a supported
 * scope that matches the HTTP map and the verified AuthInfo grants it.
 */
export const mcp: McpMiddleware = async (ctx, next) => {
    if (ctx.method !== "tools/call") {
        return next();
    }

    const declared = ctx.tool.metadata._meta?.[requiredScopeMetaKey];
    const mapped = toolScopes[ctx.tool.metadata.name];
    const granted = ctx.authInfo?.scopes ?? [];

    if (!isWorkoutScope(declared) || declared !== mapped || !granted.includes(declared)) {
        console.log(`probe:mcp_middleware_denied ${ctx.tool.metadata.name}`);

        return {
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ code: "FORBIDDEN" }) }],
        };
    }

    return next();
};
