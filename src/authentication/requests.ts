import type { RequestHandler } from "express";
import { publicToolFailure } from "../diagnostics/errors.js";
import type { MountAuthentication } from "../host/application.js";
import type { LookupDisplayName } from "../identity/users.js";
import { authInfoFor, type CallerProfile } from "./context.js";
import { workoutScopes } from "./scopes.js";
import type { OAuthConfiguration, VerifiedAccessToken, VerifyAccessToken } from "./tokens.js";
import { InvalidAccessToken } from "./tokens.js";

export type { AuthenticatedPrincipal, AuthenticatedRequest } from "./context.js";

/** Dependencies of the host's authentication gate; the host owns their lifecycle. */
export interface Authentication {
    readonly configuration: OAuthConfiguration;
    readonly verify: VerifyAccessToken;
    /** Find or provision the local user; called only with a verified identity. */
    readonly resolveUser: (identity: VerifiedAccessToken) => Promise<{ readonly id: string }>;
    /** Read a resolved user's display name; tools reach it only for their own caller. */
    readonly lookupDisplayName: LookupDisplayName;
}

/** Profile reads bound to one resolved user, with failures made safe for tool results. */
function profileFor(authentication: Authentication, userId: string): CallerProfile {
    return {
        async displayName() {
            try {
                return await authentication.lookupDisplayName(userId);
            } catch (error) {
                throw publicToolFailure(error);
            }
        },
    };
}

export const resourceMetadataPath = "/.well-known/oauth-protected-resource";

export function resourceMetadata(configuration: OAuthConfiguration) {
    return {
        resource: configuration.resource,
        authorization_servers: [configuration.issuer],
        bearer_methods_supported: ["header"],
        scopes_supported: workoutScopes,
    };
}

export function resourceMetadataUrl(configuration: OAuthConfiguration): string {
    return new URL(resourceMetadataPath, configuration.resource).href;
}

const bearerCredentials = /^Bearer ([A-Za-z0-9\-._~+/]+=*)$/i;

function authorizationHeaderCount(rawHeaders: readonly string[]): number {
    return rawHeaders.filter((value, index) => {
        return index % 2 === 0 && value.toLowerCase() === "authorization";
    }).length;
}

/**
 * Verify the bearer token, then resolve the local user once, before the xmcp
 * handler runs. Invalid credentials get today's 401 challenge and never reach
 * user resolution; verifier, JWKS and database failures go to the host's
 * generic 500 handler, never to `invalid_token`.
 */
export function requireAuthentication(authentication: Authentication): RequestHandler {
    const metadataUrl = resourceMetadataUrl(authentication.configuration);

    return async (request, response, next) => {
        const authorization = request.headers.authorization;
        const match = authorization?.match(bearerCredentials);

        try {
            if (!match || authorizationHeaderCount(request.rawHeaders) !== 1) {
                throw new InvalidAccessToken();
            }

            const identity = await authentication.verify(match[1]);
            const user = await authentication.resolveUser(identity);

            const authInfo = authInfoFor({
                principal: { issuer: identity.issuer, subject: identity.subject },
                userId: user.id,
                scopes: identity.scopes,
            }, metadataUrl, profileFor(authentication, user.id));

            // Not writable or configurable: later middleware cannot swap the caller.
            Object.defineProperty(request, "auth", {
                value: authInfo,
                enumerable: true,
                writable: false,
                configurable: false,
            });
        } catch (error) {
            if (error instanceof InvalidAccessToken) {
                const errorCode = authorization ? ', error="invalid_token"' : "";

                response.setHeader("WWW-Authenticate", `Bearer resource_metadata="${metadataUrl}"${errorCode}`);
                response.status(401).json({ error: "invalid_token" });

                return;
            }

            next(error);

            return;
        }

        next();
    };
}

/**
 * The host's MountAuthentication seam: public protected-resource metadata,
 * and the bearer gate on the MCP endpoint for every HTTP method.
 */
export function mountAuthentication(authentication: Authentication): MountAuthentication {
    const metadata = resourceMetadata(authentication.configuration);

    return (app, endpoint) => {
        app.get(resourceMetadataPath, (_request, response) => {
            response.json(metadata);
        });
        app.use(endpoint, requireAuthentication(authentication));
    };
}
