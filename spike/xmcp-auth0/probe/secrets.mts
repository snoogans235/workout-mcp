/**
 * Loads WOR-29 credentials in place and redacts every known value from text
 * before it is printed. Nothing here writes a value to disk or to output.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseEnv } from "node:util";

export interface ProbeSettings {
    readonly server: {
        readonly domain: string;
        readonly audience: string;
        readonly clientId: string;
        readonly clientSecret: string;
    };
    readonly currentServer: {
        readonly issuer: string;
        readonly audience: string;
    };
    readonly tokens: {
        readonly tokenUrl: string;
        readonly audience: string;
        readonly realm: string;
        readonly loginClientId: string;
        readonly loginClientSecret: string;
        readonly allowedUsername: string;
        readonly allowedPassword: string;
        readonly deniedUsername: string;
        readonly deniedPassword: string;
        readonly applicationClientId: string;
        readonly applicationClientSecret: string;
        readonly applicationScope: string;
    };
}

function mainCheckoutRoot(): string {
    const commonDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
        encoding: "utf8",
    }).trim();

    return dirname(commonDir);
}

function requiredValue(source: Record<string, unknown>, key: string, origin: string): string {
    const value = source[key];

    if (typeof value !== "string" || value.length === 0) {
        throw new Error(`Missing ${key} in ${origin}`);
    }

    return value;
}

const secretValues = new Set<string>();

// Settings that are not secret and would otherwise make output unreadable.
const PLAIN_KEYS = new Set([
    "NODE_ENV",
    "MCP_HOST",
    "MCP_PORT",
    "baseUrl",
    "xmcpBaseUrl",
    "XMCP_AUTH0_BASE_URL",
    "auth0Scope",
    "auth0Realm",
]);

export function registerSecret(value: string): void {
    if (value.length >= 6) {
        secretValues.add(value);
    }
}

export function loadSettings(): ProbeSettings {
    const root = mainCheckoutRoot();
    const envFile = process.env.WORKOUT_ENV_FILE ?? join(root, ".env");
    const privateFile = process.env.WORKOUT_HTTP_PRIVATE_ENV ?? join(root, "manual", "http-client.private.env.json");

    const env: Record<string, unknown> = parseEnv(readFileSync(envFile, "utf8"));
    const privateJson: unknown = JSON.parse(readFileSync(privateFile, "utf8"));

    if (!privateJson || typeof privateJson !== "object" || !("local" in privateJson)) {
        throw new Error("The private HTTP environment has no `local` environment.");
    }

    const local = privateJson.local as Record<string, unknown>;

    for (const [key, value] of [...Object.entries(env), ...Object.entries(local)]) {
        if (typeof value === "string" && !PLAIN_KEYS.has(key)) {
            registerSecret(value);
            registerSecret(value.replace(/^https?:\/\//, "").replace(/\/+$/, ""));
        }
    }

    const envName = "WORKOUT_ENV_FILE";
    const localName = "WORKOUT_HTTP_PRIVATE_ENV(local)";

    return {
        server: {
            domain: requiredValue(env, "XMCP_AUTH0_DOMAIN", envName),
            audience: requiredValue(env, "XMCP_AUTH0_AUDIENCE", envName),
            clientId: requiredValue(env, "XMCP_AUTH0_CLIENT_ID", envName),
            clientSecret: requiredValue(env, "XMCP_AUTH0_CLIENT_SECRET", envName),
        },
        currentServer: {
            issuer: requiredValue(env, "OAUTH_ISSUER", envName),
            audience: requiredValue(env, "OAUTH_AUDIENCE", envName),
        },
        tokens: {
            tokenUrl: requiredValue(local, "auth0TokenUrl", localName),
            audience: requiredValue(local, "auth0Audience", localName),
            realm: requiredValue(local, "auth0Realm", localName),
            loginClientId: requiredValue(local, "auth0LoginClientId", localName),
            loginClientSecret: requiredValue(local, "auth0LoginClientSecret", localName),
            allowedUsername: requiredValue(local, "whoamiAllowedUsername", localName),
            allowedPassword: requiredValue(local, "whoamiAllowedPassword", localName),
            deniedUsername: requiredValue(local, "whoamiDeniedUsername", localName),
            deniedPassword: requiredValue(local, "whoamiDeniedPassword", localName),
            applicationClientId: requiredValue(local, "auth0ClientId", localName),
            applicationClientSecret: requiredValue(local, "auth0ClientSecret", localName),
            applicationScope: requiredValue(local, "auth0Scope", localName),
        },
    };
}

/** Remove known values, JWTs and Auth0 subject shapes from text bound for output. */
export function redact(text: string): string {
    let result = text;
    const ordered = [...secretValues].sort((left, right) => right.length - left.length);

    for (const value of ordered) {
        result = result.split(value).join("<redacted>");
    }

    return result
        .replace(/eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.?[A-Za-z0-9_-]*/g, "<jwt>")
        .replace(/auth0\|[A-Za-z0-9]+/g, "auth0|<redacted>")
        .replace(/[A-Za-z0-9]{16,}@clients/g, "<redacted>@clients");
}
