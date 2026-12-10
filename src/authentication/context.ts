import type { AuthInfo } from "@modelcontextprotocol/server";

// Type-only imports: xmcp bundles tool modules separately from the host, so a
// tool importing this module must not pull in the verifier, Express, or Prisma.

/** The verified token's issuer and subject; no other claims are retained. */
export interface AuthenticatedPrincipal {
    readonly issuer: string;
    readonly subject: string;
}

/** What the host proved about the caller before any tool runs. */
export interface AuthenticatedRequest {
    readonly principal: AuthenticatedPrincipal;
    readonly userId: string;
    readonly scopes: readonly string[];
}

const contextKey = "workoutAuthentication";

/**
 * Build the frozen SDK AuthInfo the host attaches as `request.auth`; xmcp's
 * Express adapter forwards it to tools as `extra.authInfo` and
 * `getRequestContext().authInfo`. The SDK type requires `token` and
 * `clientId`; both are empty so the raw bearer token never reaches tools.
 */
export function authInfoFor(context: AuthenticatedRequest, resourceMetadataUrl: string): AuthInfo {
    const scopes = Object.freeze([...context.scopes]);
    const frozenContext: AuthenticatedRequest = Object.freeze({
        principal: Object.freeze({
            issuer: context.principal.issuer,
            subject: context.principal.subject,
        }),
        userId: context.userId,
        scopes,
    });

    return Object.freeze({
        token: "",
        clientId: "",
        // Frozen: a tool that tries to add a scope throws instead of widening access.
        scopes: scopes as string[],
        resourceMetadataUrl,
        extra: Object.freeze({ [contextKey]: frozenContext }),
    });
}

function isPrincipal(value: unknown): value is AuthenticatedPrincipal {
    return typeof value === "object"
        && value !== null
        && "issuer" in value
        && typeof value.issuer === "string"
        && "subject" in value
        && typeof value.subject === "string";
}

function isAuthenticatedRequest(value: unknown): value is AuthenticatedRequest {
    if (typeof value !== "object" || value === null || !Object.isFrozen(value)) {
        return false;
    }

    if (!("principal" in value) || !isPrincipal(value.principal) || !Object.isFrozen(value.principal)) {
        return false;
    }

    if (!("userId" in value) || typeof value.userId !== "string" || value.userId.length === 0) {
        return false;
    }

    return "scopes" in value
        && Array.isArray(value.scopes)
        && Object.isFrozen(value.scopes)
        && value.scopes.every(scope => typeof scope === "string");
}

/**
 * Read the caller a tool is serving from xmcp's `extra.authInfo` (or
 * `getRequestContext().authInfo`). Throws when the host did not authenticate
 * the request, so a tool can never run as an unknown or partial caller.
 */
export function authenticatedRequest(authInfo: AuthInfo | undefined): AuthenticatedRequest {
    const context = authInfo?.extra?.[contextKey];

    if (!isAuthenticatedRequest(context)) {
        throw new Error("Authenticated request context is unavailable.");
    }

    return context;
}
