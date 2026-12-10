import type { AuthInfo } from "@modelcontextprotocol/server";
import type { Request, Response } from "express";

import { toolScopes, workoutScopes } from "./scopes";
import {
    discoverAccessTokenVerifier,
    InvalidAccessToken,
    type OAuthConfiguration,
    type VerifyAccessToken,
} from "./tokens";

/** The verified issuer and subject; no other claims are retained. */
export interface ProbePrincipal {
    readonly issuer: string;
    readonly subject: string;
}

export function resourceMetadata(configuration: OAuthConfiguration) {
    return {
        resource: configuration.resource,
        authorization_servers: [configuration.issuer],
        bearer_methods_supported: ["header"],
        scopes_supported: workoutScopes,
    };
}

/** One cached discovery verifier per process, as in src/authentication/runtime.ts. */
export function cachedVerifier(configuration: OAuthConfiguration): VerifyAccessToken {
    let verifier: Promise<VerifyAccessToken> | undefined;

    return async token => {
        verifier ??= discoverAccessTokenVerifier(configuration).catch(error => {
            verifier = undefined;
            throw error;
        });

        return (await verifier)(token);
    };
}

function authorizationHeaderCount(request: Request): number {
    return request.rawHeaders.filter((value, index) => {
        return index % 2 === 0 && value.toLowerCase() === "authorization";
    }).length;
}

/**
 * Build the SDK AuthInfo. AuthInfo requires `token` and `clientId`; the current
 * server deliberately does not forward raw tokens to handlers, so both are empty
 * and the principal travels in a frozen `extra`.
 */
function authInfoFor(principal: ProbePrincipal, scopes: readonly string[]): AuthInfo {
    return Object.freeze({
        token: "",
        clientId: "",
        scopes: Object.freeze([...scopes]) as string[],
        extra: Object.freeze({ principal: Object.freeze({ ...principal }) }),
    });
}

const loopbackHostnames = new Set(["127.0.0.1", "localhost", "[::1]"]);

function loopbackHostname(value: string | undefined, asOrigin: boolean): boolean {
    if (value === undefined) {
        return false;
    }

    try {
        const url = new URL(asOrigin ? value : `http://${value}`);

        return loopbackHostnames.has(url.hostname);
    } catch {
        return false;
    }
}

/**
 * xmcp's HTTP server applies no Host/Origin (DNS-rebinding) validation, unlike
 * the SDK's createMcpExpressApp({ host: "127.0.0.1" }) used today; this
 * restores a loopback-only check for every request reaching the middleware.
 */
function crossSiteRequest(request: Request): boolean {
    const origin = request.headers.origin;

    if (!loopbackHostname(request.headers.host, false)) {
        return true;
    }

    return origin !== undefined && !loopbackHostname(origin, true);
}

/** Tool names requested by a JSON-RPC body (single message or array). */
function requestedToolNames(body: unknown): string[] {
    const messages: unknown[] = Array.isArray(body) ? body : [body];
    const names: string[] = [];

    for (const message of messages) {
        if (!message || typeof message !== "object") {
            continue;
        }

        if (!("method" in message) || message.method !== "tools/call" || !("params" in message)) {
            continue;
        }

        const params = message.params;

        if (params && typeof params === "object" && "name" in params && typeof params.name === "string") {
            names.push(params.name);
        }
    }

    return names;
}

/**
 * Express middleware for xmcp's HTTP server: publishes protected-resource
 * metadata, verifies bearer tokens with the copied jose rules, attaches the
 * frozen AuthInfo as `request.auth` (xmcp forwards it to the SDK), and returns
 * HTTP 403 insufficient_scope before dispatch.
 */
export function createAuthenticationMiddleware(configuration: OAuthConfiguration, verify: VerifyAccessToken) {
    const metadataUrl = new URL("/.well-known/oauth-protected-resource", configuration.resource).href;

    return async (request: Request, response: Response, next: () => void): Promise<void> => {
        if (crossSiteRequest(request)) {
            response.status(403).json({
                jsonrpc: "2.0",
                id: null,
                error: { code: -32000, message: "Forbidden" },
            });
            return;
        }

        if (request.method === "GET" && request.path === "/.well-known/oauth-protected-resource") {
            response.json(resourceMetadata(configuration));
            return;
        }

        const authorization = request.headers.authorization;
        const match = authorization?.match(/^Bearer ([A-Za-z0-9\-._~+/]+=*)$/i);
        let authInfo: AuthInfo;

        try {
            if (!match || authorizationHeaderCount(request) !== 1) {
                throw new InvalidAccessToken();
            }

            const identity = await verify(match[1]);
            const principal = { issuer: identity.issuer, subject: identity.subject };

            authInfo = authInfoFor(principal, identity.scopes);
        } catch (error) {
            if (error instanceof InvalidAccessToken) {
                const challenge = `Bearer resource_metadata="${metadataUrl}"${authorization ? ', error="invalid_token"' : ""}`;

                response.setHeader("WWW-Authenticate", challenge);
                response.status(401).json({ error: "invalid_token" });
                return;
            }

            // Express' default error handler would render an HTML stack page, so
            // dependency failures are answered here with a generic JSON-RPC 500.
            response.status(500).json({
                jsonrpc: "2.0",
                id: null,
                error: { code: -32603, message: "Internal server error" },
            });
            return;
        }

        for (const name of requestedToolNames(request.body)) {
            const scope = toolScopes[name];

            if (scope && !authInfo.scopes.includes(scope)) {
                response.setHeader(
                    "WWW-Authenticate",
                    `Bearer error="insufficient_scope", scope="${scope}", resource_metadata="${metadataUrl}"`,
                );
                response.status(403).json({ error: "insufficient_scope", scope });
                return;
            }
        }

        (request as Request & { auth?: AuthInfo }).auth = authInfo;
        next();
    };
}
