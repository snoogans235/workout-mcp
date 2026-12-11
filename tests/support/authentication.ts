import { randomUUID } from "node:crypto";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import { mountAuthentication, type Authentication } from "../../src/authentication/requests.js";
import { jwtAccessTokenVerifier, type VerifiedAccessToken } from "../../src/authentication/tokens.js";
import type { MountAuthentication } from "../../src/host/application.js";

export const fixtureConfiguration = Object.freeze({
    issuer: "https://issuer.example/",
    resource: "https://api.example",
});

export const fixtureMetadataUrl = "https://api.example/.well-known/oauth-protected-resource";

/** The neutral display name the production resolver gives a first-time identity. */
export const initialDisplayName = "Workout user";

export interface AuthenticationFixture {
    /** The real bearer gate with the real JWT verifier and in-memory users. */
    readonly mount: MountAuthentication;
    /** Sign an RS256 access token the fixture verifier accepts. */
    readonly token: (claims?: TokenClaims) => Promise<string>;
    /** Every identity the gate resolved, in order. */
    readonly resolutions: readonly VerifiedAccessToken[];
    /** Every user id whose display name a tool read, in order. */
    readonly displayNameLookups: readonly string[];
}

/** Claims for a fixture token; `extra` adds unverified profile claims such as `name`. */
export interface TokenClaims {
    readonly sub?: string;
    readonly scope?: string;
    readonly extra?: Readonly<Record<string, string>>;
}

export interface AuthenticationFixtureOptions {
    readonly lookupDisplayName?: Authentication["lookupDisplayName"];
}

/**
 * A database-free stand-in for production authentication: tokens are signed
 * with a local key and checked by the real jose verifier and the real gate,
 * and users resolve like the identity store does (one stable id per
 * issuer/subject, created on first sight with the neutral display name).
 */
export async function authenticationFixture(options: AuthenticationFixtureOptions = {}): Promise<AuthenticationFixture> {
    const keys = await generateKeyPair("RS256");
    const jwks = createLocalJWKSet({ keys: [{ ...await exportJWK(keys.publicKey), kid: "fixture", alg: "RS256" }] });
    const users = new Map<string, { id: string; displayName: string }>();
    const resolutions: VerifiedAccessToken[] = [];
    const displayNameLookups: string[] = [];

    const authentication: Authentication = {
        configuration: fixtureConfiguration,
        verify: jwtAccessTokenVerifier(fixtureConfiguration, jwks),
        async resolveUser(identity) {
            resolutions.push(identity);

            const key = JSON.stringify([identity.issuer, identity.subject]);
            const user = users.get(key) ?? { id: randomUUID(), displayName: initialDisplayName };

            users.set(key, user);

            return { id: user.id };
        },
        lookupDisplayName: options.lookupDisplayName ?? (async userId => {
            displayNameLookups.push(userId);

            const user = [...users.values()].find(candidate => candidate.id === userId);

            if (!user) {
                throw new Error("Resolved local user record is unavailable.");
            }

            return user.displayName;
        }),
    };

    async function token(claims: TokenClaims = {}): Promise<string> {
        const payload: JWTPayload = {
            ...claims.extra,
            iss: fixtureConfiguration.issuer,
            aud: fixtureConfiguration.resource,
            sub: claims.sub ?? `fixture|${randomUUID()}`,
            exp: Math.floor(Date.now() / 1000) + 300,
            scope: claims.scope ?? "workout:read",
        };

        return new SignJWT(payload)
            .setProtectedHeader({ alg: "RS256", kid: "fixture" })
            .sign(keys.privateKey);
    }

    return {
        mount: mountAuthentication(authentication),
        token,
        resolutions,
        displayNameLookups,
    };
}
