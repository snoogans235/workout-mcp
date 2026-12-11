import { requireDatabaseUrl } from "../database/config.js";
import { sharedDatabase } from "../database/shared.js";
import { findDisplayName, resolveUser } from "../identity/users.js";
import type { Authentication } from "./requests.js";
import { discoverAccessTokenVerifier, oauthConfiguration, type VerifyAccessToken } from "./tokens.js";

/**
 * Production authentication: the configured issuer's cached discovery verifier
 * and the process's shared database, which the host closes on shutdown.
 * Configuration is validated here, at startup; no network or database I/O
 * happens until the first authenticated request.
 */
export function createAuthentication(env: NodeJS.ProcessEnv): Authentication {
    const configuration = oauthConfiguration(env);

    requireDatabaseUrl(env.DATABASE_URL);

    let verifier: Promise<VerifyAccessToken> | undefined;

    return {
        configuration,
        async verify(token) {
            verifier ??= discoverAccessTokenVerifier(configuration).catch(error => {
                // Retry discovery on the next request instead of caching an outage.
                verifier = undefined;

                throw error;
            });

            return (await verifier)(token);
        },
        resolveUser(identity) {
            const database = sharedDatabase(env);

            return resolveUser(database.client, { issuer: identity.issuer, subject: identity.subject }, {
                displayName: "Workout user",
                timezone: "UTC",
            });
        },
        lookupDisplayName(userId) {
            return findDisplayName(sharedDatabase(env).client, userId);
        },
    };
}
