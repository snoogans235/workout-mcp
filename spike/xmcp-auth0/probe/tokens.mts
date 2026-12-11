/** Real Auth0 token requests (password-realm and client credentials). */
import { registerSecret } from "./secrets.mjs";
import type { ProbeSettings } from "./secrets.mjs";

export interface TokenResult {
    readonly label: string;
    readonly status: number;
    readonly token: string | null;
    readonly error: string | null;
}

export interface TokenClaimsSummary {
    readonly subjectKind: string;
    readonly scopes: readonly string[];
    readonly permissionsClaim: boolean;
    readonly audienceMatches: boolean;
    readonly algorithm: string;
}

async function requestToken(label: string, url: string, body: Record<string, string>): Promise<TokenResult> {
    const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
    });
    const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    const token = typeof json.access_token === "string" ? json.access_token : null;

    if (token) {
        registerSecret(token);
    }

    const error = typeof json.error === "string" ? json.error : null;

    return { label, status: response.status, token, error };
}

export function passwordRealmToken(
    settings: ProbeSettings,
    label: string,
    user: "allowed" | "denied",
    scope: string | null,
): Promise<TokenResult> {
    const { tokens } = settings;
    const credentials = user === "allowed"
        ? { username: tokens.allowedUsername, password: tokens.allowedPassword }
        : { username: tokens.deniedUsername, password: tokens.deniedPassword };

    const body: Record<string, string> = {
        grant_type: "http://auth0.com/oauth/grant-type/password-realm",
        realm: tokens.realm,
        client_id: tokens.loginClientId,
        client_secret: tokens.loginClientSecret,
        audience: tokens.audience,
        ...credentials,
    };

    if (scope !== null) {
        body.scope = scope;
    }

    return requestToken(label, tokens.tokenUrl, body);
}

export function clientCredentialsToken(settings: ProbeSettings, label: string): Promise<TokenResult> {
    const { tokens } = settings;

    return requestToken(label, tokens.tokenUrl, {
        grant_type: "client_credentials",
        client_id: tokens.applicationClientId,
        client_secret: tokens.applicationClientSecret,
        audience: tokens.audience,
        scope: tokens.applicationScope,
    });
}

function decodeSegment(segment: string): Record<string, unknown> {
    return JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as Record<string, unknown>;
}

/** Unverified decode for reporting only; returns no identifiers. */
export function summarizeClaims(token: string, audience: string): TokenClaimsSummary {
    const [header = "", payload = ""] = token.split(".");
    const claims = decodeSegment(payload);
    const subject = typeof claims.sub === "string" ? claims.sub : "";
    const aud = claims.aud;
    const audiences = Array.isArray(aud) ? aud : [aud];

    let subjectKind = "other";

    if (subject.startsWith("auth0|")) {
        subjectKind = "database-user";
    } else if (subject.endsWith("@clients")) {
        subjectKind = "client-credentials";
    }

    return {
        subjectKind,
        scopes: typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [],
        permissionsClaim: "permissions" in claims,
        audienceMatches: audiences.includes(audience),
        algorithm: String(decodeSegment(header).alg),
    };
}

/** Same payload, signature bytes altered: must fail signature verification. */
export function tamperSignature(token: string): string {
    const [header, payload, signature = ""] = token.split(".");
    const bytes = Buffer.from(signature, "base64url");

    bytes[0] = (bytes[0] ?? 0) ^ 0xff;

    return `${header}.${payload}.${bytes.toString("base64url")}`;
}

/** Same payload, `alg: none` and no signature. */
export function unsignedCopy(token: string): string {
    const [, payload] = token.split(".");
    const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");

    return `${header}.${payload}.`;
}
