import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from "jose";
import { stubLoopbackCertificate } from "./certificate.js";

/** Claims accepted by stubAccessToken; any claim may be overridden or removed with undefined. */
export interface AccessTokenClaims {
    iss?: string;
    sub?: string;
    aud?: string | string[];
    exp?: number;
    nbf?: number;
    iat?: number;
    scope?: string;
    [claim: string]: unknown;
}

export interface OfflineIssuer {
    /** Exact issuer identifier, with trailing slash, served over loopback HTTPS. */
    readonly issuer: string;
    /** The resource (audience) the target is configured to accept. Never contacted. */
    readonly audience: string;
    /** PEM file that the target process must trust (NODE_EXTRA_CA_CERTS). */
    readonly certificateFile: string;
    /** Number of discovery and JWKS requests served; proves the target used this issuer. */
    readonly requests: () => { discovery: number; jwks: number };
    /** Sign a token with the published key. Defaults are valid for one hour with workout:read. */
    stubAccessToken(overrides?: AccessTokenClaims): Promise<string>;
    /** Sign the same claims with an unpublished key that reuses the published key id. */
    stubForeignlySignedToken(overrides?: AccessTokenClaims): Promise<string>;
    close(): Promise<void>;
}

export const PARITY_AUDIENCE = "https://workout-mcp.parity.example";
const KEY_ID = "parity-signing-key";

async function signToken(key: CryptoKey, claims: AccessTokenClaims): Promise<string> {
    const defined = Object.fromEntries(Object.entries(claims).filter(([, value]) => value !== undefined));
    return new SignJWT(defined).setProtectedHeader({ alg: "RS256", kid: KEY_ID }).sign(key);
}

/**
 * Start a local OIDC-style issuer: discovery and JWKS over HTTPS on 127.0.0.1,
 * with no network access and no real provider credentials.
 */
export async function startOfflineIssuer(): Promise<OfflineIssuer> {
    const certificate = stubLoopbackCertificate();
    const directory = mkdtempSync(join(tmpdir(), "workout-parity-"));
    const certificateFile = join(directory, "issuer-ca.pem");
    writeFileSync(certificateFile, certificate.certificatePem, { mode: 0o600 });

    const signing = await generateKeyPair("RS256", { extractable: true });
    const foreign = await generateKeyPair("RS256");
    const jwks = { keys: [{ ...await exportJWK(signing.publicKey), kid: KEY_ID, alg: "RS256", use: "sig" }] };
    const counts = { discovery: 0, jwks: 0 };
    let issuer = "";

    const server = createServer({ cert: certificate.certificatePem, key: certificate.privateKey.export({ type: "pkcs8", format: "pem" }) }, (request, response) => {
        const json = (body: unknown) => {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify(body));
        };
        if (request.method === "GET" && request.url === "/.well-known/openid-configuration") {
            counts.discovery++;
            json({ issuer, jwks_uri: new URL("/jwks.json", issuer).href, id_token_signing_alg_values_supported: ["RS256"] });
        } else if (request.method === "GET" && request.url === "/jwks.json") {
            counts.jwks++;
            json(jwks);
        } else {
            response.writeHead(404).end();
        }
    });
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Offline issuer did not receive a TCP address.");
    issuer = `https://127.0.0.1:${address.port}/`;

    const defaults = (overrides: AccessTokenClaims): AccessTokenClaims => {
        const now = Math.floor(Date.now() / 1000);
        return { iss: issuer, sub: `parity|${randomUUID()}`, aud: PARITY_AUDIENCE, iat: now, exp: now + 3600, scope: "workout:read", ...overrides };
    };

    return {
        issuer,
        audience: PARITY_AUDIENCE,
        certificateFile,
        requests: () => ({ ...counts }),
        stubAccessToken: overrides => signToken(signing.privateKey, defaults(overrides ?? {})),
        stubForeignlySignedToken: overrides => signToken(foreign.privateKey, defaults(overrides ?? {})),
        async close() {
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
            rmSync(directory, { recursive: true, force: true });
        },
    };
}
