import type { AuthInfo } from "@modelcontextprotocol/server";
import type { WorkoutScope } from "./scopes.js";

// Type-only imports: xmcp bundles tool modules separately from the host, so a
// tool importing this module must not pull in the verifier, Express, or Prisma.
// xmcp's bundler also cannot resolve the host's NodeNext `.js` specifiers to
// `.ts` sources, so this module must not gain runtime relative imports. Tools
// import it without an extension.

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

/** Profile reads bound to the authenticated user; a tool cannot name another user. */
export interface CallerProfile {
    /**
     * Rejects with the lookup's own error (for example an `ApplicationError`);
     * `scopedTool` turns it into the safe public tool error.
     */
    readonly displayName: () => Promise<string>;
}

const contextKey = "workoutAuthentication";
const profileKey = "workoutProfile";

/**
 * Build the frozen SDK AuthInfo the host attaches as `request.auth`; xmcp's
 * Express adapter forwards it to tools as `extra.authInfo` and
 * `getRequestContext().authInfo`. The SDK type requires `token` and
 * `clientId`; both are empty so the raw bearer token never reaches tools.
 */
export function authInfoFor(
    context: AuthenticatedRequest,
    resourceMetadataUrl: string,
    profile: CallerProfile,
): AuthInfo {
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
        extra: Object.freeze({
            [contextKey]: frozenContext,
            [profileKey]: Object.freeze({ displayName: profile.displayName }),
        }),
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

function isCallerProfile(value: unknown): value is CallerProfile {
    return typeof value === "object"
        && value !== null
        && Object.isFrozen(value)
        && "displayName" in value
        && typeof value.displayName === "function";
}

/**
 * Read profile data for the caller a tool is serving. Throws, like
 * `authenticatedRequest`, when the host did not authenticate the request.
 */
export function callerProfile(authInfo: AuthInfo | undefined): CallerProfile {
    authenticatedRequest(authInfo);

    const profile = authInfo?.extra?.[profileKey];

    if (!isCallerProfile(profile)) {
        throw new Error("Authenticated request context is unavailable.");
    }

    return profile;
}

/** The part of xmcp's second tool-handler argument that scope checks read. */
export interface ToolCallExtra {
    readonly authInfo?: AuthInfo;
}

// Symbol.for: the adapter bundle and the build-time manifest generator load
// separate copies of this module, and both must recognise the declaration.
const requiredScopeKey: unique symbol = Symbol.for("workout-mcp.requiredScope");

/**
 * Maps a failure thrown inside a tool call to the error the tool rethrows:
 * safe public JSON carrying the request id, or an SDK protocol error unchanged.
 * The host installs `toolFailure` from `src/diagnostics/errors.ts`; tools
 * cannot import that module, so it is shared on a process-wide symbol, as
 * `src/database/shared.ts` shares the pool.
 */
export type ToolFailureMapper = (error: unknown) => unknown;

const toolFailureKey: unique symbol = Symbol.for("workout-mcp.toolFailure");

type ToolFailureGlobal = typeof globalThis & { [toolFailureKey]?: ToolFailureMapper };

/** Install the host's tool failure mapping for every tool in this process. */
export function installToolFailureMapper(mapper: ToolFailureMapper): void {
    (globalThis as ToolFailureGlobal)[toolFailureKey] = mapper;
}

/**
 * The public error when no host mapping is installed: the INTERNAL_ERROR
 * definition (a test keeps these values equal to it) with a fresh reference,
 * as the hand-built server's boundary used outside a request. Nothing is
 * logged, and the original error is not exposed.
 */
function unmappedToolFailure(error: unknown): Error {
    const text = JSON.stringify({
        code: "INTERNAL_ERROR",
        message: "An internal error occurred.",
        retryable: false,
        requestId: globalThis.crypto.randomUUID(),
    });

    return new Error(text, { cause: error });
}

function mapToolFailure(error: unknown): unknown {
    const mapper = (globalThis as ToolFailureGlobal)[toolFailureKey];

    if (typeof mapper !== "function") {
        return unmappedToolFailure(error);
    }

    return mapper(error);
}

/** A tool handler that carries the scope it declared through `scopedTool`. */
export type ScopedToolHandler<Args, Extra extends ToolCallExtra, Result> =
    ((args: Args, extra: Extra) => Promise<Result>) & { readonly [requiredScopeKey]: WorkoutScope };

/**
 * Declare a tool's required application scope as its default export, and
 * enforce it inside the call. The host answers 403 `insufficient_scope`
 * before xmcp runs; this is the fail-closed second check: an unauthenticated
 * call, a forged context, or a caller without exactly this scope never
 * reaches the handler. Write does not imply read.
 *
 * Every failure in the call, including that refusal, leaves as the host's
 * safe tool error (see `ToolFailureMapper`), so tool authors throw ordinary
 * errors or `ApplicationError`s and never format public errors themselves.
 */
export function scopedTool<Args, Extra extends ToolCallExtra, Result>(
    requiredScope: WorkoutScope,
    handler: (args: Args, extra: Extra) => Result | Promise<Result>,
): ScopedToolHandler<Args, Extra, Result> {
    const guarded = async (args: Args, extra: Extra): Promise<Result> => {
        try {
            const context = authenticatedRequest(extra?.authInfo);

            if (!context.scopes.includes(requiredScope)) {
                throw new Error("Required application scope is unavailable.");
            }

            return await handler(args, extra);
        } catch (error) {
            throw mapToolFailure(error);
        }
    };

    Object.defineProperty(guarded, requiredScopeKey, {
        value: requiredScope,
        enumerable: false,
        writable: false,
        configurable: false,
    });

    // The declaration property was defined just above.
    return guarded as ScopedToolHandler<Args, Extra, Result>;
}

/**
 * The scope a tool's default export declared through `scopedTool`, not yet
 * validated; undefined when the export declares none.
 */
export function declaredToolScope(handler: unknown): unknown {
    if (typeof handler !== "function") {
        return undefined;
    }

    return Object.getOwnPropertyDescriptor(handler, requiredScopeKey)?.value;
}
